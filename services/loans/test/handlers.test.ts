import { describe, expect, it } from "vitest";
import { InMemoryLoansRepository, InMemoryNotificationStore, InMemorySubscriptionRepository } from "../src/data/memoryRepository.js";
import { LoansService } from "../src/domain/loansService.js";
import { createLoansHandlers, createNotificationJob } from "../src/handlers.js";
import { MockEmailSender } from "../src/notifications/emailSender.js";
import { InMemoryNotificationQueue } from "../src/notifications/queue.js";
import { FakeCatalogueClient } from "./fakes.js";
import { createTestIdP } from "../../../tests/helpers/auth.js";
import { invoke } from "../../../tests/helpers/http.js";
import { createLogger, silentLogger } from "@cdl/shared";

describe("Loans HTTP endpoints - authentication and RBAC", async () => {
  const idp = await createTestIdP();
  const make = () => {
    const service = new LoansService({
      loans: new InMemoryLoansRepository(),
      subscriptions: new InMemorySubscriptionRepository(),
      catalogue: new FakeCatalogueClient(),
      queue: new InMemoryNotificationQueue(),
    });
    return createLoansHandlers({ service, auth: idp.authenticator, version: "test" });
  };
  const asStudent = async () => ({ authorization: await idp.bearer({ roles: ["student"] }) });
  const asStaff = async () => ({ authorization: await idp.bearer({ sub: "auth0|staff", roles: ["staff"] }) });

  it("401 without a token", async () => {
    const h = make();
    expect((await invoke(h.reserve, { method: "POST", body: { modelId: "mdl-laptop" } })).status).toBe(401);
    expect((await invoke(h.myLoans)).status).toBe(401);
  });

  it("student can reserve (201) and replay returns 200", async () => {
    const h = make();
    const headers = { ...(await asStudent()), "idempotency-key": "abc" };
    const first = await invoke(h.reserve, { method: "POST", body: { modelId: "mdl-laptop" }, headers });
    expect(first.status).toBe(201);
    expect(first.json.dueDate).toBeDefined();
    const second = await invoke(h.reserve, { method: "POST", body: { modelId: "mdl-laptop" }, headers });
    expect(second.status).toBe(200);
    expect(second.json.id).toBe(first.json.id);
  });

  it("student cannot mark a loan collected or returned (403)", async () => {
    const h = make();
    const res = await invoke(h.reserve, { method: "POST", body: { modelId: "mdl-laptop" }, headers: await asStudent() });
    const params = { loanId: res.json.id };
    expect((await invoke(h.collect, { method: "POST", params, headers: await asStudent() })).status).toBe(403);
    expect((await invoke(h.returnLoan, { method: "POST", params, headers: await asStudent() })).status).toBe(403);
    expect((await invoke(h.allLoans, { headers: await asStudent() })).status).toBe(403);
  });

  it("staff cannot reserve devices or subscribe (403)", async () => {
    const h = make();
    expect((await invoke(h.reserve, { method: "POST", body: { modelId: "mdl-laptop" }, headers: await asStaff() })).status).toBe(403);
    expect((await invoke(h.subscribe, { method: "POST", body: { modelId: "mdl-laptop" }, headers: await asStaff() })).status).toBe(403);
  });

  it("staff full flow: list reserved -> collect -> return", async () => {
    const h = make();
    const r = await invoke(h.reserve, { method: "POST", body: { modelId: "mdl-laptop" }, headers: await asStudent() });
    const list = await invoke(h.allLoans, { query: { status: "reserved" }, headers: await asStaff() });
    expect(list.json.items).toHaveLength(1);
    const c = await invoke(h.collect, { method: "POST", params: { loanId: r.json.id }, headers: await asStaff() });
    expect(c.status).toBe(200);
    expect(c.json.collectedAt).toBeTruthy();
    const ret = await invoke(h.returnLoan, { method: "POST", params: { loanId: r.json.id }, headers: await asStaff() });
    expect(ret.status).toBe(200);
    expect(ret.json.loan.returnedAt).toBeTruthy();
  });

  it("validates input (400)", async () => {
    const h = make();
    expect((await invoke(h.reserve, { method: "POST", body: {}, headers: await asStudent() })).status).toBe(400);
    expect((await invoke(h.allLoans, { query: { status: "bogus" }, headers: await asStaff() })).status).toBe(400);
  });

  it("student sees only their own loans", async () => {
    const h = make();
    await invoke(h.reserve, { method: "POST", body: { modelId: "mdl-laptop" }, headers: await asStudent() });
    const other = { authorization: await idp.bearer({ sub: "auth0|other", roles: ["student"] }) };
    expect((await invoke(h.myLoans, { headers: other })).json.items).toHaveLength(0);
    expect((await invoke(h.myLoans, { headers: await asStudent() })).json.items).toHaveLength(1);
  });
});

describe("notification job (queue trigger)", () => {
  it("sends the (mock) email, stores evidence and emits a duration metric", async () => {
    const store = new InMemoryNotificationStore();
    const lines: string[] = [];
    const job = createNotificationJob(new MockEmailSender(store), (cid) =>
      createLogger("loans", cid, { log: (l: unknown) => lines.push(String(l)), warn: () => {}, error: () => {} }),
    );
    await job({
      id: "n1",
      kind: "model_available",
      to: "s@uni.ac.uk",
      userId: "u",
      subject: "Available",
      body: "b",
      modelId: "mdl-laptop",
      correlationId: "corr-1",
      createdAt: new Date().toISOString(),
    });
    expect(store.sent).toHaveLength(1);
    expect(store.sent[0]).toMatchObject({ channel: "mock-email", to: "s@uni.ac.uk" });
    expect(lines.some((l) => l.includes("notification_job_duration_ms"))).toBe(true);
  });

  it("rethrows on failure so the runtime retries / poison-queues the message", async () => {
    const job = createNotificationJob({ send: async () => { throw new Error("smtp down"); } }, () => silentLogger());
    await expect(job({ id: "n", kind: "return_confirmed", to: null, userId: "u", subject: "s", body: "b", modelId: "m", correlationId: "c", createdAt: "" })).rejects.toThrow("smtp down");
  });
});
