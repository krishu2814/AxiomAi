import { z } from "zod";
import { ResearchStateType, ResearchStateUpdate, AtomicClaim, AtomicClaimSchema } from "../state";
import { LLMService } from "../../services/llmService";
import { env } from "../../config/env";
import { logger } from "../../utils/logger";

// Schema defining the structured list of atomic claims extracted from research evidence
export const ExtractedClaimsSchema = z.object({
  claims: z.array(AtomicClaimSchema)
});

export type ExtractedClaims = z.infer<typeof ExtractedClaimsSchema>;

// Node responsible for breaking aggregated evidence into discrete, falsifiable factual claims
export async function claimExtractorNode(state: ResearchStateType): Promise<ResearchStateUpdate> {
  const evidence = state.collectedEvidence || [];
  logger.info({ msg: "Claim extractor node processing aggregated evidence", totalEvidence: evidence.length });

  if (evidence.length === 0) {
    return { extractedClaims: [] };
  }

  // Attempt LLM structured extraction under circuit breaker protection if API key is active
  if (env.OPENAI_API_KEY && env.OPENAI_API_KEY !== "mock-key" && !env.OPENAI_API_KEY.startsWith("mock-")) {
    const contextText = evidence
      .map((e, idx) => `[Source ${idx + 1}: ${e.urlOrId}]\nTitle: ${e.title}\nSnippet: ${e.snippet}`)
      .join("\n\n");

    const prompt = `You are a Fact-Checking Logic Auditor. Analyze the collected evidence below for the research inquiry "${state.query}". Extract 3 to 6 atomic, discrete, falsifiable factual propositions that must be audited. For each proposition, provide a unique ID (e.g. claim-1), the factual statement, and an array of associatedSources containing the relevant source URL or document ID.\n\nEVIDENCE:\n${contextText}`;

    const result = await LLMService.invokeWithResilience(
      LLMService.getActiveProvider(),
      async () => {
        const extractorModel = LLMService.getStructuredModel(ExtractedClaimsSchema, { temperature: 0.1 });
        return await extractorModel.invoke(prompt);
      },
      (err) => {
        logger.warn({ msg: "LLM atomic claim extraction failed, using heuristic fallback", error: err.message });
        return null;
      }
    );

    if (result && Array.isArray(result.claims) && result.claims.length > 0) {
      return {
        extractedClaims: result.claims
      };
    }
  }

  // Deterministic fallback: extract atomic propositions from top evidence snippets
  const fallbackClaims: AtomicClaim[] = [];
  let claimCounter = 1;

  for (const item of evidence.slice(0, 5)) {
    // Extract first coherent sentence from snippet as candidate atomic claim
    const sentences = item.snippet.split(/(?<=[.?!])\s+/).filter((s) => s.trim().length > 20);
    const statement = sentences[0] || item.snippet.slice(0, 140);

    fallbackClaims.push({
      id: `claim-${claimCounter++}`,
      statement: statement.trim(),
      associatedSources: [item.urlOrId]
    });
  }

  return {
    extractedClaims: fallbackClaims
  };
}

