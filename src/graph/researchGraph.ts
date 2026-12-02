import { StateGraph, START, END } from "@langchain/langgraph";
import { ResearchAnnotation, ResearchStateType } from "./state";
import { getCheckpointer } from "./checkpointer";
import { supervisorNode } from "./nodes/supervisorNode";
import { webWorkerNode } from "./nodes/webWorkerNode";
import { docWorkerNode } from "./nodes/docWorkerNode";
import { aggregatorNode } from "./nodes/aggregatorNode";
import { drafterNode } from "./nodes/drafterNode";
import { claimExtractorNode } from "./nodes/claimExtractorNode";
import { auditNode } from "./nodes/auditNode";
import { scoringNode, GROUNDING_THRESHOLD } from "./nodes/scoringNode";
import {
  humanReviewNode,
  evaluateHumanReview,
  HUMAN_REVIEW_NODE_NAME
} from "./nodes/humanReviewNode";
import { revisionNode, REVISION_NODE_NAME } from "./nodes/revisionNode";
import { logger } from "../utils/logger";

// Maximum automatic re-research loops allowed before proceeding to human review
export const MAX_RESEARCH_ITERATIONS = 2;

// Maximum combined research and revision cycles allowed to prevent infinite loops
export const MAX_TOTAL_ITERATIONS = 5;

// Options controlling compiled graph interrupt behavior
export interface BuildResearchGraphOptions {
  enableInterrupt?: boolean;
}

// Routes supervisor output to active research worker nodes in parallel
export function routeWorkers(state: ResearchStateType): string[] {
  const active = state.activeWorkers || [];
  const targets: string[] = [];

  if (active.includes("web")) {
    targets.push("webWorkerNode");
  }
  if (active.includes("document")) {
    targets.push("docWorkerNode");
  }

  // Fallback to dispatching both workers if activeWorkers list is empty
  if (targets.length === 0) {
    return ["webWorkerNode", "docWorkerNode"];
  }

  return targets;
}

// Routes execution after confidence scoring either back to supervisor or onward to review
export function routeAfterScoring(state: ResearchStateType): string {
  const score = state.overallGroundingScore ?? 0;
  const iterations = state.iterationCount ?? 0;

  if (score < GROUNDING_THRESHOLD && iterations < MAX_RESEARCH_ITERATIONS) {
    logger.warn({
      msg: "Grounding score below threshold; routing back to supervisor for targeted re-research",
      score,
      threshold: GROUNDING_THRESHOLD,
      iteration: iterations
    });
    return "supervisorNode";
  }

  return HUMAN_REVIEW_NODE_NAME;
}

// Routes execution after human review based on approval status or feedback directives
export function routeAfterHumanReview(state: ResearchStateType): string {
  const decision = evaluateHumanReview(state);
  const iterations = state.iterationCount ?? 0;

  if (decision === "approved") {
    return END;
  }

  if (decision === "revise") {
    if (iterations >= MAX_TOTAL_ITERATIONS) {
      logger.warn({
        msg: "Maximum revision iterations reached; terminating graph loop",
        sessionId: state.sessionId,
        iteration: iterations
      });
      return END;
    }

    logger.info({
      msg: "Routing human feedback into targeted revision loop",
      sessionId: state.sessionId,
      iteration: iterations
    });
    return REVISION_NODE_NAME;
  }

  return END;
}

// Builds and compiles the complete multi-agent AxiomAi research graph
export function buildResearchGraph(options: BuildResearchGraphOptions = {}) {
  const enableInterrupt = options.enableInterrupt ?? true;

  const builder = new StateGraph(ResearchAnnotation)
    .addNode("supervisorNode", supervisorNode)
    .addNode("webWorkerNode", webWorkerNode)
    .addNode("docWorkerNode", docWorkerNode)
    .addNode("aggregatorNode", aggregatorNode)
    .addNode("drafterNode", drafterNode)
    .addNode("claimExtractorNode", claimExtractorNode)
    .addNode("auditNode", auditNode)
    .addNode("scoringNode", scoringNode)
    .addNode(HUMAN_REVIEW_NODE_NAME, humanReviewNode)
    .addNode(REVISION_NODE_NAME, revisionNode)
    // Entry point dispatches query to supervisor planner
    .addEdge(START, "supervisorNode")
    // Supervisor fans out to active workers in parallel
    .addConditionalEdges("supervisorNode", routeWorkers, ["webWorkerNode", "docWorkerNode"])
    // Parallel workers converge on aggregator
    .addEdge("webWorkerNode", "aggregatorNode")
    .addEdge("docWorkerNode", "aggregatorNode")
    // Core synthesis and adversarial auditing pipeline
    .addEdge("aggregatorNode", "drafterNode")
    .addEdge("drafterNode", "claimExtractorNode")
    .addEdge("claimExtractorNode", "auditNode")
    .addEdge("auditNode", "scoringNode")
    // Conditional loop back on low grounding score, or proceed to human gate
    .addConditionalEdges("scoringNode", routeAfterScoring, {
      supervisorNode: "supervisorNode",
      [HUMAN_REVIEW_NODE_NAME]: HUMAN_REVIEW_NODE_NAME
    })
    // Conditional routing from human review to revision loop or final completion
    .addConditionalEdges(HUMAN_REVIEW_NODE_NAME, routeAfterHumanReview, {
      [REVISION_NODE_NAME]: REVISION_NODE_NAME,
      [END]: END
    })
    // Revised draft re-enters claim extraction, auditing, and scoring without re-running full pipeline
    .addEdge(REVISION_NODE_NAME, "claimExtractorNode");

  return builder.compile({
    checkpointer: getCheckpointer(),
    interruptBefore: enableInterrupt ? [HUMAN_REVIEW_NODE_NAME] : []
  });
}
