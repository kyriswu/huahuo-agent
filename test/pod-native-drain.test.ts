import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as pause } from 'node:timers/promises';
import { Mastra } from '@mastra/core';
import { InMemoryStore } from '@mastra/core/storage';
import { afterEach, expect, it, vi } from 'vitest';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const cliRequire = createRequire(createRequire(import.meta.url).resolve('mastra'));
const { createHonoServer } = await import(cliRequire.resolve('@mastra/deployer/server').replace(/\.cjs$/u, '.js')) as {
  createHonoServer(mastra: Mastra): Promise<{ request(path: string, init?: RequestInit): Promise<Response> }>;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(['App', 'Studio'])('drains disconnected %s runs through persistence and the applicable title work', async origin => {
  vi.resetModules();
  const app = origin === 'App';
  vi.stubEnv('APP_ENV', 'test');
  vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
  vi.stubEnv('CLIPROXY_BASE_URL', 'http://127.0.0.1:44116/v1');
  vi.stubEnv('CLIPROXY_API_KEY', 'fixture');
  vi.stubEnv('CLIPROXY_MODEL', 'fixture');
  vi.stubEnv('HUAHUO_SERVER_BASE_URL', 'http://127.0.0.1:44112');
  vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'true');
  const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
  const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
  const { huahuoAuth, huahuoAuthMiddleware } = await import('../src/auth/mastra-auth.js');
  const { createPodMiddleware, podLifecycle } = await import('../src/mastra/pod-lifecycle.js');
  const { huoxConversationMiddleware } = await import('../src/mastra/huox-conversation-record.ts');

  const storage = new InMemoryStore({ id: 'native-drain-fixture' });
  const runtime = new Mastra({
    agents: { huoxAgent }, gateways: { chatgptOpenAI: chatgptOpenAIGateway },
    storage, logger: false, server: { auth: huahuoAuth,
      middleware: [huahuoAuthMiddleware, createPodMiddleware(), huoxConversationMiddleware] },
  });
  const userId = randomUUID();
  const thread = randomUUID();
  const runId = randomUUID();
  const headers = {
    'content-type': 'application/json', 'x-huahuo-user-id': userId,
    'x-huahuo-session-id': randomUUID(), 'x-huahuo-auth-method': 'bearer',
  };
  const finishModel = deferred();
  const recordCalled = deferred();
  const finishRecord = deferred();
  const titleCalled = deferred();
  const finishTitle = deferred();
  const summaryCalled = deferred();
  const finishSummary = deferred();
  let modelCalls = 0;
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const req = new Request(input, init);
    if (req.url === 'http://127.0.0.1:44112/internal/v1/chat/conversations/record') {
      expect(await req.json()).toMatchObject({ conversationId: thread, title: 'first turn' });
      recordCalled.resolve();
      await finishRecord.promise;
      return Response.json({ success: true, data: { conversationId: thread }, traceId: 'native-drain' });
    }
    expect(req.url).toBe('http://127.0.0.1:44116/v1/chat/completions');
    modelCalls++;
    const body = await req.json() as { model: string; stream?: boolean; messages: Array<{ role: string; content: unknown }> };
    if (body.messages.some(message => message.role === 'system' &&
      String(message.content).includes('Generate a user-visible conversation summary'))) {
      summaryCalled.resolve();
      await finishSummary.promise;
      return Response.json({ id: 'summary', object: 'chat.completion', created: 1, model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'First turn summary.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    }
    const title = body.messages.some(message => message.role === 'system' &&
      String(message.content).includes('generate a short title'));
    if (title && !body.stream) {
      titleCalled.resolve();
      await finishTitle.promise;
      return Response.json({ id: 'local-title-model', object: 'chat.completion', created: 1, model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'Fixture chat title' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    }
    const encode = new TextEncoder();
    const chunk = (delta: object, finishReason: string | null) => encode.encode('data: ' + JSON.stringify({
      id: 'local-drain-model', object: 'chat.completion.chunk', created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }) + '\n\n');
    return new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        if (title) {
          titleCalled.resolve();
          await finishTitle.promise;
          controller.enqueue(chunk({ role: 'assistant', content: 'Fixture chat title' }, null));
        } else {
          controller.enqueue(chunk({ role: 'assistant', content: 'first part' }, null));
          await finishModel.promise;
          controller.enqueue(chunk({ content: ' and final part' }, null));
        }
        controller.enqueue(chunk({}, 'stop'));
        controller.enqueue(encode.encode('data: [DONE]\n\n'));
        controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  }));
  const api = await createHonoServer(runtime);
  const send = (id: string) => api.request('/api/agents/huox/stream', { method: 'POST', headers,
    body: JSON.stringify({ runId: app ? id : undefined, memory: { thread }, messages: [{ id, role: 'user', content: 'first turn' }] }) });
  try {
    const response = await send(runId);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    let wire = '';
    const decoder = new TextDecoder();
    while (!wire.includes('first part')) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      wire += decoder.decode(chunk.value);
    }
    await reader.cancel();

    const drained = podLifecycle.drain(5_000);
    expect(await Promise.race([drained, pause(30, 'waiting')])).toBe('waiting');
    const newRequest = await send(randomUUID());
    expect(newRequest.status).toBe(503);
    await newRequest.body?.cancel();
    expect(modelCalls).toBe(1);

    finishModel.resolve();
    await (app ? recordCalled.promise : titleCalled.promise);
    const memory = await storage.getStore('memory');
    const stored = await memory!.listMessagesById({ messageIds: [runId] });
    expect(stored.messages[0]).toMatchObject({ role: 'user', threadId: thread, resourceId: userId });
    expect(await Promise.race([drained, pause(30, 'waiting')])).toBe('waiting');
    if (app) finishRecord.resolve();
    else finishTitle.resolve();
    if (app) {
      await summaryCalled.promise;
      expect(await Promise.race([drained, pause(30, 'waiting')])).toBe('waiting');
      finishSummary.resolve();
    }
    expect(await drained).toBe(true);
    expect(await memory!.getThreadById({ threadId: thread })).toMatchObject({ title: app ? 'first turn' : 'Fixture chat title' });
    expect(modelCalls).toBe(2);

    const history = await memory!.listMessages({ threadId: thread });
    expect(history.messages.map(message => message.role)).toEqual(['user', 'assistant']);
    expect(JSON.stringify(history.messages)).toContain('and final part');
    const turnTiming = history.messages.find(message => message.role === 'assistant')!.content.metadata!.huahuoTurn;
    expect(turnTiming).toMatchObject({ inputMessageId: runId, status: 'completed',
      durationMs: expect.any(Number), finishedAt: expect.any(String) });
    expect(podLifecycle.pending).toBe(0);
  } finally {
    finishModel.resolve();
    finishRecord.resolve();
    finishTitle.resolve();
    finishSummary.resolve();
  }
}, 12_000);
