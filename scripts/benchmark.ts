import { v4 as uuidv4 } from "uuid";
import { buildResearchGraph } from "../src/graph/researchGraph";
import { resetCheckpointerForTests } from "../src/graph/checkpointer";
import { AuditedClaim, SearchEvidence } from "../src/graph/state";
import { GROUNDING_THRESHOLD } from "../src/graph/nodes/scoringNode";
import { logger } from "../src/utils/logger";

// Release quality gate thresholds validated by the benchmark harness
export const BENCHMARK_TARGETS = {
  minGroundingScore: 0.9,
  maxUnflaggedHallucinationRate: 0.0,
  minCitationPrecision: 0.95
};

// Standard scientific and systems engineering evaluation queries
export const DEFAULT_BENCHMARK_QUERIES = [
  "PostgreSQL pgvector HNSW vs IVFFlat indexing performance trade-offs",
  "Raft distributed consensus leader election and split-vote safety",
  "Stateful multi-agent LangGraph architectures with human-in-the-loop checkpoints",
  "Server-Sent Events streaming telemetry vs WebSockets for LLM applications"
];

// Per-query evaluation metrics recorded by the benchmark runner
export interface QueryBenchmarkResult {
  query: string;
  groundingScore: number;
  citationPrecision: number;
  unflaggedHallucinationRate: number;
  claimCount: number;
  verifiedCount: number;
  evidenceCount: number;
  latencyMs: number;
  passed: boolean;
}

// Aggregated metrics and gate outcome across the full benchmark dataset
export interface BenchmarkSuiteSummary {
  totalQueries: number;
  meanGroundingScore: number;
  meanCitationPrecision: number;
  unflaggedHallucinationRate: number;
  meanLatencyMs: number;
  p95LatencyMs: number;
  passed: boolean;
  results: QueryBenchmarkResult[];
}

// Computes ratio of inline [n] citations in report body that map cleanly to gathered evidence
export function computeCitationPrecision(report: string, evidenceCount: number): number {
  if (!report || evidenceCount <= 0) {
    return 0;
  }

  // Inspect report body above ## References to avoid double-counting bibliography headers
  const refIdx = report.indexOf("## References");
  const body = refIdx !== -1 ? report.slice(0, refIdx) : report;
  const matches = body.match(/\[(\d+)\]/g) || [];

  if (matches.length === 0) {
    return 0;
  }

  let validCitations = 0;
  for (const token of matches) {
    const num = Number(token.slice(1, -1));
    if (Number.isInteger(num) && num >= 1 && num <= evidenceCount) {
      validCitations += 1;
    }
  }

  return Math.round((validCitations / matches.length) * 1000) / 1000;
}

// Computes ratio of unverified claims that escaped quality gating without triggering a risk flag
export function computeUnflaggedHallucinationRate(
  auditedClaims: AuditedClaim[],
  groundingScore: number
): number {
  if (!auditedClaims || auditedClaims.length === 0) {
    return 0;
  }

  // If overall score triggers grounding failure, unverified claims were flagged by the gate
  if (groundingScore < GROUNDING_THRESHOLD) {
    return 0;
  }

  const unverifiedCount = auditedClaims.filter((c) => c.verdict === "UNVERIFIED").length;
  return Math.round((unverifiedCount / auditedClaims.length) * 1000) / 1000;
}

// Executes a single research query end to end and computes grounding, citation, and latency metrics
export async function evaluateQueryBenchmark(query: string): Promise<QueryBenchmarkResult> {
  const graph = buildResearchGraph({ enableInterrupt: false });
  const threadId = `bench-${uuidv4()}`;
  const config = { configurable: { thread_id: threadId } };

  const startMs = Date.now();
  const state = await graph.invoke(
    {
      sessionId: threadId,
      query,
      humanApproved: true
    },
    config
  );
  const latencyMs = Math.max(1, Date.now() - startMs);

  const evidence: SearchEvidence[] = state.collectedEvidence || [];
  const auditedClaims: AuditedClaim[] = state.auditedClaims || [];
  const groundingScore = Number(state.overallGroundingScore ?? 0);
  const citationPrecision = computeCitationPrecision(state.finalReport || "", evidence.length);
  const unflaggedHallucinationRate = computeUnflaggedHallucinationRate(auditedClaims, groundingScore);
  const verifiedCount = auditedClaims.filter((c) => c.verdict === "VERIFIED").length;

  const passed =
    groundingScore >= BENCHMARK_TARGETS.minGroundingScore &&
    unflaggedHallucinationRate <= BENCHMARK_TARGETS.maxUnflaggedHallucinationRate &&
    citationPrecision >= BENCHMARK_TARGETS.minCitationPrecision;

  return {
    query,
    groundingScore,
    citationPrecision,
    unflaggedHallucinationRate,
    claimCount: auditedClaims.length,
    verifiedCount,
    evidenceCount: evidence.length,
    latencyMs,
    passed
  };
}

// Aggregates per-query benchmark results and evaluates overall release readiness
export function computeAggregateMetrics(results: QueryBenchmarkResult[]): BenchmarkSuiteSummary {
  const totalQueries = results.length;
  if (totalQueries === 0) {
    return {
      totalQueries: 0,
      meanGroundingScore: 0,
      meanCitationPrecision: 0,
      unflaggedHallucinationRate: 0,
      meanLatencyMs: 0,
      p95LatencyMs: 0,
      passed: false,
      results: []
    };
  }

  const sumGrounding = results.reduce((acc, r) => acc + r.groundingScore, 0);
  const sumPrecision = results.reduce((acc, r) => acc + r.citationPrecision, 0);
  const sumHallucination = results.reduce((acc, r) => acc + r.unflaggedHallucinationRate, 0);
  const sumLatency = results.reduce((acc, r) => acc + r.latencyMs, 0);

  const sortedLatencies = [...results].map((r) => r.latencyMs).sort((a, b) => a - b);
  const p95Index = Math.min(sortedLatencies.length - 1, Math.floor(sortedLatencies.length * 0.95));

  const meanGroundingScore = Math.round((sumGrounding / totalQueries) * 1000) / 1000;
  const meanCitationPrecision = Math.round((sumPrecision / totalQueries) * 1000) / 1000;
  const unflaggedHallucinationRate = Math.round((sumHallucination / totalQueries) * 1000) / 1000;
  const meanLatencyMs = Math.round(sumLatency / totalQueries);
  const p95LatencyMs = sortedLatencies[p95Index];

  const passed =
    meanGroundingScore >= BENCHMARK_TARGETS.minGroundingScore &&
    unflaggedHallucinationRate <= BENCHMARK_TARGETS.maxUnflaggedHallucinationRate &&
    meanCitationPrecision >= BENCHMARK_TARGETS.minCitationPrecision &&
    results.every((r) => r.passed);

  return {
    totalQueries,
    meanGroundingScore,
    meanCitationPrecision,
    unflaggedHallucinationRate,
    meanLatencyMs,
    p95LatencyMs,
    passed,
    results
  };
}

// Runs the complete benchmark suite across all supplied queries
export async function runBenchmarkSuite(
  queries: string[] = DEFAULT_BENCHMARK_QUERIES
): Promise<BenchmarkSuiteSummary> {
  resetCheckpointerForTests();
  const results: QueryBenchmarkResult[] = [];

  for (const query of queries) {
    const metrics = await evaluateQueryBenchmark(query);
    results.push(metrics);
  }

  return computeAggregateMetrics(results);
}

// CLI entrypoint formatting benchmark metrics and enforcing pass/fail exit code
async function main(): Promise<void> {
  logger.info({ msg: "Starting AxiomAi end-to-end release benchmark suite", queryCount: DEFAULT_BENCHMARK_QUERIES.length });
  const summary = await runBenchmarkSuite(DEFAULT_BENCHMARK_QUERIES);

  console.log("\n=== AxiomAi Evaluation Benchmark Summary ===");
  console.table(
    summary.results.map((r) => ({
      query: r.query.slice(0, 42) + (r.query.length > 42 ? "..." : ""),
      groundingScore: r.groundingScore,
      citationPrecision: r.citationPrecision,
      unflaggedHallucinations: r.unflaggedHallucinationRate,
      claims: `${r.verifiedCount}/${r.claimCount}`,
      latencyMs: r.latencyMs,
      passed: r.passed
    }))
  );

  console.log(`Total Queries:                ${summary.totalQueries}`);
  console.log(`Mean Grounding Score:         ${(summary.meanGroundingScore * 100).toFixed(1)}% (target >= ${BENCHMARK_TARGETS.minGroundingScore * 100}%)`);
  console.log(`Mean Citation Precision:      ${(summary.meanCitationPrecision * 100).toFixed(1)}% (target >= ${BENCHMARK_TARGETS.minCitationPrecision * 100}%)`);
  console.log(`Unflagged Hallucination Rate: ${(summary.unflaggedHallucinationRate * 100).toFixed(1)}% (target == 0.0%)`);
  console.log(`Mean Latency:                 ${summary.meanLatencyMs}ms (P95: ${summary.p95LatencyMs}ms)`);
  console.log(`Release Gate Status:          ${summary.passed ? "PASS" : "FAIL"}\n`);

  process.exit(summary.passed ? 0 : 1);
}

// Execute CLI runner only when invoked directly via benchmark.ts
if (process.argv[1] && process.argv[1].endsWith("benchmark.ts")) {
  main().catch((err) => {
    logger.error({ msg: "Benchmark runner encountered fatal error", error: err.message });
    process.exit(1);
  });
}
