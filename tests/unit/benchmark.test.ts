import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  BENCHMARK_TARGETS,
  DEFAULT_BENCHMARK_QUERIES,
  computeCitationPrecision,
  computeUnflaggedHallucinationRate,
  runBenchmarkSuite
} from "../../scripts/benchmark";
import { VectorStoreService } from "../../src/services/vectorStoreService";

describe("Evaluation Benchmark Runner", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(VectorStoreService, "search").mockResolvedValue([]);
  });

  it("should accurately compute citation precision from in-text markers", () => {
    const validReport = "# Title\n\n## Findings\nPoint A [1]. Point B [2].\n\n## References\n[1] Src1\n[2] Src2";
    expect(computeCitationPrecision(validReport, 2)).toBe(1.0);

    const outOfBoundsReport = "# Title\n\n## Findings\nPoint A [1]. Point B [9].\n\n## References\n[1] Src1";
    expect(computeCitationPrecision(outOfBoundsReport, 2)).toBe(0.5);
  });

  it("should detect unflagged hallucinations only when score passes threshold with unverified claims", () => {
    const unverifiedClaim = [
      {
        id: "c-1",
        statement: "Unsupported statement",
        associatedSources: ["s-1"],
        verdict: "UNVERIFIED" as const,
        confidenceScore: 0.1,
        groundingRationale: "Absent"
      }
    ];

    expect(computeUnflaggedHallucinationRate(unverifiedClaim, 0.5)).toBe(0);
    expect(computeUnflaggedHallucinationRate(unverifiedClaim, 0.9)).toBe(1);
  });

  it("should pass >90% grounding score and 0% unflagged hallucinations on standard benchmark queries", async () => {
    const summary = await runBenchmarkSuite(DEFAULT_BENCHMARK_QUERIES.slice(0, 2));

    expect(summary.totalQueries).toBe(2);
    expect(summary.meanGroundingScore).toBeGreaterThanOrEqual(BENCHMARK_TARGETS.minGroundingScore);
    expect(summary.unflaggedHallucinationRate).toBe(0);
    expect(summary.meanCitationPrecision).toBeGreaterThanOrEqual(BENCHMARK_TARGETS.minCitationPrecision);
    expect(summary.passed).toBe(true);
  });
});
