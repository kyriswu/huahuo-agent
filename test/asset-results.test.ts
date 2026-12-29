import { randomUUID } from 'node:crypto';
import type { MastraDBMessage } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { applyTrustedIdentity } from '../src/auth/mastra-auth.ts';
import { readTrustedIdentity } from '../src/auth/trusted-identity.ts';
import { chatMaterialTurn, type ChatMaterialTurn } from '../src/mastra/chat-attachment-turn.ts';
import { getAssetInsight, getAssetSummary } from '../src/mastra/tools/asset-results.ts';
import { readAssetResult } from '../src/server/asset-results-client.ts';

const resourceId = randomUUID(), session = randomUUID(), id = randomUUID(), other = randomUUID();
const identity = readTrustedIdentity({
  'x-huahuo-user-id': resourceId, 'x-huahuo-session-id': session, 'x-huahuo-auth-method': 'bearer',
});
const requestContext = new RequestContext();
applyTrustedIdentity(requestContext, identity);
const agent = { agentId: 'huox', resourceId, threadId: randomUUID(), runId: randomUUID(),
  toolCallId: randomUUID(), messages: [], suspend: async () => {} };
const context = { requestContext, agent };
const reference: ChatMaterialTurn = {
  inherited: true, documents: [{ label: '资产', title: '帖子', contentAssetId: id, kind: 'text',
    resolve: async () => { throw new Error('should not read raw content'); } }],
  userText: '看这篇的总结', images: [],
};
const path = '/api/v1/content-assets/' + id;
const sourceRevision = randomUUID(), runId = randomUUID();
const ref = { itemKey: 'smart_outline', runId, templateVersion: 3 };
const selection = { contentAssetId: id, sourceRevision, items: [ref] };
const result = { contentAssetId: id, sourceRevision, outlineMarkdown: '已生成的原文' };
const sceneKey = 'content_asset_outline';
const run = { ...ref, sceneKey, state: 'succeeded', result };
const catalog = '/api/v1/ai-template-scenes/content_asset_outline/items';
const calls: Request[] = [];
const responses: unknown[] = [];
beforeEach(() => {
  calls.length = responses.length = 0;
  vi.stubEnv('HUAHUO_SERVER_BASE_URL', 'http://server.test');
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new Request(input, init));
    return Response.json({ success: true, traceId: 'asset-result-read', data: responses.shift() });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('reads only the addressed post under the trusted identity and pages saved insight text', async () => {
  const part = { contentAssetId: id, part: 'germination', title: '深度洞察', status: 'ready',
    contentMarkdown: '甲'.repeat(6000) + '页尾', taskId: randomUUID(), error: 'private' };
  responses.push(part, part, { ...part, status: 'processing' }, { ...part, contentAssetId: other });
  await chatMaterialTurn.run(reference, async () => {
    expect(await getAssetInsight.execute!({}, context)).toEqual({
      title: '深度洞察', status: 'ready', markdown: '甲'.repeat(6000), nextOffset: 6000,
    });
    expect(await getAssetInsight.execute!({ offset: 6000 }, context)).toMatchObject({ markdown: '页尾', nextOffset: null });
    expect(await getAssetInsight.execute!({}, context)).toEqual({ status: 'processing', title: '深度洞察' });
    expect(await getAssetInsight.execute!({}, context)).toEqual({ status: 'unavailable' });
  });
  expect(calls).toHaveLength(4);
  for (const request of calls) {
    expect(request.url).toBe('http://server.test' + path + '/parts/germination');
    expect(request.method).toBe('GET');
    expect(request.body).toBeNull();
    expect(request.headers.get('authorization')).toBeNull();
    expect(request.headers.get('x-huahuo-user-id')).toBe(resourceId);
    expect(request.headers.get('x-huahuo-session-id')).toBe(session);
  }
});

it('respects the selected label, rejects ambiguous, untrusted and private reads, and propagates cancellation', async () => {
  const multiple = { ...reference, documents: [...reference.documents,
    { label: '第3轮资产', title: '另一个', contentAssetId: other, text: '' }] };
  await chatMaterialTurn.run(multiple, async () => {
    expect(await getAssetSummary.execute!({}, context)).toEqual({ status: 'select_one_asset' });
    expect(await getAssetSummary.execute!({ label: '第3轮资产', contentAssetId: id }, context))
      .toEqual({ status: 'select_one_asset' });
    await expect(getAssetSummary.execute!({}, { ...context, agent: { ...agent, resourceId: randomUUID() } }))
      .rejects.toThrow('ASSET_RESULT_UNAVAILABLE');
    await expect(getAssetSummary.execute!({ label: '资产' },
      { ...context, abortSignal: AbortSignal.abort(new Error('cancelled')) })).rejects.toThrow('cancelled');
  });
  await chatMaterialTurn.run({ ...reference, privateInquiry: true }, async () => {
    expect(await getAssetInsight.execute!({ contentAssetId: id }, context)).toEqual({ status: 'select_one_asset' });
  });
  expect(calls).toHaveLength(0);
  responses.push({ contentAssetId: other, part: 'outline', title: '当前模板', status: 'ready', contentMarkdown: '已保存' });
  const saved = await chatMaterialTurn.run(multiple, () => getAssetSummary.execute!({ label: '第3轮资产' }, context));
  expect(saved).toMatchObject({ title: '当前模板', markdown: '已保存' });
  expect(calls[0]!.url).toContain(other + '/parts/outline');
});

it('looks up the requested smart outline and never substitutes the currently selected template', async () => {
  responses.push(selection, run, { ...selection, items: [] });
  await chatMaterialTurn.run(reference, async () => {
    expect(await getAssetSummary.execute!({ template: '智能纲要' }, context)).toMatchObject({ markdown: '已生成的原文' });
    expect(await getAssetSummary.execute!({ template: 'smart_outline' }, context)).toEqual({ status: 'not_generated' });
  });
  expect(calls.map(c => new URL(c.url).pathname)).toEqual([
    path + '/ai-outline-results', '/api/v1/ai-template-runs/' + runId, path + '/ai-outline-results',
  ]);
});

it('accepts an explicit user ID or scoped RAG source, never a guessed or cross-thread asset', async () => {
  const base = { resourceId, threadId: agent.threadId, createdAt: new Date() };
  const messages: MastraDBMessage[] = [{ ...base, id: randomUUID(), role: 'user',
    content: { format: 2, parts: [{ type: 'text', text: '帖子 ' + id + ' 的深度洞察' }] } }];
  const read = (contentAssetId: string) => getAssetInsight.execute!({ contentAssetId },
    { requestContext, agent: { ...agent, getMessages: () => messages } });
  const idle = { part: 'germination', status: 'idle', title: '深度洞察', contentMarkdown: '' };
  responses.push({ ...idle, contentAssetId: id }, { ...idle, contentAssetId: other });
  expect(await read(id)).toMatchObject({ status: 'idle' });
  expect(await read(other)).toEqual({ status: 'select_one_asset' });
  const hit: MastraDBMessage = { ...base, id: randomUUID(), role: 'assistant', content: { format: 2,
    parts: [{ type: 'tool-invocation', toolInvocation: {
      state: 'result', toolName: 'huahuoRagQueryTool', toolCallId: randomUUID(), args: {},
      result: { query: '另一篇', results: [{ documentKey: other, title: '另一篇', sourceType: 'content_asset',
        partRevisionId: randomUUID(), sourceStart: 1, sourceEnd: 5 }] },
    } }],
  } };
  messages.push({ ...hit, threadId: randomUUID() });
  expect(await read(other)).toEqual({ status: 'select_one_asset' });
  messages.push(hit);
  expect(await read(other)).toMatchObject({ status: 'idle' });
  expect(calls).toHaveLength(2);
});

it('resolves exact template titles inside groups and refuses ambiguous names', async () => {
  const group = { kind: 'group', itemKey: 'notes', title: '记录' };
  const template = { kind: 'template', itemKey: 'meeting', title: '工作会议' };
  const root = { sceneKey, parentKey: null, revision: 1, items: [group] };
  const child = { ...root, parentKey: 'notes', items: [template] };
  responses.push(root, child, { ...selection, items: [{ ...ref, itemKey: 'meeting' }] },
    { ...run, itemKey: 'meeting' }, { ...root, items: [group, { ...template, itemKey: 'another' }] }, child);
  const read = () => readAssetResult(identity, { part: 'outline', template: '工作会议', contentAssetId: id });
  expect(await read()).toMatchObject({ title: '工作会议', markdown: '已生成的原文' });
  expect(await read()).toEqual({ status: 'template_unknown_or_ambiguous' });
  expect(calls.map(c => c.url.replace('http://server.test', ''))).toEqual([catalog, catalog + '?parentKey=notes',
    path + '/ai-outline-results', '/api/v1/ai-template-runs/' + runId, catalog, catalog + '?parentKey=notes']);
});

it.each([
  { ...run, result: { ...result, sourceRevision: randomUUID() } },
  { ...run, result: { ...result, contentAssetId: other } },
  { ...run, runId: randomUUID() }, { ...run, itemKey: 'another' }, { ...run, sceneKey: 'editor_polish' },
  { ...run, templateVersion: 4 }, { ...run, state: 'failed' },
])('never returns mismatched or unsuccessful template results %#', async invalid => {
  responses.push(selection, invalid);
  const read = await chatMaterialTurn.run(reference, () => getAssetSummary.execute!({ template: '智能纲要' }, context));
  expect(read).toEqual({ status: 'unavailable' });
});
