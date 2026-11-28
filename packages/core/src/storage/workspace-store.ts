import type {DatabaseSync} from 'node:sqlite';
import {lstat,rm} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import type {WorkspaceStore,DocumentStorePort,SessionStorePort,RunStorePort,AttachmentStorePort} from '../../../contracts/src/storage.js';
import type {RunRecord,RunEvent} from '../../../contracts/src/runs.js';
import type {WorkspaceId,SessionId,RunScope,RunId} from '../../../contracts/src/ids.js';
import type {UiState} from '../../../contracts/src/ui-state.js';
import {openDatabase} from './database.js';
import type {DocumentRef,DocumentBlock,SearchHit,StoredDocument,Attachment} from '../../../contracts/src/documents.js';
import type {SessionRecord,SessionSnapshot,CommittedTurn} from '../../../contracts/src/sessions.js';
import {ReaderError} from '../../../contracts/src/errors.js';
import type {ArtifactRecord} from '../../../contracts/src/artifacts.js';
import type {ArtifactStorePort} from '../../../contracts/src/storage.js';
import {memorySearchScore} from '../../../contracts/src/document-memory.js';
export class SqliteWorkspaceStore implements WorkspaceStore {
  private scopes=new Map<RunId,{scope:RunScope;references:number}>();
  bindScope(scope:RunScope):()=>void{
    this.checkWorkspace(scope.workspaceId);const previous=this.scopes.get(scope.runId);
    if(previous&&JSON.stringify(previous.scope)!==JSON.stringify(scope))throw new ReaderError('TOOL_SCOPE_DENIED','运行身份不匹配',403);
    const entry=previous??{scope:structuredClone(scope),references:0};entry.references++;this.scopes.set(scope.runId,entry);
    let released=false;return()=>{if(released)return;released=true;if(--entry.references===0)this.scopes.delete(scope.runId);};
  }
  async authorizeScope(scope:RunScope):Promise<SessionRecord>{
    const trusted=this.scopes.get(scope.runId);
    if(!trusted||JSON.stringify(trusted.scope)!==JSON.stringify(scope)||scope.workspaceId!==this.workspaceId)throw new ReaderError('TOOL_SCOPE_DENIED','该运行没有此会话的写权限',403);
    const session=await this.sessions.getSession(scope.sessionId);
    if(session.callerId&&session.callerId!==scope.actor.callerId)throw new ReaderError('TOOL_SCOPE_DENIED','会话调用者不匹配',403);
    return session;
  }
  setReadRevisions(scope:RunScope,revisions:Record<string,number>):RunScope{
    const entry=this.scopes.get(scope.runId);
    if(!entry||JSON.stringify(entry.scope)!==JSON.stringify(scope))throw new ReaderError('TOOL_SCOPE_DENIED','运行身份不匹配',403);
    const own=this.readSession(scope.sessionId),allowed=new Set([own.id,own.parentMainSessionId]);
    for(const [id,revision] of Object.entries(revisions))if(!allowed.has(id as SessionId)||!Number.isSafeInteger(revision)||revision<0||revision>this.readSession(id as SessionId).revision)throw new ReaderError('TOOL_SCOPE_DENIED','归档读取版本不属于当前运行',403);
    entry.scope={...structuredClone(scope),readRevisions:structuredClone(revisions)};return structuredClone(entry.scope);
  }
  private readSession(id:SessionId):SessionRecord{
    const row=this.database.prepare('SELECT data FROM sessions WHERE id=?').get(id) as {data:string}|undefined;
    if(!row)throw new ReaderError('SESSION_UNAVAILABLE','此工作区中不存在该会话',404);return JSON.parse(row.data) as SessionRecord;
  }
  private readTurns(id:SessionId,revision?:number):CommittedTurn[]{
    const session=this.readSession(id);
    const rows=this.database.prepare('SELECT data FROM session_turns WHERE session_id=? AND epoch=? AND revision<=? ORDER BY revision').all(id,session.epoch??0,revision??session.revision) as {data:string}[];
    return rows.map(row=>JSON.parse(row.data) as CommittedTurn);
  }
  readonly sessions:SessionStorePort={
    createSession:async session=>{
      this.checkWorkspace(session.workspaceId);
      if(session.parentMainSessionId){const parent=this.readSession(session.parentMainSessionId);if(parent.kind!=='main')throw new ReaderError('INVALID_PARENT_SESSION','临时会话必须继承主会话');}
      this.database.prepare('INSERT INTO sessions(id,parent_id,data) VALUES(?,?,?)').run(session.id,session.parentMainSessionId??null,JSON.stringify(session));
    },
    listSessions:async()=> (this.database.prepare('SELECT data FROM sessions ORDER BY rowid').all() as {data:string}[]).map(row=>JSON.parse(row.data) as SessionRecord),
    getSession:async id=>this.readSession(id),
    getCommittedTurns:async(id,revision)=>this.readTurns(id,revision),
    snapshot:async id=>this.transaction(()=>{
      const session=this.readSession(id),turns=this.readTurns(id,session.revision);
      const summary=this.database.prepare('SELECT data FROM session_summaries WHERE session_id=?').get(id) as {data:string}|undefined;
      const state=this.database.prepare('SELECT data FROM session_tool_state WHERE session_id=?').get(id) as {data:string}|undefined;
      return {session,turns,summary:summary?JSON.parse(summary.data):null,toolState:state?JSON.parse(state.data):{}} as SessionSnapshot;
    }),
    completeOwnTurn:async(scope,turn,signal)=>{
      await this.authorizeScope(scope);
      if(turn.runId!==scope.runId)throw new ReaderError('TOOL_SCOPE_DENIED','轮次不属于该运行',403);
      if(turn.sourceAnchors.some(anchor=>anchor.workspaceId!==scope.workspaceId))throw new ReaderError('TOOL_SCOPE_DENIED','来源引用不能越过工作区',403);
      return this.transaction(()=>{
        signal?.throwIfAborted();
        const session=this.readSession(scope.sessionId);
        const previous=this.database.prepare('SELECT session_id,revision FROM session_turns WHERE run_id=?').get(scope.runId) as {session_id:string;revision:number}|undefined;
        if(previous){if(previous.session_id!==scope.sessionId)throw new ReaderError('TOOL_SCOPE_DENIED','轮次不能写入其他会话',403);return previous.revision;}
        session.revision++;const committed={...structuredClone(turn),revision:session.revision};
        this.database.prepare('INSERT INTO session_turns(id,session_id,run_id,revision,epoch,data) VALUES(?,?,?,?,?,?)').run(turn.id,scope.sessionId,scope.runId,session.revision,session.epoch??0,JSON.stringify(committed));
        this.database.prepare('UPDATE sessions SET data=? WHERE id=?').run(JSON.stringify(session),session.id);return session.revision;
      });
    },
    saveOwnSummary:async(scope,summary)=>{
      await this.authorizeScope(scope);
      this.transaction(()=>{
        const session=this.readSession(scope.sessionId),turns=this.readTurns(scope.sessionId),ids=new Set(turns.map(turn=>turn.id));
        if(summary.revision!==session.revision||summary.turnIds.some(id=>!ids.has(id)))throw new ReaderError('SUMMARY_SCOPE_DENIED','摘要覆盖范围不属于当前会话版本',403);
        if(summary.parentTurnIds?.length){
          if(session.kind!=='temporary'||!session.parentMainSessionId||summary.parentRevision===undefined)throw new ReaderError('SUMMARY_SCOPE_DENIED','摘要父来源无效',403);
          const parent=this.readSession(session.parentMainSessionId);
          if(summary.parentRevision>parent.revision||summary.parentRevision<0)throw new ReaderError('SUMMARY_SCOPE_DENIED','摘要引用尚未提交的父轮次',403);
          const parentIds=new Set(this.readTurns(parent.id,summary.parentRevision).map(turn=>turn.id));
          if(summary.parentTurnIds.some(id=>!parentIds.has(id)))throw new ReaderError('SUMMARY_SCOPE_DENIED','摘要父来源不属于该分支',403);
        }
        this.database.prepare('INSERT INTO session_summaries(session_id,data) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET data=excluded.data').run(scope.sessionId,JSON.stringify(summary));
      });
    },
    saveOwnToolState:async(scope,state)=>{
      await this.authorizeScope(scope);
      this.database.prepare('INSERT INTO session_tool_state(session_id,data) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET data=excluded.data').run(scope.sessionId,JSON.stringify(state));
    },
    clearTemporary:async(id,actor)=>{
      const session=this.readSession(id);
      if(session.kind!=='temporary')throw new ReaderError('TOOL_SCOPE_DENIED','此操作只能清空临时会话',403);
      if(session.callerId!==actor.callerId)throw new ReaderError('TOOL_SCOPE_DENIED','会话调用者不匹配',403);
      if([...this.scopes.values()].some(entry=>entry.scope.sessionId===id))throw new ReaderError('SESSION_BUSY','请先取消或等待当前临时运行',409);
      this.transaction(()=>{
        const activeRun=this.database.prepare("SELECT 1 FROM runs WHERE session_id=? AND json_extract(data,'$.status') IN ('queued','running') LIMIT 1").get(id);
        if(activeRun)throw new ReaderError('SESSION_BUSY','请先取消或等待当前临时运行',409);
        const runIds=(this.database.prepare('SELECT id FROM runs WHERE session_id=?').all(id) as {id:string}[]).map(row=>row.id);
        session.epoch=(session.epoch??0)+1;session.revision++;
        this.database.prepare('UPDATE sessions SET data=? WHERE id=?').run(JSON.stringify(session),id);
        this.database.prepare('DELETE FROM session_summaries WHERE session_id=?').run(id);
        this.database.prepare('DELETE FROM session_tool_state WHERE session_id=?').run(id);
        this.database.prepare('DELETE FROM session_turns WHERE session_id=?').run(id);
        this.database.prepare('DELETE FROM run_events WHERE run_id IN (SELECT id FROM runs WHERE session_id=?)').run(id);
        this.database.prepare('DELETE FROM run_contexts WHERE run_id IN (SELECT id FROM runs WHERE session_id=?)').run(id);
        for(const runId of runIds)this.database.prepare("DELETE FROM records WHERE domain='tool-executions' AND id>=? AND id<?").run(runId+':',runId+';');
        this.database.prepare('DELETE FROM runs WHERE session_id=?').run(id);
        this.database.prepare("DELETE FROM records WHERE domain='attachments' AND json_extract(data,'$.sessionId')=?").run(id);
      });
      if(/^[a-zA-Z0-9_-]+$/.test(id)){
        const attachmentsRoot=join(this.internalDir,'attachments'),target=join(attachmentsRoot,id);
        try{
          const parentInfo=await lstat(attachmentsRoot);
          if(!parentInfo.isSymbolicLink()){
            const targetInfo=await lstat(target);
            if(!targetInfo.isSymbolicLink())await rm(target,{recursive:true,force:true});
          }
        }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      }
    }
  };
  readonly documents:DocumentStorePort={
    get:async ref=>{this.checkWorkspace(ref.workspaceId);const saved=this.getRecord<StoredDocument>('documents',ref.documentId+':'+ref.version);return saved?.record.workspaceId===this.workspaceId?saved:null;},
    meta:async ref=>{this.checkWorkspace(ref.workspaceId);const row=this.database.prepare("SELECT json_remove(data,'$.parsed') AS data FROM records WHERE domain='documents' AND id=?").get(ref.documentId+':'+ref.version) as {data:string}|undefined;const saved=row?JSON.parse(row.data) as StoredDocument:null;return saved?.record.workspaceId===this.workspaceId?saved:null;},
    generation:ref=>this.documentGenerations.get(ref.documentId+':'+ref.version)??0,
    save:async document=>{this.checkWorkspace(document.record.workspaceId);const id=document.record.documentId+':'+document.record.version;this.putRecord('documents',id,document);this.documentGenerations.set(id,(this.documentGenerations.get(id)??0)+1);},
    list:async()=>this.listRecords<StoredDocument>('documents'),
    index:async(ref,blocks)=>this.indexDocument(ref,blocks),
    search:async(ref,query,limit)=>this.searchDocument(ref,query,limit)
  };
  // Context messages (history, page images) can be megabytes. They live in run_contexts and are written
  // once per messages array, so streaming saves only rewrite the small run row.
  private storedRunMessages=new WeakMap<object,RunId>();
  private documentGenerations=new Map<string,number>();
  private runRow(record:RunRecord):string{return JSON.stringify(record.context?.messages?{...record,context:{...record.context,messages:undefined}}:record);}
  private hydrateRun(data:string):RunRecord{
    const record=JSON.parse(data) as RunRecord;
    if(record.context&&!record.context.messages){const row=this.database.prepare('SELECT data FROM run_contexts WHERE run_id=?').get(record.id) as {data:string}|undefined;record.context.messages=row?JSON.parse(row.data):[];}
    return record;
  }
  private writeRun(record:RunRecord,write:(data:string)=>void){
    const messages=record.context?.messages,pending=messages&&this.storedRunMessages.get(messages)!==record.id?messages:undefined;
    if(!pending){write(this.runRow(record));return;}
    this.transaction(()=>{write(this.runRow(record));this.database.prepare('INSERT INTO run_contexts(run_id,data) VALUES(?,?) ON CONFLICT(run_id) DO UPDATE SET data=excluded.data').run(record.id,JSON.stringify(pending));});
    this.storedRunMessages.set(pending,record.id);
  }
  readonly runs:RunStorePort={
    get:async id=>{
      const row=this.database.prepare('SELECT data FROM runs WHERE id=?').get(id) as {data:string}|undefined;
      if(!row)throw new ReaderError('RUN_UNAVAILABLE','此工作区中不存在该运行',404);return this.hydrateRun(row.data);
    },
    create:async record=>{
      this.checkWorkspace(record.workspaceId);this.readSession(record.sessionId);
      this.writeRun(record,data=>this.database.prepare('INSERT INTO runs(id,session_id,request_key,data) VALUES(?,?,?,?)').run(record.id,record.sessionId,JSON.stringify([record.sessionId,record.callerId,record.requestId]),data));
    },
    save:async record=>{this.checkWorkspace(record.workspaceId);this.writeRun(record,data=>this.database.prepare('UPDATE runs SET data=? WHERE id=?').run(data,record.id));},
    list:async()=> (this.database.prepare('SELECT data FROM runs ORDER BY rowid').all() as {data:string}[]).map(row=>this.hydrateRun(row.data)),
    findByRequest:async(sessionId,callerId,requestId)=>{
      const row=this.database.prepare('SELECT data FROM runs WHERE request_key=?').get(JSON.stringify([sessionId,callerId,requestId])) as {data:string}|undefined;
      return row?this.hydrateRun(row.data):null;
    },
    status:async id=>{
      const row=this.database.prepare("SELECT json_extract(data,'$.status') AS status FROM runs WHERE id=?").get(id) as {status:RunRecord['status']}|undefined;
      if(!row)throw new ReaderError('RUN_UNAVAILABLE','此工作区中不存在该运行',404);return row.status;
    },
    prune:async(sessionId,keep)=>{
      // Finished runs beyond the latest `keep` of a session drop their bulky details: the context snapshot, streamed
      // text and progress events, and raw tool results. Records, partial and final answers and final events stay.
      const old=this.database.prepare("SELECT id FROM runs WHERE session_id=? AND json_extract(data,'$.status') IN ('completed','failed','cancelled') AND json_extract(data,'$.pruned') IS NULL AND rowid NOT IN (SELECT rowid FROM runs WHERE session_id=? ORDER BY rowid DESC LIMIT ?)").all(sessionId,sessionId,Math.max(0,keep)) as {id:string}[];
      if(!old.length)return 0;
      this.transaction(()=>{for(const {id} of old){
        this.database.prepare('DELETE FROM run_contexts WHERE run_id=?').run(id);
        this.database.prepare("DELETE FROM run_events WHERE run_id=? AND json_extract(data,'$.kind') IN ('delta','progress','context','tool-start','tool-result')").run(id);
        this.database.prepare("DELETE FROM records WHERE domain='tool-executions' AND id>=? AND id<?").run(id+':',id+';');
        this.database.prepare("UPDATE runs SET data=json_set(json_remove(data,'$.context.messages'),'$.pruned',json('true')) WHERE id=?").run(id);
      }});
      return old.length;
    },
    appendEvent:async event=>{
      this.checkWorkspace(event.workspaceId);
      this.transaction(()=>{
        const row=this.database.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM run_events WHERE run_id=?').get(event.runId) as {seq:number};
        event.seq=row.seq+1;
        this.database.prepare('INSERT INTO run_events(run_id,seq,data) VALUES(?,?,?)').run(event.runId,event.seq,JSON.stringify(event));
      });
    },
    readEvents:async(id,after)=> (this.database.prepare('SELECT data FROM run_events WHERE run_id=? AND seq>? ORDER BY seq').all(id,after) as {data:string}[]).map(row=>JSON.parse(row.data) as RunEvent),
    setStatus:async(id,status,error)=>{
      const record=await this.runs.get(id);record.status=status;if(error)record.error=error;await this.runs.save(record);
    }
  };
  readonly artifacts:ArtifactStorePort={
    get:async id=>{const row=this.database.prepare('SELECT data FROM artifacts WHERE id=?').get(id) as {data:string}|undefined;return row?JSON.parse(row.data) as ArtifactRecord:null;},
    save:async record=>{this.checkWorkspace(record.workspaceId);this.database.prepare('INSERT INTO artifacts(id,session_id,data) VALUES(?,?,?)').run(record.id,record.sessionId,JSON.stringify(record));},
    list:async sessionId=>{const rows=sessionId?this.database.prepare('SELECT data FROM artifacts WHERE session_id=? ORDER BY rowid').all(sessionId):this.database.prepare('SELECT data FROM artifacts ORDER BY rowid').all();return(rows as {data:string}[]).map(row=>JSON.parse(row.data) as ArtifactRecord);}
  };
  readonly attachments:AttachmentStorePort={get:async id=>this.getRecord<Attachment>('attachments',id),save:async record=>{this.checkWorkspace(record.workspaceId);this.putRecord('attachments',record.id,record);},list:async sessionId=>this.listRecords<Attachment>('attachments').filter(record=>record.sessionId===sessionId)};
  private checkWorkspace(workspaceId:WorkspaceId){if(workspaceId!==this.workspaceId)throw new Error('Workspace mismatch');}
  private database:DatabaseSync;private internalDir:string;private closed=false;
  constructor(readonly workspaceId:WorkspaceId,file:string){this.internalDir=dirname(file);this.database=openDatabase(file);const identity=this.getRecord<{workspaceId:WorkspaceId}>('workspace','identity');if(identity&&identity.workspaceId!==workspaceId){this.database.close();throw new ReaderError('WORKSPACE_STORAGE_MISMATCH','内部存储属于其他工作区，原记录已保留');}if(!identity)this.putRecord('workspace','identity',{workspaceId});}
  async saveUiState(clientId:string,state:UiState){
    this.database.prepare('INSERT INTO ui_state(client_id,data) VALUES(?,?) ON CONFLICT(client_id) DO UPDATE SET data=excluded.data').run(clientId,JSON.stringify(state));
  }
  async getUiState(clientId:string):Promise<UiState|null>{
    const row=this.database.prepare('SELECT data FROM ui_state WHERE client_id=?').get(clientId) as {data:string}|undefined;
    return row?JSON.parse(row.data) as UiState:null;
  }
  getRecord<T>(domain:string,id:string):T|null{
    const row=this.database.prepare('SELECT data FROM records WHERE domain=? AND id=?').get(domain,id) as {data:string}|undefined;
    return row?JSON.parse(row.data) as T:null;
  }
  putRecord(domain:string,id:string,value:unknown){this.database.prepare('INSERT INTO records(domain,id,data) VALUES(?,?,?) ON CONFLICT(domain,id) DO UPDATE SET data=excluded.data').run(domain,id,JSON.stringify(value));}
  listRecords<T>(domain:string):T[]{return (this.database.prepare('SELECT data FROM records WHERE domain=? ORDER BY rowid').all(domain) as {data:string}[]).map(row=>JSON.parse(row.data) as T);}
  recordEntries<T>(domain:string):Array<{id:string;value:T}>{return(this.database.prepare('SELECT id,data FROM records WHERE domain=? ORDER BY rowid').all(domain) as {id:string;data:string}[]).map(row=>({id:row.id,value:JSON.parse(row.data) as T}));}
  deleteRecord(domain:string,id:string){this.database.prepare('DELETE FROM records WHERE domain=? AND id=?').run(domain,id);}
  indexDocument(ref:DocumentRef,blocks:DocumentBlock[]){
    if(ref.workspaceId!==this.workspaceId)throw new Error('Workspace mismatch');
    this.transaction(()=>{
      this.database.prepare('DELETE FROM document_blocks WHERE document_id=? AND version=?').run(ref.documentId,ref.version);
      this.database.prepare('DELETE FROM document_index WHERE document_id=? AND version=?').run(ref.documentId,ref.version);
      const insert=this.database.prepare('INSERT INTO document_blocks(document_id,version,block_id,text,anchor) VALUES(?,?,?,?,?)');
      for(const block of blocks)insert.run(ref.documentId,ref.version,block.id,block.text,JSON.stringify(block.anchor));
    });
  }
  searchDocument(ref:DocumentRef,query:string,limit:number):SearchHit[]{
    if(ref.workspaceId!==this.workspaceId)throw new Error('Workspace mismatch');
    if(query.length>1000||!query.trim())return [];
    // Rank only this document version's stored blocks via the indexed primary key, falling back to legacy FTS rows.
    let rows=this.database.prepare('SELECT text,anchor FROM document_blocks WHERE document_id=? AND version=?').all(ref.documentId,ref.version) as {text:string;anchor:string}[];
    if(!rows.length)rows=this.database.prepare('SELECT text,anchor FROM document_index WHERE document_id=? AND version=?').all(ref.documentId,ref.version) as {text:string;anchor:string}[];
    return rows.map(row=>({text:row.text,anchor:JSON.parse(row.anchor),score:memorySearchScore(row.text,query)})).filter(hit=>hit.score>0).sort((a,b)=>b.score-a.score).slice(0,Math.max(1,Math.min(limit,100)));
  }
  transaction<T>(callback:()=>T):T{this.database.exec('BEGIN IMMEDIATE');try{const result=callback();this.database.exec('COMMIT');return result;}catch(error){try{this.database.exec('ROLLBACK');}catch{}throw error;}}
  async close(){if(!this.closed){this.database.close();this.closed=true;}}
}
