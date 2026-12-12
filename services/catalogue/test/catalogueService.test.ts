import { describe, expect, it } from "vitest";
import { silentLogger } from "@cdl/shared";
import { InMemoryCatalogueRepository } from "../src/data/memoryRepository.js";
import { CatalogueService } from "../src/domain/catalogueService.js";
import { testCatalogue } from "../../../tests/helpers/seed.js";

const log = silentLogger();
const setup = (counts?: Record<string, number>) => {
  const repo = new InMemoryCatalogueRepository(testCatalogue(counts));
  return { repo, service: new CatalogueService(repo) };
};

describe("CatalogueService - browsing", () => {
  it("public list exposes only brand, model and category", async () => {
    const { service } = setup();
    const items = await service.listPublicModels();
    expect(items).toHaveLength(3);
    for (const i of items) expect(Object.keys(i).sort()).toEqual(["brand", "category", "id", "model"]);
  });

  it("availability counts multiple devices per model", async () => {
    const { service } = setup();
    const { data, stale } = await service.listAvailability(log);
    expect(stale).toBe(false);
    expect(data.find((m) => m.id === "mdl-laptop")).toMatchObject({ totalDevices: 3, availableDevices: 3 });
    expect(data.find((m) => m.id === "mdl-camera")).toMatchObject({ totalDevices: 0, availableDevices: 0 });
  });

  it("availability decreases after a reservation", async () => {
    const { service } = setup();
    await service.reserve("mdl-laptop", "loan-00000001", log);
    const { data } = await service.listAvailability(log);
    expect(data.find((m) => m.id === "mdl-laptop")?.availableDevices).toBe(2);
  });
});

describe("CatalogueService - graceful degradation", () => {
  it("serves the last known availability marked stale when the database fails", async () => {
    const { repo, service } = setup();
    await service.listAvailability(log); // warm snapshot
    repo.failing = true;
    const result = await service.listAvailability(log);
    expect(result.stale).toBe(true);
    expect(result.data.length).toBe(3);
  });

  it("fails if the database is down and there is no snapshot yet", async () => {
    const { repo, service } = setup();
    repo.failing = true;
    await expect(service.listAvailability(log)).rejects.toThrow();
  });
});

describe("CatalogueService - reserve / release", () => {
  it("claims a specific physical device for the loan", async () => {
    const { repo, service } = setup();
    const d = await service.reserve("mdl-tablet", "loan-00000001", log);
    expect(d.id).toBe("mdl-tablet-dev-1");
    expect((await repo.findByLoan("mdl-tablet", "loan-00000001"))?.status).toBe("reserved");
  });

  it("is idempotent for the same loan id", async () => {
    const { service } = setup();
    const a = await service.reserve("mdl-laptop", "loan-00000001", log);
    const b = await service.reserve("mdl-laptop", "loan-00000001", log);
    expect(b.id).toBe(a.id);
    const { data } = await service.listAvailability(log);
    expect(data.find((m) => m.id === "mdl-laptop")?.availableDevices).toBe(2);
  });

  it("returns 409 when no device of the model is available", async () => {
    const { service } = setup();
    await service.reserve("mdl-tablet", "loan-00000001", log);
    await expect(service.reserve("mdl-tablet", "loan-00000002", log)).rejects.toMatchObject({ status: 409 });
  });

  it("returns 404 for an unknown model", async () => {
    const { service } = setup();
    await expect(service.reserve("nope", "loan-00000001", log)).rejects.toMatchObject({ status: 404 });
  });

  it("release makes the device available again and is idempotent", async () => {
    const { service } = setup();
    await service.reserve("mdl-tablet", "loan-00000001", log);
    expect(await service.release("mdl-tablet", "loan-00000001", log)).toMatchObject({ released: true });
    expect(await service.release("mdl-tablet", "loan-00000001", log)).toMatchObject({ released: false });
    await expect(service.reserve("mdl-tablet", "loan-00000002", log)).resolves.toBeDefined();
  });
});
