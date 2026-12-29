import { createHash, randomUUID } from 'node:crypto';
import { PostgresStore } from '@mastra/pg';
import { describe, expect, it, vi } from 'vitest';
import { HuoxMemory } from '../src/mastra/memory/huox-memory.ts';
import { chatFixtureStorage } from './chat-fixture-storage.ts';

const postgresUrl = process.env.MASTRA_TEST_CHAT_DATABASE_URL;
const backends = postgresUrl ? ['in-memory', 'postgres'] as const : ['in-memory'] as const;

describe.each(backends)('HuoX visible thread pages (%s)', backend => {
  it('filters before the page boundary, preserves legacy conversations and scopes by owner', async () => {
    const storage = await chatFixtureStorage('huox-thread-page', backend === 'postgres');
    await storage.init();
    const memory = new HuoxMemory({ storage });
    const store = (await storage.getStore('memory'))!;
    const owner = randomUUID();
    const other = randomUUID();
    const legacy = randomUUID(), parent = randomUUID(), newer = randomUUID();
    const create = (id: string, resourceId: string, created: number, updated: number, metadata?: Record<string, unknown>) =>
      store.saveThread({ thread: { id, resourceId, title: id, createdAt: new Date(created), updatedAt: new Date(updated), metadata } });
    try {
      await create(legacy, owner, 10, 30);
      await create(parent, owner, 20, 20, { huahuoPurpose: 'chat', agentId: 'huox', group: 'work' });
      await create(newer, owner, 30, 10, { huahuoPurpose: 'chat', agentId: null, group: 'work' });
      await create(randomUUID(), other, 40, 40);
      await create(randomUUID(), owner, 50, 50, { huahuoPurpose: 'positioning' });
      await create(randomUUID(), owner, 60, 60, { agentId: 'marketing' });
      await create('huox-video-analysis-' + randomUUID(), owner, 70, 70);
      await create('huox-marketing-' + createHash('sha256').update(owner).digest('hex').toUpperCase(), owner, 80, 80);
      await create(randomUUID(), owner, 90, 90, { __mastra_thread_branch: { state: 'pending' },
        __mastra_thread_branch_state: 'pending' });
      // Hidden rows between the visible rows (more than the requested page).
      for (let index = 0; index < 9; index++) {
        await create(randomUUID(), owner, 31 + index, 31 + index, { huahuoDelegation: true });
      }
      const list = vi.spyOn(store, 'listThreads');
      const read = storage instanceof PostgresStore ? vi.spyOn(storage.readDb, 'any') : undefined;
      const filter = { resourceId: owner };
      const page = (index: number) => memory.listThreads({
        filter, page: index, perPage: 2, orderBy: { field: 'updatedAt', direction: 'DESC' },
      });
      const first = await page(0);
      expect(first).toMatchObject({ total: 3, page: 0, perPage: 2, hasMore: true });
      expect(first.threads.map(thread => thread.id)).toEqual([legacy, parent]);
      expect(first.threads[0]?.createdAt).toEqual(new Date(10));
      const second = await page(1);
      expect(second).toMatchObject({ total: 3, page: 1, perPage: 2, hasMore: false });
      expect(second.threads.map(thread => thread.id)).toEqual([newer]);
      expect(await page(9)).toEqual({ threads: [], total: 3, page: 9, perPage: 2, hasMore: false });
      if (read) {
        expect(list).not.toHaveBeenCalled();
        expect(read).toHaveBeenCalledTimes(3);
        const rawRows = await Promise.all(read.mock.results.map(result => result.value));
        expect(rawRows.map(rows => rows.length)).toEqual([2, 1, 1]); // Empty page carries only the count row.
      }
      const grouped = await memory.listThreads({ filter: { ...filter, metadata: { group: 'work' } },
        perPage: 1, orderBy: { field: 'createdAt', direction: 'ASC' } });
      expect(grouped).toMatchObject({ total: 2, hasMore: true });
      expect(grouped.threads.map(thread => thread.id)).toEqual([parent]);
      expect(await memory.listThreads({ filter, page: 0, perPage: 0 }))
        .toEqual({ threads: [], total: 3, page: 0, perPage: 0, hasMore: true });
      expect((await memory.listThreads({ filter, perPage: false })).threads).toHaveLength(3);
      const otherPage = await memory.listThreads({ filter: { resourceId: other }, perPage: 2 });
      expect(otherPage.total).toBe(1);
      expect(otherPage.threads.every(thread => thread.resourceId === other)).toBe(true);
    } finally {
      if (storage instanceof PostgresStore) await storage.close();
    }
  }, 30_000);
});
