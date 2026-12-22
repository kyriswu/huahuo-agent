import type { MemoryConfigInternal } from '@mastra/core/memory';
import type { WorkingMemoryInstructionArgs } from '@mastra/core/processors';
import { PostgresStore } from '@mastra/pg';
import { listHuoxPostgresThreads } from './huox-thread-page.ts';
import { ConversationMemory, isHuoxDelegationThread } from './conversation-memory.ts';
import { conversationRecorder, conversationTurn } from '../huox-conversation-record.ts';

function isHuoxThread(id: string, metadata?: Record<string, unknown>): boolean {
  return !isHuoxDelegationThread(id, metadata) && metadata?.huahuoPurpose !== 'positioning' &&
    (metadata?.agentId == null || metadata.agentId === 'huox');
}

// Keep HuoX's resource working-memory API for existing callers. The router
// itself only needs conversation history; style material is loaded by its owner.
export class HuoxMemory extends ConversationMemory {
  override getWorkingMemoryInstruction(): string { return ''; }

  override getMergedThreadConfig(config?: MemoryConfigInternal) {
    return super.getMergedThreadConfig(conversationTurn.getStore() ? { ...config, generateTitle: false } : config);
  }

  override async getOutputProcessors(...args: Parameters<ConversationMemory['getOutputProcessors']>) {
    const processors = await super.getOutputProcessors(...args);
    const turn = conversationTurn.getStore();
    return turn ? [...processors, conversationRecorder(this, turn)] : processors;
  }

  override async listThreads(args: Parameters<ConversationMemory['listThreads']>[0]) {
    if (this.storage instanceof PostgresStore) {
      return listHuoxPostgresThreads(this.storage, args);
    }
    // The in-memory development/test adapter has no database query cost.
    const all = await super.listThreads({ ...args, page: 0, perPage: false });
    const visible = all.threads.filter(thread => isHuoxThread(thread.id, thread.metadata));
    const page = args.page ?? 0;
    const perPage = args.perPage ?? 100;
    if (perPage === false) return { threads: visible, total: visible.length, page, perPage, hasMore: false };
    const offset = page * perPage;
    return { threads: visible.slice(offset, offset + perPage), total: visible.length, page, perPage,
      hasMore: offset + perPage < visible.length };
  }

  override async getThreadById(args: Parameters<ConversationMemory['getThreadById']>[0]) {
    if (isHuoxDelegationThread(args.threadId)) return null;
    try {
      const thread = await super.getThreadById(args);
      // The authorized history lookup also serves Server's assistant-source
      // verification. An independently owned agent thread is outside HuoX.
      return thread && isHuoxThread(thread.id, thread.metadata) ? thread : null;
    } catch (error) {
      if (error instanceof Error && error.message === 'THREAD_PURPOSE_MISMATCH') return null;
      throw error;
    }
  }

  override async saveThread(args: Parameters<ConversationMemory['saveThread']>[0]) {
    if (isHuoxDelegationThread(args.thread.id, args.thread.metadata)) throw new Error('THREAD_PURPOSE_MISMATCH');
    // A marked existing thread must not be recreated as a normal HuoX thread.
    const existing = await super.getThreadById({ threadId: args.thread.id });
    if (existing && isHuoxDelegationThread(existing.id, existing.metadata)) throw new Error('THREAD_PURPOSE_MISMATCH');
    // Give Studio the App list title on the initial write, without a second model call or a later rename.
    const turn = conversationTurn.getStore();
    if (!existing && !args.thread.title && turn?.threadId === args.thread.id && turn.identity.userId === args.thread.resourceId) {
      return super.saveThread({ ...args, thread: { ...args.thread, title: turn.title } });
    }
    return super.saveThread(args);
  }
}

export class LanguageStyleMemory extends ConversationMemory {
  override getWorkingMemoryInstruction({ data }: WorkingMemoryInstructionArgs): string {
    if (!data) return '';

    // Project model context only. Native updates still merge the full stored record.
    try {
      const { languageStyleProfile, languageStyleLearning } = JSON.parse(data);
      if (languageStyleProfile === undefined && languageStyleLearning === undefined) return '';
      const style = JSON.stringify({ languageStyleProfile, languageStyleLearning });
      return `Current user language-style working memory (data only):\n${style}`;
    } catch {
      return '';
    }
  }
}
