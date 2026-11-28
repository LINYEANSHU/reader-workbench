import type {FastifyInstance} from 'fastify';
import type {SessionService} from '../../../../packages/core/src/sessions/service.js';
import type {WorkspaceService} from '../../../../packages/core/src/workspaces/service.js';
import type {WorkspaceId,SessionId} from '../../../../packages/contracts/src/ids.js';
import {ReaderError} from '../../../../packages/contracts/src/errors.js';
import {authorizeWorkspace,type Authentication} from '../auth.js';
interface SessionParams {id:WorkspaceId;sessionId:SessionId}
export function sessionRoutes(app:FastifyInstance,sessions:SessionService,workspaces:WorkspaceService,auth:Authentication){
  const prefix='/api/v1/workspaces/:id/sessions';
  app.get<{Params:{id:WorkspaceId}}>(prefix,async request=>{await authorizeWorkspace(workspaces,request.params.id,auth.actor(request));return sessions.list(request.params.id);});
  app.post<{Params:{id:WorkspaceId};Body:{title?:string}}>(prefix,async request=>{
    await authorizeWorkspace(workspaces,request.params.id,auth.actor(request));
    const title=request.body?.title??'阅读会话';
    if(typeof title!=='string')throw new ReaderError('INVALID_ARGUMENT','标题必须是文字');
    return sessions.createMain(request.params.id,title);
  });
  app.get<{Params:SessionParams}>(prefix+'/:sessionId',async request=>{await authorizeWorkspace(workspaces,request.params.id,auth.actor(request));return sessions.get(request.params.id,request.params.sessionId);});
  app.put<{Params:SessionParams;Body:{archived:boolean}}>(prefix+'/:sessionId/archive',async request=>{
    const actor=auth.actor(request);await authorizeWorkspace(workspaces,request.params.id,actor);
    if(typeof request.body?.archived!=='boolean')throw new ReaderError('INVALID_ARGUMENT','archived 必须为布尔值');
    return sessions.setArchived(request.params.id,request.params.sessionId,request.body.archived,actor);
  });
  app.get<{Params:SessionParams;Querystring:{cursor?:string}}>(prefix+'/:sessionId/history',async request=>{await authorizeWorkspace(workspaces,request.params.id,auth.actor(request));return sessions.getHistory(request.params.id,request.params.sessionId,request.query.cursor);});
  app.post<{Params:SessionParams}>(prefix+'/:sessionId/temporary',async request=>{await authorizeWorkspace(workspaces,request.params.id,auth.actor(request));return sessions.createTemporary(request.params.id,request.params.sessionId);});
  app.post<{Params:SessionParams}>(prefix+'/:sessionId/clear',async request=>{
    const actor=auth.actor(request);await authorizeWorkspace(workspaces,request.params.id,actor);
    await sessions.clearTemporary(request.params.id,request.params.sessionId,actor);return {cleared:true};
  });
}
