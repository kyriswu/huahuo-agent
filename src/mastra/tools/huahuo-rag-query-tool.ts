import { projectAssetSources } from '../chat-asset-sources.ts';
import { createTool } from '@mastra/core/tools';
import { getTrustedIdentity } from '../../auth/mastra-auth.js';
import { logger } from '../../logging.js';
import { RagClient, ragQueryInputSchema, type RagQueryResult } from '../../server/rag-client.js';
import { projectRagEvidence, ragEvidenceOutputSchema } from '../../server/rag-evidence.js';
import { findRelevantPassages } from '../../server/rag-relevance.js';

export function createHuahuoRagQueryTool(verifications?: Map<string, Promise<RagQueryResult>>) {
  return createTool({
    id: 'huahuo-rag-query',
    description:
      'Find evidence in authorized Huahuo assets. Use documentKey for a known asset, or filters.assetKinds and filters.from / filters.to (ISO 8601) when the question specifies a scope. Results contain original passages and their source positions. An empty result means the retrieved passages do not support this search. Retry only with a distinct lead. Cite the titles of sources actually used in the answer.',
    inputSchema: ragQueryInputSchema,
    outputSchema: ragEvidenceOutputSchema,
    // Keep source references in history. Only the live tool result contains the passages.
    transform: { transcript: { output: ({ output }) => projectAssetSources(output) } },
    execute: async (input, context) => {
      const identity = getTrustedIdentity(context.requestContext);
      const client = new RagClient({ identity, logger });
      const user = context.agent?.getMessages?.().filter(message => message.role === 'user').at(-1);
      const question = user?.content.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join(' ');
      const runId = context.agent?.runId;
      const verifyDense: RagClient['query'] = (request, signal) => {
        signal?.throwIfAborted();
        if (!verifications || !runId) return client.query(request, signal);
        // The schema normalizes the request fields before execute. Keep the full
        // verified scope, including filters and topK, in the in-flight lookup.
        const key = JSON.stringify([identity.userId, identity.sessionId, runId, request]);
        const existing = verifications.get(key);
        if (existing) return existing;
        const pending = client.query(request, signal).catch(error => {
          verifications.delete(key);
          throw error;
        });
        verifications.set(key, pending);
        return pending;
      };
      return projectRagEvidence(await findRelevantPassages(client, input, question, context.abortSignal, verifyDense));
    },
  });
}

// Standalone registry calls have no agent turn.
export const huahuoRagQueryTool = createHuahuoRagQueryTool();
