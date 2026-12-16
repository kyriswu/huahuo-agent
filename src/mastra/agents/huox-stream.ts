import { TransformStream } from 'node:stream/web';
import type { ChunkType, MastraStreamTransform } from '@mastra/core/stream';
import { materialToolName, projectAssetSources, ragToolName } from '../chat-asset-sources.ts';

// Project the public stream after the agent loop. The supervisor still consumes
// the original tool result and each specialist keeps its own transcript.
export const compactHuoxStream: MastraStreamTransform = () => new TransformStream<ChunkType, ChunkType>({
  transform(chunk, controller) {
    switch (chunk.type) {
      case 'step-start': {
        const { messageId, startedAt, modelId, provider } = chunk.payload;
        controller.enqueue({ ...chunk, payload: { messageId, startedAt, modelId, provider, request: {} } });
        return;
      }
      case 'step-finish': {
        const { messageId, stepResult, output } = chunk.payload;
        controller.enqueue({ ...chunk, payload: { messageId, stepResult, metadata: {}, output: { usage: output.usage } } });
        return;
      }
      case 'finish': {
        const { messageId, stepResult, stopCause, output } = chunk.payload;
        controller.enqueue({ ...chunk, payload: { messageId, stepResult, stopCause, metadata: {},
          output: { usage: output.usage }, messages: { all: [], user: [], nonUser: [] } } });
        return;
      }
      case 'tool-output': {
        // Studio can show which method is running without receiving child prompts,
        // documents, samples or a second copy of every generated token.
        const child = chunk.payload.output;
        if (!chunk.payload.toolName?.startsWith('agent-')) break;
        if (child?.type === 'tool-call') {
          const { toolName, toolCallId, args } = child.payload;
          const detail = toolName === 'skill' ? { name: args?.name }
            : toolName === 'skill_read' ? { skillName: args?.skillName, path: args?.path } : {};
          controller.enqueue({ ...chunk, payload: { ...chunk.payload,
            output: { type: child.type, runId: child.runId, from: child.from, payload: { toolName, toolCallId, args: detail } } } });
        }
        return;
      }
      case 'tool-result': {
        const { toolName, toolCallId, result, isError } = chunk.payload;
        if (toolName === ragToolName) {
          controller.enqueue({ ...chunk, payload: { toolName, toolCallId, isError, result: projectAssetSources(result) } });
          return;
        }
        if (toolName === materialToolName) return;
        if (!toolName.startsWith('agent-')) break;
        let displayResult: string | { text: string } | null = null;
        if (typeof result === 'string') displayResult = result;
        else if (result && typeof result === 'object' && 'text' in result && typeof result.text === 'string') {
          displayResult = { text: result.text };
        }
        controller.enqueue({ ...chunk, payload: { toolName, toolCallId, isError, result: displayResult } });
        return;
      }
    }
    controller.enqueue(chunk);
  },
});
