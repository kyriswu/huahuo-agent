import type { Middleware } from '@mastra/core/server';
import type { ChunkType } from '@mastra/core/stream';
import { projectHuoxChunk, projectHuoxHistory } from '../agents/huox-stream.ts';
import { isHuoxDelegationThread } from '../memory/conversation-memory.ts';
import { getTrustedIdentity } from '../../auth/mastra-auth.js';
import { enrichHistoryAssets } from '../../application/chat-history-assets.js';
import { turnTimingSchema } from '../../contracts/chat-timing.js';
import { logger } from '../../logging.js';

// The native observe API replays the run log before experimentalTransform.
// Mastra's SSE adapter emits one JSON value per data line. Transform the
// decoded lines while keeping the native event indexes and transport comments.
function projectReplay(body: ReadableStream<Uint8Array>, readTurn: (messageId: string, runId: string) => Promise<unknown>) {
  let pending = '';
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const finishedRuns = new Set<string>();
  const messages = new Map<string, string>();
  async function line(value: string, controller: TransformStreamDefaultController<Uint8Array>) {
    if (!value.startsWith('data:')) {
      controller.enqueue(encoder.encode(value + '\n'));
      return;
    }
    const data = value.slice(5).trim();
    if (!data || data === '[DONE]') {
      controller.enqueue(encoder.encode(value + '\n'));
      return;
    }
    const chunk = JSON.parse(data) as ChunkType;
    if ((chunk.type === 'start' || chunk.type === 'step-start') && typeof chunk.payload.messageId === 'string') {
      messages.set(chunk.runId, chunk.payload.messageId);
    }
    if (chunk.type === 'data-huahuo-turn' && chunk.data?.finishedAt && typeof chunk.data.runId === 'string') {
      finishedRuns.add(chunk.data.runId);
    }
    // Native output-result custom chunks reach the initial reader after its run
    // log is finalized. Rehydrate only the saved, authorized terminal receipt.
    const messageId = chunk.type === 'finish' && (typeof chunk.payload.messageId === 'string'
      ? chunk.payload.messageId : messages.get(chunk.runId));
    if (chunk.type === 'finish' && !finishedRuns.has(chunk.runId) && messageId) {
      const turn = await readTurn(messageId, chunk.runId);
      if (turn) {
        controller.enqueue(encoder.encode('data: ' + JSON.stringify({ type: 'data-huahuo-turn', data: turn }) + '\n\n'));
        finishedRuns.add(chunk.runId);
      }
    }
    const projected = projectHuoxChunk(chunk);
    if (projected) controller.enqueue(encoder.encode('data: ' + JSON.stringify(projected) + '\n'));
  }
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      for (let end = pending.indexOf('\n'); end !== -1; end = pending.indexOf('\n')) {
        await line(pending.slice(0, end), controller);
        pending = pending.slice(end + 1);
      }
    },
    async flush(controller) {
      pending += decoder.decode();
      if (pending) await line(pending, controller);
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
    const requestContext = context.get('requestContext');
    const identity = getTrustedIdentity(requestContext);
    context.res = new Response(projectReplay(response.body, async (messageId, runId) => {
      try {
        const memory = await context.get('mastra').getAgentById('huox').getMemory({ requestContext });
        const store = await memory?.storage.getStore('memory');
        const message = (await store?.listMessagesById({ messageIds: [messageId] }))?.messages[0];
        const parsed = turnTimingSchema.safeParse(message?.content.metadata?.huahuoTurn);
        const turn = parsed.success ? parsed.data : undefined;
        if (message?.role === 'assistant' && message.threadId && !isHuoxDelegationThread(message.threadId) &&
          turn?.runId === runId && turn.finishedAt) {
          const thread = await memory?.getThreadById({ threadId: message.threadId });
          if (thread?.resourceId === identity.userId && !isHuoxDelegationThread(thread.id, thread.metadata)) return turn;
        }
      } catch { /* Missing receipts remain unknown; never infer a timestamp from replay. */ }
    }), { status: response.status, headers });
  } else if (history && contentType?.startsWith('application/json')) {
    const page = projectHuoxHistory(await response.json());
    const threadId = decodeURIComponent(path.split('/')[4]!);
    const enriched = await enrichHistoryAssets(page, threadId,
      getTrustedIdentity(context.get('requestContext')), context.req.raw.signal, undefined,
      () => logger.warn('chat.message_assets.unavailable', { outcome: 'unknown' }));
    headers.set('cache-control', 'no-store');
    context.res = new Response(JSON.stringify(enriched), { status: response.status, headers });
  }
};
