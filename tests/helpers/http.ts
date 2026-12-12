import { execute, silentLogger, type Handler, type RequestContext } from "@cdl/shared";
import type { HttpResponseInit } from "@azure/functions";

/** Build a RequestContext like the Functions adapter does, and run it through `execute`. */
export async function invoke(
  handler: Handler,
  opts: {
    method?: string;
    url?: string;
    params?: Record<string, string>;
    query?: Record<string, string>;
    headers?: Record<string, string>;
    body?: unknown;
    correlationId?: string;
  } = {},
): Promise<HttpResponseInit & { json: any }> {
  const headers = new Headers(opts.headers ?? {});
  const correlationId = opts.correlationId ?? "test-correlation-id";
  const req: RequestContext = {
    method: opts.method ?? "GET",
    url: opts.url ?? "http://localhost/api",
    params: opts.params ?? {},
    query: new URLSearchParams(opts.query ?? {}),
    headers,
    body: async () => opts.body,
    log: silentLogger(correlationId),
    correlationId,
  };
  const res = await execute(handler, req);
  return { ...res, json: res.jsonBody };
}

/** A fixed clock for deterministic dates. */
export const fixedNow = (iso = "2026-12-14T10:00:00.000Z") => () => new Date(iso);
