import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { Server } from "http";
import { app } from "../../src/index";
import { SessionService } from "../../src/services/sessionService";
import { TelemetryService } from "../../src/services/telemetryService";
import { resetCheckpointerForTests } from "../../src/graph/checkpointer";
import { SearchService } from "../../src/services/searchService";
import { VectorStoreService } from "../../src/services/vectorStoreService";
import { prisma } from "../../src/db/prisma";

// Parses raw SSE wire protocol chunks into structured event records
function parseSSEFrames(rawBody: string): Array<{ id?: string; event: string; data: any }> {
  const frames = rawBody.split("\n\n").filter((block) => block.trim().length > 0 && !block.startsWith(":"));
  return frames.map((frame) => {
    let id: string | undefined;
    let event = "message";
    let dataRaw = "";

    for (const line of frame.split("\n")) {
      if (line.startsWith("id: ")) {
        id = line.slice(4).trim();
      } else if (line.startsWith("event: ")) {
        event = line.slice(7).trim();
      } else if (line.startsWith("data: ")) {
        dataRaw = line.slice(6).trim();
      }
    }

    return {
      id,
      event,
      data: dataRaw ? JSON.parse(dataRaw) : null
    };
  });
}

describe("SSE Telemetry Stream Routes Integration", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const address = server.address();
        if (address && typeof address === "object") {
          baseUrl = `http://localhost:${address.port}`;
        }
        resolve();
      });
    });
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    SessionService.clearMemoryStoreForTests();
    TelemetryService.clearForTests();
    resetCheckpointerForTests();

    vi.spyOn(prisma.researchSession, "create").mockRejectedValue(new Error("Offline test mode"));
    vi.spyOn(prisma.researchSession, "findUnique").mockRejectedValue(new Error("Offline test mode"));
    vi.spyOn(prisma.researchSession, "findMany").mockRejectedValue(new Error("Offline test mode"));
    vi.spyOn(prisma.researchSession, "update").mockRejectedValue(new Error("Offline test mode"));
    vi.spyOn(prisma.researchSession, "upsert").mockRejectedValue(new Error("Offline test mode"));

    vi.spyOn(VectorStoreService, "search").mockResolvedValue([]);
    vi.spyOn(SearchService, "search").mockImplementation(async (q: string) => [
      {
        title: `Source for ${q.slice(0, 20)}`,
        url: `https://example.com/${encodeURIComponent(q.slice(0, 14))}`,
        content: `Verified empirical finding supporting ${q} with benchmark data.`,
        score: 0.93
      }
    ]);
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("should return 404 when streaming a non-existent session", async () => {
    const res = await fetch(`${baseUrl}/api/research/unknown-session/stream`);
    expect(res.status).toBe(404);
  });

  it("should stream live SSE telemetry events when started asynchronously", async () => {
    const startRes = await fetch(`${baseUrl}/api/research?async=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "HNSW vs IVFFlat Vector Indexing" })
    });

    expect(startRes.status).toBe(202);
    const { sessionId } = await startRes.json();

    const streamRes = await fetch(`${baseUrl}/api/research/${sessionId}/stream`);
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toContain("text/event-stream");

    const rawText = await streamRes.text();
    const events = parseSSEFrames(rawText);
    const eventNames = events.map((e) => e.event);

    expect(eventNames).toContain("phase_start");
    expect(eventNames).toContain("evidence_found");
    expect(eventNames).toContain("report_chunk");
    expect(eventNames).toContain("claim_audited");
    expect(eventNames).toContain("completed");

    const completedPacket = events.find((e) => e.event === "completed");
    expect(completedPacket?.data.sessionId).toBe(sessionId);
    expect(completedPacket?.data.status).toBe("AWAITING_REVIEW");
  });

  it("should reconstruct and stream fallback summary events for persisted terminal sessions", async () => {
    await SessionService.createSession({
      id: "persisted-term-1",
      threadId: "thread-persisted-1",
      query: "Distributed Raft Consensus",
      status: "COMPLETED"
    });

    await SessionService.updateSession("persisted-term-1", {
      groundingScore: 0.94,
      finalReport: "# Distributed Raft Consensus\nRaft guarantees safety across leader elections."
    });

    const streamRes = await fetch(`${baseUrl}/api/research/persisted-term-1/stream`);
    expect(streamRes.status).toBe(200);

    const rawText = await streamRes.text();
    const events = parseSSEFrames(rawText);
    const eventNames = events.map((e) => e.event);

    expect(eventNames).toContain("phase_start");
    expect(eventNames).toContain("report_chunk");
    expect(eventNames).toContain("completed");
    expect(events.find((e) => e.event === "completed")?.data.groundingScore).toBe(0.94);
  });
});
