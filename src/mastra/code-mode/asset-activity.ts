import { createCodeMode, createTool } from '@mastra/core/tools';
import { QuickJsCodeModeTransport } from '@mastra/quickjs';
import { z } from 'zod';
import type { DailyCount } from '../../application/asset-activity.js';

const selection = z.object({ dates: z.array(z.iso.date()).max(62) }).strict();
export const script = z.string().min(1).max(8192).refine(value => Buffer.byteLength(value) <= 8192);

function dateProgram(code: string) {
  // A misspelled dimension must fail the analysis instead of silently
  // selecting no dates when JavaScript compares undefined with a number.
  const checkedRead = `
    {
      const read = external_readDailyCounts;
      const checked = counts => new Proxy(counts, {
        get(target, key) {
          if (typeof key === 'string' && !Object.hasOwn(target, key)) throw new Error('UNKNOWN_COUNT');
          return target[key];
        }
      });
      globalThis.external_readDailyCounts = async input => (await read(input)).map(day =>
        checked({ ...day, bySource: checked(day.bySource), byKind: checked(day.byKind) }));
    }
  `;
  // A single-day predicate is shorthand for the same one-read, dates-only contract.
  if (!/^\s*(?:\w+|\(\s*\w+\s*\))\s*=>/u.test(code)) return checkedRead + code;
  return checkedRead + `
    const predicate = (${code.trim().replace(/;$/u, '')});
    const days = await external_readDailyCounts({});
    return { dates: days.filter(day => {
      const keep = predicate(day);
      if (typeof keep !== 'boolean') throw new Error('BOOLEAN_REQUIRED');
      return keep;
    }).map(day => day.date) };
  `;
}

export async function analyzeDates(daily: DailyCount[], code: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  try {
    const readDailyCounts = createTool({
      id: 'readDailyCounts', description: 'Read the authorized daily counts once.',
      inputSchema: z.object({}).strict(),
      execute: async () => daily.map(day => ({ ...day, weekday: new Date(day.date).getUTCDay() })),
    });
    const { tool } = createCodeMode({
      id: 'activity_compute', tools: { readDailyCounts },
      maxCalls: 1, maxConcurrentCalls: 1, maxResultBytes: 65536, timeout: 2000,
      maxLogBytes: 0, maxLogLines: 0,
    }, new QuickJsCodeModeTransport({ memoryLimitMb: 32, maxInterruptTicks: 10000 }));
    const response = await tool.execute!({ code: dateProgram(script.parse(code)) }, { abortSignal: signal });
    if (!response.success || Buffer.byteLength(JSON.stringify(response.result ?? null)) > 4096) return;
    const { dates } = selection.parse(response.result);
    const chosen = new Set(dates);
    const matching = daily.filter(item => chosen.has(item.date));
    if (matching.length === dates.length) return matching;
  } catch {
    // The outer tool reports an incomplete analysis with the verified totals only.
  } finally {
    signal?.throwIfAborted();
  }
}
