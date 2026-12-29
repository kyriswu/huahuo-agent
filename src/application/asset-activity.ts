import { z } from 'zod';

const kinds = ['audio', 'creative', 'file', 'image', 'link'] as const;
const sources = {
  home_upload: kinds, free_create: ['creative'], ai_chat: ['image', 'file', 'creative'],
  external_world: ['link'], daily_topic: ['link'], recorder_card: ['audio'],
} as const;
const source = z.enum(Object.keys(sources) as (keyof typeof sources)[]);
const pairs = Object.values(sources).reduce((sum, group) => sum + group.length, 0);
export const activityWindow = z.object({
  days: z.number().int().min(1).max(62),
  offsetDays: z.number().int().min(0).max(61).optional(),
}).strict().refine(input => input.days + (input.offsetDays ?? 0) <= 62);
export type ActivityWindow = z.infer<typeof activityWindow>;

const row = z.object({
  date: z.iso.date(), assetKind: z.enum(kinds), sourceKind: source, count: z.number().int().positive().max(2147483647),
}).strict();
const snapshot = z.object({
  fromDate: z.iso.date(), toDateExclusive: z.iso.date(), asOf: z.iso.datetime({ offset: true }),
  timeZone: z.string().min(1).max(64), complete: z.literal(true), rows: z.array(row).max(62 * pairs),
}).strict();
type Snapshot = z.infer<typeof snapshot>;

// These are calendar labels, not elapsed time between local midnights.
function addDays(date: string, days: number) {
  const value = new Date(date);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function activityResponse(input: ActivityWindow) {
  return snapshot.refine(({ fromDate, toDateExclusive, rows, asOf, timeZone }) => {
    try {
      const today = new Intl.DateTimeFormat('sv-SE', { timeZone, calendar: 'iso8601' }).format(new Date(asOf));
      if (toDateExclusive !== addDays(today, -(input.offsetDays ?? 0)) ||
        fromDate !== addDays(toDateExclusive, -input.days)) return false;
    } catch { return false; }
    const seen = new Set<string>();
    for (const item of rows) {
      const key = [item.date, item.assetKind, item.sourceKind].join('/');
      if (item.date < fromDate || item.date >= toDateExclusive || seen.has(key) ||
        !sources[item.sourceKind].some(kind => kind === item.assetKind)) return false;
      seen.add(key);
    }
    return true;
  });
}

function counts() {
  return {
    total: 0,
    bySource: { home_upload: 0, free_create: 0, ai_chat: 0, external_world: 0, daily_topic: 0, recorder_card: 0 },
    byKind: { audio: 0, creative: 0, file: 0, image: 0, link: 0 },
  };
}

function accumulate(target: ReturnType<typeof counts>, item: z.infer<typeof row>) {
  target.total += item.count;
  target.byKind[item.assetKind] += item.count;
  target.bySource[item.sourceKind] += item.count;
}

export function summarizeActivity({ rows, ...window }: Snapshot) {
  const summary = { ...window, ...counts() };
  const activeDays = counts();
  const days = new Map<string, DailyCount>();
  for (let date = window.fromDate; date < window.toDateExclusive; date = addDays(date, 1))
    days.set(date, { date, ...counts() });
  for (const item of rows) {
    const day = days.get(item.date)!;
    if (day.total === 0) activeDays.total++;
    if (day.byKind[item.assetKind] === 0) activeDays.byKind[item.assetKind]++;
    if (day.bySource[item.sourceKind] === 0) activeDays.bySource[item.sourceKind]++;
    accumulate(summary, item);
    accumulate(day, item);
  }
  return { summary, activeDays, daily: [...days.values()] };
}

export type DailyCount = { date: string } & ReturnType<typeof counts>;

// Only the two-source condition is deterministic here. Leave any additional
// filters to the date program, including explicit thresholds and weekdays.
export function selectJointActivity(daily: DailyCount[], question: string) {
  const both = /(?:录音卡和聊天沉淀|聊天沉淀和录音卡)(?:都|同时)有新增/u;
  const dates = /哪[几些]?[天日]/u;
  if (!both.test(question) || !dates.test(question)) return;
  const extra = question.replace(both, '').replace(dates, '')
    .replace(/^(?:请|帮我)?(?:(?:过去|最近|近|前)\s*(?:\d+|[一二三四五六七八九十两]+)\s*(?:个完整自然日|天|日|周)|上周)?/u, '')
    .replace(/(?:我的?|有|里|的是|[，,？?。\s])/gu, '');
  if (extra) return;
  return daily.filter(({ bySource }) => bySource.recorder_card > 0 && bySource.ai_chat > 0);
}

// Apply only explicit conjunctive restrictions. Disjunctions and complex
// conditions belong to the program, which can evaluate the whole window.
export function refineSelection(selected: DailyCount[], question: string) {
  if (/或者|或|任一|其一|除外|排除|不超过|不满足/u.test(question)) return selected;
  const threshold = /录音卡(?:资产|记录)?(?:新增|数量|有)?\s*(超过|至少)\s*(\d+)\s*条/u.exec(question);
  if (threshold) {
    const n = Number(threshold[2]);
    selected = selected.filter(day => threshold[1] === '超过'
      ? day.bySource.recorder_card > n : day.bySource.recorder_card >= n);
  }
  const consecutive = /连续\s*(\d+|两|二|三|四|五|六|七)\s*天(?:以上|及以上)/u.exec(question);
  if (!consecutive) return selected;
  const value = consecutive[1]!;
  const minimum = value === '两' ? 2 : Number(value) || '一二三四五六七'.indexOf(value) + 1;
  const kept: DailyCount[] = [];
  let start = 0;
  for (let i = 1; i <= selected.length; i++) {
    if (selected[i]?.date === addDays(selected[i-1]!.date, 1)) continue;
    if (i - start >= minimum) kept.push(...selected.slice(start, i));
    start = i;
  }
  return kept;
}
