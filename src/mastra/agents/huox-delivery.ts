import type { DelegationCompleteContext } from '@mastra/core/agent';
import type { Processor } from '@mastra/core/processors';
import { projectDelegationResult } from './huox-stream.ts';

export type DeliveryStatus = 'completed' | 'partial' | 'incomplete' | 'interrupted' | 'failed' | 'unconfirmed';

function deliveryStatus({ result, success }: DelegationCompleteContext): DeliveryStatus {
  if (result.finishReason === 'abort') return 'interrupted';
  if (!success || result.finishReason === 'error') return 'failed';
  if (result.finishReason === 'length') return result.text.trim() ? 'partial' : 'incomplete';
  if (!result.text.trim() || (result.finishReason && result.finishReason !== 'stop')) return 'incomplete';
  return result.finishReason === 'stop' ? 'completed' : 'unconfirmed';
}

/** Share the actual delegation outcome with the tool-result processor for this run. */
export function createHuoxDelivery() {
  const outcomes = new Map<string, NonNullable<ReturnType<typeof projectDelegationResult>>>();
  const processor = {
    id: 'huox-delivery',
    processToolResult({ toolName, toolCallId, args, result, messageList }) {
      if (!toolName.startsWith('agent-') || !result || typeof result !== 'object') return;
      const outcome = outcomes.get(toolCallId);
      if (!outcome) return;
      // Native agent output validation drops finishReason. Add the display field
      // after validation while keeping the result and its native toModelOutput.
      messageList.updateToolInvocation({
        type: 'tool-invocation',
        toolInvocation: { state: 'result', toolName, toolCallId, args,
          result: { ...result, deliveryStatus: outcome.deliveryStatus } },
      });
      outcomes.delete(toolCallId);
      return messageList;
    },
    processOutputResult({ messages, messageList, result }) {
      const latest = messages.filter(message => message.role === 'assistant' && messageList.isNewMessage(message)).at(-1);
      return messages.map(message => {
        if (message.role !== 'assistant' || !messageList.isNewMessage(message)) return message;
        return { ...message, content: { ...message.content,
          ...(message.id === latest?.id && { metadata: {
            ...message.content.metadata, huahuoFinishReason: result.finishReason,
          } }),
          // Failed execute() calls bypass processToolResult. Preserve only
          // child activity reported by the native delegation completion hook.
          parts: message.content.parts.map(part => {
            if (part.type !== 'tool-invocation' || part.toolInvocation.state !== 'output-error') return part;
            const outcome = outcomes.get(part.toolInvocation.toolCallId);
            if (!outcome) return part;
            const value = part.toolInvocation.result;
            return { ...part, toolInvocation: { ...part.toolInvocation,
              result: { ...(value && typeof value === 'object' ? value : {}), ...outcome },
            } };
          }),
        } };
      });
    },
  } satisfies Processor;
  return { processor, record(context: DelegationCompleteContext) {
    const activity = projectDelegationResult({ ...context.result, deliveryStatus: deliveryStatus(context) });
    if (activity) outcomes.set(context.toolCallId, activity);
  } };
}
