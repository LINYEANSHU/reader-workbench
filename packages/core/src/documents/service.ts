import {readFile,writeFile,realpath,lstat} from 'node:fs/promises';
import {join,basename,dirname,extname,resolve,relative as pathRelative,isAbsolute} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {memorySearchScore} from '../../../contracts/src/document-memory.js';
import {setTimeout as delay} from 'node:timers/promises';
import type {WorkspaceService} from '../workspaces/service.js';
import {CapabilityRegistry} from '../plugins/registry.js';
import type {DocumentRef,DocumentRecord,DocumentPage,SearchHit,ParsedDocument,DocumentBlock,StoredDocument,SourceAnchor} from '../../../contracts/src/documents.js';
import type {WorkspaceId} from '../../../contracts/src/ids.js';
import {ReaderError} from '../../../contracts/src/errors.js';
import {snapshot,safeCacheDirectory,mimeFor} from './versions.js';
import {DocumentJobService} from './jobs.js';
import {DocumentIndex} from './index.js';
import {markdownAdapter} from './markdown.js';import {textAdapter} from './text.js';import {pdfAdapter,renderPdfPage,closePdfRenderCache,modelRender,renderPdfRegions} from './pdf.js';
import {officeAdapter} from './office.js';import {imageAdapter} from './image.js';import {binaryAdapter} from './binary.js';
import {isWithin} from '../workspaces/path-guard.js';
import {markdownResources} from './markdown-resources.js';import {resourceUri} from '../../../contracts/src/resource-uri.js';import {KeyedQueue} from '../runs/queue.js';
import {isSensitiveWorkspaceFile,isWorkspacePathIgnored} from '../knowledge/discovery.js';
type SavedDocument=StoredDocument;
export class DocumentService {
 onParsed?:(ref:DocumentRef)=>void;
 private pageRenders=new KeyedQueue();
 readonly registry:CapabilityRegistry;readonly jobs:DocumentJobService;
 private resourceRepairs=new KeyedQueue();
 constructor(readonly workspaces:WorkspaceService,registry?:CapabilityRegistry){
  this.registry=registry??new CapabilityRegistry();this.jobs=new DocumentJobService(workspaces);
  const builtins={markdown:markdownAdapter,text:textAdapter,pdf:pdfAdapter,office:officeAdapter,image:imageAdapter,binary:binaryAdapter};
  for(const [id,adapter]of Object.entries(builtins))if(!this.registry.list('*' as WorkspaceId,'document').includes('core.'+id))this.registry.register('*','document','core.'+id,adapter);
  if(!this.registry.list('*' as WorkspaceId,'viewer').includes('core.viewer'))this.registry.register('*','viewer','core.viewer',{describe:record=>{
   const extension=extname(record.relativePath).toLowerCase();
   return {kind:record.mime==='text/markdown'?'markdown':record.mime==='text/plain'?'text':record.mime==='application/pdf'||['.doc','.docx','.ppt','.pptx'].includes(extension)?'pdf':record.mime.startsWith('image/')?'image':'fallback'};
  }});
 }
 private key(ref:DocumentRef){return ref.documentId+':'+ref.version;}
 private async toStoredPath(workspaceId:WorkspaceId,filePath:string):Promise<string>{
  const internal=await this.workspaces.internalDirectory(workspaceId),resolved=resolve(filePath);
  return isWithin(internal,resolved)?pathRelative(internal,resolved).replaceAll('\\','/'):resolved;
 }
 private async resolveStoredPath(workspaceId:WorkspaceId,storedPath:string):Promise<string>{
  if(isAbsolute(storedPath))return resolve(storedPath);
  const internal=await this.workspaces.internalDirectory(workspaceId);
  return resolve(internal,storedPath);
 }
 private async relativizeParsed(workspaceId:WorkspaceId,parsed:ParsedDocument):Promise<ParsedDocument>{
  const pdfPath=parsed.pdfPath?await this.toStoredPath(workspaceId,parsed.pdfPath):undefined;
  const pages=await Promise.all(parsed.pages.map(async page=>page.imagePath?{...page,imagePath:await this.toStoredPath(workspaceId,page.imagePath)}:page));
  return {...parsed,pages,...(pdfPath!==undefined?{pdfPath}:{})};
 }
 private async assertDocumentAllowed(workspaceId:WorkspaceId,relativePath:string):Promise<void>{
  const workspace=await this.workspaces.get(workspaceId);
  if(isSensitiveWorkspaceFile(relativePath)||await isWorkspacePathIgnored(workspace.root,relativePath,false))throw new ReaderError('PATH_OUTSIDE_WORKSPACE','不能访问敏感文件或被 .readerignore 排除的路径',403);
 }
 private async saved(ref:DocumentRef,withParsed=true):Promise<SavedDocument>{
  const store=(await this.workspaces.storeFor(ref.workspaceId)).documents,saved=withParsed?await store.get(ref):await store.meta(ref);
  if(!saved||saved.record.workspaceId!==ref.workspaceId)throw new ReaderError('DOCUMENT_UNAVAILABLE','此工作区中不存在该文档版本',404);return saved;
 }
 // A ready version's parsed content never changes, but pre-reading and tools read it page by page; each read used to
 // parse the whole stored document again. The most recently used ones are kept (treat the returned value as read-only).
 // An entry is used only while its store instance has not saved that document since it was read.
 private parsedCache=new Map<string,{store:object;generation:number;parsed:ParsedDocument}>();private static readonly PARSED_CACHE_SIZE=8;
 private cacheKey(ref:DocumentRef){return ref.workspaceId+'/'+this.key(ref);}
 async open(workspaceId:WorkspaceId,relativePath:string,signal:AbortSignal):Promise<DocumentRecord>{
  await this.assertDocumentAllowed(workspaceId,relativePath);
  const input=await snapshot(this.workspaces,workspaceId,relativePath,signal);const store=await this.workspaces.storeFor(workspaceId);
  const previous=await store.documents.get(input),old=previous?.record.workspaceId===workspaceId?previous:null;
  if(old&&old.record.workspaceId===workspaceId&&old.record.parseState==='ready'){
   if(old.record.mime==='text/markdown'&&old.resourceVersion===1){
    const refreshed=await this.snapshotResources(input.workspaceId,relativePath,input.cacheDir,old.parsed?.pages[0]?.text??'',signal,{},true);
    if(JSON.stringify(refreshed)!==JSON.stringify(old.resources??{})){old.resources=refreshed;await store.documents.save(old);}
   }
   this.onParsed?.(input);return this.get(input);
  }
  if(old&&['queued','converting','indexing'].includes(old.record.parseState)){
   const job=await this.jobs.get(workspaceId,old.record.processingRunId);
   if(['queued','running'].includes(job.status))return old.record;
  }
  const record:DocumentRecord={...input,id:input.documentId,relativePath,mime:input.mime,viewer:{kind:'fallback'},parseState:'queued',pageCount:0,processingRunId:'' as DocumentRecord['processingRunId'],warnings:[]};
  // Persist public record explicitly; paths and cacheDir stay server-only.
  const {path:_path,cacheDir:_cacheDir,extension:_extension,...publicRecord}=record as DocumentRecord&{path?:string;cacheDir?:string;extension?:string};
  const viewerIds=this.registry.list(workspaceId,'viewer').sort(id=>id.startsWith('core.')?1:-1);
  publicRecord.viewer=this.registry.get(workspaceId,'viewer',viewerIds[0]!).describe(publicRecord);
  const saved:SavedDocument={record:publicRecord,path:await this.toStoredPath(workspaceId,input.path),cacheDir:await this.toStoredPath(workspaceId,input.cacheDir)};
  publicRecord.processingRunId=await this.jobs.enqueue(workspaceId,input.documentId,async jobSignal=>{
   this.parsedCache.delete(this.cacheKey(input));
   const office=['.doc','.docx','.ppt','.pptx'].includes(input.extension);
   publicRecord.parseState=office?'converting':'indexing';await store.documents.save(saved);
   const ids=this.registry.list(workspaceId,'document').sort((a,b)=>(a==='core.binary'?2:a.startsWith('core.')?1:0)-(b==='core.binary'?2:b.startsWith('core.')?1:0));
   const adapterId=ids.find(id=>this.registry.get(workspaceId,'document',id).supports(input.mime,input.extension));
   if(!adapterId)throw new ReaderError('DOCUMENT_ADAPTER_UNAVAILABLE','没有可用解析器');
   const lease=this.registry.acquire(workspaceId,'document',adapterId);
   try{
    const parsed=await lease.value.parse(input,jobSignal);jobSignal.throwIfAborted();
    saved.parsed=await this.relativizeParsed(workspaceId,parsed);
    publicRecord.pageCount=saved.parsed.pages.length;publicRecord.warnings=saved.parsed.warnings;
    if(input.mime==='text/markdown'){saved.resources=await this.snapshotResources(input.workspaceId,relativePath,input.cacheDir,saved.parsed.pages[0]?.text??'',jobSignal);saved.resourceVersion=1;}
    await new DocumentIndex(store).replace(input,saved.parsed.blocks);publicRecord.parseState='ready';
   }catch(error){publicRecord.parseState=jobSignal.aborted?'cancelled':'failed';throw error;}
   finally{lease.release();await store.documents.save(saved);if(publicRecord.parseState==='ready')this.onParsed?.(input);}
  },signal);
  await store.documents.save(saved);this.workspaces.onLifecycle?.({workspaceId,kind:'document.opened',data:{documentId:input.documentId,version:input.version}});return structuredClone(publicRecord);
 }
 private async snapshotResources(workspaceId:WorkspaceId,relativePath:string,cacheDir:string,text:string,signal:AbortSignal,previous:SavedDocument['resources']={},refresh=false){
  const workspace=await this.workspaces.get(workspaceId);
  const resources:Record<string,{path:string;mime:string}>=refresh?{}:Object.fromEntries(Object.entries(previous).map(([name,resource])=>[resourceUri(name),resource]));
  for(const name of markdownResources(text)){
   if(!refresh&&resources[name])continue;
   const cleanName=name.replace(/[?#].*$/,'');
   if(!cleanName||/^[a-z][a-z0-9+.-]*:/i.test(cleanName)||cleanName.startsWith('/'))continue;
   try{
    const relative=join(dirname(relativePath),decodeURIComponent(cleanName));
    const path=await this.workspaces.resolvePath(workspaceId,relative,'read');
    const workspaceRelative=pathRelative(workspace.root,path).replaceAll('\\','/');
    if(isSensitiveWorkspaceFile(workspaceRelative)||await isWorkspacePathIgnored(workspace.root,workspaceRelative,false))continue;
    const mime=mimeFor(path);if(!['image/png','image/jpeg','image/webp'].includes(mime))continue;
    const bytes=await readFile(path,{signal});if(bytes.length>12*1024*1024)continue;
    const hash=createHash('sha256').update(bytes).digest('hex');const destination=join(cacheDir,'asset-'+hash+extname(path));await writeFile(destination,bytes,{flag:'wx'}).catch(error=>{if(error.code!=='EEXIST')throw error;});
    resources[name]={path:await this.toStoredPath(workspaceId,destination),mime};
   }catch{}
  }
  return resources;
 }
 async import(workspaceId:WorkspaceId,name:string,bytes:Uint8Array,signal:AbortSignal):Promise<DocumentRecord>{
  if(name!==basename(name)||/[\\/:*?"<>|\u0000-\u001f]/.test(name)||!name||name==='.'||name==='..'||/[. ]$/.test(name)||/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))throw new ReaderError('INVALID_FILENAME','文件名无效');
  signal.throwIfAborted();const workspace=await this.workspaces.get(workspaceId);
  const imports=join(workspace.root,'imports');const guarded=await this.workspaces.resolvePath(workspaceId,'imports','create');
  if(guarded!==imports)throw new ReaderError('PATH_OUTSIDE_WORKSPACE','导入目录路径异常');
  const {mkdir}=await import('node:fs/promises');await mkdir(imports,{recursive:true});
  const relative='imports/'+randomUUID()+'-'+name;const path=await this.workspaces.resolvePath(workspaceId,relative,'create');
  await writeFile(path,bytes,{flag:'wx',signal});return this.open(workspaceId,relative,signal);
 }
 async get(ref:DocumentRef):Promise<DocumentRecord>{
  let saved=await this.saved(ref,false);
  if(saved.record.parseState==='ready'&&saved.record.mime==='text/markdown'&&saved.resourceVersion!==1){await this.resourceRepairs.enqueue(ref.workspaceId+':'+this.key(ref),async()=>{const current=await this.saved(ref);if(current.resourceVersion===1)return;const previous=current.resources??{},repaired=await this.snapshotResources(ref.workspaceId,current.record.relativePath,await safeCacheDirectory(this.workspaces,ref.workspaceId,['cache',ref.documentId,ref.version]),current.parsed?.pages[0]?.text??'',new AbortController().signal,previous);if(Object.keys(repaired).length>Object.keys(previous).length)current.record.warnings.push('旧版未快照的图片已补充为修复时的本地版本；原有图片快照已保留。');current.resources=repaired;current.resourceVersion=1;await(await this.workspaces.storeFor(ref.workspaceId)).documents.save(current);});saved=await this.saved(ref,false);}
  if(['queued','converting','indexing'].includes(saved.record.parseState)){
   const job=await this.jobs.get(ref.workspaceId,saved.record.processingRunId);
   // Saving rewrites the whole stored document, so it starts from the full record, parsed content included.
   if(job.status==='failed'||job.status==='cancelled'){const full=await this.saved(ref);full.record.parseState=job.status;await(await this.workspaces.storeFor(ref.workspaceId)).documents.save(full);saved=full;}
  }
  return saved.record;
 }
 async waitReady(ref:DocumentRef,signal:AbortSignal):Promise<DocumentRecord>{
  for(;;){signal.throwIfAborted();const record=await this.get(ref);
   if(record.parseState==='ready')return record;
   if(record.parseState==='failed'||record.parseState==='cancelled'){const job=await this.jobs.get(ref.workspaceId,record.processingRunId);throw new ReaderError(job.error?.code??'DOCUMENT_PARSE_FAILED',job.error?.message??'文档解析失败');}
   await delay(20,undefined,{signal});
  }
 }
 async parsed(ref:DocumentRef):Promise<ParsedDocument>{
  const store=await this.workspaces.storeFor(ref.workspaceId),key=this.cacheKey(ref),cached=this.parsedCache.get(key),generation=await store.documents.generation(ref);
  if(cached&&cached.store===store&&cached.generation===generation){this.parsedCache.delete(key);this.parsedCache.set(key,cached);return cached.parsed;}
  const saved=await this.saved(ref);if(!saved.parsed||saved.record.parseState!=='ready')throw new ReaderError('DOCUMENT_NOT_READY','文档仍在处理或处理失败',409);
  this.parsedCache.set(key,{store,generation,parsed:saved.parsed});for(const old of this.parsedCache.keys()){if(this.parsedCache.size<=DocumentService.PARSED_CACHE_SIZE)break;this.parsedCache.delete(old);}
  return saved.parsed;
 }
 async readPage(ref:DocumentRef,page:number,signal:AbortSignal=new AbortController().signal):Promise<DocumentPage>{return this.pageRenders.enqueue(ref.workspaceId+'/'+this.key(ref),async()=>{
  signal.throwIfAborted();
  const parsed=await this.parsed(ref),stored=parsed.pages.find(item=>item.page===page);
  if(!stored)throw new ReaderError('PAGE_UNAVAILABLE','页码不存在',404);
  const {imagePath,...result}=stored;
  // Stored paths are untrusted state: verify them against this document version before any file I/O,
  // and derive the render cache from the workspace instead of the saved cacheDir.
  if(imagePath){const image=await this.authorizedFile(ref,imagePath).catch(error=>{if((error as NodeJS.ErrnoException).code==='ENOENT'&&parsed.pdfPath)return undefined;throw error;});if(image)return {...result,imagePath:image};}
  // The rendered file itself marks the page as rendered; rewriting the whole parsed document per page made a full read O(pages²).
  if(parsed.pdfPath){const source=await this.authorizedFile(ref,parsed.pdfPath),cacheDir=await safeCacheDirectory(this.workspaces,ref.workspaceId,['cache',ref.documentId,ref.version]),rendered=await renderPdfPage(source,page,cacheDir,signal);signal.throwIfAborted();return {...result,imagePath:rendered};}
  return result;
 });}
 /** PNG crops of the formula regions of a page that is otherwise read as text; empty when the page has none. */
 async formulaImages(ref:DocumentRef,page:number,signal:AbortSignal):Promise<Array<{mime:string;bytes:Buffer;region:[number,number,number,number]}>>{
  const parsed=await this.parsed(ref),regions=parsed.pages.find(item=>item.page===page)?.profile?.formulaRegions;if(!regions?.length||!parsed.pdfPath)return [];
  const source=await this.authorizedFile(ref,parsed.pdfPath),cacheDir=await safeCacheDirectory(this.workspaces,ref.workspaceId,['cache',ref.documentId,ref.version]);
  const files=await this.pageRenders.enqueue(ref.workspaceId+'/'+this.key(ref),()=>renderPdfRegions(source,page,regions,cacheDir,signal));
  return Promise.all(files.map(async(file,index)=>({mime:'image/png',bytes:await readFile(file,{signal}),region:regions[index]!})));
 }
 /** A page image for a model: rendered pages through modelRender (JPEG when smaller), image documents unchanged. */
 async modelImage(ref:DocumentRef,page:number,signal:AbortSignal):Promise<{mime:string;bytes:Buffer;anchors:SourceAnchor[]}|undefined>{
  const result=await this.readPage(ref,page,signal);if(!result.imagePath)return undefined;
  const record=await this.get(ref),file=await this.authorizedFile(ref,result.imagePath);
  if(record.viewer.kind==='image')return{mime:record.mime,bytes:await readFile(file,{signal}),anchors:result.anchors};
  const jpeg=await modelRender(file,signal);return jpeg?{mime:'image/jpeg',bytes:jpeg,anchors:result.anchors}:{mime:'image/png',bytes:await readFile(file,{signal}),anchors:result.anchors};
 }
 async readBlock(ref:DocumentRef,id:string):Promise<DocumentBlock>{const block=(await this.parsed(ref)).blocks.find(item=>item.id===id);if(!block)throw new ReaderError('BLOCK_UNAVAILABLE','文档块不存在',404);return block;}
 async search(ref:DocumentRef,query:string,limit:number,pages?:readonly number[]):Promise<SearchHit[]>{const parsed=await this.parsed(ref);if(!query.trim()||query.length>1000)return [];const maximum=Math.max(1,Math.min(limit||20,100));if(pages){const allowed=new Set(pages),blocks=new Set(parsed.pages.filter(page=>allowed.has(page.page)).flatMap(page=>page.anchors.flatMap(anchor=>anchor.location.kind==='block'?[anchor.location.blockId]:[])));return parsed.blocks.filter(block=>block.anchor.location.kind==='page'?allowed.has(block.anchor.location.page):blocks.has(block.id)).map(block=>({text:block.text,anchor:block.anchor,score:memorySearchScore(block.text,query)})).filter(hit=>hit.score>0).sort((a,b)=>b.score-a.score).slice(0,maximum);}return new DocumentIndex(await this.workspaces.storeFor(ref.workspaceId)).search(ref,query,maximum);}
 async list(workspaceId:WorkspaceId):Promise<DocumentRecord[]>{return(await(await this.workspaces.storeFor(workspaceId)).documents.list()).map(saved=>saved.record);}
 async authorizedFile(ref:DocumentRef,path:string):Promise<string>{
  await this.saved(ref);
  if(typeof path!=='string'||!path)throw new ReaderError('PATH_OUTSIDE_WORKSPACE','缓存文件不能越过该文档版本',403);
  const directory=await safeCacheDirectory(this.workspaces,ref.workspaceId,['cache',ref.documentId,ref.version]);
  const candidate=await this.resolveStoredPath(ref.workspaceId,path);
  if(!isWithin(directory,candidate))throw new ReaderError('PATH_OUTSIDE_WORKSPACE','缓存文件不能越过该文档版本',403);
  const actual=await realpath(candidate);if(!isWithin(directory,actual)||actual!==candidate)throw new ReaderError('PATH_OUTSIDE_WORKSPACE','缓存文件不能越过该文档版本',403);
  return actual;
 }
 async content(ref:DocumentRef,preview=false):Promise<{path:string;mime:string}>{
  const saved=await this.saved(ref);
  if(preview&&saved.record.viewer.kind==='pdf'&&saved.record.mime!=='application/pdf'&&!saved.parsed?.pdfPath)throw new ReaderError('DOCUMENT_NOT_READY','Office 转换尚未完成或转换器不可用',409);
  const path=preview?saved.parsed?.pdfPath??saved.path:saved.path;
  return {path:await this.authorizedFile(ref,path),mime:preview&&saved.parsed?.pdfPath?'application/pdf':saved.record.mime};
 }
 async resource(ref:DocumentRef,name:string){
  await this.get(ref);
  const savedResources=(await this.saved(ref)).resources;
  const key=resourceUri(name),stripped=resourceUri(name.replace(/[?#].*$/,''));
  const resource=savedResources?.[key]??(stripped!==key?savedResources?.[stripped]:undefined);
  if(!resource)throw new ReaderError('RESOURCE_UNAVAILABLE','引用资源不存在或未授权',404);
  return {...resource,path:await this.authorizedFile(ref,resource.path)};
 }
 async close(){await this.jobs.close();closePdfRenderCache();}
}
