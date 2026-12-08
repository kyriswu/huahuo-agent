import type { WorkingMemoryInstructionArgs } from '@mastra/core/processors';
import { Memory } from '@mastra/memory';

export class HuoxMemory extends Memory {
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
