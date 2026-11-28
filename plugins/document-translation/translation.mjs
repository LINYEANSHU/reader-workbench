import MarkdownIt from 'markdown-it';
const encoder=new TextEncoder(),decoder=new TextDecoder(),markdownParser=new MarkdownIt();
function preserveCodeBlocks(text,keep,prose=value=>value){
 const offsets=[0];for(const match of text.matchAll(/\n/g))offsets.push(match.index+1);
 const ranges=markdownParser.parse(text,{}).filter(token=>['code_block','fence'].includes(token.type)&&token.map).map(token=>{
  const start=offsets[token.map[0]];let end=offsets[token.map[1]]??text.length;
  if(end>start&&text[end-1]==='\n'){end--;if(end>start&&text[end-1]==='\r')end--;}
  return{start,end};
 });
 let position=0,result='';for(const range of ranges){result+=prose(text.slice(position,range.start))+keep(text.slice(range.start,range.end));position=range.end;}return result+prose(text.slice(position));
}
const fail=(code,message)=>{throw Object.assign(new Error(message),{code:'TRANSLATION_'+code});};
const safeFromCodePoint=code=>Number.isInteger(code)&&code>=0&&code<=0x10ffff&&!(code>=0xd800&&code<=0xdfff)?String.fromCodePoint(code):'\uFFFD';
export function supportsDocument(document){return /\.(md|markdown|txt|doc|docx|pdf|ppt|pptx)$/i.test(document.relativePath);}
export function validateTranslations(values,expected){if(!Array.isArray(values)||values.length!==expected.length)fail('COVERAGE','译文未完整覆盖全部编号块，无法保存');const ids=new Set(expected),result=new Map();for(const block of values){if(!block||typeof block.id!=='string'||!ids.has(block.id)||result.has(block.id)||typeof block.text!=='string'||!block.text.trim())fail('COVERAGE','译文编号缺失、重复或含未授权编号');result.set(block.id,block.text);}return result;}
function createProtector(){
 const originals=[],keep=value=>{const id='__RW_KEEP_'+originals.length+'__';originals.push(value);return id;};
 const inlineLabel=value=>value.replace(/(__RW_KEEP_\d+__)|\$(?:\\.|[^$\r\n])+\$|`+[^`\r\n]*`+|https?:\/\/[^\s<>()]+(?<![.,;:!?])|\\[\\`*_{}\[\]()#+.!|>~-]|[*_~]+|\|/g,(value,existing)=>existing??keep(value));
 const inlinePattern=/(__RW_KEEP_\d+__)|`+[^`\r\n]*`+|\$(?:\\.|[^$\r\n])+\$|\\\([\s\S]*?\\\)|!\[(?:\\.|[^\]\r\n])*\]\((?:[^()\r\n]|\([^()\r\n]*\))*\)|!\[(?:\\.|[^\]\r\n])*\]\[[^\]\r\n]*\]|<(?:https?:\/\/[^\s<>]+|[A-Za-z][A-Za-z0-9-]*(?:\s+[^<>\r\n]*)?\/?|\/[A-Za-z][A-Za-z0-9-]*)>|(\[(?:\\.|[^\]\r\n])+\])(\((?:[^()\r\n]|\([^()\r\n]*\))*\)|\[[^\]\r\n]*\])|https?:\/\/[^\s<>()]+(?<![.,;:!?])|\\[\\`*_{}\[\]()#+.!|>~-]|[*_~]+|\|/g;
 const blockPattern=/(`+[^`\r\n]*`+)|\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]/g;
 return{
  originals,
  maskBlocks(text){return preserveCodeBlocks(text,keep,part=>part.replace(blockPattern,(value,code)=>code??keep(value)));},
  maskInline(text){return text.replace(inlinePattern,(value,existing,label,target)=>existing??(label?keep('[')+inlineLabel(label.slice(1,-1))+keep(']'+target):keep(value)));},
  restore(before,after){
   if(JSON.stringify(after.match(/__RW_KEEP_\d+__/g)??[])!==JSON.stringify(before.match(/__RW_KEEP_\d+__/g)??[]))fail('PROTECTED','模型没有原样保留代码、公式或资源标记的顺序');
   return after.replace(/__RW_KEEP_(\d+)__/g,(_all,index)=>{if(originals[Number(index)]===undefined)fail('PROTECTED','模型返回了未知保护标记');return originals[Number(index)];});
  }
 };
}
function parseResponse(text){try{const clean=text.trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,'');const value=JSON.parse(clean);return value.translations;}catch{fail('PROTOCOL','模型未返回有效的编号译文 JSON');}}
async function translateBlocks(host,blocks,signal){const result=new Map(),system='DOCUMENT_TRANSLATION_BLOCKS\nTranslate every numbered block into '+host.targetLanguage+'. Return exactly JSON {"translations":[{"id":"unchanged id","text":"full translation"}]}. Keep every __RW_KEEP_n__ token exactly once, unchanged and in its original position relative to adjacent text. Preserve Markdown structure, numbering and inline link labels. Do not summarize, omit, add commentary or invent IDs. Translate prose only; preserve mathematical symbols and numeric values.';const limit=Math.max(1,Math.min(48_000,host.inputBudgetBytes-encoder.encode(system).length-2000));let completed=0;
 for(let index=0;index<blocks.length;){signal.throwIfAborted();const batch=[];let size=0;while(index<blocks.length&&batch.length<512){const block=blocks[index],length=encoder.encode(JSON.stringify(block)).length+4;if(length>limit)fail('INPUT_LIMIT','单个正文块超过模型输入预算，请缩小选区或拆分文档');if(batch.length&&size+length>limit)break;batch.push(block);size+=length;index++;}const request={messages:[{role:'system',content:system},{role:'user',content:JSON.stringify({targetLanguage:host.targetLanguage,blocks:batch})}],tools:[],toolChoice:'none'};let text='';for await(const event of host.generate(request,signal)){signal.throwIfAborted();if(event.kind==='tool-call')fail('PROTOCOL','翻译过程中不能调用模型工具');if(event.kind==='delta'){text+=event.text;if(encoder.encode(text).length>16*1024*1024)fail('OUTPUT_LIMIT','单批译文超过安全大小，请缩小处理范围');}}const values=validateTranslations(parseResponse(text),batch.map(block=>block.id));for(const [id,value]of values)result.set(id,value);completed+=batch.length;host.progress({completed,total:blocks.length,label:'已翻译 '+completed+' / '+blocks.length+' 块'});}
 return result;
}
const xmlDecode=text=>text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,(_match,entity)=>entity[0]==='#'?safeFromCodePoint(entity[1].toLowerCase()==='x'?parseInt(entity.slice(2),16):parseInt(entity.slice(1),10)):({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"}[entity]??_match));
const xmlEncode=text=>text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
function truncateStem(value,maxLength){let out='';for(const ch of value){if(out.length+ch.length>maxLength)break;out+=ch;}return out.replace(/[. ]+$/,'')||'document';}
function outputFileName(host,extension){
 const rawStem=host.document.relativePath.replaceAll('\\','/').split('/').at(-1).replace(/\.[^.]+$/,'');
 const lang=host.targetLanguage.replace(/[^\p{L}\p{N}_-]/gu,'').slice(0,24)||'translated';
 const suffix='-'+lang+extension;
 const maxStem=Math.max(1,Math.min(96,120-suffix.length));
 return truncateStem(rawStem,maxStem)+suffix;
}
async function portableMarkdown(host,text,signal,warnings){
 // Code examples are literal text, never resource references from the snapshot.
 const examples=[];let marker='__RW_CODE_EXAMPLE_';while(text.includes(marker))marker+='_';
 const keep=value=>{const id=marker+examples.length+'__';examples.push(value);return id;};
 text=preserveCodeBlocks(text,keep,part=>part.replace(/`+[^`\r\n]*`+/g,keep));
 // Use the same Markdown parser as resource snapshots, including normalized URLs.
 const parser=new MarkdownIt(),images=[],resources=new Map(),imageRule=parser.inline.ruler.getRules('').find(rule=>rule.name==='image');
 parser.inline.ruler.at('image',(state,silent)=>{const start=state.pos,labelEnd=state.md.helpers.parseLinkLabel(state,start+1,false),matched=imageRule(state,silent);if(matched&&!silent){const token=state.tokens.at(-1),name=token.attrGet('src');images.push({raw:state.src.slice(start,state.pos),name,inline:state.src[labelEnd+1]==='(',rawAlt:state.src.slice(start+2,labelEnd),title:token.attrGet('title')});resources.set(name,null);}return matched;});
 parser.parse(text,{});
 for(const name of resources.keys()){
  signal.throwIfAborted();
  if(/^(?:https?:|data:|\/|#)/i.test(name))continue;
  const cleanName=name.replace(/[?#].*$/,'');
  let resource;
  try{resource=await host.readResource(name);}
  catch{if(cleanName&&cleanName!==name){try{resource=await host.readResource(cleanName);}catch{}}}
  if(!resource||!resource.mime?.startsWith('image/')){warnings.push('Markdown 引用图片未能内嵌，已保留原相对路径：'+name);continue;}
  resources.set(name,'data:'+resource.mime+';base64,'+Buffer.from(resource.bytes).toString('base64'));
 }
 const replacements=[];for(const match of text.matchAll(/^ {0,3}\[[^\]]+\]:[ \t]*/gm)){const start=match.index+match[0].length,destination=parser.helpers.parseLinkDestination(text,start,text.length);if(destination.ok){const embedded=resources.get(parser.normalizeLink(destination.str));if(embedded)replacements.push({start,end:destination.pos,value:embedded});}}
 for(const replacement of replacements.toReversed())text=text.slice(0,replacement.start)+replacement.value+text.slice(replacement.end);
 for(const image of images){
  const embedded=resources.get(image.name);
  if(image.inline&&embedded){
   const replacement='!['+image.rawAlt+']('+embedded+(image.title?' '+JSON.stringify(image.title):'')+')';
   text=text.replaceAll(image.raw,()=>replacement);
  }
 }
 return text.replace(new RegExp(marker+'(\\d+)__','g'),(_all,index)=>examples[Number(index)]);
}
async function markdown(host,signal,source){
 const protector=createProtector(),lines=protector.maskBlocks(source).split(/(\r?\n)/),blocks=[],positions=[];
 const tableRow=line=>{
  const pipes=[...line.matchAll(/__RW_KEEP_(\d+)__/g)].filter(match=>protector.originals[Number(match[1])]==='|');if(!pipes.length)return;
  const cells=[];let start=0;for(const pipe of pipes){cells.push({start,end:pipe.index,text:line.slice(start,pipe.index)});start=pipe.index+pipe[0].length;}cells.push({start,end:line.length,text:line.slice(start)});
  if(!cells[0].text.trim())cells.shift();if(cells.length&&!cells.at(-1).text.trim())cells.pop();return cells;
 };
 const addCells=(index,cells)=>{for(const cell of cells){const leading=cell.text.match(/^\s*/)[0],trailing=cell.text.match(/\s*$/)[0],text=cell.text.trim();if(!text||/^(?:\s*__RW_KEEP_\d+__)*\s*$/.test(text))continue;const id='md-'+blocks.length;blocks.push({id,text});positions.push({index,id,start:cell.start,end:cell.end,leading,trailing,cell:true});}};
 let frontMatter=false,tableColumns=0;
 for(let index=0;index<lines.length;index+=2){
  const line=lines[index];if(index===0&&line==='---'){frontMatter=true;continue;}if(frontMatter){if(line==='---'||line==='...')frontMatter=false;continue;}
  if(tableColumns){
   if(line.includes('|')){
    const maskedLine=protector.maskInline(line),cells=tableRow(maskedLine);
    if(cells?.length===tableColumns){lines[index]=maskedLine;addCells(index,cells);continue;}
   }
   tableColumns=0;
  }
  const nextLine=lines[index+2]??'';
  if(line.includes('|')&&nextLine.includes('|')&&/^[\s|:-]+$/.test(nextLine)&&!/^(?: {4}|\t| {0,3}(?:#{1,6}(?:\s|$)|>|(?:[-+*]|\d+[.)])\s))/.test(line)&&!/^ {4}|^\t/.test(nextLine)){
   const maskedHeader=protector.maskInline(line),maskedDivider=protector.maskInline(nextLine);
   const cells=tableRow(maskedHeader),divider=tableRow(maskedDivider);
   if(cells?.length&&divider?.length===cells.length&&divider.every(cell=>/^:?-+:?$/.test(cell.text.trim()))){
    lines[index]=maskedHeader;lines[index+2]=maskedDivider;addCells(index,cells);tableColumns=cells.length;index+=2;continue;
   }
  }
  if(!line.trim()||/^\s*(?:\[[^\]]+\]:|(?:[-:*|_]\s*)+$|__RW_KEEP_\d+__\s*$)/.test(line))continue;
  const prefix=line.match(/^(?:\s*(?:#{1,6}\s+|>\s*|[-+*]\s+|\d+[.)]\s+))*/)?.[0]??'',rawBody=line.slice(prefix.length);
  if(!rawBody.trim())continue;
  const maskedBody=protector.maskInline(rawBody);
  if(/^(?:\s*__RW_KEEP_\d+__)*\s*$/.test(maskedBody))continue;
  lines[index]=prefix+maskedBody;
  const id='md-'+blocks.length;blocks.push({id,text:maskedBody});positions.push({index,id,prefix});
 }
 const before=lines.join(''),translated=await translateBlocks(host,blocks,signal);
 for(const position of positions.toReversed()){
  const value=translated.get(position.id);if(position.cell){if(/[\r\n|]/.test(value))fail('PROTECTED','模型改变了 Markdown 表格的单元格结构');lines[position.index]=lines[position.index].slice(0,position.start)+position.leading+value.trim()+position.trailing+lines[position.index].slice(position.end);}else lines[position.index]=position.prefix+value;
 }
 const warnings=[];
 const text=await portableMarkdown(host,protector.restore(before,lines.join('')),signal,warnings);
 return{name:outputFileName(host,'.md'),mime:'text/markdown',extension:'.md',bytes:encoder.encode(text),previewText:text,warnings};
}
async function plainText(host,signal,source){
 const chunks=source.split(/(\r?\n[ \t]*\r?\n+)/),blocks=[],positions=[];
 const addPiece=(parts,index,text)=>{
  const leading=text.match(/^\s*/)[0],trailing=text.match(/\s*$/)[0],core=text.trim();
  if(!core)return;
  const id='txt-'+blocks.length;blocks.push({id,text:core});positions.push({parts,index,id,leading,trailing});
 };
 const nested=new Map();
 for(let index=0;index<chunks.length;index+=2){
  const chunk=chunks[index];if(!chunk.trim())continue;
  if(encoder.encode(chunk).length>8000){
   const lines=chunk.split(/(\r?\n)/);nested.set(index,lines);
   for(let lineIndex=0;lineIndex<lines.length;lineIndex+=2)addPiece(lines,lineIndex,lines[lineIndex]);
  }else addPiece(chunks,index,chunk);
 }
 const translated=await translateBlocks(host,blocks,signal);
 for(const position of positions)position.parts[position.index]=position.leading+translated.get(position.id)+position.trailing;
 for(const [index,lines] of nested)chunks[index]=lines.join('');
 const text=chunks.join('');
 return{name:outputFileName(host,'.txt'),mime:'text/plain',extension:'.txt',bytes:encoder.encode(text),previewText:text,warnings:[]};
}
function docxSpans(xml){
 // Keep original XML offsets so only editable text nodes change; never reserialize media or OMML.
 const spans=[],ignored=[],protectedTags=new Set(['w:fldSimple','w:instrText','w:drawing','w:pict','w:object','m:oMath','m:oMathPara','mc:AlternateContent']);
 let nodes=[],paragraphDepth=0,fieldDepth=0;
 const flush=()=>{const text=nodes.map(node=>node.text).join('');if(text.trim())spans.push({text,nodes});nodes=[];};
 const tokens=/<w:t\b(?:[^>"']|"[^"]*"|'[^']*')*\/\s*>|<w:t\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/w:t\s*>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<\/?[\w:.-]+\b(?:[^>"']|"[^"]*"|'[^']*')*>/g;
 for(const token of xml.matchAll(tokens)){
  if(token[1]!==undefined){if(!ignored.length&&!fieldDepth&&paragraphDepth)nodes.push({start:token.index,end:token.index+token[0].length,attrs:token[1],text:xmlDecode(token[2])});continue;}
  const tag=token[0].match(/^<(\/?)([\w:.-]+)/);if(!tag)continue;
  const closing=!!tag[1],name=tag[2],empty=/\/\s*>$/.test(token[0]);
  if(ignored.length){if(closing)ignored.pop();else if(!empty)ignored.push(name);continue;}
  if(!closing&&(protectedTags.has(name)||name==='w:rPr'||name==='w:pPr')){if(protectedTags.has(name))flush();if(!empty)ignored.push(name);continue;}
  if(name==='w:fldChar'){flush();if(!closing){const type=token[0].match(/\bw:fldCharType\s*=\s*(["'])(.*?)\1/)?.[2];if(type==='begin')fieldDepth++;else if(type==='end')fieldDepth=Math.max(0,fieldDepth-1);}continue;}
  if(name==='w:p'){flush();if(closing)paragraphDepth=Math.max(0,paragraphDepth-1);else if(!empty)paragraphDepth++;continue;}
  if(name!=='w:r'&&!(name==='w:t'&&empty))flush(); // Links, explicit breaks and other semantic ranges stay separate.
 }
 flush();return spans;
}
async function docx(host,signal){
 if(host.pages.length!==host.document.pageCount)fail('PAGE_MAPPING','Word 可编辑翻译暂不支持按预览页映射正文；请选择全部页面');
 const input=/\.doc$/i.test(host.document.relativePath)?await host.convertSource('docx'):await host.readSource(),files=host.zip.decode(input),blocks=[],documents=[];let number=0;
 for(const [name,data]of Object.entries(files)){
  if(!/^word\/(?:document|header\d+|footer\d+|footnotes|endnotes)\.xml$/.test(name))continue;
  const xml=decoder.decode(data),spans=docxSpans(xml);for(const span of spans){span.id='docx-'+number++;blocks.push({id:span.id,text:span.text});}documents.push({name,xml,spans});
 }
 if(!blocks.length)fail('NO_TEXT','Word 文档没有可翻译的正文文字');
 const values=await translateBlocks(host,blocks,signal);
 for(const document of documents){
  let xml=document.xml;for(const span of document.spans.toReversed())for(let index=span.nodes.length-1;index>=0;index--){const node=span.nodes[index],text=index===0?values.get(span.id):'';let attrs=node.attrs;if(/^\s|\s$/.test(text))attrs=/\bxml:space\s*=/.test(attrs)?attrs.replace(/\bxml:space\s*=\s*(["'])[^"']*\1/,'xml:space="preserve"'):attrs+' xml:space="preserve"';xml=xml.slice(0,node.start)+'<w:t'+attrs+'>'+xmlEncode(text)+'</w:t>'+xml.slice(node.end);}
  files[document.name]=encoder.encode(xml);
 }
 return{name:outputFileName(host,'.docx'),mime:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',extension:'.docx',bytes:host.zip.encode(files),previewText:blocks.map(block=>values.get(block.id)).join('\n'),warnings:['同一段连续文字合并翻译并写入首个文字节点，保留后续可编辑空节点；段内加粗、颜色等格式范围可能不再与译文逐词对应。','保留 DOCX 图片、表格、字段和原生公式 XML；文字长度变化可能改变分页，请检查保存副本的排版。']};
}
function formulaLike(text){return /(?:[=∑∫√≠≤≥±∞]|\\(?:frac|sum|int|begin)|[α-ωΑ-Ω])/.test(text)&&!/[A-Za-z]{4,}/.test(text);}
async function paged(host,signal){
 const pages=await host.readPdfPages(),blocks=[];
 if(!pages.some(page=>page.blocks.some(block=>block.text.trim())))fail('NO_TEXT','所选页面均没有可用文本层，未执行 OCR');
 for(const page of pages){
  if(!page.blocks.some(block=>block.text.trim()))continue;
  for(const block of page.blocks)if(!formulaLike(block.text))blocks.push({id:block.id,text:block.text});
 }
 const values=await translateBlocks(host,blocks,signal),parts=[],warnings=['输出采用原页与译文页对照：原页保留全部公式和图像；译文按真实文本层块顺序排版，不承诺原位替换。'],preview=[];
 for(const page of pages){
  signal.throwIfAborted();
  if(!page.blocks.some(block=>block.text.trim())){
   warnings.push('第 '+page.page+' 页没有可用文本层，已保留原页并跳过译文页（未执行 OCR）。');
   parts.push({page:page.page,translation:new Uint8Array(0)});
   preview.push('第 '+page.page+' 页\n（无文本层，保留原页）');
   continue;
  }
  const translated=page.blocks.map(block=>({id:block.id,text:values.get(block.id)??block.text,rect:block.rect})),renderBlocks=[{kind:'heading',level:1,text:'第 '+page.page+' 页 · '+host.targetLanguage+'译文（前页为原文）'},...translated.map(block=>({kind:'paragraph',text:block.text}))];
  const translation=await host.renderPdf(renderBlocks);
  parts.push({page:page.page,translation});
  preview.push('第 '+page.page+' 页\n'+translated.map(block=>block.text).join('\n'));
  if(translated.reduce((sum,block)=>sum+block.text.length,0)>2200)warnings.push('第 '+page.page+' 页译文较长，已允许续页并完整保留文字，请检查对照分页。');
 }
 return{name:outputFileName(host,'.pdf'),mime:'application/pdf',extension:'.pdf',bytes:await host.combinePdf(parts),previewText:preview.join('\n\n'),warnings};
}
export async function translateDocument(host,signal){signal.throwIfAborted();if(/\.(md|markdown)$/i.test(host.document.relativePath))return markdown(host,signal,decoder.decode(await host.readSource()));if(/\.txt$/i.test(host.document.relativePath))return plainText(host,signal,decoder.decode(await host.readSource()));if(/\.docx?$/i.test(host.document.relativePath))return docx(host,signal);if(/\.(pdf|pptx?)$/i.test(host.document.relativePath))return paged(host,signal);fail('FORMAT','此翻译插件不支持该文档格式');}
