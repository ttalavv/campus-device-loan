import {
  badRequest,
  parseBody,
  requirePermission,
  requireRole,
  serviceUnavailable,
  type Authenticator,
  type Handler,
} from "@cdl/shared";
import { z } from "zod";
import type { CatalogueService } from "./domain/catalogueService.js";

export const INVENTORY_PERMISSION = "inventory:write";

const reserveBody = z.object({ loanId: z.string().regex(/^[a-zA-Z0-9-]{8,64}$/) });

/**
 * HTTP handlers for the Catalogue service. Pure functions of their
 * dependencies so they can be unit/integration tested without the Functions host.
 */
export function createCatalogueHandlers(deps: {
  service: CatalogueService;
  auth: Authenticator;
  version: string;
}) {
  const { service, auth } = deps;

  /** GET /api/devices - public (unauthenticated) browse. */
  const listDevices: Handler = async () => ({
    body: { items: await service.listPublicModels() },
    headers: { "cache-control": "public, max-age=60" },
  });

  /** GET /api/devices/availability - registered users (student or staff). */
  const listAvailability: Handler = async (req) => {
    const user = await auth.authenticate(req.headers.get("authorization"));
    requireRole(user, "student", "staff");
    const result = await service.listAvailability(req.log);
    return {
      body: { items: result.data, stale: result.stale, asOf: result.asOf },
      headers: { "x-data-stale": String(result.stale) },
    };
  };

  /** POST /api/internal/models/{modelId}/reservations - Loans service only (M2M token). */
  const reserve: Handler = async (req) => {
    const caller = await auth.authenticate(req.headers.get("authorization"));
    requirePermission(caller, INVENTORY_PERMISSION);
    const modelId = req.params.modelId;
    if (!modelId) throw badRequest("modelId is required");
    const { loanId } = parseBody(reserveBody, await req.body());
    const device = await service.reserve(modelId, loanId, req.log);
    return { status: 201, body: { deviceId: device.id, assetTag: device.assetTag, modelId, loanId } };
  };

  /** DELETE /api/internal/models/{modelId}/reservations/{loanId} - Loans service only. */
  const release: Handler = async (req) => {
    const caller = await auth.authenticate(req.headers.get("authorization"));
    requirePermission(caller, INVENTORY_PERMISSION);
    const { modelId, loanId } = req.params;
    if (!modelId || !loanId) throw badRequest("modelId and loanId are required");
    const result = await service.release(modelId, loanId, req.log);
    return { status: 200, body: result };
  };

  /** GET /api/health - liveness: the process is up. */
  const health: Handler = async () => ({
    body: { status: "ok", service: "catalogue", version: deps.version, time: new Date().toISOString() },
  });

  /** GET /api/ready - readiness: dependencies (Cosmos DB) reachable. */
  const ready: Handler = async (req) => {
    try {
      await service.ready();
      return { body: { status: "ready", checks: { cosmos: "ok" } } };
    } catch (err) {
      req.log.error("readiness_failed", { message: (err as Error).message });
      throw serviceUnavailable("Cosmos DB is not reachable");
    }
  };

  return { listDevices, listAvailability, reserve, release, health, ready };
}
