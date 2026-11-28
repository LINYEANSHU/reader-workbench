import {afterAll,beforeAll,expect,it} from 'vitest';
import {mkdtemp,mkdir,rm,readFile,realpath,cp,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {spawn,type ChildProcess} from 'node:child_process';
import {createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {runProcess,stopProcessTree} from '../../packages/core/src/runtime/process.js';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {randomUUID} from 'node:crypto';
import {gte} from 'semver';

const REPO_ROOT=resolve('.');
const PACK_BUNDLE_SCRIPT=resolve('scripts/prepare-package-bundles.mjs');

async function loadBundledNames():Promise<string[]>{
 const loaded=await (import(pathToFileURL(PACK_BUNDLE_SCRIPT).href) as Promise<{BUNDLES:string[]}>);
 return loaded.BUNDLES;
}

async function restoreRootManifest(){
 await runProcess(process.execPath,[PACK_BUNDLE_SCRIPT,'restore','--directory',REPO_ROOT],new AbortController().signal,30000);
}

async function copyBundledClosure(staging:string){
 const queue=[...(await loadBundledNames())],seen=new Set<string>();
 while(queue.length){
  const name=queue.shift()!;
  if(seen.has(name))continue;
  seen.add(name);
  const source=join(REPO_ROOT,'node_modules',name);
  let pkgText:string;
  try{pkgText=await readFile(join(source,'package.json'),'utf8');}catch{continue;}
  const destination=join(staging,'node_modules',name);
  await mkdir(dirname(destination),{recursive:true});
  await cp(source,destination,{recursive:true});
  const pkg=JSON.parse(pkgText) as {dependencies?:Record<string,string>;optionalDependencies?:Record<string,string>};
  for(const dep of [...Object.keys(pkg.dependencies??{}),...Object.keys(pkg.optionalDependencies??{})])if(!seen.has(dep))queue.push(dep);
 }
}

async function stagePackageCopy(staging:string){
 const manifest=JSON.parse(await readFile(join(REPO_ROOT,'package.json'),'utf8')) as {files?:string[]};
 await mkdir(staging,{recursive:true});
 await cp(join(REPO_ROOT,'package.json'),join(staging,'package.json'));
 await mkdir(join(staging,'scripts'),{recursive:true});
 await cp(PACK_BUNDLE_SCRIPT,join(staging,'scripts','prepare-package-bundles.mjs'));
 for(const entry of manifest.files??[]){
  const source=join(REPO_ROOT,entry),destination=join(staging,entry);
  await mkdir(dirname(destination),{recursive:true});
  await cp(source,destination,{recursive:true}).catch(error=>{if((error as NodeJS.ErrnoException)?.code!=='ENOENT')throw error;});
 }
 await copyBundledClosure(staging);
}

async function runPackInDirectory(cwd:string,npm:string,packDestination:string):Promise<string>{
 return new Promise<string>((done,reject)=>{
  const child=spawn(process.execPath,[npm,'pack','--json','--pack-destination',packDestination],{cwd,windowsHide:true,shell:false,stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
  child.stdout.on('data',data=>stdout+=data);
  child.stderr.on('data',data=>stderr+=data);
  const timer=setTimeout(()=>{void stopProcessTree(child);reject(new Error('npm pack timed out'));},120000);
  child.once('error',error=>{clearTimeout(timer);reject(error);});
  child.once('close',code=>{clearTimeout(timer);if(code!==0)reject(new Error(`npm pack exited with ${code}: ${stderr}`));else done(stdout);});
 });
}

beforeAll(async()=>{await restoreRootManifest();},60000);
afterAll(async()=>{await restoreRootManifest();},60000);

it('starts the installed package with no source workspace links',async()=>{
 const sourceManifest=JSON.parse(await readFile(resolve('package.json'),'utf8')) as {bundleDependencies?:unknown};expect(sourceManifest.bundleDependencies,'Root bundleDependencies must stay out of the source manifest: npm ci validates bundled nodes against raw ranges and loops forever on the katex override').toBeUndefined();
 const directory=await realpath(await mkdtemp(join(tmpdir(),'reader clean install 中文 '))),staging=join(directory,'staging'),pack=join(directory,'tarballs'),install=join(directory,'安装 空目录'),root=join(directory,'文档 工作区'),config=join(directory,'私有 配置');await mkdir(pack);await mkdir(install);await mkdir(root);await cp(resolve('tests/fixtures'),root,{recursive:true});const npm=process.env.npm_execpath!;const signal=new AbortController().signal;let child:ChildProcess|undefined;
 const probe=createServer();await new Promise<void>(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=(probe.address() as {port:number}).port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
 try{
  await stagePackageCopy(staging);
  const packed=JSON.parse(await runPackInDirectory(staging,npm,pack))[0] as {filename:string;files:Array<{path:string}>};expect((JSON.parse(await readFile(join(staging,'package.json'),'utf8')) as {bundleDependencies?:unknown}).bundleDependencies,'The prepack/postpack hooks must restore the staged manifest').toBeUndefined();expect((JSON.parse(await readFile(resolve('package.json'),'utf8')) as {bundleDependencies?:unknown}).bundleDependencies,'The repository root manifest must remain untouched').toBeUndefined();expect(packed.files.some(file=>file.path==='docs/plugins.md'),'Consumers need the packaged plugin SDK instructions').toBe(true);expect(packed.files.some(file=>file.path==='docs/verification.md')).toBe(true);for(const path of ['docs/api.md','docs/mcp.md','docs/current-delivery.md','Start-Reader.ps1'])expect(packed.files.some(file=>file.path===path),'Packaged instructions must not have broken local links: '+path).toBe(true);
  expect(packed.files.some(file=>file.path==='npm-shrinkwrap.json'),'The installed CLI must retain the audited production dependency tree').toBe(true);
  for(const name of ['katex','image-size','pptxgenjs','rehype-katex','remark-math','@fastify/static','glob','minimatch'])expect(packed.files.some(file=>file.path==='node_modules/'+name+'/package.json'),'The tarball must ship the patched runtime dependency subtree: '+name).toBe(true);
  await runProcess(process.execPath,[npm,'install','--no-audit','--no-fund','--prefix',install,join(pack,packed.filename)],signal,480000);const packageDirectory=join(install,'node_modules','reader-workbench'),cli=join(packageDirectory,'bin','reader-workbench.mjs');expect(await realpath(packageDirectory)).toBe(packageDirectory);await expect(readFile(join(packageDirectory,'packages/core/src/index.ts'))).rejects.toMatchObject({code:'ENOENT'});
  // npm ignores a dependency's npm-shrinkwrap.json and its root overrides when it installs a local file: tarball, so the audited subtrees are shipped inside the tarball as bundled dependencies. The pack hooks add that bundle list to the packaged manifest only; keeping it out of the source manifest is what allows a cold `npm ci` to resolve the same overrides normally. Assert the tree the consumer actually installs.
  const consumerLock=JSON.parse(await readFile(join(install,'package-lock.json'),'utf8')) as {packages:Record<string,{version?:string}>};
  for(const [name,minimum] of [['katex','0.18.2'],['image-size','2.0.3'],['markdown-it','15.0.3'],['glob','14.0.2'],['minimatch','11.0.1']]){const versions=Object.entries(consumerLock.packages).filter(([path])=>/(^|\/)node_modules\/[^/]+$/.test(path)&&path.slice(path.lastIndexOf('node_modules/')+'node_modules/'.length)===name).map(([,entry])=>entry.version!);expect(versions,'The installed dependency tree must contain: '+name).not.toHaveLength(0);for(const version of versions)expect(gte(version,minimum!),'The installed tree pins '+name+'@'+version+' inside the known vulnerable range').toBe(true);}
  const doctor=JSON.parse((await runProcess(process.execPath,[cli,'doctor','--config-dir',config],signal,20000)).stdout);expect(doctor.node.available).toBe(true);expect(doctor.speech.runtimeAvailable).toBe(true);
  let url='',headers:Record<string,string>={};const start=async()=>{child=spawn(process.execPath,[cli,'web','--demo','--no-open','--port',String(port),'--config-dir',config],{cwd:install,windowsHide:true,stdio:['ignore','ignore','pipe'],detached:process.platform!=='win32'});child.stderr?.on('data',()=>{});await expect.poll(async()=>{try{const connection=JSON.parse(await readFile(join(config,'connection.json'),'utf8'));if(connection.pid!==child!.pid)return false;url=connection.url;headers={authorization:'Bearer '+connection.token,'content-type':'application/json'};return(await fetch(url+'/health')).ok;}catch{return false;}},{timeout:20000}).toBe(true);};
  const request=async(path:string,body?:unknown)=>{const response=await fetch(url+'/api/v1'+path,{headers,...(body?{method:'POST',body:JSON.stringify(body)}:{})});const value=await response.json();expect(response.ok,JSON.stringify(value.error??{})+' '+path).toBe(true);return value;};await start();expect((await fetch(url+'/')).status).toBe(200);for(const path of ['/pdfjs/pdf.worker.min.mjs','/pdfjs/cmaps/Adobe-GB1-UCS2.bcmap','/voice/recorder-worklet.js'])expect((await fetch(url+path)).status).toBe(200);await readFile(join(packageDirectory,'dist/worker.mjs'));
  const workspace=await request('/workspaces',{root}),main=await request('/workspaces/'+workspace.id+'/sessions',{title:'Installed reading'}),temporary=await request('/workspaces/'+workspace.id+'/sessions/'+main.id+'/temporary',{}),document=await request('/workspaces/'+workspace.id+'/documents/open',{relativePath:'reader.md'});
  expect(packed.files.some(file=>file.path==='plugins/visual-document-memory/reading.mjs')).toBe(true);expect((await request('/workspaces/'+workspace.id+'/plugins')).find((entry:any)=>entry.manifest.id==='visual-document-memory')?.enabled).toBe(true);await request('/workspaces/'+workspace.id+'/plugins/visual-document-memory/disable',{});
  const ask=async(sessionId:string,question:string)=>{const run=await request('/runs',{workspaceId:workspace.id,sessionId,question,providerId:'demo',documents:[{workspaceId:document.workspaceId,documentId:document.documentId,version:document.version}],attachmentIds:[],requestId:randomUUID(),allowArtifactWrites:true});await expect.poll(async()=>String((await request('/runs/'+run.runId+'?workspaceId='+workspace.id)).status),{timeout:15000}).toBe('completed');};await ask(main.id,'RI installed main');const mainBefore=await request('/workspaces/'+workspace.id+'/sessions/'+main.id+'/history');await ask(temporary.id,'RI installed temporary');expect(await request('/workspaces/'+workspace.id+'/sessions/'+main.id+'/history')).toEqual(mainBefore);const savedTemporary=await request('/workspaces/'+workspace.id+'/sessions/'+temporary.id+'/history');
  const client=new Client({name:'empty-install-consumer',version:'1.0.0'}),transport=new StdioClientTransport({command:process.execPath,args:[cli,'mcp','--config-dir',config],stderr:'pipe'});transport.stderr?.on('data',()=>{});await client.connect(transport);try{const tools=await client.listTools();expect(tools.tools.some(tool=>tool.name==='ask_temporary')).toBe(true);const resource=await client.readResource({uri:'reader://'+workspace.id+'/sessions/'+temporary.id});expect(JSON.parse((resource.contents[0] as {text:string}).text)).toEqual(savedTemporary);}finally{await client.close();}
  const installedPlugin=await request('/workspaces/'+workspace.id+'/plugins/install',{example:'reader-helper'});expect(installedPlugin.some((plugin:{manifest?:{id:string};id?:string})=>(plugin.manifest?.id??plugin.id)==='reader-helper')).toBe(true);
  if(process.env.READER_TEST_SPEECH_ASSETS){const prefix='/workspaces/'+workspace.id+'/sessions/'+temporary.id+'/speech',job=await request(prefix+'/transcribe',{requestId:randomUUID(),providerId:'core.sensevoice',language:'auto',audioBase64:(await readFile(resolve('tests/fixtures/voice-zh.wav'))).toString('base64')});await expect.poll(async()=>(await request(prefix+'/jobs/'+job.id)).status,{timeout:30000}).toBe('completed');expect((await request(prefix+'/jobs/'+job.id)).result.text).toMatch(/阅读.*文档/);}
  await stopProcessTree(child!);child=undefined;await start();expect((await request('/workspaces/'+workspace.id+'/plugins')).find((entry:any)=>entry.manifest.id==='visual-document-memory')?.enabled).toBe(false);expect(await request('/workspaces/'+workspace.id+'/sessions/'+temporary.id+'/history')).toEqual(savedTemporary);
  const conflict=spawn(process.execPath,[cli,'web','--no-open','--port',String(port),'--config-dir',join(directory,'conflict-config')],{cwd:install,windowsHide:true,stdio:['ignore','ignore','pipe']});let conflictError='';conflict.stderr!.on('data',data=>conflictError+=data);const code=await new Promise<number|null>(resolve=>conflict.once('exit',resolve));expect(code).toBe(1);expect(conflictError).toContain('PORT_IN_USE');
  await mkdir(resolve('.superpowers/sdd/2026-10-11-reader-workbench'),{recursive:true});await writeFile(resolve('.superpowers/sdd/2026-10-11-reader-workbench/distribution-evidence.json'),JSON.stringify({status:'passed',platform:process.platform,node:process.version,package:packed.filename,installedWithoutSource:true,pdfWorker:true,voiceWorker:true,actualSpeech:Boolean(process.env.READER_TEST_SPEECH_ASSETS),sdkStdio:true,pluginInstalled:true,historyRestart:true,portConflict:true},null,2));
 }finally{if(child)await stopProcessTree(child);await rm(directory,{recursive:true,force:true});await restoreRootManifest().catch(()=>{});}
},600000);
