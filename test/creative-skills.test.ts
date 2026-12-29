import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { Mastra } from '@mastra/core';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { validateSkillContent } from '@mastra/core/skills';
import { InMemoryStore } from '@mastra/core/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTrustedIdentity } from '../src/auth/mastra-auth.ts';

const creativeSkills = [
  {
    name: 'an-opening-design',
    title: '开头处理',
    method: 'references/开头处理方法.md',
    references: ['audience-context.md', 'full-workflow-handoff.md', '开头执行规则.md', '开头处理方法.md'],
  },
  {
    name: 'an-content-uplift',
    title: '内容升华',
    method: 'references/rational-uplift.md',
    references: ['audience-context.md', 'student-context.md', 'rational-uplift.md', 'emotional-lines.md', 'sources.md'],
  },
  {
    name: 'an-situation-design',
    title: '情境设计',
    method: 'references/four-situations.md',
    references: ['情境设计方法.md', 'student-project.md', 'situation-card.md', 'four-situations.md',
      'language-style-handoff.md', 'validation.md', 'sources.md', 'profile-updates.md', 'positioning-report-views.md'],
  },
  {
    name: 'an-prop-design',
    title: '道具设计',
    method: 'references/道具设计方法.md',
    references: ['audience-context.md', '道具设计方法.md'],
  },
] as const;

// Digests of professional methodology from the supplied package, before migration.
// Runtime adapters are deliberately excluded. This guards against losing or shortening
// the source methods; it is not evidence that an LLM follows them or produces good copy.
const sourceMethodDigests = [
  ['an-opening-design', 'references/开头处理方法.md', '2629181752c7f3a923dcb69297ae1addf73dd6dfcb5481ace654114020a6e811'],
  ['an-opening-design', 'references/开头执行规则.md', '1d1b0912589290dd35f7712fa2cd0719c77a59285e8ea634b96ec2ac844f791a'],
  ['an-opening-design', 'references/full-workflow-handoff.md', 'f2f3a46534f91403a98747f4b51e11680bc6fda083f89446ab92363ff01f6045'],
  ['an-content-uplift', 'references/rational-uplift.md', 'e91e0c87a4f85c1a9cbc2402fd9eada5313b1d5c31e9343fb6fe336fb887eee0'],
  ['an-content-uplift', 'references/emotional-lines.md', 'bb1045ee603c2f2880139345651419b9e242e98138b7d7c48284e9adb71ba735'],
  ['an-content-uplift', '示例.md', '821b5be797833c0f6c2238911312be775b209314c3c5f5dbe3827cba6e0f22a8'],
  ['an-situation-design', 'references/situation-card.md', '1543111a6c17e138fbe3a9e44ee20c32912c9251a66bcec0017f0a6acb97b3ab'],
  ['an-prop-design', 'references/道具设计方法.md', '98cbc13df183601dade8acc0723bc3551f59de1093408c9d4cf41c452eb9fd19'],
] as const;

type ChatMessage = { role: string; content?: unknown; tool_calls?: unknown[] };
type ChatRequest = {
  model: string;
  stream?: boolean;
  messages: ChatMessage[];
  tools?: Array<{ function: { name: string } }>;
};
type ModelToolCall = { name: string; input: unknown };

function completion(request: ChatRequest, call: ModelToolCall | undefined, sequence: number, answer = '创作工具接入测试完成。', stop = 'stop'): Response {
  const common = { id: `creative-skill-fixture-${sequence}`, created: 1, model: request.model };
  const message = call ? {
    role: 'assistant',
    content: null,
    tool_calls: [{
      id: `creative-call-${sequence}`,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.input) },
    }],
  } : { role: 'assistant', content: answer };
  const finishReason = call ? 'tool_calls' : stop;
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  if (!request.stream) return Response.json({
    ...common,
    object: 'chat.completion',
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage,
  });
  const delta = call ? {
    ...message,
    tool_calls: message.tool_calls!.map((value, index) => ({ ...value, index })),
  } : message;
  const chunks = [
    { ...common, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] },
    { ...common, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage },
  ];
  return new Response(`${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function messageText(request: ChatRequest): string {
  return request.messages.map(message => typeof message.content === 'string'
    ? message.content : JSON.stringify(message.content)).join('\n');
}

async function files(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return (await Promise.all(entries.map(entry => entry.isDirectory()
    ? files(join(directory, entry.name)) : [join(directory, entry.name)]))).flat();
}

function markdownAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const counts = new Map<string, number>();
  let fence: string | undefined;
  for (const line of markdown.split('\n')) {
    const delimiter = line.match(/^\s{0,3}(`{3,}|~{3,})/u)?.[1];
    if (delimiter) {
      if (!fence) fence = delimiter[0];
      else if (delimiter[0] === fence) fence = undefined;
      continue;
    }
    if (fence) continue;
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/u)?.[1];
    if (!heading) continue;
    const slug = heading.toLowerCase().replace(/<[^>]*>/gu, '')
      .replace(/[^\p{L}\p{N}\p{M}_\-\s]/gu, '').replace(/\s/gu, '-');
    const count = counts.get(slug) ?? 0;
    anchors.add(count ? `${slug}-${count}` : slug);
    counts.set(slug, count + 1);
  }
  for (const match of markdown.matchAll(/<(?:a|h[1-6])\b[^>]*\bid=["']([^"']+)["']/giu)) anchors.add(match[1]);
  return anchors;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('1201 creative refinement skills', () => {
  it('preserves the original professional methods, candidate counts and selection contracts', async () => {
    for (const [skill, path, digest] of sourceMethodDigests) {
      const content = await readFile(join('skills', skill, path));
      expect(createHash('sha256').update(content).digest('hex'), `${skill}/${path} differs from the supplied methodology`)
        .toBe(digest);
    }
    const opening = await readFile('skills/an-opening-design/references/开头处理方法.md', 'utf8');
    expect([...opening.matchAll(/^### (\d+)\. (.+)$/gmu)].map(match => match[2])).toEqual([
      '不稳定状态登场', '关系补全', '否定性力量', '社会身份敏感', '动物性本能', '围观与热闹', '窥探', '反常',
      '特殊消息', '强节奏', '人间美好', '新奇有趣', '情绪说破', '情感关系', '怀旧与失去', '正义与反击',
    ]);
    expect(opening).toContain('每种三个实质不同的开头，共四十八个候选');
    const situation = await readFile('skills/an-situation-design/references/four-situations.md', 'utf8');
    const professionalStart = situation.indexOf('## 先确定表达关系，再设计事件');
    expect(professionalStart).toBeGreaterThan(0);
    expect(createHash('sha256').update(situation.slice(professionalStart)).digest('hex'))
      .toBe('0f87df334518a4c623f2bf64db91bdfe91903e0a79f43ea6c732dab4f725f65c');
    expect(situation).toContain('固定“2＋2”');
    const prop = await readFile('skills/an-prop-design/references/道具设计方法.md', 'utf8');
    expect(prop).toContain('比喻型三个、载体型三个、准备型三个');
    expect(prop).toContain('同轮交付完整融合稿');
    const uplift = await readFile('skills/an-content-uplift/SKILL.md', 'utf8');
    expect(uplift).toContain('用户确认选择或明确授权按其修改要求整合后');
    expect(uplift).toContain('直接把选定内容融入原文');
  });

  it('discovers all four native skills and resolves every bundled document link and heading', async () => {
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Skill packaging checks cannot access the network'); }));
    const { creativeAgents } = await import('../src/mastra/agents/creative-agents.ts');
    const refinement = creativeAgents['creative-refinement'];
    expect((await refinement.listSkills()).map(skill => skill.name))
      .toEqual(expect.arrayContaining(creativeSkills.map(skill => skill.name)));
    for (const expected of creativeSkills) {
      const skill = await refinement.getSkill(expected.name);
      expect(skill, `${expected.name} must be registered on 专项处理`).not.toBeNull();
      if (!skill) throw new Error(`Missing skill ${expected.name}`);
      const root = resolve(skill.path);
      const main = await readFile(join(root, 'SKILL.md'), 'utf8');
      expect(validateSkillContent({ content: main, directoryName: basename(root) }).valid).toBe(true);
      expect(skill.scripts).toEqual([]);
      expect(skill.references).toEqual(expect.arrayContaining([...expected.references, 'mastra-runtime.md']));
      expect(main).toContain('references/mastra-runtime.md');
      const packagedFiles = await files(root);
      expect(packagedFiles.some(path => /(?:\.py|\.sh|\.ya?ml|_user_meta\.json|source-map\.json|\.DS_Store)$/u.test(path)))
        .toBe(false);
      for (const path of packagedFiles.filter(path => path.endsWith('.md'))) {
        const markdown = await readFile(path, 'utf8');
        for (const match of markdown.matchAll(/\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\)/gu)) {
          const target = match[1] ?? match[2];
          if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(target)) continue;
          const [fileAndQuery, fragment] = target.split('#');
          const filePath = decodeURIComponent(fileAndQuery.split('?')[0]);
          const destination = filePath ? resolve(dirname(path), filePath) : path;
          const description = `${relative(root, path)} -> ${target}`;
          expect(relative(root, destination), description).not.toMatch(/^\.\.(?:[/\\]|$)/u);
          expect((await stat(destination)).isFile(), description).toBe(true);
          if (fragment && destination.endsWith('.md')) {
            const document = await readFile(destination, 'utf8');
            expect(markdownAnchors(document).has(decodeURIComponent(fragment)), `Missing heading: ${description}`).toBe(true);
          }
        }
      }
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('loads each creative skill with the current draft and the supplied positioning report', async () => {
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
    vi.stubEnv('CLIPROXY_BASE_URL', 'http://127.0.0.1:44114/v1');
    vi.stubEnv('CLIPROXY_API_KEY', 'local-creative-model-key');
    vi.stubEnv('CLIPROXY_MODEL', 'local-creative-model');
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');
    vi.resetModules();
    const requests: ChatRequest[] = [];
    const calls: ModelToolCall[] = [];
    // Only model responses are scripted. Native skill search, reads, processors and
    // input processing execute normally, in isolation.
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url !== 'http://127.0.0.1:44114/v1/chat/completions') {
        throw new Error(`Unexpected request in creative skill regression: ${request.url}`);
      }
      const body = await request.json() as ChatRequest;
      requests.push(body);
      return completion(body, calls.shift(), requests.length);
    }));
    const { creativeAgents } = await import('../src/mastra/agents/creative-agents.ts');
    const refinement = creativeAgents['creative-refinement'];
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const storage = new InMemoryStore({ id: 'creative-skills-isolated' });
    const mastra = new Mastra({ agents: { refinement }, gateways: { chatgptOpenAI: chatgptOpenAIGateway }, storage, logger: false });
    try {
      const resourceId = 'creative-alice';
      const audience = 'CREATIVE_ALICE_AUDIENCE_28ac：初次经营社区咖啡店的店主';
      const legacyAudience = 'LEGACY_CREATIVE_AUDIENCE_a46e：已经停止采用的旧定位。';
      const oldResourceMemory = JSON.stringify({ positioningReport: { coreAudience: legacyAudience } });
      const report = `# 我的账号定位报告\n\n## 核心用户\n${audience}`;
      const memoryStore = await storage.getStore('memory');
      if (!memoryStore) throw new Error('An isolated memory store is required');
      await memoryStore.updateResource({ resourceId, workingMemory: oldResourceMemory });
      for (const [index, skill] of creativeSkills.entries()) {
        const requestStart = requests.length;
        const draft = `CURRENT_DRAFT_${index}_b814：我开了一家小咖啡店，每天认真做好一杯咖啡。`;
        calls.push(
          { name: 'skill_search', input: { query: skill.title, skillNames: [skill.name], topK: 3 } },
          { name: 'skill', input: { name: skill.name } },
          { name: 'skill_read', input: { skillName: skill.name, path: 'references/mastra-runtime.md' } },
          { name: 'skill_read', input: { skillName: skill.name, path: skill.method } },
        );
        const context = new RequestContext();
        context.set(MASTRA_RESOURCE_ID_KEY, resourceId);
        await refinement.generate(`请做${skill.title}。原稿：${draft}\n本轮请参考我的报告：\n${report}`, {
          memory: { thread: `creative-case-${index}`, resource: resourceId },
          requestContext: context,
          maxSteps: 6,
          modelSettings: { maxRetries: 0 },
        });
        expect(calls).toHaveLength(0);
        const runRequests = requests.slice(requestStart);
        expect(runRequests).toHaveLength(5);
        expect(runRequests[0].tools?.map(tool => tool.function.name))
          .toEqual(expect.arrayContaining(['skill_search', 'skill', 'skill_read']));
        expect(messageText(runRequests[1])).toContain(`[${skill.name}]`);
        for (const request of runRequests) {
          expect(messageText(request)).toContain(draft);
          expect(messageText(request)).toContain(audience);
          expect(messageText(request)).not.toContain(legacyAudience);
        }
        const runtime = await readFile(join('skills', skill.name, 'references/mastra-runtime.md'), 'utf8');
        const method = await readFile(join('skills', skill.name, skill.method), 'utf8');
        const runtimeLine = runtime.split('\n').find(line => line.trim().length > 25);
        const methodLine = method.split('\n').find(line => line.trim().length > 25);
        expect(runtimeLine).toBeDefined();
        expect(methodLine).toBeDefined();
        expect(messageText(runRequests[3])).toContain(runtimeLine);
        expect(messageText(runRequests[4])).toContain(methodLine);
      }
      expect((await memoryStore.getResourceById({ resourceId }))?.workingMemory).toBe(oldResourceMemory);
    } finally {
      await mastra.shutdown();
    }
  }, 30_000);
});

const routes = {
  'language-style': ['an-language-style'],
  'topic-recommendation': ['an-topic-recommendation'],
  'personal-ip': ['an-personal-ip', 'an-opening-design'],
  marketing: ['an-marketing', 'an-opening-design'],
  'vlog-design': ['an-vlog-design'],
  'creative-refinement': ['an-opening-design', 'an-prop-design', 'an-situation-design', 'an-content-uplift'],
  'video-analysis': ['an-video-analysis'],
  'content-sources': ['an-benchmark-rewrite', 'an-content-fission', 'an-product-selling-points'],
  'personal-inquiry': ['an-personal-inquiry'],
} as const;

describe('1201 specialist routing', () => {
  it('only turns off native specialist titles for hidden delegations', async () => {
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'true');
    vi.resetModules();
    const { creativeAgents } = await import('../src/mastra/agents/creative-agents.ts');
    const requestContext = new RequestContext();
    requestContext.set(MASTRA_RESOURCE_ID_KEY, 'owner');
    for (const [id, agent] of Object.entries(creativeAgents)) {
      requestContext.set(MASTRA_THREAD_ID_KEY, `huox-${id}-${'a'.repeat(64)}`);
      expect((await agent.getDefaultOptions({ requestContext })).memory?.options?.generateTitle, id).toBe(false);
      requestContext.set(MASTRA_THREAD_ID_KEY, 'standalone');
      expect((await agent.getDefaultOptions({ requestContext })).memory?.options?.generateTitle, id).toBe(true);
    }
  });

  it('registers each specialist in the service and keeps the positioning consultation independent', async () => {
    vi.stubEnv('METRICS_ENABLED', 'false');
    vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', '');
    vi.stubEnv('MASTRA_POSTGRES_REQUIRED', 'false');
    vi.stubEnv('MASTRA_POSTGRES_PASSWORD', '');
    vi.resetModules();
    const { mastra } = await import('../src/mastra/index.ts');
    try {
      expect(mastra.listAgents()).not.toHaveProperty('weatherAgent');
      expect(mastra.listTools()).not.toHaveProperty('weatherTool');
      const router = mastra.getAgentById('huox');
      const children = await router.listAgents();
      expect(Object.keys(children).sort()).toEqual(Object.keys(routes).sort());
      expect(await router.listSkills()).toEqual([]);
      for (const [id, methods] of Object.entries(routes)) {
        const agent = mastra.getAgentById(id);
        expect(children[id]).toBe(agent);
        expect((await agent.listSkills()).map(skill => skill.name).sort()).toEqual([...methods].sort());
        expect(Object.keys(await agent.listAgents())).toHaveLength(0);
        expect(await agent.listTools()).not.toHaveProperty('preparePositioningReport');
        for (const name of methods) {
          const skill = await agent.getSkill(name);
          expect(skill?.references).toContain('student-dialogue.md');
          const content = await readFile(join(skill!.path, 'SKILL.md'), 'utf8');
          expect(validateSkillContent({ content, directoryName: name }).valid, name).toBe(true);
          if (['an-personal-ip', 'an-marketing', 'an-topic-recommendation', 'an-video-analysis'].includes(name)) {
            expect(content).not.toContain('默认路径为 `positioning/定位报告.md`');
            expect(content).toContain('原深度定位会话');
          }
        }
      }
      const positioning = mastra.getAgentById('deep-positioning');
      expect((await positioning.listSkills()).map(skill => skill.name)).toEqual(['an-deep-positioning']);
      expect(Object.keys(await positioning.listAgents())).toHaveLength(0);
      expect(await positioning.listTools()).toHaveProperty('preparePositioningReport');
    } finally {
      await mastra.shutdown();
    }
  });

  it('delegates through the native HuoX tools, loads the chosen skill and delivers the child response', async () => {
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
    vi.stubEnv('CLIPROXY_BASE_URL', 'http://127.0.0.1:44116/v1');
    vi.stubEnv('CLIPROXY_MODEL', 'local-routing-model');
    vi.stubEnv('CLIPROXY_API_KEY', 'local-routing-key');
    vi.stubEnv('MASTRA_MEMORY_GENERATE_TITLE', 'false');
    vi.resetModules();

    const { huoxAgent } = await import('../src/mastra/agents/huox.ts');
    const { creativeAgents } = await import('../src/mastra/agents/creative-agents.ts');
    const { chatgptOpenAIGateway } = await import('../src/mastra/gateways/chatgpt-openai-gateway.ts');
    const storage = new InMemoryStore({ id: 'specialist-routing' });
    const mastra = new Mastra({ agents: { huoxAgent, ...creativeAgents }, gateways: { chatgptOpenAI: chatgptOpenAIGateway }, storage, logger: false });
    const userId = 'a0000000-0000-4000-8000-000000000001';
    const otherUser = 'b0000000-0000-4000-8000-000000000002';
    const context = new RequestContext();
    applyTrustedIdentity(context, { id: userId, userId, sessionId: 'c0000000-0000-4000-8000-000000000003', authMethod: 'bearer', traceId: 'routing-regression' });
    const memory = (await storage.getStore('memory'))!;
    const sample = 'STYLE_SOURCE_PRIVATE_8cf';
    const privatePositioning = 'POSITIONING_PRIVATE_5be';
    const profile = 'EFFECTIVE_STYLE_c40';
    await memory.updateResource({ resourceId: userId, workingMemory: JSON.stringify({
      languageStyleProfile: { authorAndScope: profile }, languageStyleLearning: { sources: [{ originalText: sample }] },
      positioningReport: { coreAudience: privatePositioning },
    }) });
    let sequence = 0;
    try {
      const visits = ['personal-inquiry', ...Object.keys(routes)] as Array<keyof typeof routes>;
      for (const [turn, id] of visits.entries()) {
        const method = routes[id][0];
        const requests: ChatRequest[] = [];
        const current = 'CURRENT_INPUT_' + id;
        const prompt = '执行以下指定任务：' + current + (id === 'video-analysis' ? ' [附件1]' : '');
        const answer = '完整交付_' + id + '_' + turn;
        const actions: Array<ModelToolCall | undefined> = [
          // A real supervisor suggested too few steps to read the skill and answer.
          { name: 'agent-' + id, input: { remainingTasks: [], prompt, resourceId: otherUser, maxSteps: 3 } },
          { name: 'skill', input: { name: method } },
          { name: 'skill_read', input: { skillName: method, path: 'references/student-dialogue.md' } },
        ];
        if (id === 'language-style') actions.push({ name: 'updateWorkingMemory', input: {
          memory: { languageStyleProfile: { authorAndScope: profile + '_updated' } },
        } });
        if (id === 'personal-ip') actions.push({ name: 'readLanguageStyle', input: {} });
        const reference = id === 'personal-inquiry' ? 'references/exploration-method.md' : 'references/creation-handoff.md';
        actions.push({ name: 'skill_read', input: { skillName: method, path: reference } });
        actions.push(undefined);
        const expectedCalls = actions.length;
        const frame = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlDEAAAAASUVORK5CYII=';
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init);
          if (request.url === 'data:image/png;base64,' + frame) {
            return new Response(Buffer.from(frame, 'base64'), { headers: { 'content-type': 'image/png' } });
          }
          if (request.url !== 'http://127.0.0.1:44116/v1/chat/completions') throw new Error('Unexpected routing fixture request');
          const body = await request.json() as ChatRequest;
          requests.push(body);
          return completion(body, actions.shift(), ++sequence, answer);
        }));
        const options = { requestContext: context, memory: { resource: userId, thread: 'routing-conversation' }, modelSettings: { maxRetries: 0 } };
        const response = id === 'video-analysis'
          ? await huoxAgent.stream([{ role: 'user', content: [
            { type: 'text', text: current }, { type: 'image', image: 'data:image/png;base64,' + frame, mimeType: 'image/png' },
          ] }], options)
          : await huoxAgent.generate(current + '。仅供私人探索：PRIVATE_CASE_' + turn, options);
        expect(await response.text, id).toBe(answer);
        expect(actions, id).toHaveLength(0);
        expect(requests, id).toHaveLength(expectedCalls);
        const parentTools = requests[0].tools!.map(tool => tool.function.name);
        expect(parentTools.filter(name => name.startsWith('agent-')).sort()).toEqual(Object.keys(routes).map(key => 'agent-' + key).sort());
        expect(parentTools).not.toContain('updateWorkingMemory');
        const childTools = requests[1].tools!.map(tool => tool.function.name);
        expect(childTools).toEqual(expect.arrayContaining(['skill', 'skill_read', 'skill_search']));
        const catalog = messageText(requests[1]).match(/<available_skills>([\s\S]*?)<\/available_skills>/u)?.[1] ?? '';
        const names = Array.from(catalog.matchAll(/<name>([^<]+)<\/name>/gu), match => match[1]);
        expect(names.sort(), id).toEqual([...routes[id]].sort());
        expect(messageText(requests[0])).not.toContain('<available_skills>');
        expect(childTools).not.toContain('preparePositioningReport');
        if (id === 'personal-inquiry' && turn > 0) {
          expect(messageText(requests[1])).toContain('完整交付_personal-inquiry_0');
        } else {
          expect(messageText(requests[1])).not.toContain('完整交付_personal-inquiry_0');
        }
        expect(messageText(requests[1])).toContain(current);
        expect(messageText(requests[1])).not.toContain('PRIVATE_CASE_');
        // Assert the actual file was delivered to the child model, not just that
        // skill_read ran. Native tools can report a missing file as a result.
        const referenceHeading = (await readFile(join('skills', method, reference), 'utf8')).split('\n')[0];
        const lastChild = requests.at(-1)!;
        expect(JSON.stringify(lastChild.messages.at(-1))).toContain(referenceHeading);
        if (id === 'video-analysis') {
          expect(messageText(requests[0]), 'HuoX receives the supplied frame').toContain(frame);
          expect(messageText(requests[1]), 'video specialist receives the supplied frame').toContain(frame);
        }
        expect(messageText(requests[3])).toContain('学生');
        expect(messageText(lastChild)).not.toContain(answer);
        expect(messageText(requests[0])).not.toContain(sample);
        expect(requests.map(messageText).join('')).not.toContain(privatePositioning);
        if (id === 'language-style') {
          expect(messageText(requests[1])).toContain(sample);
          expect(JSON.parse((await memory.getResourceById({ resourceId: userId }))!.workingMemory!).languageStyleProfile.authorAndScope)
            .toBe(profile + '_updated');
        } else {
          expect(requests.map(messageText).join('')).not.toContain(sample);
          if (id === 'personal-ip') expect(messageText(requests[4])).toContain(profile + '_updated');
        }
      }
      expect(await memory.getResourceById({ resourceId: otherUser })).toBeNull();
      const options = { requestContext: context, memory: { resource: userId, thread: 'mixed-tasks' }, modelSettings: { maxRetries: 0 } };
      const requests: ChatRequest[] = [];
      const actions: Array<ModelToolCall | undefined> = [];
      const frame = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlDEAAAAASUVORK5CYII=';
      let truncate = false;
      vi.stubGlobal('fetch', vi.fn(async (input, init) => {
        const request = new Request(input, init);
        if (request.url.startsWith('data:image/')) return new Response(Buffer.from(frame, 'base64'), { headers: { 'content-type': 'image/png' } });
        if (request.url !== 'http://127.0.0.1:44116/v1/chat/completions') throw Error('Unexpected routing request');
        const body = await request.json() as ChatRequest;
        requests.push(body);
        const child = body.tools?.some(t => t.function.name === 'skill');
        return completion(body, actions.shift(), ++sequence, child ? '子任务正文' : '本轮回复', truncate && child ? 'length' : 'stop');
      }));
      const delegate = (id: string, prompt: string): ModelToolCall => ({ name: 'agent-' + id, input: { prompt } });
      const skill = (name: string): ModelToolCall => ({ name: 'skill', input: { name } });
      actions.push(delegate('creative-refinement', '只做情境设计，给这句台词找合适场景'), skill('an-situation-design'),
        { name: 'readLanguageStyle', input: {} }, undefined, undefined);
      const first = await huoxAgent.stream([{ role: 'user', content: [
        { type: 'text', text: '附件和 PRIVATE_EXPERIENCE 只用于个人课题。另外只做情境设计。' },
        { type: 'image', image: 'data:image/png;base64,' + frame, mimeType: 'image/png' },
      ] }], options);
      const events = [];
      for await (const chunk of first.fullStream) events.push(chunk);
      expect(await first.text).toBe('本轮回复');
      expect(actions).toHaveLength(0);
      expect(requests[1].tools?.map(t => t.function.name)).not.toContain('readLanguageStyle');
      expect(requests[2].tools?.map(t => t.function.name)).toContain('readLanguageStyle');
      expect(messageText(requests[3])).toContain(profile);
      for (const request of requests.slice(1,-1)) {
        expect(messageText(request)).not.toContain('PRIVATE_EXPERIENCE');
        expect(messageText(request)).not.toContain(frame);
      }
      const wire = JSON.stringify(events);
      expect(wire).toContain('an-situation-design');
      expect(wire).not.toContain(profile);
      expect(wire).not.toContain('PRIVATE_EXPERIENCE');
      expect(wire).not.toContain('# 情境设计');
      expect(events.at(-1)).toMatchObject({ type: 'finish', payload: { stepResult: { reason: 'stop' } } });

      requests.length = 0;
      actions.push(delegate('creative-refinement', '继续同一份稿，只做道具设计'), skill('an-prop-design'), undefined, undefined);
      await huoxAgent.generate('改用道具设计', options);
      for (const request of requests.slice(1,-1)) {
        expect(messageText(request)).not.toContain(profile);
        expect(request.tools?.map(t => t.function.name)).not.toContain('readLanguageStyle');
      }

      truncate = true;
      for (const mode of ['stream','generate'] as const) {
        requests.length = 0;
        actions.push(delegate('marketing', '写完整获客稿'), undefined, undefined);
        const run = await huoxAgent[mode]('请写完整获客稿', options);
        expect(await run.text).toBe('本轮回复');
        const result = JSON.stringify(requests.at(-1)!.messages.at(-1));
        expect(result).toContain('已截断');
        expect(result).toContain('子任务正文');
        expect(actions).toHaveLength(0);
      }
    } finally {
      await mastra.shutdown();
    }
  }, 45_000);
});
