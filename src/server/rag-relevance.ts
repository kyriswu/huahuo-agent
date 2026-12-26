import type { RagClient, RagQueryInput, RagQueryResult } from './rag-client.js';

type Hit = RagQueryResult['results'][number];

// These are different scales. The hybrid field rrfScore is a rank, not confidence.
const minCosine = 0.42;
const minRerank = 0.55;
function passesScore(hit: Hit, mode: RagQueryResult['mode']) {
  if (hit.rerankScore !== undefined) {
    return typeof hit.rerankScore === 'number' && hit.rerankScore >= minRerank && hit.rerankScore <= 1;
  }
  return mode === 'dense' && typeof hit.denseScore === 'number' && hit.denseScore >= minCosine && hit.denseScore <= 1;
}

function sameText(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function passageKey(hit: Hit) {
  return JSON.stringify([hit.documentKey, hit.sourceRevision, hit.partRevisionId, hit.sourceStart, hit.sourceEnd]);
}

/** Search the same authorized scope. Keep the original ranked passages only when
 * their relevance is supported by an absolute score or an explicit literal. */
export async function findRelevantPassages(
  client: Pick<RagClient, 'query'>, input: RagQueryInput, question?: string, signal?: AbortSignal,
  verifyDense: RagClient['query'] = client.query.bind(client),
): Promise<RagQueryResult> {
  const recalled = await client.query(input, signal);
  if (!recalled.results.length) return recalled;
  const query = sameText(input.query);
  const original = question?.trim();
  const verification = original && original.length <= 2000 ? original : input.query;
  const sameQuery = sameText(verification) === query;
  const literal = /[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(query) && sameText(verification).includes(query);
  const accepted = new Set<string>();
  const unscored = new Set<string>();
  for (const hit of recalled.results) {
    const key = passageKey(hit);
    if (sameQuery && (hit.rerankScore !== undefined || recalled.mode === 'dense')) {
      if (passesScore(hit, recalled.mode)) accepted.add(key);
      continue;
    }
    if (hit.rerankScore !== undefined && !passesScore(hit, recalled.mode)) continue;
    // Preserve literal names and codes, including files with only a keyword index.
    const keywordHit = recalled.mode === 'keyword' || (typeof hit.keywordScore === 'number' && hit.keywordScore > 0);
    if (keywordHit && literal && [hit.title, hit.content].some(value => typeof value === 'string'
      && sameText(value.replace(/<[^>]*>/gu, '')).includes(query))) {
      accepted.add(key);
    } else {
      unscored.add(key);
    }
  }
  if (unscored.size && recalled.mode !== 'keyword') {
    const dense = await verifyDense({ ...input, query: verification, mode: 'dense' }, signal);
    signal?.throwIfAborted();
    for (const hit of dense.results) {
      const key = passageKey(hit);
      if (unscored.has(key) && passesScore(hit, dense.mode)) accepted.add(key);
    }
  }
  return { ...recalled, results: recalled.results.filter(hit => accepted.has(passageKey(hit))) };
}
