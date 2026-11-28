import {useEffect,useRef} from 'react';
import type {DocumentRecord,SourceAnchor} from '../../../../packages/contracts/src/documents.js';
import type {NavigationTarget} from '../workbench/DocumentPane.js';
import {documentUrl} from '../api/client.js';
export function ImageViewer({document,navigation}:{document:DocumentRecord;navigation?:NavigationTarget|SourceAnchor|null}){
 const stage=useRef<HTMLDivElement>(null),highlightRef=useRef<HTMLDivElement>(null);
 const anchor=navigation&&'anchor' in navigation?navigation.anchor:navigation??null;
 const nonce=navigation&&'nonce' in navigation?navigation.nonce:0;
 const targeted=Boolean(anchor&&anchor.workspaceId===document.workspaceId&&anchor.documentId===document.documentId&&anchor.version===document.version&&anchor.location.kind==='page');
 const highlight=targeted&&anchor?.location.kind==='page'?anchor.location.rect:undefined;
 useEffect(()=>{
  if(!targeted)return;
  if(highlight&&highlightRef.current)highlightRef.current.scrollIntoView({block:'center',inline:'center'});
  else stage.current?.scrollIntoView({block:'start'});
 },[targeted,anchor,nonce,highlight]);
 return<div className="image-viewer" data-page="1"><div className="image-stage" ref={stage}><img src={documentUrl(document,'/content')} alt={document.relativePath}/>{highlight&&<div ref={highlightRef} className="source-highlight" style={{left:highlight[0]*100+'%',top:highlight[1]*100+'%',width:highlight[2]*100+'%',height:highlight[3]*100+'%'}}/>}</div></div>;
}
