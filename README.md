# AxiomAi

[![CI](https://github.com/krishu2814/AxiomAi/actions/workflows/ci.yml/badge.svg)](https://github.com/krishu2814/AxiomAi/actions/workflows/ci.yml)

> **Autonomous, stateful multi-agent deep research and fact-audited synthesis platform built with TypeScript, LangGraph, PostgreSQL (`pgvector`), Redis, and Express.**

AxiomAi moves beyond single-pass LLM answers. When given a complex technical or scientific inquiry, it decomposes the problem into sub-questions, retrieves evidence concurrently across external web sources and private indexed documents, drafts structured citation-backed reports, adversarially audits every factual claim against source excerpts, and enforces a quantitative grounding score before pausing for Human-in-the-Loop (HITL) approval or targeted revision.

---

## Key Capabilities

- **Stateful Multi-Agent Orchestration**: Coordinated LangGraph `StateGraph` (`Supervisor` $\rightarrow$ parallel `Web` & `Document` workers $\rightarrow$ `Aggregator` $\rightarrow$ `Drafter` $\rightarrow$ `Claim Extractor` $\rightarrow$ `Fact Auditor` $\rightarrow$ `Scorer` $\rightarrow$ `HITL Gate`) with deduplicating state reducers and thread checkpointing.
- **Adversarial Fact-Auditing & Grounding Calibration**: Extracts atomic factual propositions and grades each claim (`VERIFIED`, `PARTIAL`, `UNVERIFIED`) with confidence scores, rationales, and verbatim source quotes. Runs scoring below `0.75` automatically loop back for targeted re-research (capped at `MAX_RESEARCH_ITERATIONS = 2`).
- **Human-in-the-Loop (HITL) Interrupt & Micro-Search Revision Loop**: Execution pauses cleanly before `humanReviewNode`. Reviewers can approve completion or submit targeted feedback (e.g., *"Expand on cost trade-offs"*), triggering `revisionNode` micro-searches that update only relevant sections while preserving verified claims.
- **Hybrid RAG & Document Ingestion Pipeline**: Supports multipart PDF, Markdown, and plain-text ingestion (up to 15 MB), recursive character chunking with overlap, 1536-dimensional embeddings, and PostgreSQL `pgvector` cosine distance (`<=>`) similarity search.
- **Real-Time Telemetry & Interactive Web Workbench**: Built-in dark/light dashboard served at `/` over Express, connected via Server-Sent Events (SSE) for real-time node execution telemetry, evidence discoveries, claim verdicts, hoverable citation cards, HITL review controls, and report downloads.
- **Multi-Format Citation & Audit Exporter**: Exports reports as structured **Markdown** (`.md`), standalone **HTML** (`.html`) with interactive hoverable citation popovers, **BibTeX** (`.bib`), and **Fact-Audit Breakdown Reports** (`.audit.md`).
- **Circuit Breakers & Graceful Offline Fallbacks**: Built-in `CLOSED` / `OPEN` / `HALF_OPEN` circuit breakers with exponential backoff and jitter protecting OpenAI, Groq, and Tavily integrations against HTTP `429`/`5xx` outages, alongside seamless in-memory fallbacks when Redis, PostgreSQL, or API keys are unavailable.

---

## System Architecture

```mermaid
flowchart TD
    UI([Web Workbench UI & REST Clients]) -->|HTTP / SSE| API[Express API Server & Static Workbench]

    subgraph Ingestion ["1. Knowledge Ingestion & Retrieval"]
        PDF[PDF & Markdown Upload] --> Chunker[Recursive Chunker]
        Chunker --> Embed[Embedding Service]
        Embed --> PG[(PostgreSQL + pgvector)]
        Web[Tavily Search & Cheerio Scraper] --> Cache[(Redis + Memory Cache)]
    end

    subgraph Graph ["2. Stateful Multi-Agent LangGraph Pipeline"]
        Super[Supervisor Planner] --> WebW[Web Research Worker]
        Super --> DocW[Document Vector Worker]
        WebW --> Agg[Evidence Aggregator & Ranker]
        DocW --> Agg
        Agg --> Draft[Synthesis Drafter]
        Draft --> Extract[Atomic Claim Extractor]
        Extract --> Audit[Adversarial Fact Auditor]
        Audit --> Score[Confidence Scoring Gate]
        Score -->|Score < 0.75| Super
        Score -->|Score >= 0.75| HITL{HITL Interrupt Gate}
        HITL -->|Revision Feedback| Revise[Revision & Micro-Search Node]
        Revise --> Extract
        HITL -->|Approved| Export[Export & Citation Engine]
    end

    API --> Graph
    API --> Ingestion
    Graph -.->|Checkpoints| Checkpointer[(LangGraph Checkpointer)]
    Graph -.->|Session Sync| PG
```

---

## Tech Stack

| Layer | Technologies |
|---|---|
| **Runtime & Language** | Node.js 20+, TypeScript (strict mode), Express |
| **Agent Orchestration** | LangGraph (`@langchain/langgraph`), LangChain Core, Zod structured schemas |
| **LLM & Search Providers** | OpenAI (`gpt-4o-mini`, `gpt-4o`), Groq (`llama-3.3-70b-versatile`), Tavily Search API, Cheerio HTML scraper |
| **Storage & Vector Search** | PostgreSQL 16 (`pgvector`), Prisma ORM, Redis (`ioredis`) |
| **Frontend Workbench** | Vanilla HTML5, CSS3 (dark/light semantic theming), modular ES JavaScript (`EventSource` SSE) |
| **Testing & Containers** | Vitest (`tests/unit`, `tests/integration`, `tests/graph`), multi-stage non-root Docker & Docker Compose |

---

## Project Structure

```text
AxiomAi/
├── public/                     # Interactive Web Workbench UI (HTML, CSS, JS)
├── prisma/
│   └── schema.prisma           # Document, DocumentChunk (vector 1536), ResearchSession models
├── scripts/
│   └── benchmark.ts            # Automated release benchmark evaluator
├── src/
│   ├── config/                 # Zod-validated env config & Redis client lifecycle
│   ├── db/                     # Singleton Prisma database client
│   ├── graph/
│   │   ├── nodes/              # Supervisor, Workers, Aggregator, Drafter, Extractor, Auditor, Scorer, HITL, Revision
│   │   ├── checkpointer.ts     # Shared LangGraph state checkpointer
│   │   ├── researchGraph.ts    # Compiled StateGraph & conditional edge routers
│   │   └── state.ts            # ResearchAnnotation state & deduplicating evidence reducer
│   ├── routes/                 # Document upload, research orchestration, SSE streaming, export endpoints
│   ├── services/               # Cache, Chunking, Embeddings, Export, LLM, PDF, Scraper, Search, Session, Telemetry, VectorStore
│   ├── utils/                  # CircuitBreaker, Pino logger, SSE helpers, vector math
│   └── index.ts                # Express gateway & static UI entry point
├── tests/
│   ├── graph/                  # Deterministic end-to-end graph execution tests with mocked LLMs
│   ├── integration/            # HTTP/SSE route, upload, vector search, and cache fallback tests
│   └── unit/                   # Isolated service, node, state, and circuit breaker tests
├── Dockerfile                  # Non-root multi-stage production image with healthcheck
└── docker-compose.yml          # Linked API, PostgreSQL (pgvector), and Redis stack
```

---

## Quickstart

### Option 1: Docker Compose (Recommended Full Stack)

1. Copy the environment template and optionally add your API keys:
   ```bash
   cp .env.example .env
   ```
2. Build and launch PostgreSQL (`pgvector`), Redis, and the AxiomAi API + Web UI:
   ```bash
   docker compose up --build
   ```
3. Open **http://localhost:3000** in your browser.

### Option 2: Local Development

**Prerequisites**: Node.js 20+, PostgreSQL (optional for offline fallback mode), Redis (optional for in-memory cache fallback).

1. **Install dependencies**:
   ```bash
   npm install
   ```
2. **Configure environment variables**:
   ```bash
   cp .env.example .env
   ```
3. **Generate Prisma client and push schema** (when Postgres is running):
   ```bash
   npm run prisma:generate
   npm run prisma:push
   ```
4. **Start the development server** (serves both API and Web UI at `http://localhost:3000`):
   ```bash
   npm run dev
   ```
5. **Production build & start**:
   ```bash
   npm run build
   npm start
   ```

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP server port |
| `NODE_ENV` | `development` | Runtime mode (`development`, `production`, `test`) |
| `LOG_LEVEL` | `info` | Pino structured log level |
| `DATABASE_URL` | `postgresql://postgres:postgrespassword@localhost:5432/axiomai?schema=public` | PostgreSQL connection string (`pgvector` enabled) |
| `REDIS_URL` | `redis://localhost:6379` | Redis cache connection URL |
| `OPENAI_API_KEY` | `mock-key` | OpenAI API key (uses deterministic local fallback when omitted or mocked) |
| `OPENAI_MODEL` | `gpt-4o-mini` | Primary synthesis and planning model |
| `OPENAI_AUDIT_MODEL` | `gpt-4o` | High-reasoning adversarial fact-audit model |
| `GROQ_API_KEY` | *(optional)* | Groq API key for Llama 3 inference |
| `TAVILY_API_KEY` | *(optional)* | Tavily live web search API key |

---

## API Reference

### System & Documents
- `GET /health` — Reports API uptime along with PostgreSQL and Redis connection health.
- `POST /api/documents/upload` — Multipart file upload (`file`, optional `title`) parsing PDF/Markdown/TXT, chunking text, generating 1536-dim embeddings, and indexing into `pgvector`.
- `GET /api/documents` — Lists indexed documents and chunk counts.

### Research Workflow & Streaming
- `POST /api/research` — Starts a research session (`{ "query": "..." }`). Add `?async=true` for non-blocking `202 Accepted` execution paired with SSE streaming.
- `GET /api/research/sessions` — Lists historical research sessions (`?limit=50`).
- `GET /api/research/:sessionId` — Returns persisted session status, grounding score, draft/final report, claim audit logs, and live LangGraph checkpoint state.
- `GET /api/research/:sessionId/stream` — Server-Sent Events stream broadcasting real-time execution updates (`evidence_found`, `claim_audited`, `report_chunk`, `completed`, and node transitions).
- `POST /api/research/:sessionId/feedback` — Submits HITL decisions to resume a paused checkpoint:
  - Request targeted revision: `{ "feedback": "Expand on cost trade-offs" }`
  - Approve and finalize: `{ "approved": true }`
- `GET /api/research/:sessionId/export?format=markdown|html|bibtex|audit` — Downloads formatted reports with bibliographies and claim verification breakdowns.

### Example Workflow via `curl`

```bash
# 1. Start a research session (pauses before humanReviewNode)
curl -X POST http://localhost:3000/api/research \
  -H "Content-Type: application/json" \
  -d '{"query": "PostgreSQL pgvector HNSW vs IVFFlat trade-offs"}'

# 2. Submit targeted revision feedback (runs micro-search + re-audits)
curl -X POST http://localhost:3000/api/research/<SESSION_ID>/feedback \
  -H "Content-Type: application/json" \
  -d '{"feedback": "Expand on cost trade-offs"}'

# 3. Approve report and export HTML with hover citation cards
curl -X POST http://localhost:3000/api/research/<SESSION_ID>/feedback \
  -H "Content-Type: application/json" \
  -d '{"approved": true}'

curl -o report.html "http://localhost:3000/api/research/<SESSION_ID>/export?format=html"
```

---

## Testing & Evaluation Benchmark

Run the full automated test suite (unit, integration, and mocked-LLM end-to-end graph tests):

```bash
npm test
```

Run the automated quality & grounding benchmark suite across multi-topic technical queries:

```bash
npm run benchmark
```

Latest verified test and benchmark results:
- **Vitest Suite**: **136 / 136 tests passing** across **34 test files**.
- **TypeScript Build**: Clean strict compilation (`tsc --noEmit` & `npm run build`).
- **Evaluation Benchmark Gate**: **PASS** (`95.0%` mean grounding score, `100.0%` citation precision, `0.0%` unflagged hallucinations, `18ms` mean offline pipeline latency).

---

## License

MIT
