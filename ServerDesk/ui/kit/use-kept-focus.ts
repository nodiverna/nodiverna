'use client';
// Keeps the focus in its section when the control that had it goes away: a deleted row, a button that became a state
// pill, a row that a poll moved. A section carries data-focus-section; its home is its first heading with tabIndex -1
// (Card focusTarget) or its first disclosure summary. Sections nest: when a section went away with its control, the
// next one around it takes the focus.
import {useCallback,useEffect,useLayoutEffect,useRef} from 'react';
import {returnsFocusToTrigger} from '@/ui/kit/data-table';

export const focusHomeSelector=':is(h2, h3)[tabindex="-1"], summary';
type Connected={isConnected:boolean};
/** The control that had the focus, with the sections around it, the innermost first. */
export type KeptFocus={element:Connected;sections:readonly (Connected&{querySelector:(selector:string)=>unknown})[]};

/** Where the focus goes now: the home of the first section that is still there, or null while the control is. */
export function focusHome(kept:KeptFocus|null):HTMLElement|null{
 if(!kept||kept.element.isConnected)return null;
 for(const section of kept.sections){
  const home=section.isConnected?section.querySelector(focusHomeSelector):null;
  if(home)return home as HTMLElement;
 }
 return null;
}
function sectionsAround(element:Element):Element[]{
 const found:Element[]=[];
 for(let section=element.closest('[data-focus-section]');section;section=section.parentElement?.closest('[data-focus-section]')??null)found.push(section);
 return found;
}

/**
 * Call it in the component that holds the data of the sections. After each commit that removed the focused control, the
 * focus moves to its section home when it would be lost (returnsFocusToTrigger). The returned function gives that home
 * to a dialog that closes after its trigger went away (ConfirmDialog closeFocusTo).
 */
export function useKeptFocus():()=>HTMLElement|null{
 const kept=useRef<KeptFocus|null>(null);
 useEffect(()=>{
  if(typeof document==='undefined')return;
  const remember=(event:FocusEvent)=>{
   if(!(event.target instanceof HTMLElement))return;
   const sections=sectionsAround(event.target);
   if(sections.length)kept.current={element:event.target,sections};
   // A menu, a dialog or the main region that took the focus meanwhile: the control of the section still counts.
   else if(event.target.tabIndex>=0&&!event.target.closest('.sdx-layer'))kept.current=null;
  };
  document.addEventListener('focusin',remember,true);
  return ()=>document.removeEventListener('focusin',remember,true);
 },[]);
 useLayoutEffect(()=>{
  const home=focusHome(kept.current);
  if(home&&returnsFocusToTrigger(document.activeElement,document.body))home.focus({preventScroll:true});
 });
 return useCallback(()=>focusHome(kept.current),[]);
}
