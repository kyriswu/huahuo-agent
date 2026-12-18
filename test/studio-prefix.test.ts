import { createRequire } from 'node:module';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { adaptStudioHtml } from '../src/studio/public-prefix.js';
import { agentPublicPath } from '../src/studio/config.js';
import { addStudioSkillLabels } from '../src/studio/skill-labels.js';

describe('installed Mastra Studio prefix contract', () => {
  it.each(['/api', '/internal/tools', '/health', '/studio-login', '/studio-auth', '/swagger-ui'])(
    'rejects a Studio prefix that would shadow an Agent route (%s)', path => {
      expect(() => agentPublicPath({ HUAHUO_AGENT_PUBLIC_PATH: path })).toThrow('PUBLIC_PATH_INVALID');
    },
  );

  it('adapts the installed official runtime configuration without rewriting assets', async () => {
    const cli = createRequire(import.meta.url).resolve('mastra');
    const source = await readFile(join(dirname(cli), 'studio/index.html'), 'utf8');
    // Native studioBase performs this substitution in the generated server.
    const nativeHtml = source.replaceAll('%%MASTRA_STUDIO_BASE_PATH%%', '/agent');
    const html = adaptStudioHtml(nativeHtml, '/agent');
    expect(html).toContain('<base href="/agent/"');
    expect(html).toContain("window.MASTRA_API_PREFIX = '/agent/api';");
    expect(html).toContain("window.MASTRA_AUTO_DETECT_URL = 'true';");
    expect(html).toContain("window.MASTRA_STUDIO_BASE_PATH = '/agent';");
    expect(html.match(/<script type="module"[^>]+>/gu)).toEqual(source.match(/<script type="module"[^>]+>/gu));
    const context = { window: { localStorage: { getItem: () => null }, matchMedia: () => ({ matches: false }), addEventListener: () => undefined }, document: { documentElement: { className: '' } }, EventSource: class { close() {} } };
    new Script(/<script>([\s\S]*?)<\/script>/u.exec(html)![1]).runInNewContext(context);
    expect((context.window as unknown as Record<string, string>).MASTRA_API_PREFIX).toBe('/agent/api');
  });
  it('rejects changed/missing config assignments instead of silently sending requests to Server', () => {
    expect(() => adaptStudioHtml('<html>new vendor layout</html>', '/agent')).toThrow('INCOMPATIBLE');
  });

  it('localizes the installed Studio skill labels without replacing vendor assets', async () => {
    const cli = createRequire(import.meta.url).resolve('mastra');
    const studio = join(dirname(cli), 'studio');
    const source = await readFile(join(studio, 'index.html'), 'utf8');
    const assets = join(studio, 'assets');
    const main = (await readdir(assets)).find(name => /^main-.*\.js$/u.test(name));
    expect(main).toBeDefined();
    const bundle = await readFile(join(assets, main!), 'utf8');
    expect(bundle).toContain('skill-badge');
    expect(bundle).toContain('skill-view-title');

    const html = addStudioSkillLabels(source, { 'an-marketing': '引流获客视频全流程' });
    expect(html).toContain('"an-marketing":"引流获客视频全流程"');
    expect(html.match(/<script type="module"[^>]+>/gu)).toEqual(source.match(/<script type="module"[^>]+>/gu));
    const script = /<script id="huahuo-studio-skill-labels">([\s\S]*?)<\/script>/u.exec(html);
    expect(script).not.toBeNull();
    new Script(script![1]);

    const escaped = addStudioSkillLabels(source, { 'an-marketing': '</script><script>unsafe</script>' });
    expect(escaped).toContain('\\u003c/script>\\u003cscript>unsafe\\u003c/script>');
    expect(escaped).not.toContain('</script><script>unsafe</script>');
  });
});
