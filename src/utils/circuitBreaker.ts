import { logger } from "./logger";

// Lifecycle states governed by the circuit breaker state machine
export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

// Configuration parameters controlling failure thresholds, backoff delays, and cooldowns
export interface CircuitBreakerOptions {
  name: string;
  failureThreshold?: number;
  cooldownMs?: number;
  retryAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

// Snapshot metrics exposing current breaker state and failure statistics
export interface CircuitBreakerMetrics {
  name: string;
  state: CircuitState;
  consecutiveFailures: number;
  totalFailures: number;
  totalSuccesses: number;
  lastFailureAt: number | null;
  nextAttemptAt: number | null;
}

// Specialized error thrown when an open circuit rejects an outgoing call without fallback
export class CircuitOpenError extends Error {
  public readonly breakerName: string;

  constructor(breakerName: string) {
    super(`Circuit breaker "${breakerName}" is OPEN; request short-circuited`);
    this.name = "CircuitOpenError";
    this.breakerName = breakerName;
  }
}

// Default asynchronous timer pause utility
export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Evaluates whether an error represents a transient outage worth retrying (e.g. HTTP 429 or 5xx)
export function isTransientError(err: any): boolean {
  if (!err) return false;

  const status = Number(err.status ?? err.statusCode ?? err?.response?.status ?? 0);
  if (status === 429 || (status >= 500 && status <= 599)) {
    return true;
  }

  const code = String(err.code || "").toUpperCase();
  if (["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(code)) {
    return true;
  }

  const msg = String(err.message || "").toLowerCase();
  return (
    msg.includes("429") ||
    msg.includes("rate limit") ||
    msg.includes("too many requests") ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("econnreset") ||
    msg.includes("500") ||
    msg.includes("502") ||
    msg.includes("503") ||
    msg.includes("504") ||
    msg.includes("service unavailable")
  );
}

// Calculates exponential backoff delay in milliseconds with randomized full jitter
export function calculateBackoffDelay(
  attempt: number,
  baseDelayMs = 200,
  maxDelayMs = 5000,
  randomFn: () => number = Math.random
): number {
  const exponential = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
  const jitter = Math.floor(exponential * 0.3 * randomFn());
  return Math.min(maxDelayMs, exponential + jitter);
}

// Executes an operation with exponential backoff and jitter across transient failures
export async function withRetryAndJitter<T>(
  operation: () => Promise<T>,
  options: {
    retryAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    sleepFn?: (ms: number) => Promise<void>;
    onRetry?: (attempt: number, delayMs: number, error: any) => void;
  } = {}
): Promise<T> {
  const retryAttempts = Math.max(0, options.retryAttempts ?? 2);
  const baseDelayMs = options.baseDelayMs ?? 200;
  const maxDelayMs = options.maxDelayMs ?? 5000;
  const sleep = options.sleepFn ?? defaultSleep;

  let lastError: any;
  for (let attempt = 0; attempt <= retryAttempts; attempt++) {
    try {
      return await operation();
    } catch (err: any) {
      lastError = err;
      const canRetry = attempt < retryAttempts && isTransientError(err);
      if (!canRetry) {
        throw err;
      }

      const delayMs = calculateBackoffDelay(attempt, baseDelayMs, maxDelayMs);
      options.onRetry?.(attempt + 1, delayMs, err);
      await sleep(delayMs);
    }
  }

  throw lastError;
}

// Resilient circuit breaker guarding third-party API calls with retry, cooldown, and fallback support
export class CircuitBreaker {
  public readonly name: string;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly retryAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  private state: CircuitState = "CLOSED";
  private consecutiveFailures = 0;
  private totalFailures = 0;
  private totalSuccesses = 0;
  private lastFailureAt: number | null = null;
  private nextAttemptAt: number | null = null;

  constructor(options: CircuitBreakerOptions) {
    this.name = options.name;
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.cooldownMs = Math.max(100, options.cooldownMs ?? 30000);
    this.retryAttempts = Math.max(0, options.retryAttempts ?? 2);
    this.baseDelayMs = Math.max(1, options.baseDelayMs ?? 150);
    this.maxDelayMs = Math.max(this.baseDelayMs, options.maxDelayMs ?? 4000);
    this.sleepFn = options.sleepFn ?? defaultSleep;
  }

  // Returns current circuit state after evaluating whether cooldown period has elapsed
  public getState(now = Date.now()): CircuitState {
    if (this.state === "OPEN" && this.nextAttemptAt !== null && now >= this.nextAttemptAt) {
      this.state = "HALF_OPEN";
    }
    return this.state;
  }

  // Returns diagnostic counters and timestamps for health inspection
  public getMetrics(): CircuitBreakerMetrics {
    return {
      name: this.name,
      state: this.getState(),
      consecutiveFailures: this.consecutiveFailures,
      totalFailures: this.totalFailures,
      totalSuccesses: this.totalSuccesses,
      lastFailureAt: this.lastFailureAt,
      nextAttemptAt: this.nextAttemptAt
    };
  }

  // Resets breaker counters back to healthy CLOSED state
  public reset(): void {
    this.state = "CLOSED";
    this.consecutiveFailures = 0;
    this.lastFailureAt = null;
    this.nextAttemptAt = null;
  }

  // Executes an async operation inside circuit breaker protection with optional graceful fallback
  public async execute<T>(
    operation: () => Promise<T>,
    fallback?: (error: Error) => Promise<T> | T
  ): Promise<T> {
    const currentState = this.getState();

    // Short-circuit immediately when circuit is OPEN
    if (currentState === "OPEN") {
      const openErr = new CircuitOpenError(this.name);
      logger.warn({ msg: "Circuit breaker open, skipping upstream call", breaker: this.name });
      if (fallback) {
        return await fallback(openErr);
      }
      throw openErr;
    }

    try {
      const result = await withRetryAndJitter(operation, {
        retryAttempts: this.retryAttempts,
        baseDelayMs: this.baseDelayMs,
        maxDelayMs: this.maxDelayMs,
        sleepFn: this.sleepFn,
        onRetry: (attempt, delayMs, err) => {
          logger.warn({
            msg: "Retrying transient external API error with exponential backoff",
            breaker: this.name,
            attempt,
            delayMs,
            error: err?.message
          });
        }
      });

      this.recordSuccess();
      return result;
    } catch (err: any) {
      this.recordFailure();
      logger.warn({
        msg: "External API invocation failed under circuit breaker",
        breaker: this.name,
        state: this.state,
        consecutiveFailures: this.consecutiveFailures,
        error: err?.message
      });

      if (fallback) {
        return await fallback(err instanceof Error ? err : new Error(String(err)));
      }
      throw err;
    }
  }

  // Records a successful execution and closes half-open or recovering circuits
  private recordSuccess(): void {
    this.totalSuccesses += 1;
    if (this.state !== "CLOSED" || this.consecutiveFailures > 0) {
      logger.info({ msg: "Circuit breaker recovered and closed", breaker: this.name });
    }
    this.reset();
  }

  // Increments failure metrics and opens the circuit once threshold is reached
  private recordFailure(): void {
    const now = Date.now();
    this.totalFailures += 1;
    this.consecutiveFailures += 1;
    this.lastFailureAt = now;

    if (this.state === "HALF_OPEN" || this.consecutiveFailures >= this.failureThreshold) {
      this.state = "OPEN";
      this.nextAttemptAt = now + this.cooldownMs;
      logger.error({
        msg: "Circuit breaker tripped to OPEN state",
        breaker: this.name,
        cooldownMs: this.cooldownMs,
        consecutiveFailures: this.consecutiveFailures
      });
    }
  }
}

// Registry storing named circuit breakers shared across third-party API integrations
const breakerRegistry = new Map<string, CircuitBreaker>();

// Retrieves or initializes a named shared CircuitBreaker instance
export function getCircuitBreaker(
  name: string,
  options: Omit<CircuitBreakerOptions, "name"> = {}
): CircuitBreaker {
  const existing = breakerRegistry.get(name);
  if (existing) {
    return existing;
  }

  const created = new CircuitBreaker({ name, ...options });
  breakerRegistry.set(name, created);
  return created;
}

// Resets all registered circuit breakers to CLOSED state for clean test isolation
export function resetAllCircuitBreakersForTests(): void {
  breakerRegistry.clear();
}
