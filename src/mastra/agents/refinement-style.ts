import { ToolCallFilter, type Processor } from '@mastra/core/processors';
import type { MastraDBMessage } from '@mastra/core/agent';

// Only a successful skill load in this turn identifies the active method.
// A subsequent skill load (or a new user turn) closes that scope.
export function usingSituationMethod(messages: readonly MastraDBMessage[]) {
  let active = false;
  for (const message of messages) {
    if (message.role === 'user') active = false;
    if (message.role !== 'assistant') continue;
    for (const part of message.content.parts) {
      if (part.type !== 'tool-invocation' || part.toolInvocation.toolName !== 'skill') continue;
      const call = part.toolInvocation;
      active = call.state === 'result' && call.args?.name === 'an-situation-design'
        && typeof call.result === 'string' && call.result.startsWith('# 情境设计');
    }
  }
  return active;
}

const priorStyle = new ToolCallFilter({ exclude: ['readLanguageStyle'] });
const allStyle = new ToolCallFilter({ exclude: ['readLanguageStyle'], filterAfterToolSteps: 0 });

export const refinementStyle = {
  id: 'refinement-style',
  processInputStep({ messageList, tools, activeTools }) {
    if (tools && !usingSituationMethod(messageList.get.response.db())) {
      return { activeTools: (activeTools ?? Object.keys(tools)).filter(name => name !== 'readLanguageStyle') };
    }
  },
  processLLMRequest(args) {
    const allowed = usingSituationMethod(args.messageList?.get.response.db() ?? []);
    return (allowed ? priorStyle : allStyle).processLLMRequest(args);
  },
} satisfies Processor;
