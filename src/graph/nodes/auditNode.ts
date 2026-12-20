import { z } from "zod";
import { ResearchStateType, ResearchStateUpdate, AuditedClaim, AuditedClaimSchema } from "../state";
import { LLMService } from "../../services/llmService";
import { env } from "../../config/env";
import { logger } from "../../utils/logger";

// Schema defining batch of audited claims produced by the evaluation node
export const AuditBatchSchema = z.object({
  auditedClaims: z.array(AuditedClaimSchema)
});

export type AuditBatch = z.infer<typeof AuditBatchSchema>;

// Adversarial auditing node that evaluates atomic claims against collected evidence
export async function auditNode(state: ResearchStateType): Promise<ResearchStateUpdate> {
  const claims = state.extractedClaims || [];
  const evidence = state.collectedEvidence || [];
  logger.info({ msg: "Audit node evaluating atomic claims against evidence", totalClaims: claims.length, totalEvidence: evidence.length });

  if (claims.length === 0) {
    return { auditedClaims: [] };
  }

  // Use high-reasoning OpenAI audit model under circuit breaker protection if key is present
  if (env.OPENAI_API_KEY && env.OPENAI_API_KEY !== "mock-key" && !env.OPENAI_API_KEY.startsWith("mock-")) {
    const evidenceContext = evidence
      .map((e, idx) => `[Source ${idx + 1}: ${e.urlOrId}]\nTitle: ${e.title}\nExcerpt: ${e.snippet}`)
      .join("\n\n");

    const claimsList = claims
      .map((c) => `- ID: ${c.id}\n  Statement: "${c.statement}"\n  Associated Sources: ${c.associatedSources.join(", ")}`)
      .join("\n\n");

    const prompt = `You are a Strict Adversarial Fact-Checking Auditor. Verify every atomic claim against the source evidence excerpts.

RULES:
1. VERIFIED: Claim is directly supported by verbatim text in the evidence. Provide verbatimQuote and high confidenceScore (0.85 - 1.0).
2. PARTIAL: Claim is partially supported or contains extrapolations. Provide confidenceScore (0.4 - 0.8).
3. UNVERIFIED: Claim is unsupported, contradictory, or absent from evidence. ConfidenceScore (0.0 - 0.35).

EVIDENCE:
${evidenceContext || "No evidence available."}

CLAIMS TO AUDIT:
${claimsList}`;

    const result = await LLMService.invokeWithResilience(
      "openai",
      async () => {
        const auditModel = LLMService.getAuditModel().withStructuredOutput(AuditBatchSchema);
        return await auditModel.invoke(prompt);
      },
      (err) => {
        logger.warn({ msg: "LLM adversarial audit failed, falling back to heuristic verification", error: err.message });
        return null;
      }
    );

    if (result && Array.isArray(result.auditedClaims) && result.auditedClaims.length > 0) {
      return {
        auditedClaims: result.auditedClaims
      };
    }
  }

  // Deterministic heuristic verification for offline, test, or fallback environments
  const audited: AuditedClaim[] = claims.map((claim) => {
    // Find matching source evidence by URL or ID
    const matchingSources = evidence.filter((e) =>
      claim.associatedSources.some((src) => src === e.urlOrId || e.urlOrId.includes(src))
    );

    // Combine snippets of matching sources for lexical verification
    const combinedSourceText = matchingSources.map((s) => s.snippet.toLowerCase()).join(" ");
    const claimWords = claim.statement.toLowerCase().split(/\s+/).filter((w) => w.length > 3);

    // Calculate lexical overlap between claim words and source snippets
    const matchCount = claimWords.filter((word) => combinedSourceText.includes(word)).length;
    const overlapRatio = claimWords.length > 0 ? matchCount / claimWords.length : 0;

    let verdict: "VERIFIED" | "PARTIAL" | "UNVERIFIED" = "UNVERIFIED";
    let confidenceScore = 0.2;
    let rationale = "No supporting verbatim evidence found in associated sources.";
    let verbatimQuote: string | undefined = undefined;

    if (overlapRatio >= 0.65) {
      verdict = "VERIFIED";
      confidenceScore = 0.95;
      rationale = `Strong lexical match (${Math.round(overlapRatio * 100)}% overlap) with associated source material.`;
      verbatimQuote = matchingSources[0]?.snippet.slice(0, 120);
    } else if (overlapRatio >= 0.3) {
      verdict = "PARTIAL";
      confidenceScore = 0.6;
      rationale = `Partial semantic overlap (${Math.round(overlapRatio * 100)}%) detected; some assertions require independent confirmation.`;
    }

    return {
      id: claim.id,
      statement: claim.statement,
      associatedSources: claim.associatedSources,
      verdict,
      confidenceScore,
      groundingRationale: rationale,
      verbatimQuote
    };
  });

  return {
    auditedClaims: audited
  };
}
