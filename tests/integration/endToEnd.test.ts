import { beforeEach, describe, expect, it } from "vitest";
import { CircuitBreaker, type Handler } from "@cdl/shared";
import { InMemoryCatalogueRepository } from "../../services/catalogue/src/data/memoryRepository.js";
import { CatalogueService } from "../../services/catalogue/src/domain/catalogueService.js";
import { createCatalogueHandlers } from "../../services/catalogue/src/handlers.js";
import { HttpCatalogueClient } from "../../services/loans/src/clients/catalogueClient.js";
import {
  InMemoryLoansRepository,
  InMemoryNotificationStore,
  InMemorySubscriptionRepository,
} from "../../services/loans/src/data/memoryRepository.js";
import { LoansService } from "../../services/loans/src/domain/loansService.js";
import { createLoansHandlers, createNotificationJob } from "../../services/loans/src/handlers.js";
import { MockEmailSender } from "../../services/loans/src/notifications/emailSender.js";
import { InMemoryNotificationQueue } from "../../services/loans/src/notifications/queue.js";
import { silentLogger } from "@cdl/shared";
import { createTestIdP } from "../helpers/auth.js";
import { invoke } from "../helpers/http.js";
import { testCatalogue } from "../helpers/seed.js";

/**
 * Integration tests: the Loans service talks to the Catalogue service through
 * its real HTTP client (JSON, status codes, headers, M2M bearer token, retries).
 * Only the network hop is replaced: `fetch` is routed into the Catalogue's real
 * HTTP handlers. Both services validate real signed JWTs.
 */
describe("Loans <-> Catalogue integration", async () => {
  const idp = await createTestIdP();

  let catalogueRepo: InMemoryCatalogueRepository;
  let catalogue: ReturnType<typeof createCatalogueHandlers>;
  let loans: ReturnType<typeof createLoansHandlers>;
  let queue: InMemoryNotificationQueue;
  let catalogueDown: boolean;
  let catalogueCalls: Array<{ path: string; correlationId: string | null; auth: string | null }>;

  // Routes HTTP requests from the Loans client to the Catalogue handlers.
  const fakeNetwork: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    catalogueCalls.push({ path: url.pathname, correlationId: headers.get("x-correlation-id"), auth: headers.get("authorization") });
    if (catalogueDown) throw new Error("ECONNREFUSED");
    const routes: Array<[RegExp, string, Handler]> = [
      [/^\/api\/devices$/, "GET", catalogue.listDevices],
      [/^\/api\/health$/, "GET", catalogue.health],
      [/^\/api\/internal\/models\/([^/]+)\/reservations$/, "POST", catalogue.reserve],
      [/^\/api\/internal\/models\/([^/]+)\/reservations\/([^/]+)$/, "DELETE", catalogue.release],
    ];
    for (const [re, method, handler] of routes) {
      const m = url.pathname.match(re);
      if (m && method === (init?.method ?? "GET")) {
        const res = await invoke(handler, {
          method,
          params: { modelId: decodeURIComponent(m[1] ?? ""), loanId: decodeURIComponent(m[2] ?? "") },
          headers: Object.fromEntries(headers.entries()),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
          correlationId: headers.get("x-correlation-id") ?? undefined,
        });
        return new Response(JSON.stringify(res.jsonBody ?? {}), { status: res.status });
      }
    }
    return new Response("{}", { status: 404 });
  };

  beforeEach(async () => {
    catalogueDown = false;
    catalogueCalls = [];
    catalogueRepo = new InMemoryCatalogueRepository(testCatalogue({ "mdl-laptop": 2, "mdl-tablet": 1 }));
    catalogue = createCatalogueHandlers({ service: new CatalogueService(catalogueRepo), auth: idp.authenticator, version: "it" });
    queue = new InMemoryNotificationQueue();
    const m2m = await idp.token({ m2m: true });
    loans = createLoansHandlers({
      service: new LoansService({
        loans: new InMemoryLoansRepository(),
        subscriptions: new InMemorySubscriptionRepository(),
        queue,
        catalogue: new HttpCatalogueClient({
          baseUrl: "https://catalogue.test",
          tokens: { getToken: async () => m2m },
          fetchImpl: fakeNetwork,
          retries: 1,
          breaker: new CircuitBreaker("catalogue", 50, 1000),
        }),
      }),
      auth: idp.authenticator,
      version: "it",
    });
  });

  const student = async (n: number) => ({
    authorization: await idp.bearer({ sub: `auth0|s${n}`, roles: ["student"], email: `s${n}@uni.ac.uk` }),
  });
  const staff = async () => ({ authorization: await idp.bearer({ sub: "auth0|staff", roles: ["staff"] }) });

  it("full scenario: browse -> availability -> reserve -> collect -> return -> waitlist notified -> emails sent", async () => {
    // Unauthenticated browse
    const browse = await invoke(catalogue.listDevices);
    expect(browse.json.items.map((i: any) => i.id)).toContain("mdl-tablet");

    // Student 1 reserves the only tablet
    const r = await invoke(loans.reserve, {
      method: "POST",
      body: { modelId: "mdl-tablet" },
      headers: { ...(await student(1)), "idempotency-key": "k1" },
      correlationId: "corr-e2e-0001",
    });
    expect(r.status).toBe(201);
    // The correlation id travelled from Loans to Catalogue together with the M2M token
    expect(catalogueCalls[0]).toMatchObject({ correlationId: "corr-e2e-0001" });
    expect(catalogueCalls[0].auth).toMatch(/^Bearer /);

    // Availability now shows 0 tablets
    const avail = await invoke(catalogue.listAvailability, { headers: await student(2) });
    expect(avail.json.items.find((i: any) => i.id === "mdl-tablet").availableDevices).toBe(0);

    // Student 2 cannot reserve (409) and joins the waitlist
    const r2 = await invoke(loans.reserve, { method: "POST", body: { modelId: "mdl-tablet" }, headers: await student(2) });
    expect(r2.status).toBe(409);
    expect((await invoke(loans.subscribe, { method: "POST", body: { modelId: "mdl-tablet" }, headers: await student(2) })).status).toBe(201);

    // Staff marks collected, then returned
    expect((await invoke(loans.collect, { method: "POST", params: { loanId: r.json.id }, headers: await staff() })).status).toBe(200);
    const ret = await invoke(loans.returnLoan, { method: "POST", params: { loanId: r.json.id }, headers: await staff() });
    expect(ret.status).toBe(200);
    expect(ret.json.waitlistNotified).toBe(1);

    // Tablet is available again
    const after = await invoke(catalogue.listAvailability, { headers: await student(2) });
    expect(after.json.items.find((i: any) => i.id === "mdl-tablet").availableDevices).toBe(1);

    // Async job delivers all queued notifications (mock email)
    const store = new InMemoryNotificationStore();
    const job = createNotificationJob(new MockEmailSender(store), (cid) => silentLogger(cid));
    for (const m of queue.messages) await job(m);
    expect(store.sent.map((s) => [s.kind, s.to])).toEqual(
      expect.arrayContaining([
        ["collection_confirmed", "s1@uni.ac.uk"],
        ["return_confirmed", "s1@uni.ac.uk"],
        ["model_available", "s2@uni.ac.uk"],
      ]),
    );
  });

  it("cross-service concurrency: 25 students race for 2 laptops => 2 loans, 23 x 409", async () => {
    const responses = await Promise.all(
      Array.from({ length: 25 }, async (_, i) =>
        invoke(loans.reserve, { method: "POST", body: { modelId: "mdl-laptop" }, headers: await student(i) }),
      ),
    );
    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(2);
    expect(statuses.filter((s) => s === 409)).toHaveLength(23);
    const devices = new Set(responses.filter((r) => r.status === 201).map((r) => r.json.deviceId));
    expect(devices.size).toBe(2);
  });

  it("idempotent retry from the client does not claim a second device", async () => {
    const headers = { ...(await student(1)), "idempotency-key": "same" };
    const a = await invoke(loans.reserve, { method: "POST", body: { modelId: "mdl-laptop" }, headers });
    const b = await invoke(loans.reserve, { method: "POST", body: { modelId: "mdl-laptop" }, headers });
    expect([a.status, b.status]).toEqual([201, 200]);
    const reserved = (await catalogueRepo.listDevices("mdl-laptop")).filter((d) => d.status === "reserved");
    expect(reserved).toHaveLength(1);
  });

  it("graceful degradation: Catalogue outage => Loans answers 503 problem+json, reads still work", async () => {
    // a student already has a loan
    await invoke(loans.reserve, { method: "POST", body: { modelId: "mdl-laptop" }, headers: await student(1) });
    catalogueDown = true;
    const res = await invoke(loans.reserve, { method: "POST", body: { modelId: "mdl-laptop" }, headers: await student(2) });
    expect(res.status).toBe(503);
    expect(res.json.title).toBe("service_unavailable");
    // Loans' own data still served
    expect((await invoke(loans.myLoans, { headers: await student(1) })).json.items).toHaveLength(1);
    // readiness shows degraded instead of failing
    expect((await invoke(loans.ready)).json.checks.catalogue).toBe("unreachable");
  });

  it("a student token cannot be replayed against the Catalogue internal API", async () => {
    const res = await invoke(catalogue.reserve, {
      method: "POST",
      params: { modelId: "mdl-laptop" },
      body: { loanId: "loan-hacker-01" },
      headers: await student(9),
    });
    expect(res.status).toBe(403);
  });
});
