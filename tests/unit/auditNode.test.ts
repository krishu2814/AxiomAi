import { describe, it, expect } from "vitest";
import { auditNode } from "../../src/graph/nodes/auditNode";
import { AtomicClaim, SearchEvidence, AuditedClaimSchema } from "../../src/graph/state";

// Tests for adversarial fact-auditing evaluator node
describe("Audit Node", () => {
  // Verifies handling of empty claims array
  it("should return empty audited claims when no input claims exist", async () => {
    const update = await auditNode({
      extractedClaims: [],
      collectedEvidence: []
    } as any);

    expect(update.auditedClaims).toEqual([]);
  });

  // Verifies verification of claims that match collected source evidence
  it("should verify grounded claims against source snippets with high confidence", async () => {
    const evidence: SearchEvidence[] = [
      {
        source: "web",
        title: "Transformer Paper",
        urlOrId: "https://arxiv.org/abs/1706.03762",
        snippet: "Transformers rely entirely on self-attention mechanisms without recurrent neural networks.",
        subQuestion: "Architecture",
        score: 0.95
      }
    ];

    const claims: AtomicClaim[] = [
      {
        id: "claim-1",
        statement: "Transformers rely entirely on self-attention mechanisms without recurrent networks.",
        associatedSources: ["https://arxiv.org/abs/1706.03762"]
      }
    ];

    const update = await auditNode({
      extractedClaims: claims,
      collectedEvidence: evidence
    } as any);

    expect(update.auditedClaims).toBeDefined();
    expect(update.auditedClaims!.length).toBe(1);

    const audited = update.auditedClaims![0];
    const parsed = AuditedClaimSchema.safeParse(audited);
    expect(parsed.success).toBe(true);
    expect(audited.verdict).toBe("VERIFIED");
    expect(audited.confidenceScore).toBeGreaterThanOrEqual(0.85);
    expect(audited.verbatimQuote).toBeDefined();
  });

  // Verifies that unsupported claims receive an UNVERIFIED verdict
  it("should mark fabricated or unsupported claims as UNVERIFIED with low confidence", async () => {
    const evidence: SearchEvidence[] = [
      {
        source: "web",
        title: "Cooking Recipes",
        urlOrId: "https://cooking.example.com",
        snippet: "Bake sourdough bread at 450 degrees Fahrenheit for optimal crust development.",
        subQuestion: "Baking",
        score: 0.8
      }
    ];

    const claims: AtomicClaim[] = [
      {
        id: "claim-unsupported",
        statement: "Quantum computers solve prime factorization in polynomial time using Shor's algorithm.",
        associatedSources: ["https://cooking.example.com"]
      }
    ];

    const update = await auditNode({
      extractedClaims: claims,
      collectedEvidence: evidence
    } as any);

    expect(update.auditedClaims).toBeDefined();
    const audited = update.auditedClaims![0];
    expect(audited.verdict).toBe("UNVERIFIED");
    expect(audited.confidenceScore).toBeLessThanOrEqual(0.4);
  });
});
