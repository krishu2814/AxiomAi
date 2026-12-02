import { describe, it, expect, vi, beforeEach } from "vitest";
import { revisionNode, detectMicroSearchNeed, REVISION_NODE_NAME } from "../../src/graph/nodes/revisionNode";
import { SearchService } from "../../src/services/searchService";
import { ResearchStateType } from "../../src/graph/state";

describe("Revision Node", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  // Helper building realistic research state before human revision feedback
  function createDraftState(overrides: Partial<ResearchStateType> = {}): ResearchStateType {
    return {
      sessionId: "rev-session-1",
      query: "Postgres pgvector vs Pinecone",
      subQuestions: ["Architecture differences"],
      activeWorkers: ["web"],
      collectedEvidence: [
        {
          source: "web",
          title: "pgvector Architecture Guide",
          urlOrId: "https://example.com/pgvector",
          snippet: "pgvector stores dense embeddings natively inside PostgreSQL tables with HNSW indexing.",
          subQuestion: "Architecture differences",
          score: 0.92
        }
      ],
      extractedClaims: [
        {
          id: "c-1",
          statement: "pgvector stores dense embeddings natively inside PostgreSQL tables.",
          associatedSources: ["https://example.com/pgvector"]
        }
      ],
      auditedClaims: [
        {
          id: "c-1",
          statement: "pgvector stores dense embeddings natively inside PostgreSQL tables.",
          associatedSources: ["https://example.com/pgvector"],
          verdict: "VERIFIED",
          confidenceScore: 0.95,
          groundingRationale: "Direct match in pgvector documentation."
        }
      ],
      overallGroundingScore: 0.95,
      humanApproved: false,
      humanFeedback: "Expand on cost trade-offs",
      finalReport: `# Postgres pgvector vs Pinecone

## Executive Summary
pgvector stores dense embeddings natively inside PostgreSQL tables with HNSW indexing [1].

## References
[1] pgvector Architecture Guide - https://example.com/pgvector (web)`,
      iterationCount: 1,
      errors: [],
      ...overrides
    };
  }

  it("should export the expected revision node identifier", () => {
    expect(REVISION_NODE_NAME).toBe("revisionNode");
  });

  it("should detect micro-search requirement when feedback requests cost trade-offs", () => {
    const plan = detectMicroSearchNeed("Postgres pgvector vs Pinecone", "Expand on cost trade-offs");

    expect(plan.needsMicroSearch).toBe(true);
    expect(plan.targetedQueries.length).toBe(1);
    expect(plan.targetedQueries[0]).toContain("Postgres pgvector vs Pinecone");
    expect(plan.targetedQueries[0]).toContain("Expand on cost trade-offs");
  });

  it("should skip micro-search for stylistic feedback without empirical keywords", () => {
    const plan = detectMicroSearchNeed("Postgres pgvector vs Pinecone", "Make tone more concise");

    expect(plan.needsMicroSearch).toBe(false);
    expect(plan.targetedQueries).toEqual([]);
  });

  it("should mutate draft with targeted micro-search evidence while preserving verified sections", async () => {
    const searchSpy = vi.spyOn(SearchService, "search").mockResolvedValue([
      {
        title: "Cloud Vector TCO Benchmark",
        url: "https://example.com/tco-benchmark",
        content: "Self-hosted pgvector reduces monthly infrastructure cost by 40% for workloads under 10M vectors.",
        score: 0.91
      }
    ]);

    const state = createDraftState({ humanFeedback: "Expand on cost trade-offs" });
    const update = await revisionNode(state);

    expect(searchSpy).toHaveBeenCalledTimes(1);
    expect(update.finalReport).toBeDefined();
    // Preserves verified Executive Summary content and original citation
    expect(update.finalReport).toContain("pgvector stores dense embeddings natively inside PostgreSQL tables with HNSW indexing [1].");
    expect(update.finalReport).toContain("[1] pgvector Architecture Guide");
    // Incorporates new revision block and sequential citation [2]
    expect(update.finalReport).toContain("Revision Addendum");
    expect(update.finalReport).toContain("Expand on cost trade-offs");
    expect(update.finalReport).toContain("[2]");
    expect(update.finalReport).toContain("Cloud Vector TCO Benchmark");
    expect(update.collectedEvidence).toHaveLength(1);
    expect(update.humanFeedback).toBeNull();
    expect(update.humanApproved).toBe(false);
    expect(update.iterationCount).toBe(2);
  });

  it("should perform no-op revision when humanFeedback is empty", async () => {
    const state = createDraftState({ humanFeedback: null });
    const update = await revisionNode(state);

    expect(update.finalReport).toBeUndefined();
    expect(update.humanFeedback).toBeNull();
    expect(update.humanApproved).toBe(false);
  });
});
