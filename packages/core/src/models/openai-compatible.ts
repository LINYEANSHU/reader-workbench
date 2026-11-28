import type {ModelProvider} from '../../../sdk/src/capabilities.js';
import type {ModelSettings,ModelRequest,ModelEvent,ModelCapabilities,ModelUsageRequest} from '../../../contracts/src/models.js';
import type {CredentialStore} from '../runtime/credentials.js';
import {ReaderError} from '../../../contracts/src/errors.js';
import {parseSSE} from './sse-parser.js';
import {createHash} from 'node:crypto';import {resolveImageLimits,validateImageRequest} from './image-budget.js';
import {inputOnlyCapabilities} from '../../../contracts/src/models.js';
import {estimateTokens,messageTokens} from './tokens.js';
import {isContextOverflow} from './context-window.js';
class CredentialRedactor{
 private pending='';constructor(private secret:string){}
 append(text:string,final=false):string{
  if(!this.secret)return text;
  this.pending=(this.pending+text).replaceAll(this.secret,'[已隐藏凭据]');let hold=0;
  if(!final)for(let count=1;count<Math.min(this.secret.length,this.pending.length+1);count++)if(this.pending.endsWith(this.secret.slice(0,count)))hold=count;
  const result=this.pending.slice(0,this.pending.length-hold);this.pending=this.pending.slice(this.pending.length-hold);return result;
 }
}
async function readBoundedText(response:Response,limit=64*1024):Promise<string>{
 if(!response.body)return '';
 const reader=response.body.getReader(),decoder=new TextDecoder();let text='',bytes=0;
 try{while(bytes<limit){const part=await reader.read();if(part.done)break;const chunk=part.value.subarray(0,limit-bytes);bytes+=chunk.length;text+=decoder.decode(chunk,{stream:true});}text+=decoder.decode();return text;}
 finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
export function completionUrl(baseUrl:string):string{
 let url:URL;try{url=new URL(baseUrl);}catch{throw new ReaderError('MODEL_URL_INVALID','模型 API 地址无效');}
 if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new ReaderError('MODEL_URL_INVALID','模型地址必须为没有凭据和查询参数的 HTTP/HTTPS 地址');
 const path=url.pathname.replace(/\/+$/,'');url.pathname=path.endsWith('/chat/completions')?path:path+'/chat/completions';return url.toString();
}
export function modelProviderIdentity(settings:ModelSettings):string{
 const capabilities=inputOnlyCapabilities(settings.capabilities),endpoint=completionUrl(settings.baseUrl),imageLimits=resolveImageLimits(settings);
 return createHash('sha256').update(JSON.stringify([endpoint,settings.model,capabilities,imageLimits,settings.reasoningFormat])).digest('hex');
}
function sanitizeMessagesForNoTools(messages:ModelRequest['messages']):ModelRequest['messages']{
 const output:ModelRequest['messages']=[];
 for(const raw of messages){
  if(raw.role==='tool'){
   const text=typeof raw.content==='string'?raw.content:JSON.stringify(raw.content);
   output.push({role:'user',content:'[历史工具输出'+(raw.tool_call_id?' '+raw.tool_call_id:'')+']\n'+text});
   continue;
  }
  if(raw.role==='assistant'&&raw.tool_calls?.length){
   const {tool_calls,...rest}=raw;
   const callsText=tool_calls.map(call=>call.function.name+'('+call.function.arguments+')').join(', ');
   const base=typeof rest.content==='string'?rest.content:'';
   const note='[历史工具调用：'+callsText+']';
   output.push({...rest,content:base?base+'\n'+note:note});
   continue;
  }
  output.push(raw);
 }
 return output;
}
export class OpenAICompatibleProvider implements ModelProvider{
 readonly identity:string;readonly imageLimits:import('../../../contracts/src/models.js').ModelImageLimits;
 private effectiveCapabilities:ModelCapabilities;get capabilities(){return this.effectiveCapabilities;}contextWindowSource='application' as const;
 readonly ocrToolId?:string;private settings:ModelSettings;private key:Promise<string>;private endpoint:string;
 constructor(settings:ModelSettings,credentials:CredentialStore,private onUsage?:(report:ModelUsageRequest,startedAt:string)=>Promise<void>){
  this.settings=structuredClone(settings);this.effectiveCapabilities=Object.freeze(inputOnlyCapabilities(settings.capabilities));this.ocrToolId=settings.ocrToolId;this.endpoint=completionUrl(settings.baseUrl);
  this.imageLimits=resolveImageLimits(settings);this.identity=modelProviderIdentity(settings);
  this.key=credentials.getSecret(settings.credentialRef);void this.key.catch(()=>{});
 }
 async resolveCapabilities(signal:AbortSignal):Promise<void>{signal.throwIfAborted();}
 async *generate(request:ModelRequest,signal:AbortSignal):AsyncIterable<ModelEvent>{
  let startedAt:string|undefined,usage:Extract<ModelEvent,{kind:'usage'}>|undefined,completed=false;
  try{
   for await(const event of this.generateResponse(request,signal,()=>{startedAt=new Date().toISOString();})){
    if(event.kind==='usage')usage=event;
    if(event.kind==='done')completed=true;
    yield event;
   }
  }finally{
   if(startedAt&&this.onUsage)try{await this.onUsage({at:new Date().toISOString(),inputTokens:usage?.inputTokens??null,outputTokens:usage?.outputTokens??null,totalTokens:usage?usage.inputTokens+usage.outputTokens:null,cachedInputTokens:usage?.cachedInputTokens??null,uncachedInputTokens:usage?.uncachedInputTokens??null,...(request.contextUsage?{context:{...request.contextUsage,usedTokens:usage?usage.inputTokens:request.contextUsage.usedTokens,estimated:!usage}}:{}),status:completed?'completed':signal.aborted?'cancelled':'failed'},startedAt);}catch{}
  }
 }
 private async *generateResponse(request:ModelRequest,signal:AbortSignal,onSubmitted:()=>void):AsyncIterable<ModelEvent>{
  signal.throwIfAborted();const capabilities=this.capabilities,settings=this.settings;
  if(request.tools.length&&!capabilities.tools)throw new ReaderError('MODEL_TOOLS_UNSUPPORTED','此模型未启用工具调用');
  const images=request.messages.flatMap(message=>typeof message.content==='string'?[]:message.content.filter(item=>item.type==='image_url'));
  if(images.length&&!capabilities.vision)throw new ReaderError('VISION_UNAVAILABLE','所选模型不支持图像，请选择视觉模型或配置 OCR');
  const effort=request.reasoningEffort??capabilities.defaultReasoningEffort;
  if(effort!==undefined&&!capabilities.reasoningEfforts?.includes(effort))throw new ReaderError('REASONING_UNSUPPORTED','所选模型不支持此思考档位');
  if(messageTokens(request.messages,this.imageLimits.imageTokens)+estimateTokens(JSON.stringify(request.tools))+64>capabilities.contextWindow)throw new ReaderError('CONTEXT_LIMIT','本次输入超过 1,000,000 token，请减少文档或上下文');
  const key=await this.key;signal.throwIfAborted();
  const outboundMessages=!capabilities.tools||!request.tools.length?sanitizeMessagesForNoTools(structuredClone(request.messages)):structuredClone(request.messages);
  const body:Record<string,unknown>={model:settings.model,messages:outboundMessages,stream:true,stream_options:{include_usage:true}};
  if(request.tools.length)body.tools=structuredClone(request.tools);
  if(request.tools.length&&request.toolChoice)body.tool_choice=request.toolChoice;
  if(effort!==undefined){body.reasoning_effort=effort;if(settings.reasoningFormat==='deepseek')body.thinking={type:effort==='none'?'disabled':'enabled'};}
  validateImageRequest(request.messages,this.imageLimits,body);
  const timeoutMs=settings.requestTimeoutMs??180000,idleController=new AbortController();
  let idleTimer:ReturnType<typeof setTimeout>|undefined;
  const resetIdle=()=>{clearTimeout(idleTimer);idleTimer=setTimeout(()=>idleController.abort(),timeoutMs);idleTimer.unref?.();};
  const networkSignal=AbortSignal.any([signal,idleController.signal]);
  resetIdle();
  let response:Response;
  onSubmitted();
  try{response=await fetch(this.endpoint,{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json',accept:'text/event-stream'},body:JSON.stringify(body),signal:networkSignal,redirect:'error'});}
  catch(error){clearTimeout(idleTimer);if(signal.aborted)throw signal.reason;if(networkSignal.aborted)throw new ReaderError('MODEL_TIMEOUT','模型请求超时，请降低思考深度或增加超时设置',504,true);throw new ReaderError('MODEL_CONNECTION_FAILED','无法连接模型 API，请检查地址与网络',502,true);}
  if(!response.ok){
   clearTimeout(idleTimer);
   let code='',message='';try{const text=await readBoundedText(response,64*1024);try{const error=(JSON.parse(text) as {error?:{code?:unknown;message?:unknown}}).error;code=typeof error?.code==='string'?error.code:'';message=typeof error?.message==='string'?error.message:'';}catch{message=text;}}catch{}
   if(response.status===401||response.status===403)throw new ReaderError('MODEL_AUTHENTICATION_FAILED','模型 API 凭据无效或无权限',401);
   if(response.status===429)throw new ReaderError('MODEL_RATE_LIMIT','模型 API 请求过于频繁或额度不足，请稍后重试',429,true);
   if(response.status===413){
    if(images.length>0)throw new ReaderError('IMAGE_CONTEXT_LIMIT','请求中的图像体积超过服务端限制，请减少图像或缩小截图',413);
    if(isContextOverflow(0,code,message))throw new ReaderError('CONTEXT_LIMIT','模型端拒绝了超出容量的上下文',400);
    throw new ReaderError('MODEL_API_ERROR','模型网关拒绝了过大的请求体（HTTP 413）',413);
   }
   if(isContextOverflow(response.status,code,message))throw new ReaderError('CONTEXT_LIMIT','模型端拒绝了超出容量的上下文',400);
   throw new ReaderError('MODEL_API_ERROR','模型 API 拒绝请求（HTTP '+response.status+'）',502,response.status>=500);
  }
  if(!response.body||!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')){clearTimeout(idleTimer);void response.body?.cancel().catch(()=>{});throw new ReaderError('MODEL_STREAM_INVALID','模型 API 未返回流式事件',502);}
  const calls=new Map<number,{id:string;name:string;arguments:string}>();let complete=false,finish:string|null=null;const textRedactor=new CredentialRedactor(key),reasoningRedactor=new CredentialRedactor(key);
  try{
   resetIdle();
   for await(const event of parseSSE(response.body,networkSignal)){
    resetIdle();
    if(event.data.trim()==='[DONE]'){complete=true;break;}
    let chunk:{error?:unknown;choices?:Array<{delta?:{content?:string;reasoning_content?:string;tool_calls?:Array<{index:number;id?:string;function?:{name?:string;arguments?:string}}>} ;finish_reason?:string|null}>;usage?:{prompt_tokens?:number;completion_tokens?:number;prompt_cache_hit_tokens?:number;prompt_cache_miss_tokens?:number;prompt_tokens_details?:{cached_tokens?:number}}};
    try{chunk=JSON.parse(event.data);}catch{throw new ReaderError('MODEL_STREAM_INVALID','模型事件不是有效 JSON',502);}
    if(chunk.error){const error=chunk.error as {code?:unknown;message?:unknown};if(isContextOverflow(0,typeof error.code==='string'?error.code:'',typeof error.message==='string'?error.message:''))throw new ReaderError('CONTEXT_LIMIT','模型端拒绝了超出容量的上下文',400);throw new ReaderError('MODEL_API_ERROR','模型在流式过程中报告错误',502);}
    const choice=chunk.choices?.[0],delta=choice?.delta;if(choice?.finish_reason)finish=choice.finish_reason;
    if(typeof delta?.content==='string'&&delta.content){const text=textRedactor.append(delta.content);if(text)yield{kind:'delta',text};}
    if(typeof delta?.reasoning_content==='string'&&delta.reasoning_content){const text=reasoningRedactor.append(delta.reasoning_content);if(text)yield{kind:'reasoning',text};}
    for(const item of delta?.tool_calls??[]){
     if(!Number.isSafeInteger(item.index)||item.index<0||item.index>31)throw new ReaderError('TOOL_INPUT_INVALID','模型工具索引无效');const call=calls.get(item.index)??{id:'',name:'',arguments:''};
     if(item.id)call.id=item.id;if(item.function?.name)call.name+=item.function.name;if(item.function?.arguments)call.arguments+=item.function.arguments;
     if(call.arguments.length>1024*1024)throw new ReaderError('TOOL_INPUT_INVALID','模型工具参数过大');calls.set(item.index,call);
    }
    if(chunk.usage&&Number.isSafeInteger(chunk.usage.prompt_tokens)&&Number.isSafeInteger(chunk.usage.completion_tokens)&&chunk.usage.prompt_tokens!>=0&&chunk.usage.completion_tokens!>=0){
     const inputTokens=chunk.usage.prompt_tokens!,cached=chunk.usage.prompt_cache_hit_tokens??chunk.usage.prompt_tokens_details?.cached_tokens,miss=chunk.usage.prompt_cache_miss_tokens;
     const validCache=Number.isSafeInteger(cached)&&cached!>=0&&cached!<=inputTokens&&(miss===undefined||Number.isSafeInteger(miss)&&miss>=0&&cached!+miss===inputTokens);
     yield{kind:'usage',inputTokens,outputTokens:chunk.usage.completion_tokens!,...(validCache?{cachedInputTokens:cached!,uncachedInputTokens:miss??inputTokens-cached!}:{})};
    }
   }
  }catch(error){if(signal.aborted)throw signal.reason;if(networkSignal.aborted)throw new ReaderError('MODEL_TIMEOUT','模型流超时',504,true);if(error instanceof ReaderError)throw error;throw new ReaderError('MODEL_STREAM_INTERRUPTED','模型流连接中断，部分输出未加入记忆',502,true);}finally{clearTimeout(idleTimer);}
  const finalText=textRedactor.append('',true),finalReasoning=reasoningRedactor.append('',true);if(finalText)yield{kind:'delta',text:finalText};if(finalReasoning)yield{kind:'reasoning',text:finalReasoning};
  if(finish==='length')throw new ReaderError('MODEL_OUTPUT_LIMIT','模型达到输出上限，回答未完整完成');
  if(finish==='content_filter')throw new ReaderError('MODEL_REPLY_BLOCKED','模型未完成本次回答');
  if(!complete&&!finish)throw new ReaderError('MODEL_STREAM_INTERRUPTED','模型流缺少完成信号',502,true);
  for(const [,call] of [...calls].sort((a,b)=>a[0]-b[0])){let input:unknown;try{input=JSON.parse(call.arguments);}catch{throw new ReaderError('TOOL_INPUT_INVALID','模型工具参数 JSON 不完整，未执行');}if(!call.id||!call.name||!input||typeof input!=='object'||Array.isArray(input))throw new ReaderError('TOOL_INPUT_INVALID','模型工具参数无效');if(key&&(call.id.includes(key)||call.name.includes(key)||JSON.stringify(input).includes(key)))throw new ReaderError('MODEL_SECRET_REFLECTED','模型返回中含服务端凭据，工具未执行',502);yield{kind:'tool-call',id:call.id,name:call.name,input};}
  yield{kind:'done'};
 }
}
