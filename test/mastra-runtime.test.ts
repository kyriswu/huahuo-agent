import { Mastra } from '@mastra/core';
import { randomUUID } from 'node:crypto';
import { MastraEditor } from '@mastra/editor';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import type { ChunkType } from '@mastra/core/stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTrustedIdentity } from '../src/auth/mastra-auth.js';
import { readTrustedIdentity } from '../src/auth/trusted-identity.js';
import { createRequire } from 'node:module';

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
  tools?: Array<{ type: string; function: { name: string } }>;
  tool_choice?: unknown;
  thinking?: unknown;
};

function chatResponse(request: ChatRequest, message: ChatMessage, finishReason: string): Response {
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
  const chunks = [
    { ...common, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] },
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
    const delegate = () => call('agent-marketing', { prompt: 'INTERNAL_HANDOFF' });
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
        actions = [delegate(), ...(scenario.step ? [call('skill', { name: 'an-marketing' }),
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
        for (const wire of [live, observed]) {
          const chunks = frames(wire);
          if (scenario.status === 'failed') {
            expect(chunks).toContainEqual(expect.objectContaining({ type: 'tool-error',
              payload: expect.objectContaining({ toolName: 'agent-marketing' }) }));
          } else {
            expect(chunks).toContainEqual(expect.objectContaining({ type: 'tool-result',
              payload: expect.objectContaining({ toolName: 'agent-marketing',
                result: expect.objectContaining({ deliveryStatus: scenario.status }) }) }));
          }
          if (scenario.step) {
            const childEvents = chunks.filter(chunk => chunk.type === 'tool-output')
              .map(chunk => [chunk.payload.output.type, chunk.payload.output.payload?.toolName]);
            expect(childEvents).toEqual([['tool-call', 'skill'], ['tool-result', 'skill'],
              ['tool-call', 'skill_read'], ['tool-result', 'skill_read']]);
            expect(wire).not.toContain('INTERNAL_HANDOFF');
            expect(wire).not.toContain('references/student-dialogue.md');
          }
        }
        if (scenario.status === 'failed') expect(part.toolInvocation.state).toBe('output-error');
        else expect(part.toolInvocation.result.deliveryStatus).toBe(scenario.status);
        expect(assistant.content.metadata.huahuoFinishReason).toBe(scenario.parent.reason);
        if (scenario.step) {
          expect(part.toolInvocation.result.subAgentToolResults.map((step: { toolName: string }) => step.toolName))
            .toEqual(['skill', 'skill_read']);
          expect(JSON.stringify(requests.at(-1))).toContain(scenario.status === 'failed' ? '专业任务执行失败' : 'CHILD_NORMAL');
          expect(JSON.stringify(history)).not.toContain('INTERNAL_HANDOFF');
          expect(JSON.stringify(history)).not.toContain('references/student-dialogue.md');
        }
      }
    } finally {
      await runtime.shutdown();
    }
  });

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
    const oldChild = 'huox-marketing-' + 'a'.repeat(64);
    const markedChild = randomUUID();
    const storage = new InMemoryStore({ id: 'huox-history' });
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
      const positioningPath = '/api/memory/threads/' + positioningThread + '?agentId=deep-positioning';
      const renamed = await api.request(positioningPath, { method: 'PATCH', headers, body: JSON.stringify({ title: '定位续聊' }) });
      expect(renamed.status).toBe(200);
      expect(await renamed.json()).toMatchObject({ id: positioningThread, title: '定位续聊' });
      const removed = await api.request(positioningPath, { method: 'DELETE', headers });
      expect(removed.status).toBe(200);
      expect(await removed.json()).toEqual({ result: 'Thread deleted' });
    } finally {
      await runtime.shutdown();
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
    const hits = [
      { documentKey: first, title: '售后政策', content: '退货时限为七天。' },
      { documentKey: second, title: '门店指南', content: '请出示凭证 QZ417。' },
    ].map(row => ({ ...row, sourceType: 'content_asset', partRevisionId: revision, sourceStart: 0, sourceEnd: row.content.length }));
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.startsWith(modelOrigin + '/') && new URL(request.url).pathname.endsWith('/chat/completions')) {
        const body = await request.json() as ChatRequest;
        if (typeof body.tool_choice === 'object') expect(body.thinking).toEqual({ type: 'disabled' });
        modelRequests.push(body);
        const current = body.messages.map(message => message.role).lastIndexOf('user');
        const tool = body.messages.slice(current + 1).find(message => message.role === 'tool');
        if (tool) {
          return chatResponse(body, { role: 'assistant', content: String(tool.content).includes(prefix)
            ? '已核对退货时限。' : '查到两个来源。' }, 'stop');
        }
        starts.push(body);
        const name = body.tools?.some(tool => tool.function.name === 'readChatMaterials') ? 'readChatMaterials' : 'huahuoRagQueryTool';
        return chatResponse(body, { role: 'assistant', tool_calls: [{
          id: 'fixture-tool-' + starts.length, type: 'function', function: {
            name, arguments: name === 'readChatMaterials' ? '{}' : JSON.stringify({ query: '退货' }),
          },
        }] }, 'tool_calls');
      }
      if (request.url === serverBaseUrl + '/internal/v1/rag/query') {
        const input = await request.json() as Record<string, string>;
        queries.push(input);
        return Response.json({ success: true, data: {
          query: input.query, mode: input.mode, results: hits,
        }, traceId: 'asset-reference-test' });
      }
      if (request.url === serverBaseUrl + '/internal/v1/content-assets/read') {
        reads.push(await request.json());
        return Response.json({ success: true, data: {
          contentAssetId: first, title: '售后政策', partRevisionId: revision,
          text: prefix, totalChars: [...prefix].length, truncated: false,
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
      expect(sourceFrame).not.toContain(hits[0].content);
      const history = await api.request('/api/memory/threads/asset-thread/messages?agentId=huox', { headers });
      expect(history.status).toBe(200);
      const page = await history.json() as { messages: Array<{ id: string; role: string }> };
      const reply = page.messages.find(message => message.role === 'assistant')!;
      expect(reply).toBeDefined();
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
      expect(scopedStart.tools?.map(tool => tool.function.name)).toEqual(['readChatMaterials']);
      expect(scopedStart.tool_choice).toEqual({ type: 'function', function: { name: 'readChatMaterials' } });
      expect(starts[0]?.thinking).toBeUndefined();
      expect(JSON.stringify(modelRequests.at(-1)?.messages.at(-1))).toContain(prefix);
      const continued = await send([{ id: randomUUID(), role: 'user', content: '补充一下截止时间' }]);
      expect(await continued.text()).toContain('已核对退货时限');
      expect((await send(followup('跨会话读取'), 'another-thread')).status).toBe(404);
      const back = await send([{ id: randomUUID(), role: 'user', content: '请查整个资产库' }]);
      expect(await back.text()).toContain(second);
      expect(reads).toEqual([{ contentAssetId: first }, { contentAssetId: first }]);
      expect(queries).toEqual(Array(2).fill({ query: '退货', mode: 'hybrid', topK: 10 }));
    } finally {
      await runtime.shutdown();
    }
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
        const input = JSON.stringify(body);
        if (input.includes('查看历史原图')) {
          return chatResponse(body, { role: 'assistant', content: '已查看历史原图。' }, 'stop');
        }
        if (input.includes('你是花火的语言风格')) {
          return chatResponse(body, { role: 'assistant', content: '风格改写已交付。' }, 'stop');
        }
        if (input.includes('通读历史文档')) {
          if (input.includes(finalParagraph)) {
            expect(input).toContain(text);
            return chatResponse(body, { role: 'assistant', content: '短文已读到末段。' }, 'stop');
          }
        }
        if (body.messages.some(message => message.role === 'tool')) {
          if (input.includes('用第二份文件改写') && !input.includes('风格改写已交付')) {
            const selector = body.tools?.find(tool => tool.function.name === 'agent-language-style');
            expect(selector).toBeDefined();
            return chatResponse(body, { role: 'assistant', tool_calls: [{
              id: 'delegate-' + modelRequests.length, type: 'function',
              function: { name: selector!.function.name, arguments: JSON.stringify({ prompt: '用[附件2]作为样文进行改写。' }) },
            }] }, 'tool_calls');
          }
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
    const postgresUrl = process.env.MASTRA_TEST_CHAT_DATABASE_URL;
    const storage = postgresUrl ? await (async () => {
      const connection = new URL(postgresUrl);
      if (connection.protocol !== 'postgresql:' || connection.hostname !== '127.0.0.1' ||
        !/^\/huahuo_agent_chat_test_[a-f0-9]+$/u.test(connection.pathname)) throw new Error('ISOLATED_POSTGRES_FIXTURE_REQUIRED');
      const { PostgresStore } = await import('@mastra/pg');
      return new PostgresStore({ id: 'attachment-runtime', connectionString: postgresUrl });
    })() : new InMemoryStore({ id: 'attachment-runtime' });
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
      expect(mixedModel).not.toContain(longAsset);
      expect(mixedModel).not.toContain('totalChars');
      expect(mixedModel).not.toContain('usedChars');
    } finally {
      await runtime.shutdown();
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
    const evidence = { mode: 'hybrid', query: 'Mastra upgrade', results: [{ id: 'upgrade-doc', text: 'Mastra upgrade evidence from the local fixture.' }] };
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
      expect(JSON.stringify(modelRequests[1].body.messages)).toContain('upgrade-doc');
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
    } finally {
      await mastra.shutdown();
    }
  }, 20_000);

  it('runs the existing deterministic weather workflow without a model or database', async () => {
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('The weather workflow must not make network requests'); }));
    const { weatherWorkflow } = await import('../src/mastra/workflows/weather-workflow.ts');
    const mastra = new Mastra({
      workflows: { weatherWorkflow },
      storage: new InMemoryStore({ id: 'weather-regression' }),
      logger: false,
    });
    try {
      const run = await weatherWorkflow.createRun();
      const result = await run.start({ inputData: { city: 'Shanghai' } });
      expect(result.status).toBe('success');
      if (result.status !== 'success') throw new Error(`Unexpected workflow status: ${result.status}`);
      expect(result.result).toEqual({ message: 'The example forecast for Shanghai is sunny and 21°C.' });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      await mastra.shutdown();
    }
  });
});
