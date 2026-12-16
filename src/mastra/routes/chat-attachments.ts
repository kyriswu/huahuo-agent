import type { Middleware } from '@mastra/core/server';
import { getTrustedIdentity } from '../../auth/mastra-auth.js';
import { ChatAttachmentClient, prepareAttachmentSchema, removeAttachmentSchema } from '../../server/chat-attachment-client.js';
import { ServerRequestError } from '../../server/http-client.js';

export function attachmentError(error: unknown) {
  if (error instanceof ServerRequestError && error.status !== undefined) {
    const clientError = error.status >= 400 && error.status < 500;
    if (clientError)
      return Response.json({ error: { code: error.code, retryable: error.retryable } }, { status: error.status });
  }
  return Response.json({ error: { code: 'CHAT_ATTACHMENT_SERVICE_UNAVAILABLE' } }, { status: 503 });
}

export const chatAttachmentMiddleware: Middleware = async (context, next) => {
  if (context.req.method !== 'POST') return next();
  const prepare = context.req.path === '/api/chat/attachments/prepare';
  const remove = context.req.path === '/api/chat/attachments/remove';
  if (!prepare && !remove) return next();

  const body: unknown = await context.req.json().catch(() => null);
  const input = (prepare ? prepareAttachmentSchema : removeAttachmentSchema).safeParse(body);
  if (!input.success) return Response.json({ error: { code: 'CHAT_ATTACHMENT_INVALID' } }, { status: 400 });
  const client = new ChatAttachmentClient(getTrustedIdentity(context.get('requestContext')));
  try {
    if (remove) return Response.json(await client.remove(input.data, context.req.raw.signal));
    const result = await client.prepare(input.data, context.req.raw.signal);
    return Response.json(result, { status: result.state === 'processing' ? 202 : 200 });
  } catch (error) { return attachmentError(error); }
};
