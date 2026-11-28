import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {extname,basename} from 'node:path';
import {homedir} from 'node:os';
import {zipSync} from 'fflate';import {boundedUnzip} from './bounded-zip.js';
import type {Actor,WorkspaceId,SessionId,RunId,RunScope} from '../../../contracts/src/ids.js';
import type {DocumentProcessingRequest,DocumentProcessingTask} from '../../../contracts/src/document-processing.js';
import type {DocumentProcessingHost,DocumentProcessingResult} from '../../../sdk/src/document-processing.js';
import type {WorkspaceService} from '../workspaces/service.js';
import type {DocumentService} from './service.js';
import type {SessionRepository} from '../sessions/repository.js';
import type {CapabilityRegistry} from '../plugins/registry.js';
import type {ArtifactService} from '../artifacts/service.js';
import {ReaderError,publicError} from '../../../contracts/src/errors.js';
import {messageTokens} from '../models/tokens.js';
import {effectiveContextWindow} from '../models/context-window.js';
import {modelUsageScope} from '../models/usage-scope.js';
import {pdfExporter} from '../artifacts/pdf.js';
import {findLibreOffice} from '../runtime/doctor.js';
import {extractProcessingPdfPages,combineProcessingPdf,convertProcessingOffice} from './processing-formats.js';
interface Dependencies {workspaces:WorkspaceService;documents:DocumentService;repository:SessionRepository;capabilities:CapabilityRegistry;artifacts:ArtifactService}
// outputDirectory is fixed when the task starts, like agent runs, so a later settings change cannot redirect it.
interface TaskEntry {task:DocumentProcessingTask;actor:Actor;epoch:number;request:DocumentProcessingRequest;outputDirectory:string;controller:AbortController;promise:Promise<void>;finishedAt?:number;result?:DocumentProcessingResult;savePromise?:Promise<import('../../../contracts/src/artifacts.js').ArtifactRecord>}
const maxOutput=64*1024*1024,TASK_TTL_MS=30*60*1000,MAX_FINISHED_TASKS=16,MAX_CACHED_RESULT_BYTES=128*1024*1024,MAX_FILENAME_LENGTH=128;
const KNOWN_DOCUMENT_EXTENSIONS=new Set(['.md','.markdown','.txt','.doc','.docx','.pdf','.ppt','.pptx','.png','.jpg','.jpeg','.webp','.html','.htm','.json','.xml','.csv']);
function redactHostPaths(message:string):string{
 const candidates=new Set<string>();
 for(const value of [homedir(),process.env.USERPROFILE,process.env.HOME]){
  if(!value)continue;
  const trimmed=value.replace(/[\\/]+$/,'');
  if(trimmed.length>=3){candidates.add(trimmed);candidates.add(trimmed.replaceAll('\\','/'));candidates.add(trimmed.replaceAll('/','\\'));}
 }
 let output=message;
 for(const prefix of [...candidates].sort((a,b)=>b.length-a.length)){
  const escaped=prefix.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  output=output.replace(new RegExp(escaped,process.platform==='win32'?'gi':'g'),'~');
 }
 return output;
}
function resolveSaveFileName(rawName:string|undefined,result:DocumentProcessingResult):string{
 if(rawName===undefined){
  if(result.name.length>MAX_FILENAME_LENGTH)throw new ReaderError('INVALID_FILENAME','输出名称过长，请控制在 128 个字符以内');
  return result.name;
 }
 if(typeof rawName!=='string'||!rawName.trim())throw new ReaderError('INVALID_FILENAME','输出名称无效');
 const trimmed=rawName.trim(),targetExt=result.extension.toLowerCase(),ext=extname(trimmed).toLowerCase();
 let outputName:string;
 if(trimmed.toLowerCase().endsWith(targetExt)){
  outputName=trimmed;
 }else if(ext&&KNOWN_DOCUMENT_EXTENSIONS.has(ext)&&ext!==targetExt){
  throw new ReaderError('INVALID_FILENAME','输出扩展名必须与预览格式一致');
 }else{
  outputName=trimmed+result.extension;
 }
 if(outputName.length>MAX_FILENAME_LENGTH)throw new ReaderError('INVALID_FILENAME','输出名称过长，请控制在 128 个字符以内');
 return outputName;
}
export class DocumentProcessingService {
 private tasks=new Map<string,TaskEntry>();private closed=false;
 private pruneTasks(){
  const now=Date.now(),finished:[string,TaskEntry][]=[];
  for(const [id,entry] of this.tasks){
   if(!entry.finishedAt||entry.savePromise)continue;
   if(now-entry.finishedAt>TASK_TTL_MS){this.tasks.delete(id);continue;}
   finished.push([id,entry]);
  }
  finished.sort((a,b)=>(a[1].finishedAt??0)-(b[1].finishedAt??0));
  while(finished.length>MAX_FINISHED_TASKS){const [id]=finished.shift()!;this.tasks.delete(id);}
  let totalBytes=finished.reduce((sum,[,entry])=>sum+(entry.result?.bytes.byteLength??0),0);
  while(totalBytes>MAX_CACHED_RESULT_BYTES&&finished.length){const [id,entry]=finished.shift()!;totalBytes-=entry.result?.bytes.byteLength??0;this.tasks.delete(id);}
 }
 readonly workspaces:WorkspaceService;readonly documents:DocumentService;readonly repository:SessionRepository;readonly capabilities:CapabilityRegistry;readonly artifacts:ArtifactService;
 constructor(deps:Dependencies){Object.assign(this,deps);this.workspaces=deps.workspaces;this.documents=deps.documents;this.repository=deps.repository;this.capabilities=deps.capabilities;this.artifacts=deps.artifacts;}
 private async authorize(workspaceId:WorkspaceId,sessionId:SessionId,actor:Actor){if(!(await this.workspaces.listRecent(actor)).some(workspace=>workspace.id===workspaceId))throw new ReaderError('WORKSPACE_DENIED','工作区不属于此调用者',403);const session=await this.repository.getSession(workspaceId,sessionId);if(session.workspaceId!==workspaceId||session.callerId&&session.callerId!==actor.callerId||session.archivedAt)throw new ReaderError('TOOL_SCOPE_DENIED','会话不属于当前调用者或已经归档',403);return session;}
 async list(workspaceId:WorkspaceId,actor:Actor){if(!(await this.workspaces.listRecent(actor)).some(workspace=>workspace.id===workspaceId))throw new ReaderError('WORKSPACE_DENIED','工作区不属于此调用者',403);return this.capabilities.list(workspaceId,'documentProcessor').map(id=>({id,label:this.capabilities.get(workspaceId,'documentProcessor',id).label}));}
 async start(input:DocumentProcessingRequest,actor:Actor):Promise<DocumentProcessingTask>{
  if(this.closed)throw new ReaderError('SERVER_CLOSING','文档处理服务正在退出',503);
  if(!input?.document||!['workspaceId','documentId','version'].every(key=>typeof (input.document as unknown as Record<string,unknown>)[key]==='string'&&String((input.document as unknown as Record<string,unknown>)[key]).length>0)||!['providerId','processorId','sessionId'].every(key=>typeof (input as unknown as Record<string,unknown>)[key]==='string'&&String((input as unknown as Record<string,unknown>)[key]).length>0&&String((input as unknown as Record<string,unknown>)[key]).length<=192))throw new ReaderError('PROCESSING_INPUT_INVALID','文档、会话或处理器标识无效');
  if(input.targetLanguage!==undefined&&(typeof input.targetLanguage!=='string'||!input.targetLanguage.trim()||input.targetLanguage.length>80))throw new ReaderError('PROCESSING_INPUT_INVALID','目标语言无效');
  const request=structuredClone(input),session=await this.authorize(input.document.workspaceId,input.sessionId,actor),record=await this.documents.get(input.document);
  if(record.workspaceId!==input.document.workspaceId||record.documentId!==input.document.documentId||record.version!==input.document.version)throw new ReaderError('PROCESSING_SCOPE_DENIED','文档版本不匹配',403);
  const pages=input.pages??Array.from({length:record.pageCount},(_,index)=>index+1);if(!Array.isArray(pages)||!pages.length||pages.some(page=>!Number.isSafeInteger(page)||page<1||page>record.pageCount))throw new ReaderError('PAGE_UNAVAILABLE','翻译页码无效');
  // Selections are asked about in the temporary chat; document processing always produces a whole-document or page-range file.
  if((input as {selection?:unknown}).selection!==undefined)throw new ReaderError('PROCESSING_INPUT_INVALID','文档翻译不处理选区；请对选中文字使用“询问 AI”');
  const processor=this.capabilities.acquire(record.workspaceId,'documentProcessor',input.processorId);let model:ReturnType<CapabilityRegistry['acquire']>|undefined;
  try{if(!processor.value.supports(record))throw new ReaderError('PROCESSING_FORMAT_UNSUPPORTED','此处理器不支持该文档格式');model=this.capabilities.acquire(record.workspaceId,'model',input.providerId);}catch(error){processor.release();throw error;}
  // Leases are acquired before returning, so disabling/reloading cannot change an in-flight task.
  const modelLease=model as import('../plugins/registry.js').CapabilityLease<import('../../../sdk/src/capabilities.js').ModelProvider>;
  let outputDirectory:string;
  try{
   if(input.processorId==='document-translation.translate'&&/\.(doc|pdf|pptx?)$/i.test(record.relativePath)&&!(await findLibreOffice()))throw new ReaderError('CONVERTER_UNAVAILABLE','文档翻译输出需要 LibreOffice，请安装或设置 READER_LIBREOFFICE');
   outputDirectory=await this.artifacts.getOutputDirectory(record.workspaceId);
  }catch(error){processor.release();modelLease.release();throw error;}
  const id=randomUUID(),task:DocumentProcessingTask={id,document:structuredClone(request.document),sessionId:input.sessionId,providerId:input.providerId,processorId:input.processorId,targetLanguage:input.targetLanguage?.trim()??'简体中文',pages:[...new Set(pages)].sort((a,b)=>a-b),status:'queued',progress:{completed:0,total:0,label:'等待处理'},warnings:[]};
  this.pruneTasks();
  const entry:TaskEntry={task,actor:structuredClone(actor),epoch:session.epoch??0,request,outputDirectory,controller:new AbortController(),promise:undefined!};this.tasks.set(id,entry);
  entry.promise=Promise.resolve().then(async()=>{const signal=entry.controller.signal;try{signal.throwIfAborted();task.status='running';const scope:RunScope={workspaceId:record.workspaceId,sessionId:input.sessionId,runId:id as RunId,actor:entry.actor,allowArtifactWrites:false};const release=await this.repository.registerScope(scope);try{await this.repository.authorizeScope(scope);const budget=Math.max(1,Math.min(1_000_000,effectiveContextWindow(modelLease.value))),readSource=async()=>{signal.throwIfAborted();const content=await this.documents.content(request.document);return new Uint8Array(await readFile(content.path,{signal}));},readPdf=async()=>{const content=await this.documents.content(request.document,true);if(content.mime!=='application/pdf')throw new ReaderError('PROCESSING_FORMAT_UNSUPPORTED','此文档没有 PDF 文本层预览');return new Uint8Array(await readFile(content.path,{signal}));};
   const host:DocumentProcessingHost={document:structuredClone(record),targetLanguage:task.targetLanguage,pages:task.pages.slice(),inputBudgetBytes:budget,readSource,convertSource:async format=>convertProcessingOffice(await readSource(),extname(record.relativePath).toLowerCase(),format,signal),readResource:async name=>{const resource=await this.documents.resource(request.document,name);return{bytes:new Uint8Array(await readFile(resource.path,{signal})),mime:resource.mime};},readPdfPages:async()=>extractProcessingPdfPages(await readPdf(),task.pages,signal),zip:{decode:bytes=>boundedUnzip(bytes,{signal}),encode:entries=>zipSync(entries)},renderPdf:async blocks=>{const exported=await pdfExporter(this.workspaces).export({format:'pdf',name:'preview.pdf',blocks,sourceAnchors:[]},scope,signal);return exported.bytes;},combinePdf:async parts=>combineProcessingPdf(await readPdf(),parts,signal),generate:(raw,callSignal)=>{signal.throwIfAborted();if(raw.tools.length)throw new ReaderError('TOOL_SCOPE_DENIED','文档处理不执行模型工具',403);const {maxOutputTokens:_discard,...input}=raw,used=messageTokens(input.messages);if(used>budget)throw new ReaderError('CONTEXT_LIMIT','文档处理输入超过模型容量，请缩小处理范围');const request={...input,contextUsage:{usedTokens:used,limit:budget,estimated:true,capacitySource:modelLease.value.contextWindowSource??'application',reservedOutputTokens:0}};return modelLease.value.generate(request,AbortSignal.any([signal,callSignal]));},progress:progress=>{signal.throwIfAborted();if(!Number.isSafeInteger(progress.completed)||!Number.isSafeInteger(progress.total)||progress.completed<0||progress.total<progress.completed||typeof progress.label!=='string')throw new ReaderError('PROCESSING_RESULT_INVALID','处理进度无效');task.progress={...progress,label:progress.label.slice(0,200)};}};
   const result=await modelUsageScope.run({workspaceId:record.workspaceId,sessionId:input.sessionId,runId:id as RunId,epoch:entry.epoch},()=>processor.value.process(host,signal));signal.throwIfAborted();await this.repository.authorizeScope(scope);signal.throwIfAborted();if(!(result.bytes instanceof Uint8Array)||!result.bytes.length||result.bytes.length>maxOutput||typeof result.name!=='string'||result.name.length>MAX_FILENAME_LENGTH||result.name!==basename(result.name)||/[\\/:*?"<>|\u0000-\u001f]/.test(result.name)||extname(result.name).toLowerCase()!==result.extension.toLowerCase()||!/^\.[a-zA-Z0-9]{1,16}$/.test(result.extension)||!['text/markdown','text/plain','application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document'].includes(result.mime)||!Array.isArray(result.warnings)||result.warnings.some(warning=>typeof warning!=='string'))throw new ReaderError('PROCESSING_RESULT_INVALID','处理器没有返回可保存文件');
   entry.result={...result,bytes:result.bytes.slice()};task.preview={name:result.name,mime:result.mime,extension:result.extension,byteLength:result.bytes.length};const preview=result.previewText??(result.mime.startsWith('text/')?new TextDecoder().decode(result.bytes):'');task.previewText=preview.slice(0,120_000);task.warnings=result.warnings.map(warning=>warning.slice(0,1000));if(preview.length>120_000)task.warnings.push('界面仅预览前 120000 字符；保存文件包含完整译文。');task.status='ready';
  }finally{release();}}catch(error){entry.result=undefined;delete task.preview;delete task.previewText;task.status=signal.aborted?'cancelled':'failed';if(!signal.aborted){const code=(error as {code?:string})?.code;const exposed=error instanceof ReaderError?publicError(error):code?.startsWith('TRANSLATION_')?{code,message:(error as Error).message.slice(0,500)}:publicError(error);task.error={code:exposed.code,message:redactHostPaths(exposed.message).slice(0,500)};}}finally{entry.finishedAt=Date.now();processor.release();modelLease.release();this.pruneTasks();}});
  return structuredClone(task);
 }
 private async lookup(workspaceId:WorkspaceId,id:string,sessionId:SessionId,actor:Actor){const session=await this.authorize(workspaceId,sessionId,actor),entry=this.tasks.get(id);if(!entry||entry.task.document.workspaceId!==workspaceId||entry.task.sessionId!==sessionId||entry.actor.callerId!==actor.callerId||(session.epoch??0)!==entry.epoch)throw new ReaderError('PROCESSING_UNAVAILABLE','此调用者或会话中不存在该任务',404);await this.documents.get(entry.task.document);return entry;}
 async get(workspaceId:WorkspaceId,id:string,sessionId:SessionId,actor:Actor){return structuredClone((await this.lookup(workspaceId,id,sessionId,actor)).task);}
 async cancel(workspaceId:WorkspaceId,id:string,sessionId:SessionId,actor:Actor){const entry=await this.lookup(workspaceId,id,sessionId,actor);if(entry.savePromise||entry.task.status==='saved')throw new ReaderError('PROCESSING_ALREADY_SAVED','保存已经开始或完成，无法取消',409);entry.controller.abort();entry.result=undefined;delete entry.task.preview;delete entry.task.previewText;entry.task.status='cancelled';return structuredClone(entry.task);}
 async preview(workspaceId:WorkspaceId,id:string,sessionId:SessionId,actor:Actor){const entry=await this.lookup(workspaceId,id,sessionId,actor);if(!entry.result||!['ready','saved'].includes(entry.task.status))throw new ReaderError('PROCESSING_NOT_READY','处理尚未完成或已经取消',409);return{bytes:entry.result.bytes.slice(),mime:entry.result.mime,name:entry.result.name};}
 async save(workspaceId:WorkspaceId,id:string,sessionId:SessionId,actor:Actor,name?:string){const entry=await this.lookup(workspaceId,id,sessionId,actor);if(entry.task.artifact)return structuredClone(entry.task.artifact);if(entry.savePromise)return entry.savePromise;if(!entry.result||entry.task.status!=='ready'||entry.controller.signal.aborted)throw new ReaderError('PROCESSING_NOT_READY','只有完成的预览才能保存',409);const result=entry.result,outputName=resolveSaveFileName(name,result),scope:RunScope={workspaceId,sessionId,runId:('save-'+id) as RunId,actor:entry.actor,allowArtifactWrites:true,outputDirectory:entry.outputDirectory};entry.savePromise=(async()=>{const release=await this.repository.registerScope(scope);try{const artifact=await this.artifacts.create({format:'binary',name:outputName,mime:result.mime,bytes:result.bytes,blocks:[],sourceAnchors:entry.task.pages.map(page=>({...entry.task.document,location:{kind:'page' as const,page}}))},scope,entry.controller.signal);entry.task.artifact=artifact;entry.task.status='saved';return structuredClone(artifact);}finally{release();}})();try{return await entry.savePromise;}finally{entry.savePromise=undefined;}}
 async close(){this.closed=true;for(const entry of this.tasks.values())if(entry.task.status==='queued'||entry.task.status==='running')entry.controller.abort();await Promise.allSettled([...this.tasks.values()].flatMap(entry=>[entry.promise,...(entry.savePromise?[entry.savePromise]:[])]));this.tasks.clear();}
}
