import { REPROCESS_PART_KEY, type Processor, type ProcessInputStepArgs } from '@mastra/core/processors';
import type { ChunkType } from '@mastra/core/stream';
import type { RequestContext } from '@mastra/core/request-context';
import { chatMaterialTurn, hydrateMaterialReads, materialPrompt } from '../chat-attachment-turn.ts';
import { agentModel } from '../model-config.ts';
import { asksAttachmentCount, isActivityTool } from '../tools/asset-activity.js';
import { asksRecordingStatus, recordingToolName, recordingUnavailable } from '../tools/recording-status.js';

const materialAnswers = new WeakMap<RequestContext, { runId: string; answer: string }>();

export const materialAnswerGuard = {
  id: 'huox-material-answer',
  async processOutputStream({ part, requestContext, state }) {
    const recording = chatMaterialTurn.getStore()?.recording;
    const querying = recording && recording.runId === part.runId;
    if (querying) {
      // Hold the fallback until we know whether this step actually called the tool.
      if (part.type === 'text-delta' && !recording.answer) {
        state.pending = { ...part, payload: { ...part.payload, text: recordingUnavailable } };
        return null;
      }
      if (part.type === 'step-finish' && state.pending) {
        const pending = state.pending as ChunkType;
        delete state.pending;
        if (!recording.answer && part.payload.stepResult.reason !== 'tool-calls') {
          state[REPROCESS_PART_KEY] = part;
          return pending;
        }
      }
    }
    if (part.type !== 'text-delta') return part;
    const fixed = requestContext && materialAnswers.get(requestContext);
    const answer = querying ? recording.answer
      : fixed?.runId === part.runId ? fixed.answer : undefined;
    if (!answer) return part;
    if (state.delivered) return null;
    state.delivered = true;
    return { ...part, payload: { ...part.payload, text: answer } };
  },
} satisfies Processor;

export function materialToolStep(
  { stepNumber, providerOptions, systemMessages, requestContext, runId }: ProcessInputStepArgs,
  turn: ReturnType<typeof chatMaterialTurn.getStore>, user: ProcessInputStepArgs['messages'][number] | undefined,
  text: string, selected: string | undefined,
) {
  const recording = turn?.recording;
  if (recording && runId && requestContext) {
    if (stepNumber === 0) recording.runId = runId;
    const first = stepNumber === 0 && recording.runId === runId;
    return {
      activeTools: first ? [recordingToolName] : [],
      toolChoice: first ? { type: 'tool' as const, toolName: recordingToolName } : 'none' as const,
      systemMessages: [...systemMessages, { role: 'system' as const, content: first
        ? '先调用 getRecordingStatus，参数为空对象。' : '只复述工具返回的答复。' }],
      ...(agentModel.startsWith('deepseek/') && {
        providerOptions: { ...providerOptions, deepseek: { ...providerOptions?.deepseek, thinking: { type: 'disabled' } } },
      }),
    };
  }
  const hasAttachment = turn
    ? turn.images.length > 0 || turn.documents.some(document => document.label.startsWith('附件'))
    : user?.content.parts.some(part => part.type === 'file');
  const countTarget = hasAttachment && (!turn?.inherited || /(?:上次|上轮|上一轮|之前|刚才|上面)的?附件/u.test(text));
  const missing = asksAttachmentCount(text) && !countTarget ? '我这边没收到附件，发过来我再帮你数。'
    : !turn?.privateInquiry && !hasAttachment && asksRecordingStatus(text) ? '请先引用要查询的那条录音，我再帮你看处理进度。' : undefined;
  if (requestContext && runId && !selected && missing) {
    materialAnswers.set(requestContext, { runId, answer: missing });
    return { activeTools: [], toolChoice: 'none' as const,
      systemMessages: [...systemMessages, { role: 'system' as const, content: missing }] };
  }
}

export const huoxAssetScope = {
  id: 'huox-asset-scope',
  processInput({ messages }) {
    const turn = chatMaterialTurn.getStore();
    if (!turn) return messages;
    const incoming = turn.messageId ?? messages.filter(message => message.role === 'user').at(-1)?.id;
    const attachments = turn.attachments?.map(({ resourceId, fileName, mimeType, kind, sourceMessageId, pageCount, documentVersion }) => ({
      resourceId, fileName, mimeType, kind, sourceMessageId, pageCount, documentVersion,
    }));
    return messages.map(message => message.role === 'user' && message.id === incoming
      ? { ...message, content: { ...message.content, metadata: { ...message.content.metadata,
        ...(attachments && { attachments }),
        ...(turn.assetReference && { assetReference: turn.assetReference }),
        ...(turn.materialSourceMessageId && { materialSourceMessageId: turn.materialSourceMessageId }),
        ...(turn.privateInquiry && { materialPrivateInquiry: true }),
      } } }
      : message);
  },
  processLLMRequest({ prompt, activeTools, stepNumber }) {
    const turn = chatMaterialTurn.getStore();
    if (turn?.inherited && activeTools?.length === 0 && asksAttachmentCount(turn.userText)) return;
    const latestUser = prompt.map(message => message.role).lastIndexOf('user');
    if (latestUser < 0) return;
    // Some OpenAI-compatible providers ignore a named tool choice. Keep the
    // instruction next to the question, only in the first provider request.
    if (stepNumber === 0 && activeTools?.length === 1 &&
      (turn?.recording ? activeTools[0] === recordingToolName : !turn && isActivityTool(activeTools[0]))) {
      const tool = activeTools[0];
      return { prompt: prompt.map((message, index) => index === latestUser && message.role === 'user'
        ? { ...message, content: [...message.content, {
          type: 'text' as const, text: '\n先调用 ' + tool + ' 获取真实数据。此步只发工具调用，收到结果后再回答。' +
            (tool === 'analyzeAssetActivity' ? '单日条件的 code 写成 d => 布尔表达式，仅保留用户明确要求的条件。' : ''),
        }] }
        : message) };
    }
    if (!turn || turn.recording) return;
    const source = turn.sourceTurn ? '第' + turn.sourceTurn + '条用户消息' : '此前的消息';
    const context = turn.inherited
      ? '历史材料（来自' + source + '，仅在当前任务需要时读取）'
      : '本轮可用材料（用户本轮提供）';
    const hint = '\n[花火提供的资料说明] ' + context + '\n' + materialPrompt(turn.documents, turn.images)
      + (turn.privateInquiry ? '个人课题探索材料仅供原任务续谈，不得转交其他任务。' : '');
    const enriched = prompt.map((message, index) => index === latestUser && message.role === 'user'
      ? { ...message, content: [...message.content,
        { type: 'text' as const, text: hint },
        ...turn.images.map(image => ({ type: 'file' as const, data: image.url, mediaType: image.mediaType })),
      ] }
      : message);
    return { prompt: hydrateMaterialReads(enriched, turn) };
  },
} satisfies Processor;
