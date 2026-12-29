import type { MastraDBMessage } from '@mastra/core/agent';
import { z } from 'zod';

const assetHitSchema = z.object({
  documentKey: z.string().uuid(),
  title: z.string().trim().min(1),
  sourceType: z.literal('content_asset'),
  partRevisionId: z.string().uuid(),
  sourceStart: z.number().int().nonnegative(),
  sourceEnd: z.number().int().nonnegative(),
});
const hitsSchema = z.object({ query: z.string(), results: z.array(z.unknown()), status: z.unknown().optional() });
const materialSourcesSchema = z.object({ materials: z.array(z.object({
  contentAssetId: z.string().uuid().optional(), title: z.string().trim().min(1),
})) });
export const ragToolName = 'huahuoRagQueryTool';
export const materialToolName = 'readChatMaterials';

export function projectAssetSources(result: unknown) {
  const response = hitsSchema.safeParse(result);
  if (!response.success) return null;
  return {
    query: response.data.query,
    ...(response.data.status === 'skipped' && { status: 'skipped' as const }),
    results: response.data.results.flatMap(row => {
      const parsed = assetHitSchema.safeParse(row);
      return parsed.success ? [parsed.data] : [];
    }),
  };
}

export function sourcesInReply(message: MastraDBMessage) {
  if (message.role !== 'assistant') return [];
  const sources = new Map<string, { documentKey: string; title: string }>();
  for (const part of message.content.parts) {
    if (part.type !== 'tool-invocation') continue;
    const { toolName, result } = part.toolInvocation;
    if (toolName === materialToolName) {
      const materials = materialSourcesSchema.safeParse(result);
      if (!materials.success) continue;
      for (const { contentAssetId: documentKey, title } of materials.data.materials) {
        if (documentKey) sources.set(documentKey, { documentKey, title });
      }
    } else if (toolName === ragToolName) {
      for (const { documentKey, title } of projectAssetSources(result)?.results ?? []) {
        if (!sources.has(documentKey)) sources.set(documentKey, { documentKey, title });
      }
    }
  }
  return [...sources.values()];
}

export const chatAssetReferenceSchema = z.object({
  contentAssetId: z.string().uuid(),
  sourceMessageId: z.string().min(1).max(200).optional(),
}).strict();
