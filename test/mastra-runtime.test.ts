import { Mastra } from '@mastra/core';
import { createHash, randomUUID } from 'node:crypto';
import { MastraEditor } from '@mastra/editor';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import type { ChunkType } from '@mastra/core/stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTrustedIdentity } from '../src/auth/mastra-auth.js';
import { readTrustedIdentity } from '../src/auth/trusted-identity.js';
import { createRequire } from 'node:module';
import { chatFixtureStorage } from './chat-fixture-storage.ts';

const cliRequire = createRequire(createRequire(import.meta.url).resolve('mastra'));
const { createHonoServer } = await import(cliRequire.resolve('@mastra/deployer/server').replace(/\.cjs$/u, '.js')) as {
  createHonoServer(mastra: Mastra): Promise<{ request(path: string, init?: RequestInit): Promise<Response> }>;
};

type ChatMessage = {
  role: string;
  content?: unknown;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
};

type ChatRequest = {
  model: string;
  stream?: boolean;
  messages: ChatMessage[];
  tools?: Array<{ type: string; function: { name: string; parameters?: { properties: Record<string, unknown>; required: string[] } } }>;
  tool_choice?: unknown;
  thinking?: unknown;
};

function chatResponse(request: ChatRequest, message: ChatMessage, finishReason: string, splitText = false): Response {
  const common = { id: 'local-completion', created: 1, model: request.model };
  if (!request.stream) {
    return Response.json({
      ...common,
      object: 'chat.completion',
      choices: [{ index: 0, message, finish_reason: finishReason }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  }

  const delta = {
    ...message,
    ...(message.tool_calls ? { tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })) } : {}),
  };
  const deltas = splitText && typeof message.content === 'string'
    ? Array.from(message.content, content => ({ role: 'assistant', content }))
    : [delta];
  const chunks = [
    ...deltas.map(delta => ({
      ...common, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }],
    })),
    {
      ...common,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
  ];
  return new Response(`${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Mastra runtime compatibility', () => {
  it('reads one referenced recording without loading the body or accepting an ID from the model', async () => {
    vi.resetModules();
    for (const [key, value] of Object.entries({
      APP_ENV: 'test', MODEL_PROVIDER: 'cliproxy', CLIPROXY_BASE_URL: 'http://127.0.0.1:44116/v1',
      CLIPROXY_API_KEY: 'fixture', CLIPROXY_MODEL: 'fixture', MASTRA_MEMORY_GENERATE_TITLE: 'false',
      HUAHUO_SERVER_BASE_URL: 'http://127.0.0.1:44112', HUOX_ACTIVITY_ENABLED: 'true',
    })) vi.stubEnv(key, value);
    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const { huahuoAuth: auth, huahuoAuthMiddleware: identity } = await import('../src/auth/mastra-auth.js');
    const { createChatAssetReferenceMiddleware } = await import('../src/mastra/routes/chat-asset-reference.ts');
    const storage = new InMemoryStore({ id: 'huox-recording' });
    const runtime = new Mastra({
      agents: { huoxAgent }, gateways: { chatgptOpenAI: chatgptOpenAIGateway }, storage, logger: false,
      server: { auth, middleware: [identity, createChatAssetReferenceMiddleware(huoxAgent)] },
    });
    const owner = randomUUID(), thread = randomUUID(), contentAssetId = randomUUID();
    const headers = { 'content-type': 'application/json', 'x-huahuo-user-id': owner,
      'x-huahuo-session-id': randomUUID(), 'x-huahuo-auth-method': 'bearer' };
    const reads: Request[] = [], requests: ChatRequest[] = [];
    let preamble = false;
    let direct: string | undefined;
    let emptyFinal = false;
    let stage: Record<string, unknown> = { stage: 'transcribing', failedStage: null, retryable: false };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (!request.url.startsWith('http://127.0.0.1:44116/')) {
        reads.push(request);
        return Response.json({ success: true, traceId: 'recording-test', data: stage });
      }
      const body = await request.json() as ChatRequest;
      requests.push(body);
      if (direct !== undefined) return chatResponse(body, { role: 'assistant', content: direct }, 'stop', true);
      const name = 'getRecordingStatus';
      if (body.tools?.some(tool => tool.function.name === name)) {
        return chatResponse(body, { role: 'assistant', ...(preamble && { content: '我先看一下' }), tool_calls: [
          { id: randomUUID(), type: 'function', function: { name, arguments: '{}' } },
          { id: randomUUID(), type: 'function', function: { name, arguments: '{}' } },
        ] }, 'tool_calls');
      }
      return chatResponse(body, { role: 'assistant', content: emptyFinal ? '' : '已经完成了，可以重试。' }, 'stop', true);
    }));
    const api = await createHonoServer(runtime);
    const send = async (text: string, reference = false, threadId = thread) => {
      const runId = randomUUID();
      const response = await api.request('/api/agents/huox/stream', {
        method: 'POST', headers, body: JSON.stringify({ runId, memory: { thread: threadId }, messages: [{
          id: runId, role: 'user', content: text, ...(reference && { metadata: { assetReference: { contentAssetId } } }),
        }] }),
      });
      expect(response.status).toBe(200);
      return response.text();
    };
    try {
      const textOf = (wire: string) => wire.split('\n').filter(line => line.startsWith('data: {'))
        .map(line => JSON.parse(line.slice(6))).filter(e => e.type === 'text-delta').map(e => e.payload.text).join('');
      const first = await send('这条怎么还没出文字？', true);
      expect(first).toContain('正在转写');
      expect(first).not.toContain('可以重试');
      expect(requests[0]?.tools?.map(tool => tool.function.name)).toContain('getRecordingStatus');
      expect(requests[0]?.tool_choice).toBe('auto');
      expect(JSON.stringify(requests)).not.toContain(contentAssetId);
      expect(reads).toHaveLength(1);
      expect(reads[0]?.url).toBe('http://127.0.0.1:44112/internal/v1/content-assets/recording-status');
      expect(reads[0]?.headers.get('x-huahuo-user-id')).toBe(owner);
      expect(await reads[0]?.json()).toEqual({contentAssetId});
      stage = { stage: 'outlining', failedStage: null, retryable: false };
      expect(await send('这条录音处理到哪了？')).toContain('转写已经完成，现在在生成纲要');
      stage = { stage: 'failed', failedStage: 'transcription', retryable: true };
      expect(await send('能重试吗？')).toContain('转写失败了，可以重试');
      stage = { stage: 'failed', failedStage: 'transcription', retryable: false };
      expect(await send('这条录音处理进度？', true)).toContain('目前无法重试');
      stage = { stage: 'completed', failedStage: null, retryable: true };
      expect(await send('这条录音处理进度？', true)).toContain('暂时查不到');
      direct = '请先引用一条录音。';
      expect(textOf(await send('这条录音处理进度？', false, randomUUID()))).toContain('请先引用');
      expect(requests.at(-1)?.tools?.some(tool => tool.function.name === 'getRecordingStatus')).toBe(false);
      direct = undefined;
      expect(reads).toHaveLength(5);
      const history = await (await storage.getStore('memory'))!.listMessages({ threadId: thread, resourceId: owner, perPage: false });
      expect(JSON.stringify(history)).not.toContain('已经完成了，可以重试');

      stage = { stage: 'transcribing', failedStage: null, retryable: false };
      preamble = true;
      const wire = await send('这条录音处理进度？', true);
      const frames = wire.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)) as ChunkType);
      expect(frames.filter(frame => frame.type === 'text-delta').map(frame => frame.payload.text).join(''))
        .toBe('这条录音正在转写，文字还没生成。');
      expect(reads).toHaveLength(6);

      stage = { stage: 'failed', failedStage: 'transcription', retryable: true };
      preamble = false;
      expect(await send('能重试吗？')).toContain('转写失败了，可以重试');
      expect(reads).toHaveLength(7);
      expect(await reads.at(-1)?.json()).toEqual({ contentAssetId });
      expect(await send('不要查询这条录音的处理进度')).not.toContain('getRecordingStatus');
      expect(await send('能重试吗？')).not.toContain('getRecordingStatus');
      expect(await send('这个项目进度如何？')).not.toContain('getRecordingStatus');
      // The model can answer without running a query, even with a reference.
      direct = 'How is the recording progressing?';
      const skipped = await send('把这句译成英语：这条录音处理进度？', true);
      expect(skipped).not.toContain('getRecordingStatus');
      expect(requests.at(-1)?.tool_choice).toBe('auto');
      direct = undefined;
      expect(reads).toHaveLength(7);

      // The same string can be source text following a question, even after a real query.
      const follow = randomUUID();
      await send('这条录音处理进度？', true, follow);
      direct = '请发原句。';
      await send('请翻译接下来的原文。', false, follow);
      direct = 'How is this recording progressing?';
      expect(textOf(await send('这条录音处理进度？', false, follow))).toBe(direct);
      expect(requests.at(-1)?.tool_choice).not.toBeTypeOf('object');
      expect(reads).toHaveLength(8);
      for (const [input, output] of [
        ['附件有几份？', 'How many files are attached?'],
        ['这条录音处理进度？', 'How is the recording progressing?'],
        ['过去7天我有多少条资产？', 'How many assets have I had in the past seven days?'],
      ] as const) {
        const fresh = randomUUID();
        direct = '请发原句。';
        await send('请翻译接下来的原文。', false, fresh);
        direct = output;
        expect(textOf(await send(input, false, fresh))).toBe(output);
        expect(requests.at(-1)?.tool_choice).not.toBeTypeOf('object');
        const messages = await (await storage.getStore('memory'))!.listMessages({ threadId: fresh, resourceId: owner, perPage: false });
        expect(JSON.stringify(messages.messages.at(-1))).toContain(output);
        expect(JSON.stringify(messages.messages)).not.toContain('[对话提醒]');
        expect(messages.messages.filter(m => m.role === 'user').at(-1)?.content.parts)
          .toContainEqual(expect.objectContaining({ type: 'text', text: input }));
      }

      direct = undefined;
      emptyFinal = true;
      stage = { stage: 'transcribing', failedStage: null, retryable: false };
      const empty = randomUUID();
      const recovered = await send('这条录音处理进度？', true, empty);
      expect(textOf(recovered)).toBe('这条录音正在转写，文字还没生成。');
      const saved = await (await storage.getStore('memory'))!.listMessages({ threadId: empty, resourceId: owner, perPage: false });
      const last = saved.messages.at(-1)!;
      expect(last.content.parts.filter(p => p.type === 'text').map(p => p.text).join('')).toBe(textOf(recovered));
      expect(last.content.metadata?.huahuoTurn).toMatchObject({ status: 'completed' });
      direct = '';
      const noReceipt = await send('普通问题', false, randomUUID());
      expect(noReceipt).toContain('"status":"incomplete"');
      expect(noReceipt).not.toContain('"status":"completed"');
    } finally { await storage.close(); }
  });

  it('keeps account statistics out of attachment questions without replacing a direct response', async () => {
    vi.resetModules();
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
    vi.stubEnv('CLIPROXY_BASE_URL', 'http://127.0.0.1:44116/v1');
    vi.stubEnv('CLIPROXY_API_KEY', 'fixture');
    vi.stubEnv('CLIPROXY_MODEL', 'fixture');
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');
    vi.stubEnv('HUOX_ACTIVITY_ENABLED', 'true');
    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const storage = new InMemoryStore({ id: 'missing-attachment' });
    const runtime = new Mastra({ agents: { huoxAgent }, gateways: { chatgptOpenAI: chatgptOpenAIGateway }, storage, logger: false });
    const owner = randomUUID(), thread = randomUUID();
    const requestContext = new RequestContext();
    applyTrustedIdentity(requestContext, readTrustedIdentity({
      'x-huahuo-user-id': owner, 'x-huahuo-session-id': randomUUID(),
      'x-huahuo-auth-method': 'bearer', 'x-trace-id': 'missing-attachment',
    }));
    const requests: Request[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request.clone());
      const body = await request.json() as ChatRequest;
      expect(body.tools?.map(tool => tool.function.name)).not.toContain('readChatMaterials');
      expect(body.tool_choice).not.toBeTypeOf('object');
      expect(body.messages.some(m => m.role === 'system' && String(m.content).includes('没有回执'))).toBe(true);
      return chatResponse(body, { role: 'assistant', content: '请提供需要检查的文件。' }, 'stop', true);
    }));
    try {
      for (const question of ['只在当前附件中统计资产数量，不要访问个人资产库。', '附件有多少条资产？',
        '这次上传的附件有几条资产？']) {
        const response = await runtime.getAgentById('huox').generate(question,
          { requestContext, memory: { thread, resource: owner } });
        expect(response.text).toBe('请提供需要检查的文件。');
      }
      expect(requests.every(request => request.url.startsWith('http://127.0.0.1:44116/'))).toBe(true);
      for (const request of requests) {
        const body = await request.json() as ChatRequest;
        expect(body.tools?.map(tool => tool.function.name) ?? []).not.toContain('getAssetActivity');
      }
      const history = await (await storage.getStore('memory'))!.listMessages({ threadId: thread, resourceId: owner, perPage: false });
      expect(history.messages.filter(m => m.role === 'assistant')).toHaveLength(3);
    } finally { await storage.close(); }
  });
  it.each([
    ['getAssetActivity', 'cliproxy'], ['analyzeAssetActivity', 'cliproxy'],
    ['getAssetActivity', 'deepseek'], ['analyzeAssetActivity', 'deepseek'],
    ['getAssetActivity', 'deepseek', undefined, true],
    ['getAssetActivity', 'deepseek', undefined, false, true],
    ['analyzeAssetActivity', 'deepseek', '帮我找出过去7天里自由创作和聊天沉淀同时有记录的日期。'],
  ])('runs %s through the scoped HuoX stream on %s and redacts the script', async (name, provider, jointQuestion?: string, encouragement = false, spread = false) => {
    vi.resetModules();
    const owner = randomUUID();
    const env = {
      APP_ENV: 'test', MODEL_PROVIDER: provider, CLIPROXY_BASE_URL: 'http://127.0.0.1:44116/v1',
      DEEPSEEK_API_KEY: 'fixture', DEEPSEEK_MODEL: 'deepseek-v4-flash',
      CLIPROXY_API_KEY: 'fixture', CLIPROXY_MODEL: 'fixture', MASTRA_MEMORY_GENERATE_TITLE: 'false',
      HUAHUO_SERVER_BASE_URL: 'http://127.0.0.1:44112', HUOX_ACTIVITY_ENABLED: 'true',
      HUOX_ACTIVITY_CODE_ENABLED: 'true', HUOX_ACTIVITY_USER_IDS: owner,
    };
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const { huahuoAuth: auth, huahuoAuthMiddleware: identity } = await import('../src/auth/mastra-auth.js');
    const { huoxPresentationMiddleware } = await import('../src/mastra/routes/huox-presentation.ts');
    const { createChatAssetReferenceMiddleware } = await import('../src/mastra/routes/chat-asset-reference.ts');
    const storage = new InMemoryStore({ id: 'huox-activity' });
    const runtime = new Mastra({
      agents: { huoxAgent }, gateways: { chatgptOpenAI: chatgptOpenAIGateway }, storage, logger: false,
      server: { auth, middleware: [identity, huoxPresentationMiddleware, createChatAssetReferenceMiddleware(huoxAgent)] },
    });
    const headers = { 'content-type': 'application/json', 'x-huahuo-user-id': owner,
      'x-huahuo-session-id': randomUUID(), 'x-huahuo-auth-method': 'bearer' };
    const requests: ChatRequest[] = [];
    const reads: Request[] = [];
    const analysis = name === 'analyzeAssetActivity';
    let fail = false;
    const code = jointQuestion
      ? '/* PRIVATE_SCRIPT */ const days = await external_readDailyCounts({}); return {dates:days.filter(d=>d.bySource.free_create>0 && d.bySource.ai_chat>0).map(d=>d.date)}'
      : '/* PRIVATE_SCRIPT */ const days = await external_readDailyCounts({}); return {dates:days.filter(d=>d.bySource.recorder_card>=3 && d.bySource.free_create===0).map(d=>d.date)}';
    const args = { days: 7, ...(analysis ? {code} : {}), ...(!analysis && { delivery: encouragement ? {kind: 'statistics_and_copy', text: '继续记录。'} : {kind: 'statistics'} }) };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.endsWith('/internal/v1/content-assets/activity')) {
        reads.push(request);
        if (fail && !analysis) return Response.json({ success: false }, { status: 503 });
        return Response.json({ success: true, traceId: 'activity-test', data: {
          timeZone: 'Asia/Shanghai', asOf: '2026-12-21T03:00:00Z', complete: true,
          fromDate: '2026-12-14', toDateExclusive: '2026-12-21',
          rows: jointQuestion ? [
            { date: '2026-12-17', assetKind: 'creative', sourceKind: 'free_create', count: 1 },
            { date: '2026-12-17', assetKind: 'creative', sourceKind: 'ai_chat', count: 2 },
          ] : spread ? [14, 15, 18, 19, 20].map(day => ({ date: '2026-12-' + day, assetKind: 'audio', sourceKind: 'recorder_card', count: 1 }))
            : [{ date: '2026-12-17', assetKind: 'audio', sourceKind: 'recorder_card', count: 5 }],
        } });
      }
      if (!request.url.startsWith(env.CLIPROXY_BASE_URL) && request.url !== 'https://api.deepseek.com/chat/completions')
        throw new Error('Unexpected request');
      const body = await request.json() as ChatRequest;
      requests.push(body);
      if (requests.length > 2 && (!fail || body.messages.at(-1)?.role === 'tool'))
        return chatResponse(body, { role: 'assistant', content: 'UNVERIFIED_TOTAL' }, 'stop');
      if (fail) return chatResponse(body, { role: 'assistant', tool_calls: [
        {id:'activity-fail', type:'function', function:{name, arguments:JSON.stringify({...args, ...(analysis && {code:'d => d.byKind.free_create > 0'})})}},
      ] }, 'tool_calls');
      if (body.messages.at(-1)?.role === 'tool') {
        const marker = JSON.stringify(body.messages.filter(m => m.role === 'system')).match(/\[\[result:[a-f0-9]+\]\]/u)?.[0];
        return chatResponse(body, { role: 'assistant', content: analysis ? '统计完成' : encouragement ? '继续记录。' : marker + '\n继续记录。' }, 'stop', !analysis);
      }
      return chatResponse(body, { role: 'assistant', tool_calls: [
        {id:'activity-1', type:'function', function:{name, arguments:JSON.stringify(args)}},
        {id:'activity-2', type:'function', function:{name:'getAssetActivity',arguments:'{"days":7,"delivery":{"kind":"statistics"}}'}},
      ] }, 'tool_calls');
    }));
    const api = await createHonoServer(runtime);
    const thread = randomUUID(), runId = randomUUID();
    try {
      if (jointQuestion) {
        const memory = (await storage.getStore('memory'))!;
        const now = new Date(Date.now() - 1000);
        await memory.saveThread({ thread: { id: thread, resourceId: owner, title: '文案', createdAt: now, updatedAt: now } });
        await memory.saveMessages({ messages: [
          { id: randomUUID(), threadId: thread, resourceId: owner, role: 'user', createdAt: now,
            content: { format: 2, parts: [{ type: 'text', text: '写获客文案' }] } },
          { id: randomUUID(), threadId: thread, resourceId: owner, role: 'assistant', createdAt: new Date(+now + 1),
            content: { format: 2, parts: [{ type: 'tool-invocation', toolInvocation: { state: 'result',
              toolName: 'agent-marketing', toolCallId: randomUUID(), args: { prompt: '写获客文案' }, result: '成稿' } }] } },
        ] });
      }
      const response = await api.request('/api/agents/huox/stream', { method: 'POST', headers,
        body: JSON.stringify({ runId, memory: { thread }, messages: [{ id: runId, role: 'user',
          content: jointQuestion ?? (analysis ? '过去7天哪些天录音卡新增至少3条但没有自由创作？' : '我过去7天新增多少条录音卡资产？' + (encouragement ? '另外鼓励我继续记录。' : '')) }] }) });
      const live = await response.text();
      expect(response.status).toBe(200);
      if (jointQuestion) {
        const system = requests[0]?.messages.filter(message => message.role === 'system').map(message => message.content).join(' ');
        expect(system).toContain('d.bySource');
        expect(requests.flatMap(req => req.messages.filter(m => m.role === 'system').map(m => m.content)).join(' '))
          .not.toContain('上一轮实际委派');
      }
      expect(requests[0]?.tools?.map(tool => tool.function.name)).toContain(name);
      expect(requests[0]?.tool_choice).toBe('auto');
      expect(JSON.stringify(requests[0]?.messages.at(-1))).not.toContain('先调用');
      expect(requests[1]?.tools?.map(tool => tool.function.name)).not.toContain(name);
      expect(reads).toHaveLength(1);
      expect(reads[0]!.headers.get('x-huahuo-user-id')).toBe(owner);
      expect(await reads[0]!.json()).toEqual({days:7});
      expect(JSON.stringify(requests[1]?.messages.at(-2))).toContain(analysis ? '2026-12-17' : '录音卡 5 条');
      const replay = await api.request('/api/agents/huox/observe', { method: 'POST', headers,
        body: JSON.stringify({ runId }), signal: AbortSignal.timeout(3000) });
      const saved = await api.request('/api/memory/threads/' + thread + '/messages?agentId=huox', { headers });
      expect(replay.status).toBe(200);
      expect(saved.status).toBe(200);
      const persisted = await storage.getStore('memory');
      const history = await persisted!.listMessages({ threadId: thread, resourceId: owner, perPage: false });
      for (const value of [live, await replay.text(), await saved.text(), JSON.stringify(history)]) {
        expect(value).toContain(name);
        if (analysis) {
          expect(value).toContain('2026-12-17');
          expect(value).toContain(jointQuestion ? '自由创作 1 条，聊天沉淀 2 条' : '录音卡 5 条');
        } else {
          expect(value).toContain('录音卡 5 条');
          const text = value.startsWith('data:') ? value.split('\n').filter(line => line.startsWith('data: {'))
            .map(line => JSON.parse(line.slice(6))).filter(part => part.type === 'text-delta')
            .map(part => part.payload.text).join('') : value;
          expect(text.includes('继续记录。')).toBe(encouragement);
          expect(text).toContain(`录音卡 5 条（有新增的创建日 ${spread ? 5 : 1} 天）`);
          if (spread) expect(text).toContain('日期差最短 1 天、最长 3 天');
          else expect(text).toContain('创建日期为 2026-12-17');
          expect(value).not.toContain('[[result:');
        }
        expect(value).not.toContain('PRIVATE_SCRIPT');
        expect(value).not.toContain('external_readDailyCounts');
        expect(value).not.toContain('bySource');
        expect(value).not.toContain('byKind');
      }
      fail = true;
      const failedThread = randomUUID();
      const failed = await api.request('/api/agents/huox/stream', { method: 'POST', headers,
        body: JSON.stringify({ runId: randomUUID(), memory: { thread: failedThread },
          messages: [{ id: randomUUID(), role: 'user',
            content: analysis ? '过去7天哪些天有自由创作？' : '我过去7天新增多少条录音卡资产？' }] }) });
      const failure = await failed.text();
      expect(failure).not.toContain('UNVERIFIED_TOTAL');
      expect(failure).toContain(analysis ? '日期筛选失败' : '统计未完成');
      const failedHistory = await persisted!.listMessages({ threadId: failedThread, resourceId: owner, perPage: false });
      expect(JSON.stringify(failedHistory)).not.toContain('UNVERIFIED_TOTAL');
      expect(reads).toHaveLength(2);
    } finally { await storage.close(); }
  });
  it('records the App parent thread after native persistence and retries the same saved message', async () => {
    vi.resetModules();
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
    vi.stubEnv('CLIPROXY_BASE_URL', 'http://127.0.0.1:44116/v1');
    vi.stubEnv('CLIPROXY_API_KEY', 'fixture');
    vi.stubEnv('CLIPROXY_MODEL', 'fixture');
    vi.stubEnv('HUAHUO_SERVER_BASE_URL', 'http://127.0.0.1:44112');
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');
    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const { creativeAgents } = await import('../src/mastra/agents/creative-agents.ts');
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const { huahuoAuth: auth, huahuoAuthMiddleware: identity } = await import('../src/auth/mastra-auth.js');
    const { huoxPresentationMiddleware } = await import('../src/mastra/routes/huox-presentation.ts');
    const { huoxConversationMiddleware } = await import('../src/mastra/huox-conversation-record.ts');
    const storage = await chatFixtureStorage('conversation-list');
    const runtime = new Mastra({
      agents: { huoxAgent, ...creativeAgents }, gateways: { chatgptOpenAI: chatgptOpenAIGateway },
      storage, logger: false, server: { auth, middleware: [identity, huoxPresentationMiddleware, huoxConversationMiddleware] },
    });
    const owner = randomUUID(), thread = randomUUID();
    const headers = {
      'content-type': 'application/json', 'x-huahuo-user-id': owner,
      'x-huahuo-session-id': randomUUID(), 'x-huahuo-auth-method': 'bearer',
    };
    const notifications: import('../src/server/chat-conversation-client.js').ConversationRecord[] = [];
    const summaryRequests: ChatRequest[] = [];
    const persistedAtNotification: Array<{ messageId?: string; role?: string; owner?: string; thread?: string; messageAt?: string; caller?: string | null }> = [];
    const sent: Array<{ id: string; text: string }> = [];
    let modelCalls = 0;
    const nativeStorage = await storage.getStore('memory');
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url === 'http://127.0.0.1:44112/internal/v1/chat/conversations/record') {
        const body = await request.json() as typeof notifications[number];
        notifications.push(body);
        const saved = (await nativeStorage?.listMessagesById({messageIds: [sent.at(-1)!.id]}))?.messages[0];
        persistedAtNotification.push({
          messageId: saved?.id, role: saved?.role, owner: saved?.resourceId,
          thread: saved?.threadId, messageAt: saved?.createdAt.toISOString(),
          caller: request.headers.get('x-huahuo-user-id'),
        });
        if (notifications.length === 1) return Response.json({ success: false,
          error: { code: 'SERVER_UNAVAILABLE', retryable: true }, traceId: 'conversation-list' }, { status: 503 });
        return Response.json({ success: true, data: { conversationId: thread }, traceId: 'conversation-list' });
      }
      expect(request.url).toBe('http://127.0.0.1:44116/v1/chat/completions');
      const body = await request.json() as ChatRequest;
      if (body.messages.some(message => message.role === 'system' &&
        String(message.content).includes('Generate a user-visible conversation summary'))) {
        summaryRequests.push(body);
        expect(body.tools ?? []).toHaveLength(0);
        return chatResponse(body, { role: 'assistant', content: '累计对话摘要' + summaryRequests.length }, 'stop');
      }
      return chatResponse(body, { role: 'assistant', content: '回复' + ++modelCalls }, 'stop');
    }));
    try {
      const api = await createHonoServer(runtime);
      const send = async (text: string, first: boolean) => {
        const id = randomUUID();
        sent.push({ id, text });
        const response = await api.request('/api/agents/huox/stream', { method: 'POST', headers,
          body: JSON.stringify({ runId: id, memory: { thread }, messages: [
            first ? { id, role: 'user', parts: [{ type:'text', text }] } : { id, role: 'user', content: text },
          ] }) });
        const wire = await response.text();
        expect(response.status, wire).toBe(200);
        expect(wire).toContain('回复' + sent.length);
      };
      await send('所选能力：一般交流\n第一轮测试', true);
      await vi.waitFor(() => expect(notifications).toHaveLength(3));
      expect(notifications[0]).toEqual(notifications[1]);
      expect(notifications[0].title).toBe('第一轮测试');
      expect(notifications[0].searchMessages).toEqual([
        { messageId: sent[0].id, role: 'user', text: '第一轮测试', createdAt: notifications[0].messageAt },
        { messageId: expect.any(String), role: 'assistant', text: '回复1', createdAt: expect.any(String) },
      ]);
      expect(notifications[2]).toEqual({ ...notifications[0], searchMessages: undefined, summary: '累计对话摘要1' });
      expect(JSON.stringify(summaryRequests[0])).toContain('回复1');
      expect((await nativeStorage!.getThreadById({ threadId: thread }))?.title).toBe('第一轮测试');
      await nativeStorage!.updateThread({ id: thread, title: '手动命名' });
      await new Promise(resolve => setTimeout(resolve, 10));
      await send('第二轮测试', false);
      expect((await nativeStorage!.getThreadById({ threadId: thread }))?.title).toBe('手动命名');
      expect(modelCalls).toBe(2);
      await vi.waitFor(() => expect(notifications).toHaveLength(5));
      expect(notifications[3].title).toBe('第一轮测试');
      expect(Date.parse(notifications[3].messageAt)).toBeGreaterThan(Date.parse(notifications[0].messageAt));
      expect(notifications[3].searchMessages?.map(message => message.text)).toEqual(['第二轮测试', '回复2']);
      expect(notifications[4]).toEqual({ ...notifications[3], searchMessages: undefined, summary: '累计对话摘要2' });
      for (const text of ['第一轮测试', '第二轮测试', '回复1', '回复2']) {
        expect(JSON.stringify(summaryRequests[1])).toContain(text);
      }
      expect(notifications.every(item => item.conversationId === thread)).toBe(true);
      expect(persistedAtNotification).toEqual(notifications.map((item, index) => ({
        messageId: sent[index >= 3 ? 1 : 0].id, role: 'user', owner, thread,
        messageAt: item.messageAt, caller: owner,
      })));
      const history = await api.request('/api/memory/threads/' + thread + '/messages?agentId=huox', { headers });
      const stored = await history.json() as { messages: Array<{role: string; content: unknown}> };
      expect(history.status).toBe(200);
      expect(stored.messages.map(message => message.role).sort()).toEqual(['assistant', 'assistant', 'user', 'user']);
      for (const value of ['第一轮测试', '第二轮测试', '回复1', '回复2']) expect(JSON.stringify(stored)).toContain(value);

      const untracked = await api.request('/api/agents/huox/stream', { method: 'POST', headers,
        body: JSON.stringify({ memory: { thread: randomUUID(), resource: owner },
          messages: [{ role: 'user', content: '仅供模型使用的附件描述' }] }) });
      expect(untracked.status, await untracked.text()).toBe(200);
      expect(notifications).toHaveLength(5);
      expect(summaryRequests).toHaveLength(2);
    } finally {
      if ('close' in storage) await storage.close();
    }
  });

  it('reports specialist delivery and steps in live, observed and saved HuoX replies', async () => {
    vi.resetModules();
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
    vi.stubEnv('CLIPROXY_BASE_URL', 'http://127.0.0.1:44116/v1');
    vi.stubEnv('CLIPROXY_API_KEY', 'fixture');
    vi.stubEnv('CLIPROXY_MODEL', 'fixture');
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');
    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const { creativeAgents } = await import('../src/mastra/agents/creative-agents.ts');
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const { huahuoAuth: auth, huahuoAuthMiddleware: identity } = await import('../src/auth/mastra-auth.js');
    const { huoxPresentationMiddleware } = await import('../src/mastra/routes/huox-presentation.ts');
    const storage = new InMemoryStore({ id: 'huox-delivery' });
    const runtime = new Mastra({
      agents: { huoxAgent, ...creativeAgents }, gateways: { chatgptOpenAI: chatgptOpenAIGateway },
      storage, logger: false, server: { auth, middleware: [identity, huoxPresentationMiddleware] },
    });
    const headers = {
      'content-type': 'application/json', 'x-huahuo-user-id': randomUUID(),
      'x-huahuo-session-id': randomUUID(), 'x-huahuo-auth-method': 'bearer',
    };
    let callNumber = 0;
    const call = (name: string, args: object) => ({ reason: 'tool_calls', message: {
      role: 'assistant', tool_calls: [{ id: 'call-' + ++callNumber, type: 'function' as const,
        function: { name, arguments: JSON.stringify(args) } }],
    } });
    const say = (content: string, reason = 'stop') => ({ reason, message: { role: 'assistant', content } });
    const delegate = (direct: boolean) => call('agent-marketing', { prompt: 'INTERNAL_HANDOFF',
      remainingTasks: direct ? [] : ['审稿'] });
    let actions: Array<{ reason: string; message: ChatMessage }> = [];
    const requests: ChatRequest[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.url).toBe('http://127.0.0.1:44116/v1/chat/completions');
      const body = await request.json() as ChatRequest;
      requests.push(body);
      const action = actions.shift();
      if (!action) throw new Error('Unexpected model call');
      if (action.reason === 'reject') return new Response('fixture rejection', { status: 400 });
      return chatResponse(body, action.message, action.reason);
    }));
    const frames = (wire: string) => wire.split('\n').filter(line => line.startsWith('data: {'))
      .map(line => JSON.parse(line.slice(6)) as ChunkType);
    try {
      const api = await createHonoServer(runtime);
      const cases = [
        { status: 'completed', child: say('CHILD_NORMAL'), parent: say('最终回复'), step: true },
        { status: 'partial', child: say('CHILD_PART', 'length'), parent: say('收到部分稿') },
        { status: 'incomplete', child: say(''), parent: say('未交付正文') },
        { status: 'incomplete', child: say('提前停止', 'content_filter'), parent: say('未完成') },
        { status: 'failed', child: say('', 'reject'), parent: say('执行失败') },
        { status: 'failed', child: say('', 'reject'), parent: say('执行失败'), step: true },
        { status: 'completed', child: say('CHILD_NORMAL'), parent: say('主回复部分稿', 'length') },
        { status: 'completed', child: say('CHILD_NORMAL'), parent: say('') },
      ];
      for (const [index, scenario] of cases.entries()) {
        const thread = randomUUID(), runId = randomUUID();
        actions = [delegate(scenario.status !== 'completed'), ...(scenario.step ? [call('skill', { name: 'an-marketing' }),
          call('skill_read', { skillName: 'an-marketing', path: 'references/student-dialogue.md' })] : []),
          scenario.child, scenario.parent];
        const streamed = await api.request('/api/agents/huox/stream', { method: 'POST', headers,
          body: JSON.stringify({ runId, memory: { thread }, messages: [{ id: runId, role: 'user', content: '写文案' }] }) });
        expect(streamed.status).toBe(200);
        const live = await streamed.text();
        expect(actions, 'model plan ' + index).toHaveLength(0);
        const replay = await api.request('/api/agents/huox/observe', { method: 'POST', headers,
          body: JSON.stringify({ runId }), signal: AbortSignal.timeout(3000) });
        const observed = await replay.text();
        expect(replay.status).toBe(200);
        const saved = await api.request('/api/memory/threads/' + thread + '/messages?agentId=huox', { headers });
        const history = await saved.json();
        expect(saved.status).toBe(200);
        const assistant = history.messages.find((message: { role: string }) => message.role === 'assistant');
        const part = assistant.content.parts.find((item: { type: string }) => item.type === 'tool-invocation');
        const turnTiming = assistant.content.metadata.huahuoTurn;
        expect(turnTiming).toMatchObject({ runId, inputMessageId: runId,
          status: scenario.parent.reason === 'length' ? 'partial' : scenario.parent.message.content ? 'completed' : 'incomplete',
          durationMs: expect.any(Number), startedAt: expect.any(String), finishedAt: expect.any(String) });
        const callTiming = assistant.content.metadata.huahuoAgentCalls.find((call: {toolCallId:string}) =>
          call.toolCallId === part.toolInvocation.toolCallId);
        expect(callTiming).toMatchObject({ runId, agentId: 'marketing', durationMs: expect.any(Number) });
        expect(callTiming.durationMs).toBeGreaterThanOrEqual(0);
        expect(Date.parse(callTiming.finishedAt) - Date.parse(callTiming.startedAt)).toBe(callTiming.durationMs);
        for (const wire of [live, observed]) {
          const chunks = frames(wire);
          expect(chunks).toContainEqual(expect.objectContaining({ type: 'data-huahuo-turn', data: turnTiming }));
          expect(chunks).toContainEqual(expect.objectContaining({ type: 'data-huahuo-agent-call', data: callTiming }));
          if (scenario.status === 'failed') {
            expect(chunks).toContainEqual(expect.objectContaining({ type: 'tool-error',
              payload: expect.objectContaining({ toolName: 'agent-marketing' }) }));
          } else {
            expect(chunks).toContainEqual(expect.objectContaining({ type: 'tool-result',
              payload: expect.objectContaining({ toolName: 'agent-marketing',
                result: expect.objectContaining({ deliveryStatus: scenario.status }) }) }));
          }
          if (scenario.step) {
            const childSteps = chunks.filter(chunk => chunk.type === 'tool-output')
              .map(chunk => chunk.payload.output);
            const childEvents = childSteps.map(step => [step.type, step.payload?.toolName]);
            expect(childEvents).toEqual([['tool-call', 'skill'], ['tool-result', 'skill'],
              ['tool-call', 'skill_read'], ['tool-result', 'skill_read']]);
            for (const step of childSteps) {
              expect(step.payload).toMatchObject({ skillNameZh: '引流获客视频全流程' });
            }
            expect(wire).not.toContain('INTERNAL_HANDOFF');
            expect(wire).not.toContain('references/student-dialogue.md');
          }
        }
        if (scenario.status === 'failed') expect(part.toolInvocation.state).toBe('output-error');
        else expect(part.toolInvocation.result.deliveryStatus).toBe(scenario.status);
        if (scenario.status !== 'completed') {
          expect(JSON.stringify(requests.at(-1)?.messages)).not.toContain('[[draft:');
        }
        expect(assistant.content.metadata.huahuoFinishReason).toBe(scenario.parent.message.content ? scenario.parent.reason : 'incomplete');
        if (!scenario.parent.message.content) {
          for (const wire of [live, observed]) {
            const text = frames(wire).filter(c => c.type === 'text-delta').map(c => c.payload.text).join('');
            expect(text).toBe('本轮没有生成完整答复，请重试。');
            expect(assistant.content.parts).toContainEqual(expect.objectContaining({ type: 'text', text }));
          }
        }
        if (scenario.step) {
          expect(part.toolInvocation.result.subAgentToolResults.map((step: { toolName: string }) => step.toolName))
            .toEqual(['skill', 'skill_read']);
          expect(part.toolInvocation.result.subAgentToolResults).toEqual([
            expect.objectContaining({ args: { name: 'an-marketing' }, skillNameZh: '引流获客视频全流程' }),
            expect.objectContaining({ args: { skillName: 'an-marketing' }, skillNameZh: '引流获客视频全流程' }),
          ]);
          expect(JSON.stringify(requests.at(-1))).toContain(scenario.status === 'failed' ? '专业任务执行失败' : 'CHILD_NORMAL');
          expect(JSON.stringify(history)).not.toContain('INTERNAL_HANDOFF');
          expect(JSON.stringify(history)).not.toContain('references/student-dialogue.md');
          expect(JSON.stringify(requests)).not.toContain('skillNameZh');
          const memory = await storage.getStore('memory');
          const original = await memory!.listMessages({ threadId: thread });
          expect(JSON.stringify(original)).not.toContain('skillNameZh');
        }
      }
    } finally {
      await runtime.shutdown();
    }
  });

  it('delivers completed drafts in the requested order, passes dependencies, and preserves the native transcript', async () => {
    vi.resetModules();
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
    vi.stubEnv('CLIPROXY_BASE_URL', 'http://127.0.0.1:44116/v1');
    vi.stubEnv('CLIPROXY_API_KEY', 'fixture');
    vi.stubEnv('CLIPROXY_MODEL', 'fixture');
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');
    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const { creativeAgents } = await import('../src/mastra/agents/creative-agents.ts');
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const { huahuoAuth: auth, huahuoAuthMiddleware: identity } = await import('../src/auth/mastra-auth.js');
    const { huoxPresentationMiddleware } = await import('../src/mastra/routes/huox-presentation.ts');
    const storage = await chatFixtureStorage('draft-delivery');
    const runtime = new Mastra({
      agents: { huoxAgent, ...creativeAgents }, gateways: { chatgptOpenAI: chatgptOpenAIGateway },
      storage, logger: false, server: { auth, middleware: [identity, huoxPresentationMiddleware] },
    });
    const owner = randomUUID(), thread = randomUUID();
    const headers = {
      'content-type': 'application/json', 'x-huahuo-user-id': owner,
      'x-huahuo-session-id': randomUUID(), 'x-huahuo-auth-method': 'bearer',
    };
    const ip = '## 人设原稿\n\n靠一杯咖啡与邻居相识。\n\n候选 A｜雨天故事';
    const marketing = '## 口播原稿\n\n| 镜头 | 口播 |\n| --- | --- |\n| 1 | 留住这个早晨 ☕ |\n\n“来坐坐。”';
    const privateDraft = 'PRIVATE_INQUIRY_DRAFT';
    const literalDraft = '【成稿】\n\n示例里的文字是 [[draft:0123456789abcdef]]，请原样保留。\n\n我把伞递还给她。';
    const handoffs: string[] = [];
    const plan = (refs: string[], direct = false) => ({ role: 'assistant', tool_calls: refs.map(name => ({
      id: randomUUID(), type: 'function' as const, function: { name, arguments: JSON.stringify({
        prompt: '完成本轮任务', remainingTasks: direct ? [] : ['审稿'],
      }) },
    })) });
    const requests: ChatRequest[] = [];
    let privateChildCalls = 0;
    let ordinaryChildCalls = 0;
    let previousMarker = '';
    const reference = /\[\[draft:[a-f0-9]{16}\]\]/u;
    const say = (body: ChatRequest, content: string) => chatResponse(body, { role: 'assistant', content }, 'stop', true);
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.url).toBe('http://127.0.0.1:44116/v1/chat/completions');
      const body = await request.json() as ChatRequest;
      requests.push(body);
      const system = body.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
      const current = body.messages.map(message => message.role).lastIndexOf('user');
      const content = body.messages[current]?.content;
      const userText = Array.isArray(content) ? content.map(part => part.text).join('') : String(content);
      if (system.includes('你是花火的IP 人设')) {
        await new Promise(resolve => setTimeout(resolve, 15));
        return say(body, ip);
      }
      if (system.includes('你是花火的获客引流')) {
        handoffs.push(userText);
        ordinaryChildCalls++;
        expect(userText).not.toContain('remainingTasks');
        if (userText.includes('原样保留标签')) return say(body, literalDraft);
        if (userText.includes('依据前序成稿')) expect(userText).toContain(ip);
        expect(userText).not.toContain(privateDraft);
        return say(body, marketing);
      }
      if (system.includes('你是花火的个人课题探索')) {
        privateChildCalls++;
        return say(body, privateDraft);
      }
      const results = body.messages.slice(current + 1).filter(message => message.role === 'tool')
        .map(message => String(message.content));
      const markerFor = (text: string) => {
        const result = results.find(value => value.includes(text));
        const marker = result?.match(reference)?.[0];
        expect(marker, 'completed draft reference').toBeDefined();
        return marker!;
      };
      if (userText.includes('原样保留标签')) {
        if (results.length) return say(body, '【成稿】');
        return chatResponse(body, { role: 'assistant', tool_calls: [{
          id: randomUUID(), type: 'function', function: { name: 'agent-marketing',
            arguments: JSON.stringify({ remainingTasks: [], prompt: '原样保留标签和全文' }) },
        }] }, 'tool_calls');
      }
      if (userText.includes('独立复核')) {
        if (!results.length) return chatResponse(body, plan(['agent-marketing']), 'tool_calls');
        return say(body, markerFor(marketing) + '\n复核完成。');
      }
      if (userText.includes('测交付')) {
        if (!results.length) return chatResponse(body, plan(['agent-marketing'], userText.includes('直出')), 'tool_calls');
        if (userText.includes('核算')) return say(body, markerFor(marketing) + '\n核算结果：185');
        if (userText.includes('requestTaskInput')) {
          if (results.length === 1) return chatResponse(body, { role: 'assistant', tool_calls: [{
            id: randomUUID(), type: 'function', function: { name: 'requestTaskInput', arguments: '{"task":"把英文翻译成日语"}' },
          }] }, 'tool_calls');
          return say(body, markerFor(marketing) + '\n请发英文。');
        }
        if (userText.includes('重复前缀')) return say(body, markerFor(marketing).replace('draft:', 'draft:draft:'));
        return say(body, userText.includes('主改') ? '主编另存的版本' : markerFor(marketing));
      }
      if (userText.includes('两份原样交付并附一句综合')) {
        if (!results.length) return chatResponse(body, plan(['agent-personal-ip', 'agent-marketing'], true), 'tool_calls');
        previousMarker = markerFor(ip);
        return say(body, previousMarker + '\n\n' + markerFor(marketing) + '\n\n综合：适合先拍第一个镜头。');
      }
      if (userText.includes('先定人设再完成口播，只交脚本')) {
        if (!results.length) return chatResponse(body, plan(['agent-personal-ip']), 'tool_calls');
        if (results.length === 1) return chatResponse(body, { role: 'assistant', tool_calls: [{
          id: randomUUID(), type: 'function', function: { name: 'agent-marketing',
            arguments: JSON.stringify({ prompt: '依据前序成稿 ' + markerFor(ip) + ' 完成口播。' }) },
        }] }, 'tool_calls');
        return say(body, markerFor(marketing));
      }
      if (userText.includes('询问个人课题并尝试跨任务引用')) {
        // A sole inquiry is delivered immediately. A mixed turn still must
        // reject a reference from the private task to the other specialist.
        if (!results.length) return chatResponse(body, plan(['agent-personal-inquiry', 'agent-personal-ip']), 'tool_calls');
        if (results.length === 2) return chatResponse(body, { role: 'assistant', tool_calls: [{
          id: randomUUID(), type: 'function', function: { name: 'agent-marketing',
            arguments: JSON.stringify({ prompt: '依据前序成稿 ' + markerFor(privateDraft) + ' 完成口播。' }) },
        }] }, 'tool_calls');
        return say(body, '该成果仅限个人课题。');
      }
      if (userText.includes('比一比两份稿件')) {
        const earlier = body.messages.slice(0, current);
        expect(earlier.some(message => message.role === 'assistant' && String(message.content).includes(marketing))).toBe(true);
        expect(earlier.some(message => message.role === 'assistant' && String(message.content).includes('综合：适合先拍第一个镜头'))).toBe(true);
        const earlierToolText = earlier.filter(message => message.role === 'tool').map(message => String(message.content)).join('\n');
        expect(earlierToolText).not.toContain(ip);
        expect(earlierToolText).not.toContain(marketing);
        expect(earlierToolText).toContain('工具结果已在本轮后续助手回复中原样呈现');
        expect(JSON.stringify(body.messages)).not.toContain(previousMarker);
        return say(body, '我的判断是第二份。');
      }
      if (userText.includes('继续')) {
        if (!results.length) {
          expect(body.tool_choice).toEqual({ type: 'function', function: { name: 'agent-marketing' } });
          expect(body.messages.slice(0, current).filter(message => message.role === 'tool')
            .some(message => String(message.content).includes(ip))).toBe(true);
          return chatResponse(body, plan(['agent-marketing']), 'tool_calls');
        }
        return say(body, markerFor(marketing));
      }
      if (userText.includes('测试旧成稿标记')) {
        if (!results.length) return chatResponse(body, plan(['agent-marketing']), 'tool_calls');
        return say(body, previousMarker);
      }
      if (userText.includes('交接旧成稿标记')) {
        if (!results.length) return chatResponse(body, { role: 'assistant', tool_calls: [{
          id: randomUUID(), type: 'function', function: { name: 'agent-marketing',
            arguments: JSON.stringify({ prompt: '依据前序成稿 ' + previousMarker }) },
        }] }, 'tool_calls');
        return say(body, '请明确历史原稿。');
      }
      throw new Error('Unexpected fixture model call: ' + userText);
    }));
    const frames = (wire: string) => wire.split('\n').filter(line => line.startsWith('data: {'))
      .map(line => JSON.parse(line.slice(6)) as ChunkType);
    const visible = (wire: string) => frames(wire).filter(frame => frame.type === 'text-delta')
      .map(frame => frame.payload.text).join('');
    try {
      const api = await createHonoServer(runtime);
      const send = async (thread: string, content: string) => {
        const runId = randomUUID();
        const response = await api.request('/api/agents/huox/stream', { method: 'POST', headers,
          body: JSON.stringify({ runId, memory: { thread }, messages: [{ id: runId, role: 'user', content }],
            modelSettings: { maxRetries: 0 } }) });
        const wire = await response.text();
        expect(response.status, wire).toBe(200);
        expect(frames(wire).filter(frame => frame.type === 'finish').at(-1)?.payload.stepResult.reason).toBe('stop');
        return { runId, wire };
      };
      const parallel = await send(thread, '两份原样交付并附一句综合');
      const expected = ip + '\n\n' + marketing + '\n\n综合：适合先拍第一个镜头。';
      expect(requests).toHaveLength(4);
      expect(visible(parallel.wire)).toBe(expected);
      const replay = await api.request('/api/agents/huox/observe', { method: 'POST', headers,
        body: JSON.stringify({ runId: parallel.runId }), signal: AbortSignal.timeout(3000) });
      expect(visible(await replay.text())).toBe(expected);
      const history = await api.request('/api/memory/threads/' + thread + '/messages?agentId=huox', { headers });
      const saved = await history.json();
      const assistant = saved.messages.find((message: { role: string }) => message.role === 'assistant');
      const timings = assistant.content.metadata.huahuoAgentCalls;
      expect(timings).toHaveLength(2);
      expect(new Set(timings.map((call: { toolCallId: string }) => call.toolCallId)).size).toBe(2);
      expect(timings.map((call: { agentId: string }) => call.agentId).sort()).toEqual(['marketing', 'personal-ip']);
      for (const call of timings) {
        expect(frames(parallel.wire)).toContainEqual(expect.objectContaining({ type: 'data-huahuo-agent-call', data: call }));
        expect(call.status).toBe('completed');
        expect(Date.parse(call.startedAt)).toBeGreaterThanOrEqual(Date.parse(assistant.content.metadata.huahuoTurn.startedAt));
        expect(Date.parse(call.finishedAt)).toBeLessThanOrEqual(Date.parse(assistant.content.metadata.huahuoTurn.finishedAt));
      }
      expect(assistant.content.parts.filter((part: { type: string }) => part.type === 'text')
        .map((part: { text: string }) => part.text).join('')).toBe(expected);
      expect(JSON.stringify(saved)).not.toContain(previousMarker);
      expect(visible((await send(thread, '比一比两份稿件')).wire)).toBe('我的判断是第二份。');
      const sequentialThread = randomUUID();
      const sequential = await send(sequentialThread, '先定人设再完成口播，只交脚本');
      expect(visible(sequential.wire)).toBe(marketing);
      expect(visible((await send(sequentialThread, '继续')).wire)).toBe(marketing);
      const edits = randomUUID();
      const revise = async (text: string) => visible((await send(edits, '所选能力：获客引流\n测交付 ' + text)).wire);
      const beforeDirect = requests.length;
      const direct = await send(edits, '所选能力：获客引流\n测交付 直出');
      expect(requests).toHaveLength(beforeDirect + 2);
      const parameters = requests[beforeDirect]!.tools?.find(tool => tool.function.name === 'agent-marketing')?.function.parameters;
      expect(Object.keys(parameters!.properties).sort()).toEqual(['prompt', 'remainingTasks']);
      expect(parameters!.required.sort()).toEqual(['prompt', 'remainingTasks']);
      expect(parameters!.properties.remainingTasks).toMatchObject({ type: 'array', items: { type: 'string' } });
      expect(visible(direct.wire)).toBe(marketing);
      expect(frames(direct.wire).find(frame => frame.type === 'finish')?.payload.output.usage.totalTokens).toBe(15);
      const observed = await api.request('/api/agents/huox/observe', { method: 'POST', headers,
        body: JSON.stringify({ runId: direct.runId }), signal: AbortSignal.timeout(3000) });
      expect(visible(await observed.text())).toBe(marketing);
      const directHistory = await api.request('/api/memory/threads/' + edits + '/messages?agentId=huox', { headers });
      const author = (await directHistory.json()).messages.find((message: { role: string }) => message.role === 'assistant');
      expect(author.content.metadata).toMatchObject({ huahuoDraftWriter: 'agent-marketing', huahuoFinishReason: 'stop',
        huahuoAgentCalls: [{ status: 'completed' }] });
      expect(author.content.parts.filter((part: { type: string }) => part.type === 'text')
        .map((part: { text: string }) => part.text).join('')).toBe(marketing);
      expect(JSON.stringify(author)).not.toContain('remainingTasks');
      const literalThread = randomUUID();
      const beforeLiteral = requests.length;
      const literal = await send(literalThread, '原样保留标签和完整正文');
      expect(requests).toHaveLength(beforeLiteral + 2);
      expect(visible(literal.wire)).toBe(literalDraft);
      const literalHistory = await api.request('/api/memory/threads/' + literalThread + '/messages?agentId=huox', { headers });
      const reply = (await literalHistory.json()).messages.find((message: { role: string }) => message.role === 'assistant');
      expect(reply.content.parts.filter((part: { type: string }) => part.type === 'text')
        .map((part: { text: string }) => part.text).join('')).toBe(literalDraft);
      const check = await send(literalThread, '这次交稿后还需独立复核');
      expect(requests).toHaveLength(beforeLiteral + 5);
      expect(visible(check.wire)).toBe(marketing + '\n复核完成。');
      const withFollowUp = await send(randomUUID(), '所选能力：获客引流\n测交付 直出后主 Agent 单独核算 128 加 57');
      expect(visible(withFollowUp.wire)).toBe(marketing + '\n核算结果：185');
      const withTool = await send(randomUUID(), '测交付 直出后调用 requestTaskInput 记录翻译任务');
      expect(frames(withTool.wire).some(part => part.type === 'tool-result' && part.payload.toolName === 'requestTaskInput')).toBe(true);
      expect(visible(withTool.wire)).toBe(marketing + '\n请发英文。');
      expect(await revise('主改')).toBe('主编另存的版本');
      expect(handoffs.at(-1)).toBe('完成本轮任务');
      expect(await revise('续写')).toBe(marketing);
      expect(handoffs.at(-1)).toContain('主编另存的版本');
      expect(handoffs.at(-1)).not.toContain('留住这个早晨');
      await revise('下一稿');
      expect(handoffs.at(-1)).toBe('完成本轮任务');
      await revise('逐字恢复第2轮全文');
      expect(handoffs.at(-1)).toContain('第2轮用户收到的原文');
      expect(handoffs.at(-1)).toContain('主编另存的版本');
      await revise('下一稿');
      expect(handoffs.at(-1)).toBe('完成本轮任务');
      expect(JSON.stringify(requests.at(-2)?.messages).match(/主编另存的版本/gu)).toHaveLength(1);
      expect(await revise('重复前缀')).toBe(marketing);
      const beforePrivate = ordinaryChildCalls;
      const privateTask = await send(randomUUID(), '询问个人课题并尝试跨任务引用');
      expect(privateChildCalls).toBe(1);
      expect(ordinaryChildCalls).toBe(beforePrivate);
      expect(visible(privateTask.wire)).toBe('该成果仅限个人课题。');
      expect(visible((await send(randomUUID(), '测试旧成稿标记')).wire)).toBe('（未找到本轮成稿。）');
      const beforeStale = ordinaryChildCalls;
      expect(visible((await send(randomUUID(), '交接旧成稿标记')).wire)).toBe('请明确历史原稿。');
      expect(ordinaryChildCalls).toBe(beforeStale);

      const requestContext = new RequestContext();
      applyTrustedIdentity(requestContext, readTrustedIdentity(headers));
      const generated = await huoxAgent.generate('先定人设再完成口播，只交脚本', {
        requestContext, memory: { thread: randomUUID(), resource: owner }, modelSettings: { maxRetries: 0 },
      });
      expect(generated.text).toBe(marketing);
      const beforeGenerate = requests.length;
      const single = await huoxAgent.generate('测交付 直出', {
        requestContext, memory: { thread: randomUUID(), resource: owner }, modelSettings: { maxRetries: 0 },
      });
      expect(requests).toHaveLength(beforeGenerate + 2);
      expect(single.text).toBe(marketing);
    } finally {
      await runtime.shutdown();
      if ('close' in storage) await storage.close();
    }
  });

  it.each(['deepseek', 'cliproxy'])('routes App specialist selections and real follow-ups through the native tools (%s)', async provider => {
    vi.resetModules();
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', provider);
    vi.stubEnv('DEEPSEEK_MODEL', 'deepseek-v4-flash');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture');
    vi.stubEnv('CLIPROXY_BASE_URL', 'http://127.0.0.1:44116/v1');
    vi.stubEnv('CLIPROXY_API_KEY', 'fixture');
    vi.stubEnv('CLIPROXY_MODEL', 'fixture');
    vi.stubEnv('HUAHUO_SERVER_BASE_URL', 'http://127.0.0.1:44112');
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');
    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const { creativeAgents } = await import('../src/mastra/agents/creative-agents.ts');
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const { huahuoAuth: auth, huahuoAuthMiddleware: identity } = await import('../src/auth/mastra-auth.js');
    const { huoxPresentationMiddleware } = await import('../src/mastra/routes/huox-presentation.ts');
    const { createChatAssetReferenceMiddleware } = await import('../src/mastra/routes/chat-asset-reference.ts');

    const labels = {
      'IP 人设': 'personal-ip', '获客引流': 'marketing', 'Vlog 设计': 'vlog-design', '专项处理': 'creative-refinement',
      '视频分析': 'video-analysis', '选题与内容来源': 'content-sources', '选题日报': 'topic-recommendation',
      '语言风格': 'language-style', '个人课题探索': 'personal-inquiry',
    };
    const allSpecialists = Object.values(labels).map(id => 'agent-' + id).sort();
    const storage = await chatFixtureStorage('app-specialist-routing');
    const runtime = new Mastra({
      agents: { huoxAgent, ...creativeAgents }, gateways: { chatgptOpenAI: chatgptOpenAIGateway },
      storage, logger: false,
      server: { auth, middleware: [identity, huoxPresentationMiddleware, createChatAssetReferenceMiddleware(huoxAgent)] },
    });
    const user = randomUUID(), otherUser = randomUUID();
    const clip = randomUUID(), otherClip = randomUUID(), assetId = randomUUID(), revision = randomUUID();
    const evidence = new Map<string, { user: string; text: string }>([[clip, { user, text: 'FIRST_TRANSCRIPT' }], [otherClip, { user: otherUser, text: 'SECOND_TRANSCRIPT' }]]);
    const receipt = (id: string) => ({ resourceId: id, fileName: '视频.mp4', mimeType: 'video/mp4', kind: 'document', state: 'ready' });
    const parentRequests: ChatRequest[] = [];
    const childRequests: Array<{ id: string; body: ChatRequest }> = [];
    let callNumber = 0;
    const toolChoice = (body: ChatRequest) => typeof body.tool_choice === 'object' && body.tool_choice !== null
      ? (body.tool_choice as { function?: { name?: string } }).function?.name : body.tool_choice;
    const call = (body: ChatRequest, names: string[], prompt: string) => {
      const available = body.tools?.map(tool => tool.function.name) ?? [];
      for (const name of names) expect(available).toContain(name);
      return chatResponse(body, { role: 'assistant', tool_calls: names.map(name => ({
        id: 'app-call-' + ++callNumber, type: 'function',
        function: { name, arguments: ['readChatMaterials', 'getAssetInsight', 'getAssetSummary'].includes(name)
          ? '{}' : JSON.stringify({ prompt }) },
      })) }, 'tool_calls');
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.startsWith('http://127.0.0.1:44112/internal/v1/chat/attachments/')) {
        const body = await request.json() as { attachments?: Array<{resourceId: string}>; resourceId: string };
        const check = (id: string) => expect(evidence.get(id)?.user).toBe(request.headers.get('x-huahuo-user-id'));
        const data = body.attachments ? { attachments: body.attachments.map(({ resourceId }) => {
          check(resourceId);
          return receipt(resourceId);
        }) } : (() => {
          check(body.resourceId);
          const text = evidence.get(body.resourceId)!.text;
          return { ...receipt(body.resourceId), text, totalChars: text.length, truncated: false };
        })();
        return Response.json({ success: true, data, traceId: 'app-routing-test' });
      }
      if (request.url.startsWith('http://127.0.0.1:44112/api/v1/content-assets/' + assetId + '/parts/')) {
        expect(request.method).toBe('GET');
        expect(request.headers.get('x-huahuo-user-id')).toBe(user);
        const part = request.url.split('/').at(-1);
        return Response.json({ success: true, traceId: 'app-routing-test', data: {
          contentAssetId: assetId, part, title: '测试', status: 'ready', contentMarkdown: 'PRIVATE_PART_' + part,
        } });
      }
      if (request.url === 'http://127.0.0.1:44112/internal/v1/content-assets/read') {
        expect(request.headers.get('x-huahuo-user-id')).toBe(user);
        expect(await request.json()).toEqual({ contentAssetId: assetId });
        const text = 'SOURCE_ASSET_TEXT';
        return Response.json({ success: true, data: { contentAssetId: assetId, title: '选题文档',
          partRevisionId: revision, text, totalChars: text.length, truncated: false }, traceId: 'app-routing-test' });
      }
      if (provider === 'deepseek') {
        expect(request.url).toMatch(/^https:\/\/api\.deepseek\.com\/.*chat\/completions$/u);
      } else {
        expect(request.url).toBe('http://127.0.0.1:44116/v1/chat/completions');
      }
      const body = await request.json() as ChatRequest;
      const child = Object.entries(labels).find(([label]) =>
        body.messages.some(message => message.role === 'system' && JSON.stringify(message.content).includes('你是花火的' + label)));
      const current = body.messages.map(message => message.role).lastIndexOf('user');
      const currentText = JSON.stringify(body.messages[current]?.content);
      if (child) {
        childRequests.push({ id: child[1], body });
        if (currentText.includes('本任务可用资料') && currentText.includes('继续')
          && !body.messages.slice(current + 1).some(message => message.role === 'tool')) {
          expect(JSON.stringify(body)).not.toContain('FIRST_TRANSCRIPT');
          return call(body, ['readChatMaterials'], '');
        }
        if (currentText.includes('失败样例')) return new Response('fixture child failure', { status: 400 });
        if (currentText.includes('截断样例')) return chatResponse(body, { role: 'assistant', content: '本轮部分稿' }, 'length');
        return chatResponse(body, { role: 'assistant', content: '专业交付_' + child[1] + '：候选一、候选二' }, 'stop');
      }
      parentRequests.push(body);
      const choice = toolChoice(body);
      if (provider === 'deepseek' && typeof body.tool_choice === 'object') expect(body.thinking).toEqual({ type: 'disabled' });
      const currentCalls = body.messages.slice(current + 1).flatMap(message => message.tool_calls ?? []);
      if (currentText.includes('模拟无效调用')) {
        if (currentCalls.length >= 2) {
          expect(body.tools ?? []).toHaveLength(0);
          return chatResponse(body, { role: 'assistant', content: '已停止重试' }, 'stop');
        }
        return chatResponse(body, { role: 'assistant', tool_calls: [{ id: randomUUID(), type: 'function',
          function: { name: 'requestTaskInput', arguments: '{"task":"补充材料"}' } }] }, 'tool_calls');
      }
      if (currentText.includes('读取已有')) {
        const insight = currentText.includes('洞察');
        if (!currentCalls.length) return call(body, [insight ? 'getAssetInsight' : 'getAssetSummary'], '');
        expect(JSON.stringify(body.messages.slice(current))).toContain('PRIVATE_PART_' + (insight ? 'germination' : 'outline'));
        expect(JSON.stringify(body.messages.slice(0, current))).not.toContain('PRIVATE_PART_');
        return chatResponse(body, { role: 'assistant', content: '读取完成' }, 'stop');
      }
      if (currentCalls.some(item => item.function.name.startsWith('agent-'))) {
        expect(choice === 'auto' || choice === 'none' || choice === undefined).toBe(true);
        return chatResponse(body, { role: 'assistant', content: '本轮回复' }, 'stop');
      }
      const materialLabel = currentText.includes('只用第二份') ? ' [附件2]'
        : ['继续', '展开第二个', '这次不用附件'].some(text => currentText.includes(text)) ? ''
          : currentText.includes('选题文档') ? ' [资产]' : currentText.includes('本轮可用材料') ? ' [附件1]' : '';
      const handoff = currentText + materialLabel;
      if (typeof choice === 'string' && (choice === 'readChatMaterials' || choice.startsWith('agent-'))) {
        return call(body, [choice], handoff);
      }
      if (choice === 'none') return chatResponse(body, { role: 'assistant', content: '请问要继续哪个任务？' }, 'stop');
      if (currentText.includes('历史材料') && currentText.includes('附件') && !currentText.includes('上次的附件')
          && currentText.includes('资产')) return chatResponse(body, { role: 'assistant', content: '本轮没收到附件' }, 'stop');
      if (currentText.includes('只在当前附件中统计资产数量') || currentText.includes('上次的附件有多少条资产')) {
        if (!currentCalls.length) return call(body, ['readChatMaterials'], handoff);
        expect(JSON.stringify(body)).toContain('FIRST_TRANSCRIPT');
        return chatResponse(body, { role: 'assistant', content: '附件中只有一项。' }, 'stop');
      }
      if (currentText.includes('请按附件回答') && !currentCalls.some(item => item.function.name === 'readChatMaterials')) {
        return call(body, ['readChatMaterials'], handoff);
      }
      if (currentText.includes('先上传再分析')) return call(body, ['agent-video-analysis'], handoff);
      if (currentText.includes('另起获客任务')) return call(body, ['agent-marketing'], '开始新的获客任务');
      if (currentText.includes('自动开始探索')) return call(body, ['agent-personal-inquiry'], handoff);
      if (currentText.includes('另起 Vlog 任务')) return call(body, ['agent-vlog-design'], '策划周末行程 [附件1]');
      if (currentText.includes('两个专业任务')) return call(body, ['agent-marketing', 'agent-vlog-design'], '分别交付' + materialLabel);
      // A selected specialist or an unambiguous continuation must arrive as a
      // native named tool choice. The model fixture does not guess that choice.
      return chatResponse(body, { role: 'assistant', content: '普通回答' }, 'stop');
    }));
    try {
      const api = await createHonoServer(runtime);
      const headers = (owner: string) => ({
        'content-type': 'application/json', 'x-huahuo-user-id': owner,
        'x-huahuo-session-id': randomUUID(), 'x-huahuo-auth-method': 'bearer',
      });
      const send = async (thread: string, text: string, owner = user, files?: string | string[], asset?: string,
        maxOutputTokens?: number) => {
        const runId = randomUUID();
        const response = await api.request('/api/agents/huox/stream', { method: 'POST', headers: headers(owner),
          body: JSON.stringify({ runId, memory: { thread }, messages: [files || asset
            ? { id: runId, role: 'user', parts: [{ type: 'text', text }],
                metadata: { ...(files && { attachments: (Array.isArray(files) ? files : [files]).map(resourceId => ({ resourceId })) }),
                  ...(asset && { assetReference: { contentAssetId: asset } }) } }
            : { id: runId, role: 'user', content: text }], modelSettings: { maxRetries: 0, maxOutputTokens } }) });
        const wire = await response.text();
        expect(response.status, wire).toBe(200);
        const frames = wire.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)) as ChunkType);
        const delegated = frames.flatMap(chunk => chunk.type === 'tool-call' && chunk.payload.toolName.startsWith('agent-')
          ? [chunk.payload.toolName] : []);
        const displayed = frames.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.payload.text] : []).join('');
        return { runId, wire, delegated, displayed };
      };
      for (const [label, id] of Object.entries(labels)) {
        const thread = randomUUID(), before = parentRequests.length;
        expect((await send(thread, '所选能力：' + label + '\n纯文字任务')).delegated).toEqual(['agent-' + id]);
        expect(toolChoice(parentRequests[before]!)).toBe('agent-' + id);
        const materialStart = parentRequests.length;
        expect((await send(thread, '所选能力：' + label + '\n请按附件处理', user, clip)).delegated).toEqual(['agent-' + id]);
        expect(toolChoice(parentRequests[materialStart]!)).toBe('agent-' + id);
        expect(parentRequests.slice(materialStart)).toHaveLength(id === 'personal-inquiry' ? 1 : 2);
        expect(JSON.stringify(parentRequests.slice(materialStart))).not.toContain('FIRST_TRANSCRIPT');
        expect(JSON.stringify(childRequests.at(-1)?.body)).toContain('FIRST_TRANSCRIPT');
        expect((await send(thread, '继续')).delegated).toEqual(['agent-' + id]);
        expect(JSON.stringify(childRequests.at(-1)?.body)).toContain('专业交付_' + id);
      }

      const thread = randomUUID();
      const countThread = randomUUID();
      const count = '只在当前附件中统计资产数量，不要访问个人资产库。';
      expect((await send(countThread, count, user, clip)).wire).toContain('附件中只有一项');
      expect((await send(countThread, '上次的附件有多少条资产？')).wire).toContain('附件中只有一项');
      expect((await send(countThread, '附件有多少条资产？')).wire).toContain('没收到附件');
      expect((await send(countThread, count)).wire).toContain('没收到附件');
      expect((await send(randomUUID(), '这个项目进度如何？')).wire).toContain('普通回答');
      expect((await send(randomUUID(), '如何查看录音的处理进度？')).wire).toContain('普通回答');
      expect((await send(randomUUID(), '这次项目的进度怎么样？')).wire).toContain('普通回答');
      expect((await send(countThread, '本轮的附件里有多少条资产？')).wire).toContain('没收到附件');
      expect((await send(randomUUID(), '写一篇介绍录音转写进度的文章')).wire).toContain('普通回答');
      const automaticStart = parentRequests.length;
      const first = await send(thread, '先上传再分析这段视频的口播', user, clip);
      expect(first.delegated).toEqual(['agent-video-analysis']);
      const firstRequest = parentRequests[automaticStart]!;
      expect(toolChoice(firstRequest)).toBe('auto');
      if (provider === 'deepseek') expect(firstRequest.thinking).toBeUndefined();
      const automaticallyAvailable = firstRequest.tools!.map(tool => tool.function.name)
        .filter(name => name.startsWith('agent-')).sort();
      expect(automaticallyAvailable).toEqual(allSpecialists);
      expect(firstRequest.tools?.map(tool => tool.function.name)).toContain('readChatMaterials');
      expect(parentRequests.slice(automaticStart)).toHaveLength(2);
      expect(JSON.stringify(parentRequests.slice(automaticStart))).not.toContain('FIRST_TRANSCRIPT');
      expect(JSON.stringify(childRequests.at(-1)?.body)).toContain('FIRST_TRANSCRIPT');
      const resumeStart = parentRequests.length;
      const resumed = await send(thread, '展开第二个');
      expect(resumed.delegated).toEqual(['agent-video-analysis']);
      expect(toolChoice(parentRequests[resumeStart]!)).toBe('agent-video-analysis');
      expect(JSON.stringify(childRequests.at(-1)?.body)).toContain('专业交付_video-analysis');
      expect(JSON.stringify(childRequests.at(-1)?.body)).toContain('本任务可用资料');
      expect(JSON.stringify(childRequests.at(-1)?.body)).not.toContain('FIRST_TRANSCRIPT');
      const beforeReplay = parentRequests.length + childRequests.length;
      const replay = await api.request('/api/agents/huox/observe', { method: 'POST', headers: headers(user),
        body: JSON.stringify({ runId: resumed.runId }), signal: AbortSignal.timeout(3000) });
      expect(await replay.text()).toContain('agent-video-analysis');
      expect(parentRequests.length + childRequests.length).toBe(beforeReplay);
      const history = await api.request('/api/memory/threads/' + thread + '/messages?agentId=huox', { headers: headers(user) });
      expect(await history.text()).toContain('agent-video-analysis');

      expect((await send(thread, '另起获客任务')).delegated).toEqual(['agent-marketing']);
      expect((await send(thread, '你好')).delegated).toEqual([]);
      expect((await send(thread, '继续')).delegated).toEqual([]); // Previous turn was ordinary Q&A.
      const otherTask = randomUUID();
      expect((await send(otherTask, '两个专业任务')).delegated.sort()).toEqual(['agent-marketing', 'agent-vlog-design']);
      const materialParentStart = parentRequests.length, materialChildStart = childRequests.length;
      expect((await send(randomUUID(), '两个专业任务', user, clip)).delegated.sort())
        .toEqual(['agent-marketing', 'agent-vlog-design']);
      expect(parentRequests.slice(materialParentStart)).toHaveLength(2);
      expect(JSON.stringify(parentRequests.slice(materialParentStart))).not.toContain('FIRST_TRANSCRIPT');
      const materialChildren = childRequests.slice(materialChildStart);
      expect(materialChildren.map(item => item.id).sort()).toEqual(['marketing', 'vlog-design']);
      for (const request of [...parentRequests.slice(materialParentStart), ...materialChildren.map(item => item.body)]) {
        expect(request).not.toHaveProperty('max_tokens');
        expect(request).not.toHaveProperty('max_completion_tokens');
      }
      for (const { body } of materialChildren) expect(JSON.stringify(body)).toContain('FIRST_TRANSCRIPT');
      if (provider === 'deepseek') {
        const explicitStart = parentRequests.length;
        await send(randomUUID(), '请按附件回答', user, clip, undefined, 8192);
        const requests = parentRequests.slice(explicitStart);
        expect(requests).toHaveLength(2);
        expect(toolChoice(requests[0]!)).toBe('auto');
        expect(JSON.stringify(requests[1])).toContain('FIRST_TRANSCRIPT');
        for (const request of requests) expect(request).toHaveProperty('max_tokens', 8192);
      }
      const ambiguous = await send(otherTask, '第二个');
      expect(ambiguous.delegated).toEqual([]);
      expect(ambiguous.wire).toContain('请问要继续哪个任务');
      const resultsThread = randomUUID();
      const insight = await send(resultsThread, '读取已有深度洞察', user, undefined, assetId);
      expect(insight.displayed).toBe('读取完成');
      expect(insight.wire).not.toContain('PRIVATE_PART_');
      const summary = await send(resultsThread, '读取已有总结');
      expect(summary.displayed).toBe('读取完成');
      expect(summary.wire).not.toContain('PRIVATE_PART_');
      const savedResults = await api.request('/api/memory/threads/' + resultsThread + '/messages?agentId=huox',
        { headers: headers(user) });
      expect(savedResults.status).toBe(200);
      expect(await savedResults.text()).not.toContain('PRIVATE_PART_');
      expect((await send(randomUUID(), '所选能力：专项处理\n模拟无效调用')).displayed).toBe('已停止重试');
      const assetThread = randomUUID();
      expect((await send(assetThread, '所选能力：选题与内容来源\n裂变这份资产', user, undefined, assetId)).delegated)
        .toEqual(['agent-content-sources']);
      expect(JSON.stringify(childRequests.at(-1)?.body)).toContain('SOURCE_ASSET_TEXT');
      expect((await send(assetThread, '展开第二个')).delegated).toEqual(['agent-content-sources']);
      expect(JSON.stringify(childRequests.at(-1)?.body)).not.toContain('SOURCE_ASSET_TEXT');
      expect((await send(assetThread, '继续')).delegated).toEqual(['agent-content-sources']);
      expect(JSON.stringify(childRequests.at(-1)?.body)).toContain('SOURCE_ASSET_TEXT');

      const ipThread = randomUUID();
      expect((await send(ipThread, '所选能力：IP 人设\n写原稿')).delegated).toEqual(['agent-personal-ip']);
      expect((await send(ipThread, '只改开头')).delegated).toEqual(['agent-personal-ip']);
      expect(JSON.stringify(childRequests.at(-1)?.body)).toContain('专业交付_personal-ip');
      const subsetThread = randomUUID();
      const secondFile = randomUUID();
      evidence.set(secondFile, { user, text: 'SECOND_SELECTED_MATERIAL' });
      expect((await send(subsetThread, '所选能力：语言风格\n只用第二份', user, [clip, secondFile])).delegated).toEqual(['agent-language-style']);
      expect(JSON.stringify(childRequests.at(-1)?.body)).toContain('SECOND_SELECTED_MATERIAL');
      expect(JSON.stringify(childRequests.at(-1)?.body)).not.toContain('FIRST_TRANSCRIPT');
      expect((await send(subsetThread, '继续')).delegated).toEqual(['agent-language-style']);
      expect(JSON.stringify(childRequests.at(-1)?.body)).toContain('SECOND_SELECTED_MATERIAL');
      expect(JSON.stringify(childRequests.at(-1)?.body)).not.toContain('FIRST_TRANSCRIPT');
      expect((await send(subsetThread, '继续')).delegated).toEqual(['agent-language-style']);
      expect(JSON.stringify(childRequests.at(-1)?.body)).toContain('SECOND_SELECTED_MATERIAL');
      expect(JSON.stringify(childRequests.at(-1)?.body)).not.toContain('FIRST_TRANSCRIPT');

      expect((await send(randomUUID(), '所选能力：语言风格\n这次不用附件', user, clip)).delegated).toEqual(['agent-language-style']);
      expect(JSON.stringify(childRequests.at(-1)?.body)).not.toContain('FIRST_TRANSCRIPT');
      // The privacy of this task is independent of the previous source.
      for (const withSource of [false, true]) {
        for (const explicit of [false, true]) {
          const fresh = randomUUID();
          if (withSource) await send(fresh, '总结这份资料', user, undefined, assetId);
          const start = parentRequests.length;
          const text = explicit ? '所选能力：个人课题探索\n探索长期课题' : '自动开始探索个人课题';
          const turn = await send(fresh, text);
          expect(turn.delegated).toEqual(['agent-personal-inquiry']);
          expect(turn.displayed).toBe('专业交付_personal-inquiry：候选一、候选二');
          const round = parentRequests.slice(start);
          expect(round).toHaveLength(1);
          expect(JSON.stringify(round)).not.toContain('专业交付_personal-inquiry');
          for (const request of explicit ? round : round.slice(1)) {
            const names = request.tools?.map(tool => tool.function.name) ?? [];
            expect(names).not.toContain('onlineSearch');
            expect(names).not.toContain('urlFetch');
          }
        }
      }

      const inquiryThread = randomUUID();
      const privateResource = randomUUID();
      evidence.set(privateResource, { user, text: 'INQUIRY_ONLY_MATERIAL' });
      expect((await send(inquiryThread, '自动开始探索个人课题', user, privateResource)).delegated).toEqual(['agent-personal-inquiry']);
      expect(JSON.stringify(childRequests.at(-1)?.body)).toContain('INQUIRY_ONLY_MATERIAL');
      expect((await send(inquiryThread, '继续')).delegated).toEqual(['agent-personal-inquiry']);
      expect(JSON.stringify(childRequests.at(-1)?.body)).toContain('INQUIRY_ONLY_MATERIAL');
      expect(toolChoice(parentRequests.at(-1)!)).toBe('agent-personal-inquiry');
      // A different task cannot pick up inherited private original material by
      // echoing the old attachment label in a model-generated handoff.
      expect((await send(inquiryThread, '另起 Vlog 任务')).delegated).toEqual(['agent-vlog-design']);
      expect(JSON.stringify(childRequests.at(-1)?.body)).not.toContain('INQUIRY_ONLY_MATERIAL');
      expect((await send(inquiryThread, '所选能力：获客引流\n写一份产品稿')).delegated).toEqual(['agent-marketing']);
      expect(JSON.stringify(childRequests.at(-1)?.body)).not.toContain('INQUIRY_ONLY_MATERIAL');

      const publicThread = randomUUID();
      await send(publicThread, '所选能力：个人课题探索\nPRIVATE_INPUT');
      await send(publicThread, '换个话题，查天气');
      const publicRequest = parentRequests.at(-1)!;
      expect(publicRequest.tools?.map(t => t.function.name)).toContain('onlineSearch');
      expect(JSON.stringify(publicRequest.messages)).not.toContain('PRIVATE_INPUT');
      expect(JSON.stringify(publicRequest.messages)).not.toContain('专业交付_personal-inquiry');

      const failure = await send(randomUUID(), '所选能力：语言风格\n失败样例');
      expect(failure.delegated).toEqual(['agent-language-style']);
      expect(failure.wire).toContain('tool-error');
      const truncatedThread = randomUUID();
      const truncated = await send(truncatedThread, '所选能力：IP 人设\n截断样例');
      expect(truncated.delegated).toEqual(['agent-personal-ip']);
      expect(truncated.wire).toContain('"deliveryStatus":"partial"');
      expect((await send(truncatedThread, '继续生成')).delegated).toEqual(['agent-personal-ip']);
      expect(JSON.stringify(childRequests.at(-1)?.body)).toContain('本轮部分稿');

      const firstThread = randomUUID(), secondThread = randomUUID();
      const beforeConcurrent = childRequests.length;
      const concurrent = await Promise.all([
        send(firstThread, '所选能力：视频分析\n并发任务甲', user, clip),
        send(secondThread, '所选能力：视频分析\n并发任务乙', otherUser, otherClip),
      ]);
      expect(concurrent.map(result => result.delegated)).toEqual([['agent-video-analysis'], ['agent-video-analysis']]);
      const children = childRequests.slice(beforeConcurrent).map(item => JSON.stringify(item.body));
      expect(children.find(body => body.includes('并发任务甲'))).toContain('FIRST_TRANSCRIPT');
      expect(children.find(body => body.includes('并发任务甲'))).not.toContain('SECOND_TRANSCRIPT');
      expect(children.find(body => body.includes('并发任务乙'))).toContain('SECOND_TRANSCRIPT');
      expect(children.find(body => body.includes('并发任务乙'))).not.toContain('FIRST_TRANSCRIPT');
      expect((await send(secondThread, '继续', otherUser)).delegated).toEqual(['agent-video-analysis']);
      expect(JSON.stringify(childRequests.at(-1)?.body)).toContain('并发任务乙');
      expect(JSON.stringify(childRequests.at(-1)?.body)).not.toContain('并发任务甲');
    } finally {
      await runtime.shutdown();
      if ('close' in storage) await storage.close();
    }
  }, 45_000);

  it('keeps delegated threads out of paginated HuoX history and rejects opening them as user chats', async () => {
    vi.resetModules();
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
    vi.stubEnv('CLIPROXY_BASE_URL', 'http://127.0.0.1:44116/v1');
    vi.stubEnv('CLIPROXY_API_KEY', 'fixture');
    vi.stubEnv('CLIPROXY_MODEL', 'fixture');
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');
    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const { creativeAgents } = await import('../src/mastra/agents/creative-agents.ts');
    const { deepPositioningAgent } = await import('../src/mastra/agents/deep-positioning.ts');
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const { huahuoAuth: auth, huahuoAuthMiddleware: identity } = await import('../src/auth/mastra-auth.js');
    const { huoxPresentationMiddleware } = await import('../src/mastra/routes/huox-presentation.ts');
    const owner = randomUUID();
    const thread = randomUUID();
    const oldThread = randomUUID();
    const otherOwner = randomUUID();
    const oldChild = 'huox-marketing-' + createHash('sha256').update(owner).digest('hex');
    const markedChild = randomUUID();
    const storage = await chatFixtureStorage('huox-history');
    const runtime = new Mastra({
      agents: { huoxAgent, deepPositioningAgent, ...creativeAgents }, gateways: { chatgptOpenAI: chatgptOpenAIGateway },
      storage, logger: false, server: { auth, middleware: [identity, huoxPresentationMiddleware] },
    });
    const headers = {
      'content-type': 'application/json', 'x-huahuo-user-id': owner,
      'x-huahuo-session-id': randomUUID(), 'x-huahuo-auth-method': 'bearer',
    };
    const actions: ChatMessage[] = [
      { role: 'assistant', tool_calls: [{ id: 'delegate-1', type: 'function',
        function: { name: 'agent-marketing', arguments: JSON.stringify({ prompt: '内部任务书' }) } }] },
      { role: 'assistant', content: '子任务正文' },
      { role: 'assistant', content: '最终回复' },
    ];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.url).toBe('http://127.0.0.1:44116/v1/chat/completions');
      const body = await request.json() as ChatRequest;
      const message = actions.shift();
      if (!message) throw new Error('Unexpected model call');
      return chatResponse(body, message, message.tool_calls ? 'tool_calls' : 'stop');
    }));
    try {
      const store = (await storage.getStore('memory'))!;
      const now = new Date();
      for (const [id, resourceId, title] of [
        [oldThread, owner, '旧主会话'], [oldChild, owner, '旧委派会话'], [randomUUID(), otherOwner, '其他账号'],
      ]) {
        await store.saveThread({ thread: { id, resourceId, title, createdAt: now, updatedAt: now } });
      }
      await store.saveThread({ thread: { id: markedChild, resourceId: owner, title: '内部线程',
        createdAt: now, updatedAt: now, metadata: { huahuoDelegation: true } } });
      const api = await createHonoServer(runtime);
      const runId = randomUUID();
      const streamed = await api.request('/api/agents/huox/stream', { method: 'POST', headers,
        body: JSON.stringify({ runId, memory: { thread }, messages: [{ id: runId, role: 'user', content: '写文案' }] }) });
      expect(await streamed.text()).toContain('最终回复');
      expect(actions).toHaveLength(0);
      const all = await store.listThreads({ filter: { resourceId: owner }, perPage: false });
      const child = all.threads.find(item => item.id.startsWith('huox-marketing-') && item.id !== oldChild);
      expect(child).toBeDefined();
      const pagination = 'readDb' in storage ? vi.spyOn(storage.readDb, 'any') : undefined;
      const pages = [];
      for (let page = 0; page < 2; page++) {
        const response = await api.request('/api/memory/threads?agentId=huox&perPage=1&page=' + page, { headers });
        expect(response.status).toBe(200);
        const list = await response.json();
        expect(list.total).toBe(2);
        expect(list.hasMore).toBe(page === 0);
        pages.push(...list.threads.map((item: { id: string }) => item.id));
      }
      expect(pages.sort()).toEqual([thread, oldThread].sort());
      if (pagination) {
        const pageQueries = pagination.mock.calls.filter(([sql]) => sql.includes('WITH visible AS NOT MATERIALIZED'));
        expect(pageQueries).toHaveLength(2);
        expect(pageQueries.map(([, parameters]) => (parameters as unknown[]).slice(-2))).toEqual([[1, 0], [1, 1]]);
      }
      expect(child?.metadata).toMatchObject({ huahuoDelegation: true });
      for (const id of [child!.id, oldChild, markedChild]) {
        for (const suffix of ['', '/messages']) {
          const response = await api.request('/api/memory/threads/' + id + suffix + '?agentId=huox', { headers });
          expect(response.status).toBe(404);
        }
        if (id !== markedChild) {
          const rejected = await api.request('/api/agents/huox/stream', { method: 'POST', headers,
            body: JSON.stringify({ runId: randomUUID(), memory: { thread: id }, messages: [{ role: 'user', content: '继续' }] }) });
          expect(rejected.status).toBe(404);
        }
      }
      const parent = await api.request('/api/memory/threads/' + thread + '/messages?agentId=huox', { headers });
      expect(parent.status).toBe(200);
      expect(await parent.text()).toContain('最终回复');
      const positioningThread = randomUUID(), positioningRun = randomUUID();
      actions.push({ role: 'assistant', content: '定位咨询回复' });
      const consultation = await api.request('/api/agents/deep-positioning/stream', { method: 'POST', headers,
        body: JSON.stringify({ runId: positioningRun,
          memory: { thread: { id: positioningThread, metadata: { agentId: 'deep-positioning' } } },
          messages: [{ role: 'user', id: positioningRun, content: '定位咨询' }] }) });
      expect(await consultation.text()).toContain('定位咨询回复');
      const specialistList = await api.request('/api/memory/threads?agentId=deep-positioning&metadata=' +
        encodeURIComponent(JSON.stringify({ agentId: 'deep-positioning' })), { headers });
      expect((await specialistList.json()).threads.map((item: { id: string }) => item.id)).toEqual([positioningThread]);
      const normalList = await api.request('/api/memory/threads?agentId=huox', { headers });
      expect((await normalList.json()).total).toBe(2);
      const spoofed = await api.request('/api/memory/threads?agentId=huox&resourceId=' + otherOwner, { headers });
      expect(spoofed.status).toBe(200);
      const owned = await spoofed.json();
      expect(owned.total).toBe(2);
      expect(owned.threads.every((item: { resourceId: string }) => item.resourceId === owner)).toBe(true);
      const positioningPath = '/api/memory/threads/' + positioningThread + '?agentId=deep-positioning';
      const renamed = await api.request(positioningPath, { method: 'PATCH', headers, body: JSON.stringify({ title: '定位续聊' }) });
      expect(renamed.status).toBe(200);
      expect(await renamed.json()).toMatchObject({ id: positioningThread, title: '定位续聊' });
      const removed = await api.request(positioningPath, { method: 'DELETE', headers });
      expect(removed.status).toBe(200);
      expect(await removed.json()).toEqual({ result: 'Thread deleted' });
    } finally {
      await runtime.shutdown();
      if ('close' in storage) await storage.close();
    }
  });

  it('reads selected and continued assets as raw evidence through native streaming and keeps global RAG separate', async () => {
    const modelOrigin = 'https://api.deepseek.com';
    const serverBaseUrl = 'http://127.0.0.1:44112';
    vi.resetModules();
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', 'deepseek');
    vi.stubEnv('DEEPSEEK_MODEL', 'deepseek-v4-flash');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture');
    vi.stubEnv('HUAHUO_SERVER_BASE_URL', serverBaseUrl);
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');
    const owner = 'a0000000-0000-4000-8000-000000000001';
    const session = 'b0000000-0000-4000-8000-000000000002';
    const first = 'c0000000-0000-4000-8000-000000000003';
    const second = 'd0000000-0000-4000-8000-000000000004';
    const revision = 'e0000000-0000-4000-8000-000000000005';
    const starts: ChatRequest[] = [];
    const modelRequests: ChatRequest[] = [];
    const prefix = '退货时限为七天。';
    const queries: Array<Record<string, string>> = [];
    const reads: unknown[] = [];
    let searchStep = 0;
    let fetchCount = 0;
    const hits = [
      { documentKey: first, title: '售后政策', content: '退货时限为七天。' },
      { documentKey: second, title: '门店指南', content: '请出示凭证 QZ417。' },
    ].map(row => ({ ...row, sourceType: 'content_asset', sourceRevision:revision, partRevisionId: revision, sourceStart: 0, sourceEnd: row.content.length }));
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.startsWith(modelOrigin + '/') && new URL(request.url).pathname.endsWith('/chat/completions')) {
        const body = await request.json() as ChatRequest;
        if (typeof body.tool_choice === 'object') expect(body.thinking).toEqual({ type: 'disabled' });
        modelRequests.push(body);
        const current = body.messages.map(message => message.role).lastIndexOf('user');
        const tool = body.messages.slice(current + 1).find(message => message.role === 'tool');
        if (JSON.stringify(body.messages[current]).includes('个人 IP')) {
          expect(JSON.stringify(body.messages)).not.toContain('QZ417');
          expect(JSON.stringify(body.messages)).not.toContain('退货时限为七天');
          searchStep++;
          const askedForPage = JSON.stringify(body.messages[current]).includes('https://example.org/bio');
          const finished = body.messages.some(m => m.role === 'system' && String(m.content).includes('本轮素材检索已结束'));
          if ((!askedForPage && finished) || searchStep > 4) return chatResponse(body, { role: 'assistant', content: '请补充个人经历。' }, 'stop');
          const names = ['huahuoRagQueryTool', 'huahuoRagQueryTool'];
          // Ignore the stop once. On the next step, finish the separately requested public-page read.
          if (searchStep === 4) names.push('urlFetch');
          return chatResponse(body, { role: 'assistant', tool_calls: names.map((name, i) => ({
            id: randomUUID(), type: 'function',
            function: { name, arguments: JSON.stringify(name === 'urlFetch' ? { url: 'https://example.org/bio' }
              : { query: '经历' + searchStep + '-' + i }) },
          })) }, 'tool_calls');
        }
        if (tool) {
          return chatResponse(body, { role: 'assistant', content: String(tool.content).includes(prefix)
            ? '已核对退货时限。' : '查到两个来源。' }, 'stop');
        }
        starts.push(body);
        if (JSON.stringify(body.messages[current]).includes('换个话题')) {
          return chatResponse(body, { role: 'assistant', content: '独立回答' }, 'stop');
        }
        const globalSearch = JSON.stringify(body.messages[current]).includes('查整个资产库');
        const firstSource = JSON.stringify(body.messages[current]).includes('回到第一份');
        const name = !globalSearch && body.tools?.some(tool => tool.function.name === 'readChatMaterials')
          ? 'readChatMaterials' : 'huahuoRagQueryTool';
        return chatResponse(body, { role: 'assistant', tool_calls: [{
          id: 'fixture-tool-' + starts.length, type: 'function', function: {
            name, arguments: name === 'readChatMaterials' ? JSON.stringify(firstSource ? { labels: ['第1轮资产'] } : {})
              : JSON.stringify({ query: '退货' }),
          },
        }] }, 'tool_calls');
      }
      if (request.url === 'https://api.deepseek.com/v1/tools/fetch') {
        fetchCount++;
        return Response.json({ title: '公开资料', content: '公开简介' });
      }
      if (request.url === serverBaseUrl + '/internal/v1/rag/query') {
        const input = await request.json() as Record<string, string>;
        queries.push(input);
        return Response.json({ success: true, data: {
          query: input.query, mode: input.mode, results: input.mode === 'dense'
            ? hits.map(hit => ({ ...hit, denseScore: input.query === '请查整个资产库' || (input.query.includes('退货') && hit.documentKey === first) ? 0.8 : 0.12 }))
            : hits,
        }, traceId: 'asset-reference-test' });
      }
      if (request.url === serverBaseUrl + '/internal/v1/content-assets/read') {
        const read = await request.json() as { contentAssetId: string };
        reads.push(read);
        const hit = hits.find(hit => hit.documentKey === read.contentAssetId)!;
        return Response.json({ success: true, data: {
          contentAssetId: hit.documentKey, title: hit.title, partRevisionId: revision,
          text: hit.content, totalChars: [...hit.content].length, truncated: false,
        }, traceId: 'asset-reference-test' });
      }
      throw new Error('Unexpected fixture request');
    }));
    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const { createChatAssetReferenceMiddleware } = await import('../src/mastra/routes/chat-asset-reference.ts');
    const { huahuoAuth: auth, huahuoAuthMiddleware: identity } = await import('../src/auth/mastra-auth.js');
    const storage = new InMemoryStore({ id: 'asset-reference-test' });
    const runtime = new Mastra({
      agents: { huoxAgent }, storage, logger: false,
      server: { auth, middleware: [identity, createChatAssetReferenceMiddleware(huoxAgent)],
        onError: (error, context) => context.text(error.stack ?? error.message, 500) },
    });
    const headers = { 'content-type': 'application/json', 'x-huahuo-user-id': owner,
      'x-huahuo-session-id': session, 'x-huahuo-auth-method': 'bearer' };
    try {
      const api = await createHonoServer(runtime);
      const send = (messages: unknown[], thread = 'asset-thread') =>
        api.request('/api/agents/huox/stream', { method: 'POST', headers, body: JSON.stringify({
          messages, memory: { thread }, modelSettings: { maxRetries: 0 },
        }) });
      const broad = await send([{ id: 'question-1', role: 'user', content: '有哪些退货要求？' }]);
      const stream = await broad.text();
      expect(broad.status, stream).toBe(200);
      const sourceFrame = stream.split('\n').find(line => line.includes('tool-result'));
      expect(sourceFrame).toContain(first);
      expect(sourceFrame).not.toContain(second);
      expect(sourceFrame).not.toContain(hits[0].content);
      const history = await api.request('/api/memory/threads/asset-thread/messages?agentId=huox', { headers });
      expect(history.status).toBe(200);
      const page = await history.json() as { messages: Array<{ id: string; role: string }> };
      const reply = page.messages.find(message => message.role === 'assistant')!;
      expect(reply).toBeDefined();
      expect(JSON.stringify(reply)).not.toContain(hits[0].content);
      expect(JSON.stringify(reply)).not.toContain(second);
      const followup = (text: string, sourceMessageId = reply.id) => [{
        id: randomUUID(), role: 'user', parts: [{ type: 'text', text }],
        metadata: { assetReference: { contentAssetId: first, sourceMessageId } },
      }];
      const selected = await send(followup('这份的退货原文是什么？'));
      expect(selected.status, await selected.clone().text()).toBe(200);
      const answer = await selected.text();
      expect(answer).toContain('已核对退货时限');
      expect(answer).not.toContain(prefix);
      const scopedStart = starts.at(-1)!;
      expect(scopedStart.tools?.map(tool => tool.function.name)).toContain('readChatMaterials');
      expect(scopedStart.tools?.map(tool => tool.function.name)).not.toContain('huahuoRagQueryTool');
      expect(scopedStart.tools?.map(tool => tool.function.name)).not.toContain('onlineSearch');
      expect(JSON.stringify(scopedStart.messages.at(-1))).toContain('用户本轮提供');
      expect(scopedStart.tool_choice).toBe('auto');
      expect(scopedStart.thinking).toBeUndefined();
      expect(starts[0]?.thinking).toBeUndefined();
      expect(JSON.stringify(modelRequests.at(-1)?.messages.at(-1))).toContain(prefix);
      const unrelated = await send([{ id: randomUUID(), role: 'user', content: '换个话题，联网查一下今天的天气。' }]);
      expect(await unrelated.text()).toContain('独立回答');
      expect(reads).toHaveLength(1);
      const nextPrompt = JSON.stringify(starts.at(-1)!.messages);
      expect(starts.at(-1)!.tools?.map(tool => tool.function.name)).toEqual(expect.arrayContaining([
        'onlineSearch', 'urlFetch', 'readChatMaterials',
      ]));
      expect(JSON.stringify(starts.at(-1)!.messages.at(-1))).toContain('历史材料（来自第2条用户消息');
      expect(JSON.stringify(starts.at(-1)!.messages.at(-1))).not.toContain('本轮可用材料');
      expect(nextPrompt).toContain('仅在需要补充资料时调用 readChatMaterials');
      expect(nextPrompt).toContain('文章和转写用 summary');
      expect(nextPrompt).not.toContain('文档查细节');
      expect(nextPrompt).toContain('售后政策');
      expect(nextPrompt).not.toContain(prefix);
      expect(nextPrompt).not.toContain('receiptId');
      expect(starts.at(-1)!.messages.some(message => message.tool_calls?.some(
        call => call.function.name === 'readChatMaterials'))).toBe(false);
      expect(nextPrompt).not.toContain(hits[0].content);
      const continued = await send([{ id: randomUUID(), role: 'user', content: '补充一下截止时间' }]);
      expect(await continued.text()).toContain('已核对退货时限');
      expect((await send(followup('跨会话读取'), 'another-thread')).status).toBe(404);
      const back = await send([{ id: randomUUID(), role: 'user', content: '请查整个资产库' }]);
      expect(await back.text()).toContain(second);
      expect(reads).toEqual([{ contentAssetId: first }, { contentAssetId: first }]);
      expect(queries.map(input => [input.mode, input.query])).toEqual([
        ['hybrid', '退货'], ['dense', '有哪些退货要求？'], ['hybrid', '退货'], ['dense', '请查整个资产库'],
      ]);
      const multi = randomUUID();
      const ask = async (content: string, contentAssetId?: string) => (await send([{
        id: randomUUID(), role: 'user', content, ...(contentAssetId && { metadata: { assetReference: { contentAssetId } } }),
      }], multi)).text();
      await ask('读《所有资产管理办法》', first);
      expect(await ask('请核对刚才的原文')).toContain('已核对退货时限');
      await ask('还有一份指南', second);
      await ask('请查整个资产库');
      const beforeRead = reads.length;
      expect(await ask('读取原文')).toContain('tool-error');
      expect(reads).toHaveLength(beforeRead);
      expect(await ask('回到第一份，请核对时限')).toContain('已核对退货时限');
      const manifest = JSON.stringify(starts.at(-1)!.messages);
      expect(manifest).toContain('第1轮资产');
      expect(manifest).toContain('第3轮资产');
      expect(reads.slice(beforeRead)).toEqual([{ contentAssetId: first }]);
      for (const endpoint of ['stream', 'generate']) {
        searchStep = 0;
        const start = queries.length, requestStart = modelRequests.length, fetchedBefore = fetchCount;
        const response = await api.request('/api/agents/huox/' + endpoint, { method: 'POST', headers,
          body: JSON.stringify({ memory: { thread: 'empty-rag-thread-' + endpoint }, messages: [{
            id: randomUUID(), role: 'user', content: '查素材库，我适合做什么个人 IP？再看 https://example.org/bio。',
          }] }) });
        const body = await response.text();
        expect(response.status).toBe(200);
        expect(body).toContain('请补充个人经历');
        expect(body).not.toContain(second);
        expect(body).not.toContain('"type":"tool-error"');
        if (endpoint === 'stream') {
          const results = body.split('\n').filter(line => line.startsWith('data: {'))
            .map(line => JSON.parse(line.slice(6)) as ChunkType)
            .flatMap(frame => frame.type === 'tool-result' && frame.payload.toolName === 'huahuoRagQueryTool'
              ? [frame.payload.result] : []);
          expect(results).toHaveLength(8);
          expect(results.slice(4)).toEqual(Array.from({ length: 4 }, () =>
            expect.objectContaining({ status: 'skipped', results: [], query: expect.any(String) })));
        }
        const requests = modelRequests.slice(requestStart);
        expect(requests).toHaveLength(5);
        expect(requests[2].tool_choice).not.toBe('none');
        expect(requests[3].tool_choice).not.toBe('none');
        expect(requests[2].tools?.map(tool => tool.function.name)).toContain('urlFetch');
        expect(JSON.stringify(requests.at(-1)?.messages)).toContain('公开简介');
        expect(JSON.stringify(requests)).not.toContain('not found');
        expect(fetchCount - fetchedBefore).toBe(1);
        const calls = queries.slice(start);
        expect(calls.filter(call => call.mode === 'hybrid').map(call => call.query).sort())
          .toEqual(['经历1-0', '经历1-1', '经历2-0', '经历2-1']);
        expect(calls.filter(call => call.mode === 'dense')).toHaveLength(1);
      }
      // A new question in the same thread has a fresh retrieval budget and dense verification.
      searchStep = 0;
      const before = queries.length;
      const next = await send([{ id: randomUUID(), role: 'user', content: '查素材库，我适合做什么个人 IP？' }], 'empty-rag-thread-stream');
      expect(await next.text()).toContain('请补充个人经历');
      expect(searchStep).toBe(3);
      expect(queries.slice(before).map(call => call.mode).sort()).toEqual(['dense', 'hybrid', 'hybrid', 'hybrid', 'hybrid']);
      const saved = await api.request('/api/memory/threads/empty-rag-thread-stream/messages?agentId=huox', { headers });
      const savedText = await saved.text();
      expect(savedText).not.toContain(first);
      expect(savedText).not.toContain(second);
    } finally {
      await runtime.shutdown();
    }
  });

  it('accepts an attachment turn outside Mastra and dispatches it only once on a second runtime', async () => {
    vi.resetModules();
    const serverBaseUrl = 'http://127.0.0.1:44112';
    const modelBaseUrl = 'http://127.0.0.1:44111/v1';
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
    vi.stubEnv('CLIPROXY_BASE_URL', modelBaseUrl);
    vi.stubEnv('CLIPROXY_API_KEY', 'fixture');
    vi.stubEnv('CLIPROXY_MODEL', 'fixture');
    vi.stubEnv('HUAHUO_SERVER_BASE_URL', serverBaseUrl);
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');
    const owner = randomUUID(), session = randomUUID(), threadId = randomUUID();
    const runId = randomUUID(), resourceId = randomUUID(), taskId = randomUUID(), dispatchId = randomUUID();
    const prompt = '请告诉我文件里记录的元素';
    const text = '验收文件记录的元素为 Zirconium。';
    const image = { resourceId: randomUUID(), fileName: '实验照片.png', mimeType: 'image/png', kind: 'image',
      state: 'ready', url: 'https://assets.example/photo.png?signature=fixture' };
    const input = { threadId, runId, prompt, attachments: [{ resourceId }, { resourceId: image.resourceId }] };
    const receipt = { resourceId, fileName: 'fixture.pdf', mimeType: 'application/pdf', kind: 'document', taskId };
    let state = 'preparing', admitted = false, claimed = false;
    const modelRequests: ChatRequest[] = [];
    const scopedCalls: string[] = [];
    const indexed: string[] = [];
    const reply = (data: unknown, status = 200) => Response.json({ success: true, data, traceId: 'attachment-handoff' }, { status });
    const rejected = () => Response.json({ success: false, error: { code: 'CHAT_AGENT_DISPATCH_STALE' },
      traceId: 'attachment-handoff' }, { status: 409 });
    const status = () => ({ ...input, attachments: [{ ...receipt, state: state === 'preparing' ? 'processing' : 'ready' }, image],
      state, createdAt: new Date().toISOString(), errorCode: null });
    vi.stubGlobal('fetch', vi.fn(async (raw: string | URL | Request, init?: RequestInit) => {
      const request = new Request(raw, init);
      if (request.url === modelBaseUrl + '/chat/completions') {
        const body = await request.json() as ChatRequest;
        if (body.messages.some(message => message.role === 'system' &&
          String(message.content).includes('Generate a user-visible conversation summary'))) {
          return chatResponse(body, { role: 'assistant', content: '读取了文件中的 Zirconium 记录。' }, 'stop');
        }
        modelRequests.push(body);
        if (body.messages.some(message => message.role === 'tool')) {
          expect(JSON.stringify(body)).toContain(text);
          return chatResponse(body, { role: 'assistant', content: '文件记录的是 Zirconium。' }, 'stop');
        }
        return chatResponse(body, { role: 'assistant', content: '正在查看文件', tool_calls: [{
          id: 'read-fixture', type: 'function', function: { name: 'readChatMaterials', arguments: '{}' },
        }] }, 'tool_calls');
      }
      const route = request.url.slice(serverBaseUrl.length);
      expect(request.headers.get('x-huahuo-user-id')).toBe(owner);
      expect(request.headers.get('x-huahuo-session-id')).toBe(session);
      const body = await request.json();
      if (route === '/internal/v1/chat/agent-turns/submit') {
        expect(body).toEqual(input);
        admitted = true;
        return reply(status(), 202);
      }
      if (route === '/internal/v1/chat/agent-turns/status') {
        expect(admitted).toBe(true);
        expect(body).toMatchObject({ threadId, runId });
        return reply(status());
      }
      if (route === '/internal/v1/chat/agent-turns/claim') {
        expect(body).toMatchObject({ threadId, runId });
        if (!admitted || claimed || state !== 'queued') return rejected();
        expect(body).toEqual({ threadId, runId, dispatchId, request: { prompt, attachments: input.attachments } });
        claimed = true;
        state = 'generating';
        return reply({ accepted: true });
      }
      expect(claimed).toBe(true);
      expect(request.headers.get('x-huahuo-chat-run-id')).toBe(runId);
      expect(request.headers.get('x-huahuo-chat-execution')).toBe(dispatchId);
      scopedCalls.push(route);
      if (route === '/internal/v1/chat/attachments/refs') {
        expect(body).toEqual({ threadId, messageId: runId, attachments: input.attachments, action: 'commit' });
        return reply({ attachments: [{ ...receipt, state: 'ready' }, image] });
      }
      if (route === '/internal/v1/chat/attachments/read') {
        expect(body).toMatchObject({ threadId, messageId: runId, resourceId });
        return reply({ ...receipt, state: 'ready', text, totalChars: [...text].length, truncated: false });
      }
      if (route === '/internal/v1/chat/conversations/record') {
        expect(body).toMatchObject({ conversationId: threadId });
        for (const message of body.searchMessages ?? []) indexed.push(message.text);
        return reply({ conversationId: threadId });
      }
      throw new Error('Unexpected fixture route: ' + route);
    }));
    const createRuntime = async (id: string) => {
      vi.resetModules();
      const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
      const { createChatAgentTurnMiddleware } = await import('../src/mastra/routes/chat-agent-turns.ts');
      const { createChatAssetReferenceMiddleware } = await import('../src/mastra/routes/chat-asset-reference.ts');
      const { huahuoAuth: auth, huahuoAuthMiddleware: identity } = await import('../src/auth/mastra-auth.js');
      const { huoxConversationMiddleware } = await import('../src/mastra/huox-conversation-record.ts');
      const { huoxPresentationMiddleware } = await import('../src/mastra/routes/huox-presentation.ts');
      const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
      const storage = await chatFixtureStorage(id);
      let api: Awaited<ReturnType<typeof createHonoServer>>;
      const runtime = new Mastra({
        agents: { huoxAgent }, gateways: { chatgptOpenAI: chatgptOpenAIGateway }, storage, logger: false,
        server: { auth, middleware: [identity, huoxPresentationMiddleware,
          createChatAgentTurnMiddleware(huoxAgent, (body, headers, signal) =>
            api.request('/api/agents/huox/stream', { method: 'POST', headers, signal, body: JSON.stringify(body) })),
          huoxConversationMiddleware, createChatAssetReferenceMiddleware(huoxAgent)] },
      });
      api = await createHonoServer(runtime);
      return { api, close: async () => { await runtime.shutdown(); if ('close' in storage) await storage.close(); } };
    };
    const headers = { 'content-type': 'application/json', 'x-huahuo-user-id': owner,
      'x-huahuo-session-id': session, 'x-huahuo-auth-method': 'bearer' };
    const post = (api: Awaited<ReturnType<typeof createHonoServer>>, path: string, body: unknown, extra = {}) =>
      api.request(path, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
    const first = await createRuntime('attachment-handoff-old');
    try {
      const accepted = await post(first.api, '/api/chat/agent-turns/submit', input);
      expect(accepted.status).toBe(202);
      expect(await accepted.json()).toMatchObject({ state: 'preparing', runId });
      expect(modelRequests).toHaveLength(0);
    } finally { await first.close(); }

    const second = await createRuntime('attachment-handoff-new');
    try {
      const waiting = await post(second.api, '/api/chat/agent-turns/status', { threadId, runId });
      expect(await waiting.json()).toMatchObject({ state: 'preparing' });
      const native = { runId, memory: { thread: threadId }, messages: [{ id: runId, role: 'user',
        parts: [{ type: 'text', text: prompt }], metadata: { attachments: input.attachments } }] };
      expect((await post(second.api, '/api/agents/huox/stream', native)).status).toBe(409);
      state = 'queued';
      const result = await post(second.api, '/api/chat/agent-turns/dispatch', native, { 'x-huahuo-chat-dispatch': dispatchId });
      const wire = await result.text();
      expect(result.status, wire).toBe(200);
      expect(wire).toContain('文件记录的是 Zirconium');
      expect(modelRequests).toHaveLength(2);
      expect(JSON.stringify(modelRequests[0])).toContain(image.url);
      expect(scopedCalls).toContain('/internal/v1/chat/attachments/read');
      expect(indexed).toEqual([prompt, '文件记录的是 Zirconium。']);
      state = 'succeeded';
      expect((await post(second.api, '/api/chat/agent-turns/dispatch', native, { 'x-huahuo-chat-dispatch': dispatchId })).status).toBe(409);
      expect((await post(second.api, '/api/agents/huox/stream', native)).status).toBe(409);
      const history = await second.api.request('/api/memory/threads/' + threadId + '/messages?agentId=huox&perPage=100&orderBy=' + encodeURIComponent(JSON.stringify({ field: 'createdAt', direction: 'DESC' })), { headers });
      const saved = await history.json() as { messages: Array<{id: string; role: string; content: { metadata?: { huahuoFinishReason?: string } }}> };
      expect(saved.messages[0]?.role).toBe('user');
      expect(saved.messages.filter(item => item.role === 'user').map(item => item.id)).toEqual([runId]);
      expect(saved.messages.filter(item => item.content.metadata?.huahuoFinishReason === 'stop')).toHaveLength(1);
      expect(JSON.stringify(saved)).toContain('文件记录的是 Zirconium');
      const observed = await post(second.api, '/api/agents/huox/observe', { runId });
      expect(await observed.text()).toContain('文件记录的是 Zirconium');
      expect(modelRequests).toHaveLength(2);
    } finally { await second.close(); }
  });

  it('passes the prepared original and text to the model while native history keeps attachment IDs', async () => {
    const modelBaseUrl = 'http://127.0.0.1:44111/v1';
    const serverBaseUrl = 'http://127.0.0.1:44112';
    vi.resetModules();
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
    vi.stubEnv('CLIPROXY_BASE_URL', modelBaseUrl);
    vi.stubEnv('CLIPROXY_API_KEY', 'fixture');
    vi.stubEnv('CLIPROXY_MODEL', 'fixture');
    vi.stubEnv('HUAHUO_SERVER_BASE_URL', serverBaseUrl);
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');
    const owner = 'a0000000-0000-4000-8000-000000000001';
    const session = 'b0000000-0000-4000-8000-000000000002';
    const thread = 'c0000000-0000-4000-8000-000000000003';
    const runId = 'd0000000-0000-4000-8000-000000000004';
    const img = 'e0000000-0000-4000-8000-000000000005';
    const txt = 'f0000000-0000-4000-8000-000000000006';
    const signedUrl = 'https://assets.example/image.png?signature=temporary';
    const resignedUrl = 'https://assets.example/image.png?signature=historical';
    const text = '只允许模型读取的测试正文';
    const finalParagraph = '可读取正文的末段标记';
    const longAsset = '甲'.repeat(50_000);
    const selectedAsset = randomUUID();
    const receipts = [
      { resourceId: img, fileName: '原图.png', mimeType: 'image/png', kind: 'image', state: 'ready', url: signedUrl },
      { resourceId: txt, fileName: '标准.txt', mimeType: 'text/plain', kind: 'document', state: 'ready' },
    ];
    const modelRequests: ChatRequest[] = [];
    const internalRequests: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url === modelBaseUrl + '/chat/completions') {
        const body = await request.json() as ChatRequest;
        modelRequests.push(body);
        const current = body.messages.map(message => message.role).lastIndexOf('user');
        const input = JSON.stringify(body.messages.slice(current));
        if (input.includes('先不看原图')) {
          expect(input).not.toContain(signedUrl);
          return chatResponse(body, { role: 'assistant', content: '继续聊文字。' }, 'stop');
        }
        if (input.includes('再看最早的图片')) {
          if (body.messages.slice(current + 1).some(message => message.role === 'tool')) {
            expect(input).toContain(signedUrl);
            return chatResponse(body, { role: 'assistant', content: '已按需查看。' }, 'stop');
          }
          expect(input).not.toContain(signedUrl);
          expect(input).toContain('原图.png');
          return chatResponse(body, { role: 'assistant', tool_calls: [{
            id: 'history-image', type: 'function',
            function: { name: 'readChatMaterials', arguments: JSON.stringify({ labels: ['附件1'] }) },
          }] }, 'tool_calls');
        }
        if (input.includes('查看历史原图')) {
          return chatResponse(body, { role: 'assistant', content: '已查看历史原图。' }, 'stop');
        }
        if (JSON.stringify(body).includes('你是花火的语言风格')) {
          return chatResponse(body, { role: 'assistant', content: '风格改写已交付。' }, 'stop');
        }
        if (input.includes('通读历史文档')) {
          if (input.includes(finalParagraph)) {
            expect(input).toContain(text);
            return chatResponse(body, { role: 'assistant', content: '短文已读到末段。' }, 'stop');
          }
        }
        if (input.includes('用第二份文件改写') && !input.includes('风格改写已交付')) {
          const selector = body.tools?.find(tool => tool.function.name === 'agent-language-style');
          expect(selector).toBeDefined();
          expect(body.tool_choice).toEqual({ type: 'function', function: { name: 'agent-language-style' } });
          return chatResponse(body, { role: 'assistant', tool_calls: [{
            id: 'delegate-' + modelRequests.length, type: 'function',
            function: { name: selector!.function.name, arguments: JSON.stringify({ prompt: '用[附件2]作为样文进行改写。' }) },
          }] }, 'tool_calls');
        }
        if (body.messages.slice(current + 1).some(message => message.role === 'tool')) {
          return chatResponse(body, { role: 'assistant', content: '已核对附件。' }, 'stop');
        }
        return chatResponse(body, { role: 'assistant', tool_calls: [{
          id: 'attachment-call-' + modelRequests.length, type: 'function',
          function: { name: 'readChatMaterials', arguments: '{}' },
        }] }, 'tool_calls');
      }
      if (request.url === serverBaseUrl + '/internal/v1/content-assets/read') {
        expect(await request.json()).toEqual({ contentAssetId: selectedAsset });
        return Response.json({ success: true, data: {
          contentAssetId: selectedAsset, title: '长资产.pdf', partRevisionId: randomUUID(),
          text: longAsset, totalChars: 50_100, truncated: true,
        }, traceId: 'attachment-runtime' });
      }
      if (request.url.startsWith(serverBaseUrl + '/internal/v1/chat/attachments/')) {
        const body = await request.json() as {
          resourceId: string; statusOnly?: boolean;
          attachments: Array<{ resourceId: string; sourceMessageId?: string }>;
        };
        internalRequests.push({ url: request.url, body });
        const data = request.url.endsWith('/refs') ? { attachments: body.attachments.map(item => {
          const receipt = receipts.find(receipt => receipt.resourceId === item.resourceId);
          return receipt && item.resourceId === img && item.sourceMessageId ? { ...receipt, url: resignedUrl } : receipt;
        }) }
          : request.url.endsWith('/prepare') ? receipts[1]
            : body.resourceId === img ? { ...receipts[0], url: signedUrl }
              : { ...receipts[1], text: text + finalParagraph, totalChars: [...text + finalParagraph].length, truncated: false };
        return Response.json({ success: true, data, traceId: 'attachment-runtime' });
      }
      throw new Error('Unexpected fixture request: ' + request.url);
    }));
    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const { createChatAssetReferenceMiddleware } = await import('../src/mastra/routes/chat-asset-reference.ts');
    const { chatAttachmentMiddleware } = await import('../src/mastra/routes/chat-attachments.ts');
    const { huahuoAuth: auth, huahuoAuthMiddleware: identity } = await import('../src/auth/mastra-auth.js');
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const storage = await chatFixtureStorage('attachment-runtime');
    const runtime = new Mastra({
      agents: { huoxAgent }, gateways: { chatgptOpenAI: chatgptOpenAIGateway }, storage, logger: false,
      server: { auth, middleware: [identity, chatAttachmentMiddleware, createChatAssetReferenceMiddleware(huoxAgent)] },
    });
    const headers = { 'content-type': 'application/json', 'x-huahuo-user-id': owner,
      'x-huahuo-session-id': session, 'x-huahuo-auth-method': 'bearer' };
    try {
      const api = await createHonoServer(runtime);
      const prepare = (statusOnly = false) => api.request('/api/chat/attachments/prepare', { method: 'POST', headers,
        body: JSON.stringify({ threadId: thread, messageId: runId, resourceId: txt, statusOnly }) });
      const prepared = await prepare();
      expect(prepared.status, await prepared.text()).toBe(200);
      expect((await prepare(true)).status).toBe(200);
      expect(modelRequests).toHaveLength(0);
      const attachments = [{ resourceId: img }, { resourceId: txt }];
      const response = await api.request('/api/agents/huox/stream', { method: 'POST', headers,
        body: JSON.stringify({ runId, memory: { thread }, messages: [{
          id: runId, role: 'user', parts: [{ type: 'text', text: '对照两份附件' }], metadata: { attachments },
        }] }),
      });
      const answer = await response.text();
      expect(response.status, answer).toBe(200);
      expect(answer).toContain('已核对附件');
      expect(answer).not.toContain(signedUrl);
      expect(answer).not.toContain(text);
      expect(JSON.stringify(modelRequests[0])).toContain(signedUrl);
      expect(JSON.stringify(modelRequests[1])).toContain(text);
      const observed = await api.request('/api/agents/huox/observe', { method: 'POST', headers,
        body: JSON.stringify({ runId }), signal: AbortSignal.timeout(3000) });
      const replay = await observed.text();
      expect(observed.status, replay).toBe(200);
      expect(replay).toContain('已核对附件');
      expect(replay).not.toContain(signedUrl);
      expect(replay).not.toContain(text);
      expect(modelRequests).toHaveLength(2);
      expect(internalRequests.map(request => request.url.split('/').at(-1)))
        .toEqual(['prepare', 'prepare', 'refs', 'read']);
      const history = await api.request('/api/memory/threads/' + thread + '/messages?agentId=huox', { headers });
      const stored = await history.text();
      expect(history.status, stored).toBe(200);
      expect(stored).toContain(img);
      expect(stored).toContain('标准.txt');
      expect(stored.indexOf(img)).toBeLessThan(stored.indexOf(txt));
      expect(stored).not.toContain(signedUrl);
      expect(stored).not.toContain(text);
      const memory = await storage.getStore('memory');
      const persisted = (await memory?.listMessagesById({ messageIds: [runId] }))?.messages[0];
      expect(persisted).toMatchObject({
        id: runId, threadId: thread, resourceId: owner,
        content: { metadata: { attachments: [
          { resourceId: img, fileName: '原图.png' },
          { resourceId: txt, fileName: '标准.txt' },
        ] } },
      });
      expect(JSON.stringify(persisted)).not.toContain(signedUrl);
      expect(JSON.stringify(persisted)).not.toContain(text);
      await new Promise(resolve => setTimeout(resolve, 35));
      const later = Date.now() - 25;
      await memory?.saveMessages({ messages: Array.from({ length: 24 }, (_, index) => ({
        id: randomUUID(), threadId: thread, resourceId: owner, role: index % 2 ? 'assistant' : 'user',
        createdAt: new Date(later + index),
        content: { format: 2, parts: [{ type: 'text', text: '之后的对话 ' + index }] },
      })) });
      const followUp = (content: string) => api.request('/api/agents/huox/stream', { method: 'POST', headers,
        body: JSON.stringify({ memory: { thread }, messages: [{ role: 'user', id: randomUUID(), content }] }),
      });
      const afterHistory = internalRequests.length;
      expect(await (await followUp('先不看原图，继续聊文字。')).text()).toContain('继续聊文字');
      expect(internalRequests).toHaveLength(afterHistory);
      const fetched = await (await followUp('再看最早的图片')).text();
      expect(fetched).toContain('已按需查看');
      expect(fetched).not.toContain(signedUrl);
      expect(internalRequests.slice(afterHistory).map(request => request.body)).toEqual([
        { resourceId: img, threadId: thread, messageId: runId },
      ]);
      const refer = (resourceId: string, sourceMessageId: string, options: {
        threadId?: string; userId?: string; question?: string;
      } = {}) => {
        const runId = randomUUID();
        return api.request('/api/agents/huox/stream', { method: 'POST',
          headers: { ...headers, 'x-huahuo-user-id': options.userId ?? owner },
          body: JSON.stringify({ runId, memory: { thread: options.threadId ?? thread }, messages: [{
            id: runId, role: 'user', parts: [{ type: 'text', text: options.question ?? '引用历史文档' }],
            metadata: { attachments: [{ resourceId, sourceMessageId }] },
          }] }),
        });
      };
      expect((await refer(txt, randomUUID())).status).toBe(404);
      expect((await refer(txt, runId, { threadId: randomUUID() })).status).toBe(404);
      expect((await refer(txt, runId, { userId: randomUUID() })).status).toBe(404);
      expect((await refer(randomUUID(), runId)).status).toBe(404);
      const beforeReference = internalRequests.length;
      const followed = await refer(txt, runId);
      expect(followed.status).toBe(200);
      expect(await followed.text()).toContain('已核对附件');
      expect(JSON.stringify(modelRequests.at(-1))).toContain(text);
      expect(JSON.stringify(modelRequests.at(-1))).not.toContain(signedUrl);
      expect(JSON.stringify(modelRequests.at(-1))).toContain('对照两份附件');
      expect(JSON.stringify(modelRequests.at(-1))).toContain('之后的对话 0');
      expect(JSON.stringify(modelRequests.at(-2))).not.toContain(finalParagraph);
      expect(internalRequests.slice(beforeReference).map(request => request.url.split('/').at(-1))).toEqual(['refs','read']);
      const creativeId = randomUUID();
      const delegated = await api.request('/api/agents/huox/stream', { method: 'POST', headers,
        body: JSON.stringify({ runId: creativeId, memory: { thread }, messages: [{
          id: creativeId, role: 'user', parts: [{ type: 'text', text: '所选能力：语言风格\n用第二份文件改写' }],
          metadata: { attachments: attachments.map(item => ({ ...item, sourceMessageId: runId })) },
        }] }),
      });
      expect(delegated.status).toBe(200);
      const delivery = await delegated.text();
      const specialist = modelRequests.find(request => JSON.stringify(request).includes('你是花火的语言风格'));
      expect(specialist, delivery).toBeDefined();
      expect(JSON.stringify(specialist)).toContain(text);
      expect(JSON.stringify(specialist)).not.toContain(resignedUrl);
      const oldImage = await refer(img, runId, { question: '查看历史原图' });
      expect(oldImage.status).toBe(200);
      const imageAnswer = await oldImage.text();
      expect(imageAnswer).toContain('已查看历史原图');
      expect(imageAnswer).not.toContain(resignedUrl);
      expect(JSON.stringify(modelRequests.at(-1))).toContain(resignedUrl);
      expect(JSON.stringify(modelRequests.at(-1))).not.toContain(signedUrl);
      const completeRead = await refer(txt, runId, { question: '通读历史文档' });
      const completeAnswer = await completeRead.text();
      expect(completeRead.status, completeAnswer).toBe(200);
      expect(completeAnswer).toContain('短文已读到末段');
      expect(completeAnswer).not.toContain(finalParagraph);
      expect(internalRequests.at(-1)?.body).toEqual({
        resourceId: txt, threadId: thread, messageId: expect.any(String),
      });
      const mixedId = randomUUID();
      const mixed = await api.request('/api/agents/huox/stream', { method: 'POST', headers,
        body: JSON.stringify({ runId: mixedId, memory: { thread }, messages: [{
          id: mixedId, role: 'user', parts: [{ type: 'text', text: '对照已有资产和历史附件' }],
          metadata: { assetReference: { contentAssetId: selectedAsset }, attachments: [{ resourceId: txt, sourceMessageId: runId }] },
        }] }),
      });
      const mixedAnswer = await mixed.text();
      expect(mixed.status, mixedAnswer).toBe(200);
      expect(mixedAnswer).not.toContain('data-chat-material-coverage');
      expect(mixedAnswer).toContain('已核对附件');
      const mixedModel = JSON.stringify(modelRequests.at(-1));
      expect(mixedModel).toContain('长资产.pdf');
      expect(mixedModel).toContain(text + finalParagraph);
      expect(mixedModel).toContain('甲'.repeat(100));
      expect(mixedModel).toContain(longAsset);
      expect(mixedModel).toContain('truncated');
      expect(mixedModel).not.toContain('totalChars');
      expect(mixedModel).not.toContain('usedChars');
    } finally {
      await runtime.shutdown();
      if ('close' in storage) await storage.close();
    }
  });
  it.each([
    ['', 'false', 'MASTRA_POSTGRES_PASSWORD_REQUIRED'],
    ['fixture-password', 'true', 'MASTRA_STORAGE_INIT_REQUIRED'],
  ])('refuses to start when required Kubernetes storage is unavailable (%#)', async (password, disabled, code) => {
    vi.resetModules();
    vi.stubEnv('METRICS_ENABLED', 'false');
    vi.stubEnv('MASTRA_POSTGRES_REQUIRED', 'true');
    vi.stubEnv('MASTRA_POSTGRES_PASSWORD', password);
    vi.stubEnv('MASTRA_DISABLE_STORAGE_INIT', disabled);
    try {
      await expect(import('../src/mastra/index.ts')).rejects.toThrow(code);
    } finally {
      vi.resetModules();
    }
  });

  it('runs HuoX through the custom gateway and RAG tool, and recalls persisted conversation history', async () => {
    const modelBaseUrl = 'http://127.0.0.1:44111/v1';
    const serverBaseUrl = 'http://127.0.0.1:44112';
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
    vi.stubEnv('CLIPROXY_BASE_URL', modelBaseUrl);
    vi.stubEnv('CLIPROXY_API_KEY', 'local-model-key');
    vi.stubEnv('CLIPROXY_MODEL', 'local-runtime-model');
    vi.stubEnv('HUAHUO_SERVER_BASE_URL', serverBaseUrl);
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');

    const modelRequests: Array<{ headers: Headers; body: ChatRequest }> = [];
    const ragRequests: Array<{ headers: Headers; body: unknown; signal: AbortSignal }> = [];
    const passage = 'Mastra upgrade evidence from the local fixture.';
    const documentKey = 'c0000000-0000-4000-8000-000000000009';
    const partRevisionId = 'd0000000-0000-4000-8000-000000000009';
    const evidence = { mode: 'hybrid', query: 'Mastra upgrade', results: [{
      documentKey, sourceType:'content_asset', sourceRevision:partRevisionId, partRevisionId,
      title:'Upgrade document', sourceStart:0, sourceEnd:passage.length, content:passage,
      displayMarkdown:passage, evidence:{child:passage}, context:null, images:[], keywordScore: 4,
    }] };
    const answer = 'The local knowledge evidence confirms the upgrade.';

    // Every outbound request is intercepted; unknown destinations fail without using the network.
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url === `${modelBaseUrl}/chat/completions`) {
        const body = await request.json() as ChatRequest;
        modelRequests.push({ headers: request.headers, body });
        const toolAlreadyReturned = body.messages.some(message => message.role === 'tool');
        if (toolAlreadyReturned) return chatResponse(body, { role: 'assistant', content: answer }, 'stop');
        return chatResponse(body, {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'rag-call',
            type: 'function',
            function: { name: 'huahuoRagQueryTool', arguments: JSON.stringify({ query: 'Mastra upgrade' }) },
          }],
        }, 'tool_calls');
      }
      if (request.url === `${serverBaseUrl}/internal/v1/rag/query`) {
        ragRequests.push({ headers: request.headers, body: await request.json(), signal: request.signal });
        return Response.json({ success: true, data: evidence, traceId: 'runtime-regression' });
      }
      throw new Error(`Unexpected outbound request in runtime regression: ${request.url}`);
    }));

    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const storage = new InMemoryStore({ id: 'runtime-regression' });
    const mastra = new Mastra({
      agents: { huoxAgent },
      editor: new MastraEditor(),
      gateways: { chatgptOpenAI: chatgptOpenAIGateway },
      storage,
      logger: false,
    });

    try {
      const requestContext = new RequestContext();
      const userId = 'a0000000-0000-4000-8000-000000000001';
      const sessionId = 'b0000000-0000-4000-8000-000000000002';
      applyTrustedIdentity(requestContext, readTrustedIdentity({
        'x-huahuo-user-id': userId, 'x-huahuo-session-id': sessionId,
        'x-huahuo-auth-method': 'bearer', 'x-trace-id': 'runtime-regression',
      }));
      const memory = { thread: 'upgrade-thread', resource: userId };
      const firstPrompt = 'Find the evidence for the Mastra upgrade.';
      const result = await huoxAgent.generate(firstPrompt, {
        requestContext,
        memory,
        maxSteps: 3,
        modelSettings: { maxRetries: 0 },
      });

      expect(result.text).toBe(answer);
      expect(modelRequests).toHaveLength(2);
      expect(modelRequests[0].headers.get('authorization')).toBe('Bearer local-model-key');
      expect(modelRequests[0].body.model).toBe('local-runtime-model');
      expect(modelRequests[0].body.tools?.some(tool => tool.function.name === 'huahuoRagQueryTool')).toBe(true);
      const liveMessages=JSON.stringify(modelRequests[1].body.messages);
      expect(liveMessages).toContain(documentKey);
      expect(liveMessages.split(passage)).toHaveLength(2);
      expect(ragRequests).toHaveLength(1);
      expect(ragRequests[0].headers.get('authorization')).toBeNull();
      expect(ragRequests[0].headers.get('x-huahuo-service-key')).toBeNull();
      expect(ragRequests[0].headers.get('x-huahuo-user-id')).toBe(userId);
      expect(ragRequests[0].headers.get('x-huahuo-session-id')).toBe(sessionId);
      expect(ragRequests[0].body).toEqual({ query: 'Mastra upgrade', mode: 'hybrid', topK: 10 });
      expect(ragRequests[0].signal.aborted).toBe(false);

      const agentMemory = await huoxAgent.getMemory();
      expect(agentMemory).toBeDefined();
      expect(await agentMemory!.getThreadById({ threadId: memory.thread }))
        .toMatchObject({ id: memory.thread, resourceId: memory.resource });
      const recalled = await agentMemory!.recall({ threadId: memory.thread, resourceId: memory.resource, perPage: false });
      expect(recalled.messages.some(message => message.role === 'user')).toBe(true);
      expect(JSON.stringify(recalled.messages)).toContain(answer);
      expect(JSON.stringify(recalled.messages)).not.toContain('Mastra upgrade evidence from the local fixture.');

      const followup = await huoxAgent.generate('What evidence did you just find?', {
        requestContext,
        memory,
        maxSteps: 1,
        modelSettings: { maxRetries: 0 },
      });
      expect(followup.text).toBe(answer);
      expect(modelRequests).toHaveLength(3);
      expect(JSON.stringify(modelRequests[2].body.messages)).toContain(firstPrompt);
      expect(JSON.stringify(modelRequests[2].body.messages)).toContain(answer);
      expect(ragRequests).toHaveLength(1);
    } finally {
      await mastra.shutdown();
    }
  }, 20_000);

  it('runs HuoX through Search, Fetch, and a final answer across a complete tool-call loop', async () => {
    const modelBaseUrl = 'http://127.0.0.1:44111/v1';
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
    vi.stubEnv('CLIPROXY_BASE_URL', modelBaseUrl);
    vi.stubEnv('CLIPROXY_API_KEY', 'local-model-key');
    vi.stubEnv('CLIPROXY_MODEL', 'local-runtime-model');
    vi.stubEnv('DEEPSEEK_API_KEY', 'local-web-key');
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');
    const modelRequests: ChatRequest[] = [];
    const webRequests: Array<{ url: string; body: unknown; authorization: string | null }> = [];
    const sourceUrl = 'https://example.org/source';
    const page = { title: 'Web evidence', content: '# Evidence\n\nSearch and Fetch can be reused by project agents.' };

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url === `${modelBaseUrl}/chat/completions`) {
        const body = await request.json() as ChatRequest;
        modelRequests.push(body);
        const toolMessages = body.messages.filter(message => message.role === 'tool');
        if (toolMessages.length >= 2) return chatResponse(body, { role: 'assistant', content: `The evidence is at ${sourceUrl}.` }, 'stop');
        const search = toolMessages.length === 0;
        return chatResponse(body, {
          role: 'assistant', content: null,
          tool_calls: [{
            id: search ? 'search-call' : 'fetch-call', type: 'function',
            function: {
              name: search ? 'onlineSearch' : 'urlFetch',
              arguments: JSON.stringify(search ? { query: 'Reusable Mastra tools', count: 1 } : { url: sourceUrl }),
            },
          }],
        }, 'tool_calls');
      }
      if (request.url.startsWith('https://api.deepseek.com/v1/tools/')) {
        webRequests.push({ url: request.url, body: await request.json(), authorization: request.headers.get('authorization') });
        return request.url.endsWith('/fetch') ? Response.json(page) : Response.json({ results: [{
          rerank_score: 2.8, title: page.title, url: sourceUrl, snippet: 'Reusable tools', summary: 'Read this source.',
          content: '', site_name: 'Example', site_icon: null, date: null, authority: 3,
        }] });
      }
      throw new Error(`Unexpected outbound request in web-tool regression: ${request.url}`);
    }));

    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const mastra = new Mastra({
      agents: { huoxAgent },
      gateways: { chatgptOpenAI: chatgptOpenAIGateway },
      storage: new InMemoryStore({ id: 'huox-web-regression' }),
      logger: false,
    });
    try {
      const result = await huoxAgent.generate('Find and read evidence.', {
        memory: { thread: 'web-thread', resource: 'web-user' },
        maxSteps: 3,
        modelSettings: { maxRetries: 0 },
      });
      expect(result.text).toContain(sourceUrl);
      expect(modelRequests).toHaveLength(3);
      expect(modelRequests[0].tools?.map(tool => tool.function.name)).toEqual(expect.arrayContaining([
        'huahuoRagQueryTool', 'onlineSearch', 'urlFetch',
      ]));
      expect(JSON.stringify(modelRequests[2].messages)).toContain('Search and Fetch can be reused');
      expect(webRequests).toEqual([
        { url: 'https://api.deepseek.com/v1/tools/search', body: { query: 'Reusable Mastra tools', count: 1, localization: '', need_content: false }, authorization: 'Bearer local-web-key' },
        { url: 'https://api.deepseek.com/v1/tools/fetch', body: { url: sourceUrl }, authorization: 'Bearer local-web-key' },
      ]);
      expect(Object.keys(mastra.listMCPServers() ?? {})).toEqual([]);
      await huoxAgent.generate('Now change topics.', {
        memory: { thread: 'web-thread', resource: 'web-user' }, maxSteps: 1, modelSettings: { maxRetries: 0 },
      });
      const nextRequest = JSON.stringify(modelRequests[3]!.messages);
      expect(nextRequest).not.toContain('Search and Fetch can be reused');
      expect(nextRequest).toContain(sourceUrl);
      const webHistory = await (await huoxAgent.getMemory())!.recall({ threadId: 'web-thread', resourceId: 'web-user' });
      expect(JSON.stringify(webHistory.messages)).not.toContain('Search and Fetch can be reused');
    } finally {
      await mastra.shutdown();
    }
  }, 20_000);


  it('only describes the relevant read modes once per type without fetching the references', async () => {
    const { materialPrompt } = await import('../src/mastra/chat-attachment-turn.ts');
    const resolve = vi.fn(async () => { throw new Error('must not read while building the hint'); });
    const file = { label: '附件1', title: '资料.pdf', kind: 'document' as const, resolve };
    const photo = { label: '附件2', title: '照片.jpg', kind: 'image' as const, resolve };
    const attached = materialPrompt([], [{ ...photo, url: new URL('https://example.com/1'), mediaType: 'image/jpeg' }]);
    expect(attached).toContain('图片已附');
    expect(attached).not.toContain('readChatMaterials');
    const historical = materialPrompt([photo]);
    expect(historical).toContain('查看历史原图用 summary');
    expect(historical).not.toContain('search');
    const mixed = materialPrompt([file, photo, { ...file, label: '附件3', title: '合同.docx' }]);
    expect(mixed.match(/search/g)).toHaveLength(1);
    expect(mixed).toContain('查看历史原图用 summary');
    expect(mixed).not.toContain('文章和转写');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('forwards an entire authorized read only to the turn holding its receipt', async () => {
    const { hydrateMaterialReads } = await import('../src/mastra/chat-attachment-turn.ts');
    const text = '原文💡'.repeat(150_000) + '请保留的原文末句。';
    const receiptId = randomUUID();
    const tool = { role: 'tool' as const, content: [{ type: 'tool-result' as const, toolName: 'readChatMaterials',
      toolCallId: 'read', output: { type: 'text' as const, value: JSON.stringify({ receiptId }) } }] };
    const user = { role: 'user' as const, content: [{ type: 'text' as const, text: '核实原文' }] };
    const prompt = [tool, user, tool];
    const turn = { userText: '核实原文', inherited: false, documents: [], images: [],
      reads: new Map([[receiptId, [{ label: '附件1', title: 'large.txt', text }]]]) };
    const result = hydrateMaterialReads(prompt, turn, ['附件1']);
    expect(result[0]).toEqual(tool);
    expect(JSON.stringify(result[2])).toContain(text);
    expect(hydrateMaterialReads(prompt, turn, ['附件2'])).toEqual(prompt);
    expect(hydrateMaterialReads(prompt, { ...turn, reads: undefined })).toEqual(prompt);
    expect(JSON.stringify(prompt)).not.toContain('原文末句');
  });

  it.each([false, true])('sends referenced creative asset images to the model in article order (mixed=%s)', async mixed => {
    vi.resetModules();
    const modelBase = 'http://127.0.0.1:44141/v1', serverBase = 'http://127.0.0.1:44142';
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
    vi.stubEnv('CLIPROXY_BASE_URL', modelBase);
    vi.stubEnv('CLIPROXY_API_KEY', 'fixture');
    vi.stubEnv('CLIPROXY_MODEL', 'fixture');
    vi.stubEnv('HUAHUO_SERVER_BASE_URL', serverBase);
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');
    const owner = randomUUID(), session = randomUUID(), asset = randomUUID(), message = randomUUID();
    const imageA = 'https://fixture.oss-cn-beijing.aliyuncs.com/a.png?x-oss-signature=a';
    const imageB = 'https://fixture.oss-cn-beijing.aliyuncs.com/b.png?x-oss-signature=b';
    const modelContent = [
      { type: 'text', text: mixed ? '调整前' : '标题：测试' },
      { type: 'image', imageUrl: imageA, mimeType: 'image/png' },
      ...(mixed ? [{ type: 'text', text: '调整后' }, { type: 'image', imageUrl: imageB, mimeType: 'image/png' }] : []),
    ];
    const raw = '<KBIMAGE uuid="' + randomUUID() + '" />';
    const expected = modelContent.map(part => part.type === 'image'
      ? { type: 'image_url', image_url: { url: part.imageUrl } } : part);
    const requests: ChatRequest[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url === serverBase + '/internal/v1/content-assets/read') {
        expect(request.headers.get('x-huahuo-user-id')).toBe(owner);
        expect(await request.json()).toEqual({ contentAssetId: asset });
        return Response.json({ success: true, data: { contentAssetId: asset, title: '测量记录',
          partRevisionId: randomUUID(), text: raw, totalChars: raw.length, truncated: false, modelContent }, traceId: 'fixture' });
      }
      if (request.url === modelBase + '/chat/completions') {
        const body = await request.json() as ChatRequest;
        requests.push(body);
        if (body.messages.some(item => item.role === 'tool')) {
          const user = body.messages.filter(item => item.role === 'user').at(-1);
          expect(user?.content).toBeInstanceOf(Array);
          expect((user!.content as unknown[]).slice(-expected.length)).toEqual(expected);
          expect(JSON.stringify(body.messages)).not.toContain(raw);
          return chatResponse(body, { role: 'assistant', content: '已查看文章原图' }, 'stop');
        }
        return chatResponse(body, { role: 'assistant', tool_calls: [{
          id: 'creative-read', type: 'function', function: { name: 'readChatMaterials', arguments: '{}' },
        }] }, 'tool_calls');
      }
      throw new Error('Unexpected fixture request: ' + request.url);
    }));
    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const { createChatAssetReferenceMiddleware } = await import('../src/mastra/routes/chat-asset-reference.ts');
    const { huahuoAuth: auth, huahuoAuthMiddleware: identity } = await import('../src/auth/mastra-auth.js');
    const runtime = new Mastra({ agents: { huoxAgent }, gateways: { chatgptOpenAI: chatgptOpenAIGateway },
      storage: new InMemoryStore({ id: 'creative-vision' }), logger: false,
      server: { auth, middleware: [identity, createChatAssetReferenceMiddleware(huoxAgent)] } });
    try {
      const api = await createHonoServer(runtime);
      const thread = randomUUID();
      const headers = { 'content-type': 'application/json', 'x-huahuo-user-id': owner,
        'x-huahuo-session-id': session, 'x-huahuo-auth-method': 'bearer' };
      const response = await api.request('/api/agents/huox/stream', { method: 'POST', headers, body: JSON.stringify({
        messages: [{ id: message, role: 'user', parts: [{ type: 'text', text: '图中记录是什么？' }],
          metadata: { assetReference: { contentAssetId: asset } } }],
        memory: { thread }, modelSettings: { maxRetries: 0 },
      }) });
      const stream = await response.text();
      expect(response.status, stream).toBe(200);
      expect(stream).toContain('已查看文章原图');
      expect(requests).toHaveLength(2);
      const history = await api.request('/api/memory/threads/' + thread + '/messages?agentId=huox', { headers });
      expect(history.status).toBe(200);
      expect(await history.text()).not.toContain('x-oss-signature');
      expect(stream).not.toContain('x-oss-signature');
    } finally {
      await runtime.shutdown();
    }
  }, 20_000);

  it('uses a shared file version for attachment and asset references and lets the model read by intent', async () => {
    vi.resetModules();
    const modelBaseUrl = 'http://127.0.0.1:44131/v1';
    const serverBaseUrl = 'http://127.0.0.1:44132';
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
    vi.stubEnv('CLIPROXY_BASE_URL', modelBaseUrl);
    vi.stubEnv('CLIPROXY_API_KEY', 'fixture');
    vi.stubEnv('CLIPROXY_MODEL', 'fixture');
    vi.stubEnv('HUAHUO_SERVER_BASE_URL', serverBaseUrl);
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');
    const owner = randomUUID(), thread = randomUUID(), asset = randomUUID(), resource = randomUUID();
    const documentId = randomUUID(), runId = randomUUID(), revision = randomUUID();
    const leading = '开头正文只进入模型。';
    const tail = '检索目标在文末：QZ417。';
    const text = leading + '甲'.repeat(20_020) + tail;
    const version = createHash('sha256').update(text).digest('hex');
    const start = text.length - tail.length, end = text.length;
    const summary = '整体概览。\n### 最后一章 [' + start + ', ' + end + ')';
    const metadata = { documentId, documentVersion: version, offsetUnit: 'utf16',
      totalChars: [...text].length, sourceLength: text.length, chunkCount: 11 };
    const receipt = { resourceId: resource, fileName: '共享资料.txt', mimeType: 'text/plain',
      kind: 'document', state: 'ready' };
    const internalRequests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const specialtyRequests: ChatRequest[] = [];
    let prepared = false, calls = 0;
    let currentVersion = version;
    const callTool = (body: ChatRequest, args: unknown) => chatResponse(body, {
      role: 'assistant', tool_calls: [{ id: 'intent-' + ++calls, type: 'function',
        function: { name: 'readChatMaterials', arguments: JSON.stringify(args) } }],
    }, 'tool_calls');

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url === modelBaseUrl + '/chat/completions') {
        const body = await request.json() as ChatRequest;
        const current = body.messages.map(message => message.role).lastIndexOf('user');
        const currentText = JSON.stringify(body.messages[current]);
        const toolResults = body.messages.slice(current + 1).filter(message => message.role === 'tool');
        const label = currentText.includes('关联资产') ? '资产' : '附件1';
        if (body.messages.some(message => message.role === 'system' && JSON.stringify(message.content).includes('你是花火的语言风格'))) {
          specialtyRequests.push(body);
          if (!toolResults.length) {
            expect(currentText).toContain(documentId);
            expect(currentText).toContain('文档查细节用 search');
            expect(currentText).not.toContain('查看历史原图');
            expect(currentText.replaceAll('\\"', '"')).toContain('"summaryChars":' + summary.length);
            expect(currentText).not.toContain('整体概览。');
            expect(currentText).not.toContain(leading);
            expect(currentText).not.toContain(tail);
            return callTool(body, { labels: ['附件1'], mode: 'search', query: 'QZ417', limit: 3 });
          }
          expect(String(toolResults[0]?.content)).toContain(tail);
          return chatResponse(body, { role: 'assistant', content: '已使用检索到的文字改写。' }, 'stop');
        }
        if (currentText.includes('用文末样文改写')) {
          if (!toolResults.length) {
            expect(body.tool_choice).toEqual({ type: 'function', function: { name: 'agent-language-style' } });
            expect(currentText).not.toContain('整体概览。');
            return chatResponse(body, { role: 'assistant', tool_calls: [{
              id: 'delegate-intent-' + ++calls, type: 'function',
              function: { name: 'agent-language-style', arguments: JSON.stringify({ prompt: '使用 [附件1] 的文末样文改写。' }) },
            }] }, 'tool_calls');
          }
          expect(String(toolResults[0]?.content)).toContain('已使用检索到的文字改写');
          return chatResponse(body, { role: 'assistant', content: '专业改写已交付。' }, 'stop');
        }
        if (currentText.includes('再次核实之前的附件')) {
          expect(currentText).toContain('第4轮附件1');
          if (!toolResults.length) return callTool(body, { labels: ['第4轮附件1'], mode: 'summary' });
          expect(String(toolResults[0]?.content)).toContain('FILE_DOCUMENT_VERSION_CHANGED');
          expect(String(toolResults[0]?.content)).not.toContain('整体概览');
          return chatResponse(body, { role: 'assistant', content: '资料版本已变更。' }, 'stop');
        }
        if (currentText.includes('通读并查找')) {
          switch (toolResults.length) {
            case 0:
              expect(JSON.stringify(body.messages[current])).toContain(documentId);
              return callTool(body, { labels: [label], mode: 'summary' });
            case 1:
              expect(String(toolResults[0]?.content)).toContain('整体概览');
              expect(String(toolResults[0]?.content)).not.toContain(leading);
              return callTool(body, { labels: [label], mode: 'search', query: 'QZ417', limit: 3 });
            case 2:
              expect(String(toolResults[1]?.content)).toContain(tail);
              expect(String(toolResults[1]?.content)).toContain('"startOffset":' + start);
              return callTool(body, { labels: [label], mode: 'range', startOffset: start, endOffset: end });
            case 3:
              expect(String(toolResults[2]?.content)).toContain(tail);
              expect(String(toolResults[2]?.content)).toContain('"nextOffset":null');
              return callTool(body, { labels: [label], mode: 'full' });
            case 4:
              expect(String(toolResults[3]?.content)).toContain(leading);
              expect(String(toolResults[3]?.content)).toContain('"nextOffset":20000');
              expect(String(toolResults[3]?.content)).not.toContain(tail);
              return callTool(body, { labels: [label], mode: 'full', startOffset: 20_000 });
            default:
              expect(String(toolResults[4]?.content)).toContain(tail);
              expect(String(toolResults[4]?.content)).toContain('"nextOffset":null');
              return chatResponse(body, { role: 'assistant', content: '已按意图读完整份资料。' }, 'stop');
          }
        }
        if (!toolResults.length) return callTool(body, { labels: [label], mode: 'search', query: 'QZ417' });
        expect(String(toolResults[0]?.content)).toContain(tail);
        expect(String(toolResults[0]?.content)).toContain(version);
        return chatResponse(body, { role: 'assistant', content: '已经复用文件正文。' }, 'stop');
      }

      expect(request.headers.get('x-huahuo-user-id')).toBe(owner);
      const path = new URL(request.url).pathname;
      const body = await request.json() as Record<string, unknown>;
      internalRequests.push({ path, body });
      const respond = (data: unknown) => Response.json({ success: true, data, traceId: 'shared-file-intent-test' });
      if (path.endsWith('/prepare')) {
        expect(body.resourceId).toBe(resource);
        if (body.statusOnly) prepared = true;
        return respond(prepared ? receipt : { ...receipt, state: 'processing', taskId: documentId });
      }
      if (path.endsWith('/refs')) {
        expect(prepared).toBe(true);
        return respond({ attachments: [receipt] });
      }
      const identity = path.endsWith('/content-assets/read')
        ? { contentAssetId: asset, title: '共享资料', partRevisionId: revision } : receipt;
      expect(path === '/internal/v1/content-assets/read' || path === '/internal/v1/chat/attachments/read').toBe(true);
      if (path.endsWith('/content-assets/read')) expect(body.contentAssetId).toBe(asset);
      else {
        expect(body.resourceId).toBe(resource);
        expect(body.threadId).toBe(thread);
      }
      if (body.mode === undefined) return respond({ ...identity, ...metadata, documentVersion: currentVersion, mode: 'summary', text: summary, truncated: true });
      expect(body.documentVersion).toBe(version);
      if (body.mode === 'search') {
        expect(body.query).toBe('QZ417');
        return respond({ ...identity, ...metadata, mode: 'search', truncated: true,
          text: '[' + start + ', ' + end + ')\n' + tail, matches: [{
            chunkId: 'a'.repeat(64), startOffset: start, endOffset: end, text: tail, score: 1,
          }] });
      }
      const from = Number(body.startOffset ?? 0), requestedEnd = Number(body.endOffset ?? text.length);
      const to = Math.min(from + 20_000, requestedEnd);
      return respond({ ...identity, ...metadata, mode: body.mode, text: text.slice(from, to),
        startOffset: from, endOffset: to, nextOffset: to < requestedEnd ? to : null, truncated: from > 0 || to < text.length });
    }));

    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const { createChatAssetReferenceMiddleware } = await import('../src/mastra/routes/chat-asset-reference.ts');
    const { chatAttachmentMiddleware } = await import('../src/mastra/routes/chat-attachments.ts');
    const { huahuoAuth: auth, huahuoAuthMiddleware: identity } = await import('../src/auth/mastra-auth.js');
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const storage = await chatFixtureStorage('shared-file-intent');
    const runtime = new Mastra({
      agents: { huoxAgent }, gateways: { chatgptOpenAI: chatgptOpenAIGateway }, storage, logger: false,
      server: { auth, middleware: [identity, chatAttachmentMiddleware, createChatAssetReferenceMiddleware(huoxAgent)] },
    });
    const headers = { 'content-type': 'application/json', 'x-huahuo-user-id': owner,
      'x-huahuo-session-id': randomUUID(), 'x-huahuo-auth-method': 'bearer' };
    try {
      const api = await createHonoServer(runtime);
      const prepare = (statusOnly: boolean) => api.request('/api/chat/attachments/prepare', {
        method: 'POST', headers, body: JSON.stringify({ threadId: thread, messageId: runId, resourceId: resource, statusOnly }),
      });
      expect((await prepare(false)).status).toBe(202);
      expect((await prepare(true)).status).toBe(200);
      expect(calls).toBe(0);
      const send = async (id: string, question: string, metadata: unknown) => {
        const response = await api.request('/api/agents/huox/stream', { method: 'POST', headers,
          body: JSON.stringify({ runId: id, memory: { thread }, messages: [{
            id, role: 'user', parts: [{ type: 'text', text: question }], metadata,
          }] }) });
        const wire = await response.text();
        expect(response.status, wire).toBe(200);
        expect(wire).not.toContain(leading);
        expect(wire).not.toContain(tail);
        return wire;
      };
      expect(await send(runId, '通读并查找指定关键词', { attachments: [{ resourceId: resource }] })).toContain('已按意图读完整份资料');
      expect(internalRequests.filter(request => request.path.endsWith('/read')).map(request => request.body.mode))
        .toEqual([undefined, 'search', 'range', 'full', 'full']);
      expect(await send(randomUUID(), '引用附件找尾段', {
        attachments: [{ resourceId: resource, sourceMessageId: runId }],
      })).toContain('已经复用文件正文');
      expect(await send(randomUUID(), '读取关联资产', { assetReference: { contentAssetId: asset } })).toContain('已经复用文件正文');
      const beforeSpecialty = internalRequests.length;
      expect(await send(randomUUID(), '所选能力：语言风格\n用文末样文改写', {
        attachments: [{ resourceId: resource, sourceMessageId: runId }],
      })).toContain('专业改写已交付');
      expect(specialtyRequests).toHaveLength(2);
      expect(internalRequests.slice(beforeSpecialty).filter(request => request.path.endsWith('/read')).map(request => request.body.mode))
        .toEqual([undefined, 'search']);
      expect(internalRequests.filter(request => request.path.endsWith('/prepare'))).toHaveLength(2);
      const history = await api.request('/api/memory/threads/' + thread + '/messages?agentId=huox', { headers });
      const stored = await history.text();
      expect(history.status, stored).toBe(200);
      expect(stored).toContain(resource);
      expect(stored).toContain(asset);
      expect(stored).not.toContain(leading);
      expect(stored).not.toContain(tail);
      expect(stored).not.toContain('整体概览');
      expect(stored).toContain(version);
      currentVersion = 'b'.repeat(64);
      expect(await send(randomUUID(), '再次核实之前的附件', undefined)).toContain('资料版本已变更');
    } finally {
      await runtime.shutdown();
    }
  }, 20_000);
});
