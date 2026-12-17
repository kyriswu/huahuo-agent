import { TransformStream } from 'node:stream/web';
import type { ChunkType, MastraStreamTransform } from '@mastra/core/stream';
import { materialToolName, projectAssetSources, ragToolName } from '../chat-asset-sources.ts';

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function isDelegationTool(name: unknown): name is string {
  return typeof name === 'string' && name.startsWith('agent-');
}

function skillArgs(toolName: unknown, value: unknown) {
  const args = record(value);
  const key = toolName === 'skill' ? 'name' : toolName === 'skill_read' ? 'skillName' : undefined;
  const name = key && args?.[key];
  return key && typeof name === 'string' && /^[a-z0-9-]{1,80}$/u.test(name) ? { [key]: name } : {};
}

function projectChildTool(value: unknown) {
  const tool = record(value);
  if (!tool || typeof tool.toolName !== 'string' || typeof tool.toolCallId !== 'string') return undefined;
  return {
    toolName: tool.toolName, toolCallId: tool.toolCallId, args: skillArgs(tool.toolName, tool.args),
    ...(tool.isError === true && { isError: true }),
    ...(tool.preliminary === true && { preliminary: true }),
  };
}

/** Keep only fields the chat uses to describe actual child calls. */
export function projectDelegationResult(value: unknown) {
  const result = record(value);
  if (!result) return null;
  return {
    ...(typeof result.deliveryStatus === 'string' && { deliveryStatus: result.deliveryStatus }),
    ...(Array.isArray(result.subAgentToolResults) && {
      subAgentToolResults: result.subAgentToolResults.map(projectChildTool).filter(tool => tool !== undefined),
    }),
    ...(Array.isArray(result.subAgentPendingToolCalls) && {
      subAgentPendingToolCalls: result.subAgentPendingToolCalls.map(projectChildTool).filter(tool => tool !== undefined),
    }),
  };
}

// Apply the same projection to the initial stream and the native replay. The
// supervisor and its specialists still use the original internal results.
export function projectHuoxChunk(chunk: ChunkType): ChunkType | undefined {
  switch (chunk.type) {
    case 'step-start': {
      const { messageId, startedAt, modelId, provider } = chunk.payload;
      return { ...chunk, payload: { messageId, startedAt, modelId, provider, request: {} } };
    }
    case 'step-finish': {
      const { messageId, stepResult, output } = chunk.payload;
      return { ...chunk, payload: { messageId, stepResult, metadata: {}, output: { usage: output.usage } } };
    }
    case 'finish': {
      const { messageId, stepResult, stopCause, output } = chunk.payload;
      return { ...chunk, payload: { messageId, stepResult, stopCause, metadata: {},
        output: { usage: output.usage }, messages: { all: [], user: [], nonUser: [] } } };
    }
    case 'tool-call-delta':
      if (!chunk.payload.toolName || isDelegationTool(chunk.payload.toolName)) return;
      break;
    case 'tool-call-input-streaming-start': {
      const { toolName, toolCallId } = chunk.payload;
      if (isDelegationTool(toolName)) return { ...chunk, payload: { toolName, toolCallId } };
      break;
    }
    case 'tool-call': {
      const { toolName, toolCallId } = chunk.payload;
      if (isDelegationTool(toolName)) return { ...chunk, payload: { toolName, toolCallId, args: {} } };
      break;
    }
    case 'tool-output': {
      const { output: child, toolName, toolCallId } = chunk.payload;
      if (!isDelegationTool(toolName)) break;
      if (!['tool-call', 'tool-result', 'tool-error', 'tool-output-denied'].includes(child?.type)) return;
      const step = projectChildTool(child.payload);
      if (!step) return;
      return { ...chunk, payload: { toolName, toolCallId,
        output: { type: child.type, runId: child.runId, from: child.from, payload: step } } };
    }
    case 'tool-error': {
      const { toolName, toolCallId } = chunk.payload;
      if (isDelegationTool(toolName)) return { ...chunk, payload: { toolName, toolCallId, error: '专业任务执行失败' } };
      break;
    }
    case 'tool-output-denied': {
      const { toolName, toolCallId, approval } = chunk.payload;
      if (isDelegationTool(toolName)) return { ...chunk, payload: {
        toolName, toolCallId, approval: { id: approval.id, approved: false },
      } };
      break;
    }
    case 'tool-result': {
      const { toolName, toolCallId, result, isError, preliminary } = chunk.payload;
      if (toolName === ragToolName) {
        return { ...chunk, payload: { toolName, toolCallId, isError, preliminary, result: projectAssetSources(result) } };
      }
      if (toolName === materialToolName) return;
      if (isDelegationTool(toolName)) {
        return { ...chunk, payload: { toolName, toolCallId, isError, preliminary, result: projectDelegationResult(result) } };
      }
      break;
    }
  }
  return chunk;
}

export const compactHuoxStream: MastraStreamTransform = () => new TransformStream<ChunkType, ChunkType>({
  transform(chunk, controller) {
    const projected = projectHuoxChunk(chunk);
    if (projected) controller.enqueue(projected);
  },
});

function projectInvocation(value: unknown) {
  const call = record(value);
  if (!call || !isDelegationTool(call.toolName)) return value;
  const { toolCallId, toolName, state, result, isError } = call;
  return { toolCallId, toolName, state, args: {}, isError,
    ...(result !== undefined && { result: projectDelegationResult(result) }),
    ...(state === 'output-error' && { errorText: '专业任务执行失败' }),
  };
}

function projectMessageParts(content: Record<string, unknown>) {
  return {
    ...content,
    ...(Array.isArray(content.parts) && { parts: content.parts.map(value => {
      const part = record(value);
      if (part?.type !== 'tool-invocation' || !isDelegationTool(record(part.toolInvocation)?.toolName)) return value;
      return { type: part.type, preliminary: part.preliminary, toolInvocation: projectInvocation(part.toolInvocation) };
    }) }),
    ...(Array.isArray(content.toolInvocations) && { toolInvocations: content.toolInvocations.map(projectInvocation) }),
  };
}

export function projectHuoxHistory(value: unknown) {
  const response = record(value);
  if (!response) return value;
  const project = (value: unknown) => {
    const message = record(value);
    if (message?.role !== 'assistant') return value;
    const content = record(message.content);
    return { ...projectMessageParts(message), ...(content && { content: projectMessageParts(content) }) };
  };
  return {
    ...response,
    ...(Array.isArray(response.messages) && { messages: response.messages.map(project) }),
    ...(Array.isArray(response.uiMessages) && { uiMessages: response.uiMessages.map(project) }),
  };
}
