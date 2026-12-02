import { describe, it, expect } from "vitest";
import {
  humanReviewNode,
  evaluateHumanReview,
  HUMAN_REVIEW_NODE_NAME
} from "../../src/graph/nodes/humanReviewNode";
import { ResearchStateType } from "../../src/graph/state";

describe("Human Review Node", () => {
  // Helper generating base research state for review testing
  function createReviewMockState(partial: Partial<ResearchStateType> = {}): ResearchStateType {
    return {
      sessionId: "session-hitl-1",
      query: "Analyze database indexing trade-offs",
      subQuestions: [],
      activeWorkers: [],
      collectedEvidence: [],
      extractedClaims: [],
      auditedClaims: [],
      overallGroundingScore: 0.88,
      humanApproved: false,
      humanFeedback: null,
      finalReport: "Comprehensive comparative report draft.",
      iterationCount: 0,
      errors: [],
      ...partial
    };
  }

  it("should export the correct graph node identifier", () => {
    expect(HUMAN_REVIEW_NODE_NAME).toBe("humanReviewNode");
  });

  describe("evaluateHumanReview", () => {
    it("should classify state as approved when humanApproved is true", () => {
      const state = createReviewMockState({ humanApproved: true });
      expect(evaluateHumanReview(state)).toBe("approved");
    });

    it("should classify state as revise when feedback is provided", () => {
      const state = createReviewMockState({
        humanApproved: false,
        humanFeedback: "Please include memory consumption metrics."
      });
      expect(evaluateHumanReview(state)).toBe("revise");
    });

    it("should classify state as pending when awaiting human response", () => {
      const state = createReviewMockState({
        humanApproved: false,
        humanFeedback: null
      });
      expect(evaluateHumanReview(state)).toBe("pending");
    });

    it("should classify state as pending when feedback is whitespace only", () => {
      const state = createReviewMockState({
        humanApproved: false,
        humanFeedback: "   "
      });
      expect(evaluateHumanReview(state)).toBe("pending");
    });
  });

  describe("humanReviewNode", () => {
    it("should process approved state and maintain humanApproved true", async () => {
      const state = createReviewMockState({ humanApproved: true });
      const update = await humanReviewNode(state);

      expect(update.humanApproved).toBe(true);
    });

    it("should process revision state and retain feedback directive", async () => {
      const state = createReviewMockState({
        humanApproved: false,
        humanFeedback: "Add section on SSD vs HDD benchmarks"
      });
      const update = await humanReviewNode(state);

      expect(update.humanApproved).toBe(false);
      expect(update.humanFeedback).toBe("Add section on SSD vs HDD benchmarks");
    });

    it("should return pending unapproved state when waiting for user interaction", async () => {
      const state = createReviewMockState({
        humanApproved: false,
        humanFeedback: null
      });
      const update = await humanReviewNode(state);

      expect(update.humanApproved).toBe(false);
    });
  });
});

