import type { Middleware } from '@mastra/core/server';
import type { ChunkType } from '@mastra/core/stream';
import { projectHuoxChunk, projectHuoxHistory } from '../agents/huox-stream.ts';
import { isHuoxDelegationThread } from '../memory/conversation-memory.ts';

// The native observe API replays the run log before experimentalTransform.
// Mastra's SSE adapter emits one JSON value per data line. Transform the
// decoded lines while keeping the native event indexes and transport comments.
function projectReplay(body: ReadableStream<Uint8Array>) {
  let pending = '';
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  function line(value: string, controller: TransformStreamDefaultController<Uint8Array>) {
    if (!value.startsWith('data:')) {
      controller.enqueue(encoder.encode(value + '\n'));
      return;
    }
    const data = value.slice(5).trim();
    if (!data || data === '[DONE]') {
      controller.enqueue(encoder.encode(value + '\n'));
      return;
    }
    const projected = projectHuoxChunk(JSON.parse(data) as ChunkType);
    if (projected) controller.enqueue(encoder.encode('data: ' + JSON.stringify(projected) + '\n'));
  }
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      for (let end = pending.indexOf('\n'); end !== -1; end = pending.indexOf('\n')) {
        line(pending.slice(0, end), controller);
        pending = pending.slice(end + 1);
      }
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending) line(pending, controller);
    },
  }));
}

export const huoxPresentationMiddleware: Middleware = async (context, next) => {
  const { method, path } = context.req;
  if (method === 'POST' && path === '/api/agents/huox/stream') {
    // A previously visible child ID must not be used to start a HuoX chat.
    const body = await context.req.raw.clone().json().catch(() => null);
    const thread = body?.memory?.thread;
    const id = typeof thread === 'string' ? thread : thread?.id;
    if (typeof id === 'string' && isHuoxDelegationThread(id)) {
      return Response.json({ error: { code: 'CHAT_THREAD_NOT_FOUND' } }, { status: 404 });
    }
  }
  const observe = method === 'POST' && path === '/api/agents/huox/observe';
  const history = method === 'GET' && /^\/api\/memory\/threads\/[^/]+\/messages$/u.test(path) &&
    context.req.query('agentId') === 'huox';
  if (!observe && !history) return next();
  await next();
  const response = context.res;
  if (!response.ok || !response.body) return;
  const contentType = response.headers.get('content-type');
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  if (observe && contentType?.startsWith('text/event-stream')) {
    context.res = new Response(projectReplay(response.body), { status: response.status, headers });
  } else if (history && contentType?.startsWith('application/json')) {
    context.res = new Response(JSON.stringify(projectHuoxHistory(await response.json())), { status: response.status, headers });
  }
};
