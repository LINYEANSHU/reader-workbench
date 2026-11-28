import {t,useLocale,localizeMessage} from '../i18n/index.js';
import {useCallback,useEffect,useLayoutEffect,useRef,useState,type ReactNode} from 'react';import {MessagesSquare,Sparkles,Trash2,RotateCcw,FileOutput} from 'lucide-react';
import type {WorkspaceId,SessionId,RunId,ArtifactId} from '../../../../packages/contracts/src/ids.js';import type {DocumentRef,SourceAnchor,SelectionContext,Attachment} from '../../../../packages/contracts/src/documents.js';import type {CommittedTurn,AskRequest} from '../../../../packages/contracts/src/sessions.js';import type {ContextUsage,MaskedModelSettings} from '../../../../packages/contracts/src/models.js';import type {RunRecord} from '../../../../packages/contracts/src/runs.js';
import {api,message,errorText} from '../api/client.js';import {subscribeRun} from '../api/events.js';import {Composer} from './Composer.js';import {CitationLink} from './CitationLink.js';import {MarkdownViewer} from '../documents/MarkdownViewer.js';import type {WorkbenchState} from './state.js';
import {ContentZoom} from '../layout/ContentZoom.js';import {resolveReasoningEffort} from './reasoningEffort.js';
import {PaneHeader,type PaneControls} from '../layout/PaneHeader.js';
import {SelectionPreview} from '../selection/SelectionPreview.js';
import {AttachmentPreview} from '../capture/CapturePreview.js';import type {LiveSessionContext} from './WorkspaceStatistics.js';

function progressLabel(label:string){
 const labels:Record<string,string>={'处理中':t('处理中','Processing'),'正在压缩上下文':t('正在压缩上下文','Compressing context'),'正在思考':t('正在思考','Thinking'),'根据文档记忆回答':t('根据文档记忆回答','Answering from document memory')};
 if(label.startsWith('正在调用 '))return t('正在调用 {name}','Calling {name}',{name:label.slice('正在调用 '.length)});
 return labels[label]??localizeMessage(label);
}
function chatError(error:string){
 const suffix='；刷新页面可重新连接，问题不会重复提交。';
 if(error.endsWith(suffix))return localizeMessage(error.slice(0,-suffix.length))+t(suffix,'; reload the page to reconnect. Your question will not be submitted again.');
 return error==='回答失败'?t('回答失败','The answer failed'):localizeMessage(error);
}

type Live={providerId?:string;contextUsage?:ContextUsage;id:RunId;question:string;text:string;status:string;label?:string;revision?:number;summaryCount?:number;error?:string;anchors:SourceAnchor[];artifacts:ArtifactId[];selection?:SelectionContext};
interface ChatPaneProps{controls:PaneControls;kind:'main'|'temporary';workspaceId:WorkspaceId;sessionId:SessionId;document:DocumentRef|null;state:WorkbenchState;update:(patch:Partial<WorkbenchState>|((state:WorkbenchState)=>WorkbenchState))=>void;models:MaskedModelSettings[];demo:boolean;openReference:(anchor:SourceAnchor)=>Promise<void>;onArtifact:()=>void;onSettings:()=>void;onLiveContext:(id:SessionId,context:LiveSessionContext|undefined)=>void;branches?:ReactNode;submitRequest:(request:Omit<AskRequest,'requestId'>)=>Promise<{runId:RunId;request:AskRequest}>;forgetSubmission:(sessionId:SessionId,runId?:RunId)=>void}
export function ChatPane({controls,kind,workspaceId,sessionId,document,state,update,models,demo,openReference,onArtifact,onSettings,onLiveContext,branches,submitRequest,forgetSubmission}:ChatPaneProps){
 useLocale();
 const title=kind==='main'?t("主对话", "Main chat"):t("临时对话", "Temporary chat"),[turns,setTurns]=useState<CommittedTurn[]>([]),[cursor,setCursor]=useState<string|undefined>(),[live,setLive]=useState<Live|null>(null),[error,setError]=useState(''),[artifactFiles,setArtifactFiles]=useState<Array<{id:ArtifactId;relativePath:string}>>([]);
 const [attachmentFiles,setAttachmentFiles]=useState<Record<string,Attachment>>({}),[historyLoaded,setHistoryLoaded]=useState(false);const currentSession=useRef(workspaceId+'/'+sessionId);currentSession.current=workspaceId+'/'+sessionId;
 const scroll=useRef<HTMLDivElement>(null),scrollSave=useRef<ReturnType<typeof setTimeout>|undefined>(undefined),observer=useRef<AbortController|null>(null),observed=useRef<RunId|null>(null),active=useRef(true),nearBottom=useRef(true),restorePosition=useRef(state.chatPositions[sessionId]??0),restoring=useRef(true);
 const profiles:MaskedModelSettings[]=demo?[...models,{id:'demo',baseUrl:'',model:t("演示（未调用真实 LLM）", "Demo (no real LLM calls)"),credentialRef:'',hasKey:false,capabilities:{vision:false,tools:false,contextWindow:1000000}}]:models;
 const provider=profiles.some(p=>p.id===state.providers[kind])?state.providers[kind]!:profiles[0]?.id??'',profile=profiles.find(model=>model.id===provider),effort=resolveReasoningEffort(profile?.capabilities.reasoningEfforts,state.efforts[kind],profile?.capabilities.defaultReasoningEffort);
 const draft=state.drafts[sessionId]??'',busy=Boolean(live&&['queued','running'].includes(live.status));
 useEffect(()=>{onLiveContext(sessionId,busy&&live?.providerId&&live.contextUsage?{providerId:live.providerId,context:live.contextUsage}:undefined);return()=>onLiveContext(sessionId,undefined);},[sessionId,busy,live?.providerId,live?.contextUsage,onLiveContext]);
 useEffect(()=>()=>{clearTimeout(scrollSave.current);},[]);
 const reload=useCallback(async()=>{const [history,artifacts]=await Promise.all([api.history(workspaceId,sessionId),api.artifacts(workspaceId)]),images=await Promise.all([...new Set(history.turns.flatMap(turn=>turn.attachmentIds))].map(id=>api.attachment(workspaceId,sessionId,id).catch(()=>null)));if(active.current){setTurns(history.turns);setCursor(history.nextCursor);setAttachmentFiles(Object.fromEntries(images.filter(Boolean).map(item=>[item!.id,item!])));setArtifactFiles(artifacts.filter(a=>a.sessionId===sessionId));setHistoryLoaded(true);}},[workspaceId,sessionId]);
 // Restore committed history once, before streaming can follow the bottom.
 useLayoutEffect(()=>{const node=scroll.current;if(!node)return;if(restoring.current){if(!historyLoaded)return;node.scrollTop=restorePosition.current;nearBottom.current=node.scrollHeight-node.scrollTop-node.clientHeight<60;restoring.current=false;return;}if(nearBottom.current)node.scrollTop=node.scrollHeight;},[historyLoaded,live?.text,turns.length]);
 const forgetRun=useCallback((id?:RunId)=>forgetSubmission(sessionId,id),[forgetSubmission,sessionId]);
 const observe=useCallback(async(id:RunId,question:string,selection?:SelectionContext,providerId?:string)=>{
  observed.current=id;observer.current?.abort();const controller=new AbortController();observer.current=controller;if(active.current)setLive({id,providerId,question,text:'',status:'queued',anchors:[],artifacts:[],selection});
  // Streaming text is merged once per frame: each render re-parses the whole live answer (Markdown and KaTeX).
  let pendingText='',frame=0;const flushText=()=>{if(frame)cancelAnimationFrame(frame);frame=0;const text=pendingText;pendingText='';if(text&&active.current)setLive(current=>current&&current.id===id?{...current,text:current.text+text}:current);};
  try{await subscribeRun(id,workspaceId,0,event=>{if(!active.current)return;
   if(event.kind==='delta'){pendingText+=String((event.data as Record<string,unknown>).text??'');if(!frame)frame=requestAnimationFrame(flushText);return;}
   flushText();
   setLive(current=>{if(!current||current.id!==id)return current;const data=event.data as Record<string,unknown>;if(event.kind==='delta')return{...current,text:current.text+String(data.text??'')};if(event.kind==='state')return{...current,status:String(data.status)};if(event.kind==='progress')return{...current,label:String(data.label??'处理中')};if(event.kind==='context')return{...current,revision:Number(data.mainRevision),contextUsage:(data.contextUsage as ContextUsage|undefined)??current.contextUsage,summaryCount:(data.summaryCoverage as unknown[]|undefined)?.length??0};if(event.kind==='error')return{...current,error:String(data.message??'回答失败')};if(event.kind==='citation')return{...current,anchors:[...current.anchors,event.data as SourceAnchor]};if(event.kind==='artifact')return{...current,artifacts:[...current.artifacts,data.id as ArtifactId]};if(event.kind==='tool-start')return{...current,label:'正在调用 '+String(data.name)};return current;});
   if(event.kind==='artifact')onArtifact();
  },controller.signal);flushText();if(controller.signal.aborted)return;const record=await api.run(workspaceId,id) as RunRecord;await reload();forgetRun(id);if(active.current&&record.status==='completed')setLive(null);
  }catch(error){if(!controller.signal.aborted&&active.current)setError(message(error)+'；刷新页面可重新连接，问题不会重复提交。');}
 },[workspaceId,reload,forgetRun,onArtifact]);
 const observeRef=useRef(observe);observeRef.current=observe;
 const activeRunIdRef=useRef(state.activeRuns[sessionId]);activeRunIdRef.current=state.activeRuns[sessionId];
 useEffect(()=>{
  active.current=true;
  const id=activeRunIdRef.current;
  if(id)observed.current=id;
  (async()=>{
   await reload();
   if(!active.current)return;
   if(id){
    const record=await api.run(workspaceId,id) as RunRecord;
    if(!active.current)return;
    if(['queued','running'].includes(record.status))void observeRef.current(id,record.request.question,record.request.selection,record.request.providerId);
    else{
     forgetRun(id);
     if(record.status!=='completed'&&active.current)setLive({id,providerId:record.request.providerId,question:record.request.question,text:record.partialText??'',status:record.status,error:record.error?.message,anchors:[],artifacts:[]});
    }
   }
  })().catch(error=>{if(observed.current===id)observed.current=null;if(active.current)setError(errorText(error));});
  return()=>{active.current=false;observed.current=null;observer.current?.abort();};
 },[workspaceId,sessionId,reload,forgetRun]);
 const trackedRun=state.activeRuns[sessionId];
 useEffect(()=>{
  if(!trackedRun||observed.current===trackedRun)return;
  observed.current=trackedRun;
  void api.run(workspaceId,trackedRun).then(record=>{
   if(!active.current||observed.current!==trackedRun||record.kind!=='agent')return;
   if(['queued','running'].includes(record.status))void observeRef.current(trackedRun,record.request.question,record.request.selection,record.request.providerId);
   else{
    forgetRun(trackedRun);
    void reload().catch(()=>{});
    if(record.status!=='completed'&&active.current)setLive({id:trackedRun,providerId:record.request.providerId,question:record.request.question,text:record.partialText??'',status:record.status,error:record.error?.message,anchors:[],artifacts:[]});
   }
  }).catch(error=>{if(observed.current===trackedRun)observed.current=null;if(active.current)setError(errorText(error));});
 },[trackedRun,workspaceId,forgetRun,reload]);
 const openSource=async(anchor:SourceAnchor)=>{try{await openReference(anchor);}catch(error){setError(errorText(error));}};
 const submit=async()=>{setError('');try{const pending=state.submissions[sessionId],selected=state.selections[sessionId],references=[...new Map([...(document?[document]:[]),...(selected?.anchors??[]),...(state.attachments[sessionId]??[]).flatMap(item=>item.anchors)].map(ref=>[ref.documentId+':'+ref.version,{workspaceId:ref.workspaceId,documentId:ref.documentId,version:ref.version}])).values()];const submitted=await submitRequest(pending?.request??{workspaceId,sessionId,question:draft,documents:references,...(selected?{selection:selected}:{}),attachmentIds:(state.attachments[sessionId]??[]).map(item=>item.id),providerId:provider,allowArtifactWrites:kind==='main'||Boolean(state.artifactWrites[sessionId]),...(effort?{reasoningEffort:effort}:{})});nearBottom.current=true;void observe(submitted.runId,submitted.request.question,submitted.request.selection,submitted.request.providerId);}catch(error){setError(errorText(error));}};
 const cancel=async()=>{if(live)try{await api.cancel(workspaceId,live.id);}catch(error){setError(errorText(error));}};
 const clear=async()=>{try{if(busy&&live){const runId=live.id;await cancel();for(let attempt=0;attempt<30;attempt++){const record=await api.run(workspaceId,runId).catch(()=>null);if(!record||!['queued','running'].includes(record.status))break;await new Promise(resolve=>setTimeout(resolve,100));}}await api.clear(workspaceId,sessionId);setLive(null);forgetRun();await reload();}catch(error){setError(errorText(error));}};
 // Older pages carry their own screenshots; responses for a session the pane has since left are dropped.
 const older=async()=>{if(!cursor)return;const previousHeight=scroll.current?.scrollHeight??0,requested=workspaceId+'/'+sessionId;try{const history=await api.history(workspaceId,sessionId,cursor),missing=[...new Set(history.turns.flatMap(turn=>turn.attachmentIds))].filter(id=>!attachmentFiles[id]),images=await Promise.all(missing.map(id=>api.attachment(workspaceId,sessionId,id).catch(()=>null)));if(!active.current||currentSession.current!==requested)return;setAttachmentFiles(previous=>({...previous,...Object.fromEntries(images.filter(Boolean).map(item=>[item!.id,item!]))}));setTurns(turns=>[...history.turns,...turns]);setCursor(history.nextCursor);requestAnimationFrame(()=>{if(scroll.current)scroll.current.scrollTop+=scroll.current.scrollHeight-previousHeight;});}catch(error){setError(errorText(error));}};
 const openArtifact=async(id:ArtifactId)=>{try{const document=await api.openArtifact(workspaceId,id);await openReference({...document,location:{kind:'page',page:1}});}catch(error){setError(errorText(error));}};
 return<section className={'pane chat-pane '+kind} role="region" aria-label={title} data-session-id={sessionId}><PaneHeader controls={controls} icon={kind==='main'?<MessagesSquare size={15}/>:<Sparkles size={15}/>} actions={kind==='temporary'&&<button className="icon-button" aria-label={t("清空临时对话", "Clear temporary chat")} onClick={()=>void clear()}><Trash2 size={14}/></button>}>{branches}</PaneHeader><div className="pane-scroll chat-scroll" ref={scroll} onScroll={()=>{const node=scroll.current!;nearBottom.current=node.scrollHeight-node.scrollTop-node.clientHeight<60;const top=node.scrollTop;clearTimeout(scrollSave.current);scrollSave.current=setTimeout(()=>{if(active.current)update(previous=>({...previous,chatPositions:{...previous.chatPositions,[sessionId]:top}}));},150);}}><ContentZoom percent={controls.state.zoomPercent}>{cursor&&<button className="load-history" onClick={()=>void older()}><RotateCcw size={12}/>{t("加载更早消息", "Load earlier messages")}</button>}{!turns.length&&!live&&<div className="chat-empty">{kind==='main'?<MessagesSquare size={30}/>:<Sparkles size={30}/>}<h3>{kind==='main'?t("与文档一起思考", "Think with your documents"):t("把小问题留在这里", "Keep quick questions here")}</h3><p>{kind==='main'?t("梳理结构、深入讨论，或生成一份阅读件。", "Explore the structure, discuss ideas or create a reading guide."):t("继承主对话中已完成的记忆，保留自己的追问历史。", "Use completed main-chat memory and keep a separate follow-up history.")}</p>{kind==='temporary'&&<small>{t("每次提问读取最新主记忆 · 不回写主对话", "Each question uses the latest main memory · Main chat stays unchanged")}</small>}</div>}{turns.map(turn=><article className="turn" key={turn.id}><div className="user-message">{turn.question}</div><AttachmentPreview attachments={turn.attachmentIds.map(id=>attachmentFiles[id]!).filter(Boolean)}/>{turn.selection&&<SelectionPreview committed selection={turn.selection} onOpen={openSource}/>} <div className="assistant-message"><MarkdownViewer text={turn.answer}/></div><div className="citations">{turn.sourceAnchors.slice(0,8).map((anchor,index)=><CitationLink key={index} anchor={anchor} onOpen={openSource}/>)}</div></article>)}{live&&!turns.some(turn=>turn.runId===live.id)&&<article className="turn live-turn"><div className="user-message">{live.question}</div>{live.selection&&<SelectionPreview committed selection={live.selection} onOpen={openSource}/>} {live.revision!==undefined&&<div className="context-note">{kind==='temporary'?t('主记忆版本 {revision}','Main memory revision {revision}',{revision:live.revision}):t('会话版本 {revision}','Session revision {revision}',{revision:live.revision})}{live.summaryCount?t(' · 摘要覆盖 {count} 轮',' · Summary covers {count} turns',{count:live.summaryCount}):''}</div>}<div className="assistant-message"><MarkdownViewer text={live.text}/>{['queued','running'].includes(live.status)&&<span className="working"><span className="pulse-dot"/>{live.label?progressLabel(live.label):(live.status==='queued'?t("排队中", "Queued"):t("正在阅读", "Reading"))}</span>}</div>{live.error&&<p className="error">{chatError(live.error)}<small>{t("部分输出未加入会话记忆。", "Partial output was not added to chat memory.")}</small></p>}</article>}{artifactFiles.length>0&&<details className="artifact-list"><summary><FileOutput size={13}/>{t('会话生成文件（{count}）','Session files ({count})',{count:artifactFiles.length})}</summary>{artifactFiles.map(file=><button key={file.id} onClick={()=>void openArtifact(file.id)}>{file.relativePath.split('/').at(-1)}</button>)}</details>}{error&&<p className="error" role="alert">{chatError(error)}</p>}</ContentZoom></div><Composer pending={Boolean(state.submissions[sessionId]&&!state.submissions[sessionId]!.runId)} onRetry={submit} allowArtifactWrites={Boolean(state.artifactWrites[sessionId])} onArtifactWrites={allowed=>update(previous=>({...previous,artifactWrites:{...previous.artifactWrites,[sessionId]:allowed}}))} workspaceId={workspaceId} sessionId={sessionId} voiceEnabled={!controls.state.collapsed} attachments={state.attachments[sessionId]??[]} onRemoveAttachment={id=>update(previous=>({...previous,attachments:{...previous.attachments,[sessionId]:(previous.attachments[sessionId]??[]).filter(item=>item.id!==id)}}))} selection={state.selections[sessionId]} onRemoveSelection={()=>update(previous=>{const selections={...previous.selections};delete selections[sessionId];return{...previous,selections};})} kind={kind} value={draft} onChange={value=>update(previous=>({...previous,drafts:{...previous.drafts,[sessionId]:value}}))} onSubmit={submit} onCancel={cancel} busy={busy} models={profiles} provider={provider} onProvider={value=>update(previous=>({...previous,providers:{...previous.providers,[kind]:value}}))} effort={effort} onEffort={value=>update(previous=>({...previous,efforts:{...previous.efforts,[kind]:value}}))} onSettings={onSettings}/></section>;
}
