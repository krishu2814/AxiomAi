import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  CircuitBreaker,
  CircuitOpenError,
  isTransientError,
  calculateBackoffDelay,
  withRetryAndJitter,
  getCircuitBreaker,
  resetAllCircuitBreakersForTests
} from "../../src/utils/circuitBreaker";
import { LLMService } from "../../src/services/llmService";
import { SearchService } from "../../src/services/searchService";
import { CacheService } from "../../src/services/cacheService";
import { env } from "../../src/config/env";

describe("Circuit Breaker & Resilience Utilities", () => {
  const noOpSleep = async () => {};

  beforeEach(async () => {
    vi.restoreAllMocks();
    resetAllCircuitBreakersForTests();
    await CacheService.clear();
  });

  describe("isTransientError & calculateBackoffDelay", () => {
    it("should identify HTTP 429, 5xx, and network errors as transient", () => {
      expect(isTransientError({ status: 429, message: "Rate limited" })).toBe(true);
      expect(isTransientError({ status: 500, message: "Internal error" })).toBe(true);
      expect(isTransientError({ status: 503, message: "Unavailable" })).toBe(true);
      expect(isTransientError({ code: "ECONNRESET", message: "socket reset" })).toBe(true);
      expect(isTransientError(new Error("OpenAI API returned 429 Too Many Requests"))).toBe(true);

      // Non-transient client errors should not trigger retries
      expect(isTransientError({ status: 400, message: "Bad request" })).toBe(false);
      expect(isTransientError({ status: 401, message: "Unauthorized" })).toBe(false);
    });

    it("should compute bounded exponential backoff delays with jitter", () => {
      expect(calculateBackoffDelay(0, 100, 1000, () => 0)).toBe(100);
      expect(calculateBackoffDelay(1, 100, 1000, () => 0)).toBe(200);
      expect(calculateBackoffDelay(2, 100, 1000, () => 1)).toBe(520);
      expect(calculateBackoffDelay(10, 100, 1000, () => 1)).toBe(1000);
    });
  });

  describe("withRetryAndJitter", () => {
    it("should retry transient 429/500 failures and resolve when upstream recovers", async () => {
      let attempts = 0;
      const result = await withRetryAndJitter(
        async () => {
          attempts += 1;
          if (attempts === 1) {
            const err: any = new Error("Rate limit exceeded");
            err.status = 429;
            throw err;
          }
          if (attempts === 2) {
            const err: any = new Error("Upstream 500");
            err.status = 500;
            throw err;
          }
          return "recovered-ok";
        },
        { retryAttempts: 3, baseDelayMs: 10, maxDelayMs: 50, sleepFn: noOpSleep }
      );

      expect(result).toBe("recovered-ok");
      expect(attempts).toBe(3);
    });

    it("should fail immediately without retries for non-transient 400 errors", async () => {
      let attempts = 0;
      await expect(
        withRetryAndJitter(
          async () => {
            attempts += 1;
            const err: any = new Error("Malformed schema");
            err.status = 400;
            throw err;
          },
          { retryAttempts: 3, sleepFn: noOpSleep }
        )
      ).rejects.toThrow("Malformed schema");

      expect(attempts).toBe(1);
    });
  });

  describe("CircuitBreaker state transitions", () => {
    it("should open after threshold failures, short-circuit to fallback, and recover after cooldown", async () => {
      const breaker = new CircuitBreaker({
        name: "test-api",
        failureThreshold: 2,
        cooldownMs: 100,
        retryAttempts: 0,
        sleepFn: noOpSleep
      });

      const upstreamFail = async () => {
        throw new Error("Service 503");
      };

      // Failure 1 -> still CLOSED
      const res1 = await breaker.execute(upstreamFail, () => "fallback-1");
      expect(res1).toBe("fallback-1");
      expect(breaker.getState()).toBe("CLOSED");

      // Failure 2 -> trips OPEN
      const res2 = await breaker.execute(upstreamFail, () => "fallback-2");
      expect(res2).toBe("fallback-2");
      expect(breaker.getState()).toBe("OPEN");

      // Subsequent call while OPEN short-circuits without invoking upstream operation
      const spyOp = vi.fn().mockResolvedValue("should-not-run");
      const shortCircuitRes = await breaker.execute(spyOp, () => "short-circuited");
      expect(shortCircuitRes).toBe("short-circuited");
      expect(spyOp).not.toHaveBeenCalled();

      // Calling without fallback while OPEN throws CircuitOpenError
      await expect(breaker.execute(spyOp)).rejects.toBeInstanceOf(CircuitOpenError);

      // Advance past cooldown and confirm HALF_OPEN -> CLOSED recovery on success
      await new Promise((r) => setTimeout(r, 120));
      expect(breaker.getState()).toBe("HALF_OPEN");

      const recovered = await breaker.execute(async () => "healthy-response");
      expect(recovered).toBe("healthy-response");
      expect(breaker.getState()).toBe("CLOSED");
    });
  });

  describe("Service Resilience Integration", () => {
    it("should degrade gracefully on simulated OpenAI 429 errors without crashing", async () => {
      // Pre-configure fast sleep on openai breaker so test runs instantaneously
      getCircuitBreaker("openai", {
        failureThreshold: 2,
        cooldownMs: 5000,
        retryAttempts: 1,
        baseDelayMs: 1,
        sleepFn: noOpSleep
      });

      const rateLimitErr: any = new Error("OpenAI 429 rate limit reached");
      rateLimitErr.status = 429;

      const output = await LLMService.invokeWithResilience(
        "openai",
        async () => {
          throw rateLimitErr;
        },
        () => "fallback-summary"
      );

      expect(output).toBe("fallback-summary");
      expect(getCircuitBreaker("openai").getMetrics().totalFailures).toBe(1);
    });

    it("should fall back cleanly on simulated Tavily HTTP 500 outage", async () => {
      const originalKey = env.TAVILY_API_KEY;
      env.TAVILY_API_KEY = "tvly-test-key";

      getCircuitBreaker("tavily", {
        failureThreshold: 3,
        cooldownMs: 5000,
        retryAttempts: 1,
        baseDelayMs: 1,
        sleepFn: noOpSleep
      });

      vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: false,
        status: 500,
        statusText: "Internal Server Error"
      } as any);

      try {
        const results = await SearchService.search("Resilient RAG Pipelines", { maxResults: 2 });
        expect(results).toHaveLength(2);
        expect(results[0].url).toContain("https://example.org/research/");
        expect(getCircuitBreaker("tavily").getMetrics().totalFailures).toBe(1);
      } finally {
        env.TAVILY_API_KEY = originalKey;
      }
    });
  });
});
