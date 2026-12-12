import {
  badRequest,
  createLogger,
  parseBody,
  requireRole,
  serviceUnavailable,
  type Authenticator,
  type Handler,
  type Logger,
} from "@cdl/shared";
import { z } from "zod";
import type { LoansService } from "./domain/loansService.js";
import type { NotificationMessage } from "./domain/types.js";
import type { EmailSender } from "./notifications/emailSender.js";

const reserveBody = z.object({ modelId: z.string().min(1).max(64) });
const subscribeBody = z.object({ modelId: z.string().min(1).max(64) });
const statusFilter = z.enum(["reserved", "collected", "returned"]).optional();

/**
 * RBAC summary:
 *   student : reserve, view own loans, subscribe to waitlist
 *   staff   : view all loans, mark collected / returned
 *   anyone  : health / ready
 */
export function createLoansHandlers(deps: { service: LoansService; auth: Authenticator; version: string }) {
  const { service, auth } = deps;
  const user = (h: string | null) => auth.authenticate(h);

  /** POST /api/loans  (student) - Idempotency-Key header recommended. */
  const reserve: Handler = async (req) => {
    const u = await user(req.headers.get("authorization"));
    requireRole(u, "student");
    const { modelId } = parseBody(reserveBody, await req.body());
    const key = req.headers.get("idempotency-key") ?? crypto.randomUUID();
    if (key.length > 128) throw badRequest("Idempotency-Key is too long");
    const { loan, replayed } = await service.reserve(u, modelId, key, req.log);
    return { status: replayed ? 200 : 201, body: loan, headers: { "idempotent-replayed": String(replayed) } };
  };

  /** GET /api/loans/me  (student) */
  const myLoans: Handler = async (req) => {
    const u = await user(req.headers.get("authorization"));
    requireRole(u, "student");
    return { body: { items: await service.listMine(u) } };
  };

  /** GET /api/loans?status=reserved  (staff) */
  const allLoans: Handler = async (req) => {
    const u = await user(req.headers.get("authorization"));
    requireRole(u, "staff");
    const status = statusFilter.safeParse(req.query.get("status") ?? undefined);
    if (!status.success) throw badRequest("status must be reserved, collected or returned");
    return { body: { items: await service.listAll(status.data) } };
  };

  /** POST /api/loans/{loanId}/collect  (staff) */
  const collect: Handler = async (req) => {
    const u = await user(req.headers.get("authorization"));
    requireRole(u, "staff");
    return { body: await service.markCollected(u, req.params.loanId, req.log) };
  };

  /** POST /api/loans/{loanId}/return  (staff) */
  const returnLoan: Handler = async (req) => {
    const u = await user(req.headers.get("authorization"));
    requireRole(u, "staff");
    return { body: await service.markReturned(u, req.params.loanId, req.log) };
  };

  /** POST /api/subscriptions  (student) */
  const subscribe: Handler = async (req) => {
    const u = await user(req.headers.get("authorization"));
    requireRole(u, "student");
    const { modelId } = parseBody(subscribeBody, await req.body());
    return { status: 201, body: await service.subscribe(u, modelId, req.log) };
  };

  /** GET /api/subscriptions/me  (student) */
  const mySubscriptions: Handler = async (req) => {
    const u = await user(req.headers.get("authorization"));
    requireRole(u, "student");
    return { body: { items: await service.listMySubscriptions(u) } };
  };

  const health: Handler = async () => ({
    body: { status: "ok", service: "loans", version: deps.version, time: new Date().toISOString() },
  });

  /** Ready when Cosmos DB is reachable; reports Catalogue as degraded rather than failing. */
  const ready: Handler = async (req) => {
    try {
      const { catalogue } = await service.ready(req.log);
      return {
        body: { status: catalogue ? "ready" : "degraded", checks: { cosmos: "ok", catalogue: catalogue ? "ok" : "unreachable" } },
      };
    } catch (err) {
      req.log.error("readiness_failed", { message: (err as Error).message });
      throw serviceUnavailable("Cosmos DB is not reachable");
    }
  };

  return { reserve, myLoans, allLoans, collect, returnLoan, subscribe, mySubscriptions, health, ready };
}

/**
 * Queue-triggered job: delivers one notification. Throwing makes the runtime
 * retry (and eventually poison-queue) the message. Emits a job duration metric.
 */
export function createNotificationJob(sender: EmailSender, sinkLog: (logger: string) => Logger = (cid) => createLogger("loans", cid)) {
  return async (message: NotificationMessage) => {
    const log = sinkLog(message.correlationId ?? "unknown").child({ operation: "sendNotification" });
    const started = performance.now();
    try {
      await sender.send(message, log);
      log.metric("notification_job_duration_ms", Math.round(performance.now() - started), { kind: message.kind, ok: true });
    } catch (err) {
      log.error("notification_failed", { notificationId: message.id, message: (err as Error).message });
      log.metric("notification_job_duration_ms", Math.round(performance.now() - started), { kind: message.kind, ok: false });
      throw err;
    }
  };
}
