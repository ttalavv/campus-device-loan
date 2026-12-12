import { badRequest, conflict, forbidden, notFound, type Logger, type Principal } from "@cdl/shared";
import { createHash, randomUUID } from "node:crypto";
import type { CatalogueClient } from "../clients/catalogueClient.js";
import type { LoansRepository, SubscriptionRepository } from "../data/repository.js";
import type { NotificationQueue } from "../notifications/queue.js";
import type { Loan, LoanStatus, NotificationKind, NotificationMessage, Subscription } from "./types.js";

/** Standard loan duration from the scenario: 2 days. */
export const LOAN_DURATION_DAYS = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface LoansServiceDeps {
  loans: LoansRepository;
  subscriptions: SubscriptionRepository;
  catalogue: CatalogueClient;
  queue: NotificationQueue;
  now?: () => Date;
}

/** Deterministic loan id from (user, idempotency key) => retries never create duplicates. */
export function loanIdFor(userId: string, idempotencyKey: string): string {
  return "ln-" + createHash("sha256").update(`${userId}:${idempotencyKey}`).digest("hex").slice(0, 24);
}

export class LoansService {
  private readonly now: () => Date;
  constructor(private readonly d: LoansServiceDeps) {
    this.now = d.now ?? (() => new Date());
  }

  /**
   * Reserve a device of a model for collection; the return date is assigned automatically.
   * Concurrency: the Catalogue service claims a physical device atomically.
   * Idempotency: same user + Idempotency-Key => same loan, no second device claimed.
   * Consistency: if saving the loan fails, the device claim is compensated (released).
   */
  async reserve(user: Principal, modelId: string, idempotencyKey: string, log: Logger) {
    const started = performance.now();
    const loanId = loanIdFor(user.subject, idempotencyKey);

    const existing = await this.d.loans.get(loanId);
    if (existing) {
      log.info("reservation_replayed", { loanId });
      return { loan: existing, replayed: true };
    }

    const device = await this.d.catalogue.reserve(modelId, loanId, log);
    const reservedAt = this.now();
    const loan: Loan = {
      id: loanId,
      userId: user.subject,
      userEmail: user.email ?? null,
      modelId,
      deviceId: device.deviceId,
      assetTag: device.assetTag,
      status: "reserved",
      reservedAt: reservedAt.toISOString(),
      dueDate: new Date(reservedAt.getTime() + LOAN_DURATION_DAYS * DAY_MS).toISOString(),
      collectedAt: null,
      collectedBy: null,
      returnedAt: null,
      returnedBy: null,
    };

    try {
      const result = await this.d.loans.create(loan);
      if (result === "exists") {
        return { loan: (await this.d.loans.get(loanId))!, replayed: true };
      }
    } catch (err) {
      log.error("loan_save_failed_compensating", { loanId, message: (err as Error).message });
      await this.d.catalogue.release(modelId, loanId, log).catch((e) =>
        log.error("compensation_failed", { loanId, message: (e as Error).message }),
      );
      throw err;
    }

    log.info("loan_reserved", { loanId, modelId, deviceId: loan.deviceId, dueDate: loan.dueDate });
    log.metric("reservation_duration_ms", Math.round(performance.now() - started), { modelId });
    return { loan, replayed: false };
  }

  async listMine(user: Principal) {
    return this.d.loans.listByUser(user.subject);
  }

  async listAll(status?: LoanStatus) {
    return this.d.loans.list(status);
  }

  async get(user: Principal, loanId: string) {
    const loan = await this.d.loans.get(loanId);
    if (!loan) throw notFound("Loan not found");
    if (loan.userId !== user.subject && !user.roles.includes("staff")) throw forbidden();
    return loan;
  }

  /** Staff: mark the device as collected (records timestamp) and email the student. */
  async markCollected(staff: Principal, loanId: string, log: Logger) {
    const loan = await this.requireLoan(loanId);
    const updated = await this.d.loans.transition(loanId, "reserved", {
      status: "collected",
      collectedAt: this.now().toISOString(),
      collectedBy: staff.subject,
    });
    if (!updated) throw conflict(`Loan is '${loan.status}', it must be 'reserved' to be collected`, "invalid_state");

    await this.d.queue.enqueue([
      this.message("collection_confirmed", updated.userId, updated.userEmail, updated.modelId, log, {
        loanId,
        subject: "Device collected - Campus Device Loans",
        body: `You collected device ${updated.assetTag} at ${updated.collectedAt}. Please return it by ${updated.dueDate}.`,
      }),
    ]);
    log.info("loan_collected", { loanId, deviceId: updated.deviceId });
    return updated;
  }

  /**
   * Staff: mark the device as returned (records timestamp), release the device
   * in the Catalogue, email a return confirmation and notify the model's waitlist.
   */
  async markReturned(staff: Principal, loanId: string, log: Logger) {
    const loan = await this.requireLoan(loanId);
    if (loan.status !== "collected") {
      throw conflict(`Loan is '${loan.status}', it must be 'collected' to be returned`, "invalid_state");
    }
    // Release first (idempotent) so a failure here leaves the loan retryable.
    await this.d.catalogue.release(loan.modelId, loanId, log);

    const updated = await this.d.loans.transition(loanId, "collected", {
      status: "returned",
      returnedAt: this.now().toISOString(),
      returnedBy: staff.subject,
    });
    if (!updated) throw conflict("Loan was updated by someone else", "invalid_state");

    const waitlist = await this.d.subscriptions.listActiveForModel(loan.modelId);
    const messages: NotificationMessage[] = [
      this.message("return_confirmed", updated.userId, updated.userEmail, updated.modelId, log, {
        loanId,
        subject: "Device returned - Campus Device Loans",
        body: `Thank you. Device ${updated.assetTag} was returned at ${updated.returnedAt}.`,
      }),
      ...waitlist.map((s) =>
        this.message("model_available", s.userId, s.email, s.modelId, log, {
          subject: "A device you are waiting for is available",
          body: `A device of model ${s.modelId} has just been returned and is available to reserve.`,
        }),
      ),
    ];
    await this.d.queue.enqueue(messages);
    const at = this.now().toISOString();
    await Promise.all(waitlist.map((s) => this.d.subscriptions.markNotified(s, at)));

    log.info("loan_returned", { loanId, deviceId: updated.deviceId, waitlistNotified: waitlist.length });
    log.metric("waitlist_notified", waitlist.length, { modelId: loan.modelId });
    return { loan: updated, waitlistNotified: waitlist.length };
  }

  /** Registered user: subscribe to an email when a model becomes available. */
  async subscribe(user: Principal, modelId: string, log: Logger): Promise<Subscription> {
    if (!(await this.d.catalogue.modelExists(modelId, log))) throw badRequest(`Unknown device model '${modelId}'`);
    const sub: Subscription = {
      id: `${modelId}:${user.subject}`,
      modelId,
      userId: user.subject,
      email: user.email ?? null,
      active: true,
      createdAt: this.now().toISOString(),
      notifiedAt: null,
    };
    await this.d.subscriptions.upsert(sub);
    log.info("subscribed", { modelId });
    return sub;
  }

  async listMySubscriptions(user: Principal) {
    return this.d.subscriptions.listByUser(user.subject);
  }

  async ready(log: Logger) {
    await this.d.loans.ping();
    return { catalogue: await this.d.catalogue.health(log) };
  }

  private async requireLoan(loanId: string) {
    const loan = await this.d.loans.get(loanId);
    if (!loan) throw notFound("Loan not found");
    return loan;
  }

  private message(
    kind: NotificationKind,
    userId: string,
    to: string | null,
    modelId: string,
    log: Logger,
    extra: { subject: string; body: string; loanId?: string },
  ): NotificationMessage {
    return {
      id: randomUUID(),
      kind,
      userId,
      to,
      modelId,
      correlationId: log.correlationId,
      createdAt: this.now().toISOString(),
      ...extra,
    };
  }
}
