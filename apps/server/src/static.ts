import type {FastifyInstance} from 'fastify';import fastifyStatic from '@fastify/static';import {join} from 'node:path';import {access} from 'node:fs/promises';import {packageRoot} from '../../../packages/core/src/runtime/resources.js';import {isApiOrMcpRequest} from './auth.js';
export async function serveWeb(app:FastifyInstance){
 const root=join(await packageRoot(),'apps','web','dist');try{await access(join(root,'index.html'));}catch{return false;}
 app.addHook('onSend',async(request,reply,payload)=>{if(!isApiOrMcpRequest(request)){if(!reply.hasHeader('content-security-policy'))reply.header('content-security-policy',"default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'");if(!reply.hasHeader('x-content-type-options'))reply.header('x-content-type-options','nosniff');}return payload;});
 await app.register(fastifyStatic,{root,prefix:'/',index:'index.html',maxAge:'1h'});return true;
}
