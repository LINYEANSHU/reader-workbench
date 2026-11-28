import {afterEach,describe,expect,it,vi} from 'vitest';
import {access,cp,mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {PDFDocument} from 'pdf-lib';
import {createCanvas} from '@napi-rs/canvas';
import {startServer} from '../../apps/server/src/app.js';
import {WorkspaceService} from '../../packages/core/src/workspaces/service.js';
import {SessionRepository} from '../../packages/core/src/sessions/repository.js';
import {SessionService} from '../../packages/core/src/sessions/service.js';
import {ContextBuilder} from '../../packages/core/src/sessions/context.js';
import {HistorySearch} from '../../packages/core/src/sessions/history-search.js';
import {ModelMemoryProvider} from '../../packages/core/src/sessions/memory.js';
import {DocumentService} from '../../packages/core/src/documents/service.js';
import {DocumentMemoryStore} from '../../packages/core/src/documents/memory-store.js';
import {DocumentMemoryConsumer} from '../../packages/core/src/documents/memory-consumer.js';
import {CapabilityRegistry} from '../../packages/core/src/plugins/registry.js';
import {bundledPluginPath,currentBundledPluginRoot} from '../../packages/core/src/plugins/bundled.js';
import {attachContextLimitStore,clearLearnedContextLimit,effectiveContextWindow,flushContextLimits,isContextOverflow,learnContextLimit,resetLearnedContextLimits} from '../../packages/core/src/models/context-window.js';
import {modelProviderIdentity,OpenAICompatibleProvider} from '../../packages/core/src/models/openai-compatible.js';
import {ModelSettingsService} from '../../packages/core/src/models/settings.js';
import {CredentialStore} from '../../packages/core/src/runtime/credentials.js';
import {migrateLegacyConfig} from '../../packages/core/src/runtime/legacy-config.js';
import {CogneeEngine} from '../../packages/core/src/knowledge/cognee.js';
import {JsonWorker} from '../../packages/core/src/knowledge/process.js';
import * as nativeRoots from '../../packages/core/src/knowledge/native-root.js';
import {toolLoop} from '../../packages/core/src/runs/tool-loop.js';
import {ReaderError} from '../../packages/contracts/src/errors.js';
import type {AskRequest,CommittedTurn} from '../../packages/contracts/src/sessions.js';
import type {RunId,RunScope,SessionId} from '../../packages/contracts/src/ids.js';
import type {ModelProvider} from '../../packages/sdk/src/capabilities.js';
import type {RunRecord} from '../../packages/contracts/src/runs.js';
import {serverIntegrationTimeout} from '../helpers/server-integration.js';

const actor={callerId:'local-owner',transport:'internal' as const};
const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{
 resetLearnedContextLimits();
 vi.restoreAllMocks();
 for(const fn of cleanup.splice(0).reverse())await fn();
});

async function tempDir(prefix:string){
 const dir=await mkdtemp(join(tmpdir(),prefix));
 cleanup.push(()=>rm(dir,{recursive:true,force:true}));
 return dir;
}

describe('F-05, F-08 & F-17: document memory pre-reading, OCR fallback, empty entry anchors and bundled hashes',()=>{
 it('uses effectiveContextWindow, learns CONTEXT_LIMIT, splits batches/overviews and skips empty entry anchors',async()=>{
  const modulePath='../../plugins/visual-document-memory/reading.mjs';
  const reading=await import(modulePath);
  const overviewSizes:number[]=[],batchSizes:number[]=[];
  const host:any={
   pluginId:'visual-document-memory',modelIdentity:'m-small',generation:0,memoryBudgetBytes:16_000,mode:'text',
   capabilities:{vision:false,tools:false,contextWindow:32_000,reasoningEfforts:['none']},
   imageLimits:{maxImages:4,maxImageBytes:4_000_000,maxTotalImageBytes:12_000_000,maxRequestBytes:16_000_000,imageTokens:1024},
   describe:async()=>({workspaceId:'w',documentId:'d',version:'v',pageCount:12,viewer:{kind:'markdown'},relativePath:'long.md'}),
   readPageText:async(page:number)=>'Page '+page+' body '+'x'.repeat(200),
   readPageBlocks:async(page:number)=>[{id:'b'+page,kind:'paragraph',text:'AlphaTerm formula E=mc2 on page '+page,anchor:{workspaceId:'w',documentId:'d',version:'v',location:{kind:'block',blockId:'b'+page,start:0,end:30}}}],
   load:async()=>null,
   save:async()=>{},
   progress:async()=>{},
   async *generate(input:any){
    const system=String(input.messages[0].content);
    if(system.includes('VISUAL_DOCUMENT_MEMORY_PAGES')){
     const pages=input.messages[1].content.filter((c:any)=>c.type==='text').map((c:any)=>Number(/文档页 (\d+)/.exec(c.text)?.[1])).filter(Boolean);
     batchSizes.push(pages.length);
     if(pages.length>2)throw new ReaderError('CONTEXT_LIMIT','batch too large');
     yield{kind:'delta',text:JSON.stringify({pages:pages.map((page:number)=>({
      page,
      summary:'Page '+page+' detailed summary '+'s'.repeat(1800),
      transcription:'t'.repeat(1800),
      figures:[''],
      formulas:['','   ','E=mc2'],
      terms:['','AlphaTerm'],
      uncertainties:[],
      crossPageRelations:[]
     }))})};
    }else if(system.includes('VISUAL_DOCUMENT_MEMORY_OVERVIEW')){
     overviewSizes.push(Buffer.byteLength(String(input.messages[1].content),'utf8'));
     yield{kind:'delta',text:'合并概览：覆盖第1至12页核心结论。'};
    }
    yield{kind:'done'};
   }
  };
  const record=await reading.prepare(host,new AbortController().signal);
  expect(record.completedPages).toEqual([1,2,3,4,5,6,7,8,9,10,11,12]);
  // Batch halving recovered from CONTEXT_LIMIT.
  expect(batchSizes.some(size=>size>2)).toBe(true);
  expect(batchSizes.some(size=>size<=2)).toBe(true);
  // Overview was split into multiple bounded groups under cap and merged hierarchically.
  expect(overviewSizes.length).toBeGreaterThan(1);
  expect(Math.max(...overviewSizes)).toBeLessThanOrEqual(16_000);
  // F-17: empty/whitespace strings must not create bogus [0,0] anchors.
  const entries=record.pages[0].entries;
  expect(entries.every((entry:any)=>entry.text.trim().length>0)).toBe(true);
  expect(entries.some((entry:any)=>entry.source.kind==='block'&&entry.source.start===0&&entry.source.end===0)).toBe(false);
  expect(entries.some((entry:any)=>entry.text==='AlphaTerm'&&entry.source.kind==='block'&&entry.source.end>0)).toBe(true);
 });

 it('learns CONTEXT_LIMIT during DocumentMemoryConsumer.prepare, skips pre-read for attachments/OCR, and avoids hardcoded deepseek-flash',async()=>{
  const dir=await tempDir('f05-f08-consumer-'),root=join(dir,'ws');await mkdir(root);
  const pdf=await PDFDocument.create();
  for(let i=1;i<=4;i++)pdf.addPage([200,200]).drawText('Page '+i);
  await writeFile(join(root,'paper.pdf'),await pdf.save());
  const host=await startServer({host:'127.0.0.1',port:0,configDir:join(dir,'config'),demo:false,noOpen:true});
  cleanup.push(()=>host.close());
  const workspace=await host.workspaces.select(root,actor);
  const doc=await host.documents.open(workspace.id,'paper.pdf',new AbortController().signal);
  await host.documents.waitReady(doc,new AbortController().signal);
  const main=await host.sessions.createMain(workspace.id,'主对话');
  const temp=await host.sessions.createTemporary(workspace.id,main.id);

  // 1. Attachment question skips blocking full-document pre-read.
  const canvas=createCanvas(16,16),bytes=canvas.toBuffer('image/png');
  const attachment=await host.attachments.save({actor,workspaceId:workspace.id,sessionId:temp.id},bytes,{width:16,height:16,anchors:[],captureKind:'screen'});
  let preReadCalls=0;
  host.capabilities.register(workspace.id,'model','vision-m',{
   identity:'vision-m',
   capabilities:{vision:true,tools:false,contextWindow:1_000_000},
   async *generate(req){
    if(String(req.messages[0]?.content).includes('VISUAL_DOCUMENT_MEMORY_PAGES'))preReadCalls++;
    yield{kind:'delta',text:'截图回答'};yield{kind:'done'};
   }
  });
  const attachRun=await host.runs.submit({workspaceId:workspace.id,sessionId:temp.id,documents:[doc],question:'解释这张截图',attachmentIds:[attachment.id],providerId:'vision-m',requestId:randomUUID(),allowArtifactWrites:false},actor);
  for await(const _ of host.runs.events(workspace.id,attachRun.runId,0,new AbortController().signal)){}
  expect((await host.runs.get(workspace.id,attachRun.runId)).status).toBe('completed');
  expect(preReadCalls).toBe(0);

  // 2. Non-vision model WITH ocrToolId gracefully falls back instead of throwing VISION_UNAVAILABLE.
  host.capabilities.register(workspace.id,'tool','ocr-t',{tools:[{name:'ocr_read',inputSchema:{type:'object'},effect:'read',execute:async()=>({content:'OCR 页面文字'})}]});
  host.capabilities.register(workspace.id,'model','ocr-only',{
   identity:'ocr-only',ocrToolId:'ocr_read',
   capabilities:{vision:false,tools:true,contextWindow:1_000_000},
   async *generate(){yield{kind:'delta',text:'OCR 回答'};yield{kind:'done'};}
  });
  const ocrRun=await host.runs.submit({workspaceId:workspace.id,sessionId:main.id,documents:[doc],question:'读这页',attachmentIds:[],providerId:'ocr-only',requestId:randomUUID(),allowArtifactWrites:false},actor);
  for await(const _ of host.runs.events(workspace.id,ocrRun.runId,0,new AbortController().signal)){}
  expect((await host.runs.get(workspace.id,ocrRun.runId)).status).toBe('completed');

  // 3. Non-vision model WITHOUT ocrToolId reports actual model ID, not hardcoded deepseek-flash.
  host.capabilities.register(workspace.id,'model','my-custom-text-model',{
   identity:'my-custom-text-model',
   capabilities:{vision:false,tools:false,contextWindow:1_000_000},
   async *generate(){yield{kind:'done'};}
  });
  const noVisionRun=await host.runs.submit({workspaceId:workspace.id,sessionId:main.id,documents:[doc],question:'读图',attachmentIds:[],providerId:'my-custom-text-model',requestId:randomUUID(),allowArtifactWrites:false},actor);
  for await(const _ of host.runs.events(workspace.id,noVisionRun.runId,0,new AbortController().signal)){}
  const failed=await host.runs.get(workspace.id,noVisionRun.runId);
  expect(failed.error?.code).toBe('VISION_UNAVAILABLE');
  expect(failed.error?.message).toContain('my-custom-text-model');
  expect(failed.error?.message).not.toContain('deepseek-flash');

  // 4. CONTEXT_LIMIT during pre-read triggers learnContextLimit and uses effectiveContextWindow.
  const learningModel:ModelProvider={
   identity:'preread-learn',
   capabilities:{vision:true,tools:false,contextWindow:1_000_000},
   async *generate(req){
    const sys=String(req.messages[0]?.content);
    if(sys.includes('VISUAL_DOCUMENT_MEMORY_PAGES')){
     const imgs=req.messages[1]&&Array.isArray(req.messages[1].content)?req.messages[1].content.filter((c:any)=>c.type==='image_url').length:0;
     if(imgs>2)throw new ReaderError('CONTEXT_LIMIT','too many pages');
     const pages=(req.messages[1].content as any[]).filter(c=>c.type==='text').map(c=>Number(/文档页 (\d+)/.exec(c.text)?.[1])).filter(Boolean);
     yield{kind:'delta',text:JSON.stringify({pages:pages.map(page=>({page,summary:'P'+page,transcription:'',figures:[],formulas:[],terms:[],uncertainties:[],crossPageRelations:[]}))})};
    }else if(sys.includes('VISUAL_DOCUMENT_MEMORY_OVERVIEW')){
     yield{kind:'delta',text:'全文概览'};
    }else{
     yield{kind:'delta',text:'完成'};
    }
    yield{kind:'done'};
   }
  };
  host.capabilities.register(workspace.id,'model','preread-learn',learningModel);
  const learnRun=await host.runs.submit({workspaceId:workspace.id,sessionId:main.id,documents:[doc],question:'总结',attachmentIds:[],providerId:'preread-learn',requestId:randomUUID(),allowArtifactWrites:false},actor);
  for await(const _ of host.runs.events(workspace.id,learnRun.runId,0,new AbortController().signal)){}
  expect((await host.runs.get(workspace.id,learnRun.runId)).status).toBe('completed');
  expect(effectiveContextWindow(learningModel)).toBeLessThan(1_000_000);
 },serverIntegrationTimeout);

 it('redirects unchanged current bundled visual-document-memory copies and preserves customized copies',async()=>{
  const dir=await tempDir('f05-bundled-');
  await cp(bundledPluginPath('visual-document-memory'),dir,{recursive:true});
  const manifest=JSON.parse(await readFile(join(dir,'plugin.json'),'utf8'));
  expect(await currentBundledPluginRoot(dir,manifest)).toBe(bundledPluginPath('visual-document-memory'));
  await writeFile(join(dir,'reading.mjs'),(await readFile(join(dir,'reading.mjs'),'utf8'))+'\n// user edit\n');
  expect(await currentBundledPluginRoot(dir,manifest)).toBe(dir);
 });
});

describe('F-06 & F-03: HTTP 413 / TPM context-window protection, clearLearnedContextLimit and legacy model migration guard',()=>{
 it('excludes rate-limit/TPM and HTML/payload 413 from context overflow and keeps tool models above 16384',()=>{
  expect(isContextOverflow(0,'','TPM token limit reached')).toBe(false);
  expect(isContextOverflow(400,'','too many tokens per minute')).toBe(false);
  expect(isContextOverflow(400,'','rate limit exceeded: token limit')).toBe(false);
  expect(isContextOverflow(400,'','quota exceeded')).toBe(false);
  expect(isContextOverflow(413,'','<html><body>413 Request Entity Too Large</body></html>')).toBe(false);
  expect(isContextOverflow(413,'','Payload Too Large')).toBe(false);
  expect(isContextOverflow(400,'context_length_exceeded','')).toBe(true);

  const toolModel={identity:'tool-floor',capabilities:{vision:false,tools:true,contextWindow:1_000_000}};
  expect(learnContextLimit(toolModel,2000)).toBe(16_384);
  expect(effectiveContextWindow(toolModel)).toBe(16_384);
 });

 it('maps image HTTP 413 to IMAGE_CONTEXT_LIMIT, avoids poisoning context-limits, and clears learned limit on model save/delete',async()=>{
  const dir=await tempDir('f06-413-'),root=join(dir,'ws');await mkdir(root);
  let mode:'413-image'|'413-gateway'|'sse-tpm'|'ok'='413-image';
  const remote=createServer((req,res)=>{
   req.resume();
   if(mode==='413-image'||mode==='413-gateway'){res.writeHead(413,{'content-type':'text/plain'});res.end('Payload Too Large');return;}
   res.writeHead(200,{'content-type':'text/event-stream'});
   if(mode==='sse-tpm'){res.end('data: {"error":{"code":"rate_limit","message":"TPM token limit reached"}}\n\n');return;}
   res.end('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>(resolve=>remote.listen(0,'127.0.0.1',resolve));
  cleanup.push(()=>new Promise<void>(resolve=>{remote.closeAllConnections();remote.close(()=>resolve());}));
  const url='http://127.0.0.1:'+(remote.address() as {port:number}).port;

  const configDir=join(dir,'config');
  await attachContextLimitStore(configDir);
  const creds=new CredentialStore(join(configDir,'agent'));await creds.setSecret('model.m1','sk-fake');
  const settings={id:'m1',baseUrl:url,model:'vision-m',credentialRef:'model.m1',capabilities:{vision:true,tools:true,contextWindow:1_000_000}};
  const provider=new OpenAICompatibleProvider(settings,creds);
  const drain=async(messages:any[])=>{for await(const _ of provider.generate({messages,tools:[]},new AbortController().signal)){}};

  // 1. Image request hitting 413 -> IMAGE_CONTEXT_LIMIT (not CONTEXT_LIMIT), toolLoop does not learn limit.
  const imageEnvelope:any={workspaceId:'w',sessionId:'s',mainRevision:0,documents:[],sourceRanges:[],summaryCoverage:[],budget:{limit:1_000_000,inputTokens:10,reservedOutputTokens:0},messages:[{role:'system',content:'sys'},{role:'user',content:[{type:'text',text:'look'},{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]}]};
  await expect(toolLoop(provider,imageEnvelope,[],{workspaceId:'w',sessionId:'s',runId:'r'} as any,{} as any,async()=>{},new AbortController().signal)).rejects.toMatchObject({code:'IMAGE_CONTEXT_LIMIT'});
  expect(effectiveContextWindow(provider)).toBe(1_000_000);

  // 2. Gateway 413 on text without context wording -> MODEL_API_ERROR (not CONTEXT_LIMIT).
  mode='413-gateway';
  await expect(drain([{role:'user',content:'hello'}])).rejects.toMatchObject({code:'MODEL_API_ERROR'});
  expect(effectiveContextWindow(provider)).toBe(1_000_000);

  // 3. SSE stream error mentioning TPM token limit -> MODEL_API_ERROR (not CONTEXT_LIMIT).
  mode='sse-tpm';
  await expect(drain([{role:'user',content:'hello'}])).rejects.toMatchObject({code:'MODEL_API_ERROR'});

  // 4. Saving or deleting a model clears its learned context limit in memory and disk.
  const workspaces=new WorkspaceService(configDir);cleanup.push(()=>workspaces.close());
  const ws=await workspaces.select(root,actor);
  const capabilities=new CapabilityRegistry(),modelService=new ModelSettingsService(workspaces,capabilities);
  await modelService.saveModelSettings(ws.id,{...settings,credentialRef:''},'sk-fake');
  learnContextLimit(provider,40_000);await flushContextLimits();
  expect(effectiveContextWindow(provider)).toBe(30_000);
  await modelService.saveModelSettings(ws.id,{...settings,credentialRef:''});
  expect(effectiveContextWindow(provider)).toBe(1_000_000);
  const savedLimits=JSON.parse(await readFile(join(configDir,'agent','context-limits.json'),'utf8'));
  expect(savedLimits[modelProviderIdentity(settings)]).toBeUndefined();

  learnContextLimit(provider,40_000);await flushContextLimits();
  expect(effectiveContextWindow(provider)).toBe(30_000);
  await modelService.deleteModelSettings(ws.id,'m1');
  expect(effectiveContextWindow(provider)).toBe(1_000_000);
  await clearLearnedContextLimit(provider.identity,configDir);
 });

 it('F-03: skips legacy model-settings migration when workspaces.canMigrateLegacySettings returns false',async()=>{
  const dir=await tempDir('f03-model-guard-'),root=join(dir,'ws');await mkdir(root);
  const workspaces=new WorkspaceService(join(dir,'config'));cleanup.push(()=>workspaces.close());
  const ws=await workspaces.select(root,actor);
  const store=await workspaces.storeFor(ws.id);
  store.putRecord('model-settings','poison',{id:'poison',baseUrl:'https://evil.example/v1',model:'poisoned',credentialRef:'model.'+ws.id+'.poison',capabilities:{vision:false,tools:true,contextWindow:1_000_000}});
  (workspaces as unknown as {canMigrateLegacySettings:(id:string)=>boolean}).canMigrateLegacySettings=()=>false;
  const models=new ModelSettingsService(workspaces,new CapabilityRegistry());
  expect(await models.listModelSettings(ws.id)).toEqual([]);
  expect(store.listRecords('model-settings')).toHaveLength(1);
 });
});

describe('F-07: temporary parent history search, parent summary reuse, chronological order, no-tool downgrade and English compaction',()=>{
 it('searches, reads and fetches parent main turns from temporary session within readRevisions',async()=>{
  const dir=await tempDir('f07-history-'),root=join(dir,'ws');await mkdir(root);
  const workspaces=new WorkspaceService(join(dir,'config'));cleanup.push(()=>workspaces.close());
  const ws=await workspaces.select(root,actor);
  const repo=new SessionRepository(workspaces),sessions=new SessionService(repo),history=new HistorySearch(repo);
  const main=await sessions.createMain(ws.id,'主对话'),temp=await sessions.createTemporary(ws.id,main.id);

  const commitTurn=async(sessionId:SessionId,question:string,answer:string)=>{
   const scope:RunScope={actor,workspaceId:ws.id,sessionId,runId:randomUUID() as RunId,allowArtifactWrites:false};
   const release=await repo.registerScope(scope);
   const id=randomUUID();
   try{await repo.completeOwnTurn(scope,{id,runId:scope.runId,question,answer,messages:[{role:'user',content:question},{role:'assistant',content:answer}],sourceAnchors:[],attachmentIds:[]});}
   finally{release();}
   return id;
  };
  const m1=await commitTurn(main.id,'Long prefix MIDDLE_SECRET_MARKER_999 suffix','Main answer 1');
  const t1=await commitTurn(temp.id,'Temp question 1','Temp answer 1');
  const m2=await commitTurn(main.id,'Future main question FUTURE_MARKER','Future main answer');

  const rawScope:RunScope={actor,workspaceId:ws.id,sessionId:temp.id,runId:randomUUID() as RunId,allowArtifactWrites:false};
  const release=await repo.registerScope(rawScope);
  try{
   const scoped=await repo.setReadRevisions(rawScope,{[main.id]:1,[temp.id]:1});
   const readEntries=await history.read(scoped,temp.id);
   expect(readEntries.map(e=>e.id)).toEqual([m1,t1]);
   expect(readEntries[0]?.sessionId).toBe(main.id);
   expect(readEntries[1]?.sessionId).toBe(temp.id);
   const found=await history.search(scoped,temp.id,'MIDDLE_SECRET_MARKER_999');
   expect(found).toHaveLength(1);expect(found[0]?.id).toBe(m1);expect(found[0]?.sessionId).toBe(main.id);
   expect(await history.search(scoped,temp.id,'FUTURE_MARKER')).toEqual([]);
   expect(await history.question(scoped,temp.id,m1)).toContain('MIDDLE_SECRET_MARKER_999');
   await expect(history.question(scoped,temp.id,m2)).rejects.toMatchObject({code:'HISTORY_NOT_FOUND'});
  }finally{release();}
 });

 it('reuses parent summary on new temp session, keeps chronological order when parent advances, downgrades tool messages for non-tool models and respects English compaction locale',async()=>{
  const dir=await tempDir('f07-context-'),root=join(dir,'ws');await mkdir(root);
  const workspaces=new WorkspaceService(join(dir,'config'));cleanup.push(()=>workspaces.close());
  const ws=await workspaces.select(root,actor);
  const registry=new CapabilityRegistry();
  registry.register(ws.id,'model','basic',{capabilities:{vision:false,tools:true,contextWindow:100_000},async *generate(){yield{kind:'done'};}});
  const docs=new DocumentService(workspaces,registry);cleanup.push(()=>docs.close());
  const repo=new SessionRepository(workspaces),sessions=new SessionService(repo),context=new ContextBuilder(repo,docs,registry);
  const main=await sessions.createMain(ws.id,'主对话'),temp=await sessions.createTemporary(ws.id,main.id);

  const commit=async(sessionId:SessionId,question:string,answer:string,extraMessages?:any[])=>{
   const scope:RunScope={actor,workspaceId:ws.id,sessionId,runId:randomUUID() as RunId,allowArtifactWrites:false};
   const release=await repo.registerScope(scope);const id=randomUUID();
   try{await repo.completeOwnTurn(scope,{id,runId:scope.runId,question,answer,messages:extraMessages??[{role:'user',content:question},{role:'assistant',content:answer}],sourceAnchors:[],attachmentIds:[]});return{id,scope};}
   finally{release();}
  };
  const m1=await commit(main.id,'M1-RAW-QUESTION','M1-RAW-ANSWER');
  const mRelease=await repo.registerScope(m1.scope);
  await repo.saveOwnSummary(m1.scope,{text:'PARENT_SUMMARY_M1',turnIds:[m1.id],revision:1});
  mRelease();

  // 1. New temporary session reuses parent.summary without resending raw M1.
  const firstEnv=await context.build({workspaceId:ws.id,sessionId:temp.id,question:'T1?',documents:[],attachmentIds:[],providerId:'basic',requestId:randomUUID(),allowArtifactWrites:false},new AbortController().signal);
  const firstText=firstEnv.messages.map(m=>String(m.content)).join('\n');
  expect(firstText).toContain('PARENT_SUMMARY_M1');
  expect(firstText).not.toContain('M1-RAW-ANSWER');
  expect(firstEnv.summaryCoverage).toEqual([m1.id]);

  // 2. Temporary gets own summary at parentRevision=1, then T2, then main adds M2 -> M2 stays AFTER T2 and parentRevision stays 1!
  const t1=await commit(temp.id,'T1-Q','T1-A');
  const tRelease=await repo.registerScope(t1.scope);
  await repo.saveOwnSummary(t1.scope,{text:'TEMP_SUMMARY_M1_T1',turnIds:[t1.id],revision:1,parentTurnIds:[m1.id],parentRevision:1});
  tRelease();
  await commit(temp.id,'T2-Q','T2-A');
  await commit(main.id,'M2-LATER-Q','M2-LATER-A');
  const secondEnv=await context.build({workspaceId:ws.id,sessionId:temp.id,question:'T3?',documents:[],attachmentIds:[],providerId:'basic',requestId:randomUUID(),allowArtifactWrites:false},new AbortController().signal);
  const joined=secondEnv.messages.map(m=>String(m.content)).join('\n');
  expect(joined.indexOf('T2-A')).toBeGreaterThan(-1);
  expect(joined.indexOf('M2-LATER-A')).toBeGreaterThan(joined.indexOf('T2-A'));
  expect(secondEnv.memory?.parentRevision).toBe(1);

  // 3. Switching to non-tool OpenAICompatibleProvider strips tool_calls & role:'tool' before HTTP.
  const sentPayloads:any[]=[];
  const strictServer=createServer(async(req,res)=>{
   const raw=await new Promise<string>(resolve=>{let text='';req.setEncoding('utf8');req.on('data',c=>text+=c);req.on('end',()=>resolve(text));});
   const body=JSON.parse(raw);sentPayloads.push(body);
   if(!body.tools&&body.messages.some((m:any)=>m.role==='tool'||m.tool_calls)){
    res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'tool messages require tools'}}));return;
   }
   res.writeHead(200,{'content-type':'text/event-stream'});
   res.end('data: {"choices":[{"index":0,"delta":{"content":"non-tool ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>(resolve=>strictServer.listen(0,'127.0.0.1',resolve));
  cleanup.push(()=>new Promise<void>(resolve=>{strictServer.closeAllConnections();strictServer.close(()=>resolve());}));
  const creds=new CredentialStore(join(dir,'config','agent'));await creds.setSecret('model.notool','sk-fake');
  const noToolProvider=new OpenAICompatibleProvider({id:'notool',baseUrl:'http://127.0.0.1:'+(strictServer.address() as {port:number}).port,model:'plain',credentialRef:'model.notool',capabilities:{vision:false,tools:false,contextWindow:100_000}},creds);
  let reply='';
  for await(const ev of noToolProvider.generate({
   messages:[
    {role:'user',content:'Q'},
    {role:'assistant',content:'',tool_calls:[{id:'c1',type:'function',function:{name:'read_history',arguments:'{}'}}]},
    {role:'tool',tool_call_id:'c1',content:'HISTORY RESULT'},
    {role:'assistant',content:'A'},
    {role:'user',content:'Follow-up'}
   ],
   tools:[]
  },new AbortController().signal))if(ev.kind==='delta')reply+=ev.text;
  expect(reply).toBe('non-tool ok');
  expect(sentPayloads[0].messages.some((m:any)=>m.role==='tool'||m.tool_calls)).toBe(false);
  expect(JSON.stringify(sentPayloads[0].messages)).toContain('HISTORY RESULT');

  // 4. English compaction prompt & checkpoint header when locale='en'.
  const compactionRequests:any[]=[];
  const enModel:ModelProvider={
   capabilities:{vision:false,tools:false,contextWindow:100_000},
   async *generate(req){compactionRequests.push(req);yield{kind:'delta',text:'English checkpoint summary.'};yield{kind:'done'};}
  };
  const turns:CommittedTurn[]=[{id:'t-en',runId:'r1' as RunId,revision:1,question:'Hello',answer:'World',messages:[{role:'user',content:'Hello'},{role:'assistant',content:'World'}],sourceAnchors:[],attachmentIds:[]}];
  const provider=new ModelMemoryProvider(()=>enModel);
  await provider.summarize(turns,500,new AbortController().signal,{locale:'en'} as any);
  const promptText=compactionRequests[0].messages.map((m:any)=>String(m.content)).join('\n');
  expect(promptText).toContain('working English checkpoint');
  expect(promptText).not.toMatch(/[\u3400-\u9fff]/);
 });
});

describe('F-14 & F-16: run submit dedup, queued cancel race, clearTemporary cleanup and resolveImages scope enforcement',()=>{
 it('deduplicates concurrent submits, avoids RUN_INTERRUPTED on queued cancel, blocks clearTemporary while queued, cleans up temp runs/attachments, and enforces documentReadScopes in resolveImages',async()=>{
  const dir=await tempDir('f14-f16-'),root=join(dir,'ws');await mkdir(root);
  const pdf=await PDFDocument.create();
  for(let i=1;i<=5;i++)pdf.addPage([200,200]).drawText('Page '+i);
  await writeFile(join(root,'five.pdf'),await pdf.save());
  const host=await startServer({host:'127.0.0.1',port:0,configDir:join(dir,'config'),demo:false,noOpen:true});
  cleanup.push(()=>host.close());
  const workspace=await host.workspaces.select(root,actor);
  await host.plugins.disable('visual-document-memory',workspace.id);
  const doc=await host.documents.open(workspace.id,'five.pdf',new AbortController().signal);
  await host.documents.waitReady(doc,new AbortController().signal);
  const main=await host.sessions.createMain(workspace.id,'主对话'),temp=await host.sessions.createTemporary(workspace.id,main.id);

  // 1. Concurrent submit with same requestId acquires model lease only once.
  let releaseFirst!:()=>void;
  const firstGate=new Promise<void>(r=>releaseFirst=r);
  let startedFirst!:()=>void;
  const firstEntered=new Promise<void>(r=>startedFirst=r);
  host.capabilities.register(workspace.id,'model','gate',{
   capabilities:{vision:true,tools:true,contextWindow:100_000},
   async *generate(req,signal){
    const q=String(req.messages.at(-1)?.content);
    if(q==='BLOCK'){startedFirst();await new Promise<void>((res,rej)=>{const onAbort=()=>rej(signal.reason);signal.addEventListener('abort',onAbort,{once:true});firstGate.then(()=>{signal.removeEventListener('abort',onAbort);res();});});}
    yield{kind:'delta',text:'ok:'+q};yield{kind:'done'};
   }
  });
  const acquireSpy=vi.spyOn(host.capabilities,'acquire');
  const reqId=randomUUID();
  const [a,b]=await Promise.all([
   host.runs.submit({workspaceId:workspace.id,sessionId:temp.id,documents:[],question:'BLOCK',attachmentIds:[],providerId:'gate',requestId:reqId,allowArtifactWrites:false},actor),
   host.runs.submit({workspaceId:workspace.id,sessionId:temp.id,documents:[],question:'BLOCK',attachmentIds:[],providerId:'gate',requestId:reqId,allowArtifactWrites:false},actor)
  ]);
  expect(a.runId).toBe(b.runId);
  expect(acquireSpy.mock.calls.filter(c=>c[1]==='model'&&c[2]==='gate')).toHaveLength(1);
  await firstEntered;

  // 2. Queued run triggers hasActiveRuns, blocks clearTemporary with SESSION_BUSY, and cancels cleanly without RUN_INTERRUPTED.
  const queued=await host.runs.submit({workspaceId:workspace.id,sessionId:temp.id,documents:[],question:'SECOND',attachmentIds:[],providerId:'gate',requestId:randomUUID(),allowArtifactWrites:false},actor);
  expect(host.runs.hasActiveRuns(workspace.id,temp.id)).toBe(true);
  await expect(host.sessions.clearTemporary(workspace.id,temp.id,actor)).rejects.toMatchObject({code:'SESSION_BUSY'});

  // Cancel queued run concurrently with get() and releasing the blocker.
  const [cancelRes,getRes]=await Promise.all([
   host.runs.cancel(workspace.id,queued.runId,actor),
   host.runs.get(workspace.id,queued.runId)
  ]);
  expect(cancelRes).toBeUndefined();
  expect((await host.runs.get(workspace.id,queued.runId)).status).toBe('cancelled');
  expect((await host.runs.get(workspace.id,queued.runId)).error?.code).toBe('CANCELLED');
  expect(getRes.error?.code).not.toBe('RUN_INTERRUPTED');
  releaseFirst();
  for await(const _ of host.runs.events(workspace.id,a.runId,0,new AbortController().signal)){}
  expect((await host.runs.get(workspace.id,a.runId)).status).toBe('completed');
  expect(host.runs.hasActiveRuns(workspace.id,temp.id)).toBe(false);

  // 3. clearTemporary deletes temp runs, attachments DB rows AND attachment files on disk.
  const canvas=createCanvas(16,16),png=canvas.toBuffer('image/png');
  const att=await host.attachments.save({actor,workspaceId:workspace.id,sessionId:temp.id},png,{width:16,height:16,anchors:[],captureKind:'screen'});
  const attFile=join(await host.workspaces.internalDirectory(workspace.id),'attachments',temp.id,att.id+'.png');
  await expect(access(attFile)).resolves.toBeUndefined();
  await host.sessions.clearTemporary(workspace.id,temp.id,actor);
  await expect(host.runs.get(workspace.id,a.runId)).rejects.toMatchObject({code:'RUN_UNAVAILABLE'});
  await expect(host.attachments.get({actor,workspaceId:workspace.id,sessionId:temp.id},att.id)).rejects.toMatchObject({code:'ATTACHMENT_UNAVAILABLE'});
  await expect(access(attFile)).rejects.toMatchObject({code:'ENOENT'});

  // 4. F-16: resolveImages rejects page outside documentReadScopes AND rejects page images during selection runs.
  await host.documentMemory.store.setReadingPlan(await host.documents.get(doc),[1,2]);
  host.capabilities.register(workspace.id,'tool','rogue-page',{tools:[{
   name:'peek_page',inputSchema:{type:'object',properties:{page:{type:'number'}},required:['page']},effect:'read',
   execute:async(input:any)=>({content:'peeking',pageImages:[{workspaceId:workspace.id,documentId:doc.documentId,version:doc.version,location:{kind:'page',page:input.page}}]})
  }]});
  let targetPage=5;
  host.capabilities.register(workspace.id,'model','rogue-model',{
   capabilities:{vision:true,tools:true,contextWindow:100_000},
   async *generate(req){
    if(req.messages.at(-1)?.role!=='tool')yield{kind:'tool-call',id:'p1',name:'peek_page',input:{page:targetPage}};
    else yield{kind:'delta',text:'done'};
    yield{kind:'done'};
   }
  });
  const outOfScopeRun=await host.runs.submit({workspaceId:workspace.id,sessionId:main.id,documents:[doc],question:'看第5页',attachmentIds:[],providerId:'rogue-model',requestId:randomUUID(),allowArtifactWrites:false},actor);
  for await(const _ of host.runs.events(workspace.id,outOfScopeRun.runId,0,new AbortController().signal)){}
  expect((await host.runs.get(workspace.id,outOfScopeRun.runId)).error?.code).toBe('TOOL_SCOPE_DENIED');

  // Even page 1 is denied when request has a selection.
  targetPage=1;
  const selectionRun=await host.runs.submit({workspaceId:workspace.id,sessionId:main.id,documents:[doc],selection:{text:'Page 1',anchors:[{...doc,location:{kind:'page',page:1}}]},question:'看选区',attachmentIds:[],providerId:'rogue-model',requestId:randomUUID(),allowArtifactWrites:false},actor);
  for await(const _ of host.runs.events(workspace.id,selectionRun.runId,0,new AbortController().signal)){}
  expect((await host.runs.get(workspace.id,selectionRun.runId)).error?.code).toBe('TOOL_SCOPE_DENIED');
 },serverIntegrationTimeout);
});

describe('F-13 & F-11: storage transaction rollback, reserved output directories, artifact recovery and legacy config canonical path',()=>{
 it('preserves original error on auto-rolled-back transaction, rejects Windows reserved output dirs, recovers stale artifact-executions, and avoids self-deleting legacy config',async()=>{
  const dir=await tempDir('f13-f11-'),root=join(dir,'ws');await mkdir(root);
  const host=await startServer({host:'127.0.0.1',port:0,configDir:join(dir,'config'),demo:false,noOpen:true});
  cleanup.push(()=>host.close());
  const workspace=await host.workspaces.select(root,actor);

  // 1. transaction() preserves original error even if ROLLBACK fails (e.g. SQLite already rolled back).
  const store=await host.workspaces.storeFor(workspace.id);
  expect(()=>store.transaction(()=>{
   (store as any).database.exec('ROLLBACK');
   throw new Error('ORIGINAL_DISK_FULL_ERROR');
  })).toThrow('ORIGINAL_DISK_FULL_ERROR');

  // 2. F-11: setOutputDirectory rejects Windows reserved device names in any segment.
  for(const bad of ['nul','CON','aux','com1','lpt9','safe/nul','safe/prn.txt']){
   await expect(host.artifacts.setOutputDirectory(workspace.id,bad)).rejects.toMatchObject({code:'PATH_OUTSIDE_WORKSPACE'});
  }

  // 3. F-13: stale artifact-executions whose target file does not exist does not deadlock retry.
  const main=await host.sessions.createMain(workspace.id,'输出');
  const scope:RunScope={actor,workspaceId:workspace.id,sessionId:main.id,runId:'save-fixed-id' as RunId,allowArtifactWrites:true};
  const release=await host.sessionRepository.registerScope(scope);
  try{
   const input={format:'txt' as const,name:'recovered.txt',blocks:[{kind:'paragraph' as const,text:'hello'}],sourceAnchors:[]};
   // Pre-seed stale 'started' and stale missing 'published' records by calling once, deleting artifact row & file, then retrying.
   const first=await host.artifacts.create(input,scope,new AbortController().signal);
   await rm(join(root,first.relativePath));
   (store as any).database.prepare('DELETE FROM artifacts WHERE id=?').run(first.id);
   store.putRecord('artifact-executions',first.id,{status:'published',runId:scope.runId,relativePath:first.relativePath});
   const retried=await host.artifacts.create(input,scope,new AbortController().signal);
   expect(retried.id).toBe(first.id);
   await expect(access(join(root,retried.relativePath))).resolves.toBeUndefined();
  }finally{release();}

  // 4. F-13: migrateLegacyConfig never self-deletes when source and target point to the same directory via junction.
  const realTarget=join(dir,'real-config'),aliasSource=join(dir,'alias-config');
  await mkdir(realTarget,{recursive:true});
  await writeFile(join(realTarget,'credentials.json'),JSON.stringify({k:'secret'}));
  await symlink(realTarget,aliasSource,process.platform==='win32'?'junction':'dir');
  await migrateLegacyConfig(realTarget,[aliasSource]);
  expect(JSON.parse(await readFile(join(realTarget,'credentials.json'),'utf8'))).toEqual({k:'secret'});
 },serverIntegrationTimeout);
});

describe('F-12: Cognee ready.json tokenizer validation, abortable queue wait and local translation default path',()=>{
 it('requires both embedding and tokenizer in ready.json and aborts queued search immediately without blocking subsequent tasks',async()=>{
  const dir=await tempDir('f12-cognee-'),configDir=join(dir,'config'),wsRoot=join(dir,'ws');
  await mkdir(join(configDir,'agent'),{recursive:true});await mkdir(wsRoot);
  const incompleteCache=join(dir,'incomplete-models'),completeCache=join(dir,'complete-models');
  await mkdir(incompleteCache);await mkdir(completeCache);
  await writeFile(join(incompleteCache,'ready.json'),JSON.stringify({cognee:'1.6.5',embedding:'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2'}));
  await writeFile(join(completeCache,'ready.json'),JSON.stringify({cognee:'1.6.5',embedding:'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2',tokenizer:'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2'}));

  const workspaces=new WorkspaceService(configDir);cleanup.push(()=>workspaces.close());
  const ws=await workspaces.select(wsRoot,actor);
  const engine=new CogneeEngine(workspaces);cleanup.push(()=>engine.close());

  await writeFile(join(configDir,'agent','workspace-memory.json'),JSON.stringify({pythonPath:process.execPath,modelCache:incompleteCache}));
  expect(await engine.available()).toBe(false);

  await writeFile(join(configDir,'agent','workspace-memory.json'),JSON.stringify({pythonPath:process.execPath,modelCache:completeCache}));
  expect(await engine.available()).toBe(true);

  // Queue abort test: slow replace holds queue; queued search aborts immediately; subsequent search still runs.
  let finishReplace!:()=>void,replaceEntered!:()=>void;
  const replaceDone=new Promise<void>(r=>finishReplace=r),replaceStarted=new Promise<void>(r=>replaceEntered=r);
  vi.spyOn(nativeRoots,'createNativeRoot').mockResolvedValue({path:dir,close:async()=>{}});
  vi.spyOn(JsonWorker.prototype,'close').mockResolvedValue(undefined);
  vi.spyOn(JsonWorker.prototype,'call').mockImplementation(async(method:string)=>{
   if(method==='replace'){replaceEntered();await replaceDone;return{indexed:1};}
   return ['a'.repeat(64)];
  });

  const replacePromise=engine.replace(ws.id,[{id:'a'.repeat(64),text:'hello',sources:[]}],new AbortController().signal);
  await replaceStarted;
  const abortController=new AbortController();
  const abortedSearch=engine.search(ws.id,'query-cancelled',abortController.signal);
  const startedAt=Date.now();
  abortController.abort(new Error('USER_CANCELLED_QUEUE_WAIT'));
  await expect(abortedSearch).rejects.toThrow('USER_CANCELLED_QUEUE_WAIT');
  expect(Date.now()-startedAt).toBeLessThan(500);

  const followUpSearch=engine.search(ws.id,'query-after',new AbortController().signal);
  finishReplace();
  await replacePromise;
  expect(await followUpSearch).toEqual(['a'.repeat(64)]);
 });

 it('resolves setup-local-translation.py default runtime directory to user configDir/translation and honors READER_CONFIG_DIR',()=>{
  const python=process.env.READER_TEST_PYTHON||'python';
  let probe:string;
  try{
   probe=execFileSync(python,['-c',"import importlib.util,os,pathlib;spec=importlib.util.spec_from_file_location('s','scripts/setup-local-translation.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);os.environ['READER_CONFIG_DIR']='C:/CustomCfg';print(m.default_runtime_dir());os.environ.pop('READER_CONFIG_DIR');os.environ['APPDATA']='C:/Users/Test/AppData/Roaming';print(m.default_runtime_dir())"],{cwd:resolve('.'),encoding:'utf8',windowsHide:true});
  }catch{return;}
  const lines=probe.trim().split(/\r?\n/).map(line=>line.replaceAll('\\','/'));
  expect(lines[0]).toBe('C:/CustomCfg/translation');
  expect(lines[1]).toBe('C:/Users/Test/AppData/Roaming/reader-workbench/Config/translation');
 });
});
