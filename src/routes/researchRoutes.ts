import { Router, Request, Response } from "express";
import { v4 as uuidv4 } from "uuid";
import { z } from "zod";
import { buildResearchGraph } from "../graph/researchGraph";
import { SessionService, ResearchSessionRecord } from "../services/sessionService";
import { TelemetryService } from "../services/telemetryService";
import { ExportService, ExportFormat } from "../services/exportService";
import { logger } from "../utils/logger";

// Create router instance for research workflow orchestration endpoints
export const researchRoutes = Router();

// Schema validating payload to launch a new research session
const StartResearchSchema = z.object({
  query: z.string().trim().min(3, "Query must be at least 3 characters long"),
  enableInterrupt: z.boolean().optional()
});

// Schema validating human-in-the-loop approval or revision feedback submission
const SubmitFeedbackSchema = z.object({
  approved: z.boolean().optional(),
  feedback: z.string().trim().nullable().optional()
});

// Executes a research graph step or resume cycle while broadcasting live telemetry packets
async function executeAndSyncGraph(
  sessionId: string,
  threadId: string,
  input: Record<string, any> | null,
  enableInterrupt: boolean
): Promise<{ synced: ResearchSessionRecord; snapshot: any }> {
  const graph = buildResearchGraph({ enableInterrupt });
  const config = { configurable: { thread_id: threadId } };

  const stream = await graph.stream(input, {
    ...config,
    streamMode: "updates"
  });

  // Forward every node state update to SSE subscribers as nodes complete
  for await (const chunk of stream) {
    if (chunk && typeof chunk === "object") {
      for (const [nodeName, nodeUpdate] of Object.entries(chunk as Record<string, any>)) {
        if (nodeName !== "__interrupt__" && nodeUpdate && typeof nodeUpdate === "object") {
          TelemetryService.emitNodeUpdate(sessionId, nodeName, nodeUpdate);
        }
      }
    }
  }

  const snapshot = await graph.getState(config);
  const synced = await SessionService.syncGraphState(sessionId, threadId, snapshot.values, snapshot.next);

  TelemetryService.emit(sessionId, "completed", {
    status: synced.status,
    groundingScore: synced.groundingScore,
    nextNodes: snapshot.next,
    humanApproved: Boolean(snapshot.values.humanApproved)
  });

  return { synced, snapshot };
}

// Lists historical research sessions ordered by most recent update
researchRoutes.get("/sessions", async (req: Request, res: Response): Promise<void> => {
  try {
    const rawLimit = Number(req.query.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 50;

    const sessions = await SessionService.listSessions(limit);
    res.status(200).json({
      sessions,
      total: sessions.length
    });
  } catch (err: any) {
    logger.error({ msg: "Failed to list research sessions", error: err.message });
    res.status(500).json({ error: err.message || "Failed to retrieve sessions" });
  }
});

// Starts a new multi-agent research session and executes until HITL gate or completion
researchRoutes.post("/", async (req: Request, res: Response): Promise<void> => {
  const parsed = StartResearchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: "Invalid research request payload",
      details: parsed.error.flatten().fieldErrors
    });
    return;
  }

  const { query, enableInterrupt } = parsed.data;
  const runAsync = req.query.async === "true";
  const shouldInterrupt = enableInterrupt ?? true;
  const sessionId = uuidv4();
  const threadId = `thread-${sessionId}`;

  try {
    const initialSession = await SessionService.createSession({
      id: sessionId,
      threadId,
      query,
      status: "RUNNING"
    });

    // Optional non-blocking mode allows immediate SSE subscription on /:sessionId/stream
    if (runAsync) {
      void executeAndSyncGraph(sessionId, threadId, { sessionId, query }, shouldInterrupt).catch(async (err: any) => {
        logger.error({ msg: "Async research workflow execution failed", sessionId, error: err.message });
        await SessionService.updateSession(sessionId, { status: "FAILED" });
        TelemetryService.emit(sessionId, "error", { error: err.message || "Research execution failed" });
      });

      res.status(202).json({
        sessionId: initialSession.id,
        threadId: initialSession.threadId,
        query: initialSession.query,
        status: initialSession.status
      });
      return;
    }

    // Run workflow synchronously up to human review interrupt gate or full completion
    const { synced, snapshot } = await executeAndSyncGraph(
      sessionId,
      threadId,
      { sessionId, query },
      shouldInterrupt
    );

    res.status(201).json({
      sessionId: synced.id,
      threadId: synced.threadId,
      query: synced.query,
      status: synced.status,
      groundingScore: synced.groundingScore,
      finalReport: synced.finalReport,
      auditedClaims: snapshot.values.auditedClaims || [],
      nextNodes: snapshot.next
    });
  } catch (err: any) {
    logger.error({ msg: "Research workflow execution failed", sessionId, error: err.message });
    await SessionService.updateSession(sessionId, { status: "FAILED" });
    TelemetryService.emit(sessionId, "error", { error: err.message || "Research workflow execution failed" });
    res.status(500).json({ error: err.message || "Research workflow execution failed" });
  }
});

// Fetches persistent session status, report draft, audit logs, and live graph checkpoint details
researchRoutes.get("/:sessionId", async (req: Request, res: Response): Promise<void> => {
  const { sessionId } = req.params;

  try {
    const session = await SessionService.getSessionById(sessionId);
    if (!session) {
      res.status(404).json({ error: `Research session '${sessionId}' not found` });
      return;
    }

    // Attempt to read live checkpoint state if present in active memory checkpointer
    let liveCheckpoint: Record<string, any> | null = null;
    try {
      const graph = buildResearchGraph({ enableInterrupt: true });
      const snapshot = await graph.getState({ configurable: { thread_id: session.threadId } });
      if (snapshot && snapshot.values && Object.keys(snapshot.values).length > 0) {
        liveCheckpoint = {
          nextNodes: snapshot.next,
          subQuestions: snapshot.values.subQuestions || [],
          humanApproved: Boolean(snapshot.values.humanApproved),
          humanFeedback: snapshot.values.humanFeedback ?? null,
          iterationCount: snapshot.values.iterationCount ?? 0
        };
      }
    } catch (ckptErr: any) {
      logger.warn({ msg: "Could not load live graph checkpoint for session", sessionId, error: ckptErr.message });
    }

    res.status(200).json({
      ...session,
      checkpoint: liveCheckpoint
    });
  } catch (err: any) {
    logger.error({ msg: "Failed to fetch research session status", sessionId, error: err.message });
    res.status(500).json({ error: err.message || "Failed to fetch research session" });
  }
});

// Submits human review approval or revision feedback and resumes paused graph thread
researchRoutes.post("/:sessionId/feedback", async (req: Request, res: Response): Promise<void> => {
  const { sessionId } = req.params;
  const parsed = SubmitFeedbackSchema.safeParse(req.body);

  if (!parsed.success) {
    res.status(400).json({
      error: "Invalid feedback payload",
      details: parsed.error.flatten().fieldErrors
    });
    return;
  }

  const { approved, feedback } = parsed.data;
  const hasFeedback = typeof feedback === "string" && feedback.trim().length > 0;

  if (approved !== true && !hasFeedback) {
    res.status(400).json({
      error: "Provide either 'approved: true' or non-empty revision 'feedback'."
    });
    return;
  }

  try {
    const session = await SessionService.getSessionById(sessionId);
    if (!session) {
      res.status(404).json({ error: `Research session '${sessionId}' not found` });
      return;
    }

    const graph = buildResearchGraph({ enableInterrupt: true });
    const config = { configurable: { thread_id: session.threadId } };
    const existingSnapshot = await graph.getState(config);

    if (!existingSnapshot || !existingSnapshot.values || Object.keys(existingSnapshot.values).length === 0) {
      res.status(409).json({
        error: "Active graph checkpoint for this session was not found or has already expired."
      });
      return;
    }

    // Update paused state with human approval or feedback directive before resuming
    await graph.updateState(config, {
      humanApproved: approved === true,
      humanFeedback: approved === true ? null : (feedback ?? null)
    });

    const { synced, snapshot: updatedSnapshot } = await executeAndSyncGraph(
      session.id,
      session.threadId,
      null,
      true
    );

    res.status(200).json({
      sessionId: synced.id,
      threadId: synced.threadId,
      status: synced.status,
      groundingScore: synced.groundingScore,
      finalReport: synced.finalReport,
      auditedClaims: updatedSnapshot.values.auditedClaims || [],
      humanApproved: Boolean(updatedSnapshot.values.humanApproved),
      nextNodes: updatedSnapshot.next
    });
  } catch (err: any) {
    logger.error({ msg: "Failed to resume session with human feedback", sessionId, error: err.message });
    res.status(500).json({ error: err.message || "Failed to process feedback submission" });
  }
});

// Schema normalizing supported export format query values
const ExportFormatSchema = z.enum(["markdown", "html", "bibtex", "audit"]).default("markdown");

// Exports finalized or draft research reports in Markdown, HTML, BibTeX, or audit format
researchRoutes.get("/:sessionId/export", async (req: Request, res: Response): Promise<void> => {
  const { sessionId } = req.params;
  const rawFormat = String(req.query.format || "markdown").toLowerCase();
  const normalizedFormat = rawFormat === "md" ? "markdown" : rawFormat === "bib" ? "bibtex" : rawFormat;

  const parsedFormat = ExportFormatSchema.safeParse(normalizedFormat);
  if (!parsedFormat.success) {
    res.status(400).json({
      error: "Unsupported export format. Use one of: markdown, html, bibtex, audit."
    });
    return;
  }

  try {
    const session = await SessionService.getSessionById(sessionId);
    if (!session) {
      res.status(404).json({ error: `Research session '${sessionId}' not found` });
      return;
    }

    // Attempt to pull collected evidence cards from active graph checkpoint if still loaded
    let evidence: any[] = [];
    try {
      const graph = buildResearchGraph({ enableInterrupt: true });
      const snapshot = await graph.getState({ configurable: { thread_id: session.threadId } });
      if (snapshot?.values?.collectedEvidence) {
        evidence = snapshot.values.collectedEvidence;
      }
    } catch {
      evidence = [];
    }

    const exported = ExportService.exportReport(
      {
        sessionId: session.id,
        query: session.query,
        finalReport: session.finalReport || `# ${session.query}\n\nNo report content generated yet.`,
        groundingScore: session.groundingScore,
        auditedClaims: Array.isArray(session.auditLogs) ? session.auditLogs : [],
        evidence,
        generatedAt: session.updatedAt
      },
      parsedFormat.data as ExportFormat
    );

    res.setHeader("Content-Type", exported.contentType);
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="axiomai-${session.id}.${exported.extension}"`
    );
    res.status(200).send(exported.content);
  } catch (err: any) {
    logger.error({ msg: "Failed to export research session", sessionId, error: err.message });
    res.status(500).json({ error: err.message || "Failed to export research session" });
  }
});

