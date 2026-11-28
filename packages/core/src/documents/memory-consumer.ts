import {createHash} from 'node:crypto';
import type {DocumentService} from './service.js';import type {SessionRepository} from '../sessions/repository.js';import type {CapabilityRegistry,CapabilityLease} from '../plugins/registry.js';import type {ModelProvider} from '../../../sdk/src/capabilities.js';import type {DocumentMemoryHost,DocumentImageHost} from '../../../sdk/src/document-memory.js';import type {AskRequest} from '../../../contracts/src/sessions.js';import type {RunScope} from '../../../contracts/src/ids.js';import type {DocumentRef} from '../../../contracts/src/documents.js';import type {DocumentMemoryRecord,DocumentMemoryReference} from '../../../contracts/src/document-memory.js';import {scopedMemoryOverview,validateMemoryRecord} from '../../../contracts/src/document-memory.js';import {ReaderError} from '../../../contracts/src/errors.js';import {DocumentMemoryStore} from './memory-store.js';
import type {ReadingPlan} from '../../../contracts/src/reading-plan.js';import {KeyedQueue} from '../runs/queue.js';import type {DocumentBlock} from '../../../contracts/src/documents.js';
import {effectiveContextWindow,learnContextLimit} from '../models/context-window.js';
import {messageTokens} from '../models/tokens.js';
/**
 * Text a page is pre-read from. Content taken from the Office source is preferred over the rendered page text:
 * a slide's own structure (tables, chart data, formulas) and speaker notes, and exact Word tables and formulas after
 * the page text.
 */
export function pageReadingText(text:string,blocks:DocumentBlock[],page:number){
 const on=(kind:string)=>blocks.filter(block=>block.kind===kind&&block.anchor.location.kind==='page'&&block.anchor.location.page===page).map(block=>block.text);
 const slide=on('slide'),notes=on('notes'),tables=on('table'),formulas=on('formula');
 let result=slide.length?slide.join('\n\n'):text;
 if(notes.length)result+='\n\n[演讲者备注]\n'+notes.join('\n');
 if(tables.length)result+='\n\n[本页表格（取自 Word 原文件，行列结构比上文中的表格文字准确）]\n'+tables.join('\n\n');
 if(formulas.length)result+='\n\n[本页公式（由 Office 原文件转换的 LaTeX，比上文中的公式文字准确）]\n'+formulas.join('\n');
 return result;
}
type Progress={completedPages:number;pageCount:number;label:string};type ProgressHandler=(progress:Progress)=>Promise<void>;
interface SharedJob<T>{controller:AbortController;promise:Promise<T>;subscribers:Set<{progress?:ProgressHandler}>;last?:Progress;done:boolean}
export class SharedMemoryJobs<T=unknown>{
 private jobs=new Map<string,SharedJob<T>>();
 join(key:string,build:(signal:AbortSignal,emit:ProgressHandler)=>Promise<T>,signal:AbortSignal,progress?:ProgressHandler):Promise<T>{
  signal.throwIfAborted();let job=this.jobs.get(key);if(job?.controller.signal.aborted)job=undefined;
  if(!job){const created:SharedJob<T>={controller:new AbortController(),promise:undefined!,subscribers:new Set(),done:false};created.promise=Promise.resolve().then(()=>build(created.controller.signal,async value=>{created.last=value;await Promise.allSettled([...created.subscribers].map(subscriber=>subscriber.progress?.(value)));})).finally(()=>{created.done=true;if(this.jobs.get(key)===created)this.jobs.delete(key);});void created.promise.catch(()=>{});this.jobs.set(key,created);job=created;}
  const current=job,subscriber={progress};current.subscribers.add(subscriber);if(current.last)void progress?.(current.last).catch(()=>{});
  return new Promise<T>((resolve,reject)=>{let settled=false;const finish=()=>{if(settled)return false;settled=true;signal.removeEventListener('abort',abort);current.subscribers.delete(subscriber);if(!current.done&&!current.subscribers.size)current.controller.abort();return true;};const abort=()=>{if(finish())reject(signal.reason);};signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();current.promise.then(value=>{if(finish())resolve(value);},error=>{if(finish())reject(error);});});
 }
 async close(){const jobs=[...this.jobs.values()];for(const job of jobs)job.controller.abort();await Promise.allSettled(jobs.map(job=>job.promise));}
}
export {DEFAULT_IMAGE_LIMITS as conservativeImageLimits} from '../models/image-budget.js';import {DEFAULT_IMAGE_LIMITS as conservativeImageLimits} from '../models/image-budget.js';
export class DocumentMemoryConsumer{
 private jobs=new SharedMemoryJobs<DocumentMemoryRecord>();private local=new Map<string,{controller:AbortController;promise:Promise<void>}>();
 private builds=new KeyedQueue();
 private localStates=new Map<string,{status:'preparing'|'ready'|'failed';error?:string}>();
 localStatus(ref:DocumentRef){return this.localStates.get(JSON.stringify({workspaceId:ref.workspaceId,documentId:ref.documentId,version:ref.version}))??{status:'not-started'};}
 constructor(readonly documents:DocumentService,private repository:SessionRepository,readonly capabilities:CapabilityRegistry,readonly store:DocumentMemoryStore){}
 identity(model:ModelProvider,providerId:string){return model.identity??createHash('sha256').update(JSON.stringify([providerId,model.capabilities])).digest('hex');}
 private imageHost(ref:DocumentRef,plan?:ReadingPlan):DocumentImageHost{return{...(plan?{readingPages:plan.pages,mode:plan.mode}:{}),describe:()=>this.documents.get(ref),readPageText:async page=>{const parsed=await this.documents.parsed(ref),value=parsed.pages.find(item=>item.page===page);if(!value)throw new ReaderError('PAGE_UNAVAILABLE','页码不存在',404);return pageReadingText(value.text,parsed.blocks,page);},readPageFormulas:async(page,signal)=>{signal.throwIfAborted();if(plan&&!plan.pages.includes(page))throw new ReaderError('TOOL_SCOPE_DENIED','页码超出本次阅读范围',403);return this.documents.formulaImages(ref,page,signal);},readPageProfile:async page=>(await this.documents.parsed(ref)).pages.find(item=>item.page===page)?.profile,readPageBlocks:async page=>{const parsed=await this.documents.parsed(ref),source=parsed.pages.find(item=>item.page===page);return parsed.blocks.filter(block=>block.anchor.location.kind==='page'?block.anchor.location.page===page:source?.anchors.some(anchor=>anchor.location.kind==='block'&&block.id===anchor.location.blockId));},readPageImage:async(page,signal)=>{signal.throwIfAborted();if(plan&&!plan.pages.includes(page))throw new ReaderError('TOOL_SCOPE_DENIED','页码超出本次阅读范围',403);const image=await this.documents.modelImage(ref,page,signal);if(!image)throw new ReaderError('DOCUMENT_IMAGE_UNAVAILABLE','第 '+page+' 页没有可用图像');signal.throwIfAborted();return{page,mime:image.mime,bytes:image.bytes,anchors:image.anchors};}};}
 async prepareLocal(ref:DocumentRef,signal:AbortSignal){signal.throwIfAborted();const descriptor=await this.documents.waitReady(ref,signal),plan=await this.store.readingPlan(descriptor),stateKey=JSON.stringify({workspaceId:ref.workspaceId,documentId:ref.documentId,version:ref.version}),key=stateKey+'/'+plan.pages.join(',');const old=this.local.get(key);if(old)return old.promise;const id=this.capabilities.list(ref.workspaceId,'documentMemory').at(-1);if(!id)return;const lease=this.capabilities.acquire(ref.workspaceId,'documentMemory',id),controller=new AbortController(),abort=()=>controller.abort();signal.addEventListener('abort',abort,{once:true});if(signal.aborted)controller.abort();this.localStates.set(stateKey,{status:'preparing'});const promise=(async()=>{try{if(lease.value.supports(descriptor))await lease.value.prepareLocal(this.imageHost(ref,plan),controller.signal);this.localStates.set(stateKey,{status:'ready'});}catch(error){this.localStates.set(stateKey,{status:'failed',error:'页面准备失败，请重试'});throw error;}finally{lease.release();signal.removeEventListener('abort',abort);this.local.delete(key);}})();this.local.set(key,{controller,promise});return promise;}
 async prepare(request:AskRequest,scope:RunScope,modelLease:CapabilityLease<ModelProvider>,signal:AbortSignal,onProgress:ProgressHandler=async()=>{},budgetBytes=Math.floor(effectiveContextWindow(modelLease.value)/3)):Promise<Array<{reference:DocumentMemoryReference;record:DocumentMemoryRecord;providerId:string;selection:{text:string;pages:number[]}}>>{
  await this.repository.authorizeScope(scope);if(request.selection||request.attachmentIds.length>0||request.providerId==='demo')return[];const id=this.capabilities.list(request.workspaceId,'documentMemory').at(-1);if(!id)return[];const output=[],providerLease=this.capabilities.acquire(request.workspaceId,'documentMemory',id);
  try{for(const ref of request.documents){if(ref.workspaceId!==scope.workspaceId)throw new ReaderError('TOOL_SCOPE_DENIED','文档记忆越过工作区',403);const descriptor=await this.documents.waitReady(ref,signal);
   if(!providerLease.value.supports(descriptor))continue;const plan=await this.store.readingPlan(descriptor);
   if(plan.mode==='visual'&&!modelLease.value.capabilities.vision){
    if(modelLease.value.ocrToolId)continue;
    throw new ReaderError('VISION_UNAVAILABLE','文档图像预读需要视觉模型；请为模型 '+request.providerId+' 启用视觉能力或配置只读 OCR 工具');
   }
   const pluginId=id.slice(0,id.lastIndexOf('.')),identity=this.identity(modelLease.value,request.providerId),key=this.store.key(ref,pluginId,providerLease.value.promptVersion,identity),generation=await this.store.generation(ref,key);
   const record=await this.jobs.join(ref.workspaceId+'/'+key+'/'+generation+'/'+plan.pages.join(','),async(buildSignal,emit)=>this.builds.enqueue(ref.workspaceId+'/'+key,async()=>{buildSignal.throwIfAborted();const pinnedModel=modelLease.fork(),pinnedProvider=providerLease.fork();try{
    const expected={document:ref,pluginId,modelIdentity:identity,promptVersion:pinnedProvider.value.promptVersion,pageCount:descriptor.pageCount,generation};
    const imageLimits=pinnedModel.value.imageLimits??conservativeImageLimits;
    const host:DocumentMemoryHost={
     ...this.imageHost(ref,plan),pluginId,modelIdentity:identity,generation,imageLimits,
     get capabilities(){return{...pinnedModel.value.capabilities,contextWindow:effectiveContextWindow(pinnedModel.value)};},
     get memoryBudgetBytes(){return Math.floor(effectiveContextWindow(pinnedModel.value)/3);},
     load:async()=>{const saved=await this.store.load(ref,key);return saved?validateMemoryRecord(saved,expected):null;},
     save:async(value,writeSignal)=>{buildSignal.throwIfAborted();validateMemoryRecord(value,expected);await this.store.save(ref,key,value,AbortSignal.any([buildSignal,writeSignal]));},
     generate:async function*(input,callSignal){
      if(input.tools.length)throw new ReaderError('TOOL_SCOPE_DENIED','文档预读不执行工具');
      const inputTokens=messageTokens(input.messages,imageLimits.imageTokens)+64;
      try{yield* pinnedModel.value.generate(input,AbortSignal.any([buildSignal,callSignal]));}
      catch(error){
       if(error instanceof ReaderError&&error.code==='CONTEXT_LIMIT'&&!buildSignal.aborted&&!callSignal.aborted)learnContextLimit(pinnedModel.value,inputTokens);
       throw error;
      }
     },
     progress:emit
    };
    const value=validateMemoryRecord(await pinnedProvider.value.prepare(host,buildSignal),expected);if(!plan.pages.every(page=>value.completedPages.includes(page))||!scopedMemoryOverview(value,plan.pages).trim())throw new ReaderError('DOCUMENT_MEMORY_INCOMPLETE','文档预读未覆盖选定范围');return value;
   }finally{pinnedProvider.release();pinnedModel.release();}}),signal,onProgress);
   const scopedPages=record.pages.filter(page=>plan.pages.includes(page.page)),scopedRecord:DocumentMemoryRecord={...record,pages:scopedPages,completedPages:scopedPages.map(page=>page.page),overview:scopedMemoryOverview(record,plan.pages),status:scopedPages.length===record.pageCount?'ready':'partial'};
   const selection=providerLease.value.select(scopedRecord,request.question,Math.floor(budgetBytes/Math.max(1,request.documents.length)));
   output.push({reference:{document:ref,pluginId,cacheKey:key,generation,pageCount:record.pageCount,completedPages:scopedRecord.completedPages,status:scopedRecord.status},record,providerId:id,selection});
  }}catch(error){throw this.expose(error);}finally{providerLease.release();}
  if(output.length)await onProgress({completedPages:output.reduce((sum,item)=>sum+item.record.completedPages.length,0),pageCount:output.reduce((sum,item)=>sum+item.record.pageCount,0),label:'根据文档记忆回答'});return output;
 }
 private expose(error:unknown){if(error instanceof ReaderError)return error;const code=(error as {code?:string})?.code;if(code&&['DOCUMENT_MEMORY_INVALID','DOCUMENT_MEMORY_INCOMPLETE','CONTEXT_LIMIT','IMAGE_CONTEXT_LIMIT','VISION_UNAVAILABLE'].includes(code))return new ReaderError(code,'文档记忆处理失败：'+(error as Error).message);return error;}
 async close(){for(const entry of this.local.values())entry.controller.abort();await Promise.allSettled([...this.local.values()].map(entry=>entry.promise));await this.jobs.close();}
}
