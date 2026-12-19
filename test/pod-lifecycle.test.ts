import { createRequire } from 'node:module';
import { setTimeout as pause } from 'node:timers/promises';
import type { ContextWithMastra, MiddlewareHandler } from '@mastra/core/server';
import { describe, expect, it } from 'vitest';
import { agentPublicPath } from '../src/studio/config.js';
import { createPodControlMiddleware, createPodMiddleware, PodLifecycle } from '../src/mastra/pod-lifecycle.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const cliRequire = createRequire(createRequire(import.meta.url).resolve('mastra'));
const Hono = cliRequire('hono').Hono as new () => {
  use(path: string, middleware: MiddlewareHandler): void;
  on(method: string, path: string, handler: (c: ContextWithMastra) => Response | Promise<Response>): void;
  request(path: string, init?: RequestInit): Promise<Response>;
};

describe('Pod shutdown', () => {
  it('closes admission immediately and waits for all work, including registered finish promises', async () => {
    const lifecycle = new PodLifecycle();
    const release = lifecycle.startTask();
    const callback = deferred();
    lifecycle.waitUntil(callback.promise);
    const drained = lifecycle.drain(2_000);
    expect(lifecycle.accepting).toBe(false);
    expect(lifecycle.drain(10)).toBe(drained);
    release();
    release();
    expect(lifecycle.pending).toBe(1);
    expect(await Promise.race([drained, pause(20, 'waiting')])).toBe('waiting');
    callback.resolve();
    expect(await drained).toBe(true);
    expect(lifecycle.pending).toBe(0);
  });

  it('lets an idle Pod exit immediately, and reports a deadline without reopening admission', async () => {
    const idle = new PodLifecycle();
    expect(await idle.drain(20_000)).toBe(true);
    expect(idle.accepting).toBe(false);

    const busy = new PodLifecycle();
    const release = busy.startTask();
    expect(await busy.drain(10)).toBe(false);
    expect(busy.accepting).toBe(false);
    expect(busy.pending).toBe(1);
    release();
    expect(busy.pending).toBe(0);
  });

  it('keeps an open response alive, rejects new work, and allows run control until it finishes', async () => {
    const lifecycle = new PodLifecycle();
    const app = new Hono();
    app.use('*', createPodMiddleware(lifecycle));
    const finalChunk = deferred();
    let started = 0;
    app.on('POST', '/internal/v1/ai-template-runs', () => {
      started++;
      const encoder = new TextEncoder();
      return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode('first'));
          await finalChunk.promise;
          controller.enqueue(encoder.encode(' second'));
          controller.close();
        },
      }));
    });
    app.on('POST', '/api/agents/huox/observe', () => Response.json({ observed: true }));
    const response = await app.request('/internal/v1/ai-template-runs', { method: 'POST' });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toBe('first');
    const drained = lifecycle.drain(2_000);
    const rejected = await app.request('/internal/v1/ai-template-runs', { method: 'POST' });
    expect(rejected.status).toBe(503);
    expect(rejected.headers.get('retry-after')).toBe('1');
    expect(await rejected.json()).toEqual({ error: { code: 'AGENT_DRAINING', retryable: true } });
    expect(started).toBe(1);
    const observe = await app.request('/api/agents/huox/observe', { method: 'POST' });
    expect(await observe.json()).toEqual({ observed: true });
    expect(await Promise.race([drained, pause(20, 'waiting')])).toBe('waiting');
    finalChunk.resolve();
    expect(decoder.decode((await reader.read()).value)).toBe(' second');
    expect((await reader.read()).done).toBe(true);
    expect(await drained).toBe(true);
  });

  it('waits for async response cancellation even when the client aborts', async () => {
    const lifecycle = new PodLifecycle();
    const app = new Hono();
    app.use('*', createPodMiddleware(lifecycle));
    const cancelled = deferred();
    const cleanup = deferred();
    app.on('POST', '/internal/v1/ai-template-runs', () => new Response(new ReadableStream<Uint8Array>({
      cancel: async () => {
        cancelled.resolve();
        await cleanup.promise;
      },
    })));
    const abort = new AbortController();
    const result = await app.request('/internal/v1/ai-template-runs', { method: 'POST', signal: abort.signal });
    abort.abort();
    await cancelled.promise;
    const drained = lifecycle.drain(2_000);
    expect(await Promise.race([drained, pause(20, 'waiting')])).toBe('waiting');
    cleanup.resolve();
    expect(await drained).toBe(true);
    expect((await result.body!.getReader().read()).done).toBe(true);
    expect(lifecycle.pending).toBe(0);
  });

  it('lets Mastra close lifetime subscriptions during its native shutdown', async () => {
    const lifecycle = new PodLifecycle();
    const app = new Hono();
    app.use('*', createPodMiddleware(lifecycle));
    const refreshPath = agentPublicPath() + '/refresh-events';
    const threadPath = '/api/agents/huox/threads/subscribe';
    const subscribe = () => new Response(new ReadableStream<Uint8Array>(), {
      headers: { 'content-type': 'text/event-stream' },
    });
    app.on('GET', refreshPath, subscribe);
    app.on('POST', threadPath, subscribe);
    const refresh = await app.request(refreshPath);
    const thread = await app.request(threadPath, { method: 'POST' });
    expect(lifecycle.pending).toBe(0);
    expect(await lifecycle.drain(2_000)).toBe(true);
    expect((await app.request(refreshPath)).status).toBe(503);
    await refresh.body?.cancel();
    await thread.body?.cancel();
  });

  it('exposes readiness separately and refuses a drain from a non-loopback peer', async () => {
    const lifecycle = new PodLifecycle();
    const middleware = createPodControlMiddleware(lifecycle, 2_000);
    const stub = (method: string, path: string, remoteAddress: string) => ({
      req: { method, path, header: () => '127.0.0.1' }, env: { incoming: { socket: { remoteAddress } } },
    }) as unknown as Parameters<MiddlewareHandler>[0];
    const next = async () => undefined;
    const request = (method: string, path: string, address: string) => middleware(stub(method, path, address), next);
    expect((await request('GET', '/readyz', '10.0.0.1') as Response).status).toBe(200);
    expect((await request('POST', '/-/drain', '10.0.0.1') as Response).status).toBe(403);
    expect(lifecycle.accepting).toBe(true);
    expect((await request('POST', '/-/drain', '127.0.0.1') as Response).status).toBe(200);
    expect((await request('GET', '/readyz', '10.0.0.1') as Response).status).toBe(503);
  });
});
