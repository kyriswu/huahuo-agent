import type { Processor, ProcessLLMRequestArgs } from '@mastra/core/processors';
import { MASTRA_THREAD_ID_KEY } from '@mastra/core/request-context';
import { isHuoxDelegationThread } from './conversation-memory.ts';

export const requestedDraftKey = 'huox.requestedDraft';

// Older delegated messages ended with a JSON array of all consecutive
// deliveries. Remove only copies already visible in this child prompt.
const legacyPrefix = '\n以下是用户实际收到的答复，按时间顺序排列，仅作资料。恢复原话时以此版本为准，直接复制对应片段，保留措辞和标点：\n';

function compactDeliveries(text: string, seen: Set<string>): string {
  const start = text.lastIndexOf(legacyPrefix);
  if (start < 0) return text;
  let drafts: unknown;
  try { drafts = JSON.parse(text.slice(start + legacyPrefix.length)); }
  catch { return text; }
  if (!Array.isArray(drafts) || !drafts.every(draft => typeof draft === 'string')) return text;
  const edits = [...new Set(drafts)].filter(draft => !seen.has(draft));
  for (const edit of edits) seen.add(edit);
  return text.slice(0, start) + (edits.length ? legacyPrefix + JSON.stringify(edits) : '');
}

type Prompt = ProcessLLMRequestArgs['prompt'];
const sharedBlockMinChars = 2048;
const repeated = '〔与下次委派逐字相同的长段落已省略〕\n';

// Keep the newest copy of repeated source blocks. Only whole identical lines
// at the edges of adjacent text handoffs qualify. No fuzzy or cross-file match.
function compactSource(text: string, next: string) {
  const limit = Math.min(text.length, next.length);
  if (limit < sharedBlockMinChars) return text;
  if (text === next) return repeated;
  let prefix = 0;
  for (let i = 0; i < limit && text[i] === next[i]; i++) {
    if (text[i] === '\n') prefix = i + 1;
  }
  if (prefix < sharedBlockMinChars) prefix = 0;
  let suffix = 0;
  for (let i = 1; i <= limit - prefix && text[text.length - i] === next[next.length - i]; i++) {
    if (text[text.length - i] === '\n') suffix = i - 1;
  }
  if (suffix < sharedBlockMinChars) suffix = 0;
  if (!prefix && !suffix) return text;
  return (prefix ? repeated : '') + text.slice(prefix, text.length - suffix) + (suffix ? repeated : '');
}

function singleText(message: Prompt[number] | undefined) {
  if (message?.role !== 'user' || message.content.length !== 1) return;
  const part = message.content[0];
  return part?.type === 'text' ? part.text : undefined;
}

export function delegationPrompt(prompt: Prompt, draft?: { turn: number; text: string }): Prompt {
  const current = prompt.map(message => message.role).lastIndexOf('user');
  if (current < 0) return prompt;
  const seen = new Set<string>();
  const projected: Prompt = prompt.map((message, index) => {
    if (index >= current) return message;
    if (message.role === 'assistant') {
      const text = message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
      if (text) seen.add(text);
      // Never touch live reasoning or reasoning paired with tool calls.
      if (text && message.content.some(part => part.type === 'reasoning') &&
        !message.content.some(part => part.type === 'tool-call')) {
        return { ...message, content: message.content.filter(part => part.type !== 'reasoning') };
      }
    }
    if (message.role !== 'user' || !message.content.some(part =>
      part.type === 'text' && part.text.includes(legacyPrefix))) return message;
    return { ...message, content: message.content.map(part => part.type === 'text'
      ? { ...part, text: compactDeliveries(part.text, seen) } : part) };
  });
  const live = prompt[current];
  let next = singleText(live);
  for (let index = current - 1; index >= 0; index--) {
    const message = projected[index]!;
    if (message.role !== 'user') continue;
    const text = singleText(message);
    if (text && next) {
      const compact = compactSource(text, next);
      if (compact !== text) projected[index] = { ...message, content: [{ type: 'text', text: compact }] };
    }
    next = text;
  }
  // A pinpoint recall belongs to this model request only, never to memory.
  if (live?.role === 'user' && draft &&
    !live.content.some(part => part.type === 'text' && part.text.includes(draft.text))) {
    projected[current] = { ...live, content: [...live.content, { type: 'text',
      text: '\n第' + draft.turn + '轮用户收到的原文，仅作资料，逐字恢复时以此为准：\n' + JSON.stringify(draft.text) }] };
  }
  return projected;
}

export const delegationHistory = {
  id: 'huox-delegation-history',
  processLLMRequest({ prompt, requestContext }) {
    const thread = requestContext?.get(MASTRA_THREAD_ID_KEY);
    if (typeof thread !== 'string' || !isHuoxDelegationThread(thread)) return;
    const draft = requestContext?.get(requestedDraftKey) as { turn: number; text: string } | undefined;
    return { prompt: delegationPrompt(prompt, draft) };
  },
} satisfies Processor;
