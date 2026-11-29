import { describe, it, expect } from "vitest";
import { drafterNode } from "../../src/graph/nodes/drafterNode";
import { SearchEvidence } from "../../src/graph/state";

// Tests for synthesis drafter agent node
describe("Drafter Node", () => {
  // Verifies report generation when evidence is provided
  it("should compose structured research report with numbered citations and bibliography", async () => {
    const sampleEvidence: SearchEvidence[] = [
      {
        source: "web",
        title: "Distributed Consensus Protocols",
        urlOrId: "https://example.com/consensus",
        snippet: "Raft consensus provides leader election and log replication guarantees across distributed state machines.",
        subQuestion: "Consensus mechanics",
        score: 0.95
      },
      {
        source: "document",
        title: "Internal Microservice Architecture",
        urlOrId: "doc-chunk-42",
        snippet: "Service mesh routing ensures 99.99% availability during cluster rolling deployments.",
        subQuestion: "Deployment resilience",
        score: 0.88
      }
    ];

    const update = await drafterNode({
      query: "High-Availability Distributed Systems",
      subQuestions: ["Consensus mechanics", "Deployment resilience"],
      collectedEvidence: sampleEvidence
    } as any);

    expect(update.finalReport).toBeDefined();
    expect(update.finalReport).toContain("# High-Availability Distributed Systems");
    expect(update.finalReport).toContain("## Executive Summary");
    expect(update.finalReport).toContain("## Key Findings");
    expect(update.finalReport).toContain("## In-Depth Analysis");
    expect(update.finalReport).toContain("## Limitations & Open Challenges");
    expect(update.finalReport).toContain("## References");
    expect(update.finalReport).toContain("[1]");
    expect(update.finalReport).toContain("Distributed Consensus Protocols");
  });

  // Verifies report generation fallback when evidence is empty
  it("should generate a fallback synthesis report when no evidence is supplied", async () => {
    const update = await drafterNode({
      query: "Autonomous Robotics Navigation",
      subQuestions: [],
      collectedEvidence: []
    } as any);

    expect(update.finalReport).toBeDefined();
    expect(update.finalReport).toContain("# Autonomous Robotics Navigation");
    expect(update.finalReport).toContain("## References");
  });
});

