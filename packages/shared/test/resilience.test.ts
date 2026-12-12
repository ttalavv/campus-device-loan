import { describe, expect, it, vi } from "vitest";
import { CircuitBreaker, CircuitOpenError, retry } from "@cdl/shared";

const noDelay = async () => {};

describe("retry with exponential backoff", () => {
  it("retries transient failures and eventually succeeds", async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error("t1")).mockRejectedValueOnce(new Error("t2")).mockResolvedValue("ok");
    await expect(retry(fn, { retries: 3, baseDelayMs: 10, delay: noDelay })).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("gives up after the configured number of retries", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("down"));
    await expect(retry(fn, { retries: 2, baseDelayMs: 10, delay: noDelay })).rejects.toThrow("down");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("does not retry non-retryable errors", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("400"));
    await expect(retry(fn, { retries: 5, baseDelayMs: 10, delay: noDelay, isRetryable: () => false })).rejects.toThrow();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("backs off exponentially (with jitter) and caps the delay", async () => {
    const delays: number[] = [];
    const fn = vi.fn().mockRejectedValue(new Error("x"));
    await retry(fn, {
      retries: 4,
      baseDelayMs: 100,
      maxDelayMs: 500,
      random: () => 1, // max jitter => full backoff
      delay: async (ms) => void delays.push(ms),
    }).catch(() => {});
    expect(delays).toEqual([100, 200, 400, 500]);
  });
});

describe("circuit breaker", () => {
  it("opens after the failure threshold and fails fast", async () => {
    let now = 0;
    const cb = new CircuitBreaker("dep", 2, 1000, () => now);
    const failing = vi.fn().mockRejectedValue(new Error("boom"));
    await expect(cb.exec(failing)).rejects.toThrow("boom");
    await expect(cb.exec(failing)).rejects.toThrow("boom");
    expect(cb.currentState).toBe("open");
    await expect(cb.exec(failing)).rejects.toBeInstanceOf(CircuitOpenError);
    expect(failing).toHaveBeenCalledTimes(2); // third call never reached the dependency
  });

  it("self-heals: half-open after cooldown, closes on success", async () => {
    let now = 0;
    const cb = new CircuitBreaker("dep", 1, 1000, () => now);
    await cb.exec(() => Promise.reject(new Error("x"))).catch(() => {});
    expect(cb.currentState).toBe("open");
    now = 1500;
    expect(cb.currentState).toBe("half-open");
    await expect(cb.exec(async () => "ok")).resolves.toBe("ok");
    expect(cb.currentState).toBe("closed");
  });

  it("re-opens if the half-open trial fails", async () => {
    let now = 0;
    const cb = new CircuitBreaker("dep", 1, 1000, () => now);
    await cb.exec(() => Promise.reject(new Error("x"))).catch(() => {});
    now = 1500;
    await cb.exec(() => Promise.reject(new Error("still down"))).catch(() => {});
    expect(cb.currentState).toBe("open");
  });
});
