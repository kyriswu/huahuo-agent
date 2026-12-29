import { z } from 'zod';
import type { TrustedHuahuoIdentity } from '../auth/trusted-identity.js';
import { ServerHttpClient } from './http-client.js';

const scene = 'content_asset_outline';
const catalogPath = '/api/v1/ai-template-scenes/' + scene + '/items';
const itemKey = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u);
const catalog = z.object({
  sceneKey: z.literal(scene), parentKey: itemKey.nullable(), revision: z.int(),
  items: z.array(z.object({
    kind: z.enum(['template', 'group']), itemKey, title: z.string(),
  })).max(50),
});
const resultRef = z.object({ runId: z.uuid(), itemKey, templateVersion: z.int().positive() });
const partResult = z.object({
  contentAssetId: z.uuid(), part: z.enum(['germination', 'outline']), title: z.string(),
  status: z.enum(['idle', 'pending', 'processing', 'ready', 'failed', 'skipped']), contentMarkdown: z.string(),
});

type ReadOptions = { identity: TrustedHuahuoIdentity; signal: AbortSignal };

async function resolveTemplate(client: ServerHttpClient, options: ReadOptions, name: string) {
  if (name === '智能纲要') return 'smart_outline';
  if (itemKey.safeParse(name).success) return name;
  const root = await client.get(catalogPath, catalog, options);
  if (root.parentKey !== null) throw new Error('ASSET_CATALOG_INVALID');
  const choices = root.items.filter(item => item.kind === 'template');
  for (const parent of root.items) {
    if (parent.kind !== 'group') continue;
    const group = await client.get(catalogPath, catalog, { ...options, query: { parentKey: parent.itemKey } });
    if (group.parentKey !== parent.itemKey || group.revision !== root.revision)
      throw new Error('ASSET_CATALOG_INVALID');
    choices.push(...group.items.filter(item => item.kind === 'template'));
  }
  const matches = choices.filter(item => item.title === name);
  return matches.length === 1 ? matches[0]!.itemKey : undefined;
}

export type AssetResultRequest = { contentAssetId: string } &
  ({ part: 'germination' } | { part: 'outline'; template?: string });

/** Only saved results are read. A specified template must match the current source revision. */
export async function readAssetResult(identity: TrustedHuahuoIdentity, request: AssetResultRequest, signal?: AbortSignal) {
  const client = new ServerHttpClient();
  const id = z.uuid().parse(request.contentAssetId);
  const path = '/api/v1/content-assets/' + id;
  const deadline = AbortSignal.timeout(8_000);
  const options = { identity, signal: signal ? AbortSignal.any([signal, deadline]) : deadline };
  if (request.part === 'germination' || request.template === undefined) {
    const result = await client.get(path + '/parts/' + request.part, partResult, options);
    if (result.contentAssetId !== id || result.part !== request.part) throw new Error('ASSET_PART_MISMATCH');
    if (result.status !== 'ready') return { status: result.status, title: result.title };
    return saved(result.title, result.contentMarkdown);
  }

  const key = await resolveTemplate(client, options, request.template);
  if (!key) return { status: 'template_unknown_or_ambiguous' };
  const results = await client.get(path + '/ai-outline-results', z.object({
    contentAssetId: z.literal(id), sourceRevision: z.uuid(), items: z.array(resultRef),
  }), options);
  const selected = results.items.find(item => item.itemKey === key);
  if (!selected) return { status: 'not_generated' };
  const run = await client.get('/api/v1/ai-template-runs/' + selected.runId, z.object({
    runId: z.literal(selected.runId), sceneKey: z.literal(scene), state: z.literal('succeeded'),
    itemKey: z.literal(key), templateVersion: z.literal(selected.templateVersion),
    result: z.object({
      contentAssetId: z.literal(id), sourceRevision: z.literal(results.sourceRevision), outlineMarkdown: z.string(),
    }),
  }), options);
  return saved(request.template, run.result.outlineMarkdown);
}

function saved(title: string, markdown: string) {
  return markdown.trim() ? { status: 'ready' as const, title, markdown } : { status: 'empty' as const, title };
}
