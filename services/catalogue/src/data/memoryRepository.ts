import type { Device, DeviceModel } from "../domain/types.js";
import type { CatalogueRepository } from "./repository.js";

/**
 * In-memory fake of the Catalogue repository (used for tests and local dev).
 * Every method yields to the event loop first so that concurrent callers
 * genuinely interleave - this is what makes the concurrency tests meaningful.
 */
export class InMemoryCatalogueRepository implements CatalogueRepository {
  private models = new Map<string, DeviceModel>();
  private devices = new Map<string, Device>();
  public failing = false;

  constructor(seed: { models?: DeviceModel[]; devices?: Device[] } = {}) {
    seed.models?.forEach((m) => this.models.set(m.id, structuredClone(m)));
    seed.devices?.forEach((d) => this.devices.set(d.id, structuredClone(d)));
  }

  private async tick() {
    await new Promise((r) => setImmediate(r));
    if (this.failing) throw new Error("Simulated database outage");
  }

  async listModels() {
    await this.tick();
    return [...this.models.values()].map((m) => structuredClone(m));
  }

  async getModel(modelId: string) {
    await this.tick();
    const m = this.models.get(modelId);
    return m ? structuredClone(m) : null;
  }

  async listDevices(modelId?: string) {
    await this.tick();
    return [...this.devices.values()]
      .filter((d) => !modelId || d.modelId === modelId)
      .map((d) => structuredClone(d));
  }

  async tryClaimDevice(modelId: string, deviceId: string, loanId: string) {
    await this.tick();
    const d = this.devices.get(deviceId);
    // check-and-set happens synchronously => atomic, like Cosmos conditional patch
    if (!d || d.modelId !== modelId || d.status !== "available") return false;
    d.status = "reserved";
    d.loanId = loanId;
    d.updatedAt = new Date().toISOString();
    return true;
  }

  async releaseDevice(modelId: string, loanId: string) {
    await this.tick();
    const d = [...this.devices.values()].find((x) => x.modelId === modelId && x.loanId === loanId);
    if (!d) return null;
    d.status = "available";
    d.loanId = null;
    d.updatedAt = new Date().toISOString();
    return structuredClone(d);
  }

  async findByLoan(modelId: string, loanId: string) {
    await this.tick();
    const d = [...this.devices.values()].find((x) => x.modelId === modelId && x.loanId === loanId);
    return d ? structuredClone(d) : null;
  }

  private locks = new Set<string>();

  async tryLock(modelId: string, loanId: string) {
    await this.tick();
    const key = `${modelId}:${loanId}`;
    if (this.locks.has(key)) return false;
    this.locks.add(key);
    return true;
  }

  async unlock(modelId: string, loanId: string) {
    await this.tick();
    this.locks.delete(`${modelId}:${loanId}`);
  }

  async ping() {
    await this.tick();
  }
}
