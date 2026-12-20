import { z } from "zod";
import { ResearchStateType, ResearchStateUpdate, SearchEvidence } from "../state";
import { SearchService } from "../../services/searchService";
import { LLMService } from "../../services/llmService";
import { env } from "../../config/env";
import { logger } from "../../utils/logger";

// Constant identifier for the revision node in graph compilation
export const REVISION_NODE_NAME = "revisionNode";

// Structured schema deciding whether feedback requires targeted micro-searches
export const RevisionPlanSchema = z.object({
  needsMicroSearch: z.boolean(),
  targetedQueries: z.array(z.string()).max(3),
  revisionInstruction: z.string()
});

export type RevisionPlan = z.infer<typeof RevisionPlanSchema>;

// Heuristic keywords signaling that feedback requests fresh empirical data or deeper comparison
const MICRO_SEARCH_KEYWORDS = [
  "cost",
  "price",
  "pricing",
  "benchmark",
  "metric",
  "metrics",
  "compare",
  "comparison",
  "trade-off",
  "tradeoff",
  "expand",
  "latency",
  "throughput",
  "research",
  "data",
  "evidence",
  "latest",
  "citation"
];

// Determines deterministically whether human feedback calls for targeted micro-search queries
export function detectMicroSearchNeed(query: string, feedback: string): RevisionPlan {
  const normalized = feedback.toLowerCase();
  const requiresSearch = MICRO_SEARCH_KEYWORDS.some((kw) => normalized.includes(kw));

  const targetedQueries: string[] = [];
  if (requiresSearch) {
    const cleanFocus = feedback.replace(/^(please|kindly|can you)\s+/i, "").trim();
    targetedQueries.push(`${query} ${cleanFocus}`.trim());
  }

  return {
    needsMicroSearch: requiresSearch,
    targetedQueries,
    revisionInstruction: feedback.trim()
  };
}

// Inserts or appends a targeted revision addendum while preserving existing verified report sections
function mergeRevisionIntoReport(
  currentReport: string,
  feedback: string,
  newEvidence: SearchEvidence[],
  existingEvidenceCount: number
): string {
  const baseReport = currentReport.trim() || "# Research Synthesis Report";
  const citationStart = existingEvidenceCount + 1;

  // Build citation bullets from any newly gathered micro-search evidence
  const evidenceBullets = newEvidence.length > 0
    ? newEvidence
        .map((item, idx) => `- **Targeted Finding [${citationStart + idx}]**: ${item.snippet.slice(0, 180)} (${item.title})`)
        .join("\n")
    : `- **Refined Analysis**: Report updated directly to address reviewer directive: "${feedback.trim()}".`;

  const revisionBlock = `\n\n### Revision Addendum (Reviewer Directive)\n**Focus**: ${feedback.trim()}\n${evidenceBullets}`;

  // Build additional reference lines for any new micro-search sources
  const newReferenceLines = newEvidence
    .map((item, idx) => `[${citationStart + idx}] ${item.title} - ${item.urlOrId} (${item.source})`)
    .join("\n");

  const referencesHeader = "## References";
  const refIndex = baseReport.indexOf(referencesHeader);

  // Preserve verified body sections by injecting revision addendum just before References
  if (refIndex !== -1) {
    const beforeRefs = baseReport.slice(0, refIndex).trimEnd();
    const refsSection = baseReport.slice(refIndex).trimEnd();
    const updatedRefs = newReferenceLines ? `${refsSection}\n${newReferenceLines}` : refsSection;
    return `${beforeRefs}${revisionBlock}\n\n${updatedRefs}`;
  }

  // Append addendum and references if draft lacked a dedicated References heading
  const appendedRefs = newReferenceLines ? `\n\n${referencesHeader}\n${newReferenceLines}` : "";
  return `${baseReport}${revisionBlock}${appendedRefs}`;
}

// Node incorporating human review feedback via targeted micro-searches and section updates
export async function revisionNode(state: ResearchStateType): Promise<ResearchStateUpdate> {
  const feedback = state.humanFeedback?.trim() || "";
  const currentReport = state.finalReport || "";
  const currentIteration = typeof state.iterationCount === "number" ? state.iterationCount : 0;
  const nextIteration = currentIteration + 1;

  logger.info({
    msg: "Revision node incorporating human feedback",
    sessionId: state.sessionId,
    iteration: nextIteration,
    hasFeedback: feedback.length > 0
  });

  if (!feedback) {
    return {
      humanFeedback: null,
      humanApproved: false
    };
  }

  // Decide whether targeted micro-searches are required for the requested section
  let plan = detectMicroSearchNeed(state.query || "research topic", feedback);

  if (env.OPENAI_API_KEY && env.OPENAI_API_KEY !== "mock-key" && !env.OPENAI_API_KEY.startsWith("mock-")) {
    const planPrompt = `Analyze this reviewer feedback for the research query "${state.query}":\nFeedback: "${feedback}"\n\nDetermine if targeted web micro-searches are needed to gather missing facts, metrics, or trade-offs.`;
    const llmPlan = await LLMService.invokeWithResilience(
      LLMService.getActiveProvider(),
      async () => {
        const plannerModel = LLMService.getStructuredModel(RevisionPlanSchema, { temperature: 0.1 });
        return await plannerModel.invoke(planPrompt);
      },
      (err) => {
        logger.warn({ msg: "LLM revision planner failed, falling back to heuristic detector", error: err.message });
        return null;
      }
    );

    const parsedPlan = RevisionPlanSchema.safeParse(llmPlan);
    if (parsedPlan.success) {
      plan = parsedPlan.data;
    }
  }

  // Execute targeted micro-searches when flagged without re-running full supervisor discovery
  const newEvidence: SearchEvidence[] = [];
  if (plan.needsMicroSearch && plan.targetedQueries.length > 0) {
    for (const subQ of plan.targetedQueries) {
      try {
        const searchItems = await SearchService.search(subQ, { maxResults: 2 });
        for (const item of searchItems) {
          newEvidence.push({
            source: "web",
            title: item.title,
            urlOrId: item.url,
            snippet: item.content,
            subQuestion: subQ,
            score: item.score ?? 0.85
          });
        }
      } catch (err: any) {
        logger.warn({ msg: "Targeted micro-search failed during revision", query: subQ, error: err.message });
      }
    }
  }

  // Preserve verified claims and sections while mutating only targeted areas when LLM is active
  const verifiedStatements = (state.auditedClaims || [])
    .filter((claim) => claim.verdict === "VERIFIED")
    .map((claim) => `- ${claim.statement}`)
    .join("\n");

  if (env.OPENAI_API_KEY && env.OPENAI_API_KEY !== "mock-key" && !env.OPENAI_API_KEY.startsWith("mock-")) {
    const citationStart = (state.collectedEvidence?.length || 0) + 1;
    const newEvidenceContext = newEvidence
      .map((e, idx) => `[${citationStart + idx}] ${e.title} (${e.urlOrId})\nExcerpt: ${e.snippet}`)
      .join("\n\n");

    const revisionPrompt = `You are a Principal Research Editor revising an existing audited report.

REVIEWER FEEDBACK:
"${feedback}"

VERIFIED CLAIMS TO STRICTLY PRESERVE UNCHANGED:
${verifiedStatements || "Preserve all factual verified sections."}

NEW MICRO-SEARCH EVIDENCE:
${newEvidenceContext || "No additional external sources fetched."}

CURRENT REPORT:
${currentReport}

Update or expand ONLY the sections addressed by the reviewer feedback while preserving all verified sections and existing citation numbers. Append any new references sequentially under ## References.`;

    const revisedText = await LLMService.invokeWithResilience(
      LLMService.getActiveProvider(),
      async () => {
        const revisionModel = LLMService.getModel({ temperature: 0.25 });
        const response = await revisionModel.invoke(revisionPrompt);
        return typeof response.content === "string" ? response.content : JSON.stringify(response.content);
      },
      (err) => {
        logger.warn({ msg: "LLM draft revision failed, applying deterministic section merge", error: err.message });
        return null;
      }
    );

    if (revisedText && revisedText.trim().length > 100) {
      return {
        finalReport: revisedText.trim(),
        collectedEvidence: newEvidence,
        humanFeedback: null,
        humanApproved: false,
        iterationCount: nextIteration
      };
    }
  }

  // Deterministic fallback preserving verified report text and appending targeted revision block
  const updatedReport = mergeRevisionIntoReport(
    currentReport,
    feedback,
    newEvidence,
    state.collectedEvidence?.length || 0
  );

  return {
    finalReport: updatedReport,
    collectedEvidence: newEvidence,
    humanFeedback: null,
    humanApproved: false,
    iterationCount: nextIteration
  };
}
