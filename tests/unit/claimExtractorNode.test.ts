import { describe, it, expect } from "vitest";
import { claimExtractorNode } from "../../src/graph/nodes/claimExtractorNode";
import { AtomicClaimSchema, SearchEvidence } from "../../src/graph/state";

// Tests for atomic claim extraction node
describe("Claim Extractor Node", () => {
  // Verifies that empty evidence returns empty claims without crashing
  it("should return empty claims array when no evidence is present", async () => {
    const update = await claimExtractorNode({
      query: "Test Query",
      collectedEvidence: []
    } as any);

    expect(update.extractedClaims).toEqual([]);
  });

  // Verifies that discrete claims are extracted and conform to schema
  it("should extract structured atomic claims with source bindings", async () => {
    const sampleEvidence: SearchEvidence[] = [
      {
        source: "web",
        title: "Transformer Attention Architecture",
        urlOrId: "https://arxiv.org/abs/1706.03762",
        snippet: "Transformers rely entirely on self-attention mechanisms without using recurrent neural networks. Multi-head attention allows joint information processing across subspaces.",
        subQuestion: "Architecture details",
        score: 0.95
      },
      {
        source: "document",
        title: "Internal Systems Document",
        urlOrId: "doc-chunk-99",
        snippet: "Our pgvector database processes vector similarity searches using HNSW indexing for sub-millisecond retrieval.",
        subQuestion: "Database indexing",
        score: 0.9
      }
    ];

    const update = await claimExtractorNode({
      query: "Deep learning and vector database architecture",
      collectedEvidence: sampleEvidence
    } as any);

    expect(update.extractedClaims).toBeDefined();
    expect(update.extractedClaims!.length).toBeGreaterThan(0);

    for (const claim of update.extractedClaims!) {
      const parsed = AtomicClaimSchema.safeParse(claim);
      expect(parsed.success).toBe(true);
      expect(claim.id).toMatch(/^claim-/);
      expect(claim.statement.length).toBeGreaterThan(0);
      expect(claim.associatedSources.length).toBeGreaterThan(0);
    }
  });
});

