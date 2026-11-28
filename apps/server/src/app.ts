import Fastify from 'fastify';
import { join,resolve } from 'node:path';
import {existsSync} from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { RuntimeConfig } from '../../../packages/contracts/src/runtime.js';
import { ReaderError,publicError } from '../../../packages/contracts/src/errors.js';
import { writePrivateJson } from '../../../packages/core/src/runtime/secure-file.js';
import {UiPreferencesService} from '../../../packages/core/src/runtime/ui-preferences.js';
import {attachContextLimitStore} from '../../../packages/core/src/models/context-window.js';
import { doctor,redactHomePath } from '../../../packages/core/src/runtime/doctor.js';
import { Authentication } from './auth.js';
import {WorkspaceService} from '../../../packages/core/src/workspaces/service.js';
import {workspaceRoutes} from './routes/workspaces.js';
import {uiStateRoutes} from './routes/ui-state.js';
import {CapabilityRegistry} from '../../../packages/core/src/plugins/registry.js';
import {PluginManager} from '../../../packages/core/src/plugins/manager.js';
import {DocumentService} from '../../../packages/core/src/documents/service.js';
import {DocumentMemoryStore} from '../../../packages/core/src/documents/memory-store.js';
import {DocumentMemoryConsumer} from '../../../packages/core/src/documents/memory-consumer.js';
import {documentMemoryTools} from '../../../packages/core/src/tools/document-memory.js';
import {ensureBundledPlugins,bundledPluginPath} from '../../../packages/core/src/plugins/bundled.js';
import {createLocalTranslationProvider,getLocalTranslationStatus,LOCAL_TRANSLATION_PROVIDER_ID} from '../../../packages/core/src/translation/local-provider.js';
import {documentMemoryRoutes} from './routes/document-memory.js';
import {WorkspaceMemoryService} from '../../../packages/core/src/knowledge/service.js';
import {CogneeEngine} from '../../../packages/core/src/knowledge/cognee.js';
import {workspaceMemoryRoutes} from './routes/workspace-memory.js';
import {DocumentProcessingService} from '../../../packages/core/src/documents/processing.js';
import {documentProcessingRoutes} from './routes/document-processing.js';
import {documentRoutes} from './routes/documents.js';
import {SessionRepository} from '../../../packages/core/src/sessions/repository.js';
import {SessionService} from '../../../packages/core/src/sessions/service.js';
import {ContextBuilder} from '../../../packages/core/src/sessions/context.js';
import {sessionRoutes} from './routes/sessions.js';
import {ToolRegistry} from '../../../packages/core/src/tools/registry.js';
import {RunService} from '../../../packages/core/src/runs/service.js';
import {runRoutes} from './routes/runs.js';
import {ModelSettingsService} from '../../../packages/core/src/models/settings.js';
import {demoProvider} from '../../../packages/core/src/models/demo.js';
import {settingsRoutes} from './routes/settings.js';
import {ArtifactService} from '../../../packages/core/src/artifacts/service.js';
import {artifactRoutes} from './routes/artifacts.js';
import {serveWeb} from './static.js';
import {layoutRoutes} from './routes/layout.js';
import {SelectionService} from '../../../packages/core/src/selection/service.js';import {selectionRoutes} from './routes/selection.js';
import {AttachmentService} from '../../../packages/core/src/documents/attachments.js';import {attachmentRoutes} from './routes/attachments.js';
import {attachMcpHttp} from './mcp/http.js';import {attachReaderOpenApi} from './openapi.js';
import {ExternalMcpManager} from '../../../packages/core/src/plugins/external-mcp.js';
import {UiBridge} from '../../../packages/core/src/plugins/ui-bridge.js';import {pluginRoutes} from './routes/plugins.js';
import {LifecycleDispatcher} from '../../../packages/core/src/plugins/lifecycle.js';
import {NativeInteractions} from '../../../packages/core/src/plugins/native-interactions.js';
import {SpeechService} from '../../../packages/core/src/speech/service.js';import {SpeechAssets} from '../../../packages/core/src/speech/assets.js';import {NativeSpeechProvider} from '../../../packages/core/src/speech/native-provider.js';import {speechRoutes} from './routes/speech.js';
export async function startServer(config:RuntimeConfig){
  const app=Fastify({logger:false,bodyLimit:16*1024*1024,forceCloseConnections:true});
  const auth=new Authentication();
  auth.url='http://'+(config.host.includes(':')?'['+config.host+']':config.host)+':'+config.port;
  auth.attach(app);
  const workspaces=new WorkspaceService(config.configDir);
  const preferences=new UiPreferencesService(config.configDir);
  // Provider input limits learned from earlier overflow rejections (see effectiveContextWindow).
  await attachContextLimitStore(config.configDir);
  app.get('/api/v1/settings/preferences',request=>{auth.actor(request);return preferences.get();});
  app.put('/api/v1/settings/preferences',request=>{auth.actor(request);return preferences.save(request.body);});
  const capabilities=new CapabilityRegistry();
  const bundledTranslationRuntime=resolve(bundledPluginPath('document-translation'),'../../.reader-runtime/translation');
  const localTranslation={runtimeDirectory:process.env.READER_TRANSLATION_RUNTIME??(existsSync(bundledTranslationRuntime)?bundledTranslationRuntime:join(config.configDir,'translation')),workerPath:join(bundledPluginPath('document-translation'),'local-worker.py')};
  capabilities.register('*','model',LOCAL_TRANSLATION_PROVIDER_ID,createLocalTranslationProvider(localTranslation));
  app.get('/api/v1/translation/local',request=>{auth.actor(request);return getLocalTranslationStatus(localTranslation);});
  workspaces.attachCapabilities(capabilities);const lifecycle=new LifecycleDispatcher(capabilities,workspaces);workspaces.onLifecycle=event=>lifecycle.emit(event);
  const models=new ModelSettingsService(workspaces,capabilities);if(config.demo)capabilities.register('*','model','demo',demoProvider);
  const documents=new DocumentService(workspaces,capabilities);
  const plugins=new PluginManager(capabilities,workspaces);
  const sessionRepository=new SessionRepository(workspaces);
  const documentMemory=new DocumentMemoryConsumer(documents,sessionRepository,capabilities,new DocumentMemoryStore(workspaces));
  const workspaceMemory=new WorkspaceMemoryService(workspaces,documents,new CogneeEngine(workspaces));
  const sessions=new SessionService(sessionRepository);
  const nativeSpeech=new NativeSpeechProvider(new SpeechAssets(process.env.READER_SPEECH_ASSET_DIR??join(config.configDir,'speech','sensevoice-small-int8')));capabilities.register('*','speech','core.sensevoice',nativeSpeech);const speech=new SpeechService(capabilities,sessionRepository);speechRoutes(app,speech,auth);
  const selections=new SelectionService(capabilities,sessionRepository,documents);
  const artifacts=new ArtifactService(workspaces,sessionRepository,documents,capabilities);
  const attachments=new AttachmentService(workspaces,sessionRepository,documents);
  const documentProcessing=new DocumentProcessingService({workspaces,documents,repository:sessionRepository,capabilities,artifacts});
  const context=new ContextBuilder(sessionRepository,documents,capabilities);
  context.attachAttachments(attachments);
  context.attachDocumentMemory(documentMemory);
  context.attachWorkspaceMemory(workspaceMemory);
  const tools=new ToolRegistry(capabilities,scope=>sessionRepository.authorizeScope(scope));
  const runs=new RunService({workspaces,repository:sessionRepository,context,tools,documents,capabilities,artifacts});
  capabilities.register('*','tool','core.document-memory',documentMemoryTools(documentMemory,runs.records));
  const externalMcp=new ExternalMcpManager(capabilities,workspaces),ui=new UiBridge(capabilities,sessionRepository,selections);
  const native=new NativeInteractions(capabilities,sessionRepository,attachments);plugins.onBeforeDisable=(id,owner)=>native.releaseOwner(id,owner);
  workspaces.onSelected=async id=>{await ensureBundledPlugins(plugins,id);await externalMcp.loadWorkspace(id);await models.listModelSettings(id);workspaceMemory.schedule(id);};
  pluginRoutes(app,{plugins,externalMcp,ui,native,runs,repository:sessionRepository,workspaces},auth);
  workspaceRoutes(app,workspaces,auth);uiStateRoutes(app,workspaces,auth);
  documentRoutes(app,documents,workspaces,auth);
  documentMemoryRoutes(app,documentMemory,workspaces,auth);
  workspaceMemoryRoutes(app,workspaceMemory,workspaces,auth);
  documentProcessingRoutes(app,documentProcessing,auth);
  sessionRoutes(app,sessions,workspaces,auth);
  runRoutes(app,runs,workspaces,auth);
  settingsRoutes(app,models,context.agentSettings,workspaces,auth);
  artifactRoutes(app,artifacts,workspaces,auth);
  layoutRoutes(app,workspaces,capabilities,auth);
  selectionRoutes(app,selections,auth);attachmentRoutes(app,attachments,auth);
  const services={workspaces,documents,sessions,runs,artifacts,plugins};await attachMcpHttp(app,services,auth);attachReaderOpenApi(app,services,auth);
  app.addHook('preClose',async()=>{native.close();await speech.close();await nativeSpeech.dispose();await runs.close();await workspaceMemory.close();await documentMemory.close();await documentProcessing.close();await artifacts.close();await documents.close();await lifecycle.close();await externalMcp.close();await plugins.close();});
  app.addHook('onClose',async()=>{await workspaces.close();});
  app.setErrorHandler((error,_request,reply)=>{
    const status=error instanceof ReaderError?error.status:(error as {statusCode?:number}).statusCode??500;
    const exposed=error instanceof ReaderError?error.public():status===400?{code:'INVALID_REQUEST',message:'请求参数或 JSON 格式无效',retryable:false}:status===413?{code:'PAYLOAD_TOO_LARGE',message:'请求内容超过大小限制',retryable:false}:publicError(error);
    reply.code(status).send({error:exposed});
  });
  app.get('/health',async()=>({status:'ok'}));
  app.get('/api/v1/config',async request=>{auth.actor(request);return {host:config.host,port:Number(new URL(auth.url).port),demo:config.demo,workspace:config.workspace??null};});
  app.get('/api/v1/doctor',async request=>{
    auth.actor(request);
    const report=await doctor(config);
    return {
      ...report,
      libreOffice:{...report.libreOffice,...(report.libreOffice.path?{path:redactHomePath(report.libreOffice.path)}:{})},
      speech:{...report.speech,cacheDirectory:redactHomePath(report.speech.cacheDirectory)}
    };
  });
  if(!await serveWeb(app))app.get('/',async(_request,reply)=>{
    const nonce=randomBytes(16).toString('base64');
    reply.header('content-security-policy',"default-src 'self'; script-src 'nonce-"+nonce+"'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'");
    return reply.type('text/html').send(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Reader Workbench</title><body><h1>Reader Workbench</h1><p id="status">请选择工作区。文档阅读界面正在接入。</p><script nonce="${nonce}">const code=new URLSearchParams(location.hash.slice(1)).get('bootstrap');history.replaceState(null,'','/');if(code)fetch('/api/v1/auth/bootstrap',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code})}).then(r=>{if(!r.ok)document.getElementById('status').textContent='启动链接已失效，请重新连接';});</script></body></html>`);
  });
  try{
    const url=await app.listen({host:config.host,port:config.port});auth.url=url;
    await writePrivateJson(join(config.configDir,'connection.json'),{url,token:auth.token,pid:process.pid});
    if(config.workspace)await workspaces.select(config.workspace,{callerId:'local-owner',transport:'internal'});
    await plugins.loadRecent();await externalMcp.loadRecent();await models.loadRecent();
    for(const workspace of await workspaces.listRecent({callerId:'local-owner',transport:'internal'}))lifecycle.emit({workspaceId:workspace.id,kind:'server.started',data:{version:'0.5.2'}});
    return {url,bootstrapUrl:url+'/#bootstrap='+auth.code,app,auth,workspaces,documents,documentMemory,workspaceMemory,documentProcessing,capabilities,plugins,externalMcp,ui,speech,sessionRepository,sessions,context,runs,tools,models,artifacts,attachments,selections,close:async()=>{await app.close();}};
  }catch(error){await app.close();if((error as NodeJS.ErrnoException).code==='EADDRINUSE')throw new ReaderError('PORT_IN_USE','端口 '+config.port+' 已被占用，请使用 --port 指定其他端口');throw error;}
}


