import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ActivityClient } from '../src/server/asset-activity-client.js';
import { summarizeActivity, refineSelection } from '../src/application/asset-activity.js';
import { analyzeDates } from '../src/mastra/code-mode/asset-activity.js';
import { readTrustedIdentity } from '../src/auth/trusted-identity.js';
import { MessageList } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import { applyTrustedIdentity } from '../src/auth/mastra-auth.js';
import { chatExecution } from '../src/auth/chat-execution.js';

const identity = readTrustedIdentity({
  'x-huahuo-user-id': randomUUID(), 'x-huahuo-session-id': randomUUID(),
  'x-huahuo-auth-method': 'bearer', 'x-trace-id': 'test-activity',
});
const snapshot: Parameters<typeof summarizeActivity>[0] = {
  fromDate: '2026-12-14', toDateExclusive: '2026-12-21', timeZone: 'Asia/Shanghai',
  asOf: '2026-12-21T03:00:00Z', complete: true as const,
  rows: [
    { date: '2026-12-14', assetKind: 'audio', sourceKind: 'recorder_card', count: 3 },
    { date: '2026-12-15', assetKind: 'audio', sourceKind: 'recorder_card', count: 4 },
    { date: '2026-12-15', assetKind: 'creative', sourceKind: 'free_create', count: 1 },
    { date: '2026-12-16', assetKind: 'audio', sourceKind: 'home_upload', count: 6 },
    { date: '2026-12-17', assetKind: 'audio', sourceKind: 'recorder_card', count: 5 },
    { date: '2026-12-17', assetKind: 'creative', sourceKind: 'ai_chat', count: 2 },
    { date: '2026-12-18', assetKind: 'audio', sourceKind: 'recorder_card', count: 3 },
    { date: '2026-12-20', assetKind: 'audio', sourceKind: 'recorder_card', count: 1 },
  ],
};

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it.each([
  [false, true, []], [true, false, ['getAssetActivity']], [true, true, ['getAssetActivity', 'analyzeAssetActivity']],
] as const)('gates activity and code independently (%s, %s)', async (enabled, codeEnabled, expected) => {
  vi.resetModules();
  vi.stubEnv('HUOX_ACTIVITY_ENABLED', String(enabled));
  vi.stubEnv('HUOX_ACTIVITY_CODE_ENABLED', String(codeEnabled));
  vi.stubEnv('HUOX_ACTIVITY_USER_IDS', identity.userId);
  const { activityToolsForStep } = await import('../src/mastra/tools/asset-activity.js');
  const { chatMaterialTurn } = await import('../src/mastra/chat-attachment-turn.js');
  const context = new RequestContext();
  applyTrustedIdentity(context, identity);
  const ask = (text: string, metadata = {}) => {
    const list = new MessageList({ threadId: 'thread', resourceId: identity.userId });
    list.add({ id: randomUUID(), role: 'user', content: text, metadata }, 'input');
    return activityToolsForStep(context, randomUUID(), list.get.input.db()[0], []);
  };
  const prompt = '我的录音卡上周新增多少条？';
  expect(ask(prompt)).toEqual(expected);
  expect(ask('写一篇关于录音的文章')).toEqual([]);
  expect(ask('不要查询我的资产，解释怎样按日统计。')).toEqual([]);
  expect(ask('帮我写个测试用例，模拟过去7天的录音卡数量。')).toEqual([]);
  expect(ask('如何统计别人账号的资产数量？')).toEqual([]);
  expect(ask('只在当前附件中统计资产数量。')).toEqual([]);
  expect(ask('附件有多少条资产？')).toEqual([]);
  expect(ask('我的资产一共有多少条？请排除附件里的内容。')).toEqual(expected);
  expect(ask('我今天新增多少条录音卡资产？')).toEqual([]);
  expect(ask('过去90天我新增多少资产？')).toEqual([]);
  expect(ask('我过去一年新增多少资产？')).toEqual([]);
  expect(ask('所选能力：个人课题\n' + prompt)).toEqual([]);
  expect(ask(prompt, { assetReference: { contentAssetId: randomUUID() } })).toEqual([]);
  expect(ask(prompt, { materialPrivateInquiry: true })).toEqual([]);
  for (const inherited of [true, false]) {
    expect(chatMaterialTurn.run({ inherited, userText: prompt, documents: [], images: [] },
      () => ask(prompt))).toEqual(inherited ? expected : []);
  }
  applyTrustedIdentity(context, { ...identity, userId: randomUUID() });
  expect(ask(prompt)).toEqual([]);
});

it('isolates simultaneous HuoX reads and denies other agents and replayed grants', async () => {
  vi.resetModules();
  vi.stubEnv('HUOX_ACTIVITY_ENABLED', 'true');
  vi.stubEnv('HUOX_ACTIVITY_CODE_ENABLED', 'true');
  vi.stubEnv('HUOX_ACTIVITY_USER_IDS', '');
  vi.stubEnv('HUAHUO_SERVER_BASE_URL', 'http://server.test');
  const { getAssetActivity, analyzeAssetActivity, activityToolsForStep } = await import('../src/mastra/tools/asset-activity.js');
  const second = { ...identity, userId: randomUUID(), sessionId: randomUUID() };
  const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const userId = new Headers(init?.headers).get('x-huahuo-user-id');
    const rows = userId === identity.userId ? snapshot.rows : [];
    return Response.json({ success: true, traceId: 'test-activity', data: { ...snapshot, rows } });
  });
  vi.stubGlobal('fetch', fetchImpl);
  const contexts = [identity, second].map(owner => {
    const requestContext = new RequestContext();
    applyTrustedIdentity(requestContext, owner);
    const runId = randomUUID();
    const list = new MessageList({ threadId: randomUUID(), resourceId: owner.userId });
    list.add({ id: randomUUID(), role: 'user', content: '我过去7天新增多少资产？' }, 'input');
    const messages = list.get.input.db();
    activityToolsForStep(requestContext, runId, messages[0], []);
    return { requestContext, agent: { agentId: 'huox', runId, resourceId: owner.userId,
      toolCallId: randomUUID(), messages, getMessages: () => messages, suspend: async () => {} } };
  });
  const context = contexts[0]!;
  for (const override of [{ agentId: 'personal-inquiry' }, { resourceId: second.userId }, { runId: randomUUID() }]) {
    expect(await getAssetActivity.execute!({ days: 7, delivery: { kind: 'statistics' } }, { ...context, agent: { ...context.agent, ...override } }))
      .toEqual({ status: 'unavailable' });
  }
  const results = await Promise.all(contexts.map(ctx => getAssetActivity.execute!({ days: 7, delivery: { kind: 'statistics' } }, ctx)));
  expect(results).toMatchObject([{ status: 'ok', summary: { total: 25 } }, { status: 'ok', summary: { total: 0 } }]);
  expect(await analyzeAssetActivity.execute!({ days: 7, code: 'd => d.total > 0' }, context))
    .toEqual({ status: 'unavailable' });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it('counts distinct creation dates per dimension independently of asset volume', () => {
  const rows = [
    { date: '2026-12-17', assetKind: 'audio' as const, sourceKind: 'recorder_card' as const, count: 9 },
    { date: '2026-12-17', assetKind: 'audio' as const, sourceKind: 'home_upload' as const, count: 2 },
    { date: '2026-12-18', assetKind: 'creative' as const, sourceKind: 'home_upload' as const, count: 1 },
  ];
  expect(summarizeActivity({ ...snapshot, rows })).toMatchObject({
    activeDays: { total: 2, bySource: { recorder_card: 1, home_upload: 2, ai_chat: 0 }, byKind: { audio: 1, creative: 1 } },
  });
});

it('binds the admitted chat execution, forwards cancellation and never retries', async () => {
  const controller = new AbortController();
  const execution = { userId: identity.userId, sessionId: identity.sessionId, runId: randomUUID(), dispatchId: randomUUID() };
  const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    expect(headers.get('x-huahuo-chat-run-id')).toBe(execution.runId);
    expect(headers.get('x-huahuo-chat-execution')).toBe(execution.dispatchId);
    controller.abort();
    expect(init?.signal?.aborted).toBe(true);
    return Response.json({ success: true, data: snapshot, traceId: 'test-activity' });
  });
  const client = new ActivityClient(identity, { baseUrl: 'http://server.test', fetchImpl });
  await expect(chatExecution.run(execution, () => client.read({days: 7}, controller.signal))).rejects.toThrow();
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it('keeps the source and type dimensions distinct and includes empty calendar days', () => {
  const { summary, daily } = summarizeActivity(snapshot);
  expect(summary).toMatchObject({ total: 25, bySource: { recorder_card: 16, free_create: 1, ai_chat: 2 },
    byKind: { audio: 22, creative: 3 } });
  expect(daily[5]).toMatchObject({ date: '2026-12-19', total: 0, bySource: { recorder_card: 0 } });
  expect(summarizeActivity({ ...snapshot, rows: [] }).summary.total).toBe(0);
});

it('accepts only a complete and consistent snapshot for the requested window', async () => {
  const post = vi.fn(async () => Response.json({ success: true, data: snapshot, traceId: 'test-activity' }));
  const client = new ActivityClient(identity, { baseUrl: 'http://server.test', fetchImpl: post });
  expect(await client.read({days:7})).toEqual(snapshot);
  for (const invalid of [
    { complete: false }, { timeZone: 'invalid' }, { fromDate: '2026-12-15' }, { asOf: '2026-12-22T00:00:00Z' },
    ...[{ date:'2026-12-21' }, { count:0 }, { count:1.5 }, { sourceKind:'free_create' }, { title:'private' }]
      .map(fields => ({ rows: [{ ...snapshot.rows[0], ...fields }] })),
    { rows: [snapshot.rows[0], snapshot.rows[0]] },
  ]) {
    post.mockResolvedValueOnce(Response.json({ success: true, data: { ...snapshot, ...invalid }, traceId: 'test-activity' }));
    await expect(client.read({days:7})).rejects.toThrow('SERVER_RESPONSE_INVALID');
  }
  expect(() => client.read({days:62, offsetDays:1})).toThrow();
});

it.each([
  ['过去7天哪些天我的录音卡和聊天沉淀都有新增？', [17, 19, 20]],
  ['过去7天里，哪些天我的录音卡和聊天沉淀都有新增？', [17, 19, 20]],
  ['过去7天，录音卡和聊天沉淀都有新增的是哪几天？', [17, 19, 20]],
  ['最近一周，哪些天录音卡和聊天沉淀都有新增？', [17, 19, 20]],
  ['过去7天哪些天录音卡和聊天沉淀都有新增，且录音卡新增至少3条？', [17]],
] as const)('checks joint activity against the full snapshot for %s', async (question, expected) => {
  vi.resetModules();
  vi.stubEnv('HUOX_ACTIVITY_ENABLED', 'true');
  vi.stubEnv('HUOX_ACTIVITY_CODE_ENABLED', 'true');
  vi.stubEnv('HUOX_ACTIVITY_USER_IDS', identity.userId);
  vi.stubEnv('HUAHUO_SERVER_BASE_URL', 'http://server.test');
  const { analyzeAssetActivity, activityToolsForStep } = await import('../src/mastra/tools/asset-activity.js');
  const rows = [...snapshot.rows,
    { date: '2026-12-19', assetKind: 'audio', sourceKind: 'recorder_card', count: 2 },
    ...[16, 19, 20].map(day => ({ date: '2026-12-' + day, assetKind: 'creative', sourceKind: 'ai_chat', count: 1 }))];
  const fetchImpl = vi.fn(async () => Response.json({ success: true, traceId: 'test-activity', data: { ...snapshot, rows } }));
  vi.stubGlobal('fetch', fetchImpl);
  const requestContext = new RequestContext();
  applyTrustedIdentity(requestContext, identity);
  const list = new MessageList({ threadId: randomUUID(), resourceId: identity.userId });
  list.add({ id: randomUUID(), role: 'user', content: question }, 'input');
  const messages = list.get.input.db(), runId = randomUUID();
  activityToolsForStep(requestContext, runId, messages[0], []);
  const result = await analyzeAssetActivity.execute!({
    days: 7, code: 'd => d.bySource.recorder_card >= 3 && d.bySource.ai_chat > 0',
  }, { requestContext, agent: { agentId: 'huox', runId, resourceId: identity.userId,
    toolCallId: randomUUID(), messages, getMessages: () => messages, suspend: async () => {} } });
  expect(result).toMatchObject({ status: 'ok', selected: expected.map(day => ({ date: '2026-12-' + day })) });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it('checks explicit thresholds and consecutive days against the verified counts', () => {
  const { daily } = summarizeActivity(snapshot);
  const dates = (text: string) => refineSelection(daily, text).map(row => row.date);
  expect(dates('哪些日期录音卡新增超过3条？')).toEqual(['2026-12-15', '2026-12-17']);
  expect(dates('哪些日期录音卡新增至少3条？')).toEqual(['2026-12-14', '2026-12-15', '2026-12-17', '2026-12-18']);
  expect(dates('哪些日期录音卡新增超过3条或自由创作超过1条？')).toHaveLength(7);
  expect(dates('只保留连续两天以上的日期')).toHaveLength(7);
  const selected = [daily[0]!, daily[3]!, daily[4]!];
  expect(refineSelection(selected, '只保留连续两天以上的日期')).toEqual(selected.slice(1));
  expect(refineSelection(selected, '只保留连续3天以上的日期')).toEqual([]);
});

it('runs actual QuickJS and looks up selected dates in the original snapshot', async () => {
  const { daily } = summarizeActivity(snapshot);
  const selected = await analyzeDates(daily, `
    const days = await external_readDailyCounts({})
    return { dates: days.filter(d => d.bySource.recorder_card >= 3 && !d.bySource.free_create)
      .map(d => d.date).reverse() }
  `);
  expect(selected?.map(d => [d.date, d.bySource.recorder_card])).toEqual([
    ['2026-12-14',3], ['2026-12-17',5], ['2026-12-18',3],
  ]);
  expect(await analyzeDates(daily, 'return {dates:[]}')).toEqual([]);
  expect(await analyzeDates(daily, 'd => d.bySource.recorder_card >= 3 && d.bySource.free_create === 0'))
    .toEqual(selected);
  expect((await analyzeDates(daily, 'd => d.bySource.recorder_card > 3'))?.map(d => d.date))
    .toEqual(['2026-12-15','2026-12-17']);
  expect((await analyzeDates(daily, `
    const days = await external_readDailyCounts({})
    const match = d => d && d.bySource.recorder_card >= 3 && d.bySource.free_create === 0
    return {dates: days.filter((d,i) => match(d) && (match(days[i-1]) || match(days[i+1]))).map(d=>d.date)}
  `))?.map(d => d.date)).toEqual(['2026-12-17','2026-12-18']);
});

it('rejects invalid selections, excessive execution and capabilities outside the snapshot', async () => {
  const { daily } = summarizeActivity(snapshot);
  for (const code of [
    'return await external_moveAssets({})', 'return fetch("https://example.org")',
    'await external_readDailyCounts({}); await external_readDailyCounts({}); return {dates:[]}',
    'return {dates:["2026-12-21"]}', 'return {dates:["2026-12-18","2026-12-18"]}',
    'return {dates:[], data:"private"}', 'return {dates:["a".repeat(5000)]}', 'while(true){}',
    'd => d.total', 'd => Promise.resolve(true)', 'd => external_moveAssets({})',
    'd => d.byKind.free_create > 0', 'd => d.bySource.audio === 0',
    'const days = await external_readDailyCounts({}); return {dates:days.filter(d => d.byKind.home_upload > 0).map(d=>d.date)}',
  ]) expect(await analyzeDates(daily, code)).toBeUndefined();
  await expect(analyzeDates(daily, 'return {dates:[]}', AbortSignal.abort())).rejects.toThrow();
});
