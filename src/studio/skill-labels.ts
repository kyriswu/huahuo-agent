import type { Agent } from '@mastra/core/agent';

/** Read the display names of the registered filesystem skills. */
export async function loadStudioSkillLabels(agents: readonly Pick<Agent, 'listSkills'>[]): Promise<Record<string, string>> {
  const catalogs = await Promise.allSettled(agents.map(agent => agent.listSkills()));
  const labels = new Map<string, string>();
  for (const catalog of catalogs) {
    if (catalog.status !== 'fulfilled') continue;
    for (const skill of catalog.value) {
      const label = skill.metadata?.display_name;
      if (typeof label === 'string' && label.trim()) labels.set(skill.name, label.trim());
    }
  }
  return Object.fromEntries(labels);
}

/** Localize the native Studio's skill labels while its API and links retain their identifiers. */
export function addStudioSkillLabels(html: string, labels: Record<string, string>): string {
  if (!Object.keys(labels).length) return html;
  // The native list endpoint exposes the skill identifier but omits display metadata.
  // Only translate text inside the Studio's skill label elements, including SPA updates.
  const namesJson = JSON.stringify(labels).replaceAll('<', '\\u003c');
  const script = `<script id="huahuo-studio-skill-labels">
(() => {
  const labels = ${namesJson};
  const selector = '[data-testid="skill-badge"], [data-testid="skill-view-title"]';
  const root = document.getElementById('root');
  if (!root) return;

  function translateText(text) {
    if (Object.hasOwn(labels, text.data)) text.data = labels[text.data];
  }

  function translateLabel(label) {
    const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) translateText(walker.currentNode);
  }

  function translate(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (node.parentElement?.closest(selector)) translateText(node);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    if (node.closest(selector)) translateLabel(node);
    else node.querySelectorAll(selector).forEach(translateLabel);
  }

  translate(root);
  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'characterData') translate(record.target);
      else record.addedNodes.forEach(translate);
    }
  }).observe(root, { childList: true, subtree: true, characterData: true });
})();
</script>`;
  return html.replace('</body>', () => `${script}\n</body>`);
}
