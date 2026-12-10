import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { Server } from "http";
import { app } from "../../src/index";
import { SessionService } from "../../src/services/sessionService";
import { resetCheckpointerForTests } from "../../src/graph/checkpointer";
import { SearchService } from "../../src/services/searchService";
import { VectorStoreService } from "../../src/services/vectorStoreService";
import { prisma } from "../../src/db/prisma";

// Integration tests exercising the complete REST research lifecycle over HTTP
describe("Research Workflow Routes Integration", () => {
  let server: Server;
  let baseUrl: string;

  // Spin up ephemeral HTTP test server on an available port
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

  // Reset in-memory stores and stub Postgres/network calls per test case
  beforeEach(() => {
    vi.restoreAllMocks();
    SessionService.clearMemoryStoreForTests();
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
        url: `https://example.com/${encodeURIComponent(q.slice(0, 15))}`,
        content: `Empirical evidence verifying ${q} with documented performance and cost characteristics.`,
        score: 0.91
      }
    ]);
  });

  // Cleanly tear down ephemeral HTTP server after suite completes
  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("should return 400 Bad Request when POST /api/research has invalid query", async () => {
    const res = await fetch(`${baseUrl}/api/research`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "hi" })
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("Invalid research request payload");
  });

  it("should return 404 Not Found for unknown sessionId", async () => {
    const res = await fetch(`${baseUrl}/api/research/missing-session-id`);
    expect(res.status).toBe(404);
  });

  it("should execute the full HTTP lifecycle: start -> list -> status -> revise -> approve", async () => {
    // 1. Start new research session
    const startRes = await fetch(`${baseUrl}/api/research`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "Postgres pgvector vs Pinecone" })
    });

    expect(startRes.status).toBe(201);
    const startBody = await startRes.json();
    expect(startBody.sessionId).toBeDefined();
    expect(startBody.threadId).toBeDefined();
    expect(startBody.status).toBe("AWAITING_REVIEW");
    expect(startBody.finalReport).toContain("# Postgres pgvector vs Pinecone");
    expect(startBody.nextNodes).toContain("humanReviewNode");

    const { sessionId } = startBody;

    // 2. List historical sessions
    const listRes = await fetch(`${baseUrl}/api/research/sessions`);
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.total).toBe(1);
    expect(listBody.sessions[0].id).toBe(sessionId);

    // 3. Fetch session status & live checkpoint
    const statusRes = await fetch(`${baseUrl}/api/research/${sessionId}`);
    expect(statusRes.status).toBe(200);
    const statusBody = await statusRes.json();
    expect(statusBody.status).toBe("AWAITING_REVIEW");
    expect(statusBody.checkpoint.nextNodes).toContain("humanReviewNode");

    // 4. Reject empty feedback submission
    const invalidFeedbackRes = await fetch(`${baseUrl}/api/research/${sessionId}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    expect(invalidFeedbackRes.status).toBe(400);

    // 5. Submit revision feedback directive
    const reviseRes = await fetch(`${baseUrl}/api/research/${sessionId}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ feedback: "Expand on cost trade-offs" })
    });

    expect(reviseRes.status).toBe(200);
    const reviseBody = await reviseRes.json();
    expect(reviseBody.status).toBe("AWAITING_REVIEW");
    expect(reviseBody.finalReport).toContain("Revision Addendum");
    expect(reviseBody.finalReport).toContain("Expand on cost trade-offs");

    // 6. Submit final human approval
    const approveRes = await fetch(`${baseUrl}/api/research/${sessionId}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: true })
    });

    expect(approveRes.status).toBe(200);
    const approveBody = await approveRes.json();
    expect(approveBody.status).toBe("COMPLETED");
    expect(approveBody.humanApproved).toBe(true);
    expect(approveBody.nextNodes).toEqual([]);

    // 7. Export finalized report in HTML, BibTeX, and Audit formats
    const htmlRes = await fetch(`${baseUrl}/api/research/${sessionId}/export?format=html`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(htmlRes.headers.get("content-disposition")).toContain(`axiomai-${sessionId}.html`);
    const htmlBody = await htmlRes.text();
    expect(htmlBody).toContain('class="citation-card"');

    const bibRes = await fetch(`${baseUrl}/api/research/${sessionId}/export?format=bibtex`);
    expect(bibRes.status).toBe(200);
    const bibBody = await bibRes.text();
    expect(bibBody).toContain("axiomai_ref_1");

    const badFormatRes = await fetch(`${baseUrl}/api/research/${sessionId}/export?format=pdf`);
    expect(badFormatRes.status).toBe(400);
  });
});
