import { z } from 'zod';
import type { TrustedHuahuoIdentity } from '../auth/trusted-identity.js';
import { ServerHttpClient } from './http-client.js';

const receipt = z.object({
  dimension: z.literal('deep_positioning'),
  version: z.number().int().positive(),
  updatedAt: z.string().datetime(),
}).strict();

export function savePositioningMarkdown(identity: TrustedHuahuoIdentity, sourceThreadId: string,
  markdown: string, signal?: AbortSignal) {
  return new ServerHttpClient().post('/internal/v1/digital-twin/save',
    { dimension: 'deep_positioning', sourceThreadId, markdown }, receipt, { identity, signal });
}
