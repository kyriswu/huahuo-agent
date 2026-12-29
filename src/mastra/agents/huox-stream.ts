import { TransformStream } from 'node:stream/web';
import type { ChunkType, MastraStreamTransform } from '@mastra/core/stream';
import { materialToolName, projectAssetSources, ragToolName } from '../chat-asset-sources.ts';
import { huoxSkillDisplayName } from './skill-display-names.ts';
import { webReceipt } from '../tools/mcp/deepseek-web/schemas.js';
import { isActivityTool, projectActivity } from '../tools/asset-activity.js';

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function isContextRead(toolName: unknown) {
  return toolName === 'getAssetInsight' || toolName === 'getAssetSummary' || toolName === 'readConversationTurn';
}

function readReceipt(output: unknown) {
  const status = record(output)?.status;
  return { status: typeof status === 'string' ? status : '已读取历史文字' };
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

function skillLabel(toolName: unknown, value: unknown) {
  const args = skillArgs(toolName, value);
  const name = args.name ?? args.skillName;
  return name ? { skillNameZh: huoxSkillDisplayName(name) } : {};
}

function projectChildTool(value: unknown, labelSkills = false) {
  const tool = record(value);
  if (!tool || typeof tool.toolName !== 'string' || typeof tool.toolCallId !== 'string') return undefined;
  return {
    toolName: tool.toolName, toolCallId: tool.toolCallId, args: skillArgs(tool.toolName, tool.args),
    ...(labelSkills && skillLabel(tool.toolName, tool.args)),
    ...(tool.isError === true && { isError: true }),
    ...(tool.preliminary === true && { preliminary: true }),
  };
}

/** Delivery also stores these records. Add display labels only at public response boundaries. */
export function projectDelegationResult(value: unknown, labelSkills = false) {
  const result = record(value);
  if (!result) return null;
  return {
    ...(typeof result.deliveryStatus === 'string' && { deliveryStatus: result.deliveryStatus }),
    ...(Array.isArray(result.subAgentToolResults) && {
      subAgentToolResults: result.subAgentToolResults.map(tool => projectChildTool(tool, labelSkills)).filter(tool => tool !== undefined),
    }),
    ...(Array.isArray(result.subAgentPendingToolCalls) && {
      subAgentPendingToolCalls: result.subAgentPendingToolCalls.map(tool => projectChildTool(tool, labelSkills)).filter(tool => tool !== undefined),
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
      if (!chunk.payload.toolName || isDelegationTool(chunk.payload.toolName) || isActivityTool(chunk.payload.toolName)
        || isContextRead(chunk.payload.toolName)) return;
      break;
    case 'tool-call-input-streaming-start': {
      const { toolName, toolCallId } = chunk.payload;
      if (isDelegationTool(toolName)) return { ...chunk, payload: { toolName, toolCallId } };
      break;
    }
    case 'tool-call': {
      const { toolName, toolCallId } = chunk.payload;
      if (isDelegationTool(toolName) || isActivityTool(toolName) || isContextRead(toolName))
        return { ...chunk, payload: { toolName, toolCallId, args: {} } };
      break;
    }
    case 'tool-output': {
      const { output: child, toolName, toolCallId } = chunk.payload;
      if (!isDelegationTool(toolName)) break;
      if (!['tool-call', 'tool-result', 'tool-error', 'tool-output-denied'].includes(child?.type)) return;
      const step = projectChildTool(child.payload, true);
      if (!step) return;
      return { ...chunk, payload: { toolName, toolCallId,
        output: { type: child.type, runId: child.runId, from: child.from, payload: step } } };
    }
    case 'tool-error': {
      const { toolName, toolCallId } = chunk.payload;
      if (isContextRead(toolName)) return { ...chunk, payload: { toolName, toolCallId, error: '读取未完成' } };
      if (isActivityTool(toolName)) return { ...chunk, payload: { toolName, toolCallId, error: '统计未完成' } };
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
      if (isContextRead(toolName)) return { ...chunk, payload: {
        toolName, toolCallId, args: {}, result: readReceipt(result), isError, preliminary,
      } };
      if (isActivityTool(toolName)) return { ...chunk, payload: {
        toolName, toolCallId, args: {}, result: projectActivity(result), isError, preliminary,
      } };
      if (toolName === 'onlineSearch' || toolName === 'urlFetch') {
        return { ...chunk, payload: { toolName, toolCallId, isError, preliminary, result: webReceipt(result) } };
      }
      if (toolName === ragToolName) {
        return { ...chunk, payload: { toolName, toolCallId, isError, preliminary, result: projectAssetSources(result) } };
      }
      if (toolName === materialToolName) return;
      if (isDelegationTool(toolName)) {
        return { ...chunk, payload: { toolName, toolCallId, isError, preliminary, result: projectDelegationResult(result, true) } };
      }
      break;
    }
  }
  if (chunk.type === 'tool-call' || chunk.type === 'tool-result' || chunk.type === 'tool-error') {
    return { ...chunk, payload: { ...chunk.payload, ...skillLabel(chunk.payload.toolName, chunk.payload.args) } } as typeof chunk;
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
  if (!call) return value;
  if (isContextRead(call.toolName)) return {
    toolCallId: call.toolCallId, toolName: call.toolName, state: call.state, args: {}, isError: call.isError,
    ...(call.result !== undefined && { result: readReceipt(call.result) }),
    ...(call.state === 'output-error' && { errorText: '读取未完成' }),
  };
  if ((call.toolName === 'onlineSearch' || call.toolName === 'urlFetch') && call.result !== undefined)
    return { ...call, result: webReceipt(call.result) };
  if (isActivityTool(call.toolName)) return {
    toolCallId: call.toolCallId, toolName: call.toolName, state: call.state, args: {}, isError: call.isError,
    ...(call.result !== undefined && { result: projectActivity(call.result) }),
    ...(call.state === 'output-error' && { errorText: '统计未完成' }),
  };
  if (!isDelegationTool(call.toolName)) return { ...call, ...skillLabel(call.toolName, call.args) };
  const { toolCallId, toolName, state, result, isError } = call;
  return { toolCallId, toolName, state, args: {}, isError,
    ...(result !== undefined && { result: projectDelegationResult(result, true) }),
    ...(state === 'output-error' && { errorText: '专业任务执行失败' }),
  };
}

function projectMessageParts(content: Record<string, unknown>) {
  return {
    ...content,
    ...(Array.isArray(content.parts) && { parts: content.parts.map(value => {
      const part = record(value);
      if (part?.type !== 'tool-invocation') return value;
      if (!isDelegationTool(record(part.toolInvocation)?.toolName)) {
        return { ...part, toolInvocation: projectInvocation(part.toolInvocation) };
      }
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
