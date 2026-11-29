import { ResearchStateType, ResearchStateUpdate } from "../state";
import { logger } from "../../utils/logger";

// Scoring threshold required for automated approval before human-in-the-loop review
export const GROUNDING_THRESHOLD = 0.75;

// Node calculating overall grounding score and evaluating hallucination risk across audited claims
export async function scoringNode(state: ResearchStateType): Promise<ResearchStateUpdate> {
  const audited = state.auditedClaims || [];
  logger.info({ msg: "Scoring node calibrating confidence and hallucination metrics", claimCount: audited.length });

  // Handle case where no claims exist for evaluation
  if (audited.length === 0) {
    return {
      overallGroundingScore: 0.5,
      errors: []
    };
  }

  // Calculate weighted veracity score for each audited claim
  let totalWeightedScore = 0;
  const unverifiedStatements: string[] = [];

  for (const claim of audited) {
    const confidence = Math.min(1.0, Math.max(0.0, claim.confidenceScore));

    if (claim.verdict === "VERIFIED") {
      totalWeightedScore += 1.0 * confidence;
    } else if (claim.verdict === "PARTIAL") {
      totalWeightedScore += 0.5 * confidence;
    } else {
      // Unverified claims receive zero weight and are logged for potential hallucination
      unverifiedStatements.push(`"${claim.statement}" (Rationale: ${claim.groundingRationale})`);
    }
  }

  // Compute normalized score across claims bounded from 0.0 to 1.0
  const rawScore = totalWeightedScore / audited.length;
  const finalGroundingScore = Math.round(rawScore * 100) / 100;

  const diagnostics: string[] = [];

  // Flag warning if score falls below required veracity threshold
  if (finalGroundingScore < GROUNDING_THRESHOLD) {
    logger.warn({
      msg: "Grounding score below threshold, flagging hallucination risk",
      score: finalGroundingScore,
      threshold: GROUNDING_THRESHOLD,
      unverifiedCount: unverifiedStatements.length
    });

    diagnostics.push(
      `Grounding score (${finalGroundingScore}) failed threshold (${GROUNDING_THRESHOLD}). Unverified propositions: ${unverifiedStatements.join("; ")}`
    );
  } else {
    logger.info({ msg: "Grounding score passed threshold", score: finalGroundingScore });
  }

  return {
    overallGroundingScore: finalGroundingScore,
    errors: diagnostics
  };
}

