import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Mastra } from '@mastra/core';
import { Agent } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { afterEach, expect, it, vi } from 'vitest';
import { enrichHistoryAssets } from '../src/application/chat-history-assets.js';
import { queryMessageAssets } from '../src/server/chat-message-asset-client.js';
import { readTrustedIdentity } from '../src/auth/trusted-identity.js';
import { huahuoAuth, huahuoAuthMiddleware } from '../src/auth/mastra-auth.js';
import { huoxPresentationMiddleware } from '../src/mastra/routes/huox-presentation.js';
import { HuoxMemory } from '../src/mastra/memory/huox-memory.js';

const cliRequire = createRequire(createRequire(import.meta.url).resolve('mastra'));
const { createHonoServer } = await import(cliRequire.resolve('@mastra/deployer/server').replace(/\.cjs$/u, '.js')) as {
  createHonoServer(mastra: Mastra): Promise<{ request(path: string, init?: RequestInit): Promise<Response> }>;
};
const headers = { 'x-huahuo-user-id': randomUUID(), 'x-huahuo-session-id': randomUUID(), 'x-huahuo-auth-method': 'bearer' };
const identity = readTrustedIdentity(headers);
const ok = (data: unknown) => Response.json({ success: true, data, traceId: 'history-assets-test' });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('validates exact batch coverage, thread and state/id pairs', async () => {
  vi.stubEnv('HUAHUO_SERVER_BASE_URL', 'http://server.test');
  const asset = randomUUID();
  let data: unknown = { threadId: 'legacy-thread', items: [
    { messageId: 'reply-1', assetSave: { status: 'saved', contentAssetId: asset } },
    { messageId: 'reply-2', assetSave: { status: 'not_saved', contentAssetId: null } },
  ] };
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    const request = new Request(url, init);
    expect(request.url).toBe('http://server.test/internal/v1/chat/message-assets/query');
    expect(request.headers.get('x-huahuo-user-id')).toBe(identity.userId);
    expect(await request.json()).toEqual({ threadId: 'legacy-thread', messageIds: ['reply-1', 'reply-2'] });
    return ok(data);
  }));
  const read = () => queryMessageAssets(identity, { threadId: 'legacy-thread', messageIds: ['reply-1', 'reply-2'] });
  expect((await read()).get('reply-1')).toEqual({ status: 'saved', contentAssetId: asset });
  for (const invalid of [
    { threadId: 'other', items: [] },
    { threadId: 'legacy-thread', items: [{ messageId: 'reply-1', assetSave: { status: 'not_saved', contentAssetId: null } }] },
    { threadId: 'legacy-thread', items: ['reply-1', 'reply-1'].map(messageId => ({ messageId, assetSave: { status: 'saved', contentAssetId: asset } })) },
    { threadId: 'legacy-thread', items: ['reply-1', 'other'].map(messageId => ({ messageId, assetSave: { status: 'saved', contentAssetId: asset } })) },
    { threadId: 'legacy-thread', items: ['reply-1', 'reply-2'].map(messageId => ({ messageId, assetSave: { status: 'not_saved', contentAssetId: asset } })) },
  ]) {
    data = invalid;
    await expect(read()).rejects.toThrow();
  }
});

it('batches page messages once across DB/UI representations and preserves paging and unknown states', async () => {
  const messages = Array.from({ length: 103 }, (_, index) => ({ id: 'reply-' + index, role: 'assistant', content: { parts: [] } }));
  const lookup = vi.fn<typeof queryMessageAssets>(async (_identity, query) => new Map(query.messageIds.map(messageId =>
    [messageId, { status: 'not_saved', contentAssetId: null }])));
  const page = await enrichHistoryAssets({ messages, uiMessages: messages, total: 500, page: 2, hasMore: true }, 'thread', identity, undefined, lookup) as any;
  expect(lookup.mock.calls.map(call => call[1].messageIds.length)).toEqual([100, 3]);
  expect(page).toMatchObject({ total: 500, page: 2, hasMore: true });
  expect(page.messages).toEqual(page.uiMessages);
  expect(page.messages[0].assetSave.status).toBe('not_saved');
  lookup.mockRejectedValueOnce(new Error('unavailable'));
  const unavailable = await enrichHistoryAssets({ messages: [messages[0]], uiMessages: [messages[0]] }, 'thread', identity, undefined, lookup) as any;
  expect(unavailable.messages[0].assetSave).toEqual({ status: 'unknown', contentAssetId: null });
  expect(unavailable.uiMessages[0].assetSave).toEqual(unavailable.messages[0].assetSave);
});

it('bounds an unavailable Server request and returns unknown instead of not_saved', async () => {
  vi.useFakeTimers();
  vi.stubEnv('HUAHUO_SERVER_BASE_URL', 'http://server.test');
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    const request = new Request(url, init);
    return new Promise<Response>((_resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
    });
  });
  vi.stubGlobal('fetch', fetch);
  const result = enrichHistoryAssets({ messages: [{ id: 'reply', role: 'assistant' }] }, 'thread', identity);
  await vi.advanceTimersByTimeAsync(1501);
  const page = await result as any;
  expect(page.messages[0].assetSave).toEqual({ status: 'unknown', contentAssetId: null });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('enriches only authorized native history and reads changed Server state without caching', async () => {
  vi.stubEnv('HUAHUO_SERVER_BASE_URL', 'http://server.test');
  const storage = new InMemoryStore({ id: 'history-assets' });
  const memory = new HuoxMemory({ storage });
  const agent = new Agent({ id: 'huox', name: 'fixture', instructions: 'fixture', model: 'openai/fixture', memory });
  const specialist = new Agent({ id: 'marketing', name: 'specialist', instructions: 'fixture', model: 'openai/fixture',
    memory: new Memory({ storage }) });
  const runtime = new Mastra({ agents: { huoxAgent: agent, marketing: specialist }, storage, logger: false,
    server: { auth: huahuoAuth, middleware: [huahuoAuthMiddleware, huoxPresentationMiddleware] } });
  let saved = false;
  const asset = randomUUID(), threadId = randomUUID();
  const calls: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    const request = new Request(url, init);
    const body = await request.json() as { threadId: string; messageIds: string[] };
    calls.push(body);
    expect(request.headers.get('x-huahuo-user-id')).toBe(identity.userId);
    return ok({ threadId, items: body.messageIds.map(messageId => ({ messageId,
      assetSave: saved ? { status: 'saved', contentAssetId: asset } : { status: 'not_saved', contentAssetId: null } })) });
  }));
  try {
    const api = await createHonoServer(runtime);
    await memory.saveThread({ thread: { id: threadId, resourceId: identity.userId, title: 'fixture', createdAt: new Date(), updatedAt: new Date() } });
    await memory.saveMessages({ messages: [
      { id: 'question', role: 'user', threadId, resourceId: identity.userId, createdAt: new Date(1000), content: { format: 2, parts: [{ type: 'text', text: 'hello' }] } },
      { id: 'reply', role: 'assistant', threadId, resourceId: identity.userId, createdAt: new Date(2000), content: { format: 2, parts: [{ type: 'text', text: 'world' }] } },
    ] });
    const path = `/api/memory/threads/${threadId}/messages?agentId=huox`;
    const response = await api.request(path, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const page = await response.json() as any;
    expect(page.messages.find((message: any) => message.id === 'reply').assetSave.status).toBe('not_saved');
    expect(calls).toEqual([{ threadId, messageIds: ['reply'] }]);
    saved = true;
    const reopened = await (await api.request(path, { headers })).json() as any;
    expect(reopened.messages.find((message: any) => message.id === 'reply').assetSave).toEqual({ status: 'saved', contentAssetId: asset });
    const count = calls.length;
    const forbidden = await api.request(path, { headers: { ...headers, 'x-huahuo-user-id': randomUUID() } });
    expect([403, 404]).toContain(forbidden.status);
    expect(calls).toHaveLength(count);
    expect((await api.request(path)).status).toBe(401);
    expect(calls).toHaveLength(count);

    const independent = randomUUID();
    const store = (await storage.getStore('memory'))!;
    await store.saveThread({ thread: { id: independent, resourceId: identity.userId, title: 'specialist',
      createdAt: new Date(), updatedAt: new Date(), metadata: { agentId: 'marketing', huahuoPurpose: 'chat' } } });
    await store.saveMessages({ messages: [{ id: 'specialist-reply', role: 'assistant', threadId: independent,
      resourceId: identity.userId, createdAt: new Date(), content: { format: 2, parts: [{ type: 'text', text: 'specialist text' }] } }] });
    const independentPath = `/api/memory/threads/${independent}/messages`;
    const direct = await api.request(independentPath + '?agentId=marketing', { headers });
    expect(direct.status).toBe(200);
    const directReply = (await direct.json()).messages[0];
    expect(directReply).toMatchObject({ id: 'specialist-reply' });
    expect(directReply).not.toHaveProperty('assetSave');
    expect(calls).toHaveLength(count);
    const include = encodeURIComponent(JSON.stringify([{ id: 'specialist-reply', threadId: independent }]));
    const wrongAgent = await api.request(independentPath + '?agentId=huox&perPage=1&include=' + include, { headers });
    expect(wrongAgent.status).toBe(404);
    const positioning = randomUUID();
    await store.saveThread({ thread: { id: positioning, resourceId: identity.userId, title: 'positioning',
      createdAt: new Date(), updatedAt: new Date(), metadata: { agentId: 'deep-positioning', huahuoPurpose: 'positioning' } } });
    const wrongPurpose = await api.request(`/api/memory/threads/${positioning}/messages?agentId=huox`, { headers });
    expect(wrongPurpose.status).toBe(404);
    expect(calls).toHaveLength(count);
  } finally { await runtime.shutdown(); }
});
