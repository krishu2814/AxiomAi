import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { VectorStoreService } from "../../src/services/vectorStoreService";
import { CacheService } from "../../src/services/cacheService";
import { EmbeddingService } from "../../src/services/embeddingService";
import { prisma } from "../../src/db/prisma";
import * as redisConfig from "../../src/config/redis";

describe("Vector Search (Prisma) & Cache (Redis Fallback) Integration", () => {
  const originalDbUrl = process.env.DATABASE_URL;

  beforeEach(async () => {
    vi.restoreAllMocks();
    await CacheService.clear();
    process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
  });

  afterEach(() => {
    if (originalDbUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDbUrl;
    }
  });

  describe("VectorStoreService with Prisma", () => {
    it("should index document chunks via Prisma raw SQL and return generated chunk ID", async () => {
      const fakeVector = new Array(1536).fill(0.02);
      vi.spyOn(EmbeddingService, "embedText").mockResolvedValue(fakeVector);

      const querySpy = vi.spyOn(prisma, "$queryRaw").mockResolvedValue([{ id: "chunk-uuid-42" }] as any);

      const chunkId = await VectorStoreService.indexChunk("doc-uuid-1", "pgvector accelerates ANN queries.");

      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(chunkId).toBe("chunk-uuid-42");
    });

    it("should map top-K nearest chunks returned by Prisma pgvector query", async () => {
      const fakeVector = new Array(1536).fill(0.01);
      vi.spyOn(EmbeddingService, "embedText").mockResolvedValue(fakeVector);

      vi.spyOn(prisma, "$queryRaw").mockResolvedValue([
        {
          chunkId: "chunk-1",
          documentId: "doc-1",
          documentTitle: "Database Internals",
          content: "HNSW builds navigable small world layers for sublinear lookup.",
          similarity: 0.93
        },
        {
          chunkId: "chunk-2",
          documentId: "doc-1",
          documentTitle: "Database Internals",
          content: "IVFFlat clusters vectors using k-means centroids.",
          similarity: 0.81
        }
      ] as any);

      const results = await VectorStoreService.search("HNSW index lookup", {
        topK: 2,
        documentId: "doc-1",
        minSimilarity: 0.75
      });

      expect(results).toHaveLength(2);
      expect(results[0]).toEqual({
        chunkId: "chunk-1",
        documentId: "doc-1",
        documentTitle: "Database Internals",
        content: "HNSW builds navigable small world layers for sublinear lookup.",
        similarity: 0.93
      });
      expect(results[1].similarity).toBe(0.81);
    });
  });

  describe("CacheService Redis Healthy vs Fallback Behavior", () => {
    it("should read and write directly to Redis when Redis client is healthy", async () => {
      vi.spyOn(redisConfig, "isRedisHealthy").mockReturnValue(true);
      const setSpy = vi.spyOn(redisConfig.redis, "set").mockResolvedValue("OK" as any);
      const getSpy = vi.spyOn(redisConfig.redis, "get").mockResolvedValue(JSON.stringify({ status: "cached" }));
      const delSpy = vi.spyOn(redisConfig.redis, "del").mockResolvedValue(1 as any);

      await CacheService.set("redis-live-key", { status: "cached" }, 120);
      expect(setSpy).toHaveBeenCalledWith("axiomai:cache:redis-live-key", '{"status":"cached"}', "EX", 120);

      const retrieved = await CacheService.get<{ status: string }>("redis-live-key");
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(retrieved).toEqual({ status: "cached" });

      await CacheService.delete("redis-live-key");
      expect(delSpy).toHaveBeenCalledWith("axiomai:cache:redis-live-key");
    });

    it("should degrade seamlessly to in-memory TTL store when Redis throws errors", async () => {
      vi.spyOn(redisConfig, "isRedisHealthy").mockReturnValue(true);
      vi.spyOn(redisConfig.redis, "set").mockRejectedValue(new Error("ECONNRESET"));
      vi.spyOn(redisConfig.redis, "get").mockRejectedValue(new Error("ECONNRESET"));

      await CacheService.set("fallback-key", { value: 42 }, 60);
      const value = await CacheService.get<{ value: number }>("fallback-key");

      expect(value).toEqual({ value: 42 });
    });
  });
});
