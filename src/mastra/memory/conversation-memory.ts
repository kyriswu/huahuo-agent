import { Memory } from '@mastra/memory';

// Recognize existing HuoX delegation threads, which predate their metadata marker.
export const huoxDelegationThreadIdPattern =
  /^huox-.+-(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/iu;

export function isHuoxDelegationThread(id: string, metadata?: Record<string, unknown>): boolean {
  return metadata?.huahuoDelegation === true ||
    huoxDelegationThreadIdPattern.test(id);
}

// All agents share the Mastra thread store. A positioning consultation must
// keep its own message history, and HuoX delegations have private child threads.
export class ConversationMemory extends Memory {
  protected readonly purpose: 'chat' | 'positioning' = 'chat';

  // Only the model's history reader needs the entire thread. Keep Mastra's
  // ownership and branch checks, and leave explicit API pagination untouched.
  protected override getMessageHistoryReader(): ReturnType<Memory['getMessageHistoryReader']> {
    const read = super.getMessageHistoryReader();
    return input => read({ ...input, perPage: false });
  }

  private checkPurpose(metadata?: Record<string, unknown>) {
    let purpose = metadata?.huahuoPurpose;
    if (typeof metadata?.workingMemory === 'string') {
      // Older positioning threads predate the purpose marker.
      try {
        const data = JSON.parse(metadata.workingMemory);
        if (data?.positioningReport || data?.positioningConsultation) purpose = 'positioning';
      } catch { /* Other agents may store unstructured working memory. */ }
    }
    if (purpose && purpose !== this.purpose) throw new Error('THREAD_PURPOSE_MISMATCH');
  }

  override async getThreadById(args: Parameters<Memory['getThreadById']>[0]) {
    const thread = await super.getThreadById(args);
    this.checkPurpose(thread?.metadata);
    return thread;
  }

  override async saveThread({ thread, memoryConfig }: Parameters<Memory['saveThread']>[0]) {
    this.checkPurpose(thread.metadata);
    return super.saveThread({
      thread: { ...thread, metadata: {
        ...thread.metadata, huahuoPurpose: this.purpose,
        ...(isHuoxDelegationThread(thread.id, thread.metadata) && { huahuoDelegation: true }),
      } }, memoryConfig,
    });
  }

  override async updateThread(args: Parameters<Memory['updateThread']>[0]) {
    this.checkPurpose(args.metadata);
    if (args.metadata) {
      await this.getThreadById({ threadId: args.id });
      return super.updateThread({ ...args, metadata: {
        ...args.metadata, huahuoPurpose: this.purpose,
        ...(isHuoxDelegationThread(args.id, args.metadata) && { huahuoDelegation: true }),
      } });
    }
    return super.updateThread(args);
  }
}
