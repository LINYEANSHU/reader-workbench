import {readFile} from 'node:fs/promises';
import type {DocumentAdapter} from '../../../sdk/src/capabilities.js';
import type {VersionedFile,ParsedDocument,DocumentBlock} from '../../../contracts/src/documents.js';
export function splitMarkdownBlocks(text:string):string[]{
 const blocks:string[]=[];
 let blockStart=-1,blockEnd=-1,fenceChar='',fenceLen=0,inMath=false;
 const flush=()=>{
  if(blockStart>=0&&blockEnd>blockStart){
   const slice=text.slice(blockStart,blockEnd);
   if(slice.trim())blocks.push(slice);
  }
  blockStart=-1;blockEnd=-1;
 };
 let pos=0;
 while(pos<text.length){
  const nl=text.indexOf('\n',pos),lineEnd=nl===-1?text.length:nl,nextPos=nl===-1?text.length:nl+1;
  const rawLine=text.slice(pos,lineEnd),contentEnd=rawLine.endsWith('\r')?lineEnd-1:lineEnd,line=rawLine.endsWith('\r')?rawLine.slice(0,-1):rawLine;
  if(fenceChar){
   if(blockStart===-1)blockStart=pos;
   blockEnd=contentEnd;
   const close=line.match(/^\s*(`{3,}|~{3,})\s*$/);
   if(close&&close[1]![0]===fenceChar&&close[1]!.length>=fenceLen){fenceChar='';fenceLen=0;}
   pos=nextPos;continue;
  }
  if(inMath){
   if(blockStart===-1)blockStart=pos;
   blockEnd=contentEnd;
   if(/^\s*\$\$\s*$/.test(line)){inMath=false;flush();}
   pos=nextPos;continue;
  }
  if(/^\s*$/.test(line)){flush();pos=nextPos;continue;}
  if(/^\s*\$\$.+\$\$\s*$/.test(line)){flush();blockStart=pos;blockEnd=contentEnd;flush();pos=nextPos;continue;}
  if(/^\s*\$\$\s*$/.test(line)){flush();inMath=true;blockStart=pos;blockEnd=contentEnd;pos=nextPos;continue;}
  const open=line.match(/^\s*(`{3,}|~{3,})/);
  if(open){
   const marker=open[1]!,info=line.slice(open[0].length);
   if(!(marker[0]==='`'&&info.includes('`'))){fenceChar=marker[0]!;fenceLen=marker.length;}
  }
  if(blockStart===-1)blockStart=pos;
  blockEnd=contentEnd;
  pos=nextPos;
 }
 flush();
 return blocks;
}
export function textParsed(input:VersionedFile,text:string,markdown=false):ParsedDocument{
 const ref={workspaceId:input.workspaceId,documentId:input.documentId,version:input.version};
 const parts=markdown?splitMarkdownBlocks(text):text.split(/\n\s*\n/).filter(Boolean);
 let offset=0;const blocks:DocumentBlock[]=parts.map((part,index)=>{
  const start=text.indexOf(part,offset);offset=start+part.length;
  return {id:'b'+index,text:part,kind:markdown?'markdown':'text',anchor:{...ref,location:{kind:'block',blockId:'b'+index,start:0,end:part.length}}};
 });
 return {pages:[{page:1,text,width:0,height:0,anchors:blocks.map(block=>block.anchor)}],blocks,warnings:[]};
}
export const textAdapter:DocumentAdapter={supports:mime=>mime==='text/plain',parse:async(input,signal)=>textParsed(input,await readFile(input.path,{encoding:'utf8',signal}))};
