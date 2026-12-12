import { conflict, notFound, type Logger } from "@cdl/shared";
import type { CatalogueRepository } from "../data/repository.js";
import type { Device, ModelAvailability } from "./types.js";

export interface PublicModel {
  id: string;
  brand: string;
  model: string;
  category: string;
}

/**
 * Catalogue business logic: browsing models, availability, and the
 * concurrency-safe claim/release of physical devices.
 */
export class CatalogueService {
  /** Last good availability snapshot - served (flagged stale) if the DB is down. */
  private lastAvailability: { at: string; data: ModelAvailability[] } | null = null;

  constructor(private readonly repo: CatalogueRepository) {}

  /** Unauthenticated view: brand, model, category only. */
  async listPublicModels(): Promise<PublicModel[]> {
    const models = await this.repo.listModels();
    return models
      .map(({ id, brand, model, category }) => ({ id, brand, model, category }))
      .sort((a, b) => a.brand.localeCompare(b.brand) || a.model.localeCompare(b.model));
  }

  /**
   * Registered-user view with the number of devices currently available.
   * Graceful degradation: if the database fails, return the last known
   * snapshot marked as stale instead of failing the whole page.
   */
  async listAvailability(log: Logger): Promise<{ data: ModelAvailability[]; stale: boolean; asOf: string }> {
    try {
      const [models, devices] = await Promise.all([this.repo.listModels(), this.repo.listDevices()]);
      const data = models
        .map((m) => {
          const own = devices.filter((d) => d.modelId === m.id);
          return {
            id: m.id,
            brand: m.brand,
            model: m.model,
            category: m.category,
            totalDevices: own.length,
            availableDevices: own.filter((d) => d.status === "available").length,
          };
        })
        .sort((a, b) => a.brand.localeCompare(b.brand) || a.model.localeCompare(b.model));
      this.lastAvailability = { at: new Date().toISOString(), data };
      return { data, stale: false, asOf: this.lastAvailability.at };
    } catch (err) {
      if (!this.lastAvailability) throw err;
      log.warn("availability_degraded", { reason: (err as Error).message, asOf: this.lastAvailability.at });
      return { data: this.lastAvailability.data, stale: true, asOf: this.lastAvailability.at };
    }
  }

  /**
   * Reserve any available device of a model for a loan.
   * - Idempotent: repeating the call with the same loanId returns the same device.
   * - Concurrency-safe: each claim is an atomic conditional update; if another
   *   request wins a device we move on to the next candidate.
   */
  async reserve(modelId: string, loanId: string, log: Logger): Promise<Device> {
    const model = await this.repo.getModel(modelId);
    if (!model) throw notFound(`Device model '${modelId}' not found`);

    const existing = await this.repo.findByLoan(modelId, loanId);
    if (existing) {
      log.info("reservation_replayed", { modelId, loanId, deviceId: existing.id });
      return existing;
    }

    // One in-flight reservation per loan: duplicates either replay or are told to retry.
    if (!(await this.repo.tryLock(modelId, loanId))) {
      const claimed = await this.repo.findByLoan(modelId, loanId);
      if (claimed) return claimed;
      throw conflict("A reservation for this request is already in progress", "in_progress");
    }

    const candidates = (await this.repo.listDevices(modelId)).filter((d) => d.status === "available");
    let contention = 0;
    for (const device of candidates) {
      if (await this.repo.tryClaimDevice(modelId, device.id, loanId)) {
        log.info("device_claimed", { modelId, loanId, deviceId: device.id, contention });
        log.metric("reservation_contention", contention, { modelId });
        return { ...device, status: "reserved", loanId };
      }
      contention++;
    }
    await this.repo.unlock(modelId, loanId);
    log.warn("no_device_available", { modelId, loanId, contention });
    throw conflict(`No ${model.brand} ${model.model} devices are currently available`, "unavailable");
  }

  /** Return the device held by a loan to the pool. Idempotent. */
  async release(modelId: string, loanId: string, log: Logger): Promise<{ released: boolean; deviceId?: string }> {
    const device = await this.repo.releaseDevice(modelId, loanId);
    await this.repo.unlock(modelId, loanId);
    log.info("device_released", { modelId, loanId, deviceId: device?.id, released: !!device });
    return { released: !!device, deviceId: device?.id };
  }

  async ready(): Promise<void> {
    await this.repo.ping();
  }
}
