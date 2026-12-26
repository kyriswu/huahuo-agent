import { projectAssetSources } from '../chat-asset-sources.ts';
import { createTool } from '@mastra/core/tools';
import { getTrustedIdentity } from '../../auth/mastra-auth.js';
import { logger } from '../../logging.js';
import { RagClient, ragQueryInputSchema } from '../../server/rag-client.js';
import { projectRagEvidence, ragEvidenceOutputSchema } from '../../server/rag-evidence.js';
import { findRelevantPassages } from '../../server/rag-relevance.js';

export const huahuoRagQueryTool = createTool({
  id: 'huahuo-rag-query',
  description:
    'Find evidence in authorized Huahuo assets. Use documentKey for a known asset, or assetKinds and ISO 8601 date filters when the question specifies a scope. Results contain original passages and their source positions. An empty result means the retrieved passages do not support this search. Retry only with a distinct lead. Cite the titles of sources actually used in the answer.',
  inputSchema: ragQueryInputSchema,
  outputSchema: ragEvidenceOutputSchema,
  // Keep source references in history. Only the live tool result contains the passages.
  transform: { transcript: { output: ({ output }) => projectAssetSources(output) } },
  execute: async (input, context) => {
    const client = new RagClient({ identity: getTrustedIdentity(context.requestContext), logger });
    const user = context.agent?.getMessages?.().filter(message => message.role === 'user').at(-1);
    const question = user?.content.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join(' ');
    return projectRagEvidence(await findRelevantPassages(client, input, question, context.abortSignal));
  },
});
