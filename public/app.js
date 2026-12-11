// Frontend controller connecting AxiomAi workbench UI to Express & LangGraph APIs

const PIPELINE_STAGES = [
  "Supervisor",
  "Web + Doc Workers",
  "Aggregator",
  "Drafter",
  "Claim Auditor",
  "Scoring Gate",
  "HITL Review"
];

let activeSessionId = null;
let activeEventSource = null;
let activeStageIndex = -1;

// Escapes HTML entities to prevent XSS when rendering untrusted report or source content
function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Displays temporary status notification toast
function showToast(message) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.classList.remove("hidden");
  setTimeout(() => toast.classList.add("hidden"), 3200);
}

// Initializes saved light/dark theme preference
function initTheme() {
  const saved = localStorage.getItem("axiomai-theme");
  if (saved === "light") {
    document.documentElement.classList.add("light");
  }

  document.getElementById("theme-toggle").addEventListener("click", () => {
    const isLight = document.documentElement.classList.toggle("light");
    localStorage.setItem("axiomai-theme", isLight ? "light" : "dark");
  });
}

// Polls backend /health endpoint to display API, Postgres, and Redis availability
async function checkHealth() {
  const dot = document.getElementById("health-dot");
  const text = document.getElementById("health-text");

  try {
    const res = await fetch("/health");
    const body = await res.json();
    const db = body.services?.database ? "PG" : "PG-Fallback";
    const redis = body.services?.redis ? "Redis" : "MemCache";
    dot.className = "dot ok";
    text.textContent = `API Online (${db} • ${redis})`;
  } catch {
    dot.className = "dot warn";
    text.textContent = "API Offline";
  }
}

// Renders horizontal 7-step LangGraph pipeline indicator
function renderStepper() {
  const container = document.getElementById("pipeline-stepper");
  container.innerHTML = PIPELINE_STAGES.map((label, idx) => {
    const cls =
      idx === activeStageIndex ? "step-node active" : idx < activeStageIndex ? "step-node done" : "step-node";
    const arrow = idx < PIPELINE_STAGES.length - 1 ? '<span class="step-arrow">&rarr;</span>' : "";
    return `<span class="${cls}">${idx + 1}. ${escapeHtml(label)}</span>${arrow}`;
  }).join("");
}

// Maps SSE node stage updates onto stepper highlight index
function stageIndexForNode(stageName) {
  switch (stageName) {
    case "planning":
      return 0;
    case "web_search":
    case "document_retrieval":
      return 1;
    case "evidence_aggregation":
      return 2;
    case "report_synthesis":
    case "draft_revision":
      return 3;
    case "claim_extraction":
    case "fact_auditing":
      return 4;
    case "confidence_scoring":
      return 5;
    case "human_review":
    case "session_replay":
      return 6;
    default:
      return activeStageIndex;
  }
}

// Parses [n] references from report ## References block into a lookup map
function parseReferenceMap(markdownText) {
  const map = new Map();
  const refRegex = /^\[(\d+)\]\s+(.+?)\s+-\s+(\S+)(?:\s+\(([^)]+)\))?$/;
  for (const rawLine of (markdownText || "").split("\n")) {
    const match = rawLine.trim().match(refRegex);
    if (match) {
      map.set(Number(match[1]), {
        index: Number(match[1]),
        title: match[2].trim(),
        urlOrId: match[3].trim(),
        source: match[4]?.trim() || "web"
      });
    }
  }
  return map;
}

// Formats inline bold text and injects hoverable citation card popovers for [n] references
function formatInlineReportText(line, refMap) {
  let escaped = escapeHtml(line).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  return escaped.replace(/\[(\d+)\]/g, (full, numStr) => {
    const num = Number(numStr);
    const ref = refMap.get(num);
    if (!ref) return full;

    const isUrl = /^https?:\/\//i.test(ref.urlOrId);
    const linkHtml = isUrl
      ? `<a href="${escapeHtml(ref.urlOrId)}" target="_blank" rel="noopener noreferrer">${escapeHtml(ref.urlOrId)}</a>`
      : `<span class="mono">${escapeHtml(ref.urlOrId)}</span>`;

    return `<span class="cite-wrap"><button type="button" class="cite-btn">[${num}]</button><span class="cite-card"><strong>[${num}] ${escapeHtml(ref.title)}</strong><div class="muted" style="margin-top:4px;">Source: ${escapeHtml(ref.source)}</div><div style="margin-top:4px;">${linkHtml}</div></span></span>`;
  });
}

// Renders synthesized Markdown report with interactive citation popovers
function renderReport(markdownText) {
  const container = document.getElementById("tab-report");
  if (!markdownText || !markdownText.trim()) {
    container.innerHTML =
      '<p class="muted">No report drafted for this session yet. Watch live telemetry or wait for completion.</p>';
    return;
  }

  const refMap = parseReferenceMap(markdownText);
  const blocks = [];
  let inList = false;

  for (const rawLine of markdownText.split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      if (inList) {
        blocks.push("</ul>");
        inList = false;
      }
      continue;
    }

    if (line.startsWith("### ")) {
      if (inList) {
        blocks.push("</ul>");
        inList = false;
      }
      blocks.push(`<h3>${formatInlineReportText(line.slice(4), refMap)}</h3>`);
    } else if (line.startsWith("## ")) {
      if (inList) {
        blocks.push("</ul>");
        inList = false;
      }
      blocks.push(`<h2>${formatInlineReportText(line.slice(3), refMap)}</h2>`);
    } else if (line.startsWith("# ")) {
      if (inList) {
        blocks.push("</ul>");
        inList = false;
      }
      blocks.push(`<h1>${formatInlineReportText(line.slice(2), refMap)}</h1>`);
    } else if (line.startsWith("- ")) {
      if (!inList) {
        blocks.push("<ul>");
        inList = true;
      }
      blocks.push(`<li>${formatInlineReportText(line.slice(2), refMap)}</li>`);
    } else {
      if (inList) {
        blocks.push("</ul>");
        inList = false;
      }
      blocks.push(`<p>${formatInlineReportText(line, refMap)}</p>`);
    }
  }

  if (inList) {
    blocks.push("</ul>");
  }

  container.innerHTML = blocks.join("\n");
}

// Renders audited claims list inside the Fact-Audit Log tab
function renderAuditClaims(claims) {
  const container = document.getElementById("tab-audit");
  if (!Array.isArray(claims) || claims.length === 0) {
    container.innerHTML = '<p class="muted">No audited claims recorded for this session yet.</p>';
    document.getElementById("claims-count-label").textContent = "0 verified claims";
    return;
  }

  const verifiedCount = claims.filter((c) => c.verdict === "VERIFIED").length;
  document.getElementById("claims-count-label").textContent = `${verifiedCount}/${claims.length} verified claims`;

  container.innerHTML = claims
    .map((c) => {
      const verdictLower = (c.verdict || "UNVERIFIED").toLowerCase();
      const confPct = Math.round((c.confidenceScore ?? 0) * 100);
      const quoteBlock = c.verbatimQuote
        ? `<div class="muted" style="margin-top:4px;"><strong>Verbatim quote:</strong> "${escapeHtml(c.verbatimQuote)}"</div>`
        : "";
      return `<div class="claim-card">
        <div class="panel-head">
          <span class="verdict-badge verdict-${escapeHtml(verdictLower)}">${escapeHtml(c.verdict)}</span>
          <span class="muted mono">Confidence: ${confPct}%</span>
        </div>
        <div style="margin-top:6px; font-weight:600;">${escapeHtml(c.statement)}</div>
        <div class="muted" style="margin-top:4px;">${escapeHtml(c.groundingRationale)}</div>
        ${quoteBlock}
      </div>`;
    })
    .join("");
}

// Updates session status pill, grounding meter, HITL controls, and export buttons
function updateSessionControls(session) {
  const status = session.status || "RUNNING";
  document.getElementById("session-status-pill").textContent = `Status: ${status}`;

  const score = typeof session.groundingScore === "number" ? session.groundingScore : null;
  const scorePct = score !== null ? Math.round(score * 100) : 0;
  document.getElementById("score-value").textContent = score !== null ? `${scorePct}%` : "N/A";
  const bar = document.getElementById("score-bar");
  bar.style.width = `${scorePct}%`;
  bar.className = score !== null && score < 0.75 ? "progress-fill warn" : "progress-fill";

  if (status === "AWAITING_REVIEW" || status === "COMPLETED") {
    activeStageIndex = 6;
    renderStepper();
  }

  const canReview = status === "AWAITING_REVIEW";
  document.getElementById("revise-btn").disabled = !canReview;
  document.getElementById("approve-btn").disabled = !canReview;
  document.getElementById("hitl-subtitle").textContent = canReview
    ? "Graph paused before humanReviewNode. Submit revision feedback or approve completion."
    : status === "COMPLETED"
    ? "Research report approved and finalized."
    : "Pipeline executing; HITL gate unlocks when execution reaches review checkpoint.";

  document.querySelectorAll(".export-btn").forEach((btn) => {
    btn.disabled = !session.finalReport;
  });
}

// Fetches historical sessions from REST API and renders sidebar list
async function loadSessions() {
  const list = document.getElementById("session-list");
  try {
    const res = await fetch("/api/research/sessions?limit=25");
    const body = await res.json();
    const sessions = body.sessions || [];

    if (sessions.length === 0) {
      list.innerHTML = '<div class="muted">No research sessions yet.</div>';
      return;
    }

    list.innerHTML = sessions
      .map((s) => {
        const selected = s.id === activeSessionId ? "selected" : "";
        const scoreStr = typeof s.groundingScore === "number" ? `${Math.round(s.groundingScore * 100)}%` : "--";
        return `<button type="button" data-id="${escapeHtml(s.id)}" class="session-item ${selected}">
          <div class="session-query">${escapeHtml(s.query)}</div>
          <div class="session-meta">
            <span>${escapeHtml(s.status)}</span>
            <span class="mono">${scoreStr}</span>
          </div>
        </button>`;
      })
      .join("");

    list.querySelectorAll(".session-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-id");
        if (id) {
          selectSession(id);
        }
      });
    });
  } catch {
    list.innerHTML = '<div class="muted">Could not load sessions.</div>';
  }
}

// Loads complete session snapshot from GET /api/research/:sessionId
async function loadSessionDetails(sessionId) {
  const res = await fetch(`/api/research/${encodeURIComponent(sessionId)}`);
  if (!res.ok) return null;
  const session = await res.json();

  document.getElementById("query-input").value = session.query || "";
  renderReport(session.finalReport || "");
  renderAuditClaims(session.auditLogs || []);
  updateSessionControls(session);
  return session;
}

// Appends a structured SSE event frame into the telemetry log panel
function appendSseEntry(eventName, detailText) {
  const log = document.getElementById("sse-log");
  if (log.querySelector(".muted") && log.children.length === 1) {
    log.innerHTML = "";
  }
  const entry = document.createElement("div");
  entry.className = "sse-entry";
  entry.innerHTML = `<span class="sse-evt">${escapeHtml(eventName)}</span> — <span>${escapeHtml(detailText)}</span>`;
  log.appendChild(entry);
  log.scrollTop = log.scrollHeight;
}

// Closes any existing EventSource connection before opening a new stream
function closeTelemetryStream() {
  if (activeEventSource) {
    activeEventSource.close();
    activeEventSource = null;
  }
}

// Connects EventSource to GET /api/research/:sessionId/stream for real-time updates
function connectTelemetryStream(sessionId) {
  closeTelemetryStream();
  document.getElementById("sse-log").innerHTML = "";

  const dot = document.getElementById("sse-dot");
  const label = document.getElementById("sse-label");
  dot.className = "dot ok";
  label.textContent = "Streaming";

  const es = new EventSource(`/api/research/${encodeURIComponent(sessionId)}/stream`);
  activeEventSource = es;

  es.addEventListener("phase_start", (evt) => {
    const data = JSON.parse(evt.data);
    if (data.stage) {
      activeStageIndex = stageIndexForNode(data.stage);
      renderStepper();
    }
    appendSseEntry("phase_start", `${data.node || "graph"} (${data.stage || "update"})`);
  });

  es.addEventListener("evidence_found", (evt) => {
    const data = JSON.parse(evt.data);
    appendSseEntry("evidence_found", `${data.source || "src"}: ${data.title || data.urlOrId}`);
  });

  es.addEventListener("report_chunk", (evt) => {
    const data = JSON.parse(evt.data);
    appendSseEntry("report_chunk", `chunk ${Number(data.index ?? 0) + 1}/${data.totalChunks ?? "?"}`);
  });

  es.addEventListener("claim_audited", (evt) => {
    const data = JSON.parse(evt.data);
    appendSseEntry("claim_audited", `[${data.verdict}] ${String(data.statement || "").slice(0, 70)}`);
  });

  es.addEventListener("completed", async (evt) => {
    const data = JSON.parse(evt.data);
    appendSseEntry("completed", `status=${data.status}, score=${data.groundingScore ?? "N/A"}`);
    dot.className = "dot";
    label.textContent = "Synced";
    es.close();
    activeEventSource = null;
    await loadSessionDetails(sessionId);
    await loadSessions();
  });

  es.addEventListener("error", () => {
    dot.className = "dot warn";
    label.textContent = "Closed";
    es.close();
    activeEventSource = null;
  });
}

// Selects an existing session and loads its telemetry + report
async function selectSession(sessionId) {
  activeSessionId = sessionId;
  await loadSessions();
  await loadSessionDetails(sessionId);
  connectTelemetryStream(sessionId);
}

// Launches a new async research session and subscribes immediately to live SSE telemetry
async function startResearch(query) {
  const btn = document.getElementById("start-btn");
  btn.disabled = true;
  activeStageIndex = 0;
  renderStepper();

  try {
    const res = await fetch("/api/research?async=true", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query })
    });
    const body = await res.json();
    if (!res.ok) {
      throw new Error(body.error || "Failed to start research session");
    }

    activeSessionId = body.sessionId;
    updateSessionControls({ status: "RUNNING", groundingScore: null, finalReport: null });
    await loadSessions();
    connectTelemetryStream(activeSessionId);
    showToast("Research pipeline launched");
  } catch (err) {
    showToast(`Error: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
}

// Submits human review approval or revision feedback via POST /api/research/:sessionId/feedback
async function submitFeedback(payload) {
  if (!activeSessionId) return;

  const reviseBtn = document.getElementById("revise-btn");
  const approveBtn = document.getElementById("approve-btn");
  reviseBtn.disabled = true;
  approveBtn.disabled = true;

  try {
    const res = await fetch(`/api/research/${encodeURIComponent(activeSessionId)}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const body = await res.json();
    if (!res.ok) {
      throw new Error(body.error || "Feedback submission failed");
    }

    if (payload.feedback) {
      document.getElementById("feedback-input").value = "";
      appendSseEntry("revision", `Incorporated feedback: "${payload.feedback}"`);
      showToast("Draft revised and re-audited");
    } else {
      appendSseEntry("completed", "Human reviewer approved report");
      showToast("Report approved and completed");
    }

    await loadSessionDetails(activeSessionId);
    await loadSessions();
  } catch (err) {
    showToast(`Error: ${err.message}`);
    if (activeSessionId) {
      await loadSessionDetails(activeSessionId);
    }
  }
}

// Fetches indexed documents from GET /api/documents
async function loadDocuments() {
  const container = document.getElementById("doc-list");
  try {
    const res = await fetch("/api/documents");
    const body = await res.json();
    const docs = body.documents || [];

    if (docs.length === 0) {
      container.innerHTML = '<div class="muted">No persisted documents listed (upload a PDF or Markdown file above).</div>';
      return;
    }

    container.innerHTML = docs
      .map((d) => `<div class="doc-row">
        <div>
          <strong>${escapeHtml(d.title)}</strong>
          <div class="muted">${escapeHtml(d.source)}</div>
        </div>
        <span class="mono muted">${d._count?.chunks ?? 0} chunks</span>
      </div>`)
      .join("");
  } catch {
    container.innerHTML = '<div class="muted">Could not fetch documents list.</div>';
  }
}

// Wires all DOM event listeners once document loads
function bindEvents() {
  document.getElementById("research-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const query = document.getElementById("query-input").value.trim();
    if (query.length >= 3) {
      startResearch(query);
    }
  });

  document.getElementById("refresh-sessions-btn").addEventListener("click", loadSessions);

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.getAttribute("data-tab");
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      ["report", "audit", "docs"].forEach((name) => {
        document.getElementById(`tab-${name}`).classList.toggle("hidden", name !== target);
      });
    });
  });

  document.querySelectorAll(".preset-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById("feedback-input").value = btn.textContent.trim();
    });
  });

  document.getElementById("revise-btn").addEventListener("click", () => {
    const feedback = document.getElementById("feedback-input").value.trim();
    if (!feedback) {
      showToast("Enter revision instructions first");
      return;
    }
    submitFeedback({ feedback });
  });

  document.getElementById("approve-btn").addEventListener("click", () => {
    submitFeedback({ approved: true });
  });

  document.querySelectorAll(".export-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!activeSessionId) return;
      const format = btn.getAttribute("data-format");
      window.location.href = `/api/research/${encodeURIComponent(activeSessionId)}/export?format=${encodeURIComponent(format)}`;
    });
  });

  document.getElementById("upload-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fileInput = document.getElementById("doc-file-input");
    const titleInput = document.getElementById("doc-title-input");
    const uploadBtn = document.getElementById("upload-btn");

    if (!fileInput.files || fileInput.files.length === 0) return;

    const formData = new FormData();
    formData.append("file", fileInput.files[0]);
    if (titleInput.value.trim()) {
      formData.append("title", titleInput.value.trim());
    }

    uploadBtn.disabled = true;
    try {
      const res = await fetch("/api/documents/upload", { method: "POST", body: formData });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "Upload failed");

      showToast(`Indexed "${body.title}" (${body.chunkCount} chunks)`);
      fileInput.value = "";
      titleInput.value = "";
      await loadDocuments();
    } catch (err) {
      showToast(`Upload error: ${err.message}`);
    } finally {
      uploadBtn.disabled = false;
    }
  });
}

// Bootstrap workbench UI on page load
document.addEventListener("DOMContentLoaded", async () => {
  initTheme();
  renderStepper();
  bindEvents();
  await Promise.all([checkHealth(), loadSessions(), loadDocuments()]);
});
