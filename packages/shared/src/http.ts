import type { HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { randomUUID } from "node:crypto";
import { ZodError, type ZodSchema } from "zod";
import { badRequest, HttpError } from "./errors.js";
import { createLogger, type Logger, type LogSink } from "./logger.js";

export const CORRELATION_HEADER = "x-correlation-id";

/** What our handlers receive - decoupled from Azure Functions so they are easy to unit test. */
export interface RequestContext {
  method: string;
  url: string;
  params: Record<string, string>;
  query: URLSearchParams;
  headers: { get(name: string): string | null };
  body: () => Promise<unknown>;
  log: Logger;
  correlationId: string;
}

export interface HandlerResult {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export type Handler = (req: RequestContext) => Promise<HandlerResult>;

/** Accept an incoming correlation id if it looks sane, otherwise create one. */
export function resolveCorrelationId(incoming: string | null | undefined): string {
  if (incoming && /^[A-Za-z0-9._-]{8,128}$/.test(incoming)) return incoming;
  return randomUUID();
}

export function parseBody<T>(schema: ZodSchema<T>, value: unknown): T {
  try {
    return schema.parse(value);
  } catch (err) {
    if (err instanceof ZodError) throw badRequest("Request body is invalid", err.flatten());
    throw err;
  }
}

/**
 * Wraps a handler with the cross-cutting concerns every endpoint needs:
 * correlation id propagation, structured request logging, a duration metric,
 * and consistent problem+json error responses (no stack traces leaked).
 */
export function withHttp(service: string, operation: string, handler: Handler) {
  return async (request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> => {
    const correlationId = resolveCorrelationId(request.headers.get(CORRELATION_HEADER));
    const sink: LogSink = {
      log: (...a) => context.log(...a),
      warn: (...a) => context.warn(...a),
      error: (...a) => context.error(...a),
    };
    const log = createLogger(service, correlationId, sink, { operation, invocationId: context.invocationId });

    const req: RequestContext = {
      method: request.method,
      url: request.url,
      params: request.params as Record<string, string>,
      query: request.query as unknown as URLSearchParams,
      headers: request.headers,
      body: async () => {
        try {
          return await request.json();
        } catch {
          throw badRequest("Body must be valid JSON");
        }
      },
      log,
      correlationId,
    };
    return execute(handler, req);
  };
}

/** Executes a handler and maps the result/errors. Exported for tests. */
export async function execute(handler: Handler, req: RequestContext): Promise<HttpResponseInit> {
  const started = performance.now();
  let status = 500;
  try {
    const result = await handler(req);
    status = result.status ?? 200;
    return {
      status,
      jsonBody: result.body,
      headers: { [CORRELATION_HEADER]: req.correlationId, ...result.headers },
    };
  } catch (err) {
    if (err instanceof HttpError) {
      status = err.status;
      if (status >= 500) req.log.error("request_failed", { status, code: err.code, message: err.message });
      else req.log.warn("request_rejected", { status, code: err.code, message: err.message });
      return problem(status, err.code, err.message, req.correlationId, err.details);
    }
    status = 500;
    req.log.error("unhandled_error", {
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    return problem(500, "internal_error", "An unexpected error occurred", req.correlationId);
  } finally {
    const durationMs = Math.round(performance.now() - started);
    req.log.info("request_completed", { method: req.method, status, durationMs });
    req.log.metric("http_request_duration_ms", durationMs, { status });
  }
}

function problem(status: number, code: string, detail: string, correlationId: string, errors?: unknown): HttpResponseInit {
  return {
    status,
    headers: { "content-type": "application/problem+json", [CORRELATION_HEADER]: correlationId },
    jsonBody: { type: `https://cdl.app/problems/${code}`, title: code, status, detail, correlationId, errors },
  };
}
