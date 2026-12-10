import { EventEmitter } from "events";
import { logger } from "../utils/logger";

// Supported SSE telemetry event channels emitted during graph execution
export type TelemetryEventType =
  | "phase_start"
  | "evidence_found"
  | "claim_audited"
  | "report_chunk"
  | "completed"
  | "error";

// Envelope structure wrapping every real-time telemetry packet
export interface TelemetryPacket {
  id: string;
  sessionId: string;
  event: TelemetryEventType;
  timestamp: string;
  data: Record<string, any>;
}

// Maximum number of buffered packets retained per session for late SSE subscribers
const MAX_HISTORY_PER_SESSION = 500;

// In-memory event bus and replay buffer broadcasting live multi-agent progress per session
const telemetryBus = new EventEmitter();
telemetryBus.setMaxListeners(100);

const sessionEventHistory = new Map<string, TelemetryPacket[]>();
let eventSequence = 0;

// Service managing real-time telemetry emission, history replay, and subscription cleanup
export class TelemetryService {
  // Formats internal EventEmitter channel name for a research session
  private static channel(sessionId: string): string {
    return `telemetry:${sessionId}`;
  }

  // Publishes a structured telemetry packet to active subscribers and stores it in history
  public static emit(
    sessionId: string,
    event: TelemetryEventType,
    data: Record<string, any>
  ): TelemetryPacket {
    eventSequence += 1;
    const packet: TelemetryPacket = {
      id: `evt-${Date.now()}-${eventSequence}`,
      sessionId,
      event,
      timestamp: new Date().toISOString(),
      data
    };

    const history = sessionEventHistory.get(sessionId) || [];
    history.push(packet);
    if (history.length > MAX_HISTORY_PER_SESSION) {
      history.shift();
    }
    sessionEventHistory.set(sessionId, history);

    telemetryBus.emit(this.channel(sessionId), packet);
    return packet;
  }

  // Returns buffered telemetry packets for replay to newly connected stream consumers
  public static getHistory(sessionId: string): TelemetryPacket[] {
    return [...(sessionEventHistory.get(sessionId) || [])];
  }

  // Subscribes a listener to live telemetry packets and returns an unsubscribe handler
  public static subscribe(
    sessionId: string,
    listener: (packet: TelemetryPacket) => void
  ): () => void {
    const channelName = this.channel(sessionId);
    telemetryBus.on(channelName, listener);
    return () => {
      telemetryBus.off(channelName, listener);
    };
  }

  // Splits generated markdown report text into streaming chunks for progressive UI rendering
  public static splitReportChunks(report: string, chunkSize = 240): string[] {
    const trimmed = report.trim();
    if (!trimmed) return [];

    const chunks: string[] = [];
    for (let offset = 0; offset < trimmed.length; offset += chunkSize) {
      chunks.push(trimmed.slice(offset, offset + chunkSize));
    }
    return chunks;
  }

  // Translates individual LangGraph node outputs into typed SSE telemetry events
  public static emitNodeUpdate(
    sessionId: string,
    nodeName: string,
    update: Record<string, any>
  ): void {
    if (!update || typeof update !== "object") {
      return;
    }

    switch (nodeName) {
      case "supervisorNode": {
        this.emit(sessionId, "phase_start", {
          stage: "planning",
          node: nodeName,
          subQuestions: update.subQuestions || [],
          activeWorkers: update.activeWorkers || [],
          iterationCount: update.iterationCount ?? 1
        });
        break;
      }

      case "webWorkerNode":
      case "docWorkerNode": {
        const evidence = Array.isArray(update.collectedEvidence) ? update.collectedEvidence : [];
        this.emit(sessionId, "phase_start", {
          stage: nodeName === "webWorkerNode" ? "web_search" : "document_retrieval",
          node: nodeName
        });
        for (const item of evidence) {
          this.emit(sessionId, "evidence_found", {
            node: nodeName,
            source: item.source,
            title: item.title,
            urlOrId: item.urlOrId,
            score: item.score ?? null
          });
        }
        break;
      }

      case "aggregatorNode": {
        const evidence = Array.isArray(update.collectedEvidence) ? update.collectedEvidence : [];
        this.emit(sessionId, "phase_start", {
          stage: "evidence_aggregation",
          node: nodeName,
          evidenceCount: evidence.length
        });
        break;
      }

      case "drafterNode":
      case "revisionNode": {
        this.emit(sessionId, "phase_start", {
          stage: nodeName === "revisionNode" ? "draft_revision" : "report_synthesis",
          node: nodeName
        });

        const reportText = typeof update.finalReport === "string" ? update.finalReport : "";
        const chunks = this.splitReportChunks(reportText);
        chunks.forEach((chunk, index) => {
          this.emit(sessionId, "report_chunk", {
            node: nodeName,
            index,
            totalChunks: chunks.length,
            chunk
          });
        });
        break;
      }

      case "claimExtractorNode": {
        const claims = Array.isArray(update.extractedClaims) ? update.extractedClaims : [];
        this.emit(sessionId, "phase_start", {
          stage: "claim_extraction",
          node: nodeName,
          claimCount: claims.length
        });
        break;
      }

      case "auditNode": {
        const auditedClaims = Array.isArray(update.auditedClaims) ? update.auditedClaims : [];
        this.emit(sessionId, "phase_start", {
          stage: "fact_auditing",
          node: nodeName,
          auditedCount: auditedClaims.length
        });
        for (const claim of auditedClaims) {
          this.emit(sessionId, "claim_audited", {
            id: claim.id,
            statement: claim.statement,
            verdict: claim.verdict,
            confidenceScore: claim.confidenceScore,
            groundingRationale: claim.groundingRationale
          });
        }
        break;
      }

      case "scoringNode": {
        this.emit(sessionId, "phase_start", {
          stage: "confidence_scoring",
          node: nodeName,
          overallGroundingScore: update.overallGroundingScore ?? null
        });
        break;
      }

      case "humanReviewNode": {
        this.emit(sessionId, "phase_start", {
          stage: "human_review",
          node: nodeName,
          humanApproved: Boolean(update.humanApproved)
        });
        break;
      }

      default: {
        logger.debug({ msg: "Unhandled graph node telemetry update", sessionId, nodeName });
      }
    }
  }

  // Clears all event buffers and active listeners between isolated test runs
  public static clearForTests(): void {
    sessionEventHistory.clear();
    telemetryBus.removeAllListeners();
    eventSequence = 0;
  }
}
