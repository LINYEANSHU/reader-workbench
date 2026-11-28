import type {FastifyInstance} from 'fastify';
import type {WorkspaceService} from '../../../../packages/core/src/workspaces/service.js';
import type {WorkspaceId} from '../../../../packages/contracts/src/ids.js';
import type {UiState} from '../../../../packages/contracts/src/ui-state.js';
import {authorizeWorkspace,type Authentication} from '../auth.js';
export function uiStateRoutes(app:FastifyInstance,service:WorkspaceService,auth:Authentication){
  app.get<{Params:{clientId:string};Querystring:{workspaceId:WorkspaceId}}>('/api/v1/ui-state/:clientId',async request=>{await authorizeWorkspace(service,request.query.workspaceId,auth.actor(request));return service.getUiState(request.query.workspaceId,request.params.clientId);});
  app.put<{Params:{clientId:string};Body:{workspaceId:WorkspaceId;state:UiState}}>('/api/v1/ui-state/:clientId',async request=>{await authorizeWorkspace(service,request.body?.workspaceId,auth.actor(request));await service.saveUiState(request.body.workspaceId,request.params.clientId,request.body.state);return {saved:true};});
}
