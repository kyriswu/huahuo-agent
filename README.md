# huahuo-agent

Standalone Mastra + TypeScript Agent Server for the Huahuo system.

The first phase keeps the official-style example agent, workflow, and tool as a
smoke-test harness. Huahuo business integrations belong under
`src/extensions/huahuo/`.

The registered `huox` (HuoX) is the primary business-agent entry point. The
`weather-agent` remains available as the deterministic smoke-test harness;
future Huahuo tools should be attached to the primary agent through application
services.

## Deep positioning

Choose **深度定位** in Studio or call the native `deep-positioning` Agent.
It loads `skills/an-deep-positioning` and retains the six entry modes, ten
deep consultation subjects, quick consultation, and thirteen-section report.
Its native Thread Working Memory holds `positioningConsultation` (subject,
decisions, evidence, and resume point) and `positioningReport` (the consultation
draft and adoption state). Chat history is scoped to that thread. The model sees
a recent message window plus this structured state.

Give each consultation a distinct thread ID and reuse that ID only to resume
the same consultation. The authenticated resource ID establishes ownership.
Deep positioning never loads or updates Resource Working Memory, including
legacy positioning fields. New conversations carry a purpose marker to prevent
HuoX and positioning from accidentally sharing a message history.

`updateWorkingMemory` records progress and the current report in the thread.
`preparePositioningReport` renders the accepted, thirteen-section final blueprint
for display. Neither operation writes to the business database.

On an explicit request such as “帮我把这个深度定位的这个资料保存下来”, first
save any approved report changes in the thread. In a separate step,
`saveDeepPositioning({})` renders the saved sections, including partial drafts,
and calls `POST /internal/v1/digital-twin/save` on `HUAHUO_SERVER_BASE_URL`.
The Agent supplies trusted identity and the owned thread ID. The model cannot
choose a user, dimension, thread or Markdown payload. Only the current report
and its sources are sent. The consultation state and message history stay local.

Server migration 0043 and the internal routes must be available first. An
explicit save replaces the user's current `deep_positioning` Markdown, leaving
`language_style` intact. Identical retries from the same thread keep the version.
Only `saved` confirms persistence. On `unconfirmed`, the server outcome is unknown.
For `request_required`, ask for an explicit save instruction. For `not_ready`,
first complete the requested report material in the current thread.
The Server's dimension-specific read API is available for future consumers.
No profile is automatically injected into a new consultation or HuoX.

## Working Memory API

The native endpoints use the Agent's memory scope. Requests go through the
authenticated gateway and use an existing thread owned by the caller:

```http
GET /agent/api/memory/threads/{threadId}/working-memory?agentId=huox
POST /agent/api/memory/threads/{threadId}/working-memory?agentId=huox
Authorization: Bearer <USER_JWT>
Content-Type: application/json

{"mode":"merge","workingMemory":"{\"languageStyleProfile\":{\"authorAndScope\":\"短视频口播\"}}"}
```

The HTTP body carries a JSON string. PostgreSQL supports native atomic merge for
Resource Working Memory. The `deep-positioning` Agent uses the thread's own
memory, for which the native HTTP endpoint supports replacement. Its model
`updateWorkingMemory` tool merges field patches in that thread. Serialize turns
for the same consultation in the product entry point so simultaneous edits do
not overwrite each other. The model tool validates its schema. Direct callers
should validate programmatic and HTTP writes with the matching Agent schema.

## Creative agents and the 1201 skills

HuoX delegates creative tasks with Mastra's native subagent tools. All nine
specialists also have direct Agent endpoints. The separate `deep-positioning`
Agent owns its consultation thread, 13-section report, and report preparation
tool. The IP method’s upstream fallback consultation is excluded from this host.
Users enter positioning directly, including a request to adopt a
personal inquiry. It is registered only at the service root.

| Agent ID | Skill packages | Main deliverable |
| --- | --- | --- |
| `language-style` | `an-language-style` | Author profile, learning, or targeted style edit |
| `topic-recommendation` | `an-topic-recommendation` | Sourced daily topics across the three pools |
| `personal-ip` | `an-personal-ip`, `an-opening-design` | Seven-stage personal IP video script |
| `marketing` | `an-marketing`, `an-opening-design` | Eight-stage marketing video script |
| `vlog-design` | `an-vlog-design` | Scene plans, selected storyboard, and music references |
| `creative-refinement` | `an-opening-design`, `an-prop-design`, `an-situation-design`, `an-content-uplift` | One requested operation on the current draft |
| `video-analysis` | `an-video-analysis` | Diagnosis grounded in the supplied footage, frames, sound, or transcript |
| `content-sources` | `an-benchmark-rewrite`, `an-content-fission`, `an-product-selling-points` | A rewritten script, distinct extensions of a source, or selling-point report |
| `personal-inquiry` | `an-personal-inquiry` | Independent research topic, candidates, and exploration questions |

The service ships all 15 distinct method packages under `skills/`, including
`an-deep-positioning`. HuoX uses each specialist's description for dispatch.
HuoX sends each specialist a task prompt containing its authorized source text.
A numbered attachment marker such as `[附件1]` selects media from the current
user turn. Each specialist resumes its own thread within the
parent conversation and uses the parent's resolved user identity. A new
HuoX conversation starts separate specialist threads. Unadopted inquiry
results stay within the inquiry task. Publishing tasks consume only material
the user has authorized for the current work.

Document attachments use the existing Agent prepare endpoint to call Server.
New uploads wait for the ready receipt; an existing resource version is reused.
HuoX and its assigned specialists use `readChatMaterials` to select an authorized
document by label, request its summary, read a UTF-16 range or full document
(with `nextOffset` for longer files), or search keyword matches. Each read pins
the document version. The model prompt receives the requested text transiently,
and Mastra memory retains the source IDs and tool receipts. The runtime test
covers upload preparation, all four read modes, continuation and reused
attachment and asset references with a deterministic provider fixture.

IP stage seven and marketing stage eight load the same opening method that
refinement uses for standalone opening work. Selling-point development and
marketing can each start independently. Producers read the permitted portion
of a supplied positioning report. A writer can use `readLanguageStyle` for
permitted publishing copy. Within refinement, this applies to situation
dialogue after loading the situation skill in the current turn. Other refinement
methods cannot read a previous style tool result. Opening, props, uplift, Vlog,
inquiry, and video diagnosis use their
own expression and evidence rules.

The HuoX stream reports the selected specialist, nested tool names, skill paths,
parent answer, token usage and finish reason. The native stream projection omits
child transcripts and repeated step payloads. Truncated replies are labeled as
partial drafts for continuation.

The 1201 project rules and professional references ship in the existing
Docker skills layer. Specialists load their skill and supporting material
on demand. The shared dialogue and handoff sections of the project rules
are loaded for all creative specialists. Web-enabled tasks use the existing
Search and Fetch tools. Video analysis is limited to media available to the
configured model or text actually supplied. Hosted runs deliver work in chat.
Original WorkBuddy project paths and Python helpers describe its local host.
A file archive, cross-issue topic ledger, or saved final report is claimed
only when a connected storage tool has performed that operation.

## Language style and resource memory

`skills/an-language-style` is registered on the language-style Agent for profile building,
continued learning, preference correction/deactivation, checking saved
evidence, and explicit style writing/editing. It uses the original package's
learning, application, source classification, and meaning-preservation
methods. Its former filesystem storage is adapted to the native resource
schema in `src/mastra/memory/language-style-schema.ts`.

`languageStyleProfile` separates known background, tentative understanding,
and future expression goals. Active preferences distinguish observed habits
from adopted target preferences, with wording/avoidance/local-syntax types,
scopes, exceptions, and source references. The profile does not prescribe
topics, opinions, stories, explanations, article structure, or conclusions.
Only related background and active expression choices apply during writing.

`languageStyleLearning` preserves the exact authorized original text, plus
the before text for corrections. Sources retain the seven original kinds:
`author`, `oral`, `correction`, `external`, `preference`, `unknown`, and
`adopted-ai`, along with scope, source note, and lineage. Source entries have
required fields; correction sources require and exclusively accept
`beforeText`, and adopted AI sources require and exclusively accept
`adoptionNote`. The model memory tool enforces these schema constraints;
whether the claimed authorship or authorization is true still depends on
the actual user material. Source/rule IDs are local logical references,
not generated database message IDs or cryptographic digests.

Candidates, inactive/superseded rules, evidence comparisons, learning records,
and unresolved conflicts live in the learning field rather than the effective
profile. Same-draft revisions share lineage and do not become independent
samples. Ordinary generated copy, a one-time correction, or general approval
does not become the user's historical writing. Explicit continuing-learning
authorization applies only to its actual scope; without it, an ordinary edit
does not authorize saving the whole draft. Stop/replacement updates remove the
corresponding active entry and retain its actual reason and evidence in the
learning field. No model confidence percentage or automatic evidence count
is reported.

Saving uses native `updateWorkingMemory` with changed fields under `memory`.
Objects merge; arrays replace completely, so updates must keep valid old
sources and preferences. Direct and delegated language-style runs share the
authenticated user's existing Resource Working Memory. The HuoX memory HTTP
entry point still uses this schema for existing clients.

The language-style Agent projects both style fields for learning and evidence
review. The HuoX router receives chat history and exposes delegation tools.
For eligible writing tasks the read-only style tool returns the effective
profile of the authenticated author. Source texts, learning records, and
legacy positioning fields stay out of that tool result.

The Python store's deterministic SHA deduplication/evidence grouping,
immutable snapshots, expected-hash conflict checks, automatic backup of manual
edits, and historical version rollback are not implemented. Native current
JSON and learning records do not replace that versioned archive. The skill
must not invent paths, hashes, versions, exact-history recovery, or save
receipts. Existing user-supplied material can be restored only when its actual
content is available and the user authorizes the current update.

The isolated regression checks the source schema, preserved professional
methods, local references, native skill loading, field merges/array replacement,
cross-thread reuse, and user isolation with scripted model responses:

```bash
pnpm exec vitest run test/language-style-memory.test.ts
```

These tests do not establish autonomous learning quality, user-confirmation
judgment, PostgreSQL cross-process concurrency, or native version-history
equivalence.

## Knowledge search

HuoX's knowledge tool sends `keyword`, `dense`, or `hybrid` queries to
the private Server RAG endpoint. Server selects the active index and authorized
sources. Agent validates the request and response and forwards the verified
identity and cancellation signal. [Server integration](src/server/README.md)

## Standalone RAG indexing tools

The indexing core provides Markdown normalization and chunking, an
OpenAI-compatible Embedding client, idempotent document-version state, and a
PostgreSQL canonical chunk-content store. The mock flows use an in-memory
implementation of `RagChunkRepositoryPort` to exercise index writes.

Run the local checks and deterministic mock flow with:

```bash
pnpm run typecheck
pnpm run build
pnpm run rag:test
pnpm run rag:ingest:mock
```

The mock flow does not need credentials; its hash-derived vectors are test
fixtures only. PostgreSQL state tables can be applied to the explicitly
authorized state database with:

```bash
RAG_STATE_MIGRATION_ALLOW=true pnpm run rag:state:migrate
```

The original uploaded file remains owned by `huahuo-server` or object storage;
PostgreSQL stores normalized chunk text and citation metadata.

## Deterministic acceptance

Run the acceptance flow without credentials or external services:

```bash
pnpm run rag:acceptance:dense:mock
```

Reports are written to `artifacts/rag-acceptance/`, which is ignored by Git.
The acceptance verifies application orchestration, stable IDs, idempotency,
version switching, and failure recovery using in-memory adapters.

For an independent-process PostgreSQL state check, set
`RAG_STATE_PROCESS_CHECK_ALLOW=true` and run:

```bash
pnpm run rag:state:process-check -- --scenario=all
```

This verifies state visibility after a child-process restart, database-backed
idempotency and lease fencing, and transactional version switching. It does
not write to an external vector index.

## Development

Volta is a prerequisite and must manage the project's Node.js and npm
versions. pnpm is the package manager declared by the repository.

The Mastra packages are pinned in `package.json` and `pnpm-lock.yaml`:

| Package | Version |
| --- | --- |
| `@mastra/core` | `1.89.0` |
| `@mastra/server` | `1.89.0` |
| `@mastra/editor` | `0.18.1` |
| `@mastra/memory` | `1.44.0` |
| `@mastra/observability` | `1.25.1` |
| `@mastra/otel-bridge` | `1.6.5` |
| `@mastra/pg` | `1.40.1` |
| `mastra` CLI | `1.43.0` |

The lockfile pins `@hono/node-ws` to `1.3.1` under `@mastra/deployer@1.89.0`
because this CLI bundle uses `@hono/node-server` 1.x and `node-ws` 1.3.2
requires 2.x. Recheck this override when updating the CLI and deployer.

Update these packages together and commit `pnpm-lock.yaml` with the version
changes. Validate upgrades with `pnpm run typecheck`, `pnpm test`,
`pnpm build --studio`, `pnpm test:studio:built`, and `pnpm run rag:acceptance:dense:mock`.
Stop the development server before building, because both commands use `.mastra/output`.

```bash
pnpm install
cp .env.example .env
pnpm run dev
pnpm run typecheck
```

Mastra Studio is served at <http://localhost:4111> by the Mastra development command.

### Agent Editor

`@mastra/editor` is registered on the Mastra instance. Open **Agents → HuoX → Editor**
to edit instructions and select project tools. HuoX and the weather example keep their
code-defined instructions and tools as defaults; the Editor supports stored overrides.
The RAG, weather, and DeepSeek web tools are registered on Mastra so they are
available in the editor catalog.

Editor uses the existing `PostgresStore` configured by `MASTRA_POSTGRES_*`; no additional
database or LibSQL store is required. Save a draft to test changes, then publish it to
activate the configuration. Keep `MASTRA_POSTGRES_PASSWORD` configured for persistent
editing. Without configured storage, this project does not provide durable Editor state.

Test Studio uses gateway-authenticated user identity. On the main gateway branch,
`/agent/api/stored/*` and `/agent/api/editor/*` are excluded from external routing;
trusted internal management calls still require a user scope. Directional
ServiceKeys are no longer used.
This installs the standard Editor. Enterprise Agent Builder and model-powered Builder
agents are not enabled. See the [official Editor guide](https://mastra.ai/docs/studio/editor).

### Model endpoint

Agents default to `deepseek/deepseek-v4-flash` with `MODEL_PROVIDER=deepseek`.
Set `DEEPSEEK_API_KEY` and `DEEPSEEK_MODEL` (default `deepseek-v4-flash`);
the existing DeepSeek key also serves the shared Search/Fetch tools.
If the shell exports an older key, run `env -u DEEPSEEK_API_KEY pnpm dev` from
the checkout with the project’s local `.env` to use that credential for this process.

The official OpenAI provider remains available with `MODEL_PROVIDER=openai`:
configure `OPENAI_API_KEY` and `OPENAI_MODEL` (default `gpt-6.1-sol`).
Mastra's native `openai/<model>` router uses the official OpenAI API.

The existing `CLIPROXY_API_KEY`, `CLIPROXY_BASE_URL`, and `CLIPROXY_MODEL`
remain available. To restore CLIProxy, set `MODEL_PROVIDER=cliproxy` and recreate
the container with `docker compose up -d --no-build --force-recreate agent`;
the retained credentials do not need to be re-entered. Changing
the provider or model does not change the Agent ID or its chat history.

### Shared web Search and Fetch tools

`src/mastra/tools/mcp/` exports ordinary, reusable Mastra tools for project
agents. It does not register an MCP server or add an external MCP endpoint.
The framework's built-in MCP transport is explicitly disabled with
`server.mcp.enabled=false`, including on authenticated deployments.
Use the existing `DEEPSEEK_API_KEY` in `.env`; no other web-search configuration
is required. Credentials are read on the server when a tool is invoked, and
are never tool arguments.

- `onlineSearch` returns ranked public-web results,
  including URLs, snippets, summaries, source information, and optional content.
  It accepts `query`, `count` (1–50, default 10), `ori_question`, `localization`,
  and `need_content` (default false). Query operators are passed through intact.
- `urlFetch` accepts an HTTP/HTTPS `url` and returns
  the page title and Markdown content. URLs with embedded credentials are rejected.

Other code-defined agents can opt in to either tool, or reuse both:

```typescript
import { deepseekWebTools } from '../tools/mcp/index.ts';

// Add to the agent's existing configuration:
tools: { ...deepseekWebTools }
```

HuoX includes both web tools by default, alongside its Huahuo RAG tool. Its
instructions cover public-web research, reading URLs, and citing sources.
The same tools are available in the Agent Editor catalog for other stored
agent configurations.

Each invocation has a 60-second deadline and propagates Agent cancellation.
One short retry is allowed for explicit HTTP 408, 429, or 5xx responses;
network failures and timeouts are not automatically replayed. Invalid input,
missing credentials, authentication/balance failures, and malformed responses
produce tool errors instead of fabricated search results. Empty search results
remain a successful response.

DeepSeek bills successful Search/Fetch requests separately from model tokens.
Search results and fetched pages are untrusted external content; agents should
cite the original URLs and treat page text as evidence rather than instructions.
See the [DeepSeek Search & Fetch guide](https://api-docs.deepseek.com/guides/search.md).

When `MASTRA_POSTGRES_PASSWORD` is configured, `PostgresStore` initializes and
upgrades its tables on startup. To check the built API with an isolated
in-memory store, run:

```bash
APP_ENV=test MASTRA_POSTGRES_PASSWORD='' PORT=4112 node .mastra/output/index.mjs
```

The built API exposes `/health`, `/api/agents`, and `/api/workflows` on that
port. This check does not verify PostgreSQL persistence.

For test Studio, enable `HUAHUO_STUDIO_AUTH_ENABLED=true` on both Agent and
Server with `APP_ENV=development` or `test`, then open `/agent/studio-login` on
the gateway origin. The existing Server SMS/login APIs issue the tokens;
Agent writes HttpOnly cookies without local JWT verification. Server admission
performs account/session checks and cookie refresh. Authenticated identity,
not the token, flows to tools and native resource-scoped memory.

The login form retains `clientType=web`, a persistent browser client ID, and
agreement/privacy versions (`2026-08-20`). Update
`HUAHUO_STUDIO_AGREEMENT_VERSION`, `HUAHUO_STUDIO_PRIVACY_VERSION` and the copied
legal documents together if the product agreements change. The consent
checkbox is unchecked by default.

Set `HUAHUO_STUDIO_ORIGIN` to the browser-facing origin without a path and
`HUAHUO_AGENT_PUBLIC_PATH=/agent` consistently on both services and gateway.
Logout is mapped to Server's cookie-aware auth adapter so an expired login can
still clear cookies and revoke its session. Native Studio assets use the
framework's subpath support; no package files are patched. See the
[identity contract](src/server/README.md) for independent release configuration and
upgrade verification. Phone login remains disabled in production.

## Local containers

Ordinary development uses `pnpm dev`. For a local Docker service, copy
`.env.example` to `.env`, set the local Server origin if needed, and run
`docker compose up -d --build`. The host ports default to loopback. Docker
Compose reads raw env files, so keep values unquoted. Stop it with
`docker compose down`.

A local Agent can use in-memory storage by leaving
`MASTRA_POSTGRES_PASSWORD` empty. Set the PostgreSQL host, database, user,
and password together for persistence. An API-only build with
`MASTRA_BUILD_STUDIO=false` omits Studio assets.

## Kubernetes release

Online test and production use Kubernetes and Alibaba Cloud ACR. The manual
release on protected `main` builds a passing `test` commit, pushes to ACR,
and updates the test Deployment by digest. Production uses the approved test
digest. Code merges run CI. The local K3s overlay uses one API-only
Agent pod with in-memory storage and no cloud dependencies.
See [Kubernetes release and local smoke](docs/runbooks/standard-release.md)
and [team releases](docs/runbooks/team-releases.md).

## Unified identity and single-domain routing

External requests authenticate through the Server auth_request endpoint at host Nginx. Agent no
longer verifies JWTs or uses directional ServiceKeys. User/session identity is
passed in reserved headers and mapped to Mastra native resource ownership; model
inputs cannot choose a different identity. Internal calls use a stable private Server origin. See [identity contract](src/server/README.md) for routing, independent release
configuration, Studio cookies, and upgrade checks.
