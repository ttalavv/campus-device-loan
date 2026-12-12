import { describe, expect, it } from "vitest";
import { conflict, createLogger, CORRELATION_HEADER, execute, resolveCorrelationId, type RequestContext } from "@cdl/shared";

function ctx(lines: string[], correlationId = "corr-12345678"): RequestContext {
  const sink = { log: (l: unknown) => lines.push(String(l)), warn: (l: unknown) => lines.push(String(l)), error: (l: unknown) => lines.push(String(l)) };
  return {
    method: "GET",
    url: "http://x/api/test",
    params: {},
    query: new URLSearchParams(),
    headers: new Headers(),
    body: async () => ({}),
    log: createLogger("svc", correlationId, sink),
    correlationId,
  };
}

describe("correlation ids", () => {
  it("reuses a well-formed incoming id", () => {
    expect(resolveCorrelationId("abc-12345678")).toBe("abc-12345678");
  });
  it("generates a new id when missing or malformed (no log injection)", () => {
    expect(resolveCorrelationId(null)).toMatch(/^[0-9a-f-]{36}$/);
    expect(resolveCorrelationId("bad id\nwith newline")).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("HTTP wrapper", () => {
  it("returns the correlation id header and logs structured JSON", async () => {
    const lines: string[] = [];
    const res = await execute(async () => ({ body: { ok: true } }), ctx(lines));
    expect(res.status).toBe(200);
    expect((res.headers as Record<string, string>)[CORRELATION_HEADER]).toBe("corr-12345678");
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed.every((p) => p.correlationId === "corr-12345678" && p.service === "svc")).toBe(true);
    expect(parsed.find((p) => p.event === "request_completed")).toMatchObject({ status: 200 });
    expect(parsed.find((p) => p.metric === "http_request_duration_ms")).toBeDefined();
  });

  it("maps domain errors to problem+json", async () => {
    const res = await execute(async () => {
      throw conflict("No devices", "unavailable");
    }, ctx([]));
    expect(res.status).toBe(409);
    expect(res.jsonBody).toMatchObject({ status: 409, title: "unavailable", detail: "No devices", correlationId: "corr-12345678" });
  });

  it("hides internal error details from callers but logs them", async () => {
    const lines: string[] = [];
    const res = await execute(async () => {
      throw new Error("secret connection string leaked");
    }, ctx(lines));
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.jsonBody)).not.toContain("secret");
    expect(lines.some((l) => l.includes("unhandled_error"))).toBe(true);
  });
});
