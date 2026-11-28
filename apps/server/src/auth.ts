import { randomBytes,timingSafeEqual } from 'node:crypto';
import type { FastifyInstance,FastifyRequest } from 'fastify';
import { ReaderError } from '../../../packages/contracts/src/errors.js';
import type { Actor,WorkspaceId } from '../../../packages/contracts/src/ids.js';
import type { WorkspaceService } from '../../../packages/core/src/workspaces/service.js';
export function normalizeRequestPath(url:string):string{
  const raw=(url??'/').split('?')[0]??'/';
  let decoded:string;
  try{decoded=decodeURIComponent(raw);}
  catch{throw new ReaderError('INVALID_REQUEST','请求路径编码无效',400);}
  if(decoded.includes('\0')||decoded.includes('\\'))throw new ReaderError('INVALID_REQUEST','请求路径无效',400);
  return decoded.replace(/\/{2,}/g,'/');
}
export function isApiOrMcpRequest(request:FastifyRequest):boolean{
  const routeUrl=request.routeOptions?.url??'';
  if(routeUrl==='/api'||routeUrl.startsWith('/api/')||routeUrl==='/mcp'||routeUrl.startsWith('/mcp/'))return true;
  try{
    const pathname=normalizeRequestPath(request.raw.url??request.url);
    return pathname==='/api'||pathname.startsWith('/api/')||pathname==='/mcp'||pathname.startsWith('/mcp/');
  }catch{
    return true;
  }
}
function isPublicReadPath(pathname:string,routeUrl:string,method:string):boolean{
  if(!['GET','HEAD','OPTIONS'].includes(method))return false;
  if(routeUrl==='/api'||routeUrl.startsWith('/api/')||routeUrl==='/mcp'||routeUrl.startsWith('/mcp/'))return false;
  if(pathname==='/api'||pathname.startsWith('/api/')||pathname==='/mcp'||pathname.startsWith('/mcp/'))return false;
  return pathname==='/'||pathname==='/index.html'||pathname==='/health'||pathname==='/favicon.ico'||pathname.startsWith('/assets/')||pathname.startsWith('/pdfjs/')||pathname.startsWith('/voice/');
}
export async function authorizeWorkspace(workspaces:WorkspaceService,workspaceId:WorkspaceId,actor:Actor):Promise<void>{
  if(!workspaceId)throw new ReaderError('WORKSPACE_REQUIRED','请先选择工作区',409);
  if(!(await workspaces.listRecent(actor)).some(workspace=>workspace.id===workspaceId))throw new ReaderError('WORKSPACE_DENIED','工作区不属于此调用者',403);
}
export class Authentication {
  readonly token=randomBytes(32).toString('base64url');
  readonly code=randomBytes(32).toString('base64url');
  private codeAvailable=true;
  private codeExpires=Date.now()+5*60*1000;
  private cookies=new Map<string,number>();
  url='';
  private equal(a:string,b:string){const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
  private cookieValue(request:FastifyRequest){
    return request.headers.cookie?.split(';').map(part=>part.trim()).find(part=>part.startsWith('reader_session='))?.slice('reader_session='.length);
  }
  private pruneCookies(now:number){for(const [token,expires] of this.cookies)if(expires<=now)this.cookies.delete(token);}
  actor(request:FastifyRequest):Actor{
    const authorization=request.headers.authorization??'';
    if(authorization.startsWith('Bearer ')&&this.equal(authorization.slice(7),this.token))return {callerId:'local-owner',transport:'http'};
    const cookie=this.cookieValue(request);
    if(cookie&&(this.cookies.get(cookie)??0)>Date.now())return {callerId:'local-owner',transport:'web'};
    throw new ReaderError('AUTHENTICATION_REQUIRED','请通过本机启动地址连接工作台',401);
  }
  attach(app:FastifyInstance){
    app.addHook('onRequest',async(request,reply)=>{
      const expected=new URL(this.url);
      if(request.headers.host!==expected.host)throw new ReaderError('HOST_DENIED','请求 Host 不匹配',403);
      if(request.headers.origin&&request.headers.origin!==expected.origin)throw new ReaderError('ORIGIN_DENIED','请求来源不匹配',403);
      if(request.headers['sec-fetch-site']==='cross-site')throw new ReaderError('ORIGIN_DENIED','不接受跨站请求',403);
      const rawUrl=request.raw.url??request.url;
      const pathname=normalizeRequestPath(rawUrl);
      const routeUrl=request.routeOptions?.url??'';
      if(rawUrl.split('?')[0]==='/api/v1/auth/bootstrap'&&pathname==='/api/v1/auth/bootstrap'&&routeUrl==='/api/v1/auth/bootstrap'&&request.method==='POST')return;
      if(isPublicReadPath(pathname,routeUrl,request.method))return;
      const actor=this.actor(request);
      if(actor.transport==='web'){
        const cookie=this.cookieValue(request),now=Date.now(),expires=cookie?this.cookies.get(cookie)??0:0;
        if(cookie&&expires>now&&expires-now<6*3600*1000){this.cookies.set(cookie,now+12*3600*1000);reply.header('set-cookie','reader_session='+cookie+'; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200');}
      }
      if(actor.transport==='web'&&!['GET','HEAD','OPTIONS'].includes(request.method)&&request.headers.origin!==expected.origin)throw new ReaderError('ORIGIN_DENIED','浏览器写请求需要同源 Origin',403);
    });
    app.post('/api/v1/auth/bootstrap',async(request,reply)=>{
      if(request.headers.origin!==new URL(this.url).origin)throw new ReaderError('ORIGIN_DENIED','引导请求需要同源 Origin',403);
      const code=(request.body as {code?:unknown}|null)?.code;
      if(!this.codeAvailable||Date.now()>this.codeExpires||typeof code!=='string'||!this.equal(code,this.code))throw new ReaderError('BOOTSTRAP_EXPIRED','启动链接已过期或已使用，请重新连接',401);
      this.codeAvailable=false;const now=Date.now();this.pruneCookies(now);const cookie=randomBytes(32).toString('base64url');this.cookies.set(cookie,now+12*3600*1000);
      reply.header('set-cookie','reader_session='+cookie+'; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200');
      return {redirect:'/'};
    });
  }
}
