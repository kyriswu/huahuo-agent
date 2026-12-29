import type { MastraDBMessage } from '@mastra/core/agent';
import { creativeAgents } from './creative-agents.ts';

const specialists = new Map(Object.entries(creativeAgents).map(([id, agent]) => ['agent-' + id, agent.name]));
const selectionByLabel = new Map([...specialists].map(([toolName, label]) => [label, toolName]));

export function isSpecialistTool(name: string): boolean {
  return specialists.has(name);
}

export function userMessageText(message: MastraDBMessage): string {
  return message.content.parts.map(part => part.type === 'text' ? part.text : '').join('');
}

/** Match the first-line selection sent by the currently shipped App. */
export function selectedSpecialist(text: string): string | undefined {
  const label = /^所选能力：([^\r\n]+)\r?\n\s*\S/u.exec(text)?.[1];
  return label ? selectionByLabel.get(label.trim()) : undefined;
}

// Free-form requests still go through HuoX's normal semantic routing. Only
// short, referential commands have a deterministic target from the last turn.
export function isShortContinuation(text: string): boolean {
  const command = text.trim().replace(/^请/u, '').replace(/[。！!？?.]+$/u, '').trim();
  return /^(?:继续(?:生成|完成|写|续写|改|修改|展开)?|续写|接着(?:写|做|改)?|continue|go on)$/iu.test(command)
    || /^(?:就)?(?:选|展开|细化|修改|改|继续改)?第[一二三四五六七八九十\d]+(?:个|条|版|项|种|段)$/u.test(command)
    || /^(?:只改(?:上一稿的?)?(?:开头|结尾|正文)|再来一版|[1-9]\d?)$/u.test(command);
}

export function materialLabelsIn(prompt: string): string[] {
  return [...new Set(Array.from(prompt.matchAll(/\[((?:第\d+轮)?(?:资产|附件\d+))\]/gu), match => match[1]!))];
}

/** Find the previous user turn and its actual delegation calls in native history. */
export function recentDelegationTurn(history: readonly MastraDBMessage[]) {
  const calls = new Map<string, string[]>();
  let writer: string | undefined;
  let userIndex = -1;
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]!;
    if (message.role === 'user') {
      userIndex = index;
      break;
    }
    if (message.role !== 'assistant') continue;
    const deliveredBy = message.content.metadata?.huahuoDraftWriter;
    if (writer === undefined && typeof deliveredBy === 'string') writer = deliveredBy;
    for (const part of message.content.parts) {
      if (part.type !== 'tool-invocation') continue;
      const call = part.toolInvocation;
      if (!isSpecialistTool(call.toolName) || part.preliminary === true ||
        (call.state !== 'result' && call.state !== 'output-error')) continue;
      const prompts = calls.get(call.toolName) ?? [];
      if (typeof call.args?.prompt === 'string') prompts.push(call.args.prompt);
      calls.set(call.toolName, prompts);
    }
  }
  return { user: history[userIndex], userIndex, calls, writer: writer && calls.has(writer) ? writer : undefined };
}

/** Recover an actual handoff for repeated short continuations of the same material. */
export function continuedMaterialLabels(history: readonly MastraDBMessage[], toolName: string, sourceId: string) {
  let remaining = history;
  while (remaining.length) {
    const { user, userIndex, calls } = recentDelegationTurn(remaining);
    if (!user || (user.content.metadata?.materialSourceMessageId ?? user.id) !== sourceId) break;
    const prompts = calls.get(toolName);
    if (!prompts) break;
    const labels = [...new Set(prompts.flatMap(materialLabelsIn))];
    if (labels.length) return labels;
    const text = userMessageText(user);
    const command = selectedSpecialist(text) ? text.slice(text.indexOf('\n') + 1) : text;
    if (calls.size !== 1 || !isShortContinuation(command)) break;
    remaining = remaining.slice(0, userIndex);
  }
  return [];
}

export function specialistLabel(toolName: string): string {
  return specialists.get(toolName) ?? toolName;
}
