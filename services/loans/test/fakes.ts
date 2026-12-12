import type { Logger } from "@cdl/shared";
import { CatalogueService } from "../../catalogue/src/domain/catalogueService.js";
import { InMemoryCatalogueRepository } from "../../catalogue/src/data/memoryRepository.js";
import type { CatalogueClient } from "../src/clients/catalogueClient.js";
import { testCatalogue } from "../../../tests/helpers/seed.js";

/**
 * Fake Catalogue client for Loans unit tests: runs the real Catalogue domain
 * logic in-process (no HTTP), with a switch to simulate an outage.
 */
export class FakeCatalogueClient implements CatalogueClient {
  readonly repo: InMemoryCatalogueRepository;
  readonly service: CatalogueService;
  down = false;
  releases: string[] = [];

  constructor(counts?: Record<string, number>) {
    this.repo = new InMemoryCatalogueRepository(testCatalogue(counts));
    this.service = new CatalogueService(this.repo);
  }

  private check() {
    if (this.down) throw Object.assign(new Error("catalogue down"), { status: 503 });
  }

  async reserve(modelId: string, loanId: string, log: Logger) {
    this.check();
    const d = await this.service.reserve(modelId, loanId, log);
    return { deviceId: d.id, assetTag: d.assetTag };
  }
  async release(modelId: string, loanId: string, log: Logger) {
    this.check();
    this.releases.push(loanId);
    await this.service.release(modelId, loanId, log);
  }
  async modelExists(modelId: string) {
    this.check();
    return (await this.repo.getModel(modelId)) !== null;
  }
  async health() {
    return !this.down;
  }
}
