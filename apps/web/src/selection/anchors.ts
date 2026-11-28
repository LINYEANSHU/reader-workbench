import {decodeString} from 'micromark-util-decode-string';import type {DocumentRef,SourceAnchor} from '../../../../packages/contracts/src/documents.js';
import {t} from '../i18n/index.js';
export interface MarkdownBlockSpan{id:string;start:number;end:number;text:string}
export function splitMarkdownBlocks(text:string):MarkdownBlockSpan[]{
 const spans:Array<{start:number;end:number}>=[];
 let blockStart=-1,blockEnd=-1,fenceChar='',fenceLen=0,inMath=false;
 const flush=()=>{
  if(blockStart>=0&&blockEnd>blockStart&&text.slice(blockStart,blockEnd).trim().length>0)spans.push({start:blockStart,end:blockEnd});
  blockStart=-1;blockEnd=-1;
 };
 let pos=0;
 while(pos<text.length){
  const nl=text.indexOf('\n',pos),hasNewline=nl!==-1,lineLimit=hasNewline?nl:text.length;
  const rawLineEnd=lineLimit>pos&&text[lineLimit-1]==='\r'?lineLimit-1:lineLimit;
  const line=text.slice(pos,rawLineEnd),nextPos=hasNewline?nl+1:text.length;
  if(fenceChar){
   if(blockStart<0)blockStart=pos;
   blockEnd=rawLineEnd;
   const close=line.match(/^\s*(`{3,}|~{3,})\s*$/);
   if(close&&close[1]![0]===fenceChar&&close[1]!.length>=fenceLen){fenceChar='';fenceLen=0;}
  }else if(inMath){
   if(blockStart<0)blockStart=pos;
   blockEnd=rawLineEnd;
   if(/^\s*\$\$\s*$/.test(line)){inMath=false;flush();}
  }else{
   const open=line.match(/^\s*(`{3,}|~{3,})/);
   if(open){
    const marker=open[1]!,rest=line.slice(open[0].length);
    if(marker[0]==='~'||!rest.includes('`')){
     if(blockStart<0)blockStart=pos;
     blockEnd=rawLineEnd;fenceChar=marker[0]!;fenceLen=marker.length;pos=nextPos;continue;
    }
   }
   if(/^\s*\$\$\s*$/.test(line)){flush();blockStart=pos;blockEnd=rawLineEnd;inMath=true;}
   else if(/^\s*\$\$.+\$\$\s*$/.test(line)){flush();blockStart=pos;blockEnd=rawLineEnd;flush();}
   else if(/^\s*$/.test(line)){flush();}
   else{if(blockStart<0)blockStart=pos;blockEnd=rawLineEnd;}
  }
  pos=nextPos;
 }
 flush();
 return spans.map((span,index)=>({id:'b'+index,start:span.start,end:span.end,text:text.slice(span.start,span.end)}));
}
export function sourceOffsetMap(raw:string,display:string,start=0):number[]|null{let decoded='',map=[start];for(let index=0;index<raw.length;){const position=index;let token=raw[index]!;if(token==='\\'&&/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(raw[index+1]??''))token=raw.slice(index,index+2);else if(token==='&'){const entity=raw.slice(index).match(/^&(?:#[xX][0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z\d]+);/);if(entity)token=entity[0];}else if(token==='\r'&&raw[index+1]==='\n')token='\r\n';index+=token.length;const value=token==='\r\n'?'\n':decodeString(token);decoded+=value;for(let unit=0;unit<value.length;unit++)map.push(start+(unit===value.length-1?index:token.length===value.length?position+unit+1:position));}const normalized=decoded.replace(/\n/g,' '),offset=decoded.indexOf(display)>=0?decoded.indexOf(display):normalized.indexOf(display);return offset<0?null:map.slice(offset,offset+display.length+1);}
export function toPageAnchor(clientRect:DOMRect,pageRect:DOMRect,page:number,ref:DocumentRef):SourceAnchor{if(pageRect.width<=0||pageRect.height<=0||!Number.isInteger(page)||page<1)throw new Error(t('无效的页面几何尺寸','Invalid page geometry'));const clamp=(value:number)=>Math.max(0,Math.min(1,value)),left=clamp((clientRect.left-pageRect.left)/pageRect.width),top=clamp((clientRect.top-pageRect.top)/pageRect.height),right=clamp((clientRect.right-pageRect.left)/pageRect.width),bottom=clamp((clientRect.bottom-pageRect.top)/pageRect.height);return{...ref,location:{kind:'page',page,rect:[left,top,Math.max(0,right-left),Math.max(0,bottom-top)]}};}
function nodeClasses(node:any):string[]{const raw=node?.properties?.className;return Array.isArray(raw)?raw.map(String):typeof raw==='string'?raw.split(/\s+/):[];}
function isDisplayMathElement(node:any):boolean{
 if(node?.type!=='element')return false;
 if(nodeClasses(node).includes('math-display'))return true;
 if(node.tagName==='pre'&&Array.isArray(node.children)){
  const code=node.children.find((item:any)=>item?.type==='element'&&item.tagName==='code');
  if(code){const cls=nodeClasses(code);return cls.includes('language-math')||cls.includes('math-display');}
 }
 return false;
}
function isInlineMathElement(node:any):boolean{
 if(node?.type!=='element')return false;
 const cls=nodeClasses(node);
 return cls.includes('math-inline')||cls.includes('language-math');
}
export function annotateMarkdown(text:string,blocks:Array<{id:string;start:number;end:number}>){
 const findBlock=(offset:number)=>blocks.find(block=>offset>=block.start&&offset<block.end)??blocks.find(block=>offset>=block.start&&offset<=block.end);
 return()=>(tree:any)=>{
  const walk=(node:any)=>{
   if(!node.children)return;
   node.children=node.children.map((child:any)=>{
    if(isDisplayMathElement(child)){
     const offset=child.position?.start?.offset;
     const block=typeof offset==='number'?findBlock(offset):undefined;
     if(block){
      return{type:'element',tagName:'div',properties:{className:['math-block'],'data-block-id':block.id,'data-source-start':offset,'data-block-start':block.start,'data-block-length':block.end-block.start},children:[child]};
     }
     return child;
    }
    if(isInlineMathElement(child))return child;
    const start=child.position?.start?.offset,end=child.position?.end?.offset,block=typeof start==='number'?findBlock(start):undefined;
    if(child.type==='text'&&typeof start==='number'&&typeof end==='number'&&block&&end<=block.end){
     const map=sourceOffsetMap(text.slice(start,end),child.value,start-block.start);
     if(map){
      const linear=map.every((value,index)=>value===map[0]!+index);
      return{type:'element',tagName:'span',properties:{'data-md-block':block.id,'data-md-start':map[0],'data-md-end':map.at(-1),...(!linear?{'data-md-map':JSON.stringify(map)}:{})},children:[{type:'text',value:child.value}]};
     }
    }
    walk(child);
    return child;
   });
  };
  walk(tree);
 };
}
