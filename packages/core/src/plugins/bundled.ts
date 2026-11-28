import {fileURLToPath} from 'node:url';
import {readFile,readdir} from 'node:fs/promises';import {join} from 'node:path';import {createHash} from 'node:crypto';
import type {PluginManager} from './manager.js';import type {WorkspaceId} from '../../../contracts/src/ids.js';
import type {PluginManifest} from '../../../sdk/src/manifest.js';
import {ReaderError} from '../../../contracts/src/errors.js';
const names=new Set(['reader-helper','python-helper','visual-document-memory','document-translation']);
export function bundledPluginPath(name:string){if(!names.has(name))throw Error('Unknown bundled plugin');const relative=import.meta.url.includes('/packages/core/src/')?'../../../../plugins/':'../plugins/';return fileURLToPath(new URL(relative+name+'/',import.meta.url));}
// Known shipped v1 copies across releases: use the updated bundle without overwriting user-owned files.
const legacyReadingFiles:Record<string,string[]>={
 'index.mjs':['c94656458faefa0eb1eff6f8721268fc848456fae4a87e1acaa25adbbe99ab33','02b844438dbf72fb30ae60bf7dbe24a7178e272477e57be46768c4e8aa043fff'],
 'context.mjs':['2a3ba60f4d72f39f5fd263b27b3e45ee1b1173b287128ba8c745f82565b9d892','50f527eb9f5b86f1d3902594edceb994b2108c71cdb3f78eed435bf4eaba0a72','3bee7daccba1e17b169c40ee4da8c7e1d1754d72bfad57b4d4d9d1a63821ac97','79be535c26f6a924d2a1d4b8ce779091932088e9ca7400048a56164b182a8c1d'],
 'plugin.json':['de2926f651240de1a21ef441166967c6eae7510db65ce0547898b31318a0b87b'],
 'reading.mjs':['1bb9af55bfccffb872e8ab656bff0e1be2a38f09e54d5076d48567c0f74f8e2f','c1eaa091df9bc821fac9b6c627b039980ce7210456a91203f65e53b7812d5cc0','e5179bb4975d186c8038c8d3f92cb1055fc553be5c56d3460555269b0313d3c4','9323466e3a0a93a273af05a6a34e525bc7e37416b89812b6e006b9d946409818','f183aa5327cff6988eb3a14fc1887597e8f59ca927b04f7105c21e6eaf247099','34a201a357e1e637ca91bc4d9101e7afabb84c56bceeeadcdc0eb865729f1b5c','0ba45747ff660e7e3856b9f339665d552db2b2488797eca694e51f0ffe3a6c4','8c1e3e904d844a6588907706bb258b4b63ee1f89fc46868f929443920738dacb','63ef758b4ba1a0e35e1832ab9d9e696f56e2e39a2fa460956481afad031b3f1f']
};
// Known shipped document-translation 1.0.0 copies across releases; exact copies keep using the current bundle after app updates.
const shippedTranslationFiles:Record<string,string[]>={
 'index.mjs':['abf7698e62b7ac1490f8e4df1ec5b5a14ec5ad995d171e467062fd56db65b7b3'],
 'local-worker.py':['8171dc8b820f2d352a08ca15fe3f5000e5903aca49d0e8e0247595c32dd19c94','d518bea7b6fca9dd79c069230564f349d444a4a83652647d0e2f823b6394d716'],
 'plugin.json':['82b98b953a67ead5c72c5a429119b89989d0310f9469221ec4c9798c14340735'],
 'translation.mjs':['91e57fb0df54ff2f8d146ac464eb40ef199f763b82024582293be77c625aa05f','dd22bffb04f224e8af93d1d42443bba489f7f95397aa37a329f990c7de1ade14']
};
async function matchesShippedBundle(root:string,pluginId:string,knownHashes:Record<string,string[]>,ignoreDirs:string[]=[]):Promise<string>{
 try{
  const shipped=bundledPluginPath(pluginId),expectedNames=Object.keys(knownHashes).sort();
  const files=(await readdir(root)).filter(name=>!ignoreDirs.includes(name)).sort();
  if(JSON.stringify(files)!==JSON.stringify(expectedNames))return root;
  for(const name of expectedNames){
   const [installed,current]=await Promise.all([readFile(join(root,name),'utf8'),readFile(join(shipped,name),'utf8')]);
   const normalized=installed.replace(/\r\n/g,'\n');
   if(normalized!==current.replace(/\r\n/g,'\n')&&!knownHashes[name]!.includes(createHash('sha256').update(normalized).digest('hex')))return root;
  }
  return shipped;
 }catch{return root;}
}
export async function currentBundledPluginRoot(root:string,manifest:PluginManifest):Promise<string>{
 if(manifest.id==='document-translation'&&manifest.version==='1.0.0'&&manifest.entry==='index.mjs'){
  // An exact shipped copy resolves dependencies from the app, wherever the workspace lives.
  // Never redirect customized plugin code or overwrite workspace-owned files.
  return matchesShippedBundle(root,manifest.id,shippedTranslationFiles,['__pycache__']);
 }
 if(manifest.id!=='visual-document-memory'||manifest.version!=='1.0.0'||manifest.entry!=='index.mjs')return root;
 return matchesShippedBundle(root,manifest.id,legacyReadingFiles);
}
export async function ensureBundledPlugins(plugins:PluginManager,workspaceId:WorkspaceId){
 await plugins.loadWorkspace(workspaceId);
 for(const id of ['visual-document-memory','document-translation']){
  if(plugins.list(workspaceId).some(entry=>entry.manifest.id===id))continue;
  try{await plugins.install(bundledPluginPath(id),workspaceId);await plugins.enable(id,workspaceId);}
  catch(error){if(!(error instanceof ReaderError)||error.code!=='PLUGIN_ALREADY_INSTALLED')throw error;await plugins.recordDiagnostic(workspaceId,id,'同名插件目录已存在，已保留；自动安装未执行。请检查设置中的本机插件目录。');}
 }
}
