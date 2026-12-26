import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { SessionService, deriveSessionStatus } from "../../src/services/sessionService";
import { prisma } from "../../src/db/prisma";
import { HUMAN_REVIEW_NODE_NAME } from "../../src/graph/nodes/humanReviewNode";
import { AuditedClaim } from "../../src/graph/state";

describe("Session Persistence Service", () => {
  const originalDbUrl = process.env.DATABASE_URL;

  beforeEach(() => {
    vi.restoreAllMocks();
    SessionService.clearMemoryStoreForTests();
    delete process.env.DATABASE_URL;
  });

  afterEach(() => {
    if (originalDbUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDbUrl;
    }
  });

  describe("deriveSessionStatus", () => {
    it("should return AWAITING_REVIEW when graph pauses before humanReviewNode", () => {
      const status = deriveSessionStatus({ humanApproved: false, finalReport: "Draft" }, [HUMAN_REVIEW_NODE_NAME]);
      expect(status).toBe("AWAITING_REVIEW");
    });

    it("should return COMPLETED when humanApproved is true and no next nodes remain", () => {
      const status = deriveSessionStatus({ humanApproved: true, finalReport: "Final" }, []);
      expect(status).toBe("COMPLETED");
    });

    it("should return FAILED when errors exist and no report was drafted", () => {
      const status = deriveSessionStatus({ errors: ["Fatal worker timeout"], finalReport: "" }, []);
      expect(status).toBe("FAILED");
    });

    it("should return RUNNING when pipeline is still executing intermediate nodes", () => {
      const status = deriveSessionStatus({ humanApproved: false }, ["auditNode"]);
      expect(status).toBe("RUNNING");
    });
  });

  describe("In-Memory Fallback CRUD & Synchronization", () => {
    it("should create, retrieve, update, list, and delete sessions when Postgres is offline", async () => {
      // Simulate offline Postgres by rejecting prisma delegates
      vi.spyOn(prisma.researchSession, "create").mockRejectedValue(new Error("DB offline"));
      vi.spyOn(prisma.researchSession, "findUnique").mockRejectedValue(new Error("DB offline"));
      vi.spyOn(prisma.researchSession, "update").mockRejectedValue(new Error("DB offline"));
      vi.spyOn(prisma.researchSession, "findMany").mockRejectedValue(new Error("DB offline"));
      vi.spyOn(prisma.researchSession, "delete").mockRejectedValue(new Error("DB offline"));

      const created = await SessionService.createSession({
        id: "sess-101",
        threadId: "thread-101",
        query: "Compare Redis vs Valkey"
      });

      expect(created.id).toBe("sess-101");
      expect(created.status).toBe("RUNNING");
      expect(created.createdAt).toBeInstanceOf(Date);

      const byId = await SessionService.getSessionById("sess-101");
      expect(byId?.query).toBe("Compare Redis vs Valkey");

      const byThread = await SessionService.getSessionByThreadId("thread-101");
      expect(byThread?.id).toBe("sess-101");

      const updated = await SessionService.updateSession("sess-101", {
        status: "COMPLETED",
        groundingScore: 0.94,
        finalReport: "# Final Report"
      });

      expect(updated?.status).toBe("COMPLETED");
      expect(updated?.groundingScore).toBe(0.94);
      expect(updated?.finalReport).toBe("# Final Report");

      const listed = await SessionService.listSessions();
      expect(listed).toHaveLength(1);
      expect(listed[0].id).toBe("sess-101");

      const deleted = await SessionService.deleteSession("sess-101");
      expect(deleted).toBe(true);
      expect(await SessionService.getSessionById("sess-101")).toBeNull();
    });
  });

  describe("Prisma Persistence Synchronization", () => {
    it("should upsert accurate status, score, report, and audit logs via Prisma", async () => {
      // Explicitly enable database path to exercise mocked Prisma upsert
      process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
      const sampleAudits: AuditedClaim[] = [
        {
          id: "c-1",
          statement: "PostgreSQL supports pgvector HNSW indexes.",
          associatedSources: ["https://example.com/pgvector"],
          verdict: "VERIFIED",
          confidenceScore: 0.96,
          groundingRationale: "Direct verbatim match."
        }
      ];

      const now = new Date();
      const upsertSpy = vi.spyOn(prisma.researchSession, "upsert").mockResolvedValue({
        id: "sess-db-1",
        threadId: "thread-db-1",
        query: "pgvector performance",
        status: "COMPLETED",
        groundingScore: 0.96,
        finalReport: "# pgvector performance\nVerified report body.",
        auditLogs: sampleAudits as any,
        createdAt: now,
        updatedAt: now
      } as any);

      const synced = await SessionService.syncGraphState(
        "sess-db-1",
        "thread-db-1",
        {
          query: "pgvector performance",
          overallGroundingScore: 0.96,
          finalReport: "# pgvector performance\nVerified report body.",
          auditedClaims: sampleAudits,
          humanApproved: true
        },
        []
      );

      expect(upsertSpy).toHaveBeenCalledTimes(1);
      expect(synced.status).toBe("COMPLETED");
      expect(synced.groundingScore).toBe(0.96);
      expect(synced.finalReport).toContain("Verified report body.");
      expect(Array.isArray(synced.auditLogs)).toBe(true);
      expect(synced.updatedAt).toBeInstanceOf(Date);
    });
  });
});
