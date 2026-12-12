import type { Device, DeviceModel } from "../domain/types.js";

/**
 * Persistence port for the Catalogue service. Implemented by Cosmos DB in
 * production and by an in-memory fake in tests (same concurrency semantics).
 */
export interface CatalogueRepository {
  listModels(): Promise<DeviceModel[]>;
  getModel(modelId: string): Promise<DeviceModel | null>;
  listDevices(modelId?: string): Promise<Device[]>;
  /**
   * Atomically move a device from `available` to `reserved` for a loan.
   * Must return false (not throw) if another request claimed it first.
   * Cosmos implementation: conditional PATCH ("where c.status = 'available'").
   */
  tryClaimDevice(modelId: string, deviceId: string, loanId: string): Promise<boolean>;
  /** Atomically return a device held by `loanId` to `available`. */
  releaseDevice(modelId: string, loanId: string): Promise<Device | null>;
  findByLoan(modelId: string, loanId: string): Promise<Device | null>;
  /**
   * Create a per-loan reservation lock (atomic insert, unique id). Returns false
   * if the lock already exists - i.e. a duplicate request for the same loan is
   * already in flight. Prevents one loan from ever holding two devices.
   */
  tryLock(modelId: string, loanId: string): Promise<boolean>;
  unlock(modelId: string, loanId: string): Promise<void>;
  ping(): Promise<void>;
}
