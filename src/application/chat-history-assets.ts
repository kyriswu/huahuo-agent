import type { TrustedHuahuoIdentity } from '../auth/trusted-identity.js';
import { queryMessageAssets, type MessageAssetState } from '../server/chat-message-asset-client.js';

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Called only after native memory authorization. Never infer "not saved" from an outage. */
export async function enrichHistoryAssets(value: unknown, threadId: string, identity: TrustedHuahuoIdentity,
  signal?: AbortSignal, lookup = queryMessageAssets, onUnavailable?: () => void) {
  const page = object(value);
  if (!page) return value;
  const lists = [page.messages, page.uiMessages].filter(Array.isArray) as unknown[][];
  const ids = [...new Set(lists.flat().map(object).filter(message => message?.role === 'assistant')
    .map(message => message!.id).filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 255))];
  const states = new Map<string, MessageAssetState>();
  const budget = AbortSignal.timeout(2000);
  const combined = signal ? AbortSignal.any([signal, budget]) : budget;
  try {
    for (let offset = 0; offset < ids.length; offset += 100) {
      combined.throwIfAborted();
      for (const [id, state] of await lookup(identity, { threadId, messageIds: ids.slice(offset, offset + 100) }, combined)) {
        states.set(id, state);
      }
    }
  } catch {
    onUnavailable?.();
  }
  const enrich = (value: unknown) => {
    const message = object(value);
    return message?.role === 'assistant' ? { ...message,
      assetSave: states.get(String(message.id)) ?? { status: 'unknown', contentAssetId: null },
    } : value;
  };
  return { ...page,
    ...(Array.isArray(page.messages) && { messages: page.messages.map(enrich) }),
    ...(Array.isArray(page.uiMessages) && { uiMessages: page.uiMessages.map(enrich) }),
  };
}
