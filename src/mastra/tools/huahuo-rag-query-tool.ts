import { projectAssetSources } from '../chat-asset-sources.ts';
import { createTool } from '@mastra/core/tools';
import { getTrustedIdentity } from '../../auth/mastra-auth.js';
import { logger } from '../../logging.js';
import { RagClient, ragQueryInputSchema } from '../../server/rag-client.js';
import { projectRagEvidence, ragEvidenceOutputSchema } from '../../server/rag-evidence.js';

export const huahuoRagQueryTool = createTool({
  id: 'huahuo-rag-query',
  description:
    'Find evidence in authorized Huahuo assets. Use documentKey for a known asset, or assetKinds and ISO 8601 date filters when the question specifies a scope. Results contain original passages, source positions and any related table headers or images. Cite the titles of sources actually used in the answer.',
  inputSchema: ragQueryInputSchema,
  outputSchema: ragEvidenceOutputSchema,
  // Keep source references in history. Only the live tool result contains the passages.
  transform: { transcript: { output: ({ output }) => projectAssetSources(output) } },
  execute: async (input, context) => {
    const client = new RagClient({ identity: getTrustedIdentity(context.requestContext), logger });
    return projectRagEvidence(await client.query(input, context.abortSignal));
  },
});
