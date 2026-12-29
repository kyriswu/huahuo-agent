import { createTool, type ToolExecutionContext } from '@mastra/core/tools';
import type { RequestContext } from '@mastra/core/request-context';
import type { MastraDBMessage } from '@mastra/core/agent';
import { z } from 'zod';
import { getTrustedIdentity } from '../../auth/mastra-auth.js';
import { ActivityClient } from '../../server/asset-activity-client.js';
import { activityWindow, refineSelection, selectJointActivity, summarizeActivity, type ActivityWindow } from '../../application/asset-activity.js';
import { mastraConfig } from '../config.js';
import { chatMaterialTurn } from '../chat-attachment-turn.js';
import { selectedSpecialist, userMessageText } from '../agents/huox-routing.js';
import { analyzeDates, script } from '../code-mode/asset-activity.js';

export const activityNames = ['getAssetActivity', 'analyzeAssetActivity'] as const;
type ActivityName = typeof activityNames[number];
export function isActivityTool(name: unknown): name is ActivityName {
  return name === activityNames[0] || name === activityNames[1];
}

const eligibility = /资产|素材|录音|录制|记录|笔记|独白|自由创作|聊天沉淀|收集|上传|创作|音频|assets?|recordings?|notes?/iu;
const statistics = /多少|几[条份个天次日]|哪[几些][天日]|哪天|统计|总数|数量|占比|比例|分布|趋势|复盘|对比|连续|变化|频率|最多|最少|空白|每天|每日|count|how many|which days|compare|distribution/iu;
const followUp = /其中|接着|再看|再按|只看|上面|刚才|这些|那几天|去掉|排除|周末|工作日|连续|筛选|再算|上一|同一|这段|这几天/iu;
const excluded = /不要查|别查|不(?:要|用|需要)访问|只(?:看|在|用|统计).{0,8}(?:附件|文件|文档|这份|这篇)|其他(?:人|用户|账号)|别人|测试用例|举个例子|模拟数据|如何统计|怎样统计|怎么统计|今天|今日(?!选题)|昨天以来|上年|过去一年|近一年|半年|[三四五六七八九十]个?月/iu;

function asksAttachmentCount(text: string) {
  return /附件/u.test(text) && /统计|数一数|多少|数量|总数|几[个条份]/u.test(text)
    && !/排除附件|不(?:含|算|包括)附件|如何|怎么统计|怎样统计|举例|测试用例|写一|模拟/u.test(text);
}

function supportedQuestion(text: string) {
  if (asksAttachmentCount(text) || excluded.test(text)) return false;
  return !Array.from(text.matchAll(/(\d+)\s*(?:个完整自然日|天|日|周|个月)/gu)).some(match =>
    Number(match[1]) * (match[0].endsWith('周') ? 7 : match[0].endsWith('月') ? 31 : 1) > 62);
}

function allowed(context: RequestContext | undefined, user: MastraDBMessage | undefined) {
  if (!mastraConfig.activityEnabled || !user || !context) return false;
  const turn = chatMaterialTurn.getStore();
  if (turn && (!turn.inherited || turn.privateInquiry || turn.recording)) return false;
  const meta = user.content.metadata;
  if (meta?.attachments || meta?.assetReference || meta?.materialPrivateInquiry ||
    user.content.parts.some(part => part.type !== 'text')) return false;
  const text = userMessageText(user);
  if (selectedSpecialist(text) || /^所选能力[：:]/u.test(text) || !supportedQuestion(text)) return false;
  try {
    const { userId } = getTrustedIdentity(context);
    return mastraConfig.activityUsers.size === 0 || mastraConfig.activityUsers.has(userId);
  } catch {
    return false;
  }
}

// A grant is created only by HuoX's input processor. Never trust a client-supplied
// requestContext value as a budget or as permission to read account-wide data.
const grants = new WeakMap<RequestContext, {
  runId: string; userId: string; messageId: string; used?: ActivityName; answer?: string; fallback?: string; receiptOnly?: boolean;
}>();

export function activityAnswer(context: RequestContext | undefined, runId: string, empty = false) {
  const grant = context && grants.get(context);
  if (grant?.runId === runId) return grant.answer ?? (empty ? grant.fallback : undefined);
}

export function activityReceiptOnly(context: RequestContext | undefined, runId: string) {
  const grant = context && grants.get(context);
  return grant?.runId === runId ? grant.receiptOnly : undefined;
}

function isSourceFilter(text: string) {
  return /录音卡|自由创作|聊天沉淀|首页上传|今日选题|外部世界/u.test(text)
    && !/文字|音频|图片|文件|链接|类型/u.test(text);
}

function asksSourceDates(text: string) {
  return dateLookup.test(text) && isSourceFilter(text) && /新增|有记录/u.test(text);
}

export function activityToolsForStep(context: RequestContext | undefined, runId: string | undefined,
  user: MastraDBMessage | undefined, history: readonly MastraDBMessage[]) {
  if (!context || !runId || !user || !allowed(context, user)) return [];
  const text = userMessageText(user);
  const last = history.slice(history.map(message => message.role).lastIndexOf('user') + 1);
  const continuation = followUp.test(text) && last.some(message => message.role === 'assistant' &&
    message.content.parts.some(part => part.type === 'tool-invocation' &&
      isActivityTool(part.toolInvocation.toolName) && part.toolInvocation.state === 'result' &&
      projectActivity(part.toolInvocation.result).status === 'ok'));
  if (!continuation && !asksSourceDates(text) && !(eligibility.test(text) && statistics.test(text))) return [];
  const grant = grants.get(context);
  if (grant?.runId === runId && grant.used) return [];
  if (!grant || grant.runId !== runId)
    grants.set(context, { runId, userId: getTrustedIdentity(context).userId, messageId: user.id });
  return mastraConfig.activityCodeEnabled ? activityNames : [activityNames[0]];
}

const unavailable = { status: 'unavailable' as const };
async function read(tool: ActivityName, input: ActivityWindow, context: ToolExecutionContext) {
  const { agent, requestContext, abortSignal } = context;
  if (!requestContext || agent?.agentId !== 'huox') return;
  const grant = grants.get(requestContext);
  if (!grant || grant.used || grant.runId !== agent.runId) return;
  const current = agent.getMessages?.().filter(message => message.role === 'user').at(-1);
  if (current?.id !== grant.messageId || !allowed(requestContext, current)) return;
  const identity = getTrustedIdentity(requestContext);
  if (grant.userId !== identity.userId || (agent.resourceId && agent.resourceId !== identity.userId)) return;
  grant.used = tool;
  abortSignal?.throwIfAborted();
  try {
    const snapshot = await new ActivityClient(identity).read(input, abortSignal);
    return { ...summarizeActivity(snapshot), question: userMessageText(current), grant };
  } catch {
    abortSignal?.throwIfAborted();
    grant.answer = '资产统计未完成，无法提供数量或日期。';
    return;
  }
}

const dateLookup = /哪[几些]天|哪天|哪[几些]日|日期|which days/iu;
const instructions = '只统计本人当前有效、非未编辑预置资产，按账号时区的创建日计数，含处理中。days 为已结束的自然日数，offsetDays 从昨天往前跳过的天数，合计最多62。今天和范围外先说明限制。回答注明日期、时区、口径。录音卡用 recorder_card，自由创作用 free_create，聊天沉淀用 ai_chat。不可把资产数当录制或转写次数。只调用一次，失败时说明无法统计，不能猜测或改用检索计数。';
const visibleResult = z.object({ status: z.enum(['ok', 'partial', 'unavailable']),
  summary: z.object({ fromDate: z.iso.date(), toDateExclusive: z.iso.date(),
    timeZone: z.string().max(64), total: z.number().int().nonnegative() }).optional() });
export function projectActivity(output: unknown) {
  const parsed = visibleResult.safeParse(output);
  return parsed.success ? parsed.data : unavailable;
}
const projection = {
  input: () => ({}), inputDelta: () => '', error: () => 'ACTIVITY_UNAVAILABLE',
  output: ({ output }: { output?: unknown }) => projectActivity(output),
};
const transform = { display: projection, transcript: projection };

type Summary = ReturnType<typeof summarizeActivity>['summary'];
type ActiveDays = ReturnType<typeof summarizeActivity>['activeDays'];

// Send only the requested breakdown to the model. The display and transcript
// projections still contain just the window and the total.
function breakdown(question: string) {
  const byKind = /音频|文字|文件|图片|链接|类型/u.test(question);
  const bySource = /来源|录音卡|自由创作|聊天沉淀|首页上传|外部世界|今日选题/u.test(question);
  if (byKind && !bySource) return 'kind';
  if (bySource && !byKind) return 'source';
  return 'both';
}

function scopeText({ fromDate, toDateExclusive, timeZone }: Summary) {
  const end = new Date(toDateExclusive);
  end.setUTCDate(end.getUTCDate() - 1);
  return `${fromDate} 至 ${end.toISOString().slice(0, 10)}（${timeZone}），按创建日统计当前有效资产，含处理中，排除未编辑的系统预置。`;
}

function labeledCounts(day: Pick<Summary, 'bySource' | 'byKind'>): Record<string, number> {
  return {
    录音卡: day.bySource.recorder_card, 自由创作: day.bySource.free_create,
    聊天沉淀: day.bySource.ai_chat, 首页上传: day.bySource.home_upload,
    外部世界: day.bySource.external_world, 今日选题: day.bySource.daily_topic,
    音频: day.byKind.audio, 文字: day.byKind.creative, 文件: day.byKind.file,
    图片: day.byKind.image, 链接: day.byKind.link,
  };
}

function formatActivity(output: { status: 'unavailable' } | {
  status: 'ok' | 'partial'; summary: Summary; selected?: ReturnType<typeof summarizeActivity>['daily'];
  breakdown?: ReturnType<typeof breakdown>; activeDays?: ActiveDays;
}) {
  if (output.status === 'unavailable') return '统计未完成，无法提供数量或日期。';
  const { total, bySource, byKind } = output.summary;
  const scope = scopeText(output.summary);
  const counts = `全部资产共 ${total} 条。按来源分组（所有类型合计）\n录音卡 ${bySource.recorder_card} 条，自由创作 ${bySource.free_create} 条，聊天沉淀 ${bySource.ai_chat} 条，首页上传 ${bySource.home_upload} 条，外部世界 ${bySource.external_world} 条，今日选题 ${bySource.daily_topic} 条。`;
  if (output.status === 'partial') return `${scope} ${counts} 日期筛选失败，无法给出符合条件的日期。`;
  if (!output.selected) {
    const kinds = `按类型分组（所有来源合计）\n音频资产总数 ${byKind.audio} 条，文字资产总数 ${byKind.creative} 条，文件 ${byKind.file} 条，图片 ${byKind.image} 条，链接 ${byKind.link} 条。`;
    const sections = [scope];
    if (output.breakdown === 'kind') sections.push(`全部资产共 ${total} 条。`);
    else sections.push(counts);
    if (output.breakdown !== 'source') sections.push(kinds);
    if (total === 0) sections.push('总数为零，无法计算占比。');
    return sections.join('\n');
  }
  const rows = output.selected.map(day => ({ 日期: day.date, 总数: day.total, ...labeledCounts(day) }));
  return `${scope} 符合条件的日期共 ${rows.length} 天。按日期升序列出每天的数量 ${JSON.stringify(rows)}`;
}

function forModel(output: unknown) {
  const result = output as Parameters<typeof formatActivity>[0] & { answer?: string; useResultFor?: string; draft?: string };
  if (result.answer) {
    const parts = [result.answer];
    if (result.draft) parts.push('以下文案在查数前起草，不能作为证据。核对原请求：若只要求统计和描述频率，回执已完成全部任务。若另要写作，校订草稿后只交付能独立成立的新增文字；删除对过去的推断和重复统计的句子。草稿：' + JSON.stringify(result.draft));
    if (result.useResultFor) parts.push('待完成的后续交付：' + JSON.stringify(result.useResultFor));
    return { type: 'text', value: parts.join('\n') };
  }
  let value = formatActivity(result);
  if (result.status === 'ok' && result.activeDays) {
    const { total, bySource, byKind } = result.activeDays;
    const coverage = { 全部: total, ...(result.breakdown !== 'kind' && { 按来源: bySource }),
      ...(result.breakdown !== 'source' && { 按类型: byKind }) };
    value += '\n有新增的不同创建日数（同一天多条只计一天）：' + JSON.stringify(coverage);
  }
  return { type: 'text', value };
}

function requestedCounts(question: string, { summary, activeDays, daily }: ReturnType<typeof summarizeActivity>) {
  if (!/多少|几[条个份]|总数|数量/u.test(question) || /占比|比例|分布|最多|最少|比较|对比|分别占|变化|趋势|相比|多了|少了/u.test(question))
    return;
  const items = Object.entries(labeledCounts(summary)).filter(([label]) => question.includes(label));
  const days = labeledCounts(activeDays);
  if (!items.length && !/资产/u.test(question)) return;
  const metrics = items.length ? items : [['全部资产', summary.total] as const];
  const lines = metrics.map(([label, count]) => {
    const all = label === '全部资产';
    const active = all ? activeDays.total : days[label];
    const line = all ? `共新增 ${count} 条资产` : `${label} ${count} 条`;
    const reported = line + `（有新增的创建日 ${active} 天）。`;
    if (!active) return reported;
    const indices = daily.flatMap((day, index) => (all ? day.total : labeledCounts(day)[label]!) > 0 ? [index] : []);
    if (indices.length === 1) return reported + `创建日期为 ${daily[indices[0]!]!.date}。`;
    const gaps = indices.slice(1).map((day, index) => day - indices[index]!);
    const min = Math.min(...gaps), max = Math.max(...gaps);
    return reported + (min === max ? `相邻创建日的日期差最短、最长均为 ${min} 天。`
      : `相邻创建日的间隔不固定，日期差最短 ${min} 天、最长 ${max} 天。`);
  });
  return scopeText(summary) + '\n\n' + lines.join('\n');
}

// A second model pass can omit matching days or add dates absent from the
// selection. Preserve the verified list for explicit date lookups.
function dateAnswer(question: string, summary: Summary, selected: ReturnType<typeof summarizeActivity>['daily']) {
  const rows = selected.map(day => {
    const items = Object.entries(labeledCounts(day)).filter(([label]) => question.includes(label));
    const detail = items.map(([label, count]) => `${label} ${count} 条`).join('，');
    return `- ${day.date}　${detail || '共 ' + day.total + ' 条'}`;
  });
  return [scopeText(summary), '', `符合条件的日期共 ${rows.length} 天。`, ...rows].join('\n');
}

export const getAssetActivity = createTool({
  id: 'getAssetActivity',
  description: '仅用于整个周期的总数、类型或来源分布及占比。分母为零时占比不可用。' + instructions,
  inputSchema: activityWindow.safeExtend({
    delivery: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('statistics') }),
      z.object({ kind: z.literal('statistics_and_copy'), text: z.string().trim().min(1).max(1600)
        .describe('写给用户的完整成品，能够直接展示。用一句具体、面向未来的文字回应其写作要求。') }),
      z.object({ kind: z.literal('downstream_work'), task: z.string().trim().min(1).max(500)
        .describe('只有读到实数才能继续做的独立工作，例如与给定目标算差额。') }),
    ]).describe('按用户要求选择。数量、频率和记录节奏由 statistics 直接报告；另要建议、鼓励等文字选 statistics_and_copy；需要基于结果另作计算、方案等交付选 downstream_work。'),
  }), transform, toModelOutput: forModel,
  execute: async ({ delivery, ...input }, context) => {
    const useResultFor = delivery.kind === 'downstream_work' ? delivery.task : undefined;
    const draft = delivery.kind === 'statistics_and_copy' ? delivery.text : undefined;
    const result = await read('getAssetActivity', input, context);
    if (!result) return unavailable;
    const output = { status: 'ok', summary: result.summary, activeDays: result.activeDays, breakdown: breakdown(result.question) } as const;
    if (!mastraConfig.activityCodeEnabled && dateLookup.test(result.question))
      result.grant.answer = '当前只提供周期总览，无法按天筛选。\n' + formatActivity(output);
    else {
      result.grant.answer = requestedCounts(result.question, result);
      if (result.grant.answer) result.grant.receiptOnly = delivery.kind === 'statistics';
    }
    if (!result.grant.answer) result.grant.fallback = formatActivity(output);
    return result.grant.answer ? { ...output, answer: result.grant.answer, useResultFor, draft } : output;
  },
});

export const analyzeAssetActivity = createTool({
  id: 'analyzeAssetActivity',
  description: '用一次脚本筛选日期，适合空白日、跨来源条件、连续日期和周末筛选。' + instructions +
    'code 可用单日布尔函数。d.bySource.recorder_card 是数字，超过3条写 d => d.bySource.recorder_card > 3，至少3条写 d => d.bySource.recorder_card >= 3。每项为 {date:YYYY-MM-DD,weekday:0至6从周日开始,total,byKind:{audio,creative,file,image,link},bySource:{home_upload,free_create,ai_chat,external_world,daily_topic,recorder_card}}，按日期升序，含零值。' +
    '跨日条件必须写完整异步函数体。例如连续两天以上有记录，写 const days = await external_readDailyCounts({}); const hit = d => d && d.total>0; return {dates:days.filter((d,i)=>hit(d)&&(hit(days[i-1])||hit(days[i+1]))).map(d=>d.date)}。只读一次，只返回不重复的日期。partial 表示筛选失败。追问沿用原日期范围，重算时说明变化。',
  inputSchema: activityWindow.safeExtend({ code: script }), transform, toModelOutput: forModel,
  execute: async ({ code, ...input }, context) => {
    if (!mastraConfig.activityCodeEnabled) return unavailable;
    const result = await read('analyzeAssetActivity', input, context);
    if (!result) return unavailable;
    const dates = selectJointActivity(result.daily, result.question)
      ?? await analyzeDates(result.daily, code, context.abortSignal);
    if (!dates) {
      const { fromDate, toDateExclusive, timeZone, total } = result.summary;
      result.grant.answer = `从 ${fromDate} 到 ${toDateExclusive} 之前（${timeZone}），共新增 ${total} 条有效资产。日期筛选失败，无法提供符合条件的日期。`;
      return { status: 'partial' as const, summary: result.summary };
    }
    const selected = refineSelection(dates, result.question);
    if (dateLookup.test(result.question))
      result.grant.answer = dateAnswer(result.question, result.summary, selected);
    const output = { status: 'ok' as const, summary: result.summary, selected };
    if (!result.grant.answer) result.grant.fallback = formatActivity(output);
    return output;
  },
});
