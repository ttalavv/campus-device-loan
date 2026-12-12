import { describe, expect, it, vi } from "vitest";
import { CircuitBreaker, silentLogger } from "@cdl/shared";
import { HttpCatalogueClient } from "../src/clients/catalogueClient.js";
import { ClientCredentialsTokenProvider } from "../src/clients/tokenProvider.js";

const log = silentLogger("corr-abc-123");
const tokens = { getToken: async () => "m2m-token" };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("HttpCatalogueClient - resilience", () => {
  it("sends the M2M bearer token and the correlation id", async () => {
    const fetchImpl = vi.fn(async () => json(201, { deviceId: "d1", assetTag: "A1" }));
    const client = new HttpCatalogueClient({ baseUrl: "https://cat", tokens, fetchImpl: fetchImpl as any });
    await client.reserve("mdl", "loan-1", log);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe("https://cat/api/internal/models/mdl/reservations");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer m2m-token");
    expect((init.headers as Record<string, string>)["x-correlation-id"]).toBe("corr-abc-123");
  });

  it("retries transient 503s and succeeds", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json(503, {}))
      .mockResolvedValueOnce(json(503, {}))
      .mockResolvedValue(json(201, { deviceId: "d1", assetTag: "A1" }));
    const client = new HttpCatalogueClient({ baseUrl: "https://cat", tokens, fetchImpl, retries: 3 });
    await expect(client.reserve("mdl", "loan-1", log)).resolves.toMatchObject({ deviceId: "d1" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("does not retry business errors - 409 is passed through", async () => {
    const fetchImpl = vi.fn(async () => json(409, { title: "unavailable", detail: "No devices" }));
    const client = new HttpCatalogueClient({ baseUrl: "https://cat", tokens, fetchImpl: fetchImpl as any });
    await expect(client.reserve("mdl", "loan-1", log)).rejects.toMatchObject({ status: 409, message: "No devices" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("times out slow responses and degrades to 503", async () => {
    const fetchImpl = vi.fn(
      (_url: unknown, init: RequestInit) =>
        new Promise<Response>((_, reject) =>
          init.signal!.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))),
        ),
    );
    const client = new HttpCatalogueClient({ baseUrl: "https://cat", tokens, fetchImpl: fetchImpl as any, timeoutMs: 20, retries: 1 });
    await expect(client.reserve("mdl", "loan-1", log)).rejects.toMatchObject({ status: 503 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("opens the circuit after repeated failures and stops calling the dependency", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const breaker = new CircuitBreaker("catalogue", 2, 60_000);
    const client = new HttpCatalogueClient({ baseUrl: "https://cat", tokens, fetchImpl: fetchImpl as any, retries: 0, breaker });
    await expect(client.reserve("m", "l", log)).rejects.toMatchObject({ status: 503 });
    await expect(client.reserve("m", "l", log)).rejects.toMatchObject({ status: 503 });
    const callsBefore = fetchImpl.mock.calls.length;
    await expect(client.reserve("m", "l", log)).rejects.toMatchObject({ status: 503 });
    expect(fetchImpl.mock.calls.length).toBe(callsBefore); // failed fast
  });
});

describe("ClientCredentialsTokenProvider", () => {
  it("caches tokens until shortly before expiry and de-duplicates refreshes", async () => {
    let now = 0;
    const fetchImpl = vi.fn(async () => json(200, { access_token: `t${fetchImpl.mock.calls.length}`, expires_in: 3600 }));
    const p = new ClientCredentialsTokenProvider({
      domain: "tenant.auth0.com",
      clientId: "id",
      clientSecret: "secret",
      audience: "https://cdl-api",
      fetchImpl: fetchImpl as any,
      now: () => now,
    });
    const [a, b] = await Promise.all([p.getToken(), p.getToken()]);
    expect(a).toBe(b);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now = 3_600_000 - 30_000; // inside the 60s refresh window
    await p.getToken();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const body = JSON.parse((fetchImpl.mock.calls[0] as any)[1].body);
    expect(body).toMatchObject({ grant_type: "client_credentials", audience: "https://cdl-api" });
  });
});
