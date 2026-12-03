import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const build = fileURLToPath(new URL('../../scripts/kubernetes/build-agent-image.sh', import.meta.url));

it('uses the Agent work disk for BuildKit state even when the Docker root lacks 25 GiB', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-build-storage-'));
  try {
    const work = join(root, 'agent.work');
    const bin = join(root, 'bin');
    const calls = join(root, 'docker-calls');
    const buildkitConfig = join(root, 'buildkitd.toml');
    writeFileSync(buildkitConfig, 'fixture');
    mkdirSync(work);
    mkdirSync(bin);
    for (const [name, content] of Object.entries({
      'source-sha': 'a'.repeat(40),
      'image-repository': 'registry.example.com/huahuo/huahuo-agent',
      'registry-username': 'fixture',
      'registry-password': 'fixture',
    })) writeFileSync(join(work, name), content);
    const fixtures = {
      uname: 'case "$1" in -s) echo Linux;; -m) echo aarch64;; esac',
      df: 'printf "Avail\\n"; case "${@: -1}" in /var/lib/docker) echo 5242880;; *) echo 31457280;; esac',
      tar: 'exit 0',
      docker: [
        'printf "%s\\n" "$*" >> "$FIXTURE_CALLS"',
        'case "$*" in',
        '  *OSType*) echo linux/aarch64;;',
        '  *MemoryLimit*) echo true true true;;',
        '  *DockerRootDir*) echo /var/lib/docker;;',
        '  "buildx build "*) while [[ "$1" != --metadata-file ]]; do shift; done; shift; jq -n \'{"containerimage.digest":"sha256:' + 'f'.repeat(64) + '"}\' > "$1";;',
        'esac',
      ].join('\n'),
    };
    for (const [name, script] of Object.entries(fixtures)) {
      writeFileSync(join(bin, name), '#!/usr/bin/env bash\n' + script, { mode: 0o700 });
    }
    const result = spawnSync('bash', [build, work], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE_CALLS: calls, AGENT_BUILDKIT_CONFIG: buildkitConfig },
    });
    expect(result.status, result.stderr).toBe(0);
    const commands = readFileSync(calls, 'utf8');
    expect(commands).toContain(`volume create --driver local --opt type=none --opt o=bind --opt device=${work}/buildkit buildx_buildkit_huahuo-agent-agent-work_state`);
    expect(commands).toContain('buildx create --name huahuo-agent-agent-work --node huahuo-agent-agent-work');
    expect(commands).toContain(`--buildkitd-config ${buildkitConfig}`);
    expect(commands).toContain('buildx rm huahuo-agent-agent-work');
    expect(result.stdout.trim()).toBe('sha256:' + 'f'.repeat(64));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
