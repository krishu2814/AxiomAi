import { describe, it, expect, beforeEach } from "vitest";
import { TelemetryService } from "../../src/services/telemetryService";

describe("Telemetry Service", () => {
  beforeEach(() => {
    TelemetryService.clearForTests();
  });

  it("should emit packets to active subscribers and retain replay history", () => {
    const received: any[] = [];
    const unsubscribe = TelemetryService.subscribe("sess-1", (pkt) => received.push(pkt));

    TelemetryService.emit("sess-1", "phase_start", { stage: "planning" });
    TelemetryService.emit("sess-1", "evidence_found", { title: "Vector Benchmark" });
    unsubscribe();

    TelemetryService.emit("sess-1", "completed", { status: "COMPLETED" });

    // Subscriber receives events emitted prior to unsubscribe
    expect(received).toHaveLength(2);
    expect(received[0].event).toBe("phase_start");
    expect(received[1].event).toBe("evidence_found");

    // History retains all three events including completed
    const history = TelemetryService.getHistory("sess-1");
    expect(history).toHaveLength(3);
    expect(history[2].event).toBe("completed");
  });

  it("should translate LangGraph node updates into typed SSE telemetry events", () => {
    TelemetryService.emitNodeUpdate("sess-node", "supervisorNode", {
      subQuestions: ["Q1", "Q2"],
      activeWorkers: ["web"]
    });

    TelemetryService.emitNodeUpdate("sess-node", "webWorkerNode", {
      collectedEvidence: [
        { source: "web", title: "Source A", urlOrId: "https://a.example", score: 0.9 }
      ]
    });

    TelemetryService.emitNodeUpdate("sess-node", "drafterNode", {
      finalReport: "A".repeat(300)
    });

    TelemetryService.emitNodeUpdate("sess-node", "auditNode", {
      auditedClaims: [
        { id: "c-1", statement: "Claim 1", verdict: "VERIFIED", confidenceScore: 0.95, groundingRationale: "Match" }
      ]
    });

    const events = TelemetryService.getHistory("sess-node").map((e) => e.event);
    expect(events).toContain("phase_start");
    expect(events).toContain("evidence_found");
    expect(events).toContain("report_chunk");
    expect(events).toContain("claim_audited");

    const reportChunks = TelemetryService.getHistory("sess-node").filter((e) => e.event === "report_chunk");
    expect(reportChunks.length).toBe(2);
  });
});
