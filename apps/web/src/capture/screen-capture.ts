import {t} from '../i18n/index.js';
import type {CaptureResult,ViewportRect} from '../../../../packages/contracts/src/documents.js';
import {captureCanvas,png,waitFor} from './coordinates.js';

const MAX_FULLSCREEN_EDGE=16384;
const MAX_FULLSCREEN_PIXELS=64*1024*1024;
const OVERLAY_SETTLE_MS=80;
const STATIC_FRAME_FALLBACK_MS=250;

class ScreenFrameTimeout extends Error{constructor(){super(t("屏幕视频未提供新画面，请重试", "The screen stream did not provide a new frame. Try again."));}}

export function fitFullScreenDimensions(width:number,height:number):{width:number;height:number}{
 if(![width,height].every(Number.isFinite)||width<2||height<2)throw new Error(t("框选区域太小或坐标无效", "The selected area is too small or has invalid coordinates"));
 let scale=1;
 if(width>MAX_FULLSCREEN_EDGE||height>MAX_FULLSCREEN_EDGE)scale=Math.min(scale,MAX_FULLSCREEN_EDGE/Math.max(width,height));
 if(width*height*scale*scale>MAX_FULLSCREEN_PIXELS)scale=Math.min(scale,Math.sqrt(MAX_FULLSCREEN_PIXELS/(width*height)));
 return{width:Math.max(2,Math.floor(width*scale)),height:Math.max(2,Math.floor(height*scale))};
}

async function waitDelay(ms:number,signal:AbortSignal):Promise<void>{
 signal.throwIfAborted();
 if(ms<=0)return;
 await new Promise<void>((resolve,reject)=>{
  const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);resolve();};
  const abort=()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);reject(signal.reason??new DOMException('Capture cancelled','AbortError'));};
  const timer=setTimeout(done,ms);
  signal.addEventListener('abort',abort,{once:true});
  if(signal.aborted)abort();
 });
}

async function waitAnimationFrames(count:number,signal:AbortSignal):Promise<void>{
 for(let index=0;index<count;index++){
  signal.throwIfAborted();
  await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
  signal.throwIfAborted();
 }
}

async function rawPng(canvas:HTMLCanvasElement,signal:AbortSignal):Promise<Blob>{
 signal.throwIfAborted();
 const blob=await new Promise<Blob>((resolve,reject)=>{
  try{canvas.toBlob(value=>value?resolve(value):reject(new Error(t("截图无法编码", "The screenshot could not be encoded"))),'image/png');}
  catch{reject(new Error(t("图片资源不允许捕获，请使用屏幕截图入口", "The image resource cannot be captured. Use screen capture.")));}
 });
 signal.throwIfAborted();
 return blob;
}

interface FreshFrameOptions{minFrames?:number;afterTime?:number}

async function freshFrame(video:HTMLVideoElement,signal:AbortSignal,timeout=15000,options:FreshFrameOptions={}):Promise<void>{
 const minFrames=Math.max(1,options.minFrames??1),afterTime=options.afterTime;
 if(!video.requestVideoFrameCallback){
  await video.play();
  await waitAnimationFrames(2,signal);
  if(afterTime!==undefined){
   const remaining=afterTime+OVERLAY_SETTLE_MS-performance.now();
   if(remaining>0)await waitDelay(remaining,signal);
  }
  signal.throwIfAborted();
  return;
 }
 await new Promise<void>((resolve,reject)=>{
  let callback=0,seen=0,finished=false;
  let settleTimer:ReturnType<typeof setTimeout>|undefined;
  const finish=(error?:unknown)=>{
   if(finished)return;
   finished=true;
   clearTimeout(timer);
   clearTimeout(settleTimer);
   video.cancelVideoFrameCallback(callback);
   signal.removeEventListener('abort',abort);
   error?reject(error):resolve();
  };
  const abort=()=>finish(signal.reason??new DOMException('Capture cancelled','AbortError'));
  const timer=setTimeout(()=>finish(new ScreenFrameTimeout()),timeout);
  const next=(_now:number,metadata?:VideoFrameCallbackMetadata)=>{
   seen++;
   const elapsed=afterTime===undefined?Infinity:performance.now()-afterTime;
   const captureFresh=afterTime===undefined||elapsed>=OVERLAY_SETTLE_MS||(typeof metadata?.captureTime==='number'&&metadata.captureTime>afterTime);
   if(seen>=minFrames&&captureFresh){finish();return;}
   if(seen>=1&&!settleTimer&&video.videoWidth>0&&video.readyState>=2){
    const waitMs=afterTime===undefined?STATIC_FRAME_FALLBACK_MS:Math.max(STATIC_FRAME_FALLBACK_MS,afterTime+OVERLAY_SETTLE_MS-performance.now());
    settleTimer=setTimeout(()=>finish(),waitMs);
   }
   callback=video.requestVideoFrameCallback(next);
  };
  signal.addEventListener('abort',abort,{once:true});
  callback=video.requestVideoFrameCallback(next);
  void video.play().catch(finish);
  if(signal.aborted)abort();
 });
}

async function recoverFrame(video:HTMLVideoElement,stream:MediaStream,signal:AbortSignal,options:FreshFrameOptions={}){
 try{await freshFrame(video,signal,2000,options);}
 catch(error){
  if(!(error instanceof ScreenFrameTimeout)||signal.aborted||!stream.getVideoTracks().some(track=>track.readyState==='live'))throw error;
  // A native Windows sink can stall at startup. Reattaching the same stream
  // requests a fresh frame in Chromium; allow one recovery, then fail normally.
  video.pause();video.srcObject=null;video.srcObject=stream;await freshFrame(video,signal,15000,options);
 }
}

export async function captureScreen(signal:AbortSignal):Promise<CaptureResult>{
 if(!window.isSecureContext||!navigator.mediaDevices?.getDisplayMedia)throw new Error(t("浏览器不支持屏幕捕获，请在 localhost 或 HTTPS 使用此功能", "Screen capture is unavailable. Open the app on localhost or HTTPS."));
 let stream:MediaStream|undefined;const video=document.createElement('video');video.muted=true;
 const hidden:Array<{node:HTMLElement;visibility:string}>=[];
 const stop=()=>stream?.getTracks().forEach(track=>track.stop());signal.addEventListener('abort',stop,{once:true});
 try{
  const options:DisplayMediaStreamOptions&{selfBrowserSurface:'include'}={video:true,audio:false,selfBrowserSurface:'include'};
  stream=await navigator.mediaDevices.getDisplayMedia(options);signal.throwIfAborted();
  const isBrowserTab=stream.getVideoTracks()[0]?.getSettings().displaySurface==='browser';
  // Drain the initial frame before changing this tab; a static native stream may
  // queue that frame while the permission overlay is still visible.
  if(isBrowserTab){video.srcObject=stream;await recoverFrame(video,stream,signal);}
  // Let React commit the waiting controls before hiding them for this tab's frame.
  await waitAnimationFrames(2,signal);
  // Hide only our capture controls and force layout reflow, so selecting this tab preserves its actual document pixels.
  for(const node of document.querySelectorAll<HTMLElement>('[data-capture-pending]')){
   hidden.push({node,visibility:node.style.visibility});
   node.style.visibility='hidden';
   node.getBoundingClientRect();
  }
  if(hidden.length)void document.documentElement.offsetHeight;
  await waitAnimationFrames(2,signal);
  const hiddenAt=performance.now();
  if(isBrowserTab){
   await waitDelay(OVERLAY_SETTLE_MS,signal);
   await waitAnimationFrames(1,signal);
  }
  // Reconnect the video sink after hiding the controls. Native tab capture
  // requests a refresh for a new sink, even when the tab is otherwise static.
  // This also discards any queued frame containing the permission overlay.
  video.pause();video.srcObject=null;video.srcObject=stream;
  await recoverFrame(video,stream,signal,{minFrames:isBrowserTab?2:1,afterTime:isBrowserTab?hiddenAt:undefined});
  await waitFor(()=>video.videoWidth>0&&video.videoHeight>0&&video.readyState>=2,signal);
  const size=fitFullScreenDimensions(video.videoWidth,video.videoHeight);
  const canvas=document.createElement('canvas');
  canvas.width=size.width;canvas.height=size.height;
  canvas.getContext('2d')!.drawImage(video,0,0,canvas.width,canvas.height);
  return{blob:await rawPng(canvas,signal),width:canvas.width,height:canvas.height,anchors:[]};
 }finally{stop();video.pause();video.srcObject=null;for(const entry of hidden)entry.node.style.visibility=entry.visibility;signal.removeEventListener('abort',stop);}
}

export async function cropFrame(frame:CaptureResult,display:DOMRect,rect:ViewportRect,signal:AbortSignal):Promise<CaptureResult>{
 signal.throwIfAborted();
 const bitmap=await createImageBitmap(frame.blob);
 try{
  signal.throwIfAborted();
  const ratio=frame.width/display.width,target=captureCanvas(rect,ratio);
  target.getContext('2d')!.drawImage(bitmap,(rect.x-display.left)*ratio,(rect.y-display.top)*ratio,rect.width*ratio,rect.height*ratio,0,0,target.width,target.height);
  return{blob:await png(target,signal),width:target.width,height:target.height,anchors:[]};
 }finally{bitmap.close();}
}
