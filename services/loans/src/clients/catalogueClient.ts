import {
  CircuitBreaker,
  CircuitOpenError,
  CORRELATION_HEADER,
  conflict,
  HttpError,
  notFound,
  retry,
  serviceUnavailable,
  TimeoutError,
  type Logger,
} from "@cdl/shared";
import type { TokenProvider } from "./tokenProvider.js";

export interface ReservedDevice {
  deviceId: string;
  assetTag: string;
}

/** Port: how the Loans service talks to the Catalogue service. */
export interface CatalogueClient {
  reserve(modelId: string, loanId: string, log: Logger): Promise<ReservedDevice>;
  release(modelId: string, loanId: string, log: Logger): Promise<void>;
  modelExists(modelId: string, log: Logger): Promise<boolean>;
  health(log: Logger): Promise<boolean>;
}

class TransientError extends Error {}

export interface HttpCatalogueClientOptions {
  baseUrl: string;
  tokens: TokenProvider;
  timeoutMs?: number;
  retries?: number;
  fetchImpl?: typeof fetch;
  breaker?: CircuitBreaker;
}

/**
 * HTTP/JSON client for the Catalogue service with:
 *  - OAuth2 client-credentials (M2M) bearer token
 *  - correlation-id propagation
 *  - per-attempt timeout, retries with backoff on 5xx/429/network errors
 *  - a circuit breaker so a dead Catalogue doesn't tie up every request
 * Retrying reserve is safe because the Catalogue reserve endpoint is idempotent per loanId.
 */
export class HttpCatalogueClient implements CatalogueClient {
  private readonly fetchImpl: typeof fetch;
  private readonly breaker: CircuitBreaker;

  constructor(private readonly opts: HttpCatalogueClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.breaker = opts.breaker ?? new CircuitBreaker("catalogue", 5, 30_000);
  }

  async reserve(modelId: string, loanId: string, log: Logger) {
    const res = await this.call(
      "POST",
      `/api/internal/models/${encodeURIComponent(modelId)}/reservations`,
      log,
      { loanId },
      true,
    );
    return (await res.json()) as ReservedDevice;
  }

  async release(modelId: string, loanId: string, log: Logger) {
    await this.call(
      "DELETE",
      `/api/internal/models/${encodeURIComponent(modelId)}/reservations/${encodeURIComponent(loanId)}`,
      log,
      undefined,
      true,
    );
  }

  async modelExists(modelId: string, log: Logger) {
    const res = await this.call("GET", `/api/devices`, log, undefined, false);
    const body = (await res.json()) as { items: Array<{ id: string }> };
    return body.items.some((m) => m.id === modelId);
  }

  async health(log: Logger) {
    try {
      await this.call("GET", `/api/health`, log, undefined, false);
      return true;
    } catch {
      return false;
    }
  }

  private async call(method: string, path: string, log: Logger, body: unknown, authenticated: boolean) {
    const timeoutMs = this.opts.timeoutMs ?? 5_000;
    try {
      return await this.breaker.exec(() =>
        retry(
          async () => {
            const headers: Record<string, string> = {
              [CORRELATION_HEADER]: log.correlationId,
              accept: "application/json",
            };
            if (body !== undefined) headers["content-type"] = "application/json";
            if (authenticated) headers.authorization = `Bearer ${await this.opts.tokens.getToken()}`;

            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), timeoutMs);
            let res: Response;
            try {
              res = await this.fetchImpl(new URL(path, this.opts.baseUrl), {
                method,
                headers,
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: ctrl.signal,
              });
            } catch (err) {
              if ((err as Error).name === "AbortError") throw new TransientError(new TimeoutError(timeoutMs).message);
              throw new TransientError(`Network error: ${(err as Error).message}`);
            } finally {
              clearTimeout(timer);
            }

            if (res.status >= 500 || res.status === 429) {
              throw new TransientError(`Catalogue responded ${res.status}`);
            }
            if (!res.ok) {
              const problem = (await res.json().catch(() => ({}))) as { detail?: string; title?: string };
              if (res.status === 409) throw conflict(problem.detail ?? "Conflict", problem.title ?? "unavailable");
              if (res.status === 404) throw notFound(problem.detail);
              throw new HttpError(502, "bad_gateway", `Catalogue rejected the request (${res.status})`);
            }
            return res;
          },
          {
            retries: this.opts.retries ?? 3,
            baseDelayMs: 200,
            isRetryable: (e) => e instanceof TransientError,
            onRetry: (attempt, err, delayMs) =>
              log.warn("catalogue_retry", { attempt, delayMs, reason: (err as Error).message, path }),
          },
        ),
      );
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (err instanceof CircuitOpenError) {
        log.error("catalogue_circuit_open", { path });
      } else {
        log.error("catalogue_unavailable", { path, reason: (err as Error).message });
      }
      throw serviceUnavailable("The catalogue service is temporarily unavailable, please try again shortly");
    }
  }
}
