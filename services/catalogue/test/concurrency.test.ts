import { describe, expect, it } from "vitest";
import { silentLogger } from "@cdl/shared";
import { InMemoryCatalogueRepository } from "../src/data/memoryRepository.js";
import { CatalogueService } from "../src/domain/catalogueService.js";
import { testCatalogue } from "../../../tests/helpers/seed.js";

/**
 * Concurrency: the reservation path must never hand the same physical device
 * to two loans, and must never over-allocate a model, however many requests
 * arrive at the same time.
 */
describe("reservation concurrency", () => {
  it("50 simultaneous reservations for 3 devices => exactly 3 succeed, all different devices", async () => {
    const repo = new InMemoryCatalogueRepository(testCatalogue({ "mdl-laptop": 3 }));
    const service = new CatalogueService(repo);

    const results = await Promise.allSettled(
      Array.from({ length: 50 }, (_, i) => service.reserve("mdl-laptop", `loan-${String(i).padStart(8, "0")}`, silentLogger())),
    );

    const ok = results.filter((r): r is PromiseFulfilledResult<any> => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(ok).toHaveLength(3);
    expect(new Set(ok.map((r) => r.value.id)).size).toBe(3);
    expect(rejected).toHaveLength(47);
    expect(rejected.every((r) => r.reason.status === 409)).toBe(true);

    const devices = await repo.listDevices("mdl-laptop");
    expect(devices.every((d) => d.status === "reserved" && d.loanId)).toBe(true);
  });

  it("concurrent duplicate requests for the same loan claim only one device (idempotency under load)", async () => {
    const repo = new InMemoryCatalogueRepository(testCatalogue({ "mdl-laptop": 3 }));
    const service = new CatalogueService(repo);

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => service.reserve("mdl-laptop", "loan-same-0001", silentLogger())),
    );
    const held = (await repo.listDevices("mdl-laptop")).filter((d) => d.loanId === "loan-same-0001");
    expect(held).toHaveLength(1); // never two devices for one loan
    // duplicates either replayed the same device or were told "in progress" (409) - never a different device
    for (const r of results) {
      if (r.status === "fulfilled") expect(r.value.id).toBe(held[0].id);
      else expect(r.reason).toMatchObject({ status: 409, code: "in_progress" });
    }
    const again = await service.reserve("mdl-laptop", "loan-same-0001", silentLogger());
    expect(again.id).toBe(held[0].id);
  });

  it("interleaved reserve/release keeps the device count consistent", async () => {
    const repo = new InMemoryCatalogueRepository(testCatalogue({ "mdl-laptop": 2 }));
    const service = new CatalogueService(repo);
    const log = silentLogger();
    for (let round = 0; round < 5; round++) {
      await Promise.allSettled(Array.from({ length: 6 }, (_, i) => service.reserve("mdl-laptop", `loan-r${round}-${i}xxxx`, log)));
      const held = (await repo.listDevices("mdl-laptop")).filter((d) => d.status === "reserved");
      expect(held).toHaveLength(2);
      await Promise.all(held.map((d) => service.release("mdl-laptop", d.loanId!, log)));
    }
    const { data } = await service.listAvailability(log);
    expect(data[0]).toMatchObject({ totalDevices: 2, availableDevices: 2 });
  });
});
