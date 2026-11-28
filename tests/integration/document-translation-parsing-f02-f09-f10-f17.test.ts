import {afterEach,describe,expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {tmpdir,homedir} from 'node:os';
import {PDFDocument} from 'pdf-lib';
import {zipSync,unzipSync,strFromU8,strToU8} from 'fflate';
import {createCanvas} from '@napi-rs/canvas';
import {WorkspaceService} from '../../packages/core/src/workspaces/service.js';
import {DocumentService} from '../../packages/core/src/documents/service.js';
import {SessionRepository} from '../../packages/core/src/sessions/repository.js';
import {SessionService} from '../../packages/core/src/sessions/service.js';
import {ArtifactService} from '../../packages/core/src/artifacts/service.js';
import {CapabilityRegistry} from '../../packages/core/src/plugins/registry.js';
import {PluginManager} from '../../packages/core/src/plugins/manager.js';
import {DocumentProcessingService} from '../../packages/core/src/documents/processing.js';
import {extractProcessingPdfPages,combineProcessingPdf} from '../../packages/core/src/documents/processing-formats.js';
import {decodeXmlText,safeFromCodePoint} from '../../packages/core/src/documents/omml.js';
import {extractNotes} from '../../packages/core/src/documents/notes.js';
import {officeAdapter} from '../../packages/core/src/documents/office.js';
import {findLibreOffice} from '../../packages/core/src/runtime/doctor.js';
import {splitMarkdownBlocks,textParsed} from '../../packages/core/src/documents/text.js';
import {anchorSchema} from '../../packages/core/src/artifacts/input.js';
import {AttachmentService} from '../../packages/core/src/documents/attachments.js';
import {documentMemoryTools} from '../../packages/core/src/tools/document-memory.js';
import {builtinTools} from '../../packages/core/src/tools/builtins.js';
import {RunRepository} from '../../packages/core/src/runs/repository.js';
import type {RunId,RunScope} from '../../packages/contracts/src/ids.js';
import type {RunRecord} from '../../packages/contracts/src/runs.js';

const loadTranslation=()=>import(new URL('../../plugins/document-translation/translation.mjs',import.meta.url).href);
const actor={callerId:'local-owner',transport:'internal' as const};
const signal=()=>new AbortController().signal;
const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const fn of cleanup.splice(0).reverse())await fn();});

function mockTranslationHost(text:string,relativePath='paper.md',mime='text/markdown'){
 const requests:any[]=[];
 const value:any={
  document:{relativePath,mime,pageCount:1},
  targetLanguage:'简体中文',
  pages:[1],
  inputBudgetBytes:32000,
  readSource:async()=>strToU8(text),
  readResource:async()=>({bytes:new Uint8Array([1,2,3]),mime:'image/png'}),
  zip:{decode:unzipSync,encode:zipSync},
  progress:()=>{},
  generate:async function*(request:any){
   requests.push(request);
   const input=JSON.parse(request.messages.at(-1).content);
   yield{kind:'delta',text:JSON.stringify({translations:input.blocks.map((block:any)=>({
    id:block.id,
    text:block.text
     .replaceAll('When p < 0.05, the result is significant.','当 p < 0.05 时结果显著。')
     .replaceAll('Middle paragraph must be translated.','中间段落必须翻译。')
     .replaceAll('Important conclusion: x > 0 holds.','重要结论：x > 0 成立。')
     .replaceAll('First bullet item','第一条列表项')
     .replaceAll('Heading after code','代码块后标题')
     .replaceAll('Visit','访问')
     .replaceAll('for details.','了解详情。')
     .replaceAll('Hello','你好')
     .replaceAll('World','世界')
   }))})};
   yield{kind:'done'};
  }
 };
 return{value,requests};
}

describe('F-02 Markdown & TXT translation regressions',()=>{
 it('does not swallow prose across < ... >, keeps code fence newlines, bare URLs, and * list prefixes',async()=>{
  const {translateDocument}=await loadTranslation();
  const source=[
   'When p < 0.05, the result is significant.',
   '',
   'Middle paragraph must be translated.',
   '',
   '> Important conclusion: x > 0 holds.',
   '',
   '* First bullet item',
   '',
   'Visit https://example.org/docs/deep_learning_guide for details.',
   '',
   '```js',
   'const Hello = 1;',
   '```',
   '# Heading after code',
   '```py',
   'x = 2',
   '```',
   '| Hello | World |',
   '| --- | --- |',
   '| Hello | World |'
  ].join('\n');
  const h=mockTranslationHost(source);
  const out=await translateDocument(h.value,signal());
  const translated=strFromU8(out.bytes);
  expect(translated).toContain('当 p < 0.05 时结果显著。');
  expect(translated).toContain('中间段落必须翻译。');
  expect(translated).toContain('> 重要结论：x > 0 成立。');
  expect(translated).toContain('* 第一条列表项');
  expect(translated).not.toContain('*第一条列表项');
  expect(translated).toContain('https://example.org/docs/deep_learning_guide');
  expect(translated).toContain('```js\nconst Hello = 1;\n```\n# 代码块后标题');
  expect(translated).toContain('| 你好 | 世界 |\n| --- | --- |\n| 你好 | 世界 |');
 });

 it('handles $ replacement patterns, escaped brackets in alt text, ?query/#hash resources, and missing images without losing translation',async()=>{
  const {translateDocument}=await loadTranslation();
  const source="Hello\n\n![cost $' $$ $& $` \\[1\\]](images/chart.png?v=2#top)\n\n![missing](images/missing.svg)\n\nWorld";
  const h=mockTranslationHost(source);
  h.value.readResource=async(name:string)=>{
   if(name==='images/chart.png')return{bytes:new Uint8Array([1]),mime:'image/png'};
   throw Object.assign(new Error('not found'),{code:'RESOURCE_UNAVAILABLE'});
  };
  const out=await translateDocument(h.value,signal());
  const translated=strFromU8(out.bytes);
  expect(translated).toContain('你好');
  expect(translated).toContain('世界');
  expect(translated).toContain("![cost $' $$ $& $` \\[1\\]](data:image/png;base64,AQ==)");
  expect(translated).toContain('![missing](images/missing.svg)');
  expect(out.warnings.some((w:string)=>w.includes('images/missing.svg'))).toBe(true);
  expect(translated.split('世界')).toHaveLength(2);
 });

 it('translates .txt as plain text without YAML front-matter stripping and preserves .txt output',async()=>{
  const {translateDocument}=await loadTranslation();
  const source='---\nHello\n\nWorld';
  const h=mockTranslationHost(source,'notes.txt','text/plain');
  const out=await translateDocument(h.value,signal());
  expect(out.extension).toBe('.txt');
  expect(out.mime).toBe('text/plain');
  expect(out.name).toBe('notes-简体中文.txt');
  expect(strFromU8(out.bytes)).toBe('---\n你好\n\n世界');
 });
});

describe('F-10 save naming, PDF/PPT aggregation, empty pages, encryption and converter pre-check',()=>{
 it('truncates overly long default filenames to <=120 chars and accepts dot filenames like paper-v1.2',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'f10-save-'));cleanup.push(()=>rm(directory,{recursive:true,force:true}));
  const root=join(directory,'workspace');await mkdir(root);
  const longName='a'.repeat(135)+'.md';
  await writeFile(join(root,longName),'Hello World');
  const workspaces=new WorkspaceService(join(directory,'config')),capabilities=new CapabilityRegistry(),documents=new DocumentService(workspaces,capabilities),repository=new SessionRepository(workspaces),artifacts=new ArtifactService(workspaces,repository,documents,capabilities),service=new DocumentProcessingService({workspaces,documents,repository,artifacts,capabilities}),plugins=new PluginManager(capabilities,workspaces);
  cleanup.push(()=>workspaces.close(),()=>documents.close(),()=>artifacts.close(),()=>plugins.close(),()=>service.close());
  const workspace=await workspaces.select(root,actor),session=await new SessionService(repository).createMain(workspace.id,'f10');
  await plugins.install(join(process.cwd(),'plugins','document-translation'),workspace.id);
  await plugins.enable('document-translation',workspace.id);
  capabilities.register(workspace.id,'model','mock-model',{capabilities:{vision:false,tools:false,contextWindow:100_000},async *generate(request){const input=JSON.parse(request.messages.at(-1)!.content as string);yield{kind:'delta',text:JSON.stringify({translations:input.blocks.map((b:any)=>({id:b.id,text:b.text.replaceAll('Hello','你好')}))})};yield{kind:'done'};}});
  const doc=await documents.open(workspace.id,longName,signal());await documents.waitReady(doc,signal());
  const runTask=async()=>{
   const started=await service.start({document:doc,sessionId:session.id,processorId:'document-translation.translate',providerId:'mock-model'},actor);
   for(let i=0;i<200;i++){const st=await service.get(workspace.id,started.id,session.id,actor);if(['ready','failed'].includes(st.status))return st;await new Promise(r=>setTimeout(r,10));}
   throw new Error('timeout');
  };
  const task1=await runTask();
  expect(task1.status).toBe('ready');
  expect(task1.preview!.name.length).toBeLessThanOrEqual(120);
  const savedDefault=await service.save(workspace.id,task1.id,session.id,actor);
  expect(savedDefault.relativePath.endsWith('.md')).toBe(true);

  const task2=await runTask();
  const savedDot=await service.save(workspace.id,task2.id,session.id,actor,'paper-v1.2');
  expect(savedDot.relativePath).toContain('paper-v1.2.md');

  const task3=await runTask();
  await expect(service.save(workspace.id,task3.id,session.id,actor,'wrong.pdf')).rejects.toMatchObject({code:'INVALID_FILENAME'});
 });

 it('keeps image-only PDF/PPT pages as-is with warning instead of failing whole translation',async()=>{
  const {translateDocument}=await loadTranslation();
  const h=mockTranslationHost('','deck.pdf','application/pdf');
  h.value.document.pageCount=2;h.value.pages=[1,2];
  h.value.readPdfPages=async()=>[
   {page:1,width:400,height:300,blocks:[]},
   {page:2,width:400,height:300,blocks:[{id:'p2-0',text:'Hello',rect:[20,30,100,12]}]}
  ];
  h.value.renderPdf=async()=>new Uint8Array([9,9]);
  const combinedParts:any[]=[];
  h.value.combinePdf=async(parts:any[])=>{combinedParts.push(...parts);return new Uint8Array([1,2,3]);};
  const out=await translateDocument(h.value,signal());
  expect(combinedParts).toHaveLength(2);
  expect(combinedParts[0].page).toBe(1);
  expect(combinedParts[0].translation.byteLength).toBe(0);
  expect(combinedParts[1].page).toBe(2);
  expect(combinedParts[1].translation.byteLength).toBe(2);
  expect(out.warnings.some((w:string)=>w.includes('第 1 页'))).toBe(true);
 });

 it('aggregates PDF fragments into coherent lines/paragraphs and combines PDFs skipping empty translations',async()=>{
  const pdf=await PDFDocument.create();
  const p1=pdf.addPage([400,500]);
  p1.drawText('Hello',{x:40,y:440,size:12});
  p1.drawText('World',{x:76,y:440,size:12});
  p1.drawText('continues cleanly on line two.',{x:40,y:424,size:12});
  p1.drawText('Second separate paragraph.',{x:40,y:360,size:12});
  pdf.addPage([400,500]); // image/blank page
  const source=await pdf.save();
  const pages=await extractProcessingPdfPages(source,[1,2],signal());
  expect(pages[0]!.blocks).toHaveLength(2);
  expect(pages[0]!.blocks[0]!.text).toContain('Hello');
  expect(pages[0]!.blocks[0]!.text).toContain('World');
  expect(pages[0]!.blocks[0]!.text).toContain('continues cleanly on line two.');
  expect(pages[0]!.blocks[1]!.text).toBe('Second separate paragraph.');
  expect(pages[1]!.blocks).toHaveLength(0);

  const translationPdf=await PDFDocument.create();
  translationPdf.addPage([400,500]).drawText('Translated page 1',{x:40,y:440,size:12});
  const merged=await combineProcessingPdf(source,[
   {page:1,translation:await translationPdf.save()},
   {page:2,translation:new Uint8Array(0)}
  ],signal());
  const loaded=await PDFDocument.load(merged);
  expect(loaded.getPageCount()).toBe(3); // original p1 + translated p1 + original p2 only
 });

 it('pre-checks LibreOffice availability before calling the model for PDF translation',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'f10-lo-precheck-'));cleanup.push(()=>rm(directory,{recursive:true,force:true}));
  const root=join(directory,'workspace');await mkdir(root);
  const pdf=await PDFDocument.create();pdf.addPage([200,200]).drawText('Hello',{x:20,y:150,size:12});
  await writeFile(join(root,'paper.pdf'),await pdf.save());
  const workspaces=new WorkspaceService(join(directory,'config')),capabilities=new CapabilityRegistry(),documents=new DocumentService(workspaces,capabilities),repository=new SessionRepository(workspaces),artifacts=new ArtifactService(workspaces,repository,documents,capabilities),service=new DocumentProcessingService({workspaces,documents,repository,artifacts,capabilities}),plugins=new PluginManager(capabilities,workspaces);
  cleanup.push(()=>workspaces.close(),()=>documents.close(),()=>artifacts.close(),()=>plugins.close(),()=>service.close());
  const workspace=await workspaces.select(root,actor),session=await new SessionService(repository).createMain(workspace.id,'lo');
  await plugins.install(join(process.cwd(),'plugins','document-translation'),workspace.id);
  await plugins.enable('document-translation',workspace.id);
  let calls=0;
  capabilities.register(workspace.id,'model','mock-model',{capabilities:{vision:false,tools:false,contextWindow:100_000},async *generate(){calls++;yield{kind:'done'};}});
  const doc=await documents.open(workspace.id,'paper.pdf',signal());await documents.waitReady(doc,signal());
  const prev=process.env.READER_LIBREOFFICE;
  process.env.READER_LIBREOFFICE=join(root,'nonexistent-soffice.exe');
  try{
   await expect(service.start({document:doc,sessionId:session.id,processorId:'document-translation.translate',providerId:'mock-model'},actor)).rejects.toMatchObject({code:'CONVERTER_UNAVAILABLE'});
   expect(calls).toBe(0);
  }finally{
   if(prev===undefined)delete process.env.READER_LIBREOFFICE;else process.env.READER_LIBREOFFICE=prev;
  }
 });
});

describe('F-09 & F-17 parsing, notes, OMML, anchors and tools',()=>{
 it('handles out-of-range XML numeric entities safely without RangeError',async()=>{
  expect(safeFromCodePoint(0x110000)).toBe('\uFFFD');
  expect(safeFromCodePoint(0xd800)).toBe('\uFFFD');
  expect(safeFromCodePoint(65)).toBe('A');
  expect(decodeXmlText('A&#x110000;B&#55296;C&amp;')).toBe('A\uFFFDB\uFFFDC&');
  const {translateDocument}=await loadTranslation();
  const xml='<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>Hello &#x110000; &amp; World</w:t></w:r></w:p></w:body></w:document>';
  const h=mockTranslationHost('','a.docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  h.value.readSource=async()=>zipSync({'word/document.xml':strToU8(xml)});
  const out=await translateDocument(h.value,signal());
  expect(strFromU8(unzipSync(out.bytes)['word/document.xml'])).toContain('你好 \uFFFD &amp; 世界');
 });

 it('extracts PPTX speaker notes with xml:space, leading zeros, XML entities, and root-relative .rels targets',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'f09-notes-'));cleanup.push(()=>rm(dir,{recursive:true,force:true}));
  const pptx=zipSync({
   'ppt/presentation.xml':strToU8('<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>'),
   'ppt/_rels/presentation.xml.rels':strToU8('<Relationships xmlns="rel"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="/ppt/slides/slide1.xml"/></Relationships>'),
   'ppt/slides/_rels/slide1.xml.rels':strToU8('<Relationships xmlns="rel"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="/ppt/notesSlides/notesSlide1.xml"/></Relationships>'),
   'ppt/notesSlides/notesSlide1.xml':strToU8('<p:notes xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t xml:space="preserve"> Key note: </a:t></a:r><a:r><a:t>0042</a:t></a:r><a:r><a:t>alpha &amp; beta &lt; 1</a:t></a:r></a:p></p:notes>')
  });
  const file=join(dir,'deck.pptx');await writeFile(file,pptx);
  const notes=await extractNotes(file);
  expect(notes).toEqual([{id:'notesSlide1.xml',page:1,text:' Key note: \n0042\nalpha & beta < 1'}]);
 });

 it('degrades oversized PPTX speaker notes XML to a warning instead of failing PPTX open',async()=>{
  if(!(await findLibreOffice()))return;
  const dir=await mkdtemp(join(tmpdir(),'f09-office-notes-'));cleanup.push(()=>rm(dir,{recursive:true,force:true}));
  const zip=unzipSync(new Uint8Array(await readFile(join(process.cwd(),'tests','fixtures','reader.pptx'))));
  zip['ppt/notesSlides/notesSlide1.xml']=strToU8('<p:notes xmlns:p="p" xmlns:a="a"><a:t>'+'A'.repeat(2_200_000)+'</a:t></p:notes>');
  const file=join(dir,'oversized-notes.pptx'),cacheDir=join(dir,'cache');
  await mkdir(cacheDir);await writeFile(file,zipSync(zip,{level:9}));
  const parsed=await officeAdapter.parse({workspaceId:'w' as any,documentId:'d' as any,version:'v' as any,path:file,cacheDir,mime:'application/vnd.openxmlformats-officedocument.presentationml.presentation',extension:'.pptx',relativePath:'oversized-notes.pptx'},signal());
  expect(parsed.pages.length).toBeGreaterThan(0);
  expect(parsed.warnings.some(w=>w.includes('演讲者备注'))).toBe(true);
 },60000);

 it('splits Markdown blocks with fence and display-math awareness while preserving exact offsets',()=>{
  const md=[
   '# Title',
   '',
   '```ts',
   'const a = 1;',
   '',
   'const b = 2;',
   '```',
   '',
   'Before math',
   '$$',
   'E = mc^2',
   '',
   'F = ma',
   '$$',
   'After multi-line math',
   '$$x^2 + y^2 = z^2$$',
   'Final paragraph'
  ].join('\n');
  const blocks=splitMarkdownBlocks(md);
  expect(blocks).toEqual([
   '# Title',
   '```ts\nconst a = 1;\n\nconst b = 2;\n```',
   'Before math',
   '$$\nE = mc^2\n\nF = ma\n$$',
   'After multi-line math',
   '$$x^2 + y^2 = z^2$$',
   'Final paragraph'
  ]);
  const parsed=textParsed({workspaceId:'w' as any,documentId:'d' as any,version:'v' as any,path:'',cacheDir:'',mime:'text/markdown',extension:'.md',relativePath:'a.md'},md,true);
  expect(parsed.blocks.map(b=>b.text)).toEqual(blocks);
 });

 it('rejects out-of-range rect coordinates in anchorSchema and AttachmentService upfront',async()=>{
  const ref={workspaceId:'w',documentId:'d',version:'a'.repeat(64)};
  expect(anchorSchema.safeParse({...ref,location:{kind:'page',page:1,rect:[-0.5,0,0.5,0.5]}}).success).toBe(false);
  expect(anchorSchema.safeParse({...ref,location:{kind:'page',page:1,rect:[0,0,1.2,0.5]}}).success).toBe(false);
  expect(anchorSchema.safeParse({...ref,location:{kind:'page',page:1,rect:[Number.NaN,0,0.5,0.5]}}).success).toBe(false);
  expect(anchorSchema.safeParse({...ref,location:{kind:'page',page:1,rect:[0.1,0.2,0.3,0.4]}}).success).toBe(true);

  const dir=await mkdtemp(join(tmpdir(),'f17-rect-'));cleanup.push(()=>rm(dir,{recursive:true,force:true}));
  const root=join(dir,'ws');await mkdir(root);await writeFile(join(root,'a.md'),'# Hi');
  const workspaces=new WorkspaceService(join(dir,'cfg')),documents=new DocumentService(workspaces),sessions=new SessionRepository(workspaces);
  cleanup.push(()=>workspaces.close(),()=>documents.close());
  const ws=await workspaces.select(root,actor),main=await new SessionService(sessions).createMain(ws.id,'m'),temp=await new SessionService(sessions).createTemporary(ws.id,main.id);
  const doc=await documents.open(ws.id,'a.md',signal());await documents.waitReady(doc,signal());
  const attachments=new AttachmentService(workspaces,sessions,documents);
  const png=createCanvas(8,8).toBuffer('image/png');
  await expect(attachments.save({actor,workspaceId:ws.id,sessionId:temp.id},png,{width:8,height:8,captureKind:'document',anchors:[{...doc,location:{kind:'page',page:1,rect:[-0.1,0,0.5,0.5]}}]})).rejects.toMatchObject({code:'INVALID_CAPTURE'});
 });

 it('returns pageImages for Word documents in revisit_document_page and uses pageReadingText in read_document_page',async()=>{
  const docRef={workspaceId:'w' as any,documentId:'d' as any,version:'a'.repeat(64) as any};
  const runId='run-1' as RunId,sessionId='sess-1' as any;
  const scope:RunScope={actor,workspaceId:docRef.workspaceId,sessionId,runId,allowArtifactWrites:false};
  const runs:any={get:vi.fn(async()=>({id:runId,workspaceId:docRef.workspaceId,sessionId,callerId:actor.callerId,request:{documents:[docRef]},context:{documents:[docRef],documentMemories:[{document:docRef,pluginId:'p',cacheKey:'k',generation:0,pageCount:1,completedPages:[1],status:'ready'}]}}))};
  const makeTools=(viewerKind:'pdf'|'markdown')=>documentMemoryTools({
   store:{load:async()=>({pages:[{page:1,summary:'s',transcription:'t',figures:[],formulas:[],terms:[],uncertainties:[],crossPageRelations:[]}]})},
   documents:{get:async()=>({...docRef,relativePath:viewerKind==='pdf'?'report.docx':'note.md',viewer:{kind:viewerKind}})}
  } as any,runs).tools;
  const revisitWord=makeTools('pdf').find(t=>t.name==='revisit_document_page')!;
  const wordRes=await revisitWord.execute({documentId:docRef.documentId,version:docRef.version,page:1},scope,signal());
  expect(wordRes.pageImages).toHaveLength(1);
  const revisitMd=makeTools('markdown').find(t=>t.name==='revisit_document_page')!;
  const mdRes=await revisitMd.execute({documentId:docRef.documentId,version:docRef.version,page:1},scope,signal());
  expect(mdRes.pageImages).toBeUndefined();

  // read_document_page includes OMML formulas, Word tables, and PPT speaker notes via pageReadingText
  const dir=await mkdtemp(join(tmpdir(),'f09-read-page-'));cleanup.push(()=>rm(dir,{recursive:true,force:true}));
  const root=join(dir,'ws');await mkdir(root);await writeFile(join(root,'doc.md'),'Raw page text');
  const workspaces=new WorkspaceService(join(dir,'cfg')),documents=new DocumentService(workspaces),repository=new SessionRepository(workspaces),runRepo=new RunRepository(workspaces);
  cleanup.push(()=>workspaces.close(),()=>documents.close());
  const ws=await workspaces.select(root,actor),session=await new SessionService(repository).createMain(ws.id,'s');
  const doc=await documents.open(ws.id,'doc.md',signal());await documents.waitReady(doc,signal());
  const store=await workspaces.storeFor(ws.id),saved=(await store.documents.get(doc))!;
  saved.parsed!.blocks.push(
   {id:'formula-1',kind:'formula',text:'$E=mc^2$',anchor:{workspaceId:doc.workspaceId,documentId:doc.documentId,version:doc.version,location:{kind:'page',page:1}}},
   {id:'note-1',kind:'notes',text:'Speaker detail',anchor:{workspaceId:doc.workspaceId,documentId:doc.documentId,version:doc.version,location:{kind:'page',page:1}}}
  );
  await store.documents.save(saved);
  const record:RunRecord={id:'r1' as RunId,kind:'agent',workspaceId:ws.id,sessionId:session.id,status:'running',requestId:'req1',request:{workspaceId:ws.id,sessionId:session.id,providerId:'m',requestId:'req1',question:'q',documents:[doc],attachmentIds:[],allowArtifactWrites:false},callerId:actor.callerId,createdAt:new Date().toISOString(),partialText:'',context:{workspaceId:ws.id,sessionId:session.id,mainRevision:0,ownRevision:0,documents:[doc],documentReadScopes:[{document:doc,pages:[1]}],messages:[],sourceRanges:[],budget:{limit:100000,inputTokens:0,reservedOutputTokens:0,estimated:true},summaryCoverage:[]}};
  await runRepo.createOrGet(record);
  const readTool=builtinTools(documents,repository,runRepo).tools.find(t=>t.name==='read_document_page')!;
  const pageResult=await readTool.execute({documentId:doc.documentId,version:doc.version,page:1},{actor,workspaceId:ws.id,sessionId:session.id,runId:'r1' as RunId,allowArtifactWrites:false},signal());
  expect(pageResult.content).toContain('$E=mc^2$');
  expect(pageResult.content).toContain('Speaker detail');
 });
});

describe('F-04, F-15 & F-19 in DocumentService & DocumentProcessingService',()=>{
 it('blocks sensitive/.git/.readerignore documents & resources, refreshes updated Markdown images with ?query/#hash, and stores relative paths',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'f04-f15-f19-'));cleanup.push(()=>rm(dir,{recursive:true,force:true}));
  const root=join(dir,'ws');await mkdir(root);
  await mkdir(join(root,'.git'));await mkdir(join(root,'private'));await mkdir(join(root,'assets'));
  await writeFile(join(root,'.env'),'SECRET=123');
  await writeFile(join(root,'.git','config'),'[core]');
  await writeFile(join(root,'.readerignore'),'private/\nignored.md\n');
  await writeFile(join(root,'ignored.md'),'secret note');
  const img1=createCanvas(4,4);img1.getContext('2d').fillStyle='red';img1.getContext('2d').fillRect(0,0,4,4);
  const png1=img1.toBuffer('image/png');
  const img2=createCanvas(4,4);img2.getContext('2d').fillStyle='blue';img2.getContext('2d').fillRect(0,0,4,4);
  const png2=img2.toBuffer('image/png');
  await writeFile(join(root,'private','hidden.png'),png1);
  await writeFile(join(root,'assets','fig1.png'),png1);
  await writeFile(join(root,'notes.md'),'![fig](./assets/fig1.png?v=2#top)\n\n![priv](./private/hidden.png)\n');

  const workspaces=new WorkspaceService(join(dir,'cfg')),documents=new DocumentService(workspaces);
  cleanup.push(()=>workspaces.close(),()=>documents.close());
  const ws=await workspaces.select(root,actor);

  // F-04: sensitive, .git, and .readerignore paths rejected
  await expect(documents.open(ws.id,'.env',signal())).rejects.toMatchObject({code:'PATH_OUTSIDE_WORKSPACE'});
  await expect(documents.open(ws.id,'.git/config',signal())).rejects.toMatchObject({code:'PATH_OUTSIDE_WORKSPACE'});
  await expect(documents.open(ws.id,'ignored.md',signal())).rejects.toMatchObject({code:'PATH_OUTSIDE_WORKSPACE'});

  // F-15 & F-04 on resources
  const doc=await documents.open(ws.id,'notes.md',signal());await documents.waitReady(doc,signal());
  const firstRes=await documents.resource(doc,'./assets/fig1.png?v=2#top');
  expect(await readFile(firstRes.path)).toEqual(png1);
  await expect(documents.resource(doc,'./private/hidden.png')).rejects.toMatchObject({code:'RESOURCE_UNAVAILABLE'});

  // F-19: SavedDocument paths in SQLite are relative (no host absolute paths)
  const store=await workspaces.storeFor(ws.id),saved=(await store.documents.get(doc))!;
  expect(isAbsolute(saved.path)).toBe(false);
  expect(isAbsolute(saved.cacheDir)).toBe(false);
  expect(isAbsolute(saved.resources!['./assets/fig1.png?v=2#top']!.path)).toBe(false);

  // F-15: replacing fig1.png on disk and reopening notes.md refreshes the snapshot
  await writeFile(join(root,'assets','fig1.png'),png2);
  await documents.open(ws.id,'notes.md',signal());
  const secondRes=await documents.resource(doc,'./assets/fig1.png?v=2#top');
  expect(await readFile(secondRes.path)).toEqual(png2);

  // F-19 backward compatibility: legacy absolute paths in SavedDocument still work
  const internal=await workspaces.internalDirectory(ws.id);
  saved.path=join(internal,saved.path);
  saved.cacheDir=join(internal,saved.cacheDir);
  await store.documents.save(saved);
  expect((await readFile((await documents.content(doc)).path,'utf8'))).toContain('fig1.png');
 });

 it('redacts os.homedir() from TRANSLATION_LOCAL_ERROR messages',async()=>{
  const capabilities=new CapabilityRegistry(),record:any={workspaceId:'w',documentId:'d',version:'v',id:'d',relativePath:'a.md',mime:'text/markdown',parseState:'ready',pageCount:1,warnings:[]};
  const session:any={id:'s',workspaceId:'w',kind:'temporary',callerId:'owner',epoch:0};
  const repository:any={getSession:vi.fn(async()=>session),registerScope:vi.fn(async()=>()=>{}),authorizeScope:vi.fn(async()=>session)};
  const documents:any={get:vi.fn(async()=>record),waitReady:vi.fn(async()=>record)};
  const workspaces:any={listRecent:async()=>[{id:'w'}]};
  const artifacts:any={getOutputDirectory:vi.fn(async()=>'outputs'),create:vi.fn()};
  const home=homedir();
  capabilities.register('*','model','m',{capabilities:{vision:false,tools:false,contextWindow:10000},generate:async function*(){}});
  capabilities.register('*','documentProcessor','p.fail',{label:'Fail',supports:()=>true,process:async()=>{throw Object.assign(new Error('本地翻译引擎失败：File "'+join(home,'secret','worker.py')+'" crashed'),{code:'TRANSLATION_LOCAL_ERROR'});}});
  const service=new DocumentProcessingService({workspaces,documents,repository,capabilities,artifacts});
  const task=await service.start({document:{workspaceId:'w' as any,documentId:'d' as any,version:'v' as any},sessionId:'s' as any,providerId:'m',processorId:'p.fail'},{callerId:'owner',transport:'http'});
  let finalTask=task;
  for(let i=0;i<50;i++){finalTask=await service.get('w' as any,task.id,'s' as any,{callerId:'owner',transport:'http'});if(finalTask.status==='failed')break;await new Promise(r=>setTimeout(r,5));}
  expect(finalTask.status).toBe('failed');
  expect(finalTask.error?.code).toBe('TRANSLATION_LOCAL_ERROR');
  expect(finalTask.error?.message).not.toContain(home);
  expect(finalTask.error?.message).toContain('~');
  await service.close();
 });
});
