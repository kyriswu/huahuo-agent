import type { IncomingMessage } from 'node:http';
import type { ContextWithMastra, MiddlewareHandler } from '@mastra/core/server';
import { logger } from '../logging.js';
import { agentPublicPath } from '../studio/config.js';

/** The Pod's own work, including work that outlives its HTTP reader. */
export class PodLifecycle {
  private readonly tasks = new Set<symbol>();
  private drainPromise?: Promise<boolean>;
  private completeDrain?: () => void;

  get accepting() {
    return this.drainPromise === undefined;
  }

  get pending() {
    return this.tasks.size;
  }

  startTask(): () => void {
    const task = Symbol();
    this.tasks.add(task);
    return () => {
      if (!this.tasks.delete(task)) return;
      if (this.tasks.size === 0) this.completeDrain?.();
    };
  }

  waitUntil(promise: Promise<unknown>): void {
    const release = this.startTask();
    void promise.then(release, release);
  }

  /** Stop admitting work synchronously, then wait for the current work or the shutdown budget. */
  drain(timeoutMs: number): Promise<boolean> {
    if (this.drainPromise) return this.drainPromise;
    logger.info('agent.pod.drain_started', { pending: this.pending });
    this.drainPromise = new Promise(resolve => {
      if (this.pending === 0) {
        resolve(true);
        return;
      }
      const finish = (completed: boolean) => {
        clearTimeout(timer);
        this.completeDrain = undefined;
        resolve(completed);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.completeDrain = () => finish(true);
    });
    void this.drainPromise.then(completed => {
      const fields = { pending: this.pending };
      if (completed) logger.info('agent.pod.drain_completed', fields);
      else logger.warn('agent.pod.drain_timed_out', fields);
    });
    return this.drainPromise;
  }
}

export const podLifecycle = new PodLifecycle();

type HttpContext = Pick<ContextWithMastra, 'req' | 'res'>;

function isRunControl(c: HttpContext): boolean {
  return c.req.method === 'POST' &&
    /^\/api\/agents\/[^/]+\/(?:observe|runs\/[^/]+\/abort|threads\/abort)\/?$/u.test(c.req.path);
}

function isContinuousSubscription(c: HttpContext): boolean {
  // Studio refresh and thread subscriptions can stay open across many turns.
  // Mastra closes them during its own HTTP shutdown.
  return (c.req.method === 'GET' && c.req.path === `${agentPublicPath()}/refresh-events`) ||
    (c.req.method === 'POST' && /^\/api\/agents\/[^/]+\/threads\/subscribe\/?$/u.test(c.req.path));
}

function drainingResponse() {
  return Response.json({ error: { code: 'AGENT_DRAINING', retryable: true } }, {
    status: 503,
    headers: { 'retry-after': '1', 'cache-control': 'no-store' },
  });
}

/** Keep the request until both the handler and its response delivery/cancellation have settled. */
export async function trackPodRequest<T>(
  c: HttpContext,
  execute: () => Promise<T>,
  lifecycle: PodLifecycle = podLifecycle,
): Promise<T | Response> {
  if (!lifecycle.accepting && (!isRunControl(c) || lifecycle.pending === 0)) {
    return drainingResponse();
  }

  const release = lifecycle.startTask();
  let responseTracked = false;
  try {
    const result = await execute();
    const response = result instanceof Response ? result : c.res;
    if (!response.body || c.req.method === 'HEAD' || isContinuousSubscription(c)) return result;

    const reader = response.body.getReader();
    const signal = c.req.raw.signal;
    let finished = false;
    let cancellation: Promise<void> | undefined;
    const finish = () => {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', onAbort);
      try { reader.releaseLock(); } finally { release(); }
    };
    const cancel = (reason: unknown) => {
      if (finished) return Promise.resolve();
      cancellation ??= reader.cancel(reason).finally(finish);
      return cancellation;
    };
    let bodyController: ReadableStreamDefaultController<Uint8Array>;
    const onAbort = () => {
      void cancel(signal.reason).catch(() => {});
      // The server may still pull its reader after the request signal aborts.
      // Close our side before the underlying reader's lock is released.
      try { bodyController.close(); } catch { /* Already closed or cancelled. */ }
    };
    const body = new ReadableStream<Uint8Array>({
      start(controller) { bodyController = controller; },
      async pull(controller) {
        if (finished || cancellation) return;
        try {
          const chunk = await reader.read();
          if (cancellation) return;
          if (chunk.done) {
            finish();
            controller.close();
          } else controller.enqueue(chunk.value);
        } catch (error) {
          if (cancellation) return;
          finish();
          controller.error(error);
        }
      },
      cancel,
    }, { highWaterMark: 0 });

    const tracked = new Response(body, {
      status: response.status, statusText: response.statusText, headers: response.headers,
    });
    responseTracked = true;
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });

    if (result instanceof Response) return tracked;
    c.res = tracked;
    return result;
  } finally {
    if (!responseTracked) release();
  }
}

export function createPodMiddleware(lifecycle: PodLifecycle = podLifecycle): MiddlewareHandler {
  return (c, next) => trackPodRequest(c, next, lifecycle);
}

/**
 * Handle these two probe/control paths on the original Hono request. Mastra's
 * custom API dispatcher does not pass the Node connection into its cloned context.
 */
export function createPodControlMiddleware(lifecycle: PodLifecycle, timeoutMs: number): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === 'GET' && c.req.path === '/readyz') {
      return Response.json({ ready: lifecycle.accepting }, {
        status: lifecycle.accepting ? 200 : 503,
        headers: { 'cache-control': 'no-store' },
      });
    }
    if (c.req.method !== 'POST' || c.req.path !== '/-/drain') return next();

    // Check the actual socket, regardless of any forwarded IP headers.
    const incoming = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming;
    const address = incoming?.socket.remoteAddress;
    if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') {
      return new Response(null, { status: 403 });
    }
    const completed = await lifecycle.drain(timeoutMs);
    return Response.json({ completed, pending: lifecycle.pending }, {
      status: completed ? 200 : 504,
      headers: { 'cache-control': 'no-store' },
    });
  };
}
