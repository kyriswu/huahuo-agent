# Server boundary

External clients use one host Nginx origin: `/api/v1/...` reaches Server and
`/agent/api/...` reaches Agent's unchanged `/api/...` routes. Nginx calls Server via native
`auth_request` before stripping `/agent` from Agent API and custom login routes.
Native Studio pages/assets keep `/agent` and use Mastra `server.studioBase`.
Internal calls use `HUAHUO_SERVER_BASE_URL`, a stable private origin supplied
by the deployment. It follows Server releases and contains no API/path suffix.

Both internal listeners accept IP-based and service-name-based HTTP requests.
For Agent → Server, set `HUAHUO_SERVER_BASE_URL` to either
`http://<private-ip>:<port>` or `http://<service-name>:<port>`. In a shared Docker
network, `http://api-server:3000` reaches Server directly; callers can likewise
reach Agent at `http://agent:4111/api/...`, without the public `/agent` prefix.
Separate Compose projects need a shared network or explicitly configured DNS
to resolve one another's service names. Across hosts, use a reachable private
host IP and published port, or a resolvable internal DNS name. Container IPs
are not stable deployment addresses. Keep the public Studio origin separate.

A direct instance address does not ensure uninterrupted updates. Callers that
need release-independent routing use a stable logical service endpoint supplied
by the deployment. Future Agent replicas sit behind that endpoint; applications
do not select blue/green slots or maintain replica IP lists. Server's template
client uses its `HUAHUO_AGENT_BASE_URL` setting for the private Agent origin.
The authenticated `POST /internal/v1/ai-template-runs` route accepts a published
prompt with either source `text` or ordered `content` blocks. Content blocks
carry text or a public HTTPS OSS image URL and its MIME type. The entire source
is sent as one user message to the model, and the result is text as JSON or
incremental NDJSON.
Agent's shared HTTP transport has no automatic retry. The current single-port Agent
release allows a short interruption; IP/name support does not imply zero-loss
rolling updates or resumption of an interrupted model stream.

## Identity contract

Server's `/internal/v1/gateway/auth` alone authenticates user JWTs and validates
account/session state. Nginx removes incoming identity headers and injects:

- `X-Huahuo-User-Id`: UUID.
- `X-Huahuo-Session-Id`: UUID.
- `X-Huahuo-Auth-Method`: `bearer` or `cookie`.
- `X-Trace-Id`: request correlation ID (generated if absent).

Agent reads these headers in every environment and retains native Mastra auth
and `mapUserToResourceId`. Tools obtain identity from the reserved Mastra
provider-user context, never ordinary body/model input. `RagClient.query()` forwards
this identity to `/internal/v1/rag/query` without Authorization or ServiceKey.
Server retains workspace/document ownership and transaction-level session
checks. Missing identity does not fall back to a JWT or anonymous user.

Backend networking is unchanged by this implementation. Internal endpoints and
production stored/editor management are excluded from public gateway routing.

## Client layers

`http-client.ts` owns the Server origin, native fetch connection reuse, timeout
and cancellation through body consumption, trusted identity/trace headers,
`success/data/error/traceId` envelope validation and safe typed errors. It never
retries requests. Errors preserve HTTP status, Server code, trace ID and the
Server's optional retryable hint; the hint does not trigger replay.

`rag-client.ts` owns the fixed RAG endpoint, business schemas and 60-second query
budget. It returns validated `data`, preserving retrieval metadata. The Agent
tool resolves trusted identity at the Mastra boundary and passes it alongside
business input and the abort signal. `rag-evidence.ts` prepares a single
representation of original evidence and merges adjacent overlapping source
ranges from the same document revision.

The read-only tools use the same trusted private Server origin. For a selected
post, `getAssetInsight` reads the saved germination part. `getAssetSummary`
reads the saved outline by default. When given a template title or key, it
selects the latest successful run for the current source revision from
`ai-outline-results` and checks the asset, source, scene, run, key and template
version. An absent match never starts generation or substitutes another
template. These GET requests share an eight-second deadline per tool call.

`readConversationTurn` reads the authenticated parent thread held by the
running agent. Pass `find` without a turn to locate literal matches in older
visible exchanges, then `turn` and `role` to read the original. It excludes
private inquiries and the current turn. Server's account-wide message search
does not accept a conversation filter, so this operation stays local.

`StudioIdentityClient` shares the HTTP layer for existing login/SMS endpoints,
explicitly permits anonymous authentication there and retains idempotency keys.
Login/SMS use the default 20-second budget and propagate request cancellation.
No generic system-operation client or unused business modules are provided.

## Conversation list summaries

App reads `GET /api/v1/chat/conversations` from Server. HuoX reports its saved
parent thread through `POST /internal/v1/chat/conversations/record`, using the
trusted user/session identity. `chat-conversation-client.ts` validates the plain
business payload and retries the identical request once on network/timeout,
retryable Server errors or 5xx (3 seconds per attempt).

The App stream and queued attachment dispatch identify the user message by the same
`runId` and message ID. After native persistence, Agent sends `conversationId`,
`title` and the saved user message's `messageAt`. The initial receipt also carries
searchable user text and the main agent's final answer when available. On a
completed answer it snapshots the
cumulative visible user/assistant text of that user's parent thread, then
generates a 1–2 sentence list preview in the background using the configured
Agent model. Tools, reasoning, child threads and resource working memory are
excluded. This uses a single memory-free, tool-free `Agent.generate()` call:
native observational summaries target dense memory observations rather than a
plain-text list preview. The model has a 30-second deadline and no retries.

The summary must be nonempty, contain no NUL and fit 500 Unicode code points.
Agent adds `summary` to the original receipt, preserving its `messageAt` even
when another turn finishes first. Server owns ordering, duplicate protection,
manual titles and deleted-conversation rejection. Agent never writes the
summary into Mastra message history or updates Server tables directly.

Summary generation/reporting failures are logged as
`chat.conversation.summary_failed`; the already saved chat and initial list
entry remain available. The next successful turn summarizes the cumulative
conversation again. Background work survives an HTTP reader disconnect and is
included in Pod draining, but has no durable queue or crash-recovery replay.
Failed/incomplete answers still register saved user messages without generating
a new summary. Unmatched Studio requests keep their existing behavior.

## Studio

Set `HUAHUO_AGENT_PUBLIC_PATH=/agent` in Agent, Server and gateway. Set
`HUAHUO_STUDIO_ORIGIN` to the external origin only (for example
`https://api.example.com`, without `/agent`). Phone login is opt-in through
`HUAHUO_STUDIO_AUTH_ENABLED=true` on both Agent and Server, development/test only.

Agent serves the login/legal UI and uses Server's existing login/SMS APIs. It
writes HttpOnly/SameSite cookies using the token expiry returned by Server;
it does not verify JWTs. Server admission reads those cookies and performs
refresh with single-instance concurrent-request deduplication. Studio is a test
tool: reconnect/login again after a release or restart if necessary; cross-instance
refresh coordination is intentionally not implemented. Studio routes are absent
on the main ingress. Nginx passes updated cookies
back to the browser. Cookie Path is `/agent`; old `Path=/` cookies are cleared.
Cookie requests keep same-origin checks. Public logout is routed directly to
Server's auth adapter so expired credentials can still clear browser cookies.

Native Studio assets, router and refresh-events use `server.studioBase`. The
application's `public-prefix.ts` middleware adapts the served HTML runtime
API-prefix configuration to `/agent/api` and detects incompatible templates.
The same HTML middleware adds localized skill labels sourced from registered
skills' `metadata.display_name`. Skill identifiers and links retain their native values.
No Mastra source, package assets, or build outputs are patched. On upgrades run
typecheck, tests (including installed-template and native ownership tests),
build with Studio, and the installed-image HTTP smoke. Host ingress routing is
validated by its own maintenance process.

## Independent release

Agent releases independently in Kubernetes. Its init container checks the
configured Server readiness and admission contract before Mastra initializes
storage. The existing gateway owns certificates, routing, and trusted header
injection. The Agent Service remains private. See
[Kubernetes release](../../docs/runbooks/standard-release.md).

Nginx auth subrequests receive only 204/401/403 (or fail-closed 5xx). Server
returns a separate login redirect hint on denied Studio HTML navigation and
four named Cookie headers when rotating/clearing browser tokens. Nginx turns
these into browser redirects and separate Set-Cookie headers. Agent receives
only trusted identity and does not interpret these internal response headers.
Public `/agent/studio-auth/logout` is handled entirely by Server. Agent has no
duplicate logout route or unauthenticated Studio redirect fallback.

For a gateway-validated browser cookie session, the ingress maps Studio's
`GET /agent/api/auth/capabilities` to Agent's `/studio-auth/capabilities`, which
declares its built-in login UI inactive. The
external gateway already owns browser sign-in; this prevents Studio from asking
for a second Authorization header. Anonymous requests still receive 401, native
Bearer capability response contract is checked against the native endpoint, and all business API authentication
and resource ownership checks remain active. The built-artifact smoke checks
this path with `NODE_ENV=production`, matching the deployed test container.
## HuoX history details

`POST /internal/v1/chat/message-assets/query` is the Server coordination
contract used to enrich authorized HuoX message pages with asset-save state.
It is read-only and degrades to `unknown` when the Server lookup is unavailable.
See [06/07/08 integration contract](../../docs/contracts/chat-history-details.md)
for exact request/response schemas, Server asset-create contract,
App timing events, and rollout order.
