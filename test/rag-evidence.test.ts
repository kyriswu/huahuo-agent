import { describe,expect,it,vi } from 'vitest';
import { findRelevantPassages } from '../src/server/rag-relevance.js';
import type { RagClient } from '../src/server/rag-client.js';
import { projectRagEvidence } from '../src/server/rag-evidence.js';

const documentKey='a0000000-0000-4000-8000-000000000001';
const revision='b0000000-0000-4000-8000-000000000001';
const raw='第一段😀。第二段中文。第三段。';
const header={content:'表头',sourceStart:100,sourceEnd:102};
const image={resourceId:'c0000000-0000-4000-8000-000000000001',alt:'票据',sourceStart:200,sourceEnd:210,url:'https://example.invalid/image'};
const hit=(start:number,end:number,rev=revision)=>({
  documentKey,sourceType:'content_asset',title:'资产',sourceRevision:rev,partRevisionId:rev,
  sourceStart:start,sourceEnd:end,content:raw.slice(start,end),
  evidence:{child:raw.slice(start,end)},displayMarkdown:raw.slice(start,end),metadata:{extra:'debug'},
  context:header,images:[image],
});
describe('Live RAG evidence',()=>{
  it('merges overlapping original evidence, preserves positions, and removes duplicate rendering and context',()=>{
    const response=projectRagEvidence({mode:'hybrid',query:'test',results:[hit(0,9),hit(6,raw.length)]});
    expect(response.results).toEqual([{
      documentKey,title:'资产',sourceType:'content_asset',sourceRevision:revision,partRevisionId:revision,
      sourceStart:0,sourceEnd:raw.length,content:raw,images:[image],context:[header],
    }]);
  });
  it('keeps evidence from different revisions separate',()=>{
    const other='b0000000-0000-4000-8000-000000000002';
    const response=projectRagEvidence({mode:'hybrid',query:'test',results:[hit(0,9),hit(6,raw.length,other)]});
    expect(response.results).toHaveLength(2);
  });
  it('rejects a source range inconsistent with the original length',()=>{
    expect(()=>projectRagEvidence({mode:'keyword',query:'test',results:[{...hit(0,9),sourceEnd:10}]})).toThrow('RAG_EVIDENCE_RANGE_INVALID');
  });
  it.each(['file','text'])('rejects the retired %s ingestion source',sourceType=>{
    expect(()=>projectRagEvidence({mode:'keyword',query:'test',results:[{...hit(0,9),sourceType}]})).toThrow();
  });
});

describe('RAG relevance before model input', () => {
  it('verifies the original question in the same scope, before merging adjacent passages', async () => {
    const first = hit(0, 6), second = hit(6, raw.length);
    const query = vi.fn<RagClient['query']>()
      .mockResolvedValueOnce({ mode: 'hybrid', query: '经历', results: [first, { ...second, rrfScore: 1 }] })
      .mockResolvedValueOnce({ mode: 'dense', query: '我的个人优势？', results: [
        { ...first, denseScore: 0.75 }, { ...second, denseScore: 0.20 },
        { ...second, sourceRevision: 'later', denseScore: 0.99 },
      ] });
    const input = { query: '经历', topK: 8, documentKey, filters: { assetKinds: ['audio' as const] } };
    const signal = new AbortController().signal;
    const result = await findRelevantPassages({ query }, input, '我的个人优势？', signal);
    expect(query.mock.calls[1]).toEqual([{ ...input, query: '我的个人优势？', mode: 'dense' }, signal]);
    expect(projectRagEvidence(result).results.map(row => row.content)).toEqual([first.content]);
  });
  it('abstains on weak rerank scores even with a keyword match or high cosine', async () => {
    const weak = { ...hit(0, 6), keywordScore: 8, denseScore: 0.98, rerankScore: 0.1 };
    const query = vi.fn<RagClient['query']>().mockResolvedValue({ mode: 'dense', query: '第一段', results: [weak] });
    expect((await findRelevantPassages({ query }, { query: '第一段', mode: 'dense' })).results).toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
  });
  it('keeps an explicit keyword match when the file index supplies no semantic score', async () => {
    const exact = hit(0, 6), weak = hit(6, raw.length);
    const query = vi.fn<RagClient['query']>().mockResolvedValue({ mode: 'keyword', query: '第一段', results: [weak, exact] });
    expect((await findRelevantPassages({ query }, { query: '第一段' }, '帮我找第一段')).results).toEqual([exact]);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
