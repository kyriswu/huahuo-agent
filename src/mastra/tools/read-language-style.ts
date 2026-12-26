import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { usingSituationMethod } from '../agents/refinement-style.ts';
import { getTrustedIdentity } from '../../auth/mastra-auth.ts';
import { languageStyleProfileSchema } from '../memory/language-style-schema.ts';

const writingProfile = languageStyleProfileSchema.unwrap().omit({ sourceIndex: true });
const result = z.discriminatedUnion('status', [
  z.object({ status: z.literal('available'), profile: writingProfile }),
  z.object({ status: z.enum(['empty', 'unavailable']) }),
]);

export const readLanguageStyle = createTool({
  id: 'readLanguageStyle',
  description: 'Read the authenticated author’s effective expression preferences for a publishing task whose active skill permits them. Returns no sample texts or learning records.',
  inputSchema: z.object({}).strict(), outputSchema: result,
  execute: async (_input, context): Promise<z.infer<typeof result>> => {
    if (context.agent?.agentId === 'creative-refinement' && !usingSituationMethod(context.agent.getMessages?.() ?? [])) {
      return { status: 'unavailable' };
    }
    const { userId } = getTrustedIdentity(context.requestContext);
    const memory = await context.mastra?.getStorage()?.getStore('memory');
    if (!memory) return { status: 'unavailable' };
    context.abortSignal?.throwIfAborted();
    const resource = await memory.getResourceById({ resourceId: userId });
    if (!resource?.workingMemory) return { status: 'empty' };
    try {
      const { languageStyleProfile } = JSON.parse(resource.workingMemory);
      if (languageStyleProfile == null) return { status: 'empty' };
      const parsed = writingProfile.safeParse(languageStyleProfile);
      return parsed.success ? { status: 'available', profile: parsed.data } : { status: 'unavailable' };
    } catch {
      return { status: 'unavailable' };
    }
  },
});
