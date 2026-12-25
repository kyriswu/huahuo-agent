import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { getTrustedIdentity } from '../../auth/mastra-auth.js';
import { readRecordingStatus } from '../../server/recording-status-client.js';
import { ServerRequestError } from '../../server/http-client.js';
import { chatMaterialTurn } from '../chat-attachment-turn.js';

export const recordingToolName = 'getRecordingStatus';
export const recordingUnavailable = '暂时查不到这条录音的处理进度，请稍后再试。';

export function asksRecordingStatus(text: string, reference?: { continuedRecording: boolean }) {
  if (/不要|别查|不用查|无须查|如何查看|怎么查看|怎样查看/u.test(text)) return false;
  if (reference?.continuedRecording && /^(?:能(?:不能)?|可以)重试吗?[？?。]?$/u.test(text.trim())) return true;
  if (/所选能力[：:]|写一|写个|举例|测试|模拟|统计|多少条|所有|全部|批量|每条|这[两几]条|别人的/u.test(text)) return false;
  const subject = /录音|转写|转录|音频|语音|纲要/u.test(text)
    || (!!reference && /(?:这条|这段|这份|这个|这次)的?(?:怎么|还|处理|进度|进展|到哪|能|可以|没|出)/u.test(text));
  const progress = /进度|进展|处理状态|处理到|到哪一步|处理得怎么样|还在(?:处理|转写)|能(?:不能)?重试|可以重试/u;
  const result = /(?:文字|转写|纲要|转录|处理)(?:好|完|出|失败|成功|到|还没|怎么|为什么|了吗|了没|在哪|怎么样|状态)/u;
  const waiting = /出(?:来)?文字|没(?:有)?(?:出|生成|转出|转成|显示)文字|没(?:有)?(?:转写|转录|纲要)/u;
  return subject && (progress.test(text) || result.test(text) || waiting.test(text));
}

export const getRecordingStatus = createTool({
  id: recordingToolName,
  description: '只读查询本轮引用的单条录音处理进度。无需参数。只报告服务端返回的阶段与可否重试。',
  inputSchema: z.strictObject({}),
  execute: async (_, { requestContext, agent, abortSignal }) => {
    const recording = chatMaterialTurn.getStore()?.recording;
    if (!recording || recording.used || !requestContext || agent?.agentId !== 'huox' || agent.runId !== recording.runId)
      return { answer: recordingUnavailable };
    const identity = getTrustedIdentity(requestContext);
    if (identity.userId !== recording.userId || (agent.resourceId && agent.resourceId !== identity.userId))
      return { answer: recordingUnavailable };
    recording.used = true;
    try {
      recording.answer = await readRecordingStatus(identity, recording.contentAssetId, abortSignal);
    } catch (error) {
      abortSignal?.throwIfAborted();
      recording.answer = error instanceof ServerRequestError && error.status === 404
        ? '这条资产没有可查询的录音进度，请确认引用的是一条录音。' : recordingUnavailable;
    }
    return { answer: recording.answer };
  },
});
