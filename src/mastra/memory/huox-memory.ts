import type { WorkingMemoryInstructionArgs } from '@mastra/core/processors';
import { Memory } from '@mastra/memory';

// Keep HuoX's resource working-memory API for existing callers. The router
// itself only needs conversation history; style material is loaded by its owner.
export class HuoxMemory extends Memory {
  override getWorkingMemoryInstruction(): string { return ''; }
}

export class LanguageStyleMemory extends Memory {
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
