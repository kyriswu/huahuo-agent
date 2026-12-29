import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error Image workflow verification uses dependency-free JavaScript.
import { resolveAgentImageSource } from '../../scripts/kubernetes/agent-image-source.mjs';

const repository = 'kyriswu/huahuo-agent';
const main = 'a'.repeat(40);
const source = 'b'.repeat(40);
const env = {
  GITHUB_REPOSITORY: repository,
  GITHUB_REF: 'refs/heads/main',
  GITHUB_REF_PROTECTED: 'true',
  GITHUB_SHA: main,
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  AGENT_IMAGE_SOURCE_SHA: source,
  AGENT_IMAGE_REPOSITORY: 'registry.example.com:5443/huahuo/agent',
  GH_TOKEN: 'fixture',
};

function github({ head = source, protectedBranch = true, event = 'push', conclusion = 'success' } = {}) {
  return vi.fn(async (url: string | URL | Request) => {
    const { pathname, searchParams } = new URL(String(url));
    if (pathname.endsWith('/branches/test')) {
      return Response.json({ name: 'test', protected: protectedBranch, commit: { sha: head } });
    }
    if (pathname.endsWith('/actions/workflows/agent-ci.yml/runs')) {
      expect(searchParams.get('head_sha')).toBe(source);
      return Response.json({ workflow_runs: [{
        id: 42, run_attempt: 1, head_sha: source, head_branch: 'test', event, status: 'completed', conclusion,
        path: '.github/workflows/agent-ci.yml', head_repository: { full_name: repository },
      }] });
    }
    throw Error('unexpected request');
  });
}

describe('Agent image source verification', () => {
  it('accepts only the exact successful test push and attempt for automatic rollout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-ci-'));
    const path = join(dir, 'event.json');
    const automatic = { ...env, GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: path };
    const trigger = { id: 42, run_attempt: 1, head_sha: source, head_branch: 'test', event: 'push',
      status: 'completed', conclusion: 'success', path: '.github/workflows/agent-ci.yml',
      head_repository: { full_name: repository } };
    try {
      writeFileSync(path, JSON.stringify({ workflow_run: trigger }));
      expect((await resolveAgentImageSource(automatic, github())).source_sha).toBe(source);
      await expect(resolveAgentImageSource(automatic, github({ head: main }))).rejects.toThrow(/NOT_VERIFIED/u);
      for (const patch of [{ id: 43 }, { run_attempt: 2 }, { head_sha: main }, { head_branch: 'main' },
        { event: 'pull_request' }, { conclusion: 'failure' }, { head_repository: { full_name: 'fork/repo' } }]) {
        writeFileSync(path, JSON.stringify({ workflow_run: { ...trigger, ...patch } }));
        await expect(resolveAgentImageSource(automatic, github())).rejects.toThrow(/NOT_VERIFIED/u);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('selects the checked protected test SHA and configured ACR repository', async () => {
    const verified = await resolveAgentImageSource(env, github());
    expect(verified).toEqual({
      source_sha: source,
      image_repository: env.AGENT_IMAGE_REPOSITORY,
    });
  });

  it.each([
    { head: 'c'.repeat(40) },
    { protectedBranch: false },
    { event: 'pull_request' },
    { conclusion: 'failure' },
  ])('rejects a stale or ineligible source (%j)', async (fixture) => {
    await expect(resolveAgentImageSource(env, github(fixture))).rejects.toThrow(/NOT_VERIFIED/u);
  });

  it.each([
    { GITHUB_REF_PROTECTED: 'false' },
    { GITHUB_EVENT_NAME: 'push' },
    { AGENT_IMAGE_SOURCE_SHA: 'test' },
    { AGENT_IMAGE_REPOSITORY: 'https://registry.example.com/agent' },
    { AGENT_IMAGE_REPOSITORY: 'registry.example.com/agent:latest' },
    { AGENT_IMAGE_REPOSITORY: 'huahuo/agent' },
  ])('rejects invalid dispatch configuration before requesting source (%j)', async (invalid) => {
    const request = github();
    await expect(resolveAgentImageSource({ ...env, ...invalid }, request)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
});
