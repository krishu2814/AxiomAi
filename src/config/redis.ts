import Redis from "ioredis";
import { env } from "./env";
import { logger } from "../utils/logger";

// Track connection status and log throttling state across reconnects
let isConnected = false;
let hasLoggedOfflineWarning = false;
let everConnected = false;

// Maximum retry attempts before settling into quiet in-memory fallback when Redis was never reachable
const MAX_INITIAL_RETRIES = 3;

// Create Redis client instance with bounded initial retries and non-blocking fallback
export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: 1,
  retryStrategy(times) {
    if (!everConnected && times > MAX_INITIAL_RETRIES) {
      return null;
    }
    return Math.min(times * 200, 3000);
  },
  enableOfflineQueue: false,
  lazyConnect: true
});

// Update connection flag on successful connect
redis.on("connect", () => {
  isConnected = true;
  everConnected = true;
  hasLoggedOfflineWarning = false;
  logger.info({ msg: "Connected to Redis successfully", url: env.REDIS_URL });
});

// Log Redis offline warning once per disconnect cycle to avoid console spam
redis.on("error", (err) => {
  isConnected = false;
  if (!hasLoggedOfflineWarning) {
    hasLoggedOfflineWarning = true;
    logger.warn({ msg: "Redis unavailable; operating in in-memory fallback mode", error: err.message });
  } else {
    logger.debug({ msg: "Redis retry failed while offline", error: err.message });
  }
});

// Reset connection flag on connection close
redis.on("close", () => {
  isConnected = false;
});

// Attempts connection on startup without crashing or retrying noisily if Redis is unconfigured/offline
export async function initRedis(): Promise<void> {
  if (env.NODE_ENV === "production" && !process.env.REDIS_URL?.trim()) {
    logger.info({ msg: "REDIS_URL not configured; operating in in-memory cache fallback mode" });
    return;
  }

  try {
    await redis.connect();
  } catch (err: any) {
    logger.warn({
      msg: "Initial Redis connection could not be established; operating in in-memory fallback mode",
      error: err.message
    });
  }
}

// Returns true if Redis connection is live and healthy
export function isRedisHealthy(): boolean {
  return isConnected;
}

// Gracefully disconnects Redis connection during server shutdown
export async function closeRedis(): Promise<void> {
  if (isConnected) {
    await redis.quit();
    isConnected = false;
  }
}
