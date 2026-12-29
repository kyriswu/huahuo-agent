import { z } from 'zod';
import type { TrustedHuahuoIdentity } from '../auth/trusted-identity.js';
import { ServerHttpClient } from './http-client.js';

const status = z.discriminatedUnion('stage', [
  z.strictObject({
    stage: z.enum(['pending', 'preparing_audio', 'transcribing', 'outlining', 'completed']),
    failedStage: z.null(), retryable: z.literal(false),
  }),
  z.strictObject({
    stage: z.literal('failed'), failedStage: z.enum(['audio_preparation', 'transcription', 'outline']),
    retryable: z.boolean(),
  }),
]);

export async function readRecordingStatus(identity: TrustedHuahuoIdentity, contentAssetId: string, signal?: AbortSignal) {
  const result = await new ServerHttpClient().post('/internal/v1/content-assets/recording-status',
    { contentAssetId: z.uuid().parse(contentAssetId) }, status, { identity, signal, timeoutMs: 5000 });
  switch (result.stage) {
    case 'pending': return '这条录音还没开始处理。';
    case 'preparing_audio': return '正在准备音频，转写还没开始。';
    case 'transcribing': return '这条录音正在转写，文字还没生成。';
    case 'outlining': return '转写已经完成，现在在生成纲要。';
    case 'completed': return '这条录音已经处理完成。';
    case 'failed': {
      const reason = {
        audio_preparation: '音频准备失败了', transcription: '这条录音转写失败了',
        outline: '转写已经完成，但纲要生成失败了',
      }[result.failedStage];
      return reason + (result.retryable ? '，可以重试。' : '，目前无法重试。');
    }
  }
}
