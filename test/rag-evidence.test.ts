import { describe,expect,it } from 'vitest';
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
