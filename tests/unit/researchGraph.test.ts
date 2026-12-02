import { describe, it, expect, beforeEach, vi } from "vitest";
import { END } from "@langchain/langgraph";
import {
  buildResearchGraph,
  routeWorkers,
  routeAfterScoring,
  routeAfterHumanReview,
  MAX_RESEARCH_ITERATIONS,
  MAX_TOTAL_ITERATIONS
} from "../../src/graph/researchGraph";
import { HUMAN_REVIEW_NODE_NAME } from "../../src/graph/nodes/humanReviewNode";
import { REVISION_NODE_NAME } from "../../src/graph/nodes/revisionNode";
import { resetCheckpointerForTests } from "../../src/graph/checkpointer";
import { SearchService } from "../../src/services/searchService";
import { VectorStoreService } from "../../src/services/vectorStoreService";
import { ResearchStateType } from "../../src/graph/state";

describe("Research Graph Routing & Revision Loop", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetCheckpointerForTests();
  });

  // Helper creating baseline state for conditional edge router tests
  function createRouterState(overrides: Partial<ResearchStateType> = {}): ResearchStateType {
    return {
      sessionId: "graph-session-1",
      query: "Hybrid RAG architectures",
      subQuestions: ["Vector search mechanics"],
      activeWorkers: ["web", "document"],
      collectedEvidence: [],
      extractedClaims: [],
      auditedClaims: [],
      overallGroundingScore: 0.9,
      humanApproved: false,
      humanFeedback: null,
      finalReport: "Draft report",
      iterationCount: 1,
      errors: [],
      ...overrides
    };
  }

  describe("routeWorkers", () => {
    it("should dispatch both web and document workers when both are active", () => {
      const state = createRouterState({ activeWorkers: ["web", "document"] });
      expect(routeWorkers(state)).toEqual(["webWorkerNode", "docWorkerNode"]);
    });

    it("should dispatch only webWorkerNode when document worker is inactive", () => {
      const state = createRouterState({ activeWorkers: ["web"] });
      expect(routeWorkers(state)).toEqual(["webWorkerNode"]);
    });

    it("should fall back to both workers when activeWorkers is empty", () => {
      const state = createRouterState({ activeWorkers: [] });
      expect(routeWorkers(state)).toEqual(["webWorkerNode", "docWorkerNode"]);
    });
  });

  describe("routeAfterScoring", () => {
    it("should loop back to supervisorNode when grounding score is below threshold within iteration cap", () => {
      const state = createRouterState({
        overallGroundingScore: 0.45,
        iterationCount: MAX_RESEARCH_ITERATIONS - 1
      });
      expect(routeAfterScoring(state)).toBe("supervisorNode");
    });

    it("should proceed to humanReviewNode when grounding score meets threshold", () => {
      const state = createRouterState({
        overallGroundingScore: 0.85,
        iterationCount: 1
      });
      expect(routeAfterScoring(state)).toBe(HUMAN_REVIEW_NODE_NAME);
    });

    it("should proceed to humanReviewNode once iteration cap is exhausted even with low score", () => {
      const state = createRouterState({
        overallGroundingScore: 0.4,
        iterationCount: MAX_RESEARCH_ITERATIONS
      });
      expect(routeAfterScoring(state)).toBe(HUMAN_REVIEW_NODE_NAME);
    });
  });

  describe("routeAfterHumanReview", () => {
    it("should terminate at END when humanApproved is true", () => {
      const state = createRouterState({ humanApproved: true });
      expect(routeAfterHumanReview(state)).toBe(END);
    });

    it("should route to revisionNode when humanFeedback is provided", () => {
      const state = createRouterState({
        humanApproved: false,
        humanFeedback: "Expand on latency benchmarks",
        iterationCount: 1
      });
      expect(routeAfterHumanReview(state)).toBe(REVISION_NODE_NAME);
    });

    it("should terminate at END when maximum total iterations are reached", () => {
      const state = createRouterState({
        humanApproved: false,
        humanFeedback: "Expand further",
        iterationCount: MAX_TOTAL_ITERATIONS
      });
      expect(routeAfterHumanReview(state)).toBe(END);
    });
  });

  describe("Compiled StateGraph Compilation", () => {
    it("should compile the research graph cleanly with interrupt gate configured", async () => {
      const graph = buildResearchGraph({ enableInterrupt: true });
      expect(graph).toBeDefined();

      const drawable = await graph.getGraphAsync();
      expect(drawable.nodes).toHaveProperty(HUMAN_REVIEW_NODE_NAME);
      expect(drawable.nodes).toHaveProperty(REVISION_NODE_NAME);
      expect(drawable.nodes).toHaveProperty("supervisorNode");
    });

    it("should pause at humanReviewNode, incorporate feedback via revisionNode, and complete on approval", async () => {
      vi.spyOn(VectorStoreService, "search").mockResolvedValue([]);
      vi.spyOn(SearchService, "search").mockImplementation(async (q: string) => [
        {
          title: `Reference for ${q.slice(0, 24)}`,
          url: `https://example.com/${encodeURIComponent(q.slice(0, 16))}`,
          content: `Empirical evidence confirming ${q} with measurable throughput and cost trade-offs.`,
          score: 0.92
        }
      ]);

      const graph = buildResearchGraph({ enableInterrupt: true });
      const config = { configurable: { thread_id: "hitl-loop-test-thread" } };

      // Start research pipeline and pause before human review gate
      await graph.invoke(
        {
          sessionId: "hitl-loop-1",
          query: "Postgres pgvector vs Pinecone"
        },
        config
      );

      const pausedState = await graph.getState(config);
      expect(pausedState.next).toContain(HUMAN_REVIEW_NODE_NAME);
      const initialReport = pausedState.values.finalReport;
      expect(initialReport).toContain("# Postgres pgvector vs Pinecone");

      // Submit revision feedback without full approval
      await graph.updateState(config, {
        humanFeedback: "Expand on cost trade-offs",
        humanApproved: false
      });

      // Resume graph so revisionNode mutates draft and routes back before humanReviewNode
      await graph.invoke(null, config);

      const revisedState = await graph.getState(config);
      expect(revisedState.next).toContain(HUMAN_REVIEW_NODE_NAME);
      expect(revisedState.values.finalReport).toContain("Revision Addendum");
      expect(revisedState.values.finalReport).toContain("Expand on cost trade-offs");
      expect(revisedState.values.finalReport).toContain("## Executive Summary");
      expect(revisedState.values.humanFeedback).toBeNull();

      // Approve the revised report and complete execution
      await graph.updateState(config, { humanApproved: true });
      const completedState = await graph.invoke(null, config);

      expect(completedState.humanApproved).toBe(true);
      const finalSnapshot = await graph.getState(config);
      expect(finalSnapshot.next).toEqual([]);
    });
  });
});
