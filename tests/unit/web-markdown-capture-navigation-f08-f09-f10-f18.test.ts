import {describe,expect,it} from 'vitest';
import {createElement,type ComponentType} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {mkdtemp,mkdir,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {fitFullScreenDimensions} from '../../apps/web/src/capture/screen-capture.js';
import {captureDocument,type AbortableViewerHandle} from '../../apps/web/src/capture/providers.js';
import {splitMarkdownBlocks} from '../../apps/web/src/selection/anchors.js';
import {splitMarkdownBlocks as backendSplitMarkdownBlocks} from '../../packages/core/src/documents/text.js';
import {initialState,type WorkbenchState} from '../../apps/web/src/workbench/state.js';
import type {Submissions} from '../../apps/web/src/workbench/submissions.js';
import type {DocumentRecord,DocumentRef,SourceAnchor} from '../../packages/contracts/src/documents.js';
import type {RunId,SessionId,WorkspaceId} from '../../packages/contracts/src/ids.js';
import type {AskRequest} from '../../packages/contracts/src/sessions.js';

// Dynamic loader keeps root `tsc --noEmit` (which has no `--jsx`) happy while Vitest transforms TSX modules.
const loadTsx=<T,>(relativePath:string)=>import(relativePath) as Promise<T>;

const wsId='ws-test' as WorkspaceId;
const docRef:DocumentRef={workspaceId:wsId,documentId:'doc-1' as DocumentRef['documentId'],version:'v1' as DocumentRef['version']};

function docRecord(overrides:Partial<DocumentRecord>):DocumentRecord{
 return{
  ...docRef,
  id:docRef.documentId,
  relativePath:'sample.pdf',
  mime:'application/pdf',
  viewer:{kind:'pdf'},
  parseState:'ready',
  pageCount:10,
  processingRunId:'run-doc' as RunId,
  warnings:[],
  ...overrides,
 };
}

describe('F-08: screen capture full-screen dimension policy',()=>{
 it('permits dual-4K and 5K full-screen frames without hitting the 16 MP cropped limit',()=>{
  expect(fitFullScreenDimensions(5120,2880)).toEqual({width:5120,height:2880});
  expect(fitFullScreenDimensions(7680,2160)).toEqual({width:7680,height:2160});
  expect(fitFullScreenDimensions(7680,4320)).toEqual({width:7680,height:4320});
 });

 it('proportionally scales extreme frames above 64 MP instead of rejecting before cropping',()=>{
  const fitted=fitFullScreenDimensions(16000,9000);
  expect(fitted.width*fitted.height).toBeLessThanOrEqual(64*1024*1024);
  expect(Math.abs(fitted.width/fitted.height-16/9)).toBeLessThan(0.01);
  expect(()=>fitFullScreenDimensions(1,100)).toThrow();
 });
});

describe('F-17: captureDocument forwards external AbortSignal',()=>{
 it('passes the caller signal directly into viewer.capture and honours cancellation',async()=>{
  const controller=new AbortController();
  let received:AbortSignal|undefined;
  const viewer:AbortableViewerHandle={
   navigate:async()=>{},
   getSelection:()=>null,
   capture:async(_rect,signal)=>{
    received=signal;
    return new Promise((_resolve,reject)=>{
     signal?.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true});
    });
   },
  };
  const promise=captureDocument(viewer,{x:0,y:0,width:100,height:100},controller.signal);
  expect(received).toBe(controller.signal);
  controller.abort();
  await expect(promise).rejects.toMatchObject({name:'AbortError'});
 });

 it('rejects immediately without invoking capture when already aborted',async()=>{
  const controller=new AbortController();
  controller.abort();
  let called=false;
  const viewer:AbortableViewerHandle={
   navigate:async()=>{},
   getSelection:()=>null,
   capture:async()=>{called=true;return{blob:new Blob(),width:1,height:1,anchors:[]};},
  };
  await expect(captureDocument(viewer,{x:0,y:0,width:10,height:10},controller.signal)).rejects.toThrow();
  expect(called).toBe(false);
 });
});

describe('F-09: Markdown fence & display math block splitting and anchors',()=>{
 it('keeps fenced code blocks with blank lines intact and isolates display math blocks',()=>{
  const md=[
   '# Title',
   '',
   '```ts',
   'const a = 1;',
   '',
   'const b = 2;',
   '```',
   '',
   'Intro line',
   '$$',
   'E = mc^2',
   '',
   'a^2 + b^2 = c^2',
   '$$',
   'Single line below',
   '$$x + y = z$$',
   'After math',
   '',
   '```tex',
   '$$',
   'not split inside fence',
   '$$',
   '```',
  ].join('\n');

  const blocks=splitMarkdownBlocks(md);
  expect(blocks.map(block=>block.text)).toEqual(backendSplitMarkdownBlocks(md));
  expect(blocks.map(block=>block.id)).toEqual(['b0','b1','b2','b3','b4','b5','b6','b7']);
  expect(blocks[0]!.text).toBe('# Title');
  expect(blocks[1]!.text).toContain('const a = 1;\n\nconst b = 2;');
  expect(blocks[2]!.text).toBe('Intro line');
  expect(blocks[3]!.text).toBe('$$\nE = mc^2\n\na^2 + b^2 = c^2\n$$');
  expect(blocks[4]!.text).toBe('Single line below');
  expect(blocks[5]!.text).toBe('$$x + y = z$$');
  expect(blocks[6]!.text).toBe('After math');
  expect(blocks[7]!.text).toContain('not split inside fence');
 });

 it('renders data-block-id wrappers around KaTeX display math and multi-paragraph fenced code blocks',async()=>{
  const {MarkdownViewer}=await loadTsx<{MarkdownViewer:ComponentType<{text:string;document?:DocumentRef}>}>('../../apps/web/src/documents/MarkdownViewer.tsx');
  const md=[
   '# Formula Section',
   '',
   '```python',
   'def foo():',
   '',
   '    return 42',
   '```',
   '',
   '$$',
   '\\int_0^1 x^2\\,dx = \\frac{1}{3}',
   '$$',
   '',
   'Closing paragraph.',
  ].join('\n');

  const html=renderToStaticMarkup(createElement(MarkdownViewer,{text:md,document:docRef}));
  expect(html).toContain('data-block-id="b0"');
  expect(html).toContain('data-block-id="b1"');
  expect(html).toMatch(/<div[^>]*class="math-block"[^>]*data-block-id="b2"[^>]*>/);
  expect(html).toContain('katex-display');
  expect(html).toContain('data-block-id="b3"');
  // The closing paragraph must still be b3 (not shifted by the blank line inside the code fence).
  expect(html).toMatch(/<p[^>]*data-block-id="b3"[^>]*>.*Closing paragraph\..*<\/p>/);
 });
});

describe('F-10: TranslationDialog locks page-range scope for Word/MD/TXT',()=>{
 it('disables custom page range for Word, Markdown, and plain text even with multiple pages',async()=>{
  const {supportsPageRangeTranslation}=await loadTsx<{supportsPageRangeTranslation:(doc:Pick<DocumentRecord,'relativePath'|'mime'|'pageCount'>)=>boolean}>('../../apps/web/src/workbench/TranslationDialog.tsx');
  expect(supportsPageRangeTranslation(docRecord({relativePath:'paper.docx',mime:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',pageCount:12}))).toBe(false);
  expect(supportsPageRangeTranslation(docRecord({relativePath:'legacy.doc',mime:'application/msword',pageCount:5}))).toBe(false);
  expect(supportsPageRangeTranslation(docRecord({relativePath:'notes.md',mime:'text/markdown',pageCount:3}))).toBe(false);
  expect(supportsPageRangeTranslation(docRecord({relativePath:'guide.markdown',mime:'application/octet-stream',pageCount:3}))).toBe(false);
  expect(supportsPageRangeTranslation(docRecord({relativePath:'readme.txt',mime:'text/plain',pageCount:4}))).toBe(false);
 });

 it('keeps custom page range available for multi-page PDF and PPT/PPTX',async()=>{
  const {supportsPageRangeTranslation}=await loadTsx<{supportsPageRangeTranslation:(doc:Pick<DocumentRecord,'relativePath'|'mime'|'pageCount'>)=>boolean}>('../../apps/web/src/workbench/TranslationDialog.tsx');
  expect(supportsPageRangeTranslation(docRecord({relativePath:'paper.pdf',mime:'application/pdf',pageCount:12}))).toBe(true);
  expect(supportsPageRangeTranslation(docRecord({relativePath:'slides.pptx',mime:'application/vnd.openxmlformats-officedocument.presentationml.presentation',pageCount:8}))).toBe(true);
  expect(supportsPageRangeTranslation(docRecord({relativePath:'deck.ppt',mime:'application/vnd.ms-powerpoint',pageCount:4}))).toBe(true);
  expect(supportsPageRangeTranslation(docRecord({relativePath:'single.pdf',mime:'application/pdf',pageCount:1}))).toBe(false);
 });
});

describe('F-14: applyAcceptedSubmission preserves new drafts, screenshots, selections, and artifact toggle',()=>{
 it('does not wipe newer draft or attachments entered before an auto-replayed submission resolves',async()=>{
  const {applyAcceptedSubmission}=await loadTsx<{applyAcceptedSubmission:(previous:WorkbenchState,request:AskRequest,runId:RunId,accepted:Submissions)=>WorkbenchState}>('../../apps/web/src/workbench/Workbench.tsx');
  const sessionId='session-1' as SessionId;
  const runId='run-1' as RunId;
  const previous=initialState(wsId);
  previous.drafts[sessionId]='brand new draft text';
  previous.artifactWrites[sessionId]=true;
  previous.attachments[sessionId]=[
   {id:'att-old' as any,workspaceId:wsId,sessionId,mime:'image/png',sha256:'a',anchors:[],width:10,height:10},
   {id:'att-new' as any,workspaceId:wsId,sessionId,mime:'image/png',sha256:'b',anchors:[],width:20,height:20},
  ];
  previous.selections[sessionId]={text:'new selection',anchors:[]};

  const replayedRequest:AskRequest={
   requestId:'req-1',
   workspaceId:wsId,
   sessionId,
   question:'old unconfirmed question',
   documents:[],
   attachmentIds:['att-old' as any],
   providerId:'demo',
   allowArtifactWrites:false,
  };

  const next=applyAcceptedSubmission(previous,replayedRequest,runId,{[sessionId]:{request:replayedRequest,runId,modelScope:'global'}});
  expect(next.drafts[sessionId]).toBe('brand new draft text');
  expect(next.attachments[sessionId]!.map(item=>item.id)).toEqual(['att-new']);
  expect(next.selections[sessionId]).toEqual({text:'new selection',anchors:[]});
  expect(next.artifactWrites[sessionId]).toBe(true);
  expect(next.activeRuns[sessionId]).toBe(runId);
 });

 it('clears matching draft, selection, attachments, and artifactWrites when they belong to the submitted request',async()=>{
  const {applyAcceptedSubmission}=await loadTsx<{applyAcceptedSubmission:(previous:WorkbenchState,request:AskRequest,runId:RunId,accepted:Submissions)=>WorkbenchState}>('../../apps/web/src/workbench/Workbench.tsx');
  const sessionId='session-1' as SessionId;
  const runId='run-2' as RunId;
  const selection={text:'exact quote',anchors:[]};
  const previous=initialState(wsId);
  previous.drafts[sessionId]='matching question';
  previous.artifactWrites[sessionId]=true;
  previous.selections[sessionId]=selection;
  previous.attachments[sessionId]=[{id:'att-1' as any,workspaceId:wsId,sessionId,mime:'image/png',sha256:'a',anchors:[],width:10,height:10}];

  const request:AskRequest={
   requestId:'req-2',
   workspaceId:wsId,
   sessionId,
   question:'matching question',
   documents:[],
   selection,
   attachmentIds:['att-1' as any],
   providerId:'demo',
   allowArtifactWrites:true,
  };

  const next=applyAcceptedSubmission(previous,request,runId,{[sessionId]:{request,runId,modelScope:'global'}});
  expect(next.drafts[sessionId]).toBe('');
  expect(next.attachments[sessionId]).toEqual([]);
  expect(next.selections[sessionId]).toBeUndefined();
  expect(next.artifactWrites[sessionId]).toBe(false);
 });
});

describe('F-18: ImageViewer renders normalized highlight overlay for targeted page anchors',()=>{
 it('renders percentage highlight overlay when navigation targets the image document with rect',async()=>{
  const {ImageViewer}=await loadTsx<{ImageViewer:ComponentType<{document:DocumentRecord;navigation?:{anchor:SourceAnchor;nonce:number}|SourceAnchor|null}>}>('../../apps/web/src/documents/ImageViewer.tsx');
  const imageDoc=docRecord({relativePath:'diagram.png',mime:'image/png',viewer:{kind:'image'},pageCount:1});
  const anchor:SourceAnchor={...docRef,location:{kind:'page',page:1,rect:[0.1,0.2,0.3,0.4]}};
  const html=renderToStaticMarkup(createElement(ImageViewer,{document:imageDoc,navigation:{anchor,nonce:1}}));
  expect(html).toContain('class="image-stage"');
  expect(html).toContain('class="source-highlight"');
  expect(html).toContain('left:10%');
  expect(html).toContain('top:20%');
  expect(html).toContain('width:30%');
  expect(html).toContain('height:40%');
 });

 it('omits highlight overlay when navigation targets another version or has no rect',async()=>{
  const {ImageViewer}=await loadTsx<{ImageViewer:ComponentType<{document:DocumentRecord;navigation?:{anchor:SourceAnchor;nonce:number}|SourceAnchor|null}>}>('../../apps/web/src/documents/ImageViewer.tsx');
  const imageDoc=docRecord({relativePath:'diagram.png',mime:'image/png',viewer:{kind:'image'},pageCount:1});
  const otherVersion:SourceAnchor={...docRef,version:'v-other' as DocumentRef['version'],location:{kind:'page',page:1,rect:[0.1,0.2,0.3,0.4]}};
  const htmlOther=renderToStaticMarkup(createElement(ImageViewer,{document:imageDoc,navigation:{anchor:otherVersion,nonce:2}}));
  expect(htmlOther).not.toContain('source-highlight');

  const noRect:SourceAnchor={...docRef,location:{kind:'page',page:1}};
  const htmlNoRect=renderToStaticMarkup(createElement(ImageViewer,{document:imageDoc,navigation:{anchor:noRect,nonce:3}}));
  expect(htmlNoRect).not.toContain('source-highlight');
 });
});

describe('F-20: prepare-package-bundles.mjs self-healing and argument validation',()=>{
 const script=resolve('scripts/prepare-package-bundles.mjs');
 const runScript=(args:string[])=>new Promise<{code:number|null;stdout:string;stderr:string}>((done,reject)=>{
  const child=spawn(process.execPath,[script,...args],{windowsHide:true,stdio:['ignore','pipe','pipe'],shell:false});
  let stdout='',stderr='';
  child.stdout.on('data',d=>stdout+=d);
  child.stderr.on('data',d=>stderr+=d);
  child.once('error',reject);
  child.once('exit',code=>done({code,stdout,stderr}));
 });

 it('is idempotent on restore and rejects missing --directory value',async()=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'reader-pack-f20-')));
  try{
   await writeFile(join(dir,'package.json'),'{"name":"demo","version":"1.0.0"}\n','utf8');
   const cleanRestore=await runScript(['restore','--directory',dir]);
   expect(cleanRestore.code).toBe(0);
   const badArg=await runScript(['restore','--directory']);
   expect(badArg.code).not.toBe(0);
   expect(badArg.stderr).toContain('--directory requires a path argument');
  }finally{
   await rm(dir,{recursive:true,force:true});
  }
 });

 it('restores untouched injected manifest after an interrupted pack',async()=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'reader-pack-heal-')));
  try{
   const original='{\n  "name": "demo",\n  "version": "1.0.0"\n}\n';
   const injected='{\n  "name": "demo",\n  "version": "1.0.0",\n  "bundleDependencies": ["katex"]\n}\n';
   await mkdir(join(dir,'.reader-runtime'),{recursive:true});
   await writeFile(join(dir,'.reader-runtime','package-json-before-pack.json'),original,'utf8');
   await writeFile(join(dir,'.reader-runtime','package-json-before-pack.json.expected'),injected,'utf8');
   await writeFile(join(dir,'package.json'),injected,'utf8');
   await writeFile(join(dir,'package.json.prepack-tmp'),'stale','utf8');
   const result=await runScript(['restore','--directory',dir]);
   expect(result.code).toBe(0);
   expect(await readFile(join(dir,'package.json'),'utf8')).toBe(original);
  }finally{
   await rm(dir,{recursive:true,force:true});
  }
 });
});
