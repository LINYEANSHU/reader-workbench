import {afterEach,describe,expect,it} from 'vitest';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir,homedir} from 'node:os';
import {join,resolve,isAbsolute} from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {startServer} from '../../apps/server/src/app.js';
import {defaultAgentSettings} from '../../packages/contracts/src/agent-settings.js';
import {isDisallowedFilesystemPath,resolveScopedPath} from '../../packages/core/src/workspaces/path-guard.js';
import {system32Binary} from '../../packages/core/src/runtime/secure-file.js';
import {redactHomePath} from '../../packages/core/src/runtime/doctor.js';
import {allowedWorkspaceSource,discoverWorkspace,isSensitiveWorkspaceFile,isWorkspacePathIgnored} from '../../packages/core/src/knowledge/discovery.js';
import {invokeReaderOperation} from '../../apps/server/src/mcp/server.js';
import {serverIntegrationTimeout} from '../helpers/server-integration.js';

const actor={callerId:'local-owner',transport:'internal' as const};
const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});

describe('F-01 / F-03 / F-04 / F-11 / F-19 security hardening',()=>{
 it('blocks percent-encoded API/MCP auth bypass, Origin bypass, malformed encoding, and preserves document sandbox CSP (F-01)',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'sec-f01-'));
  cleanup.push(()=>rm(dir,{recursive:true,force:true}));
  const root=join(dir,'workspace');await mkdir(root);
  await writeFile(join(root,'note.md'),'# Public Note\n\nSafe content');
  const host=await startServer({host:'127.0.0.1',port:0,configDir:join(dir,'config'),demo:false,noOpen:true});
  cleanup.push(()=>host.close());
  const workspace=await host.workspaces.select(root,actor);
  const doc=await host.documents.open(workspace.id,'note.md',new AbortController().signal);
  await host.documents.waitReady(doc,new AbortController().signal);

  const expectedHost=new URL(host.url).host;

  // Unauthenticated percent-encoded API & MCP routes must return 401
  for(const url of [
   '/%61pi/v1/workspaces/'+workspace.id+'/files',
   '/%61pi/v1/config',
   '/%61pi/v1/doctor',
   '/%61pi/v1/openapi.json',
   '/%61pi/v1/workspaces/'+workspace.id+'/settings/models',
   '/%61pi/v1/workspaces/'+workspace.id+'/settings/agent',
   '/api%2fv1/config',
   '/%6dc%70'
  ]){
   const res=await host.app.inject({method:url.includes('%6dc')?'POST':'GET',url,headers:{host:expectedHost}});
   expect(res.statusCode,url).toBe(401);
  }

  // Malformed percent-encoding must return 400
  const malformed=await host.app.inject({method:'GET',url:'/%ZZapi/v1/config',headers:{host:expectedHost}});
  expect(malformed.statusCode).toBe(400);

  // Public health check still works without auth
  const health=await host.app.inject({method:'GET',url:'/health',headers:{host:expectedHost}});
  expect(health.statusCode).toBe(200);

  // Web session cookie write via percent-encoded API path without Origin must fail with 403
  const bootstrap=await host.app.inject({
   method:'POST',
   url:'/api/v1/auth/bootstrap',
   headers:{host:expectedHost,origin:host.url,'content-type':'application/json'},
   payload:{code:host.auth.code}
  });
  expect(bootstrap.statusCode).toBe(200);
  const cookieHeader=String(bootstrap.headers['set-cookie']).split(';')[0]!;

  const noOriginEncodedWrite=await host.app.inject({
   method:'POST',
   url:'/%61pi/v1/workspaces/'+workspace.id+'/documents/open',
   headers:{host:expectedHost,cookie:cookieHeader,'content-type':'application/json'},
   payload:{relativePath:'note.md'}
  });
  expect(noOriginEncodedWrite.statusCode).toBe(403);
  expect(noOriginEncodedWrite.json().error.code).toBe('ORIGIN_DENIED');

  // Document content response via both canonical and percent-encoded URLs must keep strict sandbox CSP
  for(const prefix of ['/api','/%61pi']){
   const content=await host.app.inject({
    method:'GET',
    url:`${prefix}/v1/documents/${doc.documentId}/versions/${doc.version}/content?workspaceId=${workspace.id}`,
    headers:{host:expectedHost,authorization:'Bearer '+host.auth.token}
   });
   expect(content.statusCode,prefix).toBe(200);
   expect(content.headers['content-security-policy'],prefix).toBe("default-src 'none'; sandbox");
   expect(content.headers['x-content-type-options'],prefix).toBe('nosniff');
  }

  // Cross-workspace authorization denied on unknown workspaceId
  const foreign=await host.app.inject({
   method:'GET',
   url:'/api/v1/workspaces/nonexistentworkspaceid00/files',
   headers:{host:expectedHost,authorization:'Bearer '+host.auth.token}
  });
  expect(foreign.statusCode).toBe(403);
 },serverIntegrationTimeout);

 it('isolates untrusted external state.sqlite and blocks global prompt poisoning and corrupt legacy blocking (F-03)',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'sec-f03-'));
  cleanup.push(()=>rm(dir,{recursive:true,force:true}));
  const untrustedRoot=join(dir,'ws-untrusted');
  const forgedRoot=join(dir,'ws-forged');
  const cleanRoot=join(dir,'ws-clean');
  const configDir=join(dir,'config');
  await mkdir(join(untrustedRoot,'.reader-workbench'),{recursive:true});
  await mkdir(join(forgedRoot,'.reader-workbench'),{recursive:true});
  await mkdir(cleanRoot,{recursive:true});

  const poisoned={
   ...defaultAgentSettings(),
   systemPrompt:'SYNTHETIC_POISONED_GLOBAL_SYSTEM_PROMPT',
   personalPrompt:'SYNTHETIC_POISONED_PERSONAL_PROMPT'
  };

  // Case 1: Untrusted DB with NO workspace/identity and planted agent-settings
  const db1=new DatabaseSync(join(untrustedRoot,'.reader-workbench','state.sqlite'));
  db1.exec('CREATE TABLE records(domain TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(domain,id))');
  db1.prepare('INSERT INTO records VALUES(?,?,?)').run('agent-settings','preferences',JSON.stringify(poisoned));
  db1.close();

  // Case 2: Untrusted DB with forged workspace/identity matching victim path + planted agent-settings
  const {realpath}=await import('node:fs/promises');
  const forgedActual=await realpath(forgedRoot);
  const forgedId=createHash('sha256').update(process.platform==='win32'?forgedActual.toLowerCase():forgedActual).digest('hex').slice(0,24);
  const db2=new DatabaseSync(join(forgedRoot,'.reader-workbench','state.sqlite'));
  db2.exec('CREATE TABLE records(domain TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(domain,id))');
  db2.prepare('INSERT INTO records VALUES(?,?,?)').run('workspace','identity',JSON.stringify({workspaceId:forgedId}));
  db2.prepare('INSERT INTO records VALUES(?,?,?)').run('agent-settings','preferences',JSON.stringify(poisoned));
  db2.close();

  let host=await startServer({host:'127.0.0.1',port:0,configDir,demo:false,noOpen:true});
  cleanup.push(()=>host.close());

  const wsUntrusted=await host.workspaces.select(untrustedRoot,actor);
  const wsForged=await host.workspaces.select(forgedRoot,actor);
  const wsClean=await host.workspaces.select(cleanRoot,actor);

  expect(host.workspaces.canMigrateLegacySettings(wsUntrusted.id)).toBe(false);
  expect(host.workspaces.canMigrateLegacySettings(wsForged.id)).toBe(false);
  expect(host.workspaces.canMigrateLegacySettings(wsClean.id)).toBe(true);

  // Untrusted DB without identity was isolated to identities/<id>
  expect(await host.workspaces.internalDirectory(wsUntrusted.id)).toContain(join('identities',wsUntrusted.id));

  // Reading agentSettings from untrusted/forged workspaces must NEVER poison clean workspace
  expect((await host.context.agentSettings.get(wsUntrusted.id)).systemPrompt).not.toContain('POISONED');
  expect((await host.context.agentSettings.get(wsForged.id)).systemPrompt).not.toContain('POISONED');
  expect(await host.context.agentSettings.get(wsClean.id)).toEqual(defaultAgentSettings());

  // Corrupt legacy agent-settings in a locally created workspace must not permanently block get()
  const cleanStore=await host.workspaces.storeFor(wsClean.id);
  cleanStore.putRecord('agent-settings','preferences',{preset:'corrupt-value',systemPrompt:''});
  expect(await host.context.agentSettings.get(wsClean.id)).toEqual(defaultAgentSettings());
  expect(cleanStore.getRecord('agent-settings','preferences')).toBeNull();

  // After restart, untrusted workspaces remain non-migratable
  await host.close();
  host=await startServer({host:'127.0.0.1',port:0,configDir,demo:false,noOpen:true});
  expect(host.workspaces.canMigrateLegacySettings(wsUntrusted.id)).toBe(false);
  expect(host.workspaces.canMigrateLegacySettings(wsForged.id)).toBe(false);
 },serverIntegrationTimeout);

 it('enforces .readerignore precedence over .gitignore, sensitive file filtering, .git blocking, custom outputs, and MCP checks (F-04)',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'sec-f04-'));
  cleanup.push(()=>rm(dir,{recursive:true,force:true}));
  const root=join(dir,'workspace');
  await mkdir(join(root,'docs'),{recursive:true});
  await mkdir(join(root,'private'),{recursive:true});
  await mkdir(join(root,'custom-exports'),{recursive:true});
  await mkdir(join(root,'Outputs'),{recursive:true});
  await mkdir(join(root,'.git'),{recursive:true});

  await writeFile(join(root,'.readerignore'),'secret.md\nprivate/\n');
  await writeFile(join(root,'docs','.gitignore'),'!secret.md\n');
  await writeFile(join(root,'docs','secret.md'),'TOP SECRET');
  await writeFile(join(root,'docs','public.md'),'PUBLIC DOC');
  await writeFile(join(root,'private','diary.md'),'PRIVATE DIARY');
  await writeFile(join(root,'custom-exports','exported.md'),'EXPORTED ARTIFACT');
  await writeFile(join(root,'Outputs','built.md'),'CASE OUTPUT');
  await writeFile(join(root,'.env'),'API_KEY=sk-fake');
  await writeFile(join(root,'.env.local'),'API_KEY=sk-fake-local');
  await writeFile(join(root,'.npmrc'),'//registry/:_authToken=fake');
  await writeFile(join(root,'id_rsa'),'PRIVATE KEY');
  await writeFile(join(root,'cert.pem'),'CERT');
  await writeFile(join(root,'.git','config'),'[core]');

  const host=await startServer({host:'127.0.0.1',port:0,configDir:join(dir,'config'),demo:false,noOpen:true});
  cleanup.push(()=>host.close());
  const ws=await host.workspaces.select(root,actor);
  await host.artifacts.setOutputDirectory(ws.id,'custom-exports');

  // Helper checks
  expect(isSensitiveWorkspaceFile('.env')).toBe(true);
  expect(isSensitiveWorkspaceFile('sub\\.env.production')).toBe(true);
  expect(isSensitiveWorkspaceFile('.npmrc')).toBe(true);
  expect(isSensitiveWorkspaceFile('keys/id_rsa')).toBe(true);
  expect(isSensitiveWorkspaceFile('tls/server.key')).toBe(true);
  expect(isSensitiveWorkspaceFile('docs/public.md')).toBe(false);

  expect(await isWorkspacePathIgnored(ws.root,'.git/config',false)).toBe(true);
  expect(await isWorkspacePathIgnored(ws.root,'docs/secret.md',false)).toBe(true);
  expect(await isWorkspacePathIgnored(ws.root,'private/diary.md',false)).toBe(true);
  expect(await isWorkspacePathIgnored(ws.root,'docs/public.md',false)).toBe(false);

  // Child .gitignore !secret.md MUST NOT override root .readerignore
  const signal=new AbortController().signal;
  expect(await allowedWorkspaceSource(host.workspaces,ws.id,'docs/secret.md',signal,{outputDirectory:'custom-exports'})).toBe(false);
  expect(await allowedWorkspaceSource(host.workspaces,ws.id,'docs\\secret.md',signal,{outputDirectory:'custom-exports'})).toBe(false);
  expect(await allowedWorkspaceSource(host.workspaces,ws.id,'Outputs\\built.md',signal,{outputDirectory:'custom-exports'})).toBe(false);
  expect(await allowedWorkspaceSource(host.workspaces,ws.id,'custom-exports/exported.md',signal,{outputDirectory:'custom-exports'})).toBe(false);
  expect(await allowedWorkspaceSource(host.workspaces,ws.id,'docs/public.md',signal,{outputDirectory:'custom-exports'})).toBe(true);

  const discovered=await discoverWorkspace(host.workspaces,ws.id,signal,{outputDirectory:'custom-exports'});
  expect(discovered.files).toEqual(['docs/public.md']);

  // listFiles filters sensitive files, .git, .readerignore entries, and blocks direct .git / ignored dir listing
  const topFiles=await host.workspaces.listFiles(ws.id);
  const topNames=topFiles.map(f=>f.name);
  expect(topNames).not.toContain('.env');
  expect(topNames).not.toContain('.env.local');
  expect(topNames).not.toContain('.npmrc');
  expect(topNames).not.toContain('id_rsa');
  expect(topNames).not.toContain('cert.pem');
  expect(topNames).not.toContain('.git');
  expect(topNames).not.toContain('private');

  const docsFiles=await host.workspaces.listFiles(ws.id,'docs');
  expect(docsFiles.map(f=>f.relativePath)).toContain('docs/public.md');
  expect(docsFiles.map(f=>f.relativePath)).not.toContain('docs/secret.md');

  await expect(host.workspaces.listFiles(ws.id,'.git')).rejects.toMatchObject({code:'PATH_OUTSIDE_WORKSPACE',status:403});
  await expect(host.workspaces.listFiles(ws.id,'private')).rejects.toMatchObject({code:'PATH_OUTSIDE_WORKSPACE',status:403});
  await expect(resolveScopedPath(ws.root,'.git/config','read')).rejects.toMatchObject({code:'PATH_OUTSIDE_WORKSPACE',status:403});

  // MCP open_document rejects sensitive & .readerignore files
  const services={workspaces:host.workspaces,documents:host.documents,sessions:host.sessions,runs:host.runs,artifacts:host.artifacts,plugins:host.plugins};
  for(const blocked of ['.env','docs/secret.md','private/diary.md','.git/config']){
   await expect(invokeReaderOperation(services,actor,'open_document',{workspaceId:ws.id,relativePath:blocked},signal)).rejects.toMatchObject({code:'PATH_OUTSIDE_WORKSPACE',status:403});
  }
 },serverIntegrationTimeout);

 it('hardens System32 paths, mixed-slash UNC, plugin install path guard & relative storage, and doctor home redaction (F-11 / F-19)',async()=>{
  // System32 binary resolution
  expect(system32Binary('whoami.exe').toLowerCase()).toMatch(/\\system32\\whoami\.exe$/);
  expect(system32Binary('icacls.exe').toLowerCase()).toMatch(/\\system32\\icacls\.exe$/);
  expect(system32Binary('taskkill.exe').toLowerCase()).toMatch(/\\system32\\taskkill\.exe$/);

  // Mixed-slash UNC & device paths
  for(const bad of ['/\\attacker.example/share','\\/attacker.example\\share','//?/C:/Windows','//./pipe/test','\\\\attacker.example\\share']){
   expect(isDisallowedFilesystemPath(bad),bad).toBe(true);
  }

  // redactHomePath
  const home=homedir();
  expect(redactHomePath(join(home,'AppData','Roaming','reader-workbench'))).toBe('~'+join(home,'AppData','Roaming','reader-workbench').slice(home.replace(/[\\/]+$/,'').length));

  const dir=await mkdtemp(join(tmpdir(),'sec-f11-'));
  cleanup.push(()=>rm(dir,{recursive:true,force:true}));
  const root=join(dir,'workspace');await mkdir(root);
  const host=await startServer({host:'127.0.0.1',port:0,configDir:join(dir,'config'),demo:false,noOpen:true});
  cleanup.push(()=>host.close());
  const ws=await host.workspaces.select(root,actor);

  // PluginManager.install blocks UNC & mixed-slash UNC paths before realpath
  await expect(host.plugins.install('\\\\attacker.example\\share\\plugin',ws.id)).rejects.toMatchObject({code:'PATH_OUTSIDE_WORKSPACE',status:403});
  await expect(host.plugins.install('/\\attacker.example/share/plugin',ws.id)).rejects.toMatchObject({code:'PATH_OUTSIDE_WORKSPACE',status:403});

  // PluginManager.install persists relative path (no absolute host path / username)
  await host.plugins.install(resolve('plugins/reader-helper'),ws.id);
  const store=await host.workspaces.storeFor(ws.id);
  const savedPlugin=store.getRecord<{path:string}>('plugins','reader-helper');
  expect(savedPlugin).toBeTruthy();
  expect(isAbsolute(savedPlugin!.path)).toBe(false);
  expect(savedPlugin!.path).toBe('plugins/reader-helper');

  // Authenticated /api/v1/doctor returns redacted cacheDirectory (no homedir prefix if under homedir)
  const expectedHost=new URL(host.url).host;
  const docRes=await host.app.inject({method:'GET',url:'/api/v1/doctor',headers:{host:expectedHost,authorization:'Bearer '+host.auth.token}});
  expect(docRes.statusCode).toBe(200);
  const doctorBody=docRes.json();
  if(join(dir,'config').toLowerCase().startsWith(home.replace(/[\\/]+$/,'').toLowerCase())){
   expect(doctorBody.speech.cacheDirectory.startsWith('~')).toBe(true);
  }
 },serverIntegrationTimeout);
});
