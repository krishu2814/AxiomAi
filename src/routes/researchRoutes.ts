import { Router, Request, Response } from "express";
import { v4 as uuidv4 } from "uuid";
import { z } from "zod";
import { buildResearchGraph } from "../graph/researchGraph";
import { SessionService } from "../services/sessionService";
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
  const sessionId = uuidv4();
  const threadId = `thread-${sessionId}`;

  try {
    await SessionService.createSession({
      id: sessionId,
      threadId,
      query,
      status: "RUNNING"
    });

    const graph = buildResearchGraph({ enableInterrupt: enableInterrupt ?? true });
    const config = { configurable: { thread_id: threadId } };

    // Run workflow up to human review interrupt gate or full completion
    await graph.invoke({ sessionId, query }, config);
    const snapshot = await graph.getState(config);
    const synced = await SessionService.syncGraphState(sessionId, threadId, snapshot.values, snapshot.next);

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

    await graph.invoke(null, config);
    const updatedSnapshot = await graph.getState(config);
    const synced = await SessionService.syncGraphState(
      session.id,
      session.threadId,
      updatedSnapshot.values,
      updatedSnapshot.next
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
