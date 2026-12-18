import { assertNoReservedThreadBranchMetadata, MASTRA_THREAD_BRANCH_METADATA_KEYS,
  MASTRA_THREAD_BRANCH_METADATA_KEY, type StorageThreadType } from '@mastra/core/memory';
import { TABLE_THREADS, type StorageListThreadsInput, type StorageListThreadsOutput } from '@mastra/core/storage';
import type { PostgresStore } from '@mastra/pg';
import { huoxDelegationThreadIdPattern } from './conversation-memory.ts';

// Mastra 1.89 supports equality-only thread metadata filters. HuoX also needs
// unmarked user threads and must exclude legacy delegation IDs before paging.
// Use the existing default-schema Postgres store and its pool for that predicate.
export async function listHuoxPostgresThreads(storage: PostgresStore,
  { page = 0, perPage = 100, orderBy, filter }: StorageListThreadsInput): Promise<StorageListThreadsOutput> {
  if (!Number.isSafeInteger(page) || page < 0) throw new Error('page must be >= 0');
  const offset = perPage === false ? 0 : page * perPage;
  if (perPage !== false && (!Number.isSafeInteger(perPage) || perPage < 0 || !Number.isSafeInteger(offset))) {
    throw new Error('Invalid perPage or offset');
  }
  assertNoReservedThreadBranchMetadata(filter?.metadata);
  const field = orderBy?.field === 'updatedAt' ? 'updatedAt' : 'createdAt';
  const direction = orderBy?.direction === 'ASC' ? 'ASC' : 'DESC';
  const parameters: Array<string | number | null> = [huoxDelegationThreadIdPattern.source];
  const predicates = [
    'id !~* $1',
    "NOT COALESCE(metadata::jsonb @> '{\"huahuoDelegation\":true}'::jsonb, false)",
    "metadata::jsonb->>'huahuoPurpose' IS DISTINCT FROM 'positioning'",
    "(metadata::jsonb->>'agentId' IS NULL OR metadata::jsonb->>'agentId' = 'huox')",
    `metadata::jsonb->'${MASTRA_THREAD_BRANCH_METADATA_KEY}'->>'state' IS DISTINCT FROM 'pending'`,
  ];
  if (filter?.resourceId) {
    parameters.push(filter.resourceId);
    predicates.push(`"resourceId" = $${parameters.length}`);
  }
  if (filter?.metadata && Object.keys(filter.metadata).length) {
    // Match the native store's metadata-key contract.
    for (const key of Object.keys(filter.metadata)) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/u.test(key) ||
        ['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('Invalid metadata key');
    }
    parameters.push(JSON.stringify(filter.metadata));
    predicates.push(`metadata::jsonb @> $${parameters.length}::jsonb`);
  }
  parameters.push(perPage === false ? null : perPage, offset);
  const order = `"${field}" ${direction}, id ${direction}`;
  // One statement gives the count and the page from the same snapshot,
  // including an empty page past the end, without returning unpaged records.
  type Row = { total: string } & (StorageThreadType | { id: null });
  const rows = await storage.readDb.any<Row>(`
    WITH visible AS NOT MATERIALIZED (
      SELECT id, "resourceId", title, metadata::jsonb AS metadata,
        COALESCE("createdAtZ", "createdAt") AS "createdAt",
        COALESCE("updatedAtZ", "updatedAt") AS "updatedAt"
      FROM "public"."${TABLE_THREADS}"
      WHERE ${predicates.join(' AND ')}
    )
    SELECT totals.total, items.*
    FROM (SELECT COUNT(*) AS total FROM visible) totals
    LEFT JOIN (
      SELECT * FROM visible ORDER BY ${order}
      LIMIT $${parameters.length - 1} OFFSET $${parameters.length}
    ) items ON true
    ORDER BY ${order}
  `, parameters);
  const total = Number(rows[0]?.total ?? 0);
  const threads = rows.flatMap(({ total: _, ...thread }) => {
    if (thread.id === null) return [];
    // Match Memory.listThreads(), which keeps framework-owned branch metadata internal.
    const storedMetadata = thread.metadata;
    if (storedMetadata && MASTRA_THREAD_BRANCH_METADATA_KEYS.some(key => Object.hasOwn(storedMetadata, key))) {
      const metadata = { ...storedMetadata };
      for (const key of MASTRA_THREAD_BRANCH_METADATA_KEYS) delete metadata[key];
      thread.metadata = Object.keys(metadata).length ? metadata : undefined;
    }
    return [thread];
  });
  return { threads, total, page, perPage, hasMore: perPage !== false && offset + perPage < total };
}
