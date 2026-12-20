import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { buildResearchGraph, MAX_RESEARCH_ITERATIONS } from "../../src/graph/researchGraph";
import { HUMAN_REVIEW_NODE_NAME } from "../../src/graph/nodes/humanReviewNode";
import { resetCheckpointerForTests } from "../../src/graph/checkpointer";
import { SearchEvidence } from "../../src/graph/state";
import { LLMService } from "../../src/services/llmService";
import { SearchService } from "../../src/services/searchService";
import { VectorStoreService } from "../../src/services/vectorStoreService";
import { getCircuitBreaker, resetAllCircuitBreakersForTests } from "../../src/utils/circuitBreaker";
import { env } from "../../src/config/env";

describe("Deterministic E2E Research Graph Execution (Mocked LLMs)", () => {
  const originalOpenAiKey = env.OPENAI_API_KEY;

  beforeEach(() => {
    vi.restoreAllMocks();
    resetCheckpointerForTests();
    resetAllCircuitBreakersForTests();
    env.OPENAI_API_KEY = "sk-test-deterministic-llm";
  });

  afterEach(() => {
    env.OPENAI_API_KEY = originalOpenAiKey;
  });

  it("should execute full multi-agent pipeline with mocked LLMs, deduplicate parallel evidence, and complete on approval", async () => {
    vi.spyOn(SearchService, "search").mockImplementation(async (query: string) => [
      {
        title: "pgvector HNSW Documentation",
        url: "https://example.com/pgvector-hnsw",
        content: "pgvector implements HNSW indexing in PostgreSQL for fast sub-10ms approximate nearest neighbor lookup.",
        score: 0.94
      },
      {
        title: `Web Study for ${query.slice(0, 18)}`,
        url: `https://example.com/study/${encodeURIComponent(query.slice(0, 10))}`,
        content: "Unified SQL transactions allow ACID guarantees alongside vector similarity filtering.",
        score: 0.89
      }
    ]);

    vi.spyOn(VectorStoreService, "search").mockResolvedValue([
      {
        chunkId: "chunk-internal-1",
        documentId: "doc-1",
        documentTitle: "Internal Infrastructure Benchmark",
        content: "PostgreSQL handles hybrid metadata + vector queries without external cluster synchronization.",
        similarity: 0.91
      }
    ]);

    // Route structured LLM calls by prompt intent deterministically
    vi.spyOn(LLMService, "getStructuredModel").mockImplementation((() => ({
      invoke: vi.fn(async (prompt: string) => {
        if (prompt.includes("Lead Research Supervisor")) {
          return {
            subQuestions: [
              "How does pgvector HNSW indexing perform inside PostgreSQL?",
              "What ACID and hybrid filtering advantages exist?"
            ],
            activeWorkers: ["web", "document"]
          };
        }
        if (prompt.includes("Fact-Checking Logic Auditor")) {
          return {
            claims: [
              {
                id: "claim-llm-1",
                statement: "pgvector implements HNSW indexing in PostgreSQL for sub-10ms ANN search.",
                associatedSources: ["https://example.com/pgvector-hnsw"]
              },
              {
                id: "claim-llm-2",
                statement: "PostgreSQL preserves ACID transactions for hybrid metadata and vector filters.",
                associatedSources: ["chunk-internal-1"]
              }
            ]
          };
        }
        return {
          needsMicroSearch: false,
          targetedQueries: [],
          revisionInstruction: "Apply editorial refinements"
        };
      })
    })) as any);

    vi.spyOn(LLMService, "getModel").mockImplementation((() => ({
      invoke: vi.fn(async () => ({
        content: `# Hybrid Vector Search Architecture

## Executive Summary
pgvector implements HNSW indexing inside PostgreSQL for sub-10ms ANN search [1] while preserving ACID transactions for hybrid queries [2].

## Key Findings
- **Indexing**: HNSW graph index supports fast recall [1].
- **Transactional Integrity**: Internal benchmarks confirm zero sync lag [2].

## References
[1] pgvector HNSW Documentation - https://example.com/pgvector-hnsw (web)
[2] Internal Infrastructure Benchmark - chunk-internal-1 (document)`
      }))
    })) as any);

    vi.spyOn(LLMService, "getAuditModel").mockImplementation((() => ({
      withStructuredOutput: () => ({
        invoke: vi.fn(async () => ({
          auditedClaims: [
            {
              id: "claim-llm-1",
              statement: "pgvector implements HNSW indexing in PostgreSQL for sub-10ms ANN search.",
              associatedSources: ["https://example.com/pgvector-hnsw"],
              verdict: "VERIFIED",
              confidenceScore: 0.96,
              groundingRationale: "Verbatim support from pgvector HNSW documentation.",
              verbatimQuote: "pgvector implements HNSW indexing in PostgreSQL"
            },
            {
              id: "claim-llm-2",
              statement: "PostgreSQL preserves ACID transactions for hybrid metadata and vector filters.",
              associatedSources: ["chunk-internal-1"],
              verdict: "VERIFIED",
              confidenceScore: 0.92,
              groundingRationale: "Directly confirmed by internal benchmark document.",
              verbatimQuote: "PostgreSQL handles hybrid metadata + vector queries"
            }
          ]
        }))
      })
    })) as any);

    const graph = buildResearchGraph({ enableInterrupt: true });
    const config = { configurable: { thread_id: "e2e-mock-llm-1" } };

    await graph.invoke({ sessionId: "e2e-1", query: "Hybrid Vector Search Architecture" }, config);

    const pausedSnapshot = await graph.getState(config);
    expect(pausedSnapshot.next).toContain(HUMAN_REVIEW_NODE_NAME);
    expect(pausedSnapshot.values.subQuestions).toHaveLength(2);
    expect(pausedSnapshot.values.overallGroundingScore).toBeGreaterThanOrEqual(0.75);
    expect(pausedSnapshot.values.finalReport).toContain("Hybrid Vector Search Architecture");

    // Verify deduplication prevented duplicate entries of the identical pgvector URL across sub-questions
    const hnswUrls = pausedSnapshot.values.collectedEvidence.filter(
      (e: SearchEvidence) => e.urlOrId === "https://example.com/pgvector-hnsw"
    );
    expect(hnswUrls).toHaveLength(1);

    // Approve and run to completion
    await graph.updateState(config, { humanApproved: true });
    const completed = await graph.invoke(null, config);

    expect(completed.humanApproved).toBe(true);
    expect((await graph.getState(config)).next).toEqual([]);
  });

  it("should trigger automatic supervisor re-research loop on low grounding score and recover", async () => {
    vi.spyOn(SearchService, "search").mockResolvedValue([
      {
        title: "Distributed Cache Paper",
        url: "https://example.com/cache-paper",
        content: "Consistent hashing distributes keys across shard nodes with minimal rehashing overhead.",
        score: 0.9
      }
    ]);
    vi.spyOn(VectorStoreService, "search").mockResolvedValue([]);

    let supervisorCalls = 0;
    vi.spyOn(LLMService, "getStructuredModel").mockImplementation((() => ({
      invoke: vi.fn(async (prompt: string) => {
        if (prompt.includes("Lead Research Supervisor")) {
          supervisorCalls += 1;
          return {
            subQuestions: [`Sub-question pass ${supervisorCalls}`],
            activeWorkers: ["web"]
          };
        }
        return {
          claims: [
            {
              id: `c-pass-${supervisorCalls}`,
              statement: "Consistent hashing minimizes key movement during shard scaling.",
              associatedSources: ["https://example.com/cache-paper"]
            }
          ]
        };
      })
    })) as any);

    vi.spyOn(LLMService, "getModel").mockImplementation((() => ({
      invoke: vi.fn(async () => ({
        content: "# Consistent Hashing\n\n## Executive Summary\nConsistent hashing distributes keys with minimal movement [1].\n\n## References\n[1] Distributed Cache Paper - https://example.com/cache-paper (web)"
      }))
    })) as any);

    // First audit pass intentionally scores below threshold to force loop; second pass verifies cleanly
    let auditPass = 0;
    vi.spyOn(LLMService, "getAuditModel").mockImplementation((() => ({
      withStructuredOutput: () => ({
        invoke: vi.fn(async () => {
          auditPass += 1;
          if (auditPass === 1) {
            return {
              auditedClaims: [
                {
                  id: "c-pass-1",
                  statement: "Unverified preliminary claim",
                  associatedSources: ["https://example.com/cache-paper"],
                  verdict: "UNVERIFIED",
                  confidenceScore: 0.1,
                  groundingRationale: "Insufficient primary confirmation on first pass."
                }
              ]
            };
          }
          return {
            auditedClaims: [
              {
                id: "c-pass-2",
                statement: "Consistent hashing minimizes key movement during shard scaling.",
                associatedSources: ["https://example.com/cache-paper"],
                verdict: "VERIFIED",
                confidenceScore: 0.95,
                groundingRationale: "Verified on re-research pass."
              }
            ]
          };
        })
      })
    })) as any);

    const graph = buildResearchGraph({ enableInterrupt: true });
    const config = { configurable: { thread_id: "e2e-reresearch-loop" } };

    await graph.invoke({ sessionId: "e2e-loop", query: "Consistent Hashing Scaling" }, config);

    const snapshot = await graph.getState(config);
    expect(supervisorCalls).toBe(MAX_RESEARCH_ITERATIONS);
    expect(auditPass).toBe(2);
    expect(snapshot.values.iterationCount).toBe(2);
    expect(snapshot.values.overallGroundingScore).toBeGreaterThanOrEqual(0.75);
    expect(snapshot.next).toContain(HUMAN_REVIEW_NODE_NAME);
  });

  it("should degrade gracefully to deterministic pipeline when mocked LLMs throw errors", async () => {
    // Use instant sleep on the provider breaker so retry/trip assertions run without real delays
    const provider = LLMService.getActiveProvider();
    getCircuitBreaker(provider, { failureThreshold: 3, cooldownMs: 5000, retryAttempts: 1, baseDelayMs: 1, sleepFn: async () => {} });
    getCircuitBreaker("openai", { failureThreshold: 3, cooldownMs: 5000, retryAttempts: 1, baseDelayMs: 1, sleepFn: async () => {} });

    vi.spyOn(SearchService, "search").mockResolvedValue([
      {
        title: "Resilient Consensus Notes",
        url: "https://example.com/raft",
        content: "Raft elects a single leader per term using randomized election timeouts for split-vote prevention.",
        score: 0.9
      }
    ]);
    vi.spyOn(VectorStoreService, "search").mockResolvedValue([]);

    // Force every LLM client invocation to fail
    vi.spyOn(LLMService, "getStructuredModel").mockImplementation((() => ({
      invoke: vi.fn().mockRejectedValue(new Error("429 Rate Limit"))
    })) as any);
    vi.spyOn(LLMService, "getModel").mockImplementation((() => ({
      invoke: vi.fn().mockRejectedValue(new Error("503 Service Unavailable"))
    })) as any);
    vi.spyOn(LLMService, "getAuditModel").mockImplementation((() => ({
      withStructuredOutput: () => ({
        invoke: vi.fn().mockRejectedValue(new Error("500 Internal Error"))
      })
    })) as any);

    const graph = buildResearchGraph({ enableInterrupt: false });
    const config = { configurable: { thread_id: "e2e-outage-fallback" } };

    const result = await graph.invoke({ sessionId: "e2e-fallback", query: "Raft Consensus" }, config);

    expect(result.finalReport).toContain("# Raft Consensus");
    expect(result.auditedClaims.length).toBeGreaterThan(0);
    expect(typeof result.overallGroundingScore).toBe("number");
    // Confirm graph nodes routed through circuit breaker protection
    expect(getCircuitBreaker(provider).getMetrics().totalFailures).toBeGreaterThan(0);
  });
});
