import { z } from 'zod';
import type { RagQueryResult } from './rag-client.js';

const sourceRange = z.object({
  sourceStart: z.number().int().nonnegative(),
  sourceEnd: z.number().int().positive(),
  content: z.string(),
});
const sourceImage = z.object({
  resourceId: z.string().uuid(), alt: z.string(),
  sourceStart: z.number().int().nonnegative(), sourceEnd: z.number().int().positive(),
  url: z.string().optional(), expiresAt: z.string().optional(),
});
const identity = z.object({
  documentKey: z.string().uuid(),
  sourceType: z.enum(['content_asset','file','text']),
  sourceRevision: z.string().min(1),
  title: z.string().optional(),
  partRevisionId: z.string().uuid().optional(),
});
const serverPassage = identity.extend({
  ...sourceRange.shape,
  images: z.array(sourceImage).default([]),
  context: sourceRange.nullish(),
});
const evidencePassage = identity.extend({
  ...sourceRange.shape,
  images: z.array(sourceImage).optional(),
  context: z.array(sourceRange).optional(),
});
export const ragEvidenceOutputSchema = z.object({
  mode: z.enum(['keyword','dense','hybrid']),
  query: z.string(),
  results: z.array(evidencePassage),
});

type SourceRange = z.infer<typeof sourceRange>;
type Passage = z.infer<typeof evidencePassage>;
type Image = z.infer<typeof sourceImage>;
const maxMergedLength=4_000; // UTF-16 code units for a merged evidence range.

function validRange(range:SourceRange):boolean {
  return range.sourceEnd>range.sourceStart && range.sourceEnd-range.sourceStart===range.content.length;
}
function sameSource(a:Passage,b:Passage):boolean {
  return a.documentKey===b.documentKey && a.sourceType===b.sourceType &&
    a.sourceRevision===b.sourceRevision && a.partRevisionId===b.partRevisionId;
}
function mergeImages(values:Image[]):Image[] {
  return [...new Map(values.map(value=>[JSON.stringify([value.resourceId,value.sourceStart,value.sourceEnd]),value])).values()];
}
function relevantContext(context:SourceRange[],range:SourceRange):SourceRange[] {
  const unique=new Map<string,SourceRange>();
  for(const extra of context){
    if(extra.sourceStart>=range.sourceStart&&extra.sourceEnd<=range.sourceEnd)continue;
    unique.set(JSON.stringify([extra.sourceStart,extra.sourceEnd]),extra);
  }
  return [...unique.values()];
}
function joinPassages(a:Passage,b:Passage):Passage|undefined {
  if(!sameSource(a,b))return;
  const first=a.sourceStart<=b.sourceStart?a:b, second=first===a?b:a;
  if(first.sourceEnd<second.sourceStart || Math.max(first.sourceEnd,second.sourceEnd)-first.sourceStart>maxMergedLength)return;
  const intersection=Math.min(first.sourceEnd,second.sourceEnd)-second.sourceStart;
  // Offsets and exact text must agree even when two returned points overlap.
  if(first.content.slice(second.sourceStart-first.sourceStart,second.sourceStart-first.sourceStart+intersection)!==second.content.slice(0,intersection))return;
  const sourceEnd=Math.max(first.sourceEnd,second.sourceEnd);
  const range={sourceStart:first.sourceStart,sourceEnd,content:first.content+second.content.slice(Math.max(0,first.sourceEnd-second.sourceStart))};
  const images=mergeImages([...(a.images??[]),...(b.images??[])]);
  const context=relevantContext([...(a.context??[]),...(b.context??[])],range);
  return {...a,...range,...(images.length?{images}:{}),context:context.length?context:undefined};
}

/** The live LLM input contains one original passage, its exact source range and
 * auxiliary references. Server ranking/debug/rendering representations remain
 * available in the HTTP client, but need not be repeated in the model prompt. */
export function projectRagEvidence(result:RagQueryResult):z.infer<typeof ragEvidenceOutputSchema> {
  const results:Passage[]=[];
  for(const value of result.results){
    const {images,context,...range}=serverPassage.parse(value);
    if(!validRange(range)||context&&!validRange(context))throw new Error('RAG_EVIDENCE_RANGE_INVALID');
    const extra=relevantContext(context?[context]:[],range);
    let next:Passage={...range,...(images.length?{images}:{}),...(extra.length?{context:extra}:{})};
    // Merge a bridge into any earlier overlapping passages of the same revision.
    // Retain the highest-ranked occurrence in the final result order.
    let position=results.length;
    for(let index=0;index<results.length;){
      const merged=joinPassages(results[index]!,next);
      if(!merged){index++;continue;}
      position=Math.min(position,index);
      results.splice(index,1);
      next=merged;
      index=0;
    }
    results.splice(position,0,next);
  }
  return {mode:result.mode,query:result.query,results};
}
