import { Router, Request, Response } from "express";
import { SessionService, ResearchSessionRecord } from "../services/sessionService";
import { TelemetryService, TelemetryPacket } from "../services/telemetryService";
import { initSSEHeaders, writeSSEEvent, sendSSEHeartbeat } from "../utils/sse";
import { logger } from "../utils/logger";

// Create router instance for real-time Server-Sent Events telemetry streams
export const streamRoutes = Router();

// Writes a TelemetryPacket onto an active SSE HTTP response stream
function writeTelemetryPacket(res: Response, packet: TelemetryPacket): void {
  writeSSEEvent(
    res,
    packet.event,
    {
      sessionId: packet.sessionId,
      timestamp: packet.timestamp,
      ...packet.data
    },
    packet.id
  );
}

// Reconstructs baseline telemetry packets from persisted session state if buffer is empty
function emitFallbackSessionSummary(session: ResearchSessionRecord, res: Response): void {
  const timestamp = session.updatedAt.toISOString();

  writeSSEEvent(res, "phase_start", {
    sessionId: session.id,
    timestamp,
    stage: "session_replay",
    status: session.status
  });

  if (Array.isArray(session.auditLogs)) {
    for (const claim of session.auditLogs) {
      writeSSEEvent(res, "claim_audited", {
        sessionId: session.id,
        timestamp,
        id: claim.id,
        statement: claim.statement,
        verdict: claim.verdict,
        confidenceScore: claim.confidenceScore,
        groundingRationale: claim.groundingRationale
      });
    }
  }

  if (session.finalReport) {
    const chunks = TelemetryService.splitReportChunks(session.finalReport);
    chunks.forEach((chunk, index) => {
      writeSSEEvent(res, "report_chunk", {
        sessionId: session.id,
        timestamp,
        index,
        totalChunks: chunks.length,
        chunk
      });
    });
  }

  writeSSEEvent(res, "completed", {
    sessionId: session.id,
    timestamp,
    status: session.status,
    groundingScore: session.groundingScore
  });
}

// Streams real-time multi-agent thoughts, evidence discoveries, audits, and report chunks via SSE
streamRoutes.get("/:sessionId/stream", async (req: Request, res: Response): Promise<void> => {
  const { sessionId } = req.params;
  const followLive = req.query.follow === "true";

  try {
    const session = await SessionService.getSessionById(sessionId);
    if (!session) {
      res.status(404).json({ error: `Research session '${sessionId}' not found` });
      return;
    }

    initSSEHeaders(res);
    const heartbeatTimer = sendSSEHeartbeat(res);
    const deliveredIds = new Set<string>();
    let unsubscribe: (() => void) | null = null;
    let closed = false;

    // Cleanly releases heartbeat interval and event bus subscription on disconnect or end
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeatTimer);
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    };

    req.on("close", cleanup);

    // Subscribe before reading history so concurrent emissions are never dropped
    unsubscribe = TelemetryService.subscribe(sessionId, (packet) => {
      if (deliveredIds.has(packet.id) || closed) return;
      deliveredIds.add(packet.id);
      writeTelemetryPacket(res, packet);

      if ((packet.event === "completed" || packet.event === "error") && !followLive) {
        cleanup();
      }
    });

    // Replay any buffered events recorded prior to client connection
    const history = TelemetryService.getHistory(sessionId);
    let sawTerminalEvent = false;
    for (const packet of history) {
      if (!deliveredIds.has(packet.id)) {
        deliveredIds.add(packet.id);
        writeTelemetryPacket(res, packet);
      }
      if (packet.event === "completed" || packet.event === "error") {
        sawTerminalEvent = true;
      }
    }

    // If session already finished/paused before any buffered events existed, synthesize summary stream
    const isTerminalStatus =
      session.status === "COMPLETED" ||
      session.status === "AWAITING_REVIEW" ||
      session.status === "FAILED";

    if (history.length === 0 && isTerminalStatus) {
      emitFallbackSessionSummary(session, res);
      sawTerminalEvent = true;
    }

    // Close stream cleanly if session is no longer running and client did not opt into follow mode
    if (!followLive && (sawTerminalEvent || isTerminalStatus)) {
      cleanup();
    }
  } catch (err: any) {
    logger.error({ msg: "SSE telemetry stream error", sessionId, error: err.message });
    if (!res.headersSent) {
      res.status(500).json({ error: err.message || "Failed to establish telemetry stream" });
    } else if (!res.writableEnded) {
      writeSSEEvent(res, "error", { sessionId, error: err.message });
      res.end();
    }
  }
});
