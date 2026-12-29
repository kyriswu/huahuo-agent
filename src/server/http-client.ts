import { z } from 'zod';
import { readTrustedIdentity, trustedIdentityHeaders, type TrustedHuahuoIdentity } from '../auth/trusted-identity.js';
import { chatExecution } from '../auth/chat-execution.js';
import { traceHeaders, validTraceId } from '../trace.js';
import { resolveHuahuoServerBaseUrl } from './base-url.js';
import { context, propagation, trace, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { agentMetrics, observeSafely, serverOperation, type AgentMetrics, type ClientOutcome } from '../observability/metrics.js';

export interface ServerHttpClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  metrics?: AgentMetrics;
  logger?: { info(message: string, fields: Record<string, unknown>): void };
}

export interface ServerRequestOptions {
  identity?: TrustedHuahuoIdentity;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Only unauthenticated login/SMS endpoints opt out of trusted identity. */
  authentication?: 'trusted-context' | 'none';
  idempotencyKey?: string;
}

type ServerErrorKind = 'http' | 'business' | 'network' | 'timeout' | 'cancelled' | 'response';

export class ServerRequestError extends Error {
  constructor(
    readonly code: string,
    readonly kind: ServerErrorKind,
    readonly traceId: string,
    readonly status?: number,
    readonly retryable?: boolean,
  ) {
    // Upstream messages/bodies can contain private details. Keep diagnostics to
    // the safe code, HTTP status and correlation ID instead.
    super(`${code}${status === undefined ? '' : ` (HTTP ${status})`} [traceId=${traceId}]`);
    this.name = 'ServerRequestError';
  }
}

const traceIdSchema = z.string().refine(validTraceId);
const successSchema = z.object({ success: z.literal(true), data: z.unknown(), traceId: traceIdSchema });
const failureSchema = z.object({
  success: z.literal(false),
  error: z.object({ code: z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/u), retryable: z.boolean().optional() }),
  traceId: traceIdSchema,
});

/** Shared Server transport. Native fetch uses Node's shared connection pool;
 * clients never create a per-call dispatcher or replay failed requests.
 */
export class ServerHttpClient {
  private readonly baseUrl: string;

  constructor(private readonly options: ServerHttpClientOptions = {}) {
    this.baseUrl = resolveHuahuoServerBaseUrl(options.baseUrl);
  }

  post<T>(path: string, input: unknown, schema: z.ZodType<T>, options: ServerRequestOptions = {}): Promise<T> {
    return this.request('POST', path, input, schema, options);
  }

  get<T>(path: string, schema: z.ZodType<T>, options: {
    identity: TrustedHuahuoIdentity; signal?: AbortSignal; timeoutMs?: number; query?: Record<string, string>;
  }): Promise<T> {
    return this.request('GET', path, undefined, schema, { ...options, authentication: 'trusted-context' }, options.query);
  }

  private async request<T>(method: 'GET' | 'POST', path: string, input: unknown, schema: z.ZodType<T>,
    options: ServerRequestOptions, query?: Record<string, string>): Promise<T> {
    if (!/^\/(?!\/)[A-Za-z0-9/_-]+$/u.test(path)) throw new Error('SERVER_REQUEST_PATH_INVALID');
    const url = this.baseUrl + path + (query ? '?' + new URLSearchParams(query) : '');
    const headers = traceHeaders(method === 'POST' ? { 'content-type': 'application/json' } : {});
    if (options.authentication !== 'none') {
      if (!options.identity) throw new Error('TRUSTED_IDENTITY_REQUIRED');
      const identity = readTrustedIdentity(trustedIdentityHeaders(options.identity));
      for (const [name, value] of Object.entries(trustedIdentityHeaders(identity))) {
        headers.set(name, value);
      }
      const execution=chatExecution.getStore();
      if(execution?.userId===identity.userId&&execution.sessionId===identity.sessionId) {
        headers.set('x-huahuo-chat-run-id',execution.runId);
        headers.set('x-huahuo-chat-execution',execution.dispatchId);
      }
    }
    if (options.idempotencyKey) headers.set('x-idempotency-key', options.idempotencyKey);
    const requestTraceId = headers.get('x-trace-id')!;
    const timeoutMs = options.timeoutMs ?? 20_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('SERVER_REQUEST_TIMEOUT_INVALID');
    const operation = serverOperation(path);
    return trace.getTracer('huahuo-agent.server-client').startActiveSpan(`Server ${method} ${operation}`, {
      kind: SpanKind.CLIENT, attributes: { dependency: 'huahuo-server', operation, 'http.request.method': method },
    }, async span => {
    propagation.inject(context.active(), headers, { set: (carrier, key, value) => carrier.set(key, value) });
    const started = performance.now();
    let outcome: ClientOutcome = 'success';
    const timeout = new AbortController();
    const timeoutReason = new DOMException('Server request timed out', 'TimeoutError');
    const timer = setTimeout(() => timeout.abort(timeoutReason), timeoutMs);
    timer.unref();
    const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
    let status: number | undefined;
    let responseTraceId = requestTraceId;
    try {
      signal.throwIfAborted();
      const response = await (this.options.fetchImpl ?? globalThis.fetch)(url, {
        method, headers, body: JSON.stringify(input), signal, redirect: 'error',
      });
      status = response.status;
      const headerTraceId = response.headers.get('x-trace-id');
      if (validTraceId(headerTraceId)) responseTraceId = headerTraceId;
      // Keep the timeout/cancellation active until the entire body is consumed.
      const rawBody = await response.text();
      signal.throwIfAborted();
      let body: unknown;
      try { body = JSON.parse(rawBody); } catch { body = undefined; }
      if (body && typeof body === 'object' && 'traceId' in body && validTraceId(body.traceId)) {
        responseTraceId = body.traceId;
      }
      const failure = failureSchema.safeParse(body);
      if (!response.ok || failure.success) {
        throw new ServerRequestError(
          failure.success ? failure.data.error.code : 'SERVER_REQUEST_FAILED',
          response.ok ? 'business' : 'http', responseTraceId, status,
          failure.success ? failure.data.error.retryable : undefined,
        );
      }
      const envelope = successSchema.safeParse(body);
      // z.unknown() also accepts undefined; require the data member explicitly.
      if (!envelope.success || !Object.hasOwn(envelope.data, 'data')) {
        throw new ServerRequestError('SERVER_RESPONSE_INVALID', 'response', responseTraceId, status);
      }
      const data = schema.safeParse(envelope.data.data);
      if (!data.success) throw new ServerRequestError('SERVER_RESPONSE_INVALID', 'response', responseTraceId, status);
      return data.data;
    } catch (error) {
      if (error instanceof ServerRequestError) {
        outcome = ({http:'http_error',business:'business_error',network:'network_error',timeout:'timeout',cancelled:'cancelled',response:'response_error'} as const)[error.kind];
        throw error;
      }
      if (signal.aborted) {
        const timedOut = signal.reason === timeoutReason;
        outcome = timedOut ? 'timeout' : 'cancelled';
        throw new ServerRequestError(timedOut ? 'SERVER_TIMEOUT' : 'SERVER_REQUEST_CANCELLED', timedOut ? 'timeout' : 'cancelled', responseTraceId, status);
      }
      outcome = status === undefined ? 'network_error' : 'response_error';
      throw new ServerRequestError('SERVER_UNAVAILABLE', 'network', responseTraceId, status);
    } finally {
      clearTimeout(timer);
      observeSafely(() => {
        const labels = { dependency: 'huahuo-server', operation, method, status: status === undefined ? 'none' : String(status), outcome };
        const metrics = this.options.metrics ?? agentMetrics;
        metrics.clientRequests.inc(labels); metrics.clientDuration.observe(labels, (performance.now() - started) / 1_000);
        span.setAttribute('outcome', outcome);
        if (status !== undefined) span.setAttribute('http.response.status_code', status);
        if (outcome !== 'success') span.setStatus({ code: SpanStatusCode.ERROR });
        this.options.logger?.info('http.client.completed', { ...labels, statusCode: status ?? 'none', durationMs: performance.now() - started });
      });
      span.end();
    }
    });
  }
}
