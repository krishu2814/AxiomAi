import { describe, it, expect } from "vitest";
import { scoringNode, GROUNDING_THRESHOLD } from "../../src/graph/nodes/scoringNode";
import { ResearchStateType, AuditedClaim } from "../../src/graph/state";

describe("Scoring Node", () => {
  // Helper function generating baseline mock research state
  function createMockState(auditedClaims: AuditedClaim[]): ResearchStateType {
    return {
      sessionId: "test-session-score",
      query: "Test query",
      subQuestions: [],
      activeWorkers: [],
      collectedEvidence: [],
      extractedClaims: [],
      auditedClaims,
      overallGroundingScore: 0,
      humanApproved: false,
      humanFeedback: null,
      finalReport: "Draft text",
      iterationCount: 0,
      errors: []
    };
  }

  it("should return neutral default score when no audited claims exist", async () => {
    const state = createMockState([]);
    const result = await scoringNode(state);

    expect(result.overallGroundingScore).toBe(0.5);
    expect(result.errors).toEqual([]);
  });

  it("should calculate high score and pass threshold for verified claims", async () => {
    const claims: AuditedClaim[] = [
      {
        id: "c-1",
        statement: "Postgres supports vector search via pgvector.",
        associatedSources: ["src-1"],
        verdict: "VERIFIED",
        confidenceScore: 0.95,
        groundingRationale: "Direct evidence found."
      },
      {
        id: "c-2",
        statement: "Cosine distance is computed via the <=> operator.",
        associatedSources: ["src-1"],
        verdict: "VERIFIED",
        confidenceScore: 1.0,
        groundingRationale: "Direct evidence found."
      }
    ];

    const state = createMockState(claims);
    const result = await scoringNode(state);

    expect(result.overallGroundingScore).toBeGreaterThanOrEqual(GROUNDING_THRESHOLD);
    expect(result.overallGroundingScore).toBeCloseTo(0.98, 1);
    expect(result.errors).toHaveLength(0);
  });

  it("should penalize unverified claims and flag diagnostic errors below threshold", async () => {
    const claims: AuditedClaim[] = [
      {
        id: "c-1",
        statement: "Postgres supports vector indexing.",
        associatedSources: ["src-1"],
        verdict: "VERIFIED",
        confidenceScore: 0.9,
        groundingRationale: "Supported."
      },
      {
        id: "c-2",
        statement: "Postgres was released yesterday by an anonymous developer.",
        associatedSources: ["src-2"],
        verdict: "UNVERIFIED",
        confidenceScore: 0.1,
        groundingRationale: "Contradicted by documented history."
      },
      {
        id: "c-3",
        statement: "Postgres requires quantum computing hardware.",
        associatedSources: ["src-3"],
        verdict: "UNVERIFIED",
        confidenceScore: 0.05,
        groundingRationale: "Fabricated statement."
      }
    ];

    const state = createMockState(claims);
    const result = await scoringNode(state);

    // Score is 0.9 / 3 = 0.30, which is below 0.75 threshold
    expect(result.overallGroundingScore).toBeLessThan(GROUNDING_THRESHOLD);
    expect(result.overallGroundingScore).toBe(0.3);
    expect(result.errors).toBeDefined();
    expect(result.errors!.length).toBeGreaterThan(0);
    expect(result.errors![0]).toContain("failed threshold");
    expect(result.errors![0]).toContain("Postgres was released yesterday");
  });

  it("should calculate weighted score for partially verified claims", async () => {
    const claims: AuditedClaim[] = [
      {
        id: "c-1",
        statement: "HNSW is faster than IVFFlat in all scenarios.",
        associatedSources: ["src-1"],
        verdict: "PARTIAL",
        confidenceScore: 0.8,
        groundingRationale: "True for query speed but requires more build memory."
      }
    ];

    const state = createMockState(claims);
    const result = await scoringNode(state);

    // Partial verdict gives 0.5 * 0.8 = 0.4
    expect(result.overallGroundingScore).toBe(0.4);
    expect(result.overallGroundingScore).toBeLessThan(GROUNDING_THRESHOLD);
  });
});

