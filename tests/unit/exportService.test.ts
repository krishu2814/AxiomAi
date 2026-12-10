import { describe, it, expect } from "vitest";
import { ExportService, ExportReportInput } from "../../src/services/exportService";

describe("Export & Citation Formatting Engine", () => {
  // Sample audited report payload shared across export format verifications
  function createSampleInput(overrides: Partial<ExportReportInput> = {}): ExportReportInput {
    return {
      sessionId: "exp-sess-1",
      query: "PostgreSQL pgvector vs Pinecone",
      groundingScore: 0.91,
      generatedAt: "2026-12-11T01:20:00.000Z",
      finalReport: `# PostgreSQL pgvector vs Pinecone

## Executive Summary
pgvector runs natively inside PostgreSQL using HNSW graphs [1]. Pinecone provides managed serverless scaling [2].

## Key Findings
- **pgvector latency**: Sub-10ms P95 on 1M vectors [1].

## References
[1] pgvector GitHub Docs - https://github.com/pgvector/pgvector (web)
[2] Pinecone Architecture Whitepaper - https://example.com/pinecone.pdf (academic)`,
      evidence: [
        {
          source: "web",
          title: "pgvector GitHub Docs",
          urlOrId: "https://github.com/pgvector/pgvector",
          snippet: "Open-source vector similarity search for Postgres supporting HNSW and IVFFlat indexes.",
          subQuestion: "Index mechanics",
          score: 0.95
        },
        {
          source: "academic",
          title: "Pinecone Architecture Whitepaper",
          urlOrId: "https://example.com/pinecone.pdf",
          snippet: "Managed vector database separating storage and stateless compute pods.",
          subQuestion: "Cloud architecture",
          score: 0.9
        }
      ],
      auditedClaims: [
        {
          id: "c-1",
          statement: "pgvector runs natively inside PostgreSQL using HNSW graphs.",
          associatedSources: ["https://github.com/pgvector/pgvector"],
          verdict: "VERIFIED",
          confidenceScore: 0.96,
          groundingRationale: "Direct match in official repository documentation.",
          verbatimQuote: "Open-source vector similarity search for Postgres supporting HNSW"
        },
        {
          id: "c-2",
          statement: "Pinecone requires manual sharding scripts.",
          associatedSources: ["https://example.com/pinecone.pdf"],
          verdict: "UNVERIFIED",
          confidenceScore: 0.15,
          groundingRationale: "Contradicted by serverless architecture description."
        }
      ],
      ...overrides
    };
  }

  it("should extract numbered sources from evidence or fallback References text", () => {
    const withEvidence = ExportService.extractCitations(createSampleInput());
    expect(withEvidence).toHaveLength(2);
    expect(withEvidence[0].index).toBe(1);

    const withoutEvidence = ExportService.extractCitations(createSampleInput({ evidence: undefined }));
    expect(withoutEvidence).toHaveLength(2);
    expect(withoutEvidence[0].urlOrId).toBe("https://github.com/pgvector/pgvector");
    expect(withoutEvidence[1].source).toBe("academic");
  });

  it("should export Markdown with clickable reference URLs and verification summary", () => {
    const md = ExportService.toMarkdown(createSampleInput());

    expect(md).toContain("Grounding Score: **91%**");
    expect(md).toContain("Session ID: `exp-sess-1`");
    expect(md).toContain("[https://github.com/pgvector/pgvector](https://github.com/pgvector/pgvector)");
    expect(md).toContain("- **Verified Claims**: 1");
    expect(md).toContain("- **Unverified Claims**: 1");
  });

  it("should export HTML with hoverable citation cards and safe escaping", () => {
    const html = ExportService.toHtml(
      createSampleInput({
        query: "pgvector <script>alert(1)</script> vs Pinecone"
      })
    );

    expect(html).toContain("<!DOCTYPE html>");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain('class="citation-ref"');
    expect(html).toContain('class="citation-card"');
    expect(html).toContain("badge-verified");
    expect(html).toContain("badge-unverified");
    expect(html).toContain('href="https://github.com/pgvector/pgvector"');
  });

  it("should export structured BibTeX citations for web and academic sources", () => {
    const bibtex = ExportService.toBibTeX(createSampleInput());

    expect(bibtex).toContain("@misc{axiomai_ref_1,");
    expect(bibtex).toContain("@article{axiomai_ref_2,");
    expect(bibtex).toContain("title        = {pgvector GitHub Docs},");
    expect(bibtex).toContain("url          = {https://github.com/pgvector/pgvector},");
    expect(bibtex).toContain("year         = {2026},");
  });

  it("should generate an audit breakdown separating verified and unverified claims", () => {
    const auditMd = ExportService.toAuditReport(createSampleInput());

    expect(auditMd).toContain("# Fact-Audit Verification Report");
    expect(auditMd).toContain("- **VERIFIED**: 1");
    expect(auditMd).toContain("- **UNVERIFIED**: 1");
    expect(auditMd).toContain("Verbatim Quote:");
    expect(auditMd).toContain("## Unverified / Flagged Claims");
    expect(auditMd).toContain("Pinecone requires manual sharding scripts.");
  });

  it("should dispatch content types and file extensions cleanly across all formats", () => {
    const input = createSampleInput();

    const md = ExportService.exportReport(input, "markdown");
    expect(md.contentType).toContain("text/markdown");
    expect(md.extension).toBe("md");

    const html = ExportService.exportReport(input, "html");
    expect(html.contentType).toContain("text/html");
    expect(html.extension).toBe("html");

    const bib = ExportService.exportReport(input, "bibtex");
    expect(bib.contentType).toContain("application/x-bibtex");
    expect(bib.extension).toBe("bib");

    const audit = ExportService.exportReport(input, "audit");
    expect(audit.extension).toBe("audit.md");
  });
});
