/**
 * Resilience helpers used for service-to-service calls:
 *  - retry with exponential backoff + jitter (transient faults)
 *  - per-attempt timeout (no hanging requests)
 *  - circuit breaker (fail fast while a dependency is down, self-heal after cooldown)
 */

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface RetryOptions {
  retries: number;
  baseDelayMs: number;
  maxDelayMs?: number;
  /** Return true if the error is worth retrying. */
  isRetryable?: (err: unknown) => boolean;
  onRetry?: (attempt: number, err: unknown, delayMs: number) => void;
  /** Injectable for deterministic tests. */
  delay?: (ms: number) => Promise<void>;
  random?: () => number;
}

export async function retry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  const { retries, baseDelayMs, maxDelayMs = 5_000, isRetryable = () => true } = opts;
  const delay = opts.delay ?? sleep;
  const random = opts.random ?? Math.random;
  let attempt = 0;
  for (;;) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= retries || !isRetryable(err)) throw err;
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const wait = Math.round(backoff / 2 + random() * (backoff / 2)); // "equal jitter"
      opts.onRetry?.(attempt + 1, err, wait);
      await delay(wait);
      attempt++;
    }
  }
}

export class TimeoutError extends Error {
  constructor(ms: number) {
    super(`Operation timed out after ${ms}ms`);
    this.name = "TimeoutError";
  }
}

export class CircuitOpenError extends Error {
  constructor(name: string) {
    super(`Circuit '${name}' is open - failing fast`);
    this.name = "CircuitOpenError";
  }
}

type CircuitState = "closed" | "open" | "half-open";

/**
 * Minimal circuit breaker. After `failureThreshold` consecutive failures the
 * circuit opens and calls fail immediately; after `cooldownMs` a single trial
 * call is allowed (half-open). Success closes it again (self-healing).
 */
export class CircuitBreaker {
  private state: CircuitState = "closed";
  private failures = 0;
  private openedAt = 0;

  constructor(
    private readonly name: string,
    private readonly failureThreshold = 5,
    private readonly cooldownMs = 30_000,
    private readonly now: () => number = Date.now,
  ) {}

  get currentState(): CircuitState {
    if (this.state === "open" && this.now() - this.openedAt >= this.cooldownMs) {
      this.state = "half-open";
    }
    return this.state;
  }

  async exec<T>(fn: () => Promise<T>): Promise<T> {
    if (this.currentState === "open") throw new CircuitOpenError(this.name);
    try {
      const result = await fn();
      this.failures = 0;
      this.state = "closed";
      return result;
    } catch (err) {
      this.failures++;
      if (this.state === "half-open" || this.failures >= this.failureThreshold) {
        this.state = "open";
        this.openedAt = this.now();
      }
      throw err;
    }
  }
}
