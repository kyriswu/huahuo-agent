import type { SkillMetadata } from '@mastra/core/skills';
import { creativeAgents } from './creative-agents.ts';
import { deepPositioningAgent } from './deep-positioning.ts';

/** Snapshot the registered packages once; response projection never reads files or configuration. */
export async function loadSkillDisplayNames(agents: readonly { listSkills(): Promise<SkillMetadata[]> }[]) {
  const names = new Map<string, string>();
  const catalogs = await Promise.all(agents.map(agent => agent.listSkills()));
  for (const skill of catalogs.flat()) {
    const displayName = skill.metadata?.display_name;
    if (typeof displayName !== 'string' || !displayName.trim()) continue;
    const name = displayName.trim();
    if (names.has(skill.name) && names.get(skill.name) !== name) {
      throw new Error(`Conflicting skill display name: ${skill.name}`);
    }
    names.set(skill.name, name);
  }
  return (name: string): string | null => names.get(name) ?? null;
}

// These are the deployed skill owners, including the independent positioning agent.
// Module initialization completes before HuoX can serve live, replay or history responses.
export const huoxSkillDisplayName = await loadSkillDisplayNames([
  ...Object.values(creativeAgents), deepPositioningAgent,
]);
