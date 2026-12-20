import { z } from "zod";
import { ResearchStateType, ResearchStateUpdate } from "../state";
import { LLMService } from "../../services/llmService";
import { env } from "../../config/env";
import { logger } from "../../utils/logger";

// Schema defining the structured query decomposition plan produced by the supervisor
export const SupervisorPlanSchema = z.object({
  subQuestions: z.array(z.string()).min(1).max(5),
  activeWorkers: z.array(z.enum(["web", "document"])).min(1)
});

export type SupervisorPlan = z.infer<typeof SupervisorPlanSchema>;

// Supervisor agent node that analyzes user inquiries and plans multi-worker research paths
export async function supervisorNode(state: ResearchStateType): Promise<ResearchStateUpdate> {
  const query = state.query?.trim() || "Deep research topic";
  const currentIteration = typeof state.iterationCount === "number" ? state.iterationCount : 0;
  const nextIteration = currentIteration + 1;
  logger.info({ msg: "Supervisor agent analyzing and decomposing research query", query, iteration: nextIteration });

  // Use LLM with structured output under circuit breaker protection if valid API key is present
  if (env.OPENAI_API_KEY && env.OPENAI_API_KEY !== "mock-key" && !env.OPENAI_API_KEY.startsWith("mock-")) {
    const priorIssues = state.errors && state.errors.length > 0 ? `\nPrevious grounding gaps to resolve:\n${state.errors.join("\n")}` : "";
    const prompt = `You are the Lead Research Supervisor. Decompose this complex query into 3 focused, non-overlapping sub-questions for parallel evidence collection: "${query}". Determine which worker channels (web, document) should be dispatched.${priorIssues}`;

    const plan = await LLMService.invokeWithResilience(
      LLMService.getActiveProvider(),
      async () => {
        const plannerModel = LLMService.getStructuredModel(SupervisorPlanSchema, { temperature: 0.1 });
        return await plannerModel.invoke(prompt);
      },
      (err) => {
        logger.warn({ msg: "Supervisor LLM decomposition failed, using heuristic fallback", error: err.message });
        return null;
      }
    );

    if (plan && Array.isArray(plan.subQuestions) && plan.subQuestions.length > 0) {
      return {
        subQuestions: plan.subQuestions,
        activeWorkers: plan.activeWorkers,
        iterationCount: nextIteration
      };
    }
  }

  // Generate deterministic analytical sub-questions for offline, test, or fallback execution
  const fallbackPlan: SupervisorPlan = {
    subQuestions: [
      `What are the core architectural foundations and primary mechanisms of ${query}?`,
      `What are the empirical performance benchmarks and verified trade-offs in ${query}?`,
      `What are the known limitations, edge cases, and future directions concerning ${query}?`
    ],
    activeWorkers: ["web", "document"]
  };

  return {
    subQuestions: fallbackPlan.subQuestions,
    activeWorkers: fallbackPlan.activeWorkers,
    iterationCount: nextIteration
  };
}

