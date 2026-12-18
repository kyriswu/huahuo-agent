import { InMemoryStore } from '@mastra/core/storage';

export async function chatFixtureStorage(id: string, usePostgres = !!process.env.MASTRA_TEST_CHAT_DATABASE_URL) {
  if (!usePostgres) return new InMemoryStore({ id });
  const connection = new URL(process.env.MASTRA_TEST_CHAT_DATABASE_URL!);
  if (connection.protocol !== 'postgresql:' || connection.hostname !== '127.0.0.1' ||
    !/^\/huahuo_agent_chat_test_[a-f0-9]+$/u.test(connection.pathname)) throw new Error('ISOLATED_POSTGRES_FIXTURE_REQUIRED');
  const { PostgresStore } = await import('@mastra/pg');
  const storage = new PostgresStore({ id, connectionString: connection.toString() });
  await storage.init();
  return storage;
}
