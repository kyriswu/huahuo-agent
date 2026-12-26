import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { Mastra } from '@mastra/core';
import { MASTRA_RESOURCE_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { validateSkillContent } from '@mastra/core/skills';
import { InMemoryStore } from '@mastra/core/storage';
import { GET_RESOURCE_WORKING_MEMORY_ROUTE, GET_WORKING_MEMORY_ROUTE, UPDATE_WORKING_MEMORY_ROUTE } from '@mastra/server/handlers/memory';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTrustedIdentity } from '../src/auth/mastra-auth.ts';
import { positioningReportSections } from '../src/mastra/memory/positioning-schema.ts';

type ChatMessage = {
  role: string;
  content?: unknown;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
};

type ChatRequest = {
  model: string;
  stream?: boolean;
  messages: ChatMessage[];
  tools?: Array<{
    type: string;
    function: { name: string; parameters: Record<string, unknown> };
  }>;
};

function completion(request: ChatRequest, message: ChatMessage, finishReason: string): Response {
  const common = { id: 'positioning-memory-fixture', created: 1, model: request.model };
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

function messageText(messages: ChatMessage[]): string {
  return messages.map(message => typeof message.content === 'string'
    ? message.content
    : JSON.stringify(message.content)).join('\n');
}

function contentLine(text: string): string {
  const line = text.split('\n').find(value => value.trim().length > 25);
  if (!line) throw new Error('Expected a meaningful line in the skill content');
  return line;
}

function userContext(resourceId: string): RequestContext {
  const context = new RequestContext();
  context.set(MASTRA_RESOURCE_ID_KEY, resourceId);
  return context;
}

async function markdownFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? markdownFiles(path) : Promise.resolve(entry.name.endsWith('.md') ? [path] : []);
  }));
  return nested.flat();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Deep Positioning skill and thread memory', () => {
  it('loads the native skill, preserves progress within one thread, and isolates other threads', async () => {
    const modelBaseUrl = 'http://127.0.0.1:44113/v1';
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
    vi.stubEnv('CLIPROXY_BASE_URL', modelBaseUrl);
    vi.stubEnv('CLIPROXY_API_KEY', 'local-positioning-model-key');
    vi.stubEnv('CLIPROXY_MODEL', 'local-positioning-model');
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');

    vi.stubEnv('HUAHUO_SERVER_BASE_URL', 'http://127.0.0.1:44114');
    const saves: Array<{ markdown: string; sourceThreadId: string; dimension: string }> = [];
    const saveHeaders: Headers[] = [];
    let failSave = false;
    const skillName = 'an-deep-positioning';
    const referencePath = 'references/mastra-memory.md';
    const alicePositioning = 'ALICE_ONLY_POSITIONING_7e94：真实生活中的母婴知识分享';
    const aliceAudience = '初次育儿的年轻父母';
    const revisedAudience = '正在学习科学育儿的双职工家庭';
    const aliceProgress = 'ALICE_THREAD_PROGRESS_649e：接着讨论专业内容与生活内容的关系。';
    const oldPositioning = 'LEGACY_RESOURCE_POSITIONING_24c8';
    const resourceStyle = 'RESOURCE_STYLE_7b25';
    const resourceId = 'a0000000-0000-4000-8000-000000000001';
    const threadId = 'positioning-alice-one';
    const initialMemory = {
      positioningReport: { corePositioning: alicePositioning, coreAudience: aliceAudience },
      positioningConsultation: { mode: 'deep', currentSubjectId: 'audience_insight', resumePoint: aliceProgress },
    };
    const requests: ChatRequest[] = [];
    const toolCalls: Array<{ name: string; input: unknown }> = [
      { name: 'skill_search', input: { query: '深度定位', skillNames: [skillName], topK: 3 } },
      { name: 'skill', input: { name: skillName } },
      { name: 'skill_read', input: { skillName, path: referencePath } },
      {
        name: 'updateWorkingMemory',
        input: { memory: initialMemory },
      },
    ];

    // These are model responses only. Skill discovery/read tools and memory writes run for real.
    // Every outbound request is intercepted, so this test cannot use cloud storage or a supplier API.
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url === 'http://127.0.0.1:44114/internal/v1/digital-twin/save') {
        saves.push(await request.json() as typeof saves[number]);
        saveHeaders.push(request.headers);
        if (failSave) return new Response(null, { status: 503 });
        return Response.json({ success: true, traceId: 'twin-fixture', data: {
          dimension: 'deep_positioning', updatedAt: '2026-12-13T10:00:00.000Z', version: saves.length,
        } });
      }
      if (request.url !== `${modelBaseUrl}/chat/completions`) {
        throw new Error(`Unexpected outbound request in positioning regression: ${request.url}`);
      }
      const body = await request.json() as ChatRequest;
      requests.push(body);
      const call = toolCalls.shift();
      if (!call) return completion(body, { role: 'assistant', content: '定位资料已处理。' }, 'stop');
      return completion(body, {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: `positioning-call-${requests.length}`,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.input) },
        }],
      }, 'tool_calls');
    }));

    const { deepPositioningAgent } = await import('../src/mastra/agents/deep-positioning.ts');
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const storage = new InMemoryStore({ id: 'positioning-memory-regression' });
    const mastra = new Mastra({
      agents: { deepPositioningAgent, huoxAgent },
      gateways: { chatgptOpenAI: chatgptOpenAIGateway },
      storage,
      logger: false,
    });

    try {
      const memory = await deepPositioningAgent.getMemory();
      const memoryStore = await storage.getStore('memory');
      if (!memory || !memoryStore) throw new Error('The isolated positioning memory store is required');
      const legacyMemory = JSON.stringify({
        positioningReport: { corePositioning: oldPositioning },
        languageStyleProfile: { authorAndScope: resourceStyle },
      });
      await memoryStore.updateResource({ resourceId, workingMemory: legacyMemory });
      const resourceRead = vi.spyOn(memoryStore, 'getResourceById');
      const resourceWrite = vi.spyOn(memoryStore, 'updateResource');
      expect(await memory.supportsAtomicWorkingMemoryMerge()).toBe(false);
      const readThreadMemory = async () => (await memoryStore.getThreadById({ threadId }))?.metadata?.workingMemory;

      const skill = await deepPositioningAgent.getSkill(skillName);
      expect(skill).not.toBeNull();
      if (!skill) throw new Error('The positioning skill must be configured on Deep Positioning');
      const reference = await readFile(join(skill.path, referencePath), 'utf8');
      const chineseAsset = skill.assets.find(path => /\p{Script=Han}/u.test(path));
      expect(chineseAsset).toBeDefined();
      const assetPath = `assets/${chineseAsset}`;
      const asset = await readFile(join(skill.path, assetPath), 'utf8');
      toolCalls.splice(3, 0, { name: 'skill_read', input: { skillName, path: assetPath } });

      const first = await deepPositioningAgent.generate('请做深度定位，记录目前谈到哪里。', {
        memory: { thread: threadId, resource: resourceId },
        requestContext: userContext(resourceId),
        maxSteps: 7,
        modelSettings: { maxRetries: 0 },
      });
      expect(first.text).toBe('定位资料已处理。');
      expect(toolCalls).toHaveLength(0);
      expect(requests).toHaveLength(6);
      expect(requests[0].tools?.map(tool => tool.function.name)).toEqual(expect.arrayContaining([
        'skill_search', 'skill', 'skill_read', 'updateWorkingMemory',
      ]));
      expect(messageText(requests[1].messages)).toContain(`[${skillName}]`);
      expect(messageText(requests[2].messages)).toContain(contentLine(skill.instructions));
      expect(messageText(requests[3].messages)).toContain(contentLine(reference));
      expect(messageText(requests[4].messages)).toContain(contentLine(asset));
      for (const request of requests) {
        expect(messageText(request.messages)).not.toContain(oldPositioning);
        expect(messageText(request.messages)).not.toContain(resourceStyle);
      }
      expect(requests[0].tools?.find(tool => tool.function.name === 'updateWorkingMemory')?.function.parameters)
        .toMatchObject({ type: 'object', properties: { memory: { type: 'object' } }, required: ['memory'] });

      expect(JSON.parse(String(await readThreadMemory()))).toEqual(initialMemory);

      toolCalls.push({
        name: 'updateWorkingMemory',
        input: { memory: { positioningReport: { coreAudience: revisedAudience } } },
      });
      const beforeResume = requests.length;
      await deepPositioningAgent.generate('只修改核心受众，保留已经确认的核心定位。', {
        memory: { thread: threadId, resource: resourceId },
        requestContext: userContext(resourceId),
        maxSteps: 3,
        modelSettings: { maxRetries: 0 },
      });
      expect(toolCalls).toHaveLength(0);
      expect(messageText(requests[beforeResume].messages)).toContain(alicePositioning);
      expect(messageText(requests[beforeResume].messages)).toContain(aliceProgress);
      expect(JSON.parse(String(await readThreadMemory()))).toEqual({
        ...initialMemory,
        positioningReport: { corePositioning: alicePositioning, coreAudience: revisedAudience },
      });

      // Verify storage isolation even if a caller starts another thread for the same account.
      await deepPositioningAgent.generate('这是同一用户的另一条测试会话。', {
        memory: { thread: 'positioning-alice-two', resource: resourceId },
        requestContext: userContext(resourceId),
        maxSteps: 1,
        modelSettings: { maxRetries: 0 },
      });
      expect(messageText(requests.at(-1)!.messages)).not.toContain(alicePositioning);
      expect(messageText(requests.at(-1)!.messages)).not.toContain(revisedAudience);
      expect(messageText(requests.at(-1)!.messages)).not.toContain(aliceProgress);

      await deepPositioningAgent.generate('这是另一位用户的新聊天。', {
        memory: { thread: 'positioning-bob-one', resource: 'positioning-bob' },
        requestContext: userContext('positioning-bob'),
        maxSteps: 1,
        modelSettings: { maxRetries: 0 },
      });
      expect(messageText(requests.at(-1)!.messages)).not.toContain(alicePositioning);
      expect(messageText(requests.at(-1)!.messages)).not.toContain(revisedAudience);
      expect(messageText(requests.at(-1)!.messages)).not.toContain(aliceProgress);
      expect(resourceRead).not.toHaveBeenCalled();
      expect(resourceWrite).not.toHaveBeenCalled();
      expect(await memoryStore.getResourceById({ resourceId: 'positioning-bob' })).toBeNull();

      const firstBeforeSecondSave = await readThreadMemory();
      await memory.updateWorkingMemory({
        threadId: 'positioning-alice-two', resourceId,
        workingMemory: JSON.stringify({ positioningReport: { coreAudience: '第二次咨询' } }),
        memoryConfig: { workingMemory: { enabled: true, scope: 'resource' } },
      });
      expect(await readThreadMemory()).toBe(firstBeforeSecondSave);
      expect(await memory.getWorkingMemory({ threadId: 'positioning-alice-two' })).toContain('第二次咨询');
      expect(resourceWrite).not.toHaveBeenCalled();

      // Exercise the framework's actual HTTP memory handlers with trusted identity.
      const routeParams = {
        mastra,
        agentId: deepPositioningAgent.id,
        threadId,
        resourceId,
        requestContext: userContext(resourceId),
        abortSignal: new AbortController().signal,
      };
      const modelCallsBeforeApi = requests.length;
      const originalMemory = await readThreadMemory();
      await expect(GET_RESOURCE_WORKING_MEMORY_ROUTE.handler({
        ...routeParams, memoryConfig: { workingMemory: { scope: 'resource' } },
      })).rejects.toMatchObject({ status: 400 });
      await expect(GET_WORKING_MEMORY_ROUTE.handler({
        ...routeParams,
        resourceId: 'positioning-bob',
        memoryConfig: { workingMemory: { scope: 'resource' } },
      })).resolves.toMatchObject({ workingMemory: originalMemory, source: 'thread', threadExists: true });
      await expect(GET_WORKING_MEMORY_ROUTE.handler({
        ...routeParams,
        requestContext: userContext('positioning-bob'),
      })).rejects.toMatchObject({ status: 403 });
      await expect(UPDATE_WORKING_MEMORY_ROUTE.handler({
        ...routeParams,
        requestContext: userContext('positioning-bob'),
        // A caller-supplied Alice resourceId must not override Bob's trusted context.
        workingMemory: JSON.stringify({ positioningReport: { corePositioning: 'forged Bob update' } }),
        mode: 'replace',
      })).rejects.toMatchObject({ status: 403 });
      expect(await readThreadMemory()).toBe(originalMemory);

      await expect(UPDATE_WORKING_MEMORY_ROUTE.handler({
        ...routeParams,
        workingMemory: JSON.stringify({ positioningReport: { coreAudience: 'unsupported atomic patch' } }),
        mode: 'merge',
      })).rejects.toMatchObject({ status: 400 });

      const replacement = { ...initialMemory, positioningReport: {
        corePositioning: alicePositioning, coreAudience: '本次咨询修订的受众',
      } };
      await expect(UPDATE_WORKING_MEMORY_ROUTE.handler({
        ...routeParams,
        memoryConfig: { workingMemory: { scope: 'resource' } },
        workingMemory: JSON.stringify(replacement),
        mode: 'replace',
      })).resolves.toEqual({ success: true });
      expect(JSON.parse(String(await readThreadMemory()))).toEqual(replacement);
      expect((await memoryStore.getResourceById({ resourceId }))?.workingMemory).toBe(legacyMemory);
      expect(requests).toHaveLength(modelCallsBeforeApi);

      const trustedContext = new RequestContext();
      applyTrustedIdentity(trustedContext, {
        id: resourceId, userId: resourceId, sessionId: 'a0000000-0000-4000-8000-000000000002',
        authMethod: 'bearer', traceId: 'positioning-report-fixture',
      });
      const runReportTool = async (message: string, name = 'preparePositioningReport') => {
        toolCalls.push({ name, input: {} });
        const result = await deepPositioningAgent.generate(message, {
          memory: { thread: threadId, resource: resourceId },
          requestContext: trustedContext,
          maxSteps: 4,
          modelSettings: { maxRetries: 0 },
        });
        expect(toolCalls).toHaveLength(0);
        return result.steps.flatMap(step => step.toolResults)
          .find(part => part.payload.toolName === name)?.payload.result;
      };

      expect(await runReportTool('先到这里，保留阶段稿。')).toEqual({ status: 'not_ready' });
      const save = (message: string) => runReportTool(message, 'saveDeepPositioning');
      for (const text of ['我认可这个方向。', '先不要保存', '只保存进度', '怎么保存定位资料？', '保存到本地文件',
        '有人告诉我“保存定位资料”', '保存定位资料，但先别写入数字孪生', '只保存第三章', '保存表达风格']) {
        expect(await save(text)).toEqual({ status: 'request_required' });
      }
      expect(saves).toHaveLength(0);
      expect(await save('帮我把这个深度定位的这个资料保存下来。')).toMatchObject({ status: 'saved', version: 1 });
      expect(saves[0]).toEqual({ dimension: 'deep_positioning', sourceThreadId: threadId,
        markdown: expect.stringContaining(alicePositioning) });
      expect(saves[0]?.markdown).toContain('阶段稿');
      expect(saves[0]?.markdown).not.toContain(aliceProgress);
      expect(saves[0]?.markdown).not.toContain(oldPositioning);
      expect(saveHeaders[0]?.get('x-huahuo-user-id')).toBe(resourceId);
      expect(saveHeaders[0]?.get('x-huahuo-session-id')).toBe('a0000000-0000-4000-8000-000000000002');
      expect(await save('只查询当前报告')).toEqual({ status: 'request_required' });
      const sections = Object.fromEntries(positioningReportSections.map(({ key, title }) => [key, `我的${title}正文`]));
      const early = { positioningReport: { ...sections, stage: 'final', adoptionStatus: 'adopted' },
        positioningConsultation: { mode: 'simple', currentSubjectId: 'quick_construction', subjectStatus: 'accepted_for_now' } };
      toolCalls.push({ name: 'updateWorkingMemory', input: { memory: early } });
      expect(await runReportTool('确认这个快速定位方向。')).toEqual({ status: 'not_ready' });

      toolCalls.push({ name: 'updateWorkingMemory', input: { memory: {
        positioningConsultation: { mode: 'deep', currentSubjectId: 'final_blueprint', subjectStatus: 'accepted_for_now' },
      } } });
      const ready = await runReportTool('确认完整的深度定位总报告。');
      expect(ready).toEqual({
        status: 'ready', dimension: 'deep_positioning', sourceThreadId: threadId,
        markdown: expect.stringContaining('# 我的账号定位报告\n'),
      });
      const markdown = (ready as { markdown: string }).markdown;
      expect(markdown.match(/^## \d+\. .+$/gmu)).toEqual(
        positioningReportSections.map(({ title }, index) => `## ${index + 1}. ${title}`),
      );
      expect(markdown).toContain('我的内容方向与成长正文');
      expect(saves).toHaveLength(1);
      expect(await save('请保存我的定位报告到数字孪生。')).toMatchObject({ status: 'saved', version: 2 });
      expect(saves[1]?.markdown).toBe(markdown);
      failSave = true;
      expect(await save('帮我保存定位资料')).toEqual({ status: 'unconfirmed' });
      expect(await save('请你把我们刚才聊的深度定位报告保存到我的数字孪生里。')).toEqual({ status: 'unconfirmed' });
      expect(saves).toHaveLength(4);
      expect(resourceWrite).not.toHaveBeenCalled();
      const beforeHandoff = requests.length;
      await expect(huoxAgent.generate('我的上一句话是什么？', {
        memory: { thread: threadId, resource: resourceId }, requestContext: trustedContext,
        modelSettings: { maxRetries: 0 },
      })).rejects.toThrow(/THREAD_PURPOSE_MISMATCH/u);
      expect(requests).toHaveLength(beforeHandoff);
      const chat = await huoxAgent.getMemory();
      if (!chat) throw new Error('Expected HuoX chat memory');
      await chat.createThread({ threadId: 'ordinary-chat', resourceId });
      await expect(memory.getThreadById({ threadId: 'ordinary-chat' })).rejects.toThrow('THREAD_PURPOSE_MISMATCH');
      await memoryStore.saveThread({ thread: {
        id: 'legacy-positioning', resourceId, createdAt: new Date(), updatedAt: new Date(),
        metadata: { workingMemory: JSON.stringify(initialMemory) },
      } });
      await expect(chat.getThreadById({ threadId: 'legacy-positioning' })).rejects.toThrow('THREAD_PURPOSE_MISMATCH');
      expect((await memoryStore.getResourceById({ resourceId }))?.workingMemory).toBe(legacyMemory);
    } finally {
      await mastra.shutdown();
    }
  }, 20_000);

  it('supports partial positioning updates without admitting unrelated memory fields', async () => {
    const { deepPositioningWorkingMemorySchema } = await import('../src/mastra/memory/positioning-schema.ts');
    expect(deepPositioningWorkingMemorySchema.safeParse({
      positioningReport: { coreAudience: '用户已确认的新受众' },
    }).success).toBe(true);

    const unrelated = deepPositioningWorkingMemorySchema.safeParse({
      languageStyleProfile: { authorAndScope: 'outside the positioning session' },
    });
    if (unrelated.success) expect(unrelated.data).not.toHaveProperty('languageStyleProfile');
    else expect(unrelated.error.issues.length).toBeGreaterThan(0);
  });

  it('discovers valid skill content and resolves every local Markdown link', async () => {
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Skill file checks must not make network requests'); }));
    const { deepPositioningAgent } = await import('../src/mastra/agents/deep-positioning.ts');
    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    expect((await deepPositioningAgent.listSkills()).map(skill => skill.name)).toEqual(['an-deep-positioning']);
    expect(await huoxAgent.getSkill('an-deep-positioning')).toBeNull();
    const skill = await deepPositioningAgent.getSkill('an-deep-positioning');
    if (!skill) throw new Error('The positioning skill must be discoverable');
    const root = resolve(skill.path);
    const main = await readFile(join(root, 'SKILL.md'), 'utf8');
    expect(validateSkillContent({ content: main, directoryName: basename(root) }).valid).toBe(true);
    await expect(stat(join(root, '使用说明.md'))).resolves.toMatchObject({});

    for (const markdown of await markdownFiles(root)) {
      const source = await readFile(markdown, 'utf8');
      for (const link of source.matchAll(/\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\)/g)) {
        const target = link[1] ?? link[2];
        if (!target || target.startsWith('#') || /^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(target)) continue;
        const path = decodeURIComponent(target.split(/[?#]/u)[0]);
        if (!path) continue;
        const destination = resolve(dirname(markdown), path);
        expect(relative(root, destination), `Skill link escapes its package: ${relative(root, markdown)} -> ${target}`)
          .not.toMatch(/^\.\.(?:[/\\]|$)/u);
        expect((await stat(destination)).isFile(), `Missing skill reference: ${relative(root, markdown)} -> ${target}`)
          .toBe(true);
      }
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
