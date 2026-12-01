'use client';
import type {ReactNode} from 'react';
import {releaseNotesBlocks,type NoteInline} from '@/ui/settings/release-notes-model';
import '@/ui/settings/portal-update.css';

// The release notes of a portal release: the blocks of ui/settings/release-notes-model.ts as React elements, never as
// HTML. A link opens in a new tab. The model allows only links to the repository.
const inline=(parts:readonly NoteInline[]):ReactNode=>parts.map((part,index)=>{
 switch(part.kind){
  case 'text':return part.text;
  case 'code':return <code key={index}>{part.text}</code>;
  case 'bold':return <strong key={index}>{inline(part.children)}</strong>;
  case 'link':return <a key={index} href={part.href} target="_blank" rel="noreferrer">{inline(part.children)}</a>;
 }
});

/** The notes; their headings are h4, below the h3 of the release or of the section. */
export function ReleaseNotes({notes}:{notes:string}){
 return <div className="sdx-release-notes">
  {releaseNotesBlocks(notes).map((block,index)=>block.kind==='list'
   ?<ul key={index}>{block.items.map((item,line)=><li key={line}>{inline(item)}</li>)}</ul>
   :block.kind==='heading'?<h4 key={index}>{inline(block.children)}</h4>:<p key={index}>{inline(block.children)}</p>)}
 </div>;
}
