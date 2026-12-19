import { setTimeout as nativeSetTimeout, clearTimeout as nativeClearTimeout } from "node:timers";

/** Minimal DOM for native renderer regression tests; never shipped in the extension. */
export class FixtureElement {
  children=[]; attrs=new Map(); listeners=new Map(); style={}; value=''; disabled=false;
  constructor(tag){this.tagName=tag.toUpperCase();this.tag=tag;}
  appendChild(child){this.children.push(child);child.parentElement=this;return child;}
  replaceChildren(...children){this.children=[];children.forEach(child=>this.appendChild(child));}
  setAttribute(name,value){this.attrs.set(name,String(value));}
  getAttribute(name){return this.attrs.get(name)??null;}
  addEventListener(name,fn){this.listeners.set(name,fn);}
  contains(node){return node===this||[...this.descendants()].includes(node);}
  getClientRects(){return [ {} ];}
  focus(){document.activeElement=this;}
  setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;}
  *descendants(){for(const c of this.children){yield c;yield* c.descendants();}}
  get textContent(){return (this.ownText||'')+this.children.map(c=>c.textContent).join('');}
  set textContent(value){this.ownText=String(value);this.children=[];}
  get classList(){return {contains:name=>(this.className||'').split(/\s+/).includes(name)};}
  closest(selector){return this.matches(selector)?this:this.parentElement?.closest(selector)||null;}
  matches(selector){if(selector.includes(','))return selector.split(',').some(s=>this.matches(s.trim()));if(selector.endsWith(':not(:disabled)'))return !this.disabled&&this.matches(selector.slice(0,-15));if(selector==='a[href]')return this.tag==='a'&&this.attrs.has('href');if(selector.startsWith('.'))return this.classList.contains(selector.slice(1));if(selector.startsWith('[')){const m=/^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);return !!m&&(m[2]===undefined?this.attrs.has(m[1]):this.getAttribute(m[1])===m[2]);}return this.tag===selector;}
  querySelectorAll(selector){return [...this.descendants()].filter(c=>c.matches(selector));}
  querySelector(selector){return this.querySelectorAll(selector)[0]||null;}
  async fire(name,props={}){return this.listeners.get(name)?.({target:this,currentTarget:this,stopPropagation(){},preventDefault(){},...props});}
}
export function installFixtureDom(t){
  const doc={activeElement:null,createElement:tag=>new FixtureElement(tag),createElementNS:(_,tag)=>new FixtureElement(tag),createTextNode:text=>Object.assign(new FixtureElement('#text'),{textContent:text})};
  for(const [name,value] of Object.entries({document:doc,window:new EventTarget()})){
    const previous=Object.getOwnPropertyDescriptor(globalThis,name);Object.defineProperty(globalThis,name,{value,configurable:true});
    t.after(()=>{if(previous)Object.defineProperty(globalThis,name,previous);else delete globalThis[name];});
  }
}
export const findButton=(root,text)=>[...root.descendants()].find(n=>n.tag==='button'&&n.textContent===text);


/** Track the page's 1.8s copy and 3.8s toast timeouts, not Node HTTP pool timers.
 * Delegate to native timers so unrelated code retains Timeout.unref()/refresh().
 */
export function installTrackedUiTimeouts(t) {
  const timers = new Set();
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    const timer = nativeSetTimeout(function (...values) {
      timers.delete(timer);
      callback.apply(this, values);
    }, delay, ...args);
    if (delay === 1800 || delay === 3800) timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", timer => {
    timers.delete(timer);
    nativeClearTimeout(timer);
  });
  t.after(() => {
    for (const timer of timers) nativeClearTimeout(timer);
    timers.clear();
  });
  return timers;
}
