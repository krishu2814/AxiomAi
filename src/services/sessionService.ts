import { v4 as uuidv4 } from "uuid";
import { prisma, isDatabaseConfigured } from "../db/prisma";
import { AuditedClaim, ResearchStateType } from "../graph/state";
import { HUMAN_REVIEW_NODE_NAME } from "../graph/nodes/humanReviewNode";
import { logger } from "../utils/logger";

// Lifecycle statuses representing the current stage of a research session
export type SessionStatus = "RUNNING" | "AWAITING_REVIEW" | "COMPLETED" | "FAILED";

// Canonical session record returned by persistence and synchronization operations
export interface ResearchSessionRecord {
  id: string;
  threadId: string;
  query: string;
  status: SessionStatus;
  groundingScore: number | null;
  finalReport: string | null;
  auditLogs: AuditedClaim[] | Record<string, any> | null;
  createdAt: Date;
  updatedAt: Date;
}

// Payload required to initialize a new research session
export interface CreateSessionInput {
  id?: string;
  threadId: string;
  query: string;
  status?: SessionStatus;
}

// Partial payload allowed when updating an existing research session
export interface UpdateSessionInput {
  status?: SessionStatus;
  groundingScore?: number | null;
  finalReport?: string | null;
  auditLogs?: AuditedClaim[] | Record<string, any> | null;
}

// In-memory store preserving session state when PostgreSQL is unavailable in offline/test runs
const memorySessions = new Map<string, ResearchSessionRecord>();

// Normalizes a raw Prisma row into a strongly typed ResearchSessionRecord
function mapPrismaRecord(row: any): ResearchSessionRecord {
  return {
    id: row.id,
    threadId: row.threadId,
    query: row.query,
    status: (row.status as SessionStatus) || "RUNNING",
    groundingScore: row.groundingScore ?? null,
    finalReport: row.finalReport ?? null,
    auditLogs: (row.auditLogs as AuditedClaim[] | Record<string, any> | null) ?? null,
    createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt : new Date(row.updatedAt)
  };
}

// Derives canonical session status from LangGraph state and pending next nodes
export function deriveSessionStatus(state: Partial<ResearchStateType>, nextNodes: string[] = []): SessionStatus {
  if (nextNodes.includes(HUMAN_REVIEW_NODE_NAME)) {
    return "AWAITING_REVIEW";
  }

  if (state.humanApproved === true && nextNodes.length === 0) {
    return "COMPLETED";
  }

  if (state.errors && state.errors.length > 0 && !state.finalReport) {
    return "FAILED";
  }

  return "RUNNING";
}

// Persistence and synchronization service managing ResearchSession records across Postgres and memory
export class SessionService {
  // Creates a new ResearchSession record in PostgreSQL or in-memory fallback store
  public static async createSession(input: CreateSessionInput): Promise<ResearchSessionRecord> {
    const id = input.id || uuidv4();
    const status = input.status || "RUNNING";
    const now = new Date();

    if (isDatabaseConfigured()) {
      try {
        const created = await prisma.researchSession.create({
          data: {
            id,
            threadId: input.threadId,
            query: input.query,
            status
          }
        });

        const mapped = mapPrismaRecord(created);
        memorySessions.set(mapped.id, mapped);
        logger.info({ msg: "Created persistent research session in Postgres", sessionId: mapped.id, threadId: mapped.threadId });
        return mapped;
      } catch (err: any) {
        logger.warn({ msg: "Postgres createSession unavailable, using in-memory store", error: err.message });
      }
    }

    const fallback: ResearchSessionRecord = {
      id,
      threadId: input.threadId,
      query: input.query,
      status,
      groundingScore: null,
      finalReport: null,
      auditLogs: null,
      createdAt: now,
      updatedAt: now
    };
    memorySessions.set(fallback.id, fallback);
    return fallback;
  }

  // Retrieves a session by primary UUID identifier
  public static async getSessionById(sessionId: string): Promise<ResearchSessionRecord | null> {
    if (isDatabaseConfigured()) {
      try {
        const record = await prisma.researchSession.findUnique({
          where: { id: sessionId }
        });

        if (record) {
          const mapped = mapPrismaRecord(record);
          memorySessions.set(mapped.id, mapped);
          return mapped;
        }
      } catch (err: any) {
        logger.warn({ msg: "Postgres getSessionById unavailable, reading in-memory store", sessionId, error: err.message });
      }
    }

    return memorySessions.get(sessionId) || null;
  }

  // Retrieves a session by its LangGraph checkpoint thread identifier
  public static async getSessionByThreadId(threadId: string): Promise<ResearchSessionRecord | null> {
    if (isDatabaseConfigured()) {
      try {
        const record = await prisma.researchSession.findUnique({
          where: { threadId }
        });

        if (record) {
          const mapped = mapPrismaRecord(record);
          memorySessions.set(mapped.id, mapped);
          return mapped;
        }
      } catch (err: any) {
        logger.warn({ msg: "Postgres getSessionByThreadId unavailable, reading in-memory store", threadId, error: err.message });
      }
    }

    for (const session of memorySessions.values()) {
      if (session.threadId === threadId) {
        return session;
      }
    }
    return null;
  }

  // Lists historical research sessions ordered most recently updated first
  public static async listSessions(limit = 50): Promise<ResearchSessionRecord[]> {
    if (isDatabaseConfigured()) {
      try {
        const records = await prisma.researchSession.findMany({
          orderBy: { updatedAt: "desc" },
          take: limit
        });

        return records.map(mapPrismaRecord);
      } catch (err: any) {
        logger.warn({ msg: "Postgres listSessions unavailable, returning in-memory sessions", error: err.message });
      }
    }

    return Array.from(memorySessions.values())
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .slice(0, limit);
  }

  // Updates an existing session record with partial status, report, score, or audit log changes
  public static async updateSession(sessionId: string, updates: UpdateSessionInput): Promise<ResearchSessionRecord | null> {
    if (isDatabaseConfigured()) {
      try {
        const updated = await prisma.researchSession.update({
          where: { id: sessionId },
          data: {
            ...(updates.status !== undefined ? { status: updates.status } : {}),
            ...(updates.groundingScore !== undefined ? { groundingScore: updates.groundingScore } : {}),
            ...(updates.finalReport !== undefined ? { finalReport: updates.finalReport } : {}),
            ...(updates.auditLogs !== undefined ? { auditLogs: updates.auditLogs as any } : {})
          }
        });

        const mapped = mapPrismaRecord(updated);
        memorySessions.set(mapped.id, mapped);
        return mapped;
      } catch (err: any) {
        logger.warn({ msg: "Postgres updateSession unavailable, updating in-memory store", sessionId, error: err.message });
      }
    }

    const existing = memorySessions.get(sessionId);
    if (!existing) {
      return null;
    }

    const updatedRecord: ResearchSessionRecord = {
      ...existing,
      ...(updates.status !== undefined ? { status: updates.status } : {}),
      ...(updates.groundingScore !== undefined ? { groundingScore: updates.groundingScore } : {}),
      ...(updates.finalReport !== undefined ? { finalReport: updates.finalReport } : {}),
      ...(updates.auditLogs !== undefined ? { auditLogs: updates.auditLogs } : {}),
      updatedAt: new Date()
    };
    memorySessions.set(sessionId, updatedRecord);
    return updatedRecord;
  }

  // Synchronizes live LangGraph state and audit results into the ResearchSession store
  public static async syncGraphState(
    sessionId: string,
    threadId: string,
    state: Partial<ResearchStateType>,
    nextNodes: string[] = []
  ): Promise<ResearchSessionRecord> {
    const status = deriveSessionStatus(state, nextNodes);
    const groundingScore = typeof state.overallGroundingScore === "number" ? state.overallGroundingScore : null;
    const finalReport = state.finalReport ? state.finalReport : null;
    const auditLogs = state.auditedClaims && state.auditedClaims.length > 0 ? state.auditedClaims : null;
    const query = state.query || "Deep research session";

    if (isDatabaseConfigured()) {
      try {
        const upserted = await prisma.researchSession.upsert({
          where: { threadId },
          update: {
            status,
            groundingScore,
            finalReport,
            auditLogs: auditLogs as any
          },
          create: {
            id: sessionId,
            threadId,
            query,
            status,
            groundingScore,
            finalReport,
            auditLogs: auditLogs as any
          }
        });

        const mapped = mapPrismaRecord(upserted);
        memorySessions.set(mapped.id, mapped);
        logger.info({ msg: "Synchronized LangGraph state to Postgres session", sessionId: mapped.id, status });
        return mapped;
      } catch (err: any) {
        logger.warn({ msg: "Postgres syncGraphState unavailable, syncing to in-memory store", sessionId, error: err.message });
      }
    }

    const existing = memorySessions.get(sessionId) || (await this.getSessionByThreadId(threadId));
    const now = new Date();

    const syncedRecord: ResearchSessionRecord = {
      id: existing?.id || sessionId,
      threadId,
      query: existing?.query || query,
      status,
      groundingScore,
      finalReport,
      auditLogs,
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };

    memorySessions.set(syncedRecord.id, syncedRecord);
    return syncedRecord;
  }

  // Deletes a session by UUID from both Postgres and in-memory fallback store
  public static async deleteSession(sessionId: string): Promise<boolean> {
    let deletedFromDb = false;

    if (isDatabaseConfigured()) {
      try {
        await prisma.researchSession.delete({
          where: { id: sessionId }
        });
        deletedFromDb = true;
      } catch (err: any) {
        logger.warn({ msg: "Postgres deleteSession skipped or failed", sessionId, error: err.message });
      }
    }

    const deletedFromMemory = memorySessions.delete(sessionId);
    return deletedFromDb || deletedFromMemory;
  }

  // Clears the in-memory session cache between isolated test cases
  public static clearMemoryStoreForTests(): void {
    memorySessions.clear();
  }
}
