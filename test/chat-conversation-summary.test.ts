import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Mastra } from '@mastra/core';
import { InMemoryStore } from '@mastra/core/storage';
import { afterEach, expect, it, vi } from 'vitest';
import { conversationSummarySchema, recordConversation } from '../src/server/chat-conversation-client.js';
import { readTrustedIdentity } from '../src/auth/trusted-identity.js';

const cliRequire = createRequire(createRequire(import.meta.url).resolve('mastra'));
const { createHonoServer } = await import(cliRequire.resolve('@mastra/deployer/server').replace(/\.cjs$/u, '.js')) as {
  createHonoServer(mastra: Mastra): Promise<{ request(path: string, init?: RequestInit): Promise<Response> }>;
};

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

type Receipt = import('../src/server/chat-conversation-client.js').ConversationRecord;
type SummaryResult = { text: string; finishReason?: string };
async function fixture(summarize: (transcript: string, signal: AbortSignal) => Promise<SummaryResult>, retrySummary = false) {
  vi.resetModules();
  vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
  vi.stubEnv('CLIPROXY_BASE_URL', 'http://model.test/v1');
  vi.stubEnv('CLIPROXY_API_KEY', 'fixture');
  vi.stubEnv('CLIPROXY_MODEL', 'fixture');
  vi.stubEnv('HUAHUO_SERVER_BASE_URL', 'http://server.test');
  const { LifecycleAgent } = await import('../src/mastra/lifecycle-agent.js');
  const { HuoxMemory } = await import('../src/mastra/memory/huox-memory.js');
  const { huoxConversationMiddleware } = await import('../src/mastra/huox-conversation-record.js');
  const { huahuoAuth, huahuoAuthMiddleware } = await import('../src/auth/mastra-auth.js');
  const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.js');
  const { podLifecycle } = await import('../src/mastra/pod-lifecycle.js');
  const owner = randomUUID(), thread = randomUUID();
  const headers = { 'content-type': 'application/json', 'x-huahuo-user-id': owner,
    'x-huahuo-session-id': randomUUID(), 'x-huahuo-auth-method': 'bearer' };
  const receipts: Receipt[] = [];
  let summaryCalls = 0;
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === 'http://server.test/internal/v1/chat/conversations/record') {
      expect(request.headers.get('x-huahuo-user-id')).toBe(owner);
      const receipt = await request.json() as Receipt;
      receipts.push(receipt);
      if (retrySummary && receipt.summary && receipts.filter(item => item.summary).length === 1) {
        return Response.json({ success: false, error: { code: 'UNAVAILABLE', retryable: true }, traceId: 'fixture' }, { status: 503 });
      }
      return Response.json({ success: true, data: { conversationId: thread }, traceId: 'fixture' });
    }
    expect(request.url).toBe('http://model.test/v1/chat/completions');
    const body = await request.json() as { model: string; stream?: boolean; messages: Array<{ role: string; content: string }>; tools?: unknown[] };
    const summary = body.messages.some(message => message.role === 'system' &&
      message.content.includes('Generate a user-visible conversation summary'));
    let result: SummaryResult = { text: 'Visible answer.' };
    if (summary) {
      summaryCalls++;
      expect(body.tools ?? []).toEqual([]);
      result = await summarize(body.messages.filter(message => message.role === 'user').map(message => message.content).join('\n'), request.signal);
    }
    if (body.stream) {
      const chunk = (delta: object, reason: string | null) => 'data: ' + JSON.stringify({
        id: 'fixture', object: 'chat.completion.chunk', created: 1, model: body.model,
        choices: [{ index: 0, delta, finish_reason: reason }],
      }) + '\n\n';
      return new Response(chunk({ role: 'assistant', content: result.text }, null) +
        chunk({}, result.finishReason ?? 'stop') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json({ id: randomUUID(), object: 'chat.completion', created: 1, model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: result.text }, finish_reason: result.finishReason ?? 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  }));
  const storage = new InMemoryStore({ id: 'summary-fixture' });
  const huox = new LifecycleAgent({ id: 'huox', name: 'HuoX', instructions: 'Reply.',
    model: 'chatgpt/openai/fixture', memory: new HuoxMemory({ options: { generateTitle: false } }) });
  const runtime = new Mastra({ agents: { huox }, storage, gateways: { chatgptOpenAI: chatgptOpenAIGateway }, logger: false,
    server: { auth: huahuoAuth, middleware: [huahuoAuthMiddleware, huoxConversationMiddleware] } });
  const api = await createHonoServer(runtime);
  const send = async (text: string) => {
    const id = randomUUID();
    const response = await api.request('/api/agents/huox/stream', { method: 'POST', headers,
      body: JSON.stringify({ runId: id, memory: { thread }, messages: [{ id, role: 'user', content: text }] }) });
    const wire = await response.text();
    expect(response.status, wire).toBe(200);
    expect(wire).toContain('Visible answer.');
    return id;
  };
  return { send, receipts, storage, thread, podLifecycle, summaryCalls: () => summaryCalls,
    settled: () => vi.waitFor(() => expect(podLifecycle.pending).toBe(0)), close: () => runtime.shutdown() };
}

it('finishes chat before summary, snapshots cumulative text and preserves timestamps when completions arrive out of order', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const prompts: string[] = [];
  const app = await fixture(async transcript => {
    prompts.push(transcript);
    const first = prompts.length === 1;
    if (first) await gate;
    return { text: first ? 'First summary.' : 'Second summary.' };
  });
  try {
    // This resolves while the first summary model remains blocked.
    await app.send('first question');
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    expect(app.receipts).toHaveLength(1);
    expect(app.podLifecycle.pending).toBeGreaterThan(0);
    await app.send('second question');
    await vi.waitFor(() => expect(app.receipts.some(item => item.summary === 'Second summary.')).toBe(true));
    expect(prompts[0]).toContain('first question');
    expect(prompts[0]).toContain('Visible answer.');
    expect(prompts[0]).not.toContain('second question');
    expect(prompts[1]).toContain('first question');
    expect(prompts[1]).toContain('second question');
    release();
    await app.settled();
    const initial = app.receipts.filter(item => !item.summary);
    expect(app.receipts.find(item => item.summary === 'First summary.')).toEqual({ ...initial[0], searchMessages: undefined, summary: 'First summary.' });
    expect(app.receipts.find(item => item.summary === 'Second summary.')).toEqual({ ...initial[1], searchMessages: undefined, summary: 'Second summary.' });
    const memory = await app.storage.getStore('memory');
    const history = await memory!.listMessages({ threadId: app.thread, perPage: false });
    expect(history.messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(JSON.stringify(history)).not.toContain('summary.');
  } finally { release(); await app.settled(); await app.close(); }
});

it.each([
  { label: 'empty output', text: '  ' },
  { label: 'NUL', text: 'bad\0summary' },
  { label: 'too long', text: '😀'.repeat(501) },
  { label: 'incomplete output', text: 'unfinished', finishReason: 'length' },
  { label: 'model unavailable', text: 'unused', failure: true },
])('keeps the saved conversation registered after $label', async candidate => {
  const app = await fixture(async () => {
    if (candidate.failure) throw new Error('fixture unavailable');
    return candidate;
  });
  try {
    await app.send('question');
    await app.settled();
    expect(app.summaryCalls()).toBe(1);
    expect(app.receipts).toHaveLength(1);
    expect(app.receipts[0].summary).toBeUndefined();
    const memory = await app.storage.getStore('memory');
    expect((await memory!.listMessages({ threadId: app.thread })).messages).toHaveLength(2);
  } finally { await app.close(); }
});

it('retries summary reporting with identical content and saved timestamp without regenerating', async () => {
  const app = await fixture(async () => ({ text: '  ' + '😀'.repeat(500) + '  ' }), true);
  try {
    await app.send('question');
    await app.settled();
    expect(app.summaryCalls()).toBe(1);
    expect(app.receipts).toHaveLength(3);
    expect(app.receipts[1]).toEqual(app.receipts[2]);
    expect(app.receipts[1]).toEqual({ ...app.receipts[0], searchMessages: undefined, summary: '😀'.repeat(500) });
  } finally { await app.close(); }
});

it('bounds background generation with a deadline while preserving the initial receipt', async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const deadlines = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => timeout(ms === 30_000 ? 20 : ms));
  const app = await fixture(async (_transcript, signal) => new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  try {
    await app.send('question');
    await app.settled();
    expect(deadlines).toHaveBeenCalledWith(30_000);
    expect(app.receipts).toHaveLength(1);
    expect(app.receipts[0].summary).toBeUndefined();
  } finally { await app.close(); }
});

it('validates Unicode length and never retries a deleted conversation', async () => {
  expect(conversationSummarySchema.parse('😀'.repeat(500))).toHaveLength(1000);
  expect(conversationSummarySchema.safeParse('😀'.repeat(501)).success).toBe(false);
  vi.stubEnv('HUAHUO_SERVER_BASE_URL', 'http://server.test');
  const request = vi.fn(async () => Response.json({ success: false,
    error: { code: 'CHAT_CONVERSATION_NOT_FOUND' }, traceId: 'fixture' }, { status: 404 }));
  vi.stubGlobal('fetch', request);
  const identity = readTrustedIdentity({ 'x-huahuo-user-id': randomUUID(),
    'x-huahuo-session-id': randomUUID(), 'x-huahuo-auth-method': 'bearer' });
  await expect(recordConversation(identity, { conversationId: randomUUID(), title: 'Title',
    messageAt: new Date().toISOString(), summary: 'Summary.' })).rejects.toMatchObject({ status: 404 });
  expect(request).toHaveBeenCalledOnce();
});
