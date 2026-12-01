// The release notes of a portal release: the pure model (ui/settings/release-notes-model.ts) and its renderer
// (ui/settings/release-notes.tsx). Covered: headings, lists, paragraphs, bold text, code and links, also nested; only an
// address below https://github.com/nodiverna/nodiverna/ becomes a link, whatever form it has; other links, images and
// HTML stay whole as plain text; hostile notes of the full length are read quickly; and the HTML
// that React writes holds no element and no address of the notes but the allowed ones.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {panelHarness} from '../../support/panel-harness.mjs';

await import('../../support/register.mjs');
const {releaseNotesBlocks,releaseNotesLink,releaseNotesLinkPrefix:prefix}=await import('../../../ui/settings/release-notes-model.ts');
const {ReleaseNotes}=panelHarness({hooked:[]}).load('ui/settings/release-notes.tsx');
const text=value=>({kind:'text',text:value}),code=value=>({kind:'code',text:value}),bold=(...children)=>({kind:'bold',children}),link=(href,...children)=>({kind:'link',href,children});
/** The inline parts of one paragraph. */
const inline=notes=>{const blocks=releaseNotesBlocks(notes);assert.deepEqual(blocks.map(block=>block.kind),['paragraph'],notes);return blocks[0].children;};
const links=value=>Array.isArray(value)?value.flatMap(links):!value||typeof value!=='object'?[]:[...(value.kind==='link'?[value.href]:[]),...links(value.children??[]),...links(value.items??[])];
const html=notes=>renderToStaticMarkup(React.createElement(ReleaseNotes,{notes}));
const pull=prefix+'pull/12',compare=prefix+'compare/v0.1.0...v0.2.0';

test('the notes that GitHub generates become a heading, a list and a line with a link',()=>{
 assert.deepEqual(releaseNotesBlocks(`## What's Changed\r\n* Fix the check by @someone in ${pull}\r\n* Second\r\n\r\n\r\n**Full Changelog**: ${compare}\r\n`),[
  {kind:'heading',children:[text("What's Changed")]},
  {kind:'list',items:[[text('Fix the check by @someone in '),link(pull,text(pull))],[text('Second')]]},
  {kind:'paragraph',children:[bold(text('Full Changelog')),text(': '),link(compare,text(compare))]},
 ]);
});

test('blocks: every heading level and list mark, continued lines, loose lists and blank lines',()=>{
 for(const mark of ['#','##','######'])assert.deepEqual(releaseNotesBlocks(mark+' Title'),[{kind:'heading',children:[text('Title')]}]);
 for(const line of ['####### Title','#Title','#'])assert.equal(releaseNotesBlocks(line)[0].kind,'paragraph',line);
 for(const mark of ['*','-','+','1.','12)'])assert.deepEqual(releaseNotesBlocks(mark+' One'),[{kind:'list',items:[[text('One')]]}]);
 assert.deepEqual(releaseNotesBlocks('One\ntwo\n\nThree\n- a\n  b\n  - nested\n\n- c\n\nEnd'),[
  {kind:'paragraph',children:[text('One\ntwo')]},{kind:'paragraph',children:[text('Three')]},
  {kind:'list',items:[[text('a\nb')],[text('nested')],[text('c')]]},{kind:'paragraph',children:[text('End')]},
 ]);
 for(const empty of ['','\n\r\n \t\n'])assert.deepEqual(releaseNotesBlocks(empty),[]);
});

test('bold, code and links, also nested; marks without an end stay text',()=>{
 assert.deepEqual(inline(`**b** \`c\` [l](${pull}) ${pull}.`),[bold(text('b')),text(' '),code('c'),text(' '),link(pull,text('l')),text(' '),link(pull,text(pull)),text('.')]);
 assert.deepEqual(inline(`**b \`c\` [l](${pull})**`),[bold(text('b '),code('c'),text(' '),link(pull,text('l')))]);
 assert.deepEqual(inline(`[a **b** \`c\`](${pull} "Title")`),[link(pull,text('a '),bold(text('b')),text(' '),code('c'))]);
 assert.deepEqual(inline(`\`[l](${pull}) **b** <b>\``),[code(`[l](${pull}) **b** <b>`)],'code holds only text');
 assert.deepEqual(inline('``a ` b``'),[code('a ` b')]);
 assert.deepEqual(links(inline(`[a [b](${pull}) ${pull}](${compare})`)),[compare],'no link inside a link');
 for(const plain of ['**open','`open','****','** b **','[label]','[label](open','[]('+pull+')','a ] b ) c [ d (','*one* _two_ ~~three~~','<','![','!'])assert.deepEqual(inline(plain),[text(plain)],plain);
});

test('only an address below the repository is a link, after the URL parser has resolved it',()=>{
 for(const [target,href] of [[pull,pull],[prefix,prefix],['HTTPS://GitHub.com/nodiverna/nodiverna/pull/1',prefix+'pull/1'],['https://github.com:443/nodiverna/nodiverna/x',prefix+'x'],[prefix+'a/../b',prefix+'b']])assert.equal(releaseNotesLink(target),href,target);
 for(const target of ['javascript:alert(1)','JaVaScRiPt:alert(1)',' javascript:alert(1)','java\nscript:alert(1)',`javascript:alert(1)//${prefix}`,'data:text/html,<script>alert(1)</script>','vbscript:x','file:///c:/x',
  '','/nodiverna/nodiverna/','//github.com/nodiverna/nodiverna/','#x','?x',prefix.slice(0,-1),'http://github.com/nodiverna/nodiverna/','https://github.com/nodiverna/nodiverna-evil/x','https://github.com/nodiverna/','https://github.com/other/nodiverna/',
  'https://github.com.evil.example/nodiverna/nodiverna/','https://github.com@evil.example/nodiverna/nodiverna/','https://user@github.com/nodiverna/nodiverna/','https://github.com:8443/nodiverna/nodiverna/','https://www.github.com/nodiverna/nodiverna/',
  prefix+'../../evil/x',prefix+'..\\..\\evil\\x',prefix+'%2e%2e/%2E%2E/evil','https://evil.example/?u='+prefix,'https://github.com/NODIVERNA/nodiverna/','https://[bad'])assert.equal(releaseNotesLink(target),null,target);
});

test('another link, an image and HTML stay whole as plain text, also with an allowed address inside',()=>{
 for(const plain of ['[l](javascript:alert(1))','[l](https://evil.example/)','[l](/relative)','[l]()',`[${pull}](https://evil.example/)`,`[l](https://evil.example/?u=${pull})`,`[l](${prefix}../../evil)`,
  '![alt](https://evil.example/x.png)',`![alt](${prefix}x.png)`,`![a[b]c](${prefix}x.png "t")`,`![${pull}](x)`,
  '<script>alert(1)</script>','<img src=x onerror=alert(1)>',`<img src="${prefix}x.png">`,`<img alt=">" src='${prefix}x.png' />`,`<a href="${pull}">`,`<IMG\nSRC="${prefix}x.png">`,`<!-- ${pull} -->`,'<b>','</b>','<br/>',
  'https://evil.example/x','http://evil.example/(https://github.com/nodiverna/nodiverna/x',`https://evil.example/?u=${pull}`,`https://evil.example/(${pull}`,`ftp://evil.example/${pull}`,`javascript:${pull}`,`x${pull}`,`=${pull}`,'https://','http://!']){
  const parts=inline(plain);
  assert.deepEqual([parts.map(part=>part.kind).filter(kind=>kind!=='text'),parts.map(part=>part.text).join('')],[[],plain],plain);
 }
 // The picture inside a link label is text too, and the rest of the line is read as usual.
 assert.deepEqual(links(inline(`[![alt](${prefix}x.png)](https://evil.example/) and [l](${pull})`)),[pull]);
 assert.deepEqual(inline(`<b>**x**</b> <${pull}> (${pull}), _${pull}_`),[text('<b>'),bold(text('x')),text('</b> <'),link(pull,text(pull)),text('> ('),link(pull,text(pull)),text('), _'),link(pull,text(pull)),text('_')]);
});

test('the rendered notes hold only the known elements, and links open in a new tab',()=>{
 const hostile=`# <script>alert(1)</script>\n- [x](javascript:alert(1)) <img src=x onerror=alert(1)>\n- **bold \`<b>\`** [ok](${pull})\n\n![i](https://evil.example/i.png) "quoted" & <svg onload=alert(1)>`;
 const markup=html(hostile);
 assert.deepEqual([...new Set([...markup.matchAll(/<([a-z0-9]+)/g)].map(match=>match[1]))].sort(),['a','code','div','h4','li','p','strong','ul']);
 assert.deepEqual([...markup.matchAll(/<(?!\/)([a-z0-9]+) ([^>]*)>/g)].map(match=>[match[1],match[2]]),[['div','class="sdx-release-notes"'],['a',`href="${pull}" target="_blank" rel="noreferrer"`]],'no other attribute');
 assert.ok(markup.includes('&lt;script&gt;alert(1)&lt;/script&gt;')&&markup.includes('[x](javascript:alert(1))'),'shown as text');
 for(const file of ['ui/settings/release-notes.tsx','ui/settings/release-notes-model.ts','ui/settings/portal-update-page.tsx'])assert.doesNotMatch(fs.readFileSync(file,'utf8'),/dangerouslySetInnerHTML|innerHTML/,file);
});

test('hostile notes of the full length are read quickly and give no link',()=>{
 for(const piece of ['[','![','](','[a](','(','<','<a ','<a "','<!--','`','**','*','https://','http://x(','[![','[a]','. ','<a/','# ','- x\n']){
  const notes=piece.repeat(Math.floor(20_000/piece.length)),started=performance.now();
  const blocks=releaseNotesBlocks(notes);
  assert.ok(performance.now()-started<2000,`${JSON.stringify(piece)} took ${Math.round(performance.now()-started)} ms`);
  assert.deepEqual(links(blocks),[],piece);
 }
});
