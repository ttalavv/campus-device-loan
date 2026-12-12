import { describe, expect, it } from "vitest";
import { silentLogger, type Principal } from "@cdl/shared";
import {
  InMemoryLoansRepository,
  InMemorySubscriptionRepository,
} from "../src/data/memoryRepository.js";
import { LOAN_DURATION_DAYS, LoansService, loanIdFor } from "../src/domain/loansService.js";
import { InMemoryNotificationQueue } from "../src/notifications/queue.js";
import { FakeCatalogueClient } from "./fakes.js";
import { fixedNow } from "../../../tests/helpers/http.js";

const log = silentLogger("corr-loans-test");
const student = (n = 1): Principal => ({
  subject: `auth0|student-${n}`,
  roles: ["student"],
  permissions: [],
  email: `student${n}@uni.ac.uk`,
  isMachine: false,
});
const staff: Principal = { subject: "auth0|staff-1", roles: ["staff"], permissions: [], isMachine: false };

function setup(counts?: Record<string, number>) {
  const loans = new InMemoryLoansRepository();
  const subscriptions = new InMemorySubscriptionRepository();
  const catalogue = new FakeCatalogueClient(counts);
  const queue = new InMemoryNotificationQueue();
  const service = new LoansService({ loans, subscriptions, catalogue, queue, now: fixedNow() });
  return { loans, subscriptions, catalogue, queue, service };
}

describe("reserve", () => {
  it("reserves a physical device and automatically assigns a return date 2 days later", async () => {
    const { service } = setup();
    const { loan, replayed } = await service.reserve(student(), "mdl-laptop", "key-1", log);
    expect(replayed).toBe(false);
    expect(LOAN_DURATION_DAYS).toBe(2);
    expect(loan).toMatchObject({
      status: "reserved",
      modelId: "mdl-laptop",
      reservedAt: "2026-12-14T10:00:00.000Z",
      dueDate: "2026-12-16T10:00:00.000Z",
      userEmail: "student1@uni.ac.uk",
    });
    expect(loan.deviceId).toMatch(/^mdl-laptop-dev-/);
  });

  it("is idempotent: same Idempotency-Key returns the same loan and claims one device", async () => {
    const { service, catalogue } = setup();
    const a = await service.reserve(student(), "mdl-laptop", "key-1", log);
    const b = await service.reserve(student(), "mdl-laptop", "key-1", log);
    expect(b.replayed).toBe(true);
    expect(b.loan.id).toBe(a.loan.id);
    const reserved = (await catalogue.repo.listDevices("mdl-laptop")).filter((d) => d.status === "reserved");
    expect(reserved).toHaveLength(1);
  });

  it("loan ids are per user: the same key from two students creates two loans", () => {
    expect(loanIdFor("a", "k")).not.toBe(loanIdFor("b", "k"));
  });

  it("propagates 409 when the model has no available devices", async () => {
    const { service } = setup({ "mdl-camera": 0 });
    await expect(service.reserve(student(), "mdl-camera", "k", log)).rejects.toMatchObject({ status: 409 });
  });

  it("compensates (releases the device) if the loan cannot be saved", async () => {
    const { service, loans, catalogue } = setup();
    let calls = 0;
    const originalGet = loans.get.bind(loans);
    loans.get = async (id) => (calls++ === 0 ? null : originalGet(id));
    loans.create = async () => {
      throw new Error("Cosmos write failed");
    };
    await expect(service.reserve(student(), "mdl-tablet", "k", log)).rejects.toThrow("Cosmos write failed");
    expect(catalogue.releases).toHaveLength(1);
    const devices = await catalogue.repo.listDevices("mdl-tablet");
    expect(devices.every((d) => d.status === "available")).toBe(true);
  });

  it("concurrent reservations by different students never over-allocate", async () => {
    const { service } = setup({ "mdl-laptop": 3 });
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => service.reserve(student(i), "mdl-laptop", "k", log)),
    );
    const ok = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<any>[];
    expect(ok).toHaveLength(3);
    expect(new Set(ok.map((r) => r.value.loan.deviceId)).size).toBe(3);
  });
});

describe("collection and return (staff)", () => {
  it("collect records a timestamp and queues a confirmation email", async () => {
    const { service, queue } = setup();
    const { loan } = await service.reserve(student(), "mdl-laptop", "k", log);
    const collected = await service.markCollected(staff, loan.id, log);
    expect(collected).toMatchObject({ status: "collected", collectedAt: "2026-12-14T10:00:00.000Z", collectedBy: staff.subject });
    expect(queue.messages).toHaveLength(1);
    expect(queue.messages[0]).toMatchObject({ kind: "collection_confirmed", to: "student1@uni.ac.uk", correlationId: "corr-loans-test" });
  });

  it("cannot collect twice (409) - concurrent staff clicks are safe", async () => {
    const { service } = setup();
    const { loan } = await service.reserve(student(), "mdl-laptop", "k", log);
    const results = await Promise.allSettled([service.markCollected(staff, loan.id, log), service.markCollected(staff, loan.id, log)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason.status).toBe(409);
  });

  it("cannot return a loan that was not collected (409)", async () => {
    const { service } = setup();
    const { loan } = await service.reserve(student(), "mdl-laptop", "k", log);
    await expect(service.markReturned(staff, loan.id, log)).rejects.toMatchObject({ status: 409 });
  });

  it("return records a timestamp, frees the device, emails the student and notifies the waitlist", async () => {
    const { service, queue, catalogue, subscriptions } = setup({ "mdl-tablet": 1 });
    const { loan } = await service.reserve(student(1), "mdl-tablet", "k", log);
    await service.subscribe(student(2), "mdl-tablet", log);
    await service.subscribe(student(3), "mdl-tablet", log);
    await service.markCollected(staff, loan.id, log);
    queue.messages.length = 0;

    const result = await service.markReturned(staff, loan.id, log);

    expect(result.loan).toMatchObject({ status: "returned", returnedAt: "2026-12-14T10:00:00.000Z" });
    expect(result.waitlistNotified).toBe(2);
    expect(queue.messages.map((m) => m.kind).sort()).toEqual(["model_available", "model_available", "return_confirmed"]);
    expect(queue.messages.filter((m) => m.kind === "model_available").map((m) => m.to).sort()).toEqual([
      "student2@uni.ac.uk",
      "student3@uni.ac.uk",
    ]);
    // device is available again
    expect((await catalogue.repo.listDevices("mdl-tablet"))[0].status).toBe("available");
    // subscriptions are one-shot
    expect(await subscriptions.listActiveForModel("mdl-tablet")).toHaveLength(0);
  });

  it("returns 404 for unknown loans", async () => {
    const { service } = setup();
    await expect(service.markCollected(staff, "ln-missing", log)).rejects.toMatchObject({ status: 404 });
  });
});

describe("waitlist subscriptions", () => {
  it("rejects unknown models (400)", async () => {
    const { service } = setup();
    await expect(service.subscribe(student(), "mdl-unknown", log)).rejects.toMatchObject({ status: 400 });
  });

  it("subscribing twice keeps a single subscription", async () => {
    const { service, subscriptions } = setup();
    await service.subscribe(student(), "mdl-laptop", log);
    await service.subscribe(student(), "mdl-laptop", log);
    expect(await subscriptions.listActiveForModel("mdl-laptop")).toHaveLength(1);
  });
});

describe("resilience", () => {
  it("reserve fails cleanly when the catalogue is down and creates no loan", async () => {
    const { service, catalogue, loans } = setup();
    catalogue.down = true;
    await expect(service.reserve(student(), "mdl-laptop", "k", log)).rejects.toMatchObject({ status: 503 });
    expect(loans.loans.size).toBe(0);
  });

  it("readiness reports catalogue degradation without failing", async () => {
    const { service, catalogue } = setup();
    catalogue.down = true;
    expect(await service.ready(log)).toEqual({ catalogue: false });
  });
});
