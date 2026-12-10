import { AuditedClaim, SearchEvidence } from "../graph/state";

// Supported report export output formats
export type ExportFormat = "markdown" | "html" | "bibtex" | "audit";

// Normalized bibliographic source item extracted from evidence or markdown references
export interface ExportSource {
  index: number;
  title: string;
  urlOrId: string;
  snippet?: string;
  source?: string;
}

// Input payload accepted by all report export formatters
export interface ExportReportInput {
  sessionId?: string;
  query: string;
  finalReport: string;
  groundingScore?: number | null;
  auditedClaims?: AuditedClaim[];
  evidence?: SearchEvidence[];
  generatedAt?: Date | string;
}

// Escapes HTML reserved characters to ensure safe rendering in exported documents
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Escapes special characters inside BibTeX field values
function escapeBibTeX(value: string): string {
  return value.replace(/([{}%&#_])/g, "\\$1").replace(/\s+/g, " ").trim();
}

// Determines if a reference identifier represents a clickable HTTP or HTTPS URL
function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

// Formats a safe ISO date string from Date or string inputs
function formatTimestamp(input?: Date | string): string {
  if (!input) return new Date().toISOString();
  return input instanceof Date ? input.toISOString() : new Date(input).toISOString();
}

// Export and citation formatting engine producing Markdown, HTML, BibTeX, and audit reports
export class ExportService {
  // Builds a normalized numbered bibliography list from evidence cards or markdown references
  public static extractCitations(input: ExportReportInput): ExportSource[] {
    if (input.evidence && input.evidence.length > 0) {
      return input.evidence.map((item, idx) => ({
        index: idx + 1,
        title: item.title,
        urlOrId: item.urlOrId,
        snippet: item.snippet,
        source: item.source
      }));
    }

    // Fallback: parse "[n] Title - URL (source)" entries from ## References section
    const parsedSources: ExportSource[] = [];
    const lines = (input.finalReport || "").split("\n");
    const refLineRegex = /^\[(\d+)\]\s+(.+?)\s+-\s+(\S+)(?:\s+\(([^)]+)\))?$/;

    for (const line of lines) {
      const match = line.trim().match(refLineRegex);
      if (match) {
        parsedSources.push({
          index: Number(match[1]),
          title: match[2].trim(),
          urlOrId: match[3].trim(),
          source: match[4]?.trim() || "web"
        });
      }
    }

    return parsedSources;
  }

  // Exports a clean Markdown report with clickable reference links and verification summary
  public static toMarkdown(input: ExportReportInput): string {
    const generatedAt = formatTimestamp(input.generatedAt);
    const sources = this.extractCitations(input);
    const claims = input.auditedClaims || [];
    const scorePct =
      typeof input.groundingScore === "number" ? `${Math.round(input.groundingScore * 100)}%` : "N/A";

    const verifiedCount = claims.filter((c) => c.verdict === "VERIFIED").length;
    const partialCount = claims.filter((c) => c.verdict === "PARTIAL").length;
    const unverifiedCount = claims.filter((c) => c.verdict === "UNVERIFIED").length;

    const cleanBody = (input.finalReport || `# ${input.query}`).trim();

    // Format bibliography with clickable Markdown links for web/academic URLs
    const bibliographyLines =
      sources.length > 0
        ? sources.map((src) => {
            const target = isHttpUrl(src.urlOrId) ? `[${src.urlOrId}](${src.urlOrId})` : `\`${src.urlOrId}\``;
            const kind = src.source ? ` (${src.source})` : "";
            return `- **[${src.index}]** ${src.title} — ${target}${kind}`;
          })
        : ["- No external references recorded."];

    const headerBanner = [
      `> **AxiomAi Research Export** | Grounding Score: **${scorePct}** | Generated: \`${generatedAt}\``,
      input.sessionId ? `> Session ID: \`${input.sessionId}\`` : ""
    ]
      .filter(Boolean)
      .join("\n");

    const appendix = [
      "## Structured Bibliography",
      ...bibliographyLines,
      "",
      "## Verification Summary",
      `- **Verified Claims**: ${verifiedCount}`,
      `- **Partially Verified Claims**: ${partialCount}`,
      `- **Unverified Claims**: ${unverifiedCount}`
    ].join("\n");

    return `${headerBanner}\n\n${cleanBody}\n\n---\n\n${appendix}\n`;
  }

  // Converts inline [n] citations in escaped HTML text into hoverable interactive citation cards
  private static injectHoverCitationCards(escapedLine: string, sourceMap: Map<number, ExportSource>): string {
    return escapedLine.replace(/\[(\d+)\]/g, (fullMatch, numStr) => {
      const refNum = Number(numStr);
      const source = sourceMap.get(refNum);
      if (!source) return fullMatch;

      const safeTitle = escapeHtml(source.title);
      const safeSnippet = escapeHtml((source.snippet || "Verified source reference attached to this claim.").slice(0, 180));
      const safeUrlOrId = escapeHtml(source.urlOrId);
      const linkHtml = isHttpUrl(source.urlOrId)
        ? `<a href="${safeUrlOrId}" target="_blank" rel="noopener noreferrer">${safeUrlOrId}</a>`
        : `<code>${safeUrlOrId}</code>`;

      return `<span class="citation-ref" tabindex="0">[${refNum}]<span class="citation-card"><strong>[${refNum}] ${safeTitle}</strong><span class="card-snippet">${safeSnippet}</span><span class="card-link">${linkHtml}</span></span></span>`;
    });
  }

  // Formats inline bold spans in already-escaped HTML text
  private static formatInlineHtml(text: string, sourceMap: Map<number, ExportSource>): string {
    const escaped = escapeHtml(text);
    const withBold = escaped.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    return this.injectHoverCitationCards(withBold, sourceMap);
  }

  // Exports a standalone HTML document featuring clean typography and hoverable citation cards
  public static toHtml(input: ExportReportInput): string {
    const sources = this.extractCitations(input);
    const sourceMap = new Map<number, ExportSource>(sources.map((s) => [s.index, s]));
    const claims = input.auditedClaims || [];
    const scorePct =
      typeof input.groundingScore === "number" ? `${Math.round(input.groundingScore * 100)}%` : "N/A";
    const generatedAt = escapeHtml(formatTimestamp(input.generatedAt));

    // Convert basic markdown lines into semantic HTML elements
    const htmlBlocks: string[] = [];
    const lines = (input.finalReport || `# ${input.query}`).split("\n");
    let inList = false;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        if (inList) {
          htmlBlocks.push("</ul>");
          inList = false;
        }
        continue;
      }

      if (line.startsWith("### ")) {
        if (inList) {
          htmlBlocks.push("</ul>");
          inList = false;
        }
        htmlBlocks.push(`<h3>${this.formatInlineHtml(line.slice(4), sourceMap)}</h3>`);
      } else if (line.startsWith("## ")) {
        if (inList) {
          htmlBlocks.push("</ul>");
          inList = false;
        }
        htmlBlocks.push(`<h2>${this.formatInlineHtml(line.slice(3), sourceMap)}</h2>`);
      } else if (line.startsWith("# ")) {
        if (inList) {
          htmlBlocks.push("</ul>");
          inList = false;
        }
        htmlBlocks.push(`<h1>${this.formatInlineHtml(line.slice(2), sourceMap)}</h1>`);
      } else if (line.startsWith("- ")) {
        if (!inList) {
          htmlBlocks.push("<ul>");
          inList = true;
        }
        htmlBlocks.push(`<li>${this.formatInlineHtml(line.slice(2), sourceMap)}</li>`);
      } else {
        if (inList) {
          htmlBlocks.push("</ul>");
          inList = false;
        }
        htmlBlocks.push(`<p>${this.formatInlineHtml(line, sourceMap)}</p>`);
      }
    }

    if (inList) {
      htmlBlocks.push("</ul>");
    }

    const bibItems = sources
      .map((src) => {
        const safeTitle = escapeHtml(src.title);
        const safeUrl = escapeHtml(src.urlOrId);
        const anchor = isHttpUrl(src.urlOrId)
          ? `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer">${safeUrl}</a>`
          : `<code>${safeUrl}</code>`;
        return `<li><span class="bib-num">[${src.index}]</span> <strong>${safeTitle}</strong> &mdash; ${anchor}</li>`;
      })
      .join("\n        ");

    const auditItems = claims
      .map((c) => {
        const badgeClass = c.verdict.toLowerCase();
        return `<li><span class="badge badge-${badgeClass}">${escapeHtml(c.verdict)}</span> <strong>${escapeHtml(c.statement)}</strong> (${Math.round(c.confidenceScore * 100)}%) &mdash; ${escapeHtml(c.groundingRationale)}</li>`;
      })
      .join("\n        ");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(input.query)} - AxiomAi Report</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #1e293b; background: #f8fafc; line-height: 1.65; margin: 0; padding: 2rem; }
    main { max-width: 860px; margin: 0 auto; background: #ffffff; padding: 2.5rem 3rem; border-radius: 12px; box-shadow: 0 4px 20px rgba(15, 23, 42, 0.08); }
    .meta-bar { font-size: 0.875rem; color: #475569; border-bottom: 1px solid #e2e8f0; padding-bottom: 0.75rem; margin-bottom: 1.5rem; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 0.5rem; }
    h1, h2, h3 { color: #0f172a; line-height: 1.3; }
    h1 { font-size: 1.9rem; margin-top: 0; }
    h2 { font-size: 1.35rem; margin-top: 1.8rem; border-bottom: 1px solid #f1f5f9; padding-bottom: 0.3rem; }
    .citation-ref { position: relative; display: inline-block; color: #2563eb; font-weight: 600; cursor: pointer; padding: 0 2px; }
    .citation-card { visibility: hidden; opacity: 0; position: absolute; bottom: 130%; left: 50%; transform: translateX(-50%); width: 290px; background: #0f172a; color: #f8fafc; padding: 0.75rem; border-radius: 8px; font-size: 0.8rem; font-weight: 400; box-shadow: 0 8px 24px rgba(15, 23, 42, 0.25); transition: opacity 0.15s ease; z-index: 20; display: flex; flex-direction: column; gap: 0.35rem; }
    .citation-ref:hover .citation-card, .citation-ref:focus .citation-card { visibility: visible; opacity: 1; }
    .citation-card a { color: #93c5fd; word-break: break-all; }
    .badge { display: inline-block; font-size: 0.75rem; font-weight: 700; padding: 0.15rem 0.45rem; border-radius: 4px; margin-right: 0.4rem; }
    .badge-verified { background: #dcfce7; color: #166534; }
    .badge-partial { background: #fef9c3; color: #854d0e; }
    .badge-unverified { background: #fee2e2; color: #991b1b; }
    .appendix { margin-top: 2rem; padding-top: 1.25rem; border-top: 2px solid #e2e8f0; }
  </style>
</head>
<body>
  <main>
    <div class="meta-bar">
      <span><strong>AxiomAi Verified Synthesis</strong> &bull; Grounding Score: <strong>${escapeHtml(scorePct)}</strong></span>
      <span>Generated: ${generatedAt}</span>
    </div>
    ${htmlBlocks.join("\n    ")}
    <section class="appendix">
      <h2>Bibliography Appendix</h2>
      <ul>
        ${bibItems || "<li>No external citations attached.</li>"}
      </ul>
      ${auditItems ? `<h2>Claim Audit Log</h2>\n      <ul>\n        ${auditItems}\n      </ul>` : ""}
    </section>
  </main>
</body>
</html>
`;
  }

  // Exports all cited sources as structured BibTeX bibliography entries
  public static toBibTeX(input: ExportReportInput): string {
    const sources = this.extractCitations(input);
    const year = new Date(formatTimestamp(input.generatedAt)).getUTCFullYear();

    if (sources.length === 0) {
      return `% No verifiable sources available for query: ${escapeBibTeX(input.query)}\n`;
    }

    const entries = sources.map((src) => {
      const entryType = src.source === "academic" ? "article" : "misc";
      const citeKey = `axiomai_ref_${src.index}`;
      const urlField = isHttpUrl(src.urlOrId)
        ? `  url          = {${escapeBibTeX(src.urlOrId)}},\n`
        : `  howpublished = {Document ID: ${escapeBibTeX(src.urlOrId)}},\n`;

      return `@${entryType}{${citeKey},
  title        = {${escapeBibTeX(src.title)}},
  year         = {${year}},
${urlField}  note         = {Cited in AxiomAi research query: ${escapeBibTeX(input.query)}}
}`;
    });

    return `${entries.join("\n\n")}\n`;
  }

  // Generates a detailed downloadable audit breakdown separating verified vs unverified claims
  public static toAuditReport(input: ExportReportInput): string {
    const claims = input.auditedClaims || [];
    const verified = claims.filter((c) => c.verdict === "VERIFIED");
    const partial = claims.filter((c) => c.verdict === "PARTIAL");
    const unverified = claims.filter((c) => c.verdict === "UNVERIFIED");
    const scorePct =
      typeof input.groundingScore === "number" ? `${Math.round(input.groundingScore * 100)}%` : "N/A";

    const formatClaimList = (items: AuditedClaim[], emptyText: string) =>
      items.length > 0
        ? items
            .map(
              (c) =>
                `- **${c.id}** (${Math.round(c.confidenceScore * 100)}%): "${c.statement}"\n  - Rationale: ${c.groundingRationale}${c.verbatimQuote ? `\n  - Verbatim Quote: "${c.verbatimQuote}"` : ""}`
            )
            .join("\n")
        : `- ${emptyText}`;

    return `# Fact-Audit Verification Report

- **Research Query**: ${input.query}
- **Session ID**: ${input.sessionId || "N/A"}
- **Aggregate Grounding Score**: ${scorePct}
- **Generated At**: ${formatTimestamp(input.generatedAt)}

## Verdict Distribution
- **VERIFIED**: ${verified.length}
- **PARTIAL**: ${partial.length}
- **UNVERIFIED**: ${unverified.length}

## Verified Claims
${formatClaimList(verified, "No fully verified claims recorded.")}

## Partially Verified Claims
${formatClaimList(partial, "No partial claims recorded.")}

## Unverified / Flagged Claims
${formatClaimList(unverified, "No unverified claims flagged.")}
`;
  }

  // Dispatches export formatting according to requested format string
  public static exportReport(
    input: ExportReportInput,
    format: ExportFormat
  ): { content: string; contentType: string; extension: string } {
    switch (format) {
      case "html":
        return {
          content: this.toHtml(input),
          contentType: "text/html; charset=utf-8",
          extension: "html"
        };
      case "bibtex":
        return {
          content: this.toBibTeX(input),
          contentType: "application/x-bibtex; charset=utf-8",
          extension: "bib"
        };
      case "audit":
        return {
          content: this.toAuditReport(input),
          contentType: "text/markdown; charset=utf-8",
          extension: "audit.md"
        };
      case "markdown":
      default:
        return {
          content: this.toMarkdown(input),
          contentType: "text/markdown; charset=utf-8",
          extension: "md"
        };
    }
  }
}
