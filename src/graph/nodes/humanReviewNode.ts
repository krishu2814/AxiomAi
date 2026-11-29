import { ResearchStateType, ResearchStateUpdate } from "../state";
import { logger } from "../../utils/logger";

// Constant identifier for the human review node in graph compilation
export const HUMAN_REVIEW_NODE_NAME = "humanReviewNode";

// Human-in-the-loop review status classification for conditional routing
export type HumanReviewDecision = "approved" | "revise" | "pending";

// Evaluates the current state of human approval or revision directives
export function evaluateHumanReview(state: ResearchStateType): HumanReviewDecision {
  if (state.humanApproved === true) {
    return "approved";
  }

  if (state.humanFeedback && state.humanFeedback.trim().length > 0) {
    return "revise";
  }

  return "pending";
}

// Node function executing human review checkpoint processing in the graph
export async function humanReviewNode(state: ResearchStateType): Promise<ResearchStateUpdate> {
  const decision = evaluateHumanReview(state);

  logger.info({
    msg: "Processing human-in-the-loop review checkpoint",
    sessionId: state.sessionId,
    decision,
    score: state.overallGroundingScore,
    hasFeedback: Boolean(state.humanFeedback)
  });

  if (decision === "approved") {
    logger.info({
      msg: "Human expert approved research report",
      sessionId: state.sessionId,
      reportLength: state.finalReport?.length || 0
    });

    return {
      humanApproved: true
    };
  }

  if (decision === "revise") {
    logger.info({
      msg: "Human reviewer submitted revision instructions",
      sessionId: state.sessionId,
      feedback: state.humanFeedback
    });

    return {
      humanApproved: false,
      humanFeedback: state.humanFeedback
    };
  }

  // Pending state waiting for human interaction via API or UI
  logger.info({
    msg: "Graph halted at human review gate awaiting user decision",
    sessionId: state.sessionId
  });

  return {
    humanApproved: false
  };
}

