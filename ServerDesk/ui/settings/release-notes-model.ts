// The pure model of the release notes of a portal release (Settings → Portal update). GitHub sends Markdown; the
// portal shows a small part of it: headings, list items, paragraphs, bold text, inline code and links. Everything else
// stays visible as plain text, also every image, all HTML and every link to another place. Nothing here builds HTML:
// ui/settings/release-notes.tsx renders these blocks as React elements.

export type NoteInline=
 |{kind:'text';text:string}
 |{kind:'code';text:string}
 |{kind:'bold';children:NoteInline[]}
 |{kind:'link';href:string;children:NoteInline[]};
export type NoteBlock={kind:'heading'|'paragraph';children:NoteInline[]}|{kind:'list';items:NoteInline[][]};

/** The only place that a link may point to. */
export const releaseNotesLinkPrefix='https://github.com/nodiverna/nodiverna/';
/**
 * The address of an allowed link, or null. The URL parser resolves "..", "%2e%2e", "\" and the host first, so only the
 * address that the browser would open counts.
 */
export function releaseNotesLink(target:string):string|null{
 if(!/^https:\/\//i.test(target))return null;
 try{const {href}=new URL(target);return href.startsWith(releaseNotesLinkPrefix)?href:null;}catch{return null;}
}

// The places where something other than plain text can start.
const starts=/`+|\*\*|!?\[|<|https?:\/\//gi;
// A tag such as <b>, </b> or <img src="…">, but not <https://…>. It ends before the next "<", so a search never runs
// over the same text again.
const htmlTag=/<\/?[a-z][a-z0-9-]*(?=[\s/>])(?:"[^"<]*"|'[^'<]*'|[^'"<>])*>/iy;
const bareUrl=/https?:\/\/[^\s<>"'`]+/iy;
const urlEnd='.,;:!?)]}*_~';

/** The index of the closing bracket of each opening one. */
function bracketPairs(text:string,open:string,close:string):Map<number,number>{
 const pairs=new Map<number,number>(),waiting:number[]=[];
 for(let index=0;index<text.length;index++){
  if(text[index]===open)waiting.push(index);
  else if(text[index]===close){const start=waiting.pop();if(start!==undefined)pairs.set(start,index);}
 }
 return pairs;
}

type Found={end:number;node?:NoteInline};
/** The inline parts of one block. `inside` names the parts around the text: no bold inside bold, no link inside a link. */
function inlineParts(text:string,inside:{bold?:boolean;link?:boolean}={}):NoteInline[]{
 const parts:NoteInline[]=[],squares=bracketPairs(text,'[',']'),rounds=bracketPairs(text,'(',')');
 const match=(pattern:RegExp,at:number)=>{pattern.lastIndex=at;return pattern.exec(text)?.[0]??'';};
 /** The end of [label](target) whose label starts at `label`, with both texts, or null. */
 const linkAt=(label:number)=>{
  const labelEnd=squares.get(label),target=labelEnd===undefined||text[labelEnd+1]!=='('?undefined:labelEnd+1,end=target===undefined?undefined:rounds.get(target);
  return labelEnd===undefined||target===undefined||end===undefined?null:{end:end+1,label:text.slice(label+1,labelEnd),target:text.slice(target+1,end)};
 };
 const read=(at:number,start:string):Found=>{
  const plain={end:at+start.length};
  if(start[0]==='`'){
   const close=text.indexOf(start,at+start.length);
   return close>0?{end:close+start.length,node:{kind:'code',text:text.slice(at+start.length,close)}}:plain;
  }
  if(start==='**'){
   const close=inside.bold?-1:text.indexOf('**',at+2),content=close>0?text.slice(at+2,close):'';
   return content&&content===content.trim()?{end:close+2,node:{kind:'bold',children:inlineParts(content,{...inside,bold:true})}}:plain;
  }
  // An image stays one piece of text, so no address inside it becomes a link.
  if(start==='![')return {end:linkAt(at+1)?.end??plain.end};
  if(start==='['){
   const link=linkAt(at);
   // The label of a picture link holds an image: only the image is read as one piece.
   if(!link||link.label.includes('!['))return plain;
   const href=inside.link||!link.label.trim()?null:releaseNotesLink(link.target.trim().split(/\s/)[0]);
   return href?{end:link.end,node:{kind:'link',href,children:inlineParts(link.label,{...inside,link:true})}}:{end:link.end};
  }
  if(start==='<'){
   const comment=text.startsWith('<!--',at)?text.indexOf('-->',at+4):-1;
   return comment>0?{end:comment+3}:{end:at+(match(htmlTag,at).length||1)};
  }
  // A bare address is read as one piece, so an address inside it starts no link of its own.
  let url=match(bareUrl,at),length=url.length;
  while(length>start.length&&urlEnd.includes(url[length-1]))length--;
  url=url.slice(0,length);
  const href=inside.link||at>0&&!/[\s*_~(<]/.test(text[at-1])?null:releaseNotesLink(url);
  return {end:at+Math.max(url.length,start.length),node:href?{kind:'link',href,children:[{kind:'text',text:url}]}:undefined};
 };
 let shown=0,position=0;
 const addText=(end:number)=>{if(end>shown)parts.push({kind:'text',text:text.slice(shown,end)});};
 for(;;){
  starts.lastIndex=position;
  const found=starts.exec(text);
  if(!found)break;
  const {end,node}=read(found.index,found[0]);
  if(node){addText(found.index);parts.push(node);shown=end;}
  position=end;
 }
 addText(text.length);
 return parts;
}

/** The blocks of the notes. A line directly after a list item or a paragraph line continues it. */
export function releaseNotesBlocks(notes:string):NoteBlock[]{
 const blocks:{kind:NoteBlock['kind'];texts:string[]}[]=[];
 let open=false;
 for(const line of notes.split(/\r?\n/)){
  const text=line.trim(),last=blocks.at(-1);
  if(!text){open=false;continue;}
  const heading=/^#{1,6}[ \t]+(.+)$/.exec(text)?.[1],item=/^(?:[-*+]|\d{1,9}[.)])[ \t]+(.+)$/.exec(text)?.[1];
  if(heading!==undefined){blocks.push({kind:'heading',texts:[heading]});open=false;continue;}
  if(item!==undefined){
   if(last?.kind==='list')last.texts.push(item);else blocks.push({kind:'list',texts:[item]});
   open=true;continue;
  }
  if(open&&last)last.texts[last.texts.length-1]+='\n'+text;
  else{blocks.push({kind:'paragraph',texts:[text]});open=true;}
 }
 return blocks.map(({kind,texts}):NoteBlock=>kind==='list'?{kind,items:texts.map(text=>inlineParts(text))}:{kind,children:inlineParts(texts[0])});
}
