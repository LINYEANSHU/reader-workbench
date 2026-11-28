import {readFile,writeFile,mkdtemp,rm,realpath} from 'node:fs/promises';
import {join,dirname,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {getDocument,GlobalWorkerOptions} from 'pdfjs-dist/legacy/build/pdf.mjs';
import {PDFDocument} from 'pdf-lib';
import type {ProcessingPdfPage} from '../../../sdk/src/document-processing.js';
import {ReaderError} from '../../../contracts/src/errors.js';
import {findLibreOffice} from '../runtime/doctor.js';
import {runProcess} from '../runtime/process.js';
import {isWithin} from '../workspaces/path-guard.js';
import {officeEnvironment} from './office.js';
const require=createRequire(import.meta.url),resources=dirname(require.resolve('pdfjs-dist/package.json'));
GlobalWorkerOptions.workerSrc=pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')).href;
interface TextSpan{text:string;x:number;baseline:number;top:number;bottom:number;right:number;height:number;precededBySpace:boolean;precededByEol:boolean}
interface TextLine{text:string;left:number;top:number;right:number;bottom:number;baseline:number;height:number}
const CJK_CHAR=/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
function joinInlineText(left:string,right:string,gap:number,height:number,precededBySpace:boolean):string{
 if(!left)return right;
 if(!right)return left;
 if(/\s$/.test(left)||/^\s/.test(right))return left+right;
 const leftChar=left.at(-1)??'',rightChar=right[0]??'';
 if(CJK_CHAR.test(leftChar)&&CJK_CHAR.test(rightChar)&&gap<=height*0.6&&!precededBySpace)return left+right;
 if(precededBySpace||gap>height*0.18)return left+' '+right;
 return left+right;
}
function joinLinesText(prev:string,next:string):string{
 const a=prev.trimEnd(),b=next.trimStart();
 if(!a)return b;
 if(!b)return a;
 if(CJK_CHAR.test(a.at(-1)??'')&&CJK_CHAR.test(b[0]??''))return a+b;
 return a+' '+b;
}
function aggregatePdfBlocks(pageNumber:number,items:unknown[],viewportTransform:number[]):ProcessingPdfPage['blocks']{
 const spans:TextSpan[]=[];
 let pendingSpace=false,pendingEol=false;
 for(const raw of items){
  if(!raw||typeof raw!=='object'||!('str' in raw))continue;
  const item=raw as {str:string;transform:number[];width:number;height:number;hasEOL?:boolean};
  if(!item.str.trim()){
   if(item.str.length>0)pendingSpace=true;
   if(item.hasEOL)pendingEol=true;
   continue;
  }
  const [a,b,c,d,e,f]=item.transform;
  const x=viewportTransform[0]!*e!+viewportTransform[2]!*f!+viewportTransform[4]!;
  const baseline=viewportTransform[1]!*e!+viewportTransform[3]!*f!+viewportTransform[5]!;
  const height=Math.max(1,item.height||Math.hypot(c!,d!)||Math.hypot(a!,b!));
  const width=Math.max(1,item.width);
  spans.push({text:item.str,x,baseline,top:baseline-height,bottom:baseline,right:x+width,height,precededBySpace:pendingSpace,precededByEol:pendingEol});
  pendingSpace=false;
  pendingEol=Boolean(item.hasEOL);
 }
 const lines:TextLine[]=[];
 for(const span of spans){
  const current=lines.at(-1);
  const maxHeight=current?Math.max(current.height,span.height):span.height;
  const sameLine=Boolean(
   current&&
   !span.precededByEol&&
   Math.abs(span.baseline-current.baseline)<=maxHeight*0.45&&
   span.x>=current.right-maxHeight*0.5&&
   span.x-current.right<=maxHeight*6
  );
  if(sameLine&&current){
   current.text=joinInlineText(current.text,span.text,span.x-current.right,Math.min(current.height,span.height),span.precededBySpace);
   current.left=Math.min(current.left,span.x);
   current.top=Math.min(current.top,span.top);
   current.right=Math.max(current.right,span.right);
   current.bottom=Math.max(current.bottom,span.bottom);
   current.height=Math.max(current.height,span.height);
  }else{
   lines.push({text:span.text,left:span.x,top:span.top,right:span.right,bottom:span.bottom,baseline:span.baseline,height:span.height});
  }
 }
 const paragraphs:Array<{text:string;left:number;top:number;right:number;bottom:number;lastLine:TextLine;lineCount:number}>=[];
 for(const line of lines){
  const trimmed=line.text.trim();
  if(!trimmed)continue;
  const current=paragraphs.at(-1);
  if(current){
   const prev=current.lastLine,maxHeight=Math.max(prev.height,line.height),lineGap=line.top-prev.bottom;
   const similarSize=Math.abs(line.height-prev.height)<=maxHeight*0.25;
   const normalSpacing=lineGap>=-prev.height*0.3&&lineGap<=maxHeight*0.9;
   const horizontallyAligned=line.left<current.right&&current.left<line.right&&Math.abs(line.left-prev.left)<=maxHeight*3&&(line.left-prev.left)<=maxHeight*1.2;
   const listStart=/^(?:[-•●▪◦*]|\d+[.)]|[（(]\d+[)）])\s+/.test(trimmed);
   if(similarSize&&normalSpacing&&horizontallyAligned&&!listStart&&current.text.length+trimmed.length+1<=2000){
    current.text=joinLinesText(current.text,trimmed);
    current.left=Math.min(current.left,line.left);
    current.top=Math.min(current.top,line.top);
    current.right=Math.max(current.right,line.right);
    current.bottom=Math.max(current.bottom,line.bottom);
    current.lastLine=line;
    current.lineCount++;
    continue;
   }
  }
  paragraphs.push({text:trimmed,left:line.left,top:line.top,right:line.right,bottom:line.bottom,lastLine:line,lineCount:1});
 }
 return paragraphs.map((paragraph,index)=>({
  id:'p'+pageNumber+'-'+index,
  text:paragraph.text,
  rect:[paragraph.left,paragraph.top,Math.max(1,paragraph.right-paragraph.left),Math.max(1,paragraph.bottom-paragraph.top)]
 }));
}
export async function extractProcessingPdfPages(bytes:Uint8Array,pages:number[],signal:AbortSignal):Promise<ProcessingPdfPage[]>{
 const asset=(folder:string)=>join(resources,folder).replaceAll('\\','/')+'/',loading=getDocument({data:bytes.slice(),cMapUrl:asset('cmaps'),cMapPacked:true,standardFontDataUrl:asset('standard_fonts'),wasmUrl:asset('wasm')});const abort=()=>{void loading.destroy();};signal.addEventListener('abort',abort,{once:true});
 try{const pdf=await loading.promise,results:ProcessingPdfPage[]=[];for(const pageNumber of pages){signal.throwIfAborted();const page=await pdf.getPage(pageNumber),viewport=page.getViewport({scale:1}),content=await page.getTextContent();const blocks=aggregatePdfBlocks(pageNumber,content.items,viewport.transform);results.push({page:pageNumber,width:viewport.width,height:viewport.height,blocks});page.cleanup();}return results;
 }finally{signal.removeEventListener('abort',abort);await loading.destroy();}
}
export async function combineProcessingPdf(source:Uint8Array,parts:Array<{page:number;translation?:Uint8Array}>,signal:AbortSignal){
 const original=await PDFDocument.load(source,{ignoreEncryption:true}),output=await PDFDocument.create();
 for(const part of parts){
  signal.throwIfAborted();
  const [page]=await output.copyPages(original,[part.page-1]);
  output.addPage(page);
  if(part.translation&&part.translation.byteLength>0){
   const translated=await PDFDocument.load(part.translation,{ignoreEncryption:true});
   for(const translatedPage of await output.copyPages(translated,translated.getPageIndices()))output.addPage(translatedPage);
  }
 }
 return output.save();
}
export async function convertProcessingOffice(bytes:Uint8Array,extension:string,format:'docx',signal:AbortSignal){const executable=await findLibreOffice();if(!executable)throw new ReaderError('CONVERTER_UNAVAILABLE','旧版 Office 翻译需要 LibreOffice，请安装或设置 READER_LIBREOFFICE');const root=await realpath(tmpdir()),directory=await mkdtemp(join(root,'reader-process-'));
 try{const source=join(directory,'source'+extension);await writeFile(source,bytes,{flag:'wx',signal});await runProcess(executable,['-env:UserInstallation='+pathToFileURL(join(directory,'profile')).href,'--headless','--nologo','--nodefault','--nofirststartwizard','--convert-to',format,'--outdir',directory,source],signal,120000,undefined,officeEnvironment());try{return new Uint8Array(await readFile(join(directory,'source.'+format),{signal}));}catch{throw new ReaderError('CONVERTER_FAILED','LibreOffice 未生成可编辑副本');}}
 finally{if(resolve(directory)===resolve(root)||!isWithin(root,directory))throw new ReaderError('PATH_OUTSIDE_WORKSPACE','临时转换目录无效',403);await rm(directory,{recursive:true,force:true});}}
