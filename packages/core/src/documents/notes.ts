import {readFile} from 'node:fs/promises';
import {posix} from 'node:path';
import {strFromU8} from 'fflate';
import {boundedUnzip} from './bounded-zip.js';
import {parseOrderedXml,tagOf,childrenOf,attribute,textContent,type XmlNode} from './omml.js';
function findAll(nodes:XmlNode[],tag:string):XmlNode[]{
 const found:XmlNode[]=[];
 const walk=(node:XmlNode)=>{if(tagOf(node)===tag)found.push(node);for(const child of childrenOf(node))walk(child);};
 for(const node of nodes)walk(node);
 return found;
}
function collectNoteText(nodes:XmlNode[]):string[]{
 const out:string[]=[];
 const walk=(node:XmlNode)=>{
  if(tagOf(node)==='a:t'){out.push(textContent(node));return;}
  for(const child of childrenOf(node))walk(child);
 };
 for(const node of nodes)walk(node);
 return out;
}
function resolvePackageTarget(baseDir:string,target:string):string{
 const normalized=target.replaceAll('\\','/');
 return normalized.startsWith('/')?posix.normalize(normalized.slice(1)):posix.normalize(posix.join(baseDir,normalized));
}
export async function extractNotes(path:string):Promise<Array<{page:number;text:string;id:string}>>{
 const zip=boundedUnzip(new Uint8Array(await readFile(path)),{
  filter:name=>/^ppt\/(presentation\.xml|_rels\/presentation\.xml\.rels|slides\/_rels\/slide\d+\.xml\.rels|notesSlides\/notesSlide\d+\.xml)$/.test(name),
  limits:{maxEntryBytes:2*1024*1024,maxTotalBytes:64*1024*1024}
 });
 const parse=(name:string)=>zip[name]?parseOrderedXml(strFromU8(zip[name]!)):[];
 const presentation=parse('ppt/presentation.xml');
 const relationships=findAll(parse('ppt/_rels/presentation.xml.rels'),'Relationship');
 const slides=findAll(presentation,'p:sldId');
 const mapping=new Map<string,number>();
 slides.forEach((slide,index)=>{
  const rId=attribute(slide,'r:id');
  const relation=relationships.find(item=>attribute(item,'Id')===rId);
  const target=relation?attribute(relation,'Target'):undefined;
  if(!relation||!target||attribute(relation,'TargetMode')==='External')return;
  const slidePath=resolvePackageTarget('ppt',target);
  const relationsPath=posix.join(posix.dirname(slidePath),'_rels',posix.basename(slidePath)+'.rels');
  const notesRelation=findAll(parse(relationsPath),'Relationship').find(item=>(attribute(item,'Type')??'').endsWith('/notesSlide')&&attribute(item,'TargetMode')!=='External');
  const notesTarget=notesRelation?attribute(notesRelation,'Target'):undefined;
  if(notesTarget)mapping.set(resolvePackageTarget(posix.dirname(slidePath),notesTarget),index+1);
 });
 return Object.entries(zip).filter(([name])=>name.startsWith('ppt/notesSlides/')).map(([id,bytes])=>({id:posix.basename(id),page:mapping.get(id)??0,text:collectNoteText(parseOrderedXml(strFromU8(bytes))).join('\n')}));
}
