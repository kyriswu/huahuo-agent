import { Memory } from '@mastra/memory';

// All agents share the Mastra thread store. HuoX and its specialists may share
// a chat, but a positioning consultation must keep its own message history.
export class ConversationMemory extends Memory {
  protected readonly purpose: 'chat' | 'positioning' = 'chat';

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
      thread: { ...thread, metadata: { ...thread.metadata, huahuoPurpose: this.purpose } }, memoryConfig,
    });
  }

  override async updateThread(args: Parameters<Memory['updateThread']>[0]) {
    this.checkPurpose(args.metadata);
    if (args.metadata) {
      await this.getThreadById({ threadId: args.id });
      return super.updateThread({ ...args, metadata: { ...args.metadata, huahuoPurpose: this.purpose } });
    }
    return super.updateThread(args);
  }
}
