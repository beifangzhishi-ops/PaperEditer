'use strict';
const $=id=>document.getElementById(id);
const el=(tag,cls,txt)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(txt!=null)e.textContent=txt;return e};
const btn=(label,fn,cls)=>{const e=el('button',cls,label);e.type='button';e.addEventListener('click',ev=>{ev.stopPropagation();fn(ev)});return e};
const clone=x=>JSON.parse(JSON.stringify(x));
const uid=()=>crypto.randomUUID?crypto.randomUUID():Date.now().toString(36)+Math.random().toString(36).slice(2);
const collaborationSession=window.papereditSession||{public:false,user:{id:'admin',name:'Administrator'}};
const nativeProfile=!!collaborationSession.nativeProfile;
const collaborationAvailable=collaborationSession.collaborationAvailable??!nativeProfile;
const publicEditor=collaborationSession.public;
const guestEditor=!!collaborationSession.user.guest;
function guestOwnsNote(id){return !guestEditor||!id||db?.annotationAuthors?.[id]?.created?.id===collaborationSession.user.id||!db?.annotationAuthors?.[id]&&!syncBase?.blocks?.some(n=>n.id===id)}
const appBasePath=collaborationSession.basePath||'';
const documentId=new URLSearchParams(window.location.search).get('doc');
const documentURL=id=>appBasePath+'/?'+new URLSearchParams({doc:id});
const mountedURL=path=>appBasePath&&path.startsWith('/')&&!path.startsWith('//')&&path!==appBasePath&&!path.startsWith(appBasePath+'/')?appBasePath+path:path;
function appURL(path,id=documentId){
    const url=mountedURL(path);
    if(id&&nativeProfile&&path==='/api/events'){const u=new URL(url,window.location.href);u.searchParams.set('doc',id);return u.pathname+u.search}
    if(!id||!/^\/(?:assets\/|api\/(?:attachments\/[a-f0-9]+|state|history(?:\/item)?|annotation-order|exports(?:\/download\/[^?]+)?)(?:\?|$))/.test(path))return url;
    const u=new URL(url,window.location.href);u.searchParams.set('doc',id);return u.pathname+u.search;
}
function documentHeaders(id=currentWorkspace?.id){return {'X-PaperEditer-Workspace':id||'',...(id?{'X-PaperEditer-Document':id}:{})}}
function assetSource(img){
    let src=img.getAttribute('src')||'';
    if(appBasePath&&src.startsWith(appBasePath+'/assets/'))src=src.slice(appBasePath.length);
    if(!src.startsWith('/assets/')||!src.includes('?'))return src;
    const [path,query]=src.split('?'),parts=query.split('&').filter(x=>!x.startsWith('doc=')&&!x.startsWith('history=')&&!x.startsWith('peVersion='));
    return path+(parts.length?'?'+parts.join('&'):'');
}
function nativeImageURL(src){
    const url=new URL(appURL(src),window.location.href);
    if(!url.searchParams.has('history')&&db?.assetVersion){
        const name=decodeURIComponent(url.pathname.split('/').pop());
        const key=db?.assetVersion?.[name];
        if(key!=null)url.searchParams.set('peVersion',key);
        else url.searchParams.delete('peVersion');
    }
    return url.pathname+url.search;
}
function setMarkdownHTML(host,html,imageLookup=null){
    const template=document.createElement('template');template.innerHTML=html;
    for(const img of template.content.querySelectorAll('img')){
        const src=assetSource(img);
        if(imageLookup){
            img.dataset.conflictAsset=src;
            const preview=imageLookup(src);
            if(preview)img.setAttribute('src',preview);
            else img.removeAttribute('src');
        }else if(src.startsWith('/assets/'))img.setAttribute('src',nativeImageURL(src));
        img.removeAttribute('srcset');
    }
    host.replaceChildren(template.content);
}
// Markdown code spans escape inline HTML. Recover protected tokens from both
// actual DOM slots and escaped text before constructing editor/reference nodes.
function inlineTokenPattern(){return /(?<!\\)\$\$([\s\S]+?)\$\$|(?<!\\)\$([^\n$]+?)\$|(?<!\\)\\\[([\s\S]+?)\\\]|(?<!\\)\\\(([\s\S]+?)\\\)|\[\[(ref|eqref|embed|endembed|cite|file):([^\]\n]+)\]\]/g}
function markdownSlots(host,raw,sanitizeOptions={},imageLookup=null,cell=false){
    const tokens=[];
    let prefix='wb-slot:';
    while(raw.includes(prefix))prefix+=':';
    const hold=(kind,value)=>'<span data-wb-token="'+prefix+(tokens.push({kind,value})-1)+'"></span>';
    const src=raw.replace(inlineTokenPattern(),(m,dm,im,bd,bi,k,id)=>dm!=null?hold('display',dm):im!=null?hold('math',im):bd!=null?hold('display',bd):bi!=null?hold('math',bi):hold(k,id));
    // Each TeX cell break starts a line, including leading and trailing empty lines.
    const html=cell?src.split(/(\n|<br>)/).map((line,i,parts)=>{
        if(i%2)return '';
        const tag=parts[i-1]==='<br>'?'<p data-cell-html-break>':'<p>';
        return tag+(proseMarkdown.parseInline(line)||'<br>')+'</p>'
    }).join(''):proseMarkdown.parse(src,{gfm:true,breaks:false});
    setMarkdownHTML(host,DOMPurify.sanitize(html,{...sanitizeOptions,ADD_ATTR:['data-wb-token']}),imageLookup);
    if(!tokens.length)return [];
    const walker=document.createTreeWalker(host,NodeFilter.SHOW_TEXT),escaped=[];
    while(walker.nextNode())if(walker.currentNode.data.includes(prefix))escaped.push(walker.currentNode);
    const pattern=new RegExp('<span data-wb-token="'+prefix+'(\\d+)"></span>','g');
    for(const node of escaped){
        const fragment=document.createDocumentFragment();let pos=0;
        for(const match of node.data.matchAll(pattern)){
            if(!tokens[Number(match[1])])continue;
            fragment.append(node.data.slice(pos,match.index));
            const slot=el('span');slot.dataset.wbToken=prefix+match[1];fragment.append(slot);
            pos=match.index+match[0].length
        }
        if(pos){fragment.append(node.data.slice(pos));node.replaceWith(fragment)}
    }
    return [...host.querySelectorAll('[data-wb-token]')].flatMap(marker=>{
        const key=marker.dataset.wbToken;
        const token=key.startsWith(prefix)&&tokens[Number(key.slice(prefix.length))];
        if(token?.kind==='file'){
            const file=noteFile(token.value,host._noteEditor);
            marker.replaceWith(file);return []
        }
        return token?[[marker,token]]:[]
    })
}
// Symbol definitions are ordinary paragraphs, not table or list objects.
// An em space immediately after the first inline formula is the column break.
function formatSymbolRows(host){
    const anchor=n=>n?.nodeType===1&&n.matches('.inlineAnnotation,.annotationEnd,.historicalAnnotation,.historicalAnnotationEnd');
    const skip=n=>anchor(n)||n?.nodeType===3&&!n.data;
    for(const p of host.querySelectorAll(host.matches('.richText')?' :scope > p, :scope > div':'p')){
        if(p.closest('.richText')&&p.parentElement!==host)continue;
        let first=p.firstChild;
        while(skip(first))first=first.nextSibling;
        let next=first?.nextSibling;
        while(skip(next))next=next.nextSibling;
        const label=first?.nodeType===1&&first.matches('.inlineMathAtom,span.historicalMath,.previewInlineMath')&&next?.nodeType===3&&next.data.startsWith('\u2003')?first:null;
        p.classList.toggle('symbolRow',!!label);
        for(const old of p.querySelectorAll(':scope > .symbolLabel'))if(old!==label)old.classList.remove('symbolLabel');
        if(label)label.classList.add('symbolLabel');
    }
}
function annotationAttribution(id,doc=db){const a=doc?.annotationAuthors?.[id];return a?'\u521b\u5efa\uff1a'+a.created.name+' \u00b7 \u4fee\u6539\uff1a'+a.modified.name:''}
const accountStoragePrefix=publicEditor?'user:'+collaborationSession.user.id+':':'';
const objectPattern=()=>/^:::(equation|figure|table)\s+([^\s]+)(?:[ \t]+([^\n]*))?\r?\n([\s\S]*?)^:::[ \t]*$/gm;
const refPattern=()=>/\[\[(ref|eqref|embed|endembed|cite):([^\]\n]+)\]\]/g;
// Repeated backslashes in prose are literal text, not Markdown escapes.
// Math is extracted before Markdown parsing and keeps its own TeX grammar.
const proseMarkdown=window.marked&&new marked.Marked({tokenizer:{
    escape(src){const m=/^\\{2,}/.exec(src);return m?{type:'text',raw:m[0],text:m[0]}:false}
}});
const figureImagePattern=()=>/!\[([^\]]*)\]\((\/assets\/[^\s)]+)(?:\s+"([^"]*)")?\)/g;
function figureImageId(title,parent,index){return title?.match(/(?:^|\s)wb-id:([^\s"]+)/)?.[1]||'subfig-'+parent+'-'+(index+1)}
function figureImageMarkup(alt,url,title,id){const meta=(title||'').replace(/(?:^|\s)wb-id:[^\s"]+/g,'').trim();return '!['+alt+']('+url+' "'+[meta,'wb-id:'+id].filter(Boolean).join(' ')+'")'}
function normalizeFigureImages(s,parent){let i=0;return s.replace(figureImagePattern(),(m,alt,url,title)=>figureImageMarkup(alt,url,title,figureImageId(title,parent,i++)))}
// A physical source line is an explicit image row. Keep older single-image
// lines unchanged, and never discard non-image Markdown from legacy figures.
function figureImageRows(source){
    const rows=[];
    for(const line of source.split(/\r?\n/)){
        if(!line.trim())continue;
        if(line.trim()==='<br>'){rows.push([]);continue}
        const images=[...line.matchAll(figureImagePattern())].map(m=>m[0]);
        if(!images.length||line.replace(figureImagePattern(),'').trim())return null;
        rows.push(images)
    }
    return rows
}
function figureWidth(title,fallback=100){return Math.max(.001,Math.min(100,Number(title?.match(/(?:^|\s)wb-width:(\d+(?:\.\d+)?)(?:\s|$)/)?.[1]||fallback)||100))}
function figureRowWidths(widths){
    const total=widths.reduce((sum,w)=>sum+w,0);
    return total<=100?widths:widths.map(w=>Math.floor(w/total*100000)/1000)
}
function figureRowWidthStyle(width){return 'calc((100% - var(--figure-row-gaps, 0px)) * '+width/100+')'}
function figureRowGapStyle(row,count){row.style.setProperty('--figure-row-gaps',Math.max(0,count-1)*10+'px')}
function subfigureLetter(i){let s='';for(i++;i>0;i=Math.floor((i-1)/26))s=String.fromCharCode(97+(i-1)%26)+s;return s}
// Caption metadata travels with the image's stable ID through rows and clipboard.
function subfigureCaption(title){
    const match=title?.match(/(?:^|\s)wb-caption:([^\s"]*)/);
    if(!match)return null;
    try{return decodeURIComponent(match[1])}catch{return match[1]}
}
function subfigureCaptionMarkup(alt,url,title,id,caption){
    const meta=(title||'').replace(/(?:^|\s)wb-caption:[^\s"]*/g,'').trim();
    return figureImageMarkup(alt,url,[meta,caption===null?'':'wb-caption:'+encodeURIComponent(caption)].filter(Boolean).join(' '),id)
}
function subfigureCaptionText(value){
    const text=el('span','subfigureCaptionText');
    let start=0;
    for(const m of value.matchAll(/(?<!\\)\$([^\n$]+?)(?<!\\)\$|(?<!\\)\\\(([^\n]+?)\\\)/g)){
        const formula=el('span');
        math(formula,m[1]??m[2]);
        text.append(value.slice(start,m.index),formula);
        start=m.index+m[0].length
    }
    text.append(value.slice(start));
    return text
}
function subfigureCaptionLine(index,value){
    const line=el('div','subfigureCaption');
    line.append(el('span','subfigureCaptionNumber','('+subfigureLetter(index)+')'));
    if(value)line.append(subfigureCaptionText(value));
    return line
}
let db, view='thesis', panes=[makePane({id:null,edit:false})], active=0, homeLayout=null, open=new Set(), targets=new Map(), numbers=new Map(), aliases=new Map(), search='', dragging=null, timer, saving=false, dirty=false, version=0, toastTimer, longTimer;
let undoStack=[], redoStack=[];
let unopenedDraft=null,retryProjection=false;
let syncBase=null,syncBusy=false,syncNeeded=false,syncLoading=false,workspaceChanged=false,reconnecting=false;
let syncSignalPending=false,syncRetryTimer=null,lastEditorInput=0,editorComposing=false,editorPointer=false;

const paneBox=$('panes'), nav=$('nav'), dialog=$('dialog');
// The separators live beside (not inside) the scroll panes, preserving
// existing pane indices, focus and saved reading positions while dragging.
const splitLayout=$('layout'),splitSidebar=$('sidebar'),splitDesktop=matchMedia('(width > 960px)');
const drawer=$('drawer'),sidebarOverlay=$('overlay');
let sidebarCollapsed=false,drawerOpen=false;
try{sidebarCollapsed=localStorage.getItem('wb:sidebar-collapsed')==='1'}catch{}
function syncSidebarLayout(){
    const wide=splitDesktop.matches,shown=wide?!sidebarCollapsed:drawerOpen;
    splitLayout.classList.toggle('sidebarCollapsed',wide&&sidebarCollapsed);
    splitSidebar.classList.toggle('open',!wide&&drawerOpen);
    sidebarOverlay.classList.toggle('show',!wide&&drawerOpen);
    splitSidebar.inert=paneBox.inert||!shown;
    drawer.setAttribute('aria-expanded',String(shown));
    drawer.classList.toggle('active',shown);
}
drawer.setAttribute('aria-controls','sidebar');
syncSidebarLayout();
const splitKey='wb:split-widths:v1';
let splitWidths=(()=>{try{const v=JSON.parse(localStorage.getItem(splitKey)||'{}');return {history:Number.isFinite(v?.history)?v.history:null,nav:Number.isFinite(v?.nav)?v.nav:294,pane:Number.isFinite(v?.pane)?v.pane:.5}}catch{return {nav:294,pane:.5}}})();
const splitClamp=(v,min,max)=>Math.max(min,Math.min(max,v));
const historyPanel=$('historyPanel');
function splitHistoryBounds(){
    const width=splitLayout.clientWidth;
    const reserve=(sidebarCollapsed?0:160)+(panes.length>1?560:320);
    return [260,Math.max(260,Math.min(width*.55,width-reserve))];
}
function splitNavBounds(){const width=splitLayout.clientWidth-historyPanel.offsetWidth;return [160,Math.max(160,Math.min(width*.5,width-(panes.length>1?640:320)))]}
function splitPaneBounds(){const w=paneBox.clientWidth||1,min=Math.min(280,w*.4)/w;return [min,1-min]}
function applySplitWidths(){
    if(splitDesktop.matches&&!historyPanel.hidden){
        const preferred=splitWidths.history??splitClamp(innerWidth*.22,320,410);
        historyPanel.style.setProperty('--history-width',splitClamp(preferred,...splitHistoryBounds())+'px');
    }
    const navWidth=splitClamp(splitWidths.nav,...splitNavBounds());
    splitLayout.style.setProperty('--split-nav-width',navWidth+'px');
    const ratio=splitClamp(splitWidths.pane,...splitPaneBounds());
    paneBox.style.setProperty('--split-left-width',(ratio*100)+'%');
    paneBox.classList.toggle('splitDual',panes.length>1);
    positionSplitHandles();
    scheduleViewportLines();
}
function saveSplitWidths(){try{localStorage.setItem(splitKey,JSON.stringify(splitWidths))}catch{}}
function makeSplitHandle(kind,label){
    const h=el('div','layoutSplitHandle');h.id=kind+'SplitHandle';
    const bounds={nav:splitNavBounds,pane:splitPaneBounds,history:splitHistoryBounds}[kind];
    const width=()=>kind==='pane'?paneBox.firstElementChild.getBoundingClientRect().width/(paneBox.clientWidth||1)
        :(kind==='history'?historyPanel:splitSidebar).getBoundingClientRect().width;
    const delta=dx=>kind==='pane'?dx/(paneBox.clientWidth||1):kind==='history'?-dx:dx;
    h.setAttribute('role','separator');h.setAttribute('aria-orientation','vertical');h.setAttribute('aria-label',label);h.title=label;h.tabIndex=0;
    function set(value){splitWidths[kind]=splitClamp(value,...bounds());applySplitWidths()}
    h.addEventListener('pointerdown',e=>{
        if(e.button!==0||!splitDesktop.matches)return;e.preventDefault();e.stopPropagation();
        const x=e.clientX,start=width();
        h.setPointerCapture(e.pointerId);document.body.classList.add('layoutSplitting');
        const move=ev=>{if(ev.pointerId!==e.pointerId)return;set(start+delta(ev.clientX-x))};
        const end=ev=>{if(ev.pointerId!==e.pointerId)return;h.removeEventListener('pointermove',move);h.removeEventListener('pointerup',end);h.removeEventListener('pointercancel',end);h.removeEventListener('lostpointercapture',end);document.body.classList.remove('layoutSplitting');saveSplitWidths()};
        h.addEventListener('pointermove',move);for(const type of ['pointerup','pointercancel','lostpointercapture'])h.addEventListener(type,end)
    });
    h.addEventListener('keydown',e=>{
        const [min,max]=bounds(),step=delta(16);
        if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;e.preventDefault();e.stopPropagation();
        const value=width();
        set(e.key==='Home'?min:e.key==='End'?max:value+(e.key==='ArrowLeft'?-step:step));saveSplitWidths()
    });
    h.addEventListener('dblclick',e=>{e.preventDefault();if(kind==='history'){splitWidths.history=null;applySplitWidths()}else set(kind==='nav'?294:.5);saveSplitWidths()});
    splitLayout.append(h);return h
}
const navSplitHandle=makeSplitHandle('nav','调整导航栏宽度'),paneSplitHandle=makeSplitHandle('pane','调整左右页宽度');
const historySplitHandle=makeSplitHandle('history','调整历史栏宽度');
function positionSplitHandles(){
    historySplitHandle.hidden=!splitDesktop.matches||historyPanel.hidden;
    navSplitHandle.hidden=!splitDesktop.matches||sidebarCollapsed;paneSplitHandle.hidden=!splitDesktop.matches||panes.length!==2||paneBox.children.length!==2;
    if(!splitDesktop.matches)return;
    const left=splitLayout.getBoundingClientRect().left,navWidth=splitSidebar.getBoundingClientRect().width;
    if(!historySplitHandle.hidden){
        const rect=historyPanel.getBoundingClientRect(),[min,max]=splitHistoryBounds();
        historySplitHandle.style.left=(rect.left-left)+'px';
        historySplitHandle.setAttribute('aria-valuemin',min);
        historySplitHandle.setAttribute('aria-valuemax',Math.round(max));
        historySplitHandle.setAttribute('aria-valuenow',Math.round(rect.width));
    }
    navSplitHandle.style.left=(splitSidebar.getBoundingClientRect().right-left)+'px';
    const [nmin,nmax]=splitNavBounds();navSplitHandle.setAttribute('aria-valuemin',Math.round(nmin));navSplitHandle.setAttribute('aria-valuemax',Math.round(nmax));navSplitHandle.setAttribute('aria-valuenow',Math.round(navWidth));
    if(!paneSplitHandle.hidden){const first=paneBox.firstElementChild,rect=first.getBoundingClientRect(),[min,max]=splitPaneBounds();paneSplitHandle.style.left=(rect.right-left)+'px';paneSplitHandle.setAttribute('aria-valuemin',Math.round(min*100));paneSplitHandle.setAttribute('aria-valuemax',Math.round(max*100));paneSplitHandle.setAttribute('aria-valuenow',Math.round(rect.width/paneBox.clientWidth*100))}
}
let splitViewportWidth=innerWidth;
function restoreLayoutReading(){
    const selection=getSelection(),focus=document.activeElement;
    for(const pane of paneBox.children){
        if(!pane.clientHeight||!pane._readingPane||pane._restoringReading)continue;
        if(pane.contains(focus)&&focus.matches('input,textarea,math-field,[contenteditable=true]')||selection&&!selection.isCollapsed&&pane.contains(selection.anchorNode))continue;
        restorePane(pane,pane._readingPane,false);
    }
}
let splitWasWide=splitDesktop.matches;
function syncResponsiveLayout(){
    const wide=splitDesktop.matches;
    if(wide===splitWasWide&&innerWidth===splitViewportWidth)return;
    if(wide!==splitWasWide){splitWasWide=wide;drawerOpen=false}
    splitViewportWidth=innerWidth;syncSidebarLayout();applySplitWidths();restoreLayoutReading();
}
window.addEventListener('resize',syncResponsiveLayout);
splitDesktop.addEventListener('change',syncResponsiveLayout);
const DOCUMENT_ROOT='@document';
function documentTitle(doc=db){return doc?.title||currentWorkspace?.name?.replace(/\.json$/i,'')||'PaperEditer'}
function updateDocumentIdentity(){const title=documentTitle();$('workspaceName').textContent=title;$('workspaceName').title=currentWorkspace?.native?(title+'\n'+(currentWorkspace.path||currentWorkspace.name)):title;document.title=title+' - PaperEditer';for(const input of document.querySelectorAll('.documentTitleInput'))if(input!==document.activeElement)input.value=title}
const READING_KEY='wb:reading-position:v1';
const PAGE_FOLD_KEY='wb:page-folds:v1';
let currentWorkspace=null;
function workspaceStorageKey(key){return accountStoragePrefix+(currentWorkspace?.id?key+':'+currentWorkspace.id:key)}
let pageFoldStates=(()=>{try{return JSON.parse(localStorage.getItem(PAGE_FOLD_KEY)||'{}')||{}}catch{return {}}})();
function pageFoldKey(pi){return pi+':'+(panes[pi]?.id||'')}
function pageFoldState(pi){return new Set(pageFoldStates[pageFoldKey(pi)]||[])}
function writePageFolds(pi,folds){
    pageFoldStates[pageFoldKey(pi)]=[...folds];
    try{localStorage.setItem(workspaceStorageKey(PAGE_FOLD_KEY),JSON.stringify(pageFoldStates))}catch{}
}
function setPageFold(pi,key,folded){
    if(pi==null||!key)return false;
    const s=pageFoldState(pi);if(s.has(key)===folded)return false;
    if(folded)s.add(key);else s.delete(key);
    writePageFolds(pi,s);updatePageFoldButton(pi);return true
}
function pageFoldTargets(pi){
    const id=panes[pi]?.id,n=find(id);if(!n&&id!==DOCUMENT_ROOT)return [];
    const nodes=id===DOCUMENT_ROOT?db.thesis:spaceOf(n.id)==='blocks'?[n]:[n,...descendants(spaceOf(n.id),n.id)];
    return [...nodes.slice(id===DOCUMENT_ROOT?0:1).map(x=>'section:'+x.id),
        ...nodes.flatMap(x=>objectList(x).map(o=>'object:'+x.id+':'+o.id))]
}
function updatePageFoldButton(pi){
    const pane=paneBox.children[pi],b=pane?.querySelector('.pageFoldButton');if(!b)return;
    const keys=pageFoldTargets(pi),s=pageFoldState(pi);
    b.disabled=!keys.length;b.textContent=keys.length&&keys.every(k=>s.has(k))?'本页全部展开':'本页全部折叠'
}
function togglePageFolds(pi){
    const pane=paneBox.children[pi],keys=pageFoldTargets(pi),s=pageFoldState(pi);if(!pane||!keys.length)return;
    const fold=!keys.every(k=>s.has(k));
    writePageFolds(pi,new Set(fold?keys:[]));
    for(const d of pane.querySelectorAll('details.child')){d.open=!fold;if(!fold)d._populate?.(false)}
    for(const card of pane.querySelectorAll('.visualCard[data-object]'))card._setFolded?.(fold,false);
    updatePageFoldButton(pi);captureReading()
}
let readingReady=false,readingRestored=false,readingInteracted=false,readingTimer,readingPending=null,readingFlight=Promise.resolve(),readingLast='';
let pageLocked=false;
// A pane owns one version state; the two renderers receive derived contexts.
// A snapshot contains its commit metadata and immutable document.
function paneVersion(target='live',base=null,mode='normal',readonlyLive=false){return {target,base,mode,readonlyLive}}
function makePane(fields={},state=fields.version||paneVersion()){
    const p={navigationSlot:{},...fields,version:{...state}};
    let historical=null,editable=null;
    Object.defineProperties(p,{
        history:{get(){return historical}},
        liveComparison:{get(){return editable}}
    });
    Object.defineProperty(p,'setVersion',{value(next){
        p.version={...next};historical=null;editable=null;
        const {target,base,readonlyLive}=p.version;
        if(target!=='live'||readonlyLive){
            const snapshot=readonlyLive?base:target;
            historical={entry:snapshot.entry,past:snapshot.doc,comparison:readonlyLive?null:base,
                get mode(){return p.version.mode},
                get reading(){return p.reading||null},set reading(value){p.reading=value}};
        }else if(base){
            editable={entry:base.entry,past:base.doc,get mode(){return p.version.mode}};
        }
    }});
    p.setVersion(state);return p
}
function paneTargetVersion(p){const target=p?.version?.target;return !target||target==='live'?'live':target.entry.id}
function historyPaneIndex(h){return panes.findIndex(p=>p.history===h)}
function livePaneIndex(preferred=active){return panes[preferred]&&!panes[preferred].history?preferred:panes.findIndex(p=>!p.history)}
function historyTargetDoc(h){return h.comparison?h.past:db}
function versionText(p){if(paneTargetVersion(p)==='live')return '最新版本';const e=p.version.target.entry;return [e.tag?.name||e.exportTags?.map(t=>t.name).join(' / '),e.id.slice(0,8)].filter(Boolean).join(' · ')}
function paneVersionLabel(p){
    const s=el('span','paneVersion');
    if(paneTargetVersion(p)==='live'){s.textContent='最新版本';s.title=s.textContent;return s}
    const e=p.version.target.entry,name=e.tag?.name||e.exportTags?.map(t=>t.name).join(' / ');
    if(name)s.append(el('span','paneVersionName',name+' · '));s.append(el('span','paneVersionId',e.id.slice(0,8)));
    s.title=[name,e.id,e.message].filter(Boolean).join('\n');return s
}
function canLockPages(list=panes){return list.length===2&&paneTargetVersion(list[0])===paneTargetVersion(list[1])&&!!list[0].version.readonlyLive===!!list[1].version.readonlyLive}
function lockedPages(){return view==='thesis'&&pageLocked&&canLockPages()}
const pageLockButton=btn('翻页锁定',togglePageLock);pageLockButton.id='pageLock';pageLockButton.hidden=true;$('dual').after(pageLockButton);
function updatePageLock(){
    if(!canLockPages())pageLocked=false;
    pageLockButton.hidden=view!=='thesis'||panes.length!==2;
    pageLockButton.disabled=!canLockPages();pageLockButton.setAttribute('aria-pressed',String(lockedPages()));
    pageLockButton.textContent=lockedPages()?'🔒 已锁定':'翻页锁定';
    pageLockButton.title=pageLockButton.disabled?'仅同一目标版本可锁定翻页':lockedPages()?'解除翻页锁定':'锁定翻页（以左页为准）';
}
function togglePageLock(){
    if(view!=='thesis'||!canLockPages())return;
    captureReading();readingInteracted=true;pageLocked=!pageLocked;
    if(pageLocked){
        const left=panes[0],right=panes[1];
        panes[1]=makePane({...right,id:left.id,object:null,reading:left.reading?clone(left.reading):null});
        if(left.reading?.anchor)unfoldPageAnchor(1,left.reading.anchor);
        renderNav();renderPanes(true);
    }else{updatePageLock();rememberPosition()}
}
function unfoldPageAnchor(pi,anchor){
    const owner=find(anchor.owner);if(!owner)return;
    const folds=pageFoldState(pi);
    for(const id of [...ancestors(owner),owner.id])folds.delete('section:'+id);
    if(anchor.object)folds.delete('object:'+owner.id+':'+anchor.object);
    writePageFolds(pi,folds);
}
function alignLockedPeer(pi,anchor,onlyIfHidden=false){
    if(!lockedPages()||!anchor?.owner)return;
    const other=1-pi,p=panes[other],pane=paneBox.children[other];
    if(!pane||pane._readingPane!==p)return;
    if(p.history){
        pane.querySelector('.historyPageDiff')?._finishHistoryLoading?.();
        const section=[...pane.querySelectorAll('.historyDiffSection')].find(s=>s._viewportOwner===anchor.owner);
        const groups=[...section?.querySelectorAll('.viewportDiffPart')||[]];
        const target=(anchor.object&&groups.find(g=>g._viewportPart?.id===anchor.object))||groups.find(g=>g._viewportIndex===(anchor.visualIndex??anchor.index))||section;
        if(target){pane._restoringReading=false;if(onlyIfHidden&&pane.clientHeight)revealUndoRect(pane,target.getBoundingClientRect());else pane.scrollTop+=target.getBoundingClientRect().top-pane.getBoundingClientRect().top-pane.clientHeight/3;capturePane(pane);rememberPosition()}
        return
    }
    unfoldPageAnchor(other,anchor);
    const doc=ensureChapterOwner(pane,anchor.owner);
    const cards=doc?[...doc.querySelectorAll('.visualCard')]:[];
    const object=anchor.object&&[...doc?.querySelectorAll('[data-object]')||[]].find(c=>c.dataset.object===anchor.object);
    const card=object?.closest('.visualCard')||(anchor.visualIndex!=null&&doc?reviewCardMap(doc).get(anchor.visualIndex):null)||cards[anchor.index]||cards.at(-1);
    if(card?.classList.contains('folded'))card._setFolded?.(false);
    const target=object||card||doc;
    if(!target)return;
    const reading={top:0,anchor:{owner:anchor.owner,index:Math.max(0,cards.indexOf(card)),object:card?.dataset.object||null,offset:pane.clientHeight?pane.clientHeight/3:0}};
    p.reading=reading;pane._restoringReading=false;
    if(pane.clientHeight){if(onlyIfHidden)revealUndoRect(pane,target.getBoundingClientRect());else pane.scrollTop+=target.getBoundingClientRect().top-pane.getBoundingClientRect().top-reading.anchor.offset;capturePane(pane)}
    rememberPosition();
}
for(const type of ['pointerdown','wheel','touchstart','keydown'])document.addEventListener(type,readingInteraction,{capture:true,passive:true});
function showToast(t){$('toast').textContent=t;$('toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,3000)}
let savedStatus='加载中',manualSync=false;
const accountSyncLabels={synced:'已同步',waiting:'待同步',retrying:'待同步',applying:'同步中',syncing:'同步中',paused:'同步冲突',conflict:'同步冲突',interrupted:'同步中断',missing:'副本缺失',uninitialized:'等待初始化',error:'同步异常'};
function accountSyncText(){return accountSyncLabels[db?.syncStatus?.status]||'待同步'}
function status(t){savedStatus=t;renderReplicaStatus()}
function documentStatus(){
    if(workspaceChanged)return '工作区已切换 · 请刷新';
    if(reconnecting)return (db?(dirty?'未发送':'已发送')+' · ':'')+'网络断开';
    if(db?.projectionError&&!db.sourceError)return dirty?'未发送 · 文档转换失败':'文档转换失败';
    if(!db||!currentWorkspace?.native)return savedStatus;
    if(dirty)return /失败|异常/.test(savedStatus)?'未发送 · '+savedStatus:saving?'发送中':'待发送';
    if(db.sourceError)return '已发送 · 保存失败';
    if(/文档异常|重新加载失败/.test(savedStatus))return savedStatus;
    if(db.sourcePending)return '已发送';
    if(!db.syncStatus)return '已保存';
    if(manualSync)return '同步中';
    const label=accountSyncText();
    return label==='已同步'?'已同步':'已保存 · '+label;
}
function renderReplicaStatus(){
    const node=$('status'),display=documentStatus();
    if(node.textContent!==display)node.textContent=display;
    const actionable=!!(db||unopenedDraft||workspaceChanged);
    node.style.cursor=actionable?'pointer':'';
    node.tabIndex=actionable?0:-1;
    node.setAttribute('role',actionable?'button':'status');
    refreshNativeSaveDetails();
}
function refreshNativeSaveDetails(){
    const panel=$('nativeSaveDetails');if(!panel||!db)return;
    const pending=dirty||db.sourcePending||db.sourceError;
    $('deliveryState').textContent='浏览器：'+(dirty?(reconnecting?'未发送':saving?'发送中':'待发送'):'已发送');
    $('sourceState').textContent=(db.syncStatus?'账户副本':'TeX 源码')+'：'+(db.sourceError?'保存失败':dirty?'等待发送':db.sourcePending?'保存中':'已保存');
    const conflict=['paused','conflict'].includes(db.syncStatus?.status);
    $('masterState').hidden=!db.syncStatus;
    $('masterState').textContent='正本：'+(reconnecting||workspaceChanged||db.projectionError?'待确认':manualSync?'同步中':pending?'等待保存':accountSyncText());
    $('reviewOwnConflict').hidden=!conflict||guestEditor;
    $('reviewOwnConflict').disabled=!!(pending||manualSync||reconnecting||workspaceChanged);
    $('saveProblem').textContent=[(workspaceChanged||reconnecting)&&documentStatus(),db.projectionError,db.sourceError].filter(Boolean).join('\n');
    $('reviewSourceError').hidden=publicEditor||!db.sourceError;
    $('refresh').disabled=manualSync;
    $('downloadLostDraft').hidden=!lostDraft;
    $('refresh').textContent=manualSync?'刷新中…':'↻ 刷新';
    $('markCurrentVersion').disabled=!!(manualSync||reconnecting||workspaceChanged||db.sourceError);
}
async function refreshDocument(){
    if(manualSync)return;
    if(workspaceChanged||!db){dialog.close();return load()}
    if(db.sourceError&&!publicEditor)return showNativeSourceReview();
    const id=currentWorkspace.id;
    manualSync=true;renderReplicaStatus();
    try{
        if(reconnecting||!db.syncStatus)await syncNow(true);
        if(!db.syncStatus||!await flushDocument()||id!==currentWorkspace.id)return;
        const r=await api('/api/document-sync',{action:'sync'});
        if(id!==currentWorkspace.id)return;
        await syncNow(true);
        if(r.status==='error')showToast('同步失败，请重试');
    }catch(e){showToast(e.message)}
    finally{manualSync=false;renderReplicaStatus()}
}
function showNativeSaveDetails(){
    const d=showDialog('保存与同步'),panel=el('div');d.inert=false;panel.id='nativeSaveDetails';
    const download=btn('导出草稿',exportBrowserDraft);
    download.id='exportBrowserDraft';download.title='下载当前浏览器中的文稿和批注（JSON）';
    const refresh=btn('↻ 刷新',refreshDocument);refresh.id='refresh';d.append(refresh);
    if(!db){if(unopenedDraft)d.append(download);return}
    for(const id of ['deliveryState','sourceState','masterState']){const row=el('p');row.id=id;panel.append(row)}
    const detail=el('div','small');detail.id='saveProblem';
    detail.style.cssText='white-space:pre-wrap;overflow-wrap:anywhere;color:var(--pe-danger,#be412f)';
    const review=btn('处理落盘异常',showNativeSourceReview);review.id='reviewSourceError';
    const resolve=btn('查看并解决冲突',()=>reviewAccountSync({own:true,name:currentWorkspace.name,document:currentWorkspace.id}));
    resolve.id='reviewOwnConflict';
    const lost=btn('下载丢失的草稿',downloadLostDraft);lost.id='downloadLostDraft';lost.hidden=!lostDraft;
    const mark=btn('标记版本',async()=>{dialog.close();await markVersion()});mark.id='markCurrentVersion';
    mark.hidden=guestEditor||!currentWorkspace?.history;
    d.append(panel,detail,review,resolve,lost,download,mark);
    if(!mark.hidden)d.append(btn('查看历史',()=>showHistory()));
    refreshNativeSaveDetails();
}
async function api(url,body,signal){
    let r;try{r=await fetch(body===undefined?appURL(url):mountedURL(url),body===undefined?{signal}:{method:'POST',headers:{'Content-Type':'application/json',...documentHeaders(/^\/api\/(?:workspaces\/|settings\/|collaboration|shortcuts|auth\/|account\/|access\/)/.test(url)?null:currentWorkspace?.id)},body:JSON.stringify(body),signal})}catch(e){throw Object.assign(e,{temporary:true})}
    let v;try{v=await r.json()}catch(e){throw Object.assign(new Error('HTTP '+r.status),{status:r.status,temporary:r.ok||[502,503,504].includes(r.status)})}
    if(!r.ok)throw Object.assign(new Error(v.error||'HTTP '+r.status),{status:r.status,detail:v,temporary:[502,503,504].includes(r.status)});return v
}
let annotationEditBefore=null,annotationEditCheckpointed=false;
// Coalesce consecutive edits in one editing host, not unrelated document mutations.
const UNDO_TYPING_IDLE=1000;
let typingUndoGroup=null,typingBefore=null,clipboardEdit=false;
function endTypingUndo(){typingUndoGroup=null;typingBefore=null}
function typingHost(target){return target?.closest?.('.richText,.editableTitle,.subfigureCaptionInput')}
document.addEventListener('beforeinput',e=>{
    const host=typingHost(e.target);typingBefore=null;
    if(!host||e.target.closest?.('math-field'))return;
    if(['historyUndo','historyRedo'].includes(e.inputType)&&e.cancelable&&canEditControl(host)){
        e.preventDefault();toolbarUndo(e.inputType==='historyRedo');return
    }
    const selected=host.matches('input,textarea')?host.selectionStart!==host.selectionEnd:!getSelection()?.isCollapsed;
    typingBefore={host,type:e.inputType,selected};
},true);
function typingEdit(e,host){
    if(!e||!host||clipboardEdit||e.target!==host)return null;
    const before=typingBefore;typingBefore=null;
    const type=e.inputType;
    if(e.isComposing||type==='insertCompositionText'||type==='deleteCompositionText')return {host,kind:'composition'};
    if(before?.host===host&&before.type===type&&before.selected)return null;
    if(type==='insertText'&&e.data&&!/[\r\n]/.test(e.data)&&[...e.data].length===1)return {host,kind:'insert'};
    if(type==='deleteContentBackward'||type==='deleteContentForward')return {host,kind:type};
    return null
}
function pushEditHistory(stack,snapshot,edit,limit){
    const now=performance.now(),previous=typingUndoGroup;
    const merge=edit&&previous&&previous.stack===stack&&previous.host===edit.host&&previous.kind===edit.kind&&stack.length&&(edit.kind==='composition'||now-previous.time<=UNDO_TYPING_IDLE);
    if(!merge){stack.push(typeof snapshot==='function'?snapshot():snapshot);if(stack.length>limit)stack.shift()}
    typingUndoGroup=edit?{...edit,stack,time:now}:null
}
for(const type of ['pointerdown','focusin','compositionstart','compositionend'])document.addEventListener(type,endTypingUndo,true);
for(const type of ['paste','cut','drop'])document.addEventListener(type,()=>{endTypingUndo();clipboardEdit=true;queueMicrotask(()=>{clipboardEdit=false;endTypingUndo()})},true);
document.addEventListener('keydown',e=>{
    if(e.isComposing||e.keyCode===229)return;
    if(e.ctrlKey||e.metaKey||e.altKey||['Enter','Tab','Escape','Home','End','PageUp','PageDown'].includes(e.key)||e.key.startsWith('Arrow'))endTypingUndo()
},true);
function undoOrigin(owner=null){
    const focus=document.activeElement,doc=focus?.closest('.visualDocument');
    return {owner:owner||doc?._owner||focus?.closest('.annotationRow')?.dataset.noteId||focus?.closest('[data-bind-object]')?.dataset.bindObject||null,pane:active,view,overview:view==='blocks'&&!panes[active]?.id}
}
function checkpoint(edit=null,owner=null,kind=null){if(annotationEditBefore&&annotationEditCheckpointed)return;const annotationOnly=kind==='annotation'||kind==='annotation-preserve-view'||!!owner&&db.blocks.some(n=>n.id===owner);pushEditHistory(undoStack,()=>({...annotationEditBefore||reviewUndoSnapshot(),undoOrigin:{...undoOrigin(owner),preserveView:kind==='annotation-preserve-view'},annotationOnly}),annotationEditBefore?null:edit,30);if(annotationEditBefore)annotationEditCheckpointed=true;redoStack=[]}
function annotationEdit(fn){if(annotationEditBefore)return fn();annotationEditBefore=reviewUndoSnapshot();annotationEditCheckpointed=false;try{return fn()}finally{annotationEditBefore=null;annotationEditCheckpointed=false}}
function refreshObjectLabels(){
    for(const heading of document.querySelectorAll('.editableHeading[data-bind-object]:not(.documentTitleHeading)')){
        const n=find(heading.dataset.bindObject);if(!n||spaceOf(n.id)!=='thesis')continue;
        const number=numbers.get(n.id)||'',span=heading.querySelector('.headingNumber');
        if(number){if(span){if(span.textContent!==number)span.textContent=number}else heading.prepend(el('span','headingNumber',number))}else span?.remove();
    }
    for(const detail of document.querySelectorAll('details.child[data-section-id]')){const n=find(detail.dataset.sectionId),title=detail.querySelector(':scope > summary > .childCollapsedTitle');if(n&&title){const text=label(n);if(title.textContent!==text)title.textContent=text}}
    for(const el of document.querySelectorAll('.visualRef[data-token],a.ref[data-ref]')){
        const m=el.dataset.token&&[...el.dataset.token.matchAll(refPattern())][0],id=m?.[2]||el.dataset.ref;
        if(m&&['embed','endembed','cite'].includes(m[1])||db.blocks.some(n=>n.id===id))continue;
        const t=resolve(id);
        const formula=m?.[1]==='eqref'||(!m&&t?.kind==='equation');
        const text=referenceLabel(formula?'eqref':'ref',id),title=t?.title||id;
        if(el.textContent!==text)el.textContent=text;
        if(el.title!==title)el.title=title;
    }
    for(const card of document.querySelectorAll('.visualCard[data-object]')){
        const label=card.querySelector('.visualCardHead .visualNum'),number=resolve(card.dataset.object)?.number||'';if(label&&label.textContent!==number)label.textContent=number
    }
    for(const wrap of document.querySelectorAll('[data-subfigure]')){const t=resolve(wrap.dataset.subfigure);if(t&&wrap.title!=='子图 '+t.number)wrap.title='子图 '+t.number}
}
function change(structural=false,localTextDoc=null,annotationVisibility=false){dirty=true;version++;const owner=localTextDoc?._owner;const localOnly=!structural&&!annotationVisibility&&owner&&updateOwnerIndex(owner);if(!localOnly)reindex();if(annotationVisibility)refreshSoftAnnotationTokens();reviewDocumentChanged('local',localTextDoc);syncStatus();persistDraft(localOnly?owner:null);if(currentWorkspace?.native){if(!timer&&!saving)timer=setTimeout(()=>{timer=null;save()},150)}else{clearTimeout(timer);timer=setTimeout(save,850)}if(structural){renderNav();renderPanes()}else{if(view==='thesis'&&search.trim())renderNav();if(localOnly){refreshTextAnnotations();if(view==='blocks'||paneBox.querySelector('[data-annotation-list],[data-annotation-location]'))refreshAnnotationLists()}else{refreshObjectLabels();refreshObjectAnnotations();refreshFreeNotes();refreshAnnotationLists()}refreshHistoryDiff()}scheduleToolbarUpdate()}
let markingVersion=false;
function updateHistoryControls(){
    const enabled=!guestEditor&&!!currentWorkspace?.history&&!!db;
    if(!enabled)closeHistoryPanel();
    saveVersion.hidden=!enabled;$('historyButton').hidden=!enabled;
    document.body.classList.toggle('historyEnabled',enabled);
}
async function flushDocument(){
    if(dialog._commitNote)closeWorkbenchDialog();
    if(!db||workspaceChanged||reconnecting)return false;
    for(let i=0;i<5;i++){
        while(saving||syncBusy)await new Promise(r=>setTimeout(r,40));
        if(workspaceChanged)return false;
        if(syncNeeded)await syncNow(true);
        else if(dirty)await save();
        else return true;
        if(reconnecting)return false;
    }
    if(dirty)showToast('请先完成当前修改的保存');
    return !dirty&&!workspaceChanged;
}
async function markVersion(){
    if(markingVersion||!db)return;
    if(!currentWorkspace?.history){await save();return}
    markingVersion=true;
    try{
        if(!await flushDocument())return;
        const r=await api('/api/history/tag',{revision:db.revision});
        status('已保存版本');showToast('已保存版本：'+r.tag.name);
    }catch(e){if(e.temporary){waitForReconnect();showToast('等待重连，连接恢复后可重新保存版本。')}else showToast(e.message)}
    finally{markingVersion=false}
}
function historyURL(endpoint,params={}){
    return endpoint+'?'+new URLSearchParams({workspace:currentWorkspace.id,...params});
}
// Commit snapshots are immutable. Keep a small workspace-local LRU so
// adjacent history clicks reuse their shared version.
const historySnapshots=new Map();
let historySnapshotWorkspace=null;
async function historySnapshot(workspace,id){
    if(historySnapshotWorkspace!==workspace){historySnapshots.clear();historySnapshotWorkspace=workspace}
    if(historySnapshots.has(id)){
        const cached=historySnapshots.get(id);historySnapshots.delete(id);historySnapshots.set(id,cached);return cached
    }
    const pending=api(historyURL('/api/history/item',{id})).then(stripAnnotationTitles);
    historySnapshots.set(id,pending);
    while(historySnapshots.size>12)historySnapshots.delete(historySnapshots.keys().next().value);
    try{return await pending}catch(e){if(historySnapshots.get(id)===pending)historySnapshots.delete(id);throw e}
}
// Keep the annotation identity for DOM diffing, but never display its storage ID.
function historicalAnnotation(id){
    const marker=el('span','historicalRef historicalAnnotation','※');
    marker.dataset.noteId=id;marker.title='批注';marker.setAttribute('aria-label','批注');return marker;
}
const imageGeometry=new Map();
function prepareLazyImage(img,src=img.getAttribute('src')){
    img.loading='lazy';img.decoding='async';
    // A fallback ratio reserves space before decoding. Once known, keep the
    // intrinsic ratio for later visits; auto uses the actual loaded image.
    img.style.aspectRatio='auto '+(imageGeometry.get(src)||'4 / 3');
    const remember=()=>{if(!img.naturalWidth||!img.naturalHeight)return;imageGeometry.delete(src);imageGeometry.set(src,img.naturalWidth+' / '+img.naturalHeight);if(imageGeometry.size>512)imageGeometry.delete(imageGeometry.keys().next().value)};
    if(img.complete)remember();img.addEventListener('load',remember,{once:true});
}
function historyMarkdown(raw,host,imageLookup=null){
    if(!raw?.trim())return;
    const fragment=el('div','historicalMarkdown');
    for(const [marker,t] of markdownSlots(fragment,raw,{FORBID_TAGS:['input','textarea','button','select','form'],FORBID_ATTR:['contenteditable','autofocus','tabindex']},imageLookup)){
        if(t.kind==='math'||t.kind==='display'){const span=el(t.kind==='display'?'div':'span','historicalMath');span.dataset.tex=t.value;math(span,t.value,t.kind==='display');marker.replaceWith(span)}
        else if(t.kind==='embed')marker.replaceWith(historicalAnnotation(t.value));
        else if(t.kind==='endembed'){const end=el('span','historicalAnnotationEnd');end.hidden=true;end.dataset.noteId=t.value;marker.replaceWith(end)}
        else {
            const ref=el('span','historicalRef'+(t.kind==='cite'?' citationRef':''),t.kind==='cite'?'['+t.value+']':'〔'+t.value+'〕');
            ref.dataset.token='[['+t.kind+':'+t.value+']]';
            if(t.kind==='ref'||t.kind==='eqref'){ref.dataset.historyRef=t.value;ref.setAttribute('role','link');ref.tabIndex=0}
            marker.replaceWith(ref)
        }
    }
    if(raw.includes('\u2003'))formatSymbolRows(fragment);
    for(const a of fragment.querySelectorAll('a'))a.removeAttribute('href');
    for(const img of fragment.querySelectorAll('img'))prepareLazyImage(img);
    host.append(fragment)
}
function refreshHistoricalAnnotationRanges(){
    if(!globalThis.CSS?.highlights||typeof Highlight==='undefined')return;
    const ranges=[];
    for(const host of paneBox.querySelectorAll('.historyPageDiff .historyDiffSection')){
        for(const node of host.querySelectorAll('.historicalRangeObject'))node.classList.remove('historicalRangeObject');
        const visible=n=>!n.closest('.historyRemoved');
        const ends=new Map([...host.querySelectorAll('.historicalAnnotationEnd')].filter(visible).map(n=>[n.dataset.noteId,n]));
        for(const start of [...host.querySelectorAll('.historicalAnnotation')].filter(visible)){
            const end=ends.get(start.dataset.noteId);
            if(!end||!(start.compareDocumentPosition(end)&Node.DOCUMENT_POSITION_FOLLOWING))continue;
            const bounds=document.createRange();bounds.setStartAfter(start);bounds.setEndBefore(end);
            const walker=document.createTreeWalker(host,NodeFilter.SHOW_TEXT);
            for(let n=walker.nextNode();n;n=walker.nextNode()){
                if(!n.data.trim()||!visible(n.parentElement)||n.parentElement.closest('.historicalAnnotation,.historicalMath,.small')||!bounds.intersectsNode(n))continue;
                const r=document.createRange();r.selectNodeContents(n);ranges.push(r)
            }
            for(const object of host.querySelectorAll('.historicalObject,.historicalMath'))if(visible(object)&&bounds.intersectsNode(object))object.classList.add('historicalRangeObject');
        }
    }
    const highlight=new Highlight(...ranges);highlight.priority=-1;CSS.highlights.set('paper-history-annotation',highlight)
}
function latestPaneFromHistory(p){
    const h=p.history,doc=historyTargetDoc(h),nodes=doc.thesis.some(n=>n.id===p.id)?doc.thesis:(h.comparison?.doc||h.past).thesis,anchor=h.reading?.anchor;
    let id=p.id;
    if(id!==DOCUMENT_ROOT&&!db.thesis.some(n=>n.id===id)){
        const old=nodes.findIndex(n=>n.id===id);let parent=nodes[old]?.parent;
        while(parent&&!db.thesis.some(n=>n.id===parent))parent=nodes.find(n=>n.id===parent)?.parent;
        id=parent||nodes.slice(Math.max(0,old+1)).find(n=>find(n.id))?.id||nodes.slice(0,Math.max(0,old)).reverse().find(n=>find(n.id))?.id||defaultHomeLayout().panes[0].id;
    }
    const pane=paneBox.children[panes.indexOf(p)],section=anchor&&[...pane?.querySelectorAll('.historyDiffSection')||[]].find(s=>s._historySectionKey===anchor.sectionKey||s._viewportOwner===anchor.owner);
    const part=anchor&&section?.querySelectorAll('.viewportDiffPart')[anchor.index];
    const reading=id===p.id&&h.reading?{top:h.reading.top,anchor:anchor&&find(anchor.owner)?{owner:anchor.owner,index:Math.max(0,part?._viewportIndex??anchor.index),object:part?._viewportPart?.id||null,offset:0}:null}:null;
    return makePane({id,edit:false,reading,navigationSlot:p.navigationSlot});
}
function exitHistoricalDiff(pi=active){
    const p=panes[pi];if(!p?.history)return;
    captureReading();readingInteracted=true;panes[pi]=latestPaneFromHistory(p);active=pi;pageLocked=pageLocked&&canLockPages();
    renderNav();renderPanes(true)
}
function closePane(pi){
    if(panes.length<2)return;
    captureReading();panes.splice(pi,1);active=0;pageLocked=false;readingInteracted=true;
    renderNav();renderPanes(true)
}
function openHistoricalVersion(entry,past,comparison=null,pi=active,sectionId=null){
    captureReading();
    readingInteracted=true;
    if(view==='blocks'){switchView('thesis');pi=active}
    const mode=panes[pi]?.version.mode==='additions'?'additions':'diff';
    const id=sectionId||panes[pi]?.id||panes[active]?.id||DOCUMENT_ROOT;
    const doc=comparison?past:db,validId=id===DOCUMENT_ROOT||[...doc.thesis,...doc.blocks,...(comparison?.doc.thesis||[])].some(n=>n.id===id)?id:doc.thesis[0]?.id||DOCUMENT_ROOT;
    const snapshot={entry,doc:past};
    panes[pi]=makePane({id:validId,edit:false,...(panes[pi]?{navigationSlot:panes[pi].navigationSlot}:{})},comparison?paneVersion(snapshot,comparison,mode):paneVersion('live',snapshot,mode,true));pageLocked=pageLocked&&canLockPages();
    $('menu').hidden=true;mobileClose();active=pi;renderNav();renderPanes(true);
}
function selectHistoricalPage(id,object=null,pi=active){
    const p=panes[pi],h=p?.history;if(!h)return;
    captureReading();readingInteracted=true;
    const reset=i=>{const old=panes[i];reviewCaretTargets.delete(old);panes[i]=makePane({...old,id,reading:null})};
    reset(pi);if(lockedPages())reset(1-pi);
    active=pi;historyAncestors(h,id).forEach(x=>open.add(x));mobileClose();
    renderNav();renderPanes(true);
    if(object){
        const pane=paneBox.children[pi];pane.querySelector('.historyPageDiff')?._finishHistoryLoading?.();
        const target=[...pane.querySelectorAll('.viewportDiffPart')].find(g=>g._viewportPart?.id===object)||[...pane.querySelectorAll('.historicalFigureImage')].find(g=>g.dataset.subfigure===object);
        if(target){target.scrollIntoView({block:'center',behavior:'instant'});target.classList.add('highlight');setTimeout(()=>target.classList.remove('highlight'),2500)}
        alignLockedPeer(pi,{owner:id,object});
    }
}
function historyPageNodes(doc,id){
    const hidden=deletedTargets(doc),visible=n=>visibleHistoryNode(n,hidden);
    if(id===DOCUMENT_ROOT)return doc.thesis.map(visible);
    if(!id)return [];
    const root=doc.thesis.find(n=>n.id===id);
    if(!root)return activeAnnotations(doc).filter(n=>n.id===id).map(visible);
    const result=[],seen=new Set(),byParent=new Map();
    for(const n of doc.thesis){if(!byParent.has(n.parent))byParent.set(n.parent,[]);byParent.get(n.parent).push(n)}
    function visit(n){if(seen.has(n.id))return;seen.add(n.id);result.push(n);for(const child of byParent.get(n.id)||[])visit(child)}
    visit(root);return result.map(visible);
}
function historyNavNodes(h){
    const doc=historyTargetDoc(h),base=h.comparison?h.comparison.doc:h.past;
    const ids=new Set(doc.thesis.map(n=>n.id));
    return [...doc.thesis,...(h.mode==='additions'?[]:base.thesis.filter(n=>!ids.has(n.id)))];
}
function historyAncestors(h,id){
    const nodes=new Map(historyNavNodes(h).map(n=>[n.id,n])),result=[];
    let node=nodes.get(id);
    while(node?.parent&&!result.includes(node.parent)){result.unshift(node.parent);node=nodes.get(node.parent)}
    return result;
}
// Compare sanitized rendered nodes, not Markdown/TeX syntax. Math and
// images are atomic; matching table cells and formatted prose are recursive.
function historyDiffMark(node,kind){
    const mark=el('span',kind==='add'?'historyAdded':'historyRemoved');
    mark.append(node.cloneNode(true));return mark;
}
function historyDiffText(old,now,host){
    if(old===now){host.append(document.createTextNode(now));return false}
    const diff=window.Diff?.diffWordsWithSpace(old,now,{timeout:250});
    const items=diff||[{value:old,removed:true},{value:now,added:true}];
    for(const item of items)if(item.value)host.append(item.added||item.removed?historyDiffMark(document.createTextNode(item.value),item.added?'add':'remove'):document.createTextNode(item.value));
    return true;
}
// Align prose across inserted/deleted inline objects instead of replacing the
// whole paragraph when its number of child nodes changes. Keep math, links
// and formatting atomic; use word boundaries for Chinese as well as Latin.
const historyWordSegmenter=typeof Intl.Segmenter==='function'?new Intl.Segmenter('zh',{granularity:'word'}):null;
function historyDiffInline(a,b,host){
    function tokens(node){
        return [...node.childNodes].flatMap(n=>n.nodeType===3?
            (historyWordSegmenter?[...historyWordSegmenter.segment(n.data)].map(s=>s.segment):n.data.match(/\s+|[\p{L}\p{N}]+|[^\s]/gu)||[]):[n]);
    }
    const before=tokens(a),after=tokens(b);
    const diff=window.Diff?.diffArrays(before,after,{comparator:(x,y)=>typeof x==='string'?x===y:typeof y!=='string'&&x.isEqualNode(y),timeout:60});
    if(!diff)return false;
    const weight=tokens=>tokens.reduce((sum,token)=>sum+(typeof token==='string'?(token.match(/[\p{L}\p{N}]/gu)||[]).length:token.nodeType===1?4:0),0);
    const shared=diff.reduce((sum,chunk)=>sum+(!chunk.added&&!chunk.removed?weight(chunk.value):0),0);
    if(shared<2||shared<Math.min(weight(before),weight(after))*.2)return false;
    const next=b.cloneNode(false);
    for(const chunk of diff){
        const kind=chunk.added?'add':chunk.removed?'remove':null;
        let value='';
        const flush=()=>{if(value){const node=document.createTextNode(value);next.append(kind?historyDiffMark(node,kind):node);value=''}};
        for(const token of chunk.value){
            if(typeof token==='string'){value+=token;continue}
            flush();const node=token.cloneNode(true);
            if(kind&&node.nodeType===1)node.classList.add(kind==='add'?'historyAdded':'historyRemoved');
            next.append(node);
        }
        flush();
    }
    host.append(next);return true;
}
// Preserve the row layout and keep each changed subfigure selectable in its
// own old/new container. A replaced slot occupies the same column as before.
function historyDiffFigureRows(a,b,host){
    const next=b.cloneNode(false),after=[...b.children];let before=[...a.children];
    const identity=row=>JSON.stringify([...row.children].map(image=>image.dataset.subfigure));
    // Compare images in current rows when only their row boundaries changed.
    const oldImages=before.flatMap(row=>[...row.children]),newImages=after.flatMap(row=>[...row.children]);
    if(oldImages.length===newImages.length&&oldImages.every((img,i)=>img.dataset.subfigure===newImages[i].dataset.subfigure)){
        let offset=0;
        before=after.map(row=>{const copy=row.cloneNode(false);for(let i=0;i<row.children.length;i++)copy.append(oldImages[offset++].cloneNode(true));return copy});
    }
    const chunks=window.Diff?.diffArrays(before,after,{comparator:(x,y)=>identity(x)===identity(y),timeout:60})||[{removed:true,value:before},{added:true,value:after}];
    let i=0,j=0;
    const append=(row,kind)=>{const copy=row.cloneNode(true);copy.classList.add(kind);next.append(copy)};
    for(let k=0;k<chunks.length;){
        const c=chunks[k];
        if(!c.added&&!c.removed){for(let n=0;n<c.count;n++)historyDiffDOM(before[i++],after[j++],next);k++;continue}
        const old=[],now=[];
        while(k<chunks.length&&(chunks[k].added||chunks[k].removed)){
            const part=chunks[k++];for(const row of part.value)(part.removed?old:now).push(part.removed?before[i++]:after[j++]);
        }
        if(old.length===1&&now.length===1)historyDiffDOM(old[0],now[0],next);
        else{for(const row of old)append(row,'historyRemoved');for(const row of now)append(row,'historyAdded')}
    }
    host.append(next);return true;
}
function historyDiffDOM(a,b,host){
    if(a.isEqualNode(b)){host.append(b.cloneNode(true));return false}
    if(a.nodeType===3&&b.nodeType===3)return historyDiffText(a.textContent,b.textContent,host);
    if(a.nodeType===1&&b.nodeType===1){
        if(a.matches('.figureImageRows')&&b.matches('.figureImageRows'))return historyDiffFigureRows(a,b,host);
        if(a.matches('.historicalFigureImage')&&b.matches('.historicalFigureImage')){
            if(a.dataset.subfigure===b.dataset.subfigure&&a.firstElementChild.isEqualNode(b.firstElementChild)){
                const copy=b.cloneNode(true),old=a.querySelector('.subfigureCaption'),now=b.querySelector('.subfigureCaption');
                const before=old?.querySelector('.subfigureCaptionText'),after=now?.querySelector('.subfigureCaptionText');
                host.append(copy);
                if((before===after||before?.isEqualNode(after??null))&&!!old===!!now)return false;
                const line=copy.querySelector('.subfigureCaption')||old.cloneNode(true);
                if(!line.parentNode)copy.append(line);
                line.querySelector('.subfigureCaptionText')?.remove();
                if(!old||!now)line.classList.add(now?'historyAdded':'historyRemoved');
                if(!(before&&after&&historyDiffInline(before,after,line))){
                    if(before)line.append(historyDiffMark(before,'remove'));
                    if(after)line.append(historyDiffMark(after,'add'))
                }
                return true
            }
            const slot=el('div','historicalFigureDiffSlot');slot.style.width=b.style.width;
            for(const [image,kind] of [[a,'historyRemoved'],[b,'historyAdded']]){
                const copy=image.cloneNode(true);copy.style.width='100%';copy.classList.add(kind);slot.append(copy);
            }
            host.append(slot);return true;
        }
    }
    if(a.nodeType===1&&b.nodeType===1&&a.tagName===b.tagName&&!a.matches('.historicalMath,.historicalRef,img,svg,pre')&&
        a.getAttributeNames().every(k=>a.getAttribute(k)===b.getAttribute(k))&&a.attributes.length===b.attributes.length){
        if(a.matches('p,h1,h2,h3,h4,h5,h6')){if(historyDiffInline(a,b,host))return true}
        else if(a.childNodes.length===b.childNodes.length){
            const next=b.cloneNode(false);let changed=false;
            for(let i=0;i<a.childNodes.length;i++)changed=historyDiffDOM(a.childNodes[i],b.childNodes[i],next)||changed;
            host.append(next);return changed;
        }
    }
    // Do not place spans directly inside table rows or lists.
    for(const [node,kind] of [[a,'remove'],[b,'add']]){
        if(node.nodeType===1){const copy=node.cloneNode(true);copy.classList.add(kind==='add'?'historyAdded':'historyRemoved');host.append(copy)}
        else host.append(historyDiffMark(node,kind));
    }
    return true;
}
function historyRenderedPart(p,imageLookup=null){
    const host=el('div','historyRenderedPart');
    const markdown=(raw,target)=>historyMarkdown(raw,target,imageLookup);
    if(p.kind==='text')markdown(p.raw,host);
    else{
        const box=el('section','historicalObject');box.append(el('div','small',({equation:'公式',figure:'图',table:'表'}[p.kind]||'')));
        if(p.kind==='equation'){const m=el('div','mathscroll historicalMath');m.dataset.imageTex=p.body.trim();math(m,p.body.trim(),true);box.append(m)}
        else if(p.kind==='figure'){
            const [caption,...rest]=p.body.split('\n'),rows=figureImageRows(rest.join('\n'));
            if(rows){
                const images=el('div','figureImageRows'),count=rows.flat().length;let index=0;
                for(const marks of rows){
                    const row=el('div','figureImageRow'+(!marks.length?' figureEmptyRow':''));
                    const widths=figureRowWidths(marks.map(mark=>figureWidth([...mark.matchAll(figureImagePattern())][0][3])));
                    figureRowGapStyle(row,marks.length);
                    for(const mark of marks){
                        const m=[...mark.matchAll(figureImagePattern())][0],wrap=el('div','historicalFigureImage'),img=el('img');
                        wrap.dataset.subfigure=figureImageId(m[3],p.id,index);wrap.style.width=figureRowWidthStyle(widths[row.children.length]);
                        prepareLazyImage(img,m[2]);const src=imageLookup?imageLookup(m[2]):nativeImageURL(m[2]);if(imageLookup)img.dataset.conflictAsset=m[2];if(src)img.src=src;img.alt=m[1];wrap.append(img);
                        const value=subfigureCaption(m[3]);if(count>1||value!==null)wrap.append(subfigureCaptionLine(index,value));
                        index++;row.append(wrap)
                    }
                    images.append(row)
                }
                box.append(images);markdown(caption,box)
            }else markdown(p.body,box)
        }else if(p.kind!=='table'||!renderAcademicTable(p.body,box,markdown))markdown(p.body,box);
        host.append(box);
    }
    return host;
}
function historicalImageVersion(node,id){
    if(!id)return node;
    for(const img of node.querySelectorAll('img')){
        const src=assetSource(img);
        if(src.startsWith('/assets/'))img.src=appURL(src+(src.includes('?')?'&':'?')+'history='+encodeURIComponent(id));
    }
    return node;
}
function viewportDiffGroup(part,index){
    const group=el('div','viewportDiffPart');group._viewportPart=part;group._viewportIndex=index;group.dataset.historyAfter=part.raw;return group
}
// Presentation-only changes are not reviewable content. Keep original source
// and offsets for rendering, copying, history, and rejection.
function historyPartContent(p){
    if(p.kind==='table')return tableContentSignature(p);
    if(p.kind!=='figure')return p.raw;
    const [caption,...rest]=p.body.split('\n'),rows=figureImageRows(rest.join('\n'));
    if(!rows)return p.raw;
    const images=rows.flat().map(mark=>{
        const [,alt,url,title='']=[...mark.matchAll(figureImagePattern())][0];
        return [alt,url,title.replace(/(?:^|\s)wb-width:\d+(?:\.\d+)?(?=\s|$)/g,'').trim()];
    });
    return JSON.stringify([p.kind,p.id,p.flags||'',caption,images])
}
function historyLineLayoutEqual(a,b){
    const gaps=s=>{
        const whitespace=new Map();let text='',end=0;
        s=s.replace(/<br\s*\/?\s*>/gi,'\n');
        for(const m of s.matchAll(/\s+/g)){text+=s.slice(end,m.index);whitespace.set(text.length,m[0]);end=m.index+m[0].length}
        return {text:text+s.slice(end),whitespace};
    };
    const x=gaps(a),y=gaps(b);
    return x.text===y.text&&[...new Set([...x.whitespace.keys(),...y.whitespace.keys()])].every(i=>{
        const old=x.whitespace.get(i)||'',now=y.whitespace.get(i)||'';
        return old===now||/[\r\n]/.test(old+now);
    })
}
function historyLayoutPairs(before,after){
    const pairs=historyPartPairs(before,after);
    for(let i=0;i<pairs.length;){
        const p=pairs[i];
        if(p.a&&p.b&&historyPartContent(p.a)===historyPartContent(p.b)){p.layoutOnly=true;i++;continue}
        const text=q=>(!q.a||q.a.kind==='text')&&(!q.b||q.b.kind==='text');
        if(!text(p)){i++;continue}
        let j=i+1;
        while(j<pairs.length&&text(pairs[j])&&!(pairs[j].a&&pairs[j].b&&pairs[j].a.raw===pairs[j].b.raw))j++;
        const run=pairs.slice(i,j);
        if(historyLineLayoutEqual(run.filter(q=>q.a).map(q=>q.a.raw).join('\n\n'),run.filter(q=>q.b).map(q=>q.b.raw).join('\n\n')))for(const q of run)q.layoutOnly=true;
        i=j;
    }
    return pairs
}
// One alignment for visual Diff and coarse review/navigation units.
function historyPartPairs(before,after,identity=p=>p.kind==='text'?'text:'+p.raw:p.kind+':'+p.id){
    const result=[],chunks=window.Diff?.diffArrays(before,after,{comparator:(a,b)=>identity(a)===identity(b),timeout:250})||[{removed:true,value:before},{added:true,value:after}];
    let i=0,j=0;
    for(let k=0;k<chunks.length;){
        const c=chunks[k];
        if(!c.added&&!c.removed){for(let n=0;n<c.count;n++)result.push({a:before[i],b:after[j],i:i++,j:j++});k++;continue}
        const a=[],b=[];
        while(k<chunks.length&&(chunks[k].added||chunks[k].removed)){
            const part=chunks[k++];if(part.removed){for(const p of part.value)a.push({p,i:i++})}else{for(const p of part.value)b.push({p,j:j++})}
        }
        let boundaryI=a[0]?.i??i,boundaryJ=b[0]?.j??j;
        while(a.length||b.length){
            if(a[0]?.p.kind==='text'&&b[0]?.p.kind==='text'){
                const x=a.shift(),y=b.shift();result.push({a:x.p,b:y.p,i:x.i,j:y.j});boundaryI=x.i+1;boundaryJ=y.j+1;
            }else if(a.length){const x=a.shift();result.push({a:x.p,b:null,i:x.i,j:boundaryJ});boundaryI=x.i+1}
            else{const y=b.shift();result.push({a:null,b:y.p,i:boundaryI,j:y.j});boundaryJ=y.j+1}
        }
    }
    return result
}
function historyDiffBody(old,now,host,previous=null,moved=new Set()){
    const iterator=historyDiffBodySteps(old,now,host,previous,moved);
    let next;do{next=iterator.next()}while(!next.done);return next.value
}
function* historyDiffBodySteps(old,now,host,previous=null,moved=new Set()){
    const placementKey=raw=>moved.size?[...new Set([...String(raw||'').matchAll(refPattern())].filter(m=>(m[1]==='embed'||m[1]==='endembed')&&moved.has(m[2])).map(m=>m[2]))].sort():[];
    const signature=JSON.stringify([old||'',now||'',placementKey(old),placementKey(now),host._historyOldId,host._historyNewId]);
    const groups=previous&&previous.className===host.className?[...previous.querySelectorAll(':scope > .viewportDiffPart')]:[];
    host._historyBodySignature=signature;
    if(groups.length&&previous._historyBodySignature===signature&&previous._historyBodyChanged!==undefined){
        host.append(...groups);return host._historyBodyChanged=previous._historyBodyChanged;
    }
    // Reuse only identical old/new pairs, including removed parts and duplicate
    // paragraphs. Their current-version index may have changed after insertion.
    const reusable=new Map();
    for(const group of groups){
        const key=group._historyPair;if(!reusable.has(key))reusable.set(key,[]);
        reusable.get(key).push(group);
    }
    const after=visualParts(now||'');
    const indexes=new Map(after.map((part,index)=>[part,index]));
    let changed=false;
    function render(part,side){
        const node=historyRenderedPart(part);
        for(const marker of node.querySelectorAll('.historicalAnnotation,.historicalAnnotationEnd'))if(moved.has(marker.dataset.noteId))marker.dataset.historySide=side;
        return node;
    }
    function pair(a,b,layoutOnly=false){
        const oldPlacements=placementKey(a?.raw),newPlacements=placementKey(b?.raw),movedHere=oldPlacements.length||newPlacements.length;
        if(layoutOnly&&!movedHere){if(!b)return;a=b}
        const key=JSON.stringify([a?.raw??null,b?.raw??null,oldPlacements,newPlacements,host._historyOldId,host._historyNewId]),index=b?indexes.get(b):-1;
        let group=reusable.get(key)?.shift();
        if(group){group._viewportPart=b||a;group._viewportIndex=index;host.append(group);changed=group._historyChanged||changed;return}
        group=viewportDiffGroup(b||a,index);group.classList.toggle('historyDeletedPart',!b);group._historyPair=key;group._historyChanged=!a||!b||a.raw!==b.raw||!!movedHere;group.dataset.historyBefore=a?.raw||'';group.dataset.historyAfter=b?.raw||'';host.append(group);
        changed=group._historyChanged||changed;
        if(!a||!b){const node=historicalImageVersion(render(a||b,a?'old':'new'),a?host._historyOldId:host._historyNewId);node.classList.add(a?'historyRemoved':'historyAdded');group.append(node);return}
        if(a.raw===b.raw&&!movedHere){group.append(historicalImageVersion(historyRenderedPart(b),host._historyNewId));return}
        if(historyAcademicTableDiff(a,b,group)){historicalImageVersion(group,host._historyNewId);return}
        const x=render(a,'old'),y=render(b,'new');
        if(a.kind===b.kind&&a.kind!=='equation'){historyDiffDOM(x,y,group);if(b.kind==='text')group._viewportBaselineNode=y}
        else{ x.classList.add('historyRemoved');y.classList.add('historyAdded');group.append(x,y)}
        for(const img of group.querySelectorAll('img')){
            const version=img.closest('.historyRemoved')?host._historyOldId:host._historyNewId;
            const src=assetSource(img);if(version&&src.startsWith('/assets/'))img.src=appURL(src+(src.includes('?')?'&':'?')+'history='+encodeURIComponent(version));
        }
    }
    if((old||'')===(now||'')){
        for(const part of after){pair(part,part);yield}return host._historyBodyChanged=changed;
    }
    const before=visualParts(old||'');
    for(const {a,b,layoutOnly} of historyLayoutPairs(before,after)){pair(a,b,layoutOnly);yield}
    return host._historyBodyChanged=changed;
}
function historyPageNotes(doc,nodes,pageId){
    const ids=new Set(nodes.flatMap(n=>[n.id,...objectIds(n)])),embedded=new Set(nodes.flatMap(n=>[...n.body.matchAll(refPattern())].filter(m=>m[1]==='embed').map(m=>m[2])));
    if(pageId===DOCUMENT_ROOT)ids.add(DOCUMENT_ROOT);
    const hidden=deletedTargets(doc);
    return activeAnnotations(doc).filter(n=>!ids.has(n.id)&&(embedded.has(n.id)||objectNoteBindings(n).some(b=>ids.has(b.targetId))||freeNotePlacements(n).some(p=>ids.has(p.pageId)))).map(n=>visibleHistoryNode(n,hidden));
}
// Compare anchor boundaries in prose with the annotation tokens removed. An
// insertion/deletion before a boundary shifts its offset, not its placement.
function historyAnnotationPlacements(nodes){
    const texts=new Map(),anchors=new Map();
    for(const n of nodes){
        let text='',last=0;
        for(const m of n.body.matchAll(refPattern())){
            if(m[1]!=='embed'&&m[1]!=='endembed')continue;
            text+=n.body.slice(last,m.index);last=m.index+m[0].length;
            if(!anchors.has(m[2]))anchors.set(m[2],{});
            anchors.get(m[2])[m[1]]={owner:n.id,offset:text.length};
        }
        texts.set(n.id,text+n.body.slice(last));
    }
    return {texts,anchors};
}
function historyMovedAnnotations(oldNotes,newNotes,oldNodes,newNodes,alignments=new Map()){
    const before=historyAnnotationPlacements(oldNodes),after=historyAnnotationPlacements(newNodes);
    function sameBoundary(a,b){
        if(!a||!b)return a===b;
        if(a.owner!==b.owner)return false;
        const x=before.texts.get(a.owner),y=after.texts.get(b.owner);
        if(x===y)return a.offset===b.offset;
        let cached=alignments.get(a.owner);
        if(!cached||cached.before!==x||cached.after!==y){
            const diff=window.Diff?.diffChars(x,y,{timeout:60}),spans=[];
            let i=0,j=0;
            if(diff)for(let k=0;k<diff.length;){
                const startI=i,startJ=j,c=diff[k];
                if(!c.added&&!c.removed){i+=c.value.length;j+=c.value.length;k++;spans.push({startI,startJ,i,j,equal:true});continue}
                while(k<diff.length&&(diff[k].added||diff[k].removed)){const d=diff[k++];if(d.added)j+=d.value.length;else i+=d.value.length}
                spans.push({startI,startJ,i,j,equal:false});
            }
            cached={before:x,after:y,spans:diff?spans:null};
            alignments.set(a.owner,cached);
        }
        const spans=cached.spans;
        return !spans||spans.some(s=>a.offset>=s.startI&&a.offset<=s.i&&b.offset>=s.startJ&&b.offset<=s.j&&(!s.equal||a.offset-s.startI===b.offset-s.startJ));
    }
    const placement=(note,index)=>{
        const anchor=index.anchors.get(note.id);
        if(anchor?.embed)return {kind:'text',...anchor};
        const object=objectNoteBindings(note)[0];if(object)return {kind:'object',target:object.targetId};
        const free=freeNotePlacements(note)[0];return free?{kind:'free',page:free.pageId,x:free.x,y:free.y}:null;
    };
    const oldById=new Map(oldNotes.map(n=>[n.id,n])),moved=new Set();
    for(const n of newNotes){
        const old=oldById.get(n.id);if(!old)continue;
        const a=placement(old,before),b=placement(n,after);
        const same=a?.kind==='text'&&b?.kind==='text'?sameBoundary(a.embed,b.embed)&&sameBoundary(a.endembed,b.endembed):syncEqual(a,b);
        if(!same)moved.add(n.id);
    }
    return moved;
}
// Keep rendered content, not entire panes (which retain toolbar listeners,
// reading state and snapshots). History-to-live keys deliberately omit the
// live revision: updates replace the contents of the same cached host.
const HISTORY_RENDER_LIMIT=10;
const historyRenderCache=new Map();
function historyRenderKey(h){
    const pi=historyPaneIndex(h);
    return JSON.stringify([currentWorkspace?.id,'diff',pi,panes[pi]?.id,h.entry.id,h.comparison?['history',h.comparison.entry?.id??null]:['live']]);
}
function historyRenderHost(h){
    const key=historyRenderKey(h);
    let host=historyRenderCache.get(key);
    if(!host){
        host=el('div','historyPageDiff');
        for(const type of ['click','keydown'])host.addEventListener(type,e=>{
            if(e.target.closest('.historicalAnnotation'))host._finishHistoryLoading?.();
            const ref=e.target.closest('[data-history-ref]');
            if(ref&&(type==='click'||e.key==='Enter')){e.preventDefault();e.stopPropagation();jump(ref.dataset.historyRef,e.shiftKey||e.ctrlKey||e.metaKey)}
        },true);
        function imagePreview(target){
            const img=target.closest('img[src]');
            if(img&&assetSource(img).startsWith('/assets/'))return ()=>showImagePreview(img.getAttribute('src'),img.alt)
        }
        host.addEventListener('dblclick',e=>{
            const preview=imagePreview(e.target);
            if(preview){e.preventDefault();e.stopPropagation();preview()}
        });
        context(host,e=>{
            const ref=e.target.closest('[data-history-ref]'),target=ref&&navigationReference(ref.dataset.historyRef);
            if(target&&!historicalSelection(host))return refMenu(target);
            const items=historicalClipboardMenu(host.closest('.historyPreview')||host),preview=imagePreview(e.target);
            if(preview)items.unshift(['查看原图',preview]);
            return items
        },null,true)
    }
    historyRenderCache.delete(key);historyRenderCache.set(key,host);
    while(historyRenderCache.size>HISTORY_RENDER_LIMIT)historyRenderCache.delete(historyRenderCache.keys().next().value);
    return host;
}
function detachHistoryRender(retained=new Set()){
    for(const pane of paneBox.children){if(retained.has(pane))continue;
        const host=pane.querySelector(':scope > .historyPreview > .historyPageDiff');host?._cancelHistoryLoading?.();host?.remove();
    }
}
function renderHistoryDiff(host,h,pane=host.closest('.pane')){
    host.classList.toggle('historyAdditionsOnly',h.mode==='additions');
    if(h.comparison&&host._diffSignature!==undefined)return;
    const id=panes[historyPaneIndex(h)]?.id,oldDoc=h.comparison?h.comparison.doc:h.past,newDoc=historyTargetDoc(h);
    const oldNodes=historyPageNodes(oldDoc,id),newNodes=historyPageNodes(newDoc,id);
    const oldNotes=historyPageNotes(oldDoc,oldNodes,id),newNotes=historyPageNotes(newDoc,newNodes,id);
    const signature=JSON.stringify([id,oldNodes,newNodes,oldNotes,newNotes,oldDoc.title,newDoc.title]);
    if(host._diffSignature===signature)return;
    host._cancelHistoryLoading?.();
    const moved=historyMovedAnnotations(oldNotes,newNotes,oldNodes,newNodes);
    const previousSections=new Map([...host.querySelectorAll(':scope > .historyDiffSection')].map(s=>[s._historySectionKey,s]));
    host._diffSignature=signature;host.replaceChildren();
    if(!id){host.append(el('p','muted','请选择要比较的章节或批注。'));return}
    const basis=h.comparison?(h.comparison.entry?.id.slice(0,8)||'初始空版本')+' → '+h.entry.id.slice(0,8)+' · 行号以选中版本为准':'历史版本 → 当前版本 · 行号以当前版本为准';
    if(id!==DOCUMENT_ROOT)host.append(el('p','small','当前章节：'+((newDoc.blocks.some(n=>n.id===id)||oldDoc.blocks.some(n=>n.id===id)?blockLabel((newNodes[0]||oldNodes[0])?.body||''):newNodes[0]?.title||oldNodes[0]?.title)||id)+' · '+basis));
    let changes=false;
    if(id===DOCUMENT_ROOT){const root=el('section','historyDiffSection documentTitleHistory'),heading=el('h3','historyDiffHeading documentTitleHeading');root._viewportOwner=DOCUMENT_ROOT;root._historySectionKey=DOCUMENT_ROOT;changes=historyDiffText(documentTitle(oldDoc),documentTitle(newDoc),heading);root.append(heading);for(const [key,label] of Object.entries(COVER_LABELS)){if(!Object.hasOwn(oldDoc.cover||{},key)&&!Object.hasOwn(newDoc.cover||{},key))continue;const row=el('div','coverHistoryField'),value=el('span','coverHistoryValue');row.dataset.coverKey=key;row.append(el('span','coverFieldLabel',label),value);changes=historyDiffText(oldDoc.cover?.[key]??'',newDoc.cover?.[key]??'',value)||changes;root.append(row)}host.append(root)}
    const noteSections=new Map();
    function* sections(oldList,newList,notes=false){
        const before=new Map(oldList.map(n=>[n.id,n])),after=new Map(newList.map(n=>[n.id,n]));
        for(const key of new Set([...after.keys(),...before.keys()])){
            const old=before.get(key),now=after.get(key),split=notes&&moved.has(key);
            for(const [a,b] of split?[[old,null],[null,now]]:[[old,now]]){
            const section=el('section','historyDiffSection'),title=el('h3','historyDiffHeading');
            const side=!b?'old':!a?'new':'both',sectionKey=JSON.stringify([key,notes?side:'page']);
            const isNote=notes||oldDoc.blocks.some(n=>n.id===key)||newDoc.blocks.some(n=>n.id===key);
            section._viewportOwner=key;section._viewportNote=notes;section._diffTitle=isNote?'':b?.title||'';section._historySectionKey=sectionKey;
            section._historyOldId=h.comparison?h.comparison.entry?.id:h.entry?.id;section._historyNewId=h.comparison?h.entry?.id:null;
            if(!isNote){const source=b?newDoc:oldDoc;context(title,()=>historicalSectionMenu(b||a,source),null,true)}
            if(!notes){let depth=0,parent=(b||a).parent;const seen=new Set();while(parent&&parent!==id&&!seen.has(parent)){seen.add(parent);parent=(after.get(parent)||before.get(parent))?.parent;depth++}section.style.marginInlineStart=Math.min(3,id===DOCUMENT_ROOT?depth:key===id?0:depth+1)*10+'px'}
            host.append(section);
            if(!a||!b){section.classList.add(a?'historyRemoved':'historyAdded');if(!isNote){title.textContent=(b||a).title||'未命名';section.append(title);}yield* historyDiffBodySteps(a?.body||'',b?.body||'',section,previousSections.get(sectionKey),notes?undefined:moved);changes=true}
            else{
                if(!isNote){const changed=numberingDescription(a)!==numberingDescription(b);const text=n=>(n.title||'')+(changed?'（'+numberingDescription(n)+'）':'');changes=historyDiffText(text(a),text(b),title)||changes;section.append(title);}
                changes=(yield* historyDiffBodySteps(a.body,b.body,section,previousSections.get(sectionKey),notes?undefined:moved))||changes;
            }
            if(notes){if(!noteSections.has(key))noteSections.set(key,[]);noteSections.get(key).push({section,side,a,b})}
            yield;
            }
        }
    }
    function* renderSections(){
    yield* sections(oldNodes,newNodes);
    if(oldNotes.length||newNotes.length){host.append(el('h3','historyDiffHeading historyNotesHeading','本页批注'));yield* sections(oldNotes,newNotes,true)}
    const pageSections=[...host.querySelectorAll(':scope > .historyDiffSection')].filter(s=>!s._viewportNote);
    const sideOf=e=>e.dataset.historySide||(e.closest('.historyRemoved')?'old':e.closest('.historyAdded')?'new':'both');
    const onSide=(items,side)=>items.find(e=>sideOf(e)===side)||items.find(e=>sideOf(e)==='both');
    const locateInDiff=(note,nodes,side)=>{
        if(!note)return null;
        const marker=onSide(pageSections.flatMap(s=>[...s.querySelectorAll('.historicalAnnotation')]).filter(e=>e.dataset.noteId===note.id),side);
        if(marker)return {target:marker};
        for(const binding of objectNoteBindings(note)){
            const owner=nodes.find(n=>n.id===binding.targetId||objectIds(n).includes(binding.targetId));
            const s=pageSections.find(s=>s._viewportOwner===owner?.id);if(!s)continue;
            if(owner.id===binding.targetId)return {target:s.querySelector('.historyDiffHeading')||s};
            const part=[...s.querySelectorAll(':scope > .viewportDiffPart')].find(g=>{
                const raw=side==='old'?g.dataset.historyBefore:g.dataset.historyAfter;
                return raw&&objectIds({body:raw}).includes(binding.targetId);
            });
            if(part)return {target:onSide([...part.querySelectorAll('.historicalFigureImage')].filter(e=>e.dataset.subfigure===binding.targetId),side)||onSide([...part.querySelectorAll('.historicalObject')],side)||part};
        }
        const page=freeNotePlacements(note).find(p=>p.pageId===id||nodes.some(n=>n.id===p.pageId));
        const s=pageSections.find(s=>s._viewportOwner===page?.pageId);
        return s?{target:s.querySelector('.historyDiffHeading')||s,pageId:page.pageId}:null;
    };
    for(const [key,records] of noteSections)for(const {section,a,b} of records){
        const current=locateInDiff(b,newNodes,'new');
        const previous=locateInDiff(a,oldNodes,'old');
        const destination=current||previous;
        const liveNote=!h.comparison&&b;
        if(current?.pageId&&liveNote){
            const place=annotationLocations(liveNote).find(p=>p.kind==='free'&&p.owner===current.pageId);
            if(place){
                section.prepend(btn('定位批注',()=>{
                    const live=livePaneIndex();
                    if(live>=0)switchPane(live);
                    jumpAnnotation(key,place)
                },'historyAnnotationJump annotationLocation'));
                continue
            }
        }
        if(destination)section.prepend(btn(destination.pageId===DOCUMENT_ROOT?'定位全文标题':destination.pageId?'定位所在章节':'定位批注',()=>highlightNetworkTarget(destination.target),'historyAnnotationJump annotationLocation'));
    }
    // Connect the compact marker to the rendered diff of the same note,
    // including a note whose text changed while its placement stayed put.
    for(const marker of host.querySelectorAll('.historicalAnnotation')){
        const records=noteSections.get(marker.dataset.noteId),side=sideOf(marker);
        const section=(records?.find(r=>r.side===side)||records?.find(r=>r.side==='both')||records?.[0])?.section;if(!section)continue;
        const anchorChanged=[...host.querySelectorAll('.historicalAnnotationEnd')].some(e=>e.dataset.noteId===marker.dataset.noteId&&e.closest('.historyAdded,.historyRemoved'));
        const modified=anchorChanged||section.matches('.historyAdded,.historyRemoved')||!!section.querySelector('.historyAdded,.historyRemoved');
        marker.classList.toggle('historicalAnnotationChanged',modified);
        marker.title=modified?'查看批注差异（有修改）':'查看批注差异';
        marker.setAttribute('aria-label',marker.title);marker.setAttribute('role','button');marker.tabIndex=0;
        const open=()=>{
            const d=showDialog('批注差异',{floating:true,anchorRect:()=>marker.isConnected?marker.getBoundingClientRect():null}),preview=el('div','historyPreview historyPageDiff historyNotePreview');
            preview.classList.toggle('historyAdditionsOnly',h.mode==='additions');
            const copy=section.cloneNode(true);
            copy.querySelector('.historyAnnotationJump')?.remove();
            for(const nested of copy.querySelectorAll('.historicalAnnotation')){nested.removeAttribute('role');nested.removeAttribute('tabindex');nested.title='批注';nested.setAttribute('aria-label','批注')}
            if(!modified)preview.append(el('p','small muted','批注内容无变化'));
            preview.append(copy);d.append(preview);refreshFloatingTools();
        };
        marker.onclick=open;marker.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();e.stopPropagation();open()}};
    }
    if(!changes)host.prepend(el('p','muted','当前页面内容一致'));
    }
    const iterator=renderSections(),nodes=[...oldNodes,...newNodes,...oldNotes,...newNotes];
    const estimated=nodes.reduce((sum,n)=>sum+visualParts(n.body).length+1,0);
    if(!pane||estimated<=100&&nodes.length<=14){for(const ignored of iterator){}return}
    let job=null,tail=null,rendered=0;
    const cleanup=()=>{if(job)job.cancelled=true;job=null;tail?.remove();tail=null;delete host._finishHistoryLoading;delete host._cancelHistoryLoading};
    const batch=(all=false)=>{
        tail?.remove();const start=performance.now();let count=0;
        do{
            if(iterator.next().done){cleanup();if(host.isConnected){refreshHistoricalAnnotationRanges();updateHistoryReviewToolbar(pane,h);scheduleViewportLines()}return true}
            rendered++;count++;
        }while(all||count<8&&performance.now()-start<7);
        if(!tail)tail=chapterPlaceholder(0);
        tail.style.minHeight=Math.min(12000,Math.max(38,(estimated/2-rendered)*90))+'px';host.append(tail);return false
    };
    if(batch())return;
    host._finishHistoryLoading=()=>batch(true);
    host._cancelHistoryLoading=()=>{cleanup();host._diffSignature=undefined};
    job=chapterWork(pane,tail,()=>batch());
}
// Live comparisons follow a writing pause, not each keystroke or save.
const HISTORY_DIFF_IDLE_MS=2200;
let historyDiffTimer=null;
function cancelHistoryDiffRefresh(){clearTimeout(historyDiffTimer);historyDiffTimer=null}
function refreshHistoryDiff(){
    cancelHistoryDiffRefresh();
    const pending=panes.flatMap((p,pi)=>{const h=p.history,host=paneBox.children[pi]?.querySelector('.historyPageDiff');return h&&host&&!h.comparison?[{p,h,host,id:p.id}]:[]});
    if(!pending.length)return;
    const run=()=>{
        if(editorComposing){historyDiffTimer=setTimeout(run,HISTORY_DIFF_IDLE_MS);return}
        historyDiffTimer=null;
        for(const {p,h,host,id} of pending){if(!host.isConnected||!panes.includes(p)||p.history!==h||p.id!==id)continue;
            const pane=host.closest('.pane'),scroll=pane.scrollTop;
            renderHistoryDiff(host,h);updateHistoryReviewToolbar(pane,h);pane.scrollTop=scroll;
        }
        refreshHistoricalAnnotationRanges();scheduleViewportLines();
    };
    historyDiffTimer=setTimeout(run,HISTORY_DIFF_IDLE_MS);
    scheduleViewportLines();
}
// Mirror only the new side of the rendered diff, without inserting markup
// into editable prose (which would affect selection, clipboard and saving).
function historyLiveRuns(root,ignoreNotes=false){
    const runs=[],removed=[];let text='';
    function walk(node,added=false){
        if(node.nodeType===Node.TEXT_NODE){
            if(!node.data)return;
            runs.push({node,start:text.length,end:text.length+node.data.length,added});text+=node.data;return;
        }
        if(node.nodeType!==Node.ELEMENT_NODE)return;
        if(node.matches('.historyRemoved')){
            removed.push({node,offset:text.length});return
        }
        if(node.matches('.objectNoteMarkers,[hidden]')||ignoreNotes&&node.matches('.inlineAnnotation,.annotationEnd,.historicalAnnotation,.historicalAnnotationEnd'))return;
        added=added||node.classList.contains('historyAdded');
        if(node.matches('.inlineMathAtom,.historicalMath,.visualRef,.historicalRef,math-field,img,br')){
            const tex=node.matches('.inlineMathAtom')?node.querySelector('math-field')?.dataset.tex:node.dataset.tex;
            const key=tex!==undefined?'math:'+tex:node.matches('img')?'image:'+node.getAttribute('src'):null;
            runs.push({node,start:text.length,end:text.length+1,added,atomic:true,key});text+=node.matches('br')?'\n':'\ufffc';return;
        }
        for(const child of node.childNodes)walk(child,added);
    }
    walk(root,!!root.closest('.historyAdded'));return {text,runs,removed};
}
// A native editing host may contain several serialized paragraphs.
function liveCardParts(card){
    const part=card._part;
    if(!part)return [];
    if(part.kind!=='text')return [part];
    if(card._normalizedRaw!==part.raw){
        card._normalizedRaw=part.raw;card._normalizedParts=visualParts(part.raw);
    }
    return card._normalizedParts;
}
const historyMirrorParts=new WeakMap();
const historyMirrorRuns=new WeakMap();
function historyLiveTokens(layout){
    if(!layout.tokens){layout.tokens=layout.text.split('');for(const run of layout.runs)if(run.key!==null&&run.key!==undefined)layout.tokens[run.start]=run.key}
    return layout.tokens;
}
function mirrorHistoryAdditions(){
    const pi=panes.findIndex(p=>p.history&&!p.history.comparison),li=livePaneIndex();
    const left=paneBox.children[li],host=paneBox.children[pi]?.querySelector('.historyPageDiff');
    for(const node of paneBox.querySelectorAll('.historyLiveAdded'))node.classList.remove('historyLiveAdded');
    const registry=window.CSS?.highlights;
    registry?.delete('paper-history-added');
    const history=panes[pi]?.history;
    // Only a comparison against the live document can mirror onto its live peer.
    if(!left||!host||!history||history.comparison)return;
    const pending=historyDiffTimer!==null;
    const sections=new Map([...host.querySelectorAll('.historyDiffSection')].map(s=>[s._viewportOwner,s]));
    const ranges=[];
    for(const doc of left.querySelectorAll('.visualDocument')){
        const section=sections.get(doc._owner);if(!section)continue;
        const heading=[...left.querySelectorAll('.editableHeading')].find(h=>h.dataset.bindObject===doc._owner);
        const title=heading?.querySelector('.editableTitle'),diffTitle=section?.querySelector('.historyDiffHeading');
        if(title&&(pending&&title.value!==section?._diffTitle||title.value===section?._diffTitle&&(section.matches('.historyAdded')||diffTitle?.querySelector('.historyAdded'))))title.classList.add('historyLiveAdded');
        const cards=[...doc.querySelector(':scope > .visualBody').children];
        const groups=[...(section?.querySelectorAll(':scope > .viewportDiffPart')||[])].filter(g=>g._viewportIndex>=0);
        const byIndex=new Map(groups.map(g=>[g._viewportIndex,g]));
        const byId=new Map(groups.filter(g=>g._viewportPart?.id).map(g=>[g._viewportPart.id,g]));
        let index=0;
        for(const card of cards){
            const part=card._part;if(!part)continue;
            const normalized=liveCardParts(card);
            let matched=normalized.map((_,i)=>byIndex.get(index+i));index+=normalized.length;
            const exact=matched.every((g,i)=>g?._viewportPart?.raw===normalized[i].raw);
            if(!exact){
                if(!pending)continue;
                const previous=historyMirrorParts.get(part);
                matched=previous?.every(g=>g.parentElement===section)?previous:part.id?[byId.get(part.id)].filter(Boolean):[];
            }
            matched=matched.filter(g=>g?._viewportPart.kind===part.kind);
            if(matched.length)historyMirrorParts.set(part,matched);
            const marked=matched.some(g=>g.closest('.historyAdded')||g.querySelector('.historyAdded'));
            const edited=pending&&(matched.length!==normalized.length||matched.some((g,i)=>g._viewportPart.raw!==normalized[i].raw));
            if(!marked&&!edited)continue;
            if(part.kind!=='text'){card.classList.add('historyLiveAdded');continue}
            const area=card.querySelector('.richText');if(!area)continue;
            const source={text:'',runs:[]};
            for(const group of matched){
                let layout=historyMirrorRuns.get(group);
                if(!layout){layout=historyLiveRuns(group);historyMirrorRuns.set(group,layout)}
                const offset=source.text.length;source.text+=layout.text;
                source.runs.push(...layout.runs.map(r=>({...r,start:r.start+offset,end:r.end+offset})));
            }
            const target=historyLiveRuns(area);
            const paint=(start,end,atomic=true)=>{
                for(const dest of target.runs){
                    if(dest.end<=start||dest.start>=end)continue;
                    if(dest.atomic){if(atomic)dest.node.classList.add('historyLiveAdded');continue}
                    const range=document.createRange();range.setStart(dest.node,Math.max(start,dest.start)-dest.start);range.setEnd(dest.node,Math.min(end,dest.end)-dest.start);ranges.push(range);
                }
            };
            // Before the debounced comparison, project the last result onto
            // the edited prose and provisionally mark every insertion. Math
            // atoms carry their TeX identity so a changed formula is an edit
            // even though it occupies the same single visual position.
            const changes=edited?window.Diff?.diffArrays(historyLiveTokens(source),historyLiveTokens(target),{timeout:60}):
                source.text===target.text?[{value:source.text}]:window.Diff?.diffChars(source.text,target.text,{timeout:60});
            if(!changes){if(edited)paint(0,target.text.length);continue}
            let a=0,b=0;
            for(const change of changes){
                const len=change.value.length;
                if(change.added&&edited)paint(b,b+len);
                else if(!change.added&&!change.removed){
                    for(const run of source.runs){
                        if(!run.added||run.end<=a||run.start>=a+len)continue;
                        const start=b+Math.max(run.start,a)-a,end=b+Math.min(run.end,a+len)-a;
                        paint(start,end,run.atomic);
                    }
                }
                if(!change.added)a+=len;if(!change.removed)b+=len;
            }
        }
    }
    if(ranges.length&&registry&&window.Highlight){const highlight=new Highlight(...ranges);highlight.priority=-2;registry.set('paper-history-added',highlight)}
}
// View-only line coordinates. Count rendered prose rows and one row per
// atomic object, continuously within each displayed page. No document IDs or line
// positions are written back. Diff projects current-version row starts onto
// its rendered text, skipping removed runs (which may change its wrapping).
function viewportTextLayout(root,measure=true){
    const runs=[],lines=[];let text='';
    const range=document.createRange();
    const center=r=>(r.top+r.bottom)/2;
    function pushLine(offset,rect,fragment=0){
        if(!rect?.height)return;
        lines.push({offset,y:center(rect),fragment});
    }
    function walk(node){
        if(node.nodeType===Node.TEXT_NODE){
            const value=node.data;if(!value.length)return;
            const start=text.length;text+=value;
            const rectAt=i=>{range.setStart(node,i);range.setEnd(node,i+1);return range.getBoundingClientRect()};
            runs.push({start,end:text.length,rectAt});
            if(!measure||!value.trim())return;
            range.selectNodeContents(node);
            const rects=[...range.getClientRects()].filter(r=>r.width>.1&&r.height>0);
            for(const rect of rects){
                let lo=0,hi=value.length-1;
                if(rects.length>1)while(lo<hi){const mid=(lo+hi)>>1;if(center(rectAt(mid))<center(rect)-1)lo=mid+1;else hi=mid}
                pushLine(start+lo,rect);
            }
            return;
        }
        if(node.nodeType!==Node.ELEMENT_NODE||node.matches('.historyRemoved,[hidden],.objectNoteMarkers'))return;
        if(node.matches('.inlineMathAtom,.historicalMath,.visualRef,.historicalRef,math-field,img,br')){
            const start=text.length;text+=node.tagName==='BR'?'\n':'\ufffc';
            const rects=()=>{if(node.matches('.citationRef')){range.selectNodeContents(node);return range.getClientRects()}return node.getClientRects()};
            const rectAt=(_i,fragment=0)=>{const boxes=rects();return boxes[Math.min(fragment,boxes.length-1)]||node.getBoundingClientRect()};
            runs.push({start,end:text.length,rectAt});
            if(measure)[...rects()].forEach((rect,i)=>pushLine(start,rect,i));return
        }
        for(const child of node.childNodes)walk(child)
    }
    walk(root);
    lines.sort((a,b)=>a.y-b.y||a.offset-b.offset);
    const rows=[];
    for(const line of lines){const last=rows.at(-1);if(last&&Math.abs(last.y-line.y)<9){if(line.offset<last.offset)Object.assign(last,line)}else rows.push({...line})}
    if(measure&&!rows.length){const r=root.getBoundingClientRect();if(r.height)rows.push({offset:0,y:r.top+Math.min(r.height,parseFloat(getComputedStyle(root).lineHeight)||28)/2})}
    function yAt(offset,fragment=0){
        let lo=0,hi=runs.length;
        while(lo<hi){const mid=(lo+hi)>>1;if(runs[mid].end<=offset)lo=mid+1;else hi=mid}
        for(let i=lo;i<runs.length;i++){const run=runs[i],r=run.rectAt(Math.max(0,offset-run.start),i===lo?fragment:0);if(r.height)return center(r)}
        return root.getBoundingClientRect().top+14
    }
    return {text,rows,yAt}
}
function viewportOffsetMap(source,target){
    if(source===target)return offset=>offset;
    const changes=window.Diff?.diffChars(source,target,{timeout:60});
    if(!changes)return offset=>Math.min(offset,Math.max(0,target.length-1));
    const spans=[];let a=0,b=0;
    for(const c of changes){const n=c.value.length;if(c.added)b+=n;else{spans.push({start:a,end:a+n,target:b,removed:!!c.removed});a+=n;if(!c.removed)b+=n}}
    return offset=>{const s=spans.find(s=>offset>=s.start&&offset<s.end);return Math.min(Math.max(0,target.length-1),s?s.target+(s.removed?0:offset-s.start):b)}
}
function viewportObjectY(node){const r=node.getBoundingClientRect();return r.top+Math.min(r.height,26)/2}
const viewportLayoutCache=new WeakMap(),viewportLayoutVersions=new WeakMap();
function viewportPartLayout(part,node){
    if(part.kind==='text'){
        const rect=node.getBoundingClientRect(),owner=node.closest('.visualCard,.viewportDiffPart')||node;
        const key=[part.raw,rect.width,rect.height,viewportFontEpoch,viewportLayoutVersions.get(owner)||0].join('\u0000');
        let cached=viewportLayoutCache.get(node);
        if(cached?.key!==key){cached={key,top:rect.top,layout:viewportTextLayout(node)};viewportLayoutCache.set(node,cached)}
        const delta=rect.top-cached.top;
        return {...cached.layout,rows:cached.layout.rows.map(r=>({...r,y:r.y+delta}))}
    }
    return {text:'',rows:[{offset:0,y:viewportObjectY(node)}],yAt:()=>viewportObjectY(node)}
}
let viewportFrame=0,viewportLineTimer=0,lastViewportLineAt=-Infinity;
let viewportFontEpoch=0;
const viewportObservedPages=new Set();
const viewportSizes=new WeakMap();
const viewportResize=new ResizeObserver(entries=>{
    let changed=false;
    for(const entry of entries){
        const {width,height}=entry.contentRect,previous=viewportSizes.get(entry.target);
        viewportSizes.set(entry.target,{width,height});
        if(!previous||width!==previous.width||entry.target!==paneBox&&height!==previous.height)changed=true
    }
    if(changed)scheduleViewportLines()
});
viewportResize.observe(paneBox);
function scheduleViewportLines(){
    if(viewportFrame||viewportLineTimer)return;
    const wait=paneBox.querySelector('.chapterLoading')?Math.max(0,100-(performance.now()-lastViewportLineAt)):0;
    if(wait)viewportLineTimer=setTimeout(()=>{viewportLineTimer=0;scheduleViewportLines()},wait);
    else viewportFrame=requestAnimationFrame(updateViewportLines);
}
function updateViewportLines(){
    viewportFrame=0;
    lastViewportLineAt=performance.now();
    if(editorComposing)return;
    mirrorHistoryAdditions();
    const pages=[...paneBox.querySelectorAll(':scope > .pane > .page')];
    for(const p of viewportObservedPages)if(!pages.includes(p)){viewportResize.unobserve(p);viewportObservedPages.delete(p)}
    for(const p of pages)if(!viewportObservedPages.has(p)){viewportResize.observe(p);viewportObservedPages.add(p)}
    const live=new Map(),labels=new Map(),hidden=[],pageRects=new Map(),sectionX=new WeakMap();let liveEnd=1;
    const historyIndex=panes.findIndex(p=>p.history&&!p.history.comparison),liveIndex=livePaneIndex();
    const liveComparison=historyIndex>=0&&liveIndex>=0&&panes[historyIndex].id===panes[liveIndex].id;
    const livePage=paneBox.children[liveIndex],historyPage=paneBox.children[historyIndex];
    function label(page,section,owner,index,y,value){
        const list=labels.get(page);
        let x=sectionX.get(section);
        if(x===undefined){if(!pageRects.has(page))pageRects.set(page,page.getBoundingClientRect());x=Math.max(0,section.getBoundingClientRect().left-pageRects.get(page).left-32);sectionX.set(section,x)}
        const last=list.at(-1);
        if(last&&last.owner===owner&&last.index===index&&Math.abs(last.y-y)<9&&value!=='–'&&last.values[0]!=='–'){last.values.push(value);return}
        list.push({owner,index,x,y,values:[value]})
    }
    try{
        for(const page of pages){
            labels.set(page,[]);
            const pane=page.parentElement;
            // Mobile shows one pane at a time. Measure the hidden current pane
            // at the same width without changing its active state or scroll.
            if(liveComparison&&!pane.getClientRects().length&&!pane.classList.contains('historicalPane')){pane.classList.add('viewportMeasurePane');hidden.push(pane)}
        }
        for(const page of pages){
            if(page.parentElement.classList.contains('historicalPane'))continue;
            let line=1;
            for(const doc of page.querySelectorAll('.visualDocument')){
                if(!doc.getClientRects().length||doc.closest('details.child:not([open])'))continue;
                const parts=[];
                let index=0;
                for(const card of doc.querySelector(':scope > .visualBody').children){
                    const part=card._part;if(!part)continue;
                    const area=part.kind==='text'?card.querySelector('.richText'):card;
                    const normalized=liveCardParts(card);if(!normalized.length)continue;
                    const layout=viewportPartLayout(part,area);
                    const start=line;for(const row of layout.rows)label(page,doc,doc._owner,index,row.y,line++);
                    if(normalized.length<=1){
                        if(normalized.length)parts.push({part:normalized[0],layout,start});
                    }else{
                        // Split the measured rows at the actual rendered block
                        // boundaries, without replacing the editable DOM.
                        const section=page.parentElement===livePage?historyPage?.querySelector('.historyPageDiff'):null;
                        const groups=[...(section?.querySelectorAll('.historyDiffSection')||[])].find(s=>s._viewportOwner===doc._owner);
                        const byIndex=new Map([...(groups?.querySelectorAll(':scope > .viewportDiffPart')||[])].map(g=>[g._viewportIndex,g]));
                        const texts=normalized.map((p,i)=>{const g=byIndex.get(index+i);return g?._viewportPart.raw===p.raw?viewportTextLayout(g,false).text:null});
                        if(texts.every(t=>t!==null)){
                            const map=viewportOffsetMap(texts.join(''),layout.text);
                            let offset=0;
                            for(const [i,p] of normalized.entries()){
                                const text=texts[i],from=map(offset),to=i===normalized.length-1?layout.text.length:map(offset+text.length);
                                const rows=layout.rows.map((r,j)=>({...r,number:start+j})).filter(r=>r.offset>=from&&r.offset<to);
                                parts.push({part:p,layout:{text:layout.text.slice(from,to),rows:rows.map(r=>({...r,offset:r.offset-from}))},start:rows[0]?.number??start});
                                offset+=text.length;
                            }
                        }else for(const p of normalized)parts.push({part:p,layout,start});
                    }
                    index+=normalized.length;
                }
                if(page.parentElement===livePage)live.set(doc._owner,parts)
            }
            if(page.parentElement===livePage)liveEnd=line;
        }
        for(const page of pages){
            if(!page.parentElement.classList.contains('historicalPane')||!page.getClientRects().length)continue;
            if(!page.parentElement._readingPane?.history?.comparison&&historyDiffTimer!==null)continue;
            const history=page.parentElement._readingPane?.history;
            const compareLive=liveComparison&&history&&!history.comparison;
            // Batch only the genuinely mixed prose baselines. Unchanged and
            // fully added parts already have a correctly laid-out newer DOM.
            const probes=[];
            for(const group of page.querySelectorAll('.viewportDiffPart')){
                const part=group._viewportPart,index=group._viewportIndex;
                if(history?.mode==='additions'&&!group.getClientRects().length)continue;
                if(index<0||part.kind!=='text')continue;
                // Current-page prose uses the live layout; folded sections
                // have no current-page coordinates to measure or project.
                if(compareLive&&!group.parentElement._viewportNote)continue;
                const current=[...group.children].find(n=>!n.classList.contains('historyRemoved'));
                if(!current?.querySelector('.historyRemoved'))continue;
                const width=current.getBoundingClientRect().width;
                const key=width+':'+viewportFontEpoch;
                if(group._viewportBaseline?.key===key)continue;
                const probe=el('div','viewportLineMeasure');probe.style.width=width+'px';
                probe.append(group._viewportBaselineNode||historyRenderedPart(part));
                probes.push({group,probe,key});
            }
            for(const {group,probe} of probes)group.append(probe);
            for(const {group,probe,key} of probes){
                const layout=viewportPartLayout(group._viewportPart,probe.firstElementChild);
                group._viewportBaseline={key,text:layout.text,rows:layout.rows.map(({offset,fragment})=>({offset,fragment}))};
            }
            for(const {probe} of probes)probe.remove();
            // Appended note diffs continue after the live page's last line.
            // Historical comparisons instead number their own newer page.
            let line=compareLive?liveEnd:1;
            for(const section of page.querySelectorAll('.historyDiffSection')){
                const owner=section._viewportOwner,fromLive=compareLive&&!section._viewportNote,source=fromLive?live.get(owner):null;
                for(const group of section.querySelectorAll(':scope > .viewportDiffPart')){
                    if(history?.mode==='additions'&&!group.getClientRects().length)continue;
                    const index=group._viewportIndex,part=group._viewportPart;
                    if(index<0){label(page,section,owner,index,viewportObjectY(group),'–');continue}
                    const current=[...group.children].find(n=>!n.classList.contains('historyRemoved'))||group;
                    let baseline=source?.[index];
                    if(baseline?.part.raw!==part.raw)baseline=null;
                    if(fromLive&&!baseline)continue;
                    if(!baseline&&!group._viewportBaseline){
                        // Direct coordinates avoid offset projection and a
                        // different-font/width probe for unmodified content.
                        const layout=viewportPartLayout(part,current);
                        for(const row of layout.rows)label(page,section,owner,index,row.y,line++);
                        continue;
                    }
                    if(!baseline)baseline={layout:group._viewportBaseline,start:line};
                    const target=part.kind==='text'?viewportTextLayout(group,false):viewportPartLayout(part,current);
                    const map=viewportOffsetMap(baseline.layout.text,target.text);
                    let number=baseline.start;
                    for(const row of baseline.layout.rows)label(page,section,owner,index,target.yAt(map(row.offset),row.fragment),number++);
                    if(!fromLive)line=number;
                }
            }
        }
        for(const page of pages){
            if(page.parentElement._readingPane?.history&&!page.parentElement._readingPane.history.comparison&&historyDiffTimer!==null)continue;
            const top=page.getBoundingClientRect().top,entries=labels.get(page);
            // Height-only viewport changes do not change document-relative line positions.
            const signature=entries.map(e=>[e.owner,e.index,e.x,Math.round((e.y-top)*10),e.values.join(',')].join(':')).join(';');
            const previous=page.querySelector(':scope > .viewportLineGutter');
            if(previous&&previous._signature===signature)continue;
            const gutter=el('div','viewportLineGutter');gutter.setAttribute('aria-hidden','true');gutter._signature=signature;
            for(const entry of entries){
                const v=entry.values,mark=el('span','viewportLineNumber',v.length>1?v[0]+'–'+v.at(-1):String(v[0]));
                mark.dataset.viewportLine=v.join(',');mark.dataset.viewportOwner=entry.owner||'';mark.dataset.viewportPart=String(entry.index);mark.style.left=entry.x+'px';mark.style.top=(entry.y-top)+'px';gutter.append(mark)
            }
            previous?.remove();page.append(gutter)
        }
    }finally{for(const pane of hidden)pane.classList.remove('viewportMeasurePane')}
}
const viewportDecoration=node=>node.nodeType===1&&node.matches('.viewportLineGutter,.viewportLineMeasure');
new MutationObserver(records=>{
    let changed=false;
    for(const r of records){
        const node=r.target.nodeType===1?r.target:r.target.parentElement;
        if(r.type==='attributes'&&node?.matches('.rangeHandle,.rangeInput,.readingCaret'))continue;
        if(node?.closest('.viewportLineGutter,.viewportLineMeasure')||r.type==='childList'&&[...r.addedNodes,...r.removedNodes].every(viewportDecoration))continue;
        const owner=node?.closest('.visualCard,.viewportDiffPart');if(owner)viewportLayoutVersions.set(owner,(viewportLayoutVersions.get(owner)||0)+1);
        changed=true
    }
    if(changed)scheduleViewportLines()
}).observe(paneBox,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['hidden','open']});

paneBox.addEventListener('load',e=>{if(!e.target.closest?.('.viewportLineMeasure'))scheduleViewportLines()},true);
function viewportFontsChanged(){viewportFontEpoch++;scheduleViewportLines()}
document.fonts?.ready.then(viewportFontsChanged);
document.fonts?.addEventListener('loadingdone',viewportFontsChanged);
function renderHistoricalPage(pane,p,pi){
    const h=p.history,{entry}=h,toolbar=el('div','toolbar historyPageToolbar'),page=el('article','page historyPreview');
    if(panes.length>1)toolbar.append(btn('切换 '+(pi===0?'右页':'左页'),()=>switchPane(1-pi),'paneSwitch'));
    toolbar.append(documentScopeButton(pi),el('span','historyReadOnly','历史差异 · 只读'));
    historyReviewControls(toolbar,h);
    const exit=btn('退出 Diff',()=>exitHistoricalDiff(historyPaneIndex(h)));exit.dataset.historyReviewAction='exit';toolbar.append(exit,paneVersionLabel(p),el('div','spacer'));
    if(panes.length>1)toolbar.append(btn('关闭本页',()=>closePane(historyPaneIndex(h)),'closePane'));
    page.append(el('h2','historyPreviewHeading',entry.tag?.name||new Date(entry.time).toLocaleString()),el('p','small',entry.id.slice(0,12)+' · '+(entry.message||'')));
    const host=historyRenderHost(h);page.append(host);renderHistoryDiff(host,h,pane);
    pane.append(toolbar,page);paneBox.insertBefore(pane,paneBox.children[pi]||null);updateHistoryReviewToolbar(pane,h);
}
function revealInitialHeader(){
    const header=document.querySelector('header');
    header.removeAttribute('data-initializing');header.removeAttribute('inert');header.removeAttribute('aria-busy');
}
async function load(force=false){
    if(syncLoading)return;
    if(dirty&&!force&&!confirm('当前有尚未保存的修改，重新加载将尝试恢复本地草稿。继续？'))return;
    const initialOpen=!db;
    syncLoading=true;while(saving||syncBusy)await new Promise(r=>setTimeout(r,30));
    await draftQueue;
    await Promise.all([flushReading(),flushReviewWrite()]);
    clearTimeout(timer);
    try{
        const bootstrap=window.papereditBootstrap;
        window.papereditBootstrap=null;
        const result=(!db&&bootstrap?.id===documentId?await bootstrap.promise:null)||await api('/api/state?bootstrap=1');
        if(result.workspace?.id!==documentId)throw new Error('\u6587\u6863\u6807\u8bc6\u4e0d\u4e00\u81f4');
        const initialExports=result.exports;delete result.exports;
        retryProjection=false;unopenedDraft=null;
        const nextWorkspace=result.workspace||null;
        readingReady=false;readingInteracted=false;readingLast='';
        if(nextWorkspace?.id!==currentWorkspace?.id){
            resetNavigationHistory();
            closeHistoryPanel();
            currentWorkspace=nextWorkspace;readingReady=false;readingRestored=false;panes=[makePane({id:null,edit:false})];active=0;pageLocked=false;homeLayout=null;open=new Set();view='thesis';search='';$('search').value='';
            try{
                pageFoldStates=JSON.parse(localStorage.getItem(workspaceStorageKey(PAGE_FOLD_KEY))||'{}')||{}
            }catch{pageFoldStates={}}
        }
        stripAnnotationTitles(result);db=clone(result);updateDocumentIdentity();db.trash=[];dirty=false;undoStack=[];redoStack=[];
        updateHistoryControls();
        bootstrapExports(nextWorkspace,initialExports);
        syncBase=editableSnapshot();draftProjection=null;syncNeeded=false;workspaceChanged=false;setDisconnected(!navigator.onLine);showLostDraft(null);
        reindex();
        const r=result.readingPosition||readPosition();
        // Issue all distinct immutable snapshot requests concurrently. The
        // existing per-workspace promise cache deduplicates shared baselines.
        const savedPanes=[...(r?.panes||[]),...(r?.home?.panes||[])];
        const historyIds=new Set([result.reviewState?.state?.entry?.id,r?.liveDiff?.entry?.id,
            ...savedPanes.flatMap(p=>[p.history?.entry?.id,p.history?.comparison?.entry?.id,p.liveComparison?.entry?.id])].filter(Boolean));
        const prefetch=currentWorkspace.history?[...historyIds].map(id=>historySnapshot(currentWorkspace.id,id)):[];
        const historyReady=Promise.allSettled(prefetch);
        // While the history baseline is in flight, show the latest document
        // at the saved live position. Keep the preview inert until the exact
        // saved version/layout and local recovery state are restored.
        if(initialOpen&&prefetch.length&&r?.panes?.length&&r.view!=='blocks'&&!r.panes[r.active||0]?.history&&
            await Promise.race([historyReady.then(()=>false),new Promise(resolve=>setTimeout(()=>resolve(true),40))])){
            const preview=r.panes.slice(0,2).map(livePane);
            const pi=Math.max(0,Math.min(preview.length-1,Number(r.active)||0));
            const saved=preview[pi];
            if(!saved.id)saved.id=db.thesis[0]?.id||DOCUMENT_ROOT;
            panes=[saved];active=0;view='thesis';open=new Set(r.open||[]);
            if(r.pageFolds&&typeof r.pageFolds==='object')pageFoldStates=r.pageFolds;
            liveDiff=null;paneBox.inert=true;splitSidebar.inert=true;
            renderNav();renderPanes();
            // Yield an actual paint, not merely a microtask.
            await Promise.race([new Promise(resolve=>requestAnimationFrame(()=>setTimeout(resolve,0))),new Promise(resolve=>setTimeout(resolve,50))])
        }
        await restoreReview(result.reviewState,r?.liveDiff);
        const firstReadingLoad=!readingRestored||!!result.readingPosition;
        const hadNavState=Array.isArray(r?.open);
        if(firstReadingLoad){
            readingRestored=true;
            if(r?.pageFolds&&typeof r.pageFolds==='object')pageFoldStates=r.pageFolds;
            if(r&&Array.isArray(r.panes)&&r.panes.length){
                view=r.view==='blocks'?'blocks':'thesis';
                ({panes,active,pageLocked}=await restoreLayout(r));
                homeLayout=view==='blocks'&&r.home?.panes?.length?await restoreLayout(r.home):null;
                if(view==='blocks'){panes=[panes[active]];active=0}
                open=new Set(Array.isArray(r.open)?r.open:[]);
            }
        }
        const live=panes[livePaneIndex()];
        if(view==='thesis'&&live&&!live.id)live.id=db.thesis[0]?.id||DOCUMENT_ROOT;
        for(const p of panes){if(!p.history&&p.id&&p.id!==DOCUMENT_ROOT&&(!find(p.id)||deletedAnnotation(p.id)))p.id=null;p.edit=false}
        syncLiveComparison();
        if(firstReadingLoad&&!hadNavState){for(const n of all())if(children(spaceOf(n.id),n.id).length)open.add(n.id)}
        $('treeTab').classList.toggle('active',view==='thesis');$('blockTab').classList.toggle('active',view==='blocks');
        detachHistoryRender();historyRenderCache.clear();
        paneBox.replaceChildren();
        for(const id of ['treeTab','blockTab','dual','newNode','search'])$(id).disabled=false;
        if(currentWorkspace?.native)syncStatus();else status('已加载');renderNav();renderPanes(false,false,initialOpen);readingReady=true;
        // Migrate a previously stored local position only if the server has none.
        if(!result.readingPosition&&r){readingInteracted=true;rememberPosition();readingInteracted=false}
        try{
            const [draft,lost]=await Promise.all([draftAccess(draftKey(),null,true),draftAccess(draftKey()+':lost',null,true)]);
            showLostDraft(lost);
            if(draft?.local){
                stripAnnotationTitles(draft.local);
                if(syncEqual(draft.local,syncBase))persistDraft();
                else if(draft.revision!==result.revision||(result.restoreEpoch??null)!==(draft.restoreEpoch??null)){
                    keepLostDraft(draft);persistDraft();
                }else{
                    Object.assign(db,clone(draft.local),{clipboardAssets:draft.clipboardAssets||{}});
                    if(!draft.local.title)delete db.title;if(!draft.local.cover)delete db.cover;
                    updateDocumentIdentity();dirty=true;reindex();renderNav();renderPanes();showToast('已恢复本地未保存草稿。');
                }
            }
        }catch(e){console.warn(e);showToast('无法读取本地草稿。')}
    }catch(e){
        retryProjection=!!e.detail?.projectionError;
        if(!initialOpen&&db){
            if(retryProjection)reportProjectionError(e.detail.projectionError);
            else if(e.temporary)waitForReconnect();
            else status('重新加载失败');
            showToast(e.message);return
        }
        if(documentId&&!unopenedDraft){
            try{unopenedDraft=await draftAccess(draftKey(),null,true)}catch{}
        }
        detachHistoryRender();historyRenderCache.clear();readingReady=false;db=null;currentWorkspace=null;resetNavigationHistory();updateHistoryControls();bootstrapExports(null,null);readingRestored=false;nav.replaceChildren();$('sideTools').replaceChildren();$('workspaceName').textContent='PaperEditer';for(const id of ['treeTab','blockTab','dual','newNode','search'])$(id).disabled=true;status(retryProjection?'文档转换失败':'未打开文件');paneBox.replaceChildren(el('p','empty',e.message));if(!retryProjection)console.error(e)}
    finally{paneBox.inert=false;syncSidebarLayout();revealInitialHeader();syncLoading=false;if(dirty&&!workspaceChanged){clearTimeout(timer);timer=setTimeout(save,100)}}
}
function mobileClose(){if(!drawerOpen)return;drawerOpen=false;syncSidebarLayout()}
function switchView(v){
    if(v===view)return;
    captureReading();
    if(v==='blocks'){
        homeLayout={panes,active,pageLocked};panes=[makePane({id:null,edit:false})];active=0;pageLocked=false;
    }else{
        ({panes,active,pageLocked=false}=homeLayout||defaultHomeLayout());homeLayout=null;
        for(const p of panes)if(!p.history&&p.id&&p.id!==DOCUMENT_ROOT&&(!find(p.id)||deletedAnnotation(p.id))){p.id=null;p.reading=null;p.edit=false}
        const live=panes[livePaneIndex()];if(live&&!live.id)live.id=defaultHomeLayout().panes[0].id;
    }
    view=v;readingInteracted=true;syncLiveComparison();$('treeTab').classList.toggle('active',v==='thesis');$('blockTab').classList.toggle('active',v==='blocks');search='';$('search').value='';
}
function setView(v){
    $('menu').hidden=true;
    const returning=v==='thesis'&&view==='blocks';
    switchView(v);
    if(v==='blocks'){
        if(annotationTimeOrder)annotationTimeOrder.key=null;
        replacePane(0,null);active=0;
    }
    renderNav();renderPanes();
    if(returning&&liveDiff&&reviewPaneMode(active)!=='normal'){
        const pane=paneBox.children[active];if(pane){pane.tabIndex=-1;pane.focus({preventScroll:true})}
    }
}
function select(id,pi=null,object=null,keepAnnotationNav=false,preserveScope=false,directoryJump=false){
    const requested=pi??active;
    if(preserveScope&&view==='thesis'&&panes[requested]?.id===DOCUMENT_ROOT&&(id!==DOCUMENT_ROOT||directoryJump)&&(spaceOf(id)==='thesis'||panes[requested].history&&historyNavNodes(panes[requested].history).some(n=>n.id===id))){
        resetReviewNavigation(requested);
        const mounted=paneBox.children[requested];
        if(mounted?._readingPane!==panes[requested]||mounted._readingId!==DOCUMENT_ROOT){active=requested;renderNav();renderPanes(false,true)}
        else activateReviewPane(requested);
        if(directoryJump&&id!==DOCUMENT_ROOT){const p=panes[requested];(p.history?historyAncestors(p.history,id):ancestors(find(id))).forEach(x=>open.add(x));renderNav()}
        scrollFullDocumentTarget(requested,id,object,directoryJump);mobileClose();return
    }
    if(view==='thesis'&&panes[requested]?.history&&(id===DOCUMENT_ROOT||historyNavNodes(panes[requested].history).some(n=>n.id===id))){selectHistoricalPage(id,object,requested);return}
    if(id!==DOCUMENT_ROOT&&(!find(id)||deletedAnnotation(id)))return;
    switchView(spaceOf(id));
    pi=view==='blocks'?0:(pi??active);
    if(panes[pi]?.history){selectHistoricalPage(id,object,pi);return}
    resetReviewNavigation(pi);
    if(pi>=panes.length)panes.push(makePane({id:null,edit:false}));
    replacePane(pi,id,object);active=pi;view=spaceOf(id);
    if(lockedPages()){replacePane(1-pi,id,object);if(object)unfoldPageAnchor(1-pi,{owner:id,object})}
    $('treeTab').classList.toggle('active',view==='thesis');$('blockTab').classList.toggle('active',view==='blocks');
    if(id!==DOCUMENT_ROOT)ancestors(find(id)).forEach(x=>open.add(x));mobileClose();
    if(keepAnnotationNav&&view==='blocks'){
        for(const row of nav.querySelectorAll('.annotationNavRow'))row.classList.toggle('selected',row.dataset.nodeId===id);
    }else renderNav();
    renderPanes(false,true);
    if(object){
        ensureChapterOwner(paneBox.children[pi],id);
        alignLockedPeer(pi,{owner:id,object});
        const source=panes[pi];setTimeout(()=>{const p=paneBox.children[pi];if(p?._readingPane!==source)return;const t=[...p.querySelectorAll('[data-object]')].find(e=>e.dataset.object===object);if(t){let a=t.parentElement;while(a&&a!==p){if(a.tagName==='DETAILS')a.open=true;a=a.parentElement}t.classList.add('highlight');t.scrollIntoView({block:'center',behavior:'smooth'});setTimeout(()=>t.classList.remove('highlight'),2500)}},80);
    }
}
document.addEventListener('pointerdown',e=>{
    const previous=navigationPointerCaret;navigationPointerCaret=null;
    if(!db||!e.target.closest?.('#drawer,#nav,#search,#clearSearch,#menu,.ref,.visualRef,.toolbar,.annotationLocation,.annotationExcerpt,#navBack,#navForward'))return;
    const caret=captureSyncCaret(),p=caret&&panes[caret.pane];
    if(p)navigationPointerCaret={slot:p.navigationSlot,caret};
    else navigationPointerCaret=previous;
},true);
for(const [id,delta] of [['navBack',-1],['navForward',1]]){
    $(id).addEventListener('mousedown',e=>e.preventDefault());
    $(id).addEventListener('click',()=>stepNavigation(delta))
}
document.addEventListener('keydown',e=>{
    if(e.target.closest?.('.richText,.editableTitle,math-field')&&!(e.altKey&&['ArrowLeft','ArrowRight'].includes(e.key)))navigationPointerCaret=null;
    if(!db||e.defaultPrevented||e.isComposing||e.keyCode===229||!e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||!['ArrowLeft','ArrowRight'].includes(e.key))return;
    if(dialog.open&&!dialog._commitNote)return;
    e.preventDefault();e.stopImmediatePropagation();if(!e.repeat)stepNavigation(e.key==='ArrowLeft'?-1:1)
},true);
function navigationReference(id){
    const h=panes[active]?.history;
    if(!h)return resolve(id);
    const docs=[historyTargetDoc(h),...(h.mode==='additions'?[]:[h.comparison?.doc||h.past])];
    for(const doc of docs){const index=documentIndex(doc),target=index.targets.get(id)||index.aliases.get(id);if(target)return target}
}
function jump(id,other=false){const t=navigationReference(id);if(!t){showToast('未找到引用：'+id);return}const destination=navigationDestination(other);if(dialog.open&&dialog._commitNote)closeWorkbenchDialog();select(t.owner,destination.pi,t.kind==='node'?null:(t.actualId||t.id),false,true);finishNavigation(destination)}
async function copy(s){await writeEditorClipboard(s);showToast('已复制，可直接粘贴')}
// A plain-text handoff to an agent, not an editor clipboard payload.
function contextClipboard({doc=db,owner=null,object=null,part=null,selection='',note=null,version=null,anchors=[]}={}){
    const index=documentIndex(doc),sections=new Map(doc.thesis.map(n=>[n.id,n])),notes=activeAnnotations(doc),byNote=new Map(notes.map(n=>[n.id,n]));
    const lookup=id=>index.targets.get(id)||index.aliases.get(id),ref=id=>lookup(id)?refToken(lookup(id)):'[[ref:'+id+']]';
    const label=n=>[index.numbers.get(n.id),n.title].filter(Boolean).join(' '),marked=new Set(),expanded=new Set();
    const identity=['文档：'+documentTitle(doc),'文档 ID：'+(currentWorkspace?.id||'未知')];
    if(version)identity.push('历史版本：'+version+'（只读）');
    function locate(id){
        if(!sections.has(id)||marked.has(id))return;
        marked.add(id);
        const path=[];
        for(let n=sections.get(id);n;n=sections.get(n.parent)){expanded.add(n.id);path.unshift(label(n))}
        identity.push('所在章节：'+path.join(' > ')+' '+ref(id));
    }
    const limit=12000,near=[],related=[],references=[],backlinks=[],usedNotes=new Set(),usedRefs=new Set();
    const targetNote=byNote.get(note),section=sections.get(owner),t=object&&lookup(object);
    let primary=selection;
    function addNote(a,title='关联批注'){
        if(!a||usedNotes.has(a.id))return;
        usedNotes.add(a.id);related.push([title,'批注 ID：'+a.id+'\n'+(a.body||'')]);
    }
    function binding(s,match,id){
        locate(s.id);
        const parts=visualParts(s.body),i=parts.findIndex(match);
        const raw=i<0?s.body.slice(0,1600):parts.slice(Math.max(0,i-1),i+2).map(p=>p.raw).join('\n\n');
        near.push(['批注绑定内容及前后文',(id?ref(id)+'\n':'')+raw]);
    }
    if(targetNote){
        usedNotes.add(note);
        const body=doc===db&&dialog.open&&dialog._noteId===note&&dialog._noteValue?dialog._noteValue():targetNote.body;
        primary||=body||'（空批注）';
        identity.push('批注 ID：'+note);
        if(selection&&body)near.push(['批注原文',body]);
        for(const s of doc.thesis)if(s.body.includes('[[embed:'+note+']]'))binding(s,p=>p.raw.includes('[[embed:'+note+']]'));
        for(const b of targetNote.objectBindings||[]){
            const r=lookup(b.targetId),s=sections.get(r?.owner||b.targetId);
            if(s)binding(s,p=>p.id===(r?.parentId||r?.actualId||b.targetId),b.targetId);
        }
        for(const b of targetNote.freePlacements||[]){const s=sections.get(b.pageId);if(s)binding(s,()=>false)}
    }else if(section){
        locate(owner);
        if(t&&t.kind!=='node')identity.push('目标对象：'+[t.title,ref(t.id)].filter(Boolean).join(' '));
        const parts=visualParts(section.body),positions=[],ids=[];
        const selectedParagraphs=new Set(anchors.map(a=>a.index).filter(i=>i!=null));
        const selectedObjects=new Set(anchors.map(a=>a.object).filter(Boolean));
        let paragraph=0;
        for(const [i,p] of parts.entries()){
            const pos=indexedParagraph(p)?paragraph++:null;
            const hit=anchors.length?selectedParagraphs.has(pos)||selectedObjects.has(p.id):
                t&&p.id===(t.parentId||t.actualId||t.id)||part&&p.raw===part&&!positions.length;
            if(!hit)continue;
            positions.push(i);
            const id=pos!=null?doc.paragraphs?.[owner]?.[pos]?.id:p.id;
            if(id&&id!==(t?.actualId||t?.id))ids.push(id);
        }
        if(ids.length)identity.push((selectedObjects.size?'正文及对象 ID：':'段落 ID：')+ids.join('、'));
        if(positions.length){
            const first=positions[0],last=positions.at(-1);
            primary||=parts[first].raw;
            if(first>0)near.push(['上文',parts[first-1].raw]);
            for(const i of new Set([first,last])){
                const raw=parts[i].raw;
                if(!primary.includes(raw.trim()))near.push(['目标所在段落或对象',raw]);
            }
            if(last+1<parts.length)near.push(['下文',parts[last+1].raw]);
        }else if(!selection){
            const body=section.body||'';
            primary=body.slice(0,limit)+(body.length>limit?'\n（章节正文已截断）':'')||label(section);
        }
    }
    const relevant=[primary,...near.filter(([title])=>title!=='上文'&&title!=='下文').map(([,raw])=>raw)].join('\n');
    for(const m of relevant.matchAll(refPattern())){
        if(m[1]==='embed'){addNote(byNote.get(m[2]));continue}
        if(!['ref','eqref'].includes(m[1]))continue;
        const r=lookup(m[2]);if(!r)continue;
        const key=r.parentId||r.actualId||r.id;
        if(usedRefs.has(key)||key===object||marked.has(key))continue;
        usedRefs.add(key);
        const raw=sections.has(key)?'':lookup(key)?.raw||r.raw||'';
        if(raw&&relevant.includes(raw))continue;
        references.push(['直接引用',ref(r.id)+' '+(sections.has(key)?label(sections.get(key)):r.title||''),raw]);
    }
    if(!targetNote)for(const a of notes){
        if((a.objectBindings||[]).some(b=>object&&[object,t?.parentId,t?.id].includes(b.targetId)||!part&&!object&&owner===b.targetId)||
            (a.freePlacements||[]).some(b=>b.pageId===owner))addNote(a);
    }
    for(const a of notes)if(usedNotes.has(a.parent))addNote(a,'批注回复');
    if(!targetNote&&t&&t.kind!=='node'){
        const ids=new Set([t.id,t.actualId,t.parentId].filter(Boolean));
        scan:for(const s of doc.thesis)for(const p of visualParts(s.body)){
            if([...p.raw.matchAll(refPattern())].some(m=>['ref','eqref'].includes(m[1])&&ids.has(m[2]))){
                backlinks.push(['引用目标的正文',label(s)+' '+ref(s.id),p.raw]);
                if(backlinks.length>=4)break scan;
            }
        }
    }
    const lines=[primary,'',...identity],seen=new Set([primary.trim()]);
    let remaining=limit;
    for(const [title,header,raw] of [...near,...related,...references,...backlinks]){
        if(remaining<200)break;
        const key=(raw||header).trim();
        if(!key||seen.has(key))continue;
        seen.add(key);
        const body=raw?header+'\n'+raw:header;
        const text=body.slice(0,Math.min(remaining,title==='直接引用'?3000:limit));
        lines.push('\n## '+title,text+(text.length<body.length?'\n（已截断）':''));
        remaining-=text.length;
    }
    const parents=new Map();
    for(const n of doc.thesis){const p=n.parent||null;if(!parents.has(p))parents.set(p,[]);parents.get(p).push(n)}
    function walk(parent,depth){
        for(const n of parents.get(parent)||[]){
            lines.push('  '.repeat(depth)+'- '+label(n)+(marked.has(n.id)?' ← 目标章节':''));
            if(expanded.has(n.id))walk(n.id,depth+1);
        }
    }
    lines.push('\n## 目录概览');walk(null,0);
    const body=lines.join('\n');
    const width=(body.match(/`{3,}/g)||[]).reduce((n,run)=>Math.max(n,run.length+1),3);
    const fence='`'.repeat(width);
    return [fence,body,fence].join('\n');
}
function copyContext(options){return copy(contextClipboard(options))}
function contextCopyItem(e,explicit=null){
    const target=e.target,root=target.closest('.visualDocument'),card=target.closest('.visualCard'),pane=target.closest('.pane'),pi=pane?[...paneBox.children].indexOf(pane):active,h=panes[pi]?.history;
    const group=target.closest('.viewportDiffPart'),section=target.closest('.historyDiffSection'),removed=!!target.closest('.historyRemoved,.historyDeletedPart');
    let doc=h?(removed?(h.comparison?.doc||h.past):historyTargetDoc(h)):db;
    const row=target.closest('.treeNavRow,.annotationNavRow,.annotationRow'),rowId=row?.dataset.nodeId||row?.dataset.noteId;
    if(h&&rowId&&!doc.thesis.some(n=>n.id===rowId)&&!doc.blocks.some(n=>n.id===rowId))doc=h.comparison?.doc||h.past;
    const noteId=target.closest('[data-note-id]')?.dataset.noteId||dialog.open&&dialog._noteId||rowId||root?._owner||section?._viewportOwner;
    const note=doc.blocks.some(n=>n.id===noteId&&!n.deletedAt)?noteId:null;
    const object=explicit&&explicit.kind!=='node'?(explicit.actualId||explicit.id):target.closest('[data-object]')?.dataset.object||group?._viewportPart?.id||null;
    const owner=explicit?.owner||root?._owner||section?._viewportOwner||rowId||panes[pi]?.id;
    if(!note&&!doc.thesis.some(n=>n.id===owner))return null;
    if(e.preview)return ['复制上下文',()=>{}];
    const r=root?._mixedRange?.()||root?._readSelectionRange?.()||getSelection()?.rangeCount&&getSelection().getRangeAt(0);
    let selection='';const host=root||target.closest('.historyPreview');
    if(r&&!r.collapsed&&host?.contains(r.startContainer)&&host.contains(r.endContainer))selection=selectionMarkdown(r,host)||r.toString();
    const field=target.closest('math-field');if(field&&!field.selectionIsCollapsed)selection=formulaClipboardText(field.getValue(field.selection,'latex'));
    const part=card?._part?.raw||(removed?group?.dataset.historyBefore:group?.dataset.historyAfter)||null;
    const anchors=[];
    if(!note&&root&&owner===root._owner&&(!explicit||selection)){
        const selected=selection&&r&&!r.collapsed&&host.contains(r.startContainer)&&host.contains(r.endContainer);
        const cards=selected?[...root.querySelectorAll('.visualCard')].filter(c=>c.closest('.visualDocument')===root&&r.intersectsNode(c)):[card];
        for(const c of cards){
            if(c?.dataset.paragraphIndex!=null)anchors.push({index:Number(c.dataset.paragraphIndex)});
            else if(c?.dataset.object)anchors.push({object:c.dataset.object});
        }
    }
    return ['复制上下文',()=>copyContext({doc,owner,object,part,selection,note,anchors,version:h?versionText(panes[pi]):null})];
}
function menuAt(e,items,anchor=null){
    items=permissionMenuItems(items,e.target||toolbarContext()?.event.target);
    const m=$('menu');(dialog.open?dialog:document.body).append(m);m.replaceChildren();for(const [s,fn,disabled,checked] of items){const b=btn(s,()=>{m.hidden=true;fn()});b.disabled=!!disabled;if(typeof checked==='boolean'){b.setAttribute('role','menuitemcheckbox');b.setAttribute('aria-checked',String(checked));b.classList.add('checkableMenuItem')}m.append(b)}m.hidden=!items.length;if(!items.length)return;
    m._toolbarAnchor=anchor;
    if(anchor){positionToolbarMore();return}
    const {w,h,ox,oy,scale,pad}=menuViewport(m);
    m.style.maxHeight=Math.max(0,h/scale-8)+'px';
    const x=e.clientX??15,y=e.clientY??70;
    m.style.left=Math.max(ox+pad,Math.min(x,ox+w-m.offsetWidth*scale-pad))+'px';
    m.style.top=Math.max(oy+pad,Math.min(y,oy+h-m.offsetHeight*scale-pad))+'px';
}
function menuViewport(m){
    const v=window.visualViewport,w=v?.width||innerWidth,h=v?.height||innerHeight,ox=v?.offsetLeft||0,oy=v?.offsetTop||0;
    const scale=matchMedia('(pointer: coarse), (max-width: 760px)').matches?1/(v?.scale||1):1;
    const available=Math.max(0,w/scale-8);
    m.style.transform=scale===1?'':`scale(${scale})`;
    m.style.minWidth=Math.min(200,available)+'px';
    m.style.maxWidth=available+'px';
    return {w,h,ox,oy,scale,pad:4*scale}
}
let localClipboard=null, localClipboardPreferred=false, touchMenuAt=0,lastTouchPointerAt=0;
function touchContextEvent(e){return e.pointerType==='touch'||e.sourceCapabilities?.firesTouchEvents||Date.now()-lastTouchPointerAt<1800}
const isActionSurface=e=>!!e?.closest?.('#menu,#floatingTools,.voiceMeter,#headerActions,#exportPanel,.mathPalette,.ML__keyboard,.caretHandle');
function editorInteractionTarget(node){
    const target=node?.nodeType===Node.ELEMENT_NODE?node:node?.parentElement;
    if(target?.closest('.reviewGhost,.reviewControls'))return false;
    // Page chrome and version labels are native UI, not document content.
    if(target?.closest('.navVersion')||target?.closest('#panes .pane > .toolbar')&&!target.closest('button'))return false;
    return !!target?.closest('#panes .pane,#sidebar,#dialog .visualDocument,#dialog .noteWindowHandle,#dialog .historyPreview');
}
function nativeUiSelection(){
    const s=getSelection();
    return s?.rangeCount&&!s.isCollapsed&&(!editorInteractionTarget(s.anchorNode)||!editorInteractionTarget(s.focusNode))?s:null
}
// With no UI interaction yet, the active document owns the editor shortcuts.
let editorPointerContext=true;
document.addEventListener('pointerdown',e=>{if(!isActionSurface(e.target)||e.target.closest?.('#exportPanel'))editorPointerContext=editorInteractionTarget(e.target)},true);
function editorEventContext(e){
    if(nativeUiSelection()||e.target.closest?.('#exportPanel'))return false;
    if(editorInteractionTarget(e.target)||isActionSurface(e.target))return true;
    return (e.target===document.body||e.target===document.documentElement)&&(editorPointerContext||editorInteractionTarget(getSelection()?.anchorNode));
}
// Keep the Markdown payload readable; only structured editor copies need provenance.
const OBJECT_TRANSFER_TRAILER='\n\n<!-- PaperEditer-object-transfer-v1:';
function objectTransferClipboard(raw,doc=db){
    if(!raw||!currentWorkspace?.id||!(/(^:::(?:figure|table|equation|subfigure)\s|!\[|\[\[cite:)/m.test(raw)||rangeNoteClipboardValue(raw)))return raw;
    return raw+OBJECT_TRANSFER_TRAILER+encodeURIComponent(JSON.stringify({workspace:currentWorkspace.id,origin:location.origin+appBasePath,assets:clipboardAssetPaths(raw,doc)}))+' -->'
}
function normalizeLineEndings(text){return text.replace(/\r\n?/g,'\n')}
function objectTransferValue(text){
    text=normalizeLineEndings(text);
    const i=text.lastIndexOf(OBJECT_TRANSFER_TRAILER);
    if(i<0||!text.endsWith(' -->'))return null;
    try{
        const p=JSON.parse(decodeURIComponent(text.slice(i+OBJECT_TRANSFER_TRAILER.length,-4)));
        return typeof p.workspace==='string'&&typeof p.origin==='string'?{...p,raw:text.slice(0,i)}:null
    }catch{return null}
}
function crossObjectTransfer(p){return p.workspace!==currentWorkspace?.id||p.origin!==location.origin+appBasePath}
// Keep absolute paths in the clipboard metadata and the document resource
// registry. Markdown still uses the normal /assets/NAME syntax.
function clipboardAssetPaths(raw,doc=db){
    if(publicEditor)return {};
    const paths={...db?.assetPaths,...doc?.assets,...doc?.assetPaths,...doc?.clipboardAssets},result={};
    for(const m of (rangeNoteClipboardValue(raw)?.raw||raw).matchAll(figureImagePattern())){
        const name=m[2].slice('/assets/'.length).split('?')[0];
        if(Object.hasOwn(paths,name)&&typeof paths[name]==='string')result[name]=paths[name]
    }
    return result
}
function acceptAssetPaths(paths){
    if(!db||!paths)return;
    const pending=db.clipboardAssets||{};
    const added=Object.keys(pending).filter(name=>Object.hasOwn(paths,name));
    db.assetPaths={...db.assetPaths,...paths};
    for(const name of added)delete pending[name];
    if(added.length){
        // The image may have been rendered before the debounced save registered
        // its new alias. Retry just those images, not the whole editor.
        const ready=new Set(added);
        for(const img of paneBox.querySelectorAll('img')){
            const name=assetSource(img).slice('/assets/'.length).split('?')[0];
            if(ready.has(name))img.setAttribute('src',img.getAttribute('src'))
        }
    }
}
function transferClipboardAssets(raw,source){
    const assets=new Map(),known={...db.assetPaths,...db.clipboardAssets};
    for(const m of raw.matchAll(figureImagePattern())){
        const url=m[2],name=url.slice('/assets/'.length).split('?')[0];
        if(!/^[\p{L}\p{N}_.-]+\.(?:png|jpe?g|gif|webp)$/iu.test(name))continue;
        const path=source.assets?.[name];
        if(!publicEditor&&typeof path==='string'&&path){
            let key=Object.keys(known).find(k=>known[k]===path);
            if(!key){
                const id=Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
                key='pe-copy-'+id+'--image.'+name.split('.').at(-1).toLowerCase();
                (db.clipboardAssets??={})[key]=known[key]=path
            }
            assets.set(url,'/assets/'+key)
        }else if(/^[\w.-]{1,80}$/.test(source.workspace)){
            // Compatibility with older clipboard contents and unresolved images.
            assets.set(url,'/assets/pe-copy-'+source.workspace+'--'+name)
        }
    }
    return assets
}
function prepareObjectTransfer(p){
    const raw=(rangeNoteClipboardValue(p.raw)?.raw||p.raw).replace(refPattern(),(m,k)=>['embed','endembed'].includes(k)?'':m);
    if(!raw.trim())throw new Error('\u526a\u8d34\u677f\u6ca1\u6709\u53ef\u7c98\u8d34\u7684\u6b63\u6587');
    const assets=transferClipboardAssets(raw,p);
    const {nodes,missing}=copiedSectionNodes({nodes:[{id:'clipboard-'+uid(),title:'',body:raw}],aliases:{}},null,assets);
    let text=nodes[0].body;
    if(/^:::subfigure\s*\n/.test(text)){
        const m=[...text.matchAll(figureImagePattern())][0];
        if(m){
            const old=figureImageId(m[3],'clipboard',0),id='subfig-'+uid();
            const rewrite=raw=>raw.replace(refPattern(),(full,k,target)=>{
                if(k==='cite')return full;
                if(target===old)return '[['+k+':'+id+']]';
                if(!resolve(target))missing.add(target);
                return full
            });
            const caption=subfigureCaption(m[3]);
            text=rewrite(text.replace(m[0],subfigureCaptionMarkup(m[1],m[2],m[3],id,caption===null?null:rewrite(caption))));
            missing.delete(old)
        }
    }
    const captions=[...text.matchAll(figureImagePattern())].map(m=>subfigureCaption(m[3])||'');
    return {text,missing:missing.size,cited:[text,...captions].some(raw=>[...raw.matchAll(refPattern())].some(m=>m[1]==='cite'))}
}
function reportObjectTransfer(result){
    if(result.missing||result.cited)showToast((result.missing?'\u6709 '+result.missing+' \u5904\u5916\u90e8\u5f15\u7528\u9700\u68c0\u67e5':'')+(result.cited?(result.missing?'\uff1b':'')+'\u8bf7\u6838\u5bf9\u76ee\u6807\u6587\u6863\u7684\u53c2\u8003\u6587\u732e':''))
}
async function writeEditorClipboard(value){
    localClipboard=value;
    try{await navigator.clipboard.writeText(value);localClipboardPreferred=false;return true}catch{localClipboardPreferred=true;showToast('已保存到编辑器剪贴板');return true}
}
async function readEditorClipboard(allowSection=false){
    let value=localClipboard;
    if(!localClipboardPreferred)try{value=await navigator.clipboard.readText()}catch{}
    if(!allowSection&&value?.startsWith(SECTION_CLIPBOARD)){showToast('请在目录中选择粘贴位置');return null}
    return value==null?value:normalizeLineEndings(value)
}
// Historical panes are selectable rendered documents, not editable controls.
let selectedHistoricalObject=null;
function historicalObjectTarget(target){
    if(!target?.closest('.historyPreview')||target.closest('.historicalAnnotation,button,select,input'))return null;
    return target.closest('.historicalFigureImage,.historicalMath[data-tex]')||target.closest('.historicalObject');
}
function clearHistoricalObject(){
    selectedHistoricalObject?.classList.remove('selectedHistoricalObject');selectedHistoricalObject=null;
}
function selectHistoricalObject(target){
    clearHistoricalObject();selectedHistoricalObject=target;target.classList.add('selectedHistoricalObject');
    getSelection()?.removeAllRanges();target.tabIndex=-1;target.focus({preventScroll:true});scheduleToolbarUpdate()
}
function historicalObjectSource(node,removed=!!node.closest('.historyRemoved')){
    const group=node.closest('.viewportDiffPart');if(!group)return null;
    return (removed?group.dataset.historyBefore:group.dataset.historyAfter)||group.dataset.historyBefore||null
}
function historicalObjectClipboard(scope){
    const node=selectedHistoricalObject;
    if(!node?.isConnected||!scope.contains(node)||!node.getClientRects().length)return null;
    if(node.matches('.historicalMath[data-tex]'))return formulaClipboardText(node.dataset.tex||'');
    const raw=historicalObjectSource(node);
    if(!raw)return null;
    if(node.matches('.historicalFigureImage')){
        const marks=[...raw.matchAll(figureImagePattern())],part=visualParts(raw)[0];
        const mark=marks.find((m,i)=>figureImageId(m[3],part.id,i)===node.dataset.subfigure);
        return mark?':::subfigure\n'+figureImageMarkup(mark[1],mark[2],mark[3],'subfig-'+uid())+'\n:::':null
    }
    return remapCopiedObjects(raw,null,true)
}
function historicalSelection(scope=document){
    const s=getSelection();if(!s?.rangeCount||s.isCollapsed)return null;
    const r=s.getRangeAt(0),node=r.startContainer,host=(node.nodeType===1?node:node.parentElement)?.closest('.historyPreview');
    return host&&scope.contains(host)&&host.contains(r.endContainer)&&host.getClientRects().length?s:null
}
function historicalSelectionClipboard(r,fallback=''){
    if(!r)return null;
    const element=n=>n.nodeType===1?n:n.parentElement;
    const host=element(r.startContainer).closest('.historyPreview');
    if(!host)return null;
    const additionsOnly=!!element(r.startContainer).closest('.historyAdditionsOnly')||!!host.querySelector('.historyAdditionsOnly');
    const visible=n=>!additionsOnly||!n.closest('.historyRemoved,.historyDeletedPart');
    const area=element(r.startContainer).closest('.historicalMarkdown');
    // A selection confined to a caption, cell or prose fragment is inline.
    if(area?.contains(r.endContainer))return objectTransferClipboard(visible(area)?selectionMarkdown(r,area,additionsOnly):'');
    const chunks=[];
    for(const group of host.querySelectorAll('.historyDiffHeading:not(.historyNotesHeading),.viewportDiffPart')){
        if(!visible(group)||!rangeContent(r,group))continue;
        if(group.matches('.historyDiffHeading')){
            const raw=selectionMarkdown(r,group,additionsOnly);if(raw)chunks.push(raw);continue
        }
        const objects=[...group.querySelectorAll('.historicalObject')];
        if(objects.length){
            for(const object of objects){
                if(!visible(object)||!rangeContent(r,object))continue;
                const start=element(r.startContainer).closest('.historyRemoved'),end=element(r.endContainer).closest('.historyRemoved');
                const removed=!!object.closest('.historyRemoved')||!!(start&&start===end&&object.contains(start));
                const raw=historicalObjectSource(object,removed);
                if(raw)chunks.push(raw)
            }
        }else for(const md of group.querySelectorAll('.historicalMarkdown')){
            if(!visible(md))continue;
            const raw=selectionMarkdown(r,md,additionsOnly);if(raw)chunks.push(raw)
        }
    }
    if(!chunks.length)return fallback;
    const raw=chunks.join('\n\n').replace(refPattern(),(m,k)=>['embed','endembed'].includes(k)?'':m);
    return objectTransferClipboard(remapCopiedObjects(raw,null,true))
}
function liveReadOnlySelectionRoot(){
    const s=getSelection(),node=s?.anchorNode;
    const root=node&&(node.nodeType===1?node:node.parentElement)?.closest('.visualDocument');
    const owner=root||activeMixedDocument;
    return owner?.isConnected&&!canEditControl(owner)&&owner._readSelectionRange?.()?owner:null
}
function historicalClipboardMenu(scope){
    const selection=historicalSelection(scope),range=selection?.getRangeAt(0).cloneRange(),raw=selection?null:historicalObjectClipboard(scope);
    const fallback=selection?.toString()||'';
    const items=[['复制',()=>writeEditorClipboard(range?historicalSelectionClipboard(range,fallback):objectTransferClipboard(raw)),!range&&!raw]];
    const handoff=contextCopyItem({target:selection?.anchorNode?.parentElement||selectedHistoricalObject||scope});if(handoff)items.push(handoff);
    if(!selection&&selectedHistoricalObject){
        const node=selectedHistoricalObject,formula=node.matches('.historicalMath[data-tex]')?node:node.querySelector('.mathscroll.historicalMath[data-image-tex]');
        if(formula)items.push(formulaImageMenuItem(formula.dataset.imageTex??formula.dataset.tex,formula.tagName==='DIV'))
    }
    return items
}
document.addEventListener('paste',e=>{
    if(!e.clipboardData?.getData('text/plain').startsWith(SECTION_CLIPBOARD)||!editorEventContext(e))return;
    const row=e.target.closest?.('.treeNavRow');
    if(row&&nav.contains(row)&&!panes[active]?.history){e.preventDefault();e.stopImmediatePropagation();pasteSection(find(row.dataset.nodeId),e.clipboardData.getData('text/plain'));return}
    if(e.target.closest?.('.visualDocument,.editableHeading,.treeNavRow')){e.preventDefault();e.stopImmediatePropagation();showToast('请在目录中选择粘贴位置')}
},true);
document.addEventListener('copy',e=>{
    if(!editorEventContext(e))return;
    if(!e.clipboardData||e.target.closest?.('input,textarea,select,math-field'))return;
    const selection=historicalSelection(),live=liveReadOnlySelectionRoot();
    const value=selection?historicalSelectionClipboard(selection.getRangeAt(0),selection.toString()):live?live._readSelectionClipboard():objectTransferClipboard(historicalObjectClipboard(document));
    if(value==null)return;
    e.clipboardData.setData('text/plain',value);
    localClipboard=value;localClipboardPreferred=false;e.preventDefault();e.stopImmediatePropagation()
},true);
document.addEventListener('pointerdown',e=>{if(!isActionSurface(e.target))clearHistoricalObject()},true);
document.addEventListener('focusin',e=>{if(selectedHistoricalObject&&!selectedHistoricalObject.contains(e.target)&&!isActionSurface(e.target))clearHistoricalObject()},true);
document.addEventListener('click',e=>{
    const target=historicalObjectTarget(e.target),scope=target?.closest('.historyPreview');
    if(target&&!historicalSelection(scope))selectHistoricalObject(target)
});
document.addEventListener('contextmenu',e=>{
    const scope=e.target.closest('.historyPreview');if(!scope)return;
    const target=historicalObjectTarget(e.target);
    if(!historicalSelection(scope)&&target)selectHistoricalObject(target);
    if(touchContextEvent(e))return;
    const items=historicalClipboardMenu(scope);if(items[0][2])return;
    e.preventDefault();menuAt(e,items)
});
document.addEventListener('keydown',e=>{
    if(!selectedHistoricalObject?.isConnected||!editorEventContext(e))return;
    if(e.key==='Escape'){clearHistoricalObject();scheduleToolbarUpdate()}
    else if(e.key==='Delete'||e.key==='Backspace'){e.preventDefault();e.stopPropagation()}
},true);
function editorClipboardMenu(e){
    const doc=e.target.closest('.visualDocument');
    if(doc?._clipboardMenu)return doc._clipboardMenu(e);
    const input=e.target.closest('input.editableTitle,input:not([readonly]),textarea:not([readonly])');
    if(!input||typeof input.selectionStart!=='number')return [];
    const a=input.selectionStart,b=input.selectionEnd;
    const put=txt=>{if(!input.isConnected||!canEditControl(input))return;preserveClipboardViewport(input);focusEditorControl(input,{preventScroll:true});input.setRangeText(txt,a,b,'end');input.dispatchEvent(new Event('input',{bubbles:true}))};
    return [['剪切',async()=>{await writeEditorClipboard(input.value.slice(a,b));put('')},a===b],['复制',()=>writeEditorClipboard(input.value.slice(a,b)),a===b],['粘贴',async()=>{const t=await readEditorClipboard();if(t!=null)put(t);else showToast('无法读取剪贴板，请使用系统粘贴')}]];
}
const FLOATING_TOOLS_KEY='wb:floating-tools:v2';
let floatingToolsEnabled=(()=>{try{const stored=localStorage.getItem(FLOATING_TOOLS_KEY);if(stored!==null)return stored==='1'}catch{}return matchMedia('(pointer:coarse)').matches||innerWidth<=760})();
const MORE_TOOL='更多操作';
const MORE_ACTIONS=new Set(['分屏打开','复制上下文','复制为图片','复制章节','粘贴章节','添加公式','添加独立公式','插入图片','删除图片','删除组图','删除表格','删除独立公式','插入交叉引用','插入空行','删除空行','添加子图题','编辑子图题','仅显示子图编号','删除子图题']);
const mobileMathQuery=matchMedia('(pointer:coarse), (max-width:760px)');
// The system IME is an explicit mobile tool, not a side effect of a caret,
// logical range or MathLive focus.
let mobileKeyboardRequested=false,systemKeyboardOwner=null;
const systemKeyboardControls='.richText,.editableTitle,.subfigureCaptionInput,.rangeInput,math-field';
function systemKeyboardPolicy(node,editable=true){
    if(!mobileMathQuery.matches)return;
    // Android Chromium's manual policy bypasses restartInput() when the
    // input type/node changes. A visible keyboard may then send hardware-like
    // key events but not composition/commitText. Keep native text controls
    // on the automatic policy, using inputmode=none only while closed.
    if(node.matches('math-field')){
        if(node.getAttribute('virtualkeyboardpolicy')!=='manual')node.setAttribute('virtualkeyboardpolicy','manual')
    }else if(node.hasAttribute('virtualkeyboardpolicy'))node.removeAttribute('virtualkeyboardpolicy');
    const mode=editable&&mobileKeyboardRequested&&node===systemKeyboardOwner?'text':'none';
    if(node.inputMode!==mode)node.inputMode=mode;
}
function updateSystemKeyboardTarget(node){
    if(!node?.isConnected||!node.matches(systemKeyboardControls))return;
    const editable=canEditControl(node)&&(!node.matches('math-field')||node===activeEditorControl);
    systemKeyboardPolicy(node,editable&&(!node.matches('math-field')||mathKeyboardPolicy(editable)==='manual'));
    if(node.matches('math-field'))syncMathKeyboardInput(node,mathKeyboardPolicy(editable),editable)
}
function prepareSystemKeyboardTarget(node){
    if(!mobileMathQuery.matches||!node?.matches(systemKeyboardControls))return;
    const old=systemKeyboardOwner;systemKeyboardOwner=node;
    if(old!==node)updateSystemKeyboardTarget(old);
    updateSystemKeyboardTarget(node)
}
for(const event of ['pointerdown','focusin'])document.addEventListener(event,e=>{
    const target=e.target.closest?.(systemKeyboardControls);
    if(target)prepareSystemKeyboardTarget(target)
},true);
function systemKeyboardTarget(){
    const scope=dialog.open?dialog:paneBox.children[active];
    if(!scope)return null;
    const object=scope.querySelector('.selectedImage,.selectedObject')?.closest('.visualDocument');
    if(object?._focusObjectInput?.())return document.activeElement;
    const mixed=activeMixedDocument?.isConnected&&scope.contains(activeMixedDocument)&&canEditControl(activeMixedDocument)?activeMixedDocument:null;
    if(mixed){mixed._focusMixedForEdit?.();return document.activeElement}
    const s=getSelection();
    const focus=document.activeElement;
    if(scope.contains(focus)&&focus.matches(systemKeyboardControls)&&canEditControl(focus)&&!focus.readOnly&&(!focus.matches('.richText')||focus.isContentEditable)){prepareSystemKeyboardTarget(focus);return focus}
    const area=s?.rangeCount?localRangeArea(s.getRangeAt(0)):null;
    if(area&&scope.contains(area)&&canEditControl(area)){const range=s.getRangeAt(0).cloneRange();activateEditorControl(area);prepareSystemKeyboardTarget(area);area.focus({preventScroll:true});s.removeAllRanges();s.addRange(range);return area}
    const bounds=scope.getBoundingClientRect(),target=[...scope.querySelectorAll('.richText,.editableTitle')].find(n=>{if(!canEditControl(n))return false;const r=n.getBoundingClientRect();return r.height&&r.bottom>Math.max(0,bounds.top)&&r.top<Math.min(innerHeight,bounds.bottom)});
    if(target){activateEditorControl(target);prepareSystemKeyboardTarget(target);target.focus({preventScroll:true});return target}
    return null
}
function syncSystemKeyboardControls(){
    updateSystemKeyboardTarget(systemKeyboardOwner);
    const b=$('systemKeyboardToggle');if(b){
        b.hidden=!mobileMathQuery.matches;
        b.classList.remove('active');
        b.removeAttribute('aria-pressed');
        b.setAttribute('aria-label','弹出键盘')
    }
}
function showSystemKeyboard(){
    if(!mobileMathQuery.matches)return;
    if(!dialog.open&&!requireEditAccess(document.activeElement))return;
    clearTimeout(keyboardGeometryTimer);
    const vk=navigator.virtualKeyboard,focus=document.activeElement,previousInputMode=focus?.inputMode,opening=!mobileKeyboardRequested;
    mobileKeyboardRequested=true;syncSystemKeyboardControls();
    const target=systemKeyboardTarget();
    if(!target){mobileKeyboardRequested=false;syncSystemKeyboardControls();showToast('请先选择可编辑的内容');return}
    prepareSystemKeyboardTarget(target);
    if(target.matches('math-field')&&document.activeElement!==target){
        target.shadowRoot?.querySelector('[part="keyboard-sink"]')?.focus({preventScroll:true})
    }
    // The explicit opening gesture is the only place we may reattach an
    // input connection. Never blur an active composition or reset its range.
    if(target===focus&&!editorComposing&&!target.matches('math-field')&&(opening||previousInputMode==='none'||!observedSystemKeyboard)){
        const s=getSelection(),r=s?.rangeCount?s.getRangeAt(0).cloneRange():null;
        const start=target.selectionStart,end=target.selectionEnd;
        target.blur();target.focus({preventScroll:true});
        if(r&&target.contains(r.startContainer)&&target.contains(r.endContainer)){s.removeAllRanges();s.addRange(r)}
        if(start!=null&&end!=null)target.setSelectionRange(start,end)
    }
    if(target.matches('.richText')&&!editorComposing){
        const s=getSelection();
        if(!s?.rangeCount||!target.contains(s.anchorNode)||!target.contains(s.focusNode)){
            const r=document.createRange();r.selectNodeContents(target);r.collapse(false);
            if(target.lastElementChild?.matches('p,div')){r.selectNodeContents(target.lastElementChild);r.collapse(false)}
            s?.removeAllRanges();s?.addRange(r)
        }
    }
    // Only request opening. Android's IME owns the dismissal action.
    if(vk&&target.matches('math-field')){try{vk.show()}catch{}}
    scheduleToolbarUpdate()
}
let observedSystemKeyboard=false,keyboardGeometryTimer=0;
function observeSystemKeyboard(){
    if(!mobileMathQuery.matches)return;
    const v=visualViewport;if(!v||Math.abs(v.scale-1)>.01)return;
    const visible=(navigator.virtualKeyboard?.boundingRect?.height||0)>100||innerHeight-v.height>120;
    if(visible){observedSystemKeyboard=true;clearTimeout(keyboardGeometryTimer);return}
    if(!observedSystemKeyboard)return;
    clearTimeout(keyboardGeometryTimer);
    keyboardGeometryTimer=setTimeout(()=>{
        const v=visualViewport;
        if(!v||Math.abs(v.scale-1)>.01||(navigator.virtualKeyboard?.boundingRect?.height||0)>100||innerHeight-v.height>120)return;
        observedSystemKeyboard=false;
        if(mobileKeyboardRequested){
            mobileKeyboardRequested=false;syncSystemKeyboardControls();
        }
    },120)
}
visualViewport?.addEventListener('resize',observeSystemKeyboard);
navigator.virtualKeyboard?.addEventListener('geometrychange',observeSystemKeyboard);
mobileMathQuery.addEventListener('change',()=>{
    systemKeyboardOwner=null;observedSystemKeyboard=false;mobileKeyboardRequested=false;
    for(const n of document.querySelectorAll(systemKeyboardControls)){
        if(n.matches('.rangeInput'))systemKeyboardPolicy(n,canEditControl(n));
        else setEditorControlMode(n)
    }
    syncSystemKeyboardControls()
});

function editorEnterAction(e){
    if(e.key!=='Enter'||e.ctrlKey||e.metaKey||e.altKey||e.isComposing||e.keyCode===229)return null;
    return e.target.closest?.('.blankNoteDialog')&&!mobileMathQuery.matches&&!e.shiftKey?'save':'break'
}
let mobileMathKeyboardEnabled=false;
function mathKeyboardPolicy(editable){return editable&&(!mobileMathQuery.matches||mobileMathKeyboardEnabled)?'auto':'manual'}
function syncMathKeyboardInput(node,policy,editable){
    const sink=node.shadowRoot?.querySelector('[part="keyboard-sink"]');
    const mode=editable&&mobileMathQuery.matches&&policy==='manual'&&mobileKeyboardRequested&&node===systemKeyboardOwner?'text':'none';
    if(sink){if(sink.inputMode!==mode)sink.inputMode=mode;if(mobileMathQuery.matches&&sink.getAttribute('virtualkeyboardpolicy')!=='manual')sink.setAttribute('virtualkeyboardpolicy','manual')}
}
function toggleMobileMathKeyboard(){
    const field=document.activeElement?.closest('math-field');
    mobileMathKeyboardEnabled=!mobileMathKeyboardEnabled;
    if(activeEditorControl?.isConnected)setEditorControlMode(activeEditorControl);
    if(!mobileMathKeyboardEnabled)window.mathVirtualKeyboard?.hide();
    else if(field&&canEditControl(field)){focusEditorControl(field);window.mathVirtualKeyboard?.show()}
    scheduleToolbarUpdate()
}
function proseBoldAction(target){
    const area=target?.closest('.richText'),s=getSelection();
    if(!area?.closest('.part-text')||!canEditControl(area)||target.closest('math-field')||!s?.rangeCount)return null;
    const range=s.getRangeAt(0);
    if(!area.contains(range.commonAncestorContainer))return null;
    const saved=range.cloneRange();
    return [document.queryCommandState('bold')?'取消加粗':'加粗',()=>{
        if(!area.isConnected||!canEditControl(area)||!area.contains(saved.commonAncestorContainer))return;
        focusEditorControl(area,{preventScroll:true});
        s.removeAllRanges();s.addRange(saved);
        document.execCommand('bold');
    }]
}
function toolbarMoreItems(items,context=toolbarContext()){
    const result=items.filter(i=>MORE_ACTIONS.has(i[0]));
    const bold=proseBoldAction(context?.event.target);
    if(bold)result.unshift(bold);
    if(mobileMathQuery.matches&&canEditControl(context?.event.target))result.push([mobileMathKeyboardEnabled?'关闭公式键盘':'开启公式键盘',toggleMobileMathKeyboard]);
    return result
}
const readOnlyActions=new Set(['复制上下文','复制为图片','复制章节','复制','复制交叉引用','复制批注','复制正文（含公式源码）','复制对象源码','复制公式','高级：复制源码','当前页定位','分屏打开','定位批注','查看原图','打开批注','展开内容','折叠内容','展开下级','折叠下级','保存','打开历史','查看差异','复制版本 ID','恢复版本','展开版本组','折叠版本组','设置版本名称','清除版本名称']);
// Annotation editing is independent of the global thesis editing switch.
function annotationControl(node){return !!(node?._noteEditor||node?.closest?.('.visualDocument')?._internalObjects)}
function canEditAnnotation(id=null,target=null){
    if(target?.closest?.('.historyPreview,.historicalPane')||!dialog.open&&panes[active]?.history)return false;
    return guestOwnsNote(id)
}
function canEditControl(node){
    if(node?.closest?.('.historyPreview,.historicalPane'))return false;
    if(annotationControl(node))return guestOwnsNote(node?.closest?.('.visualDocument')?._owner??dialog?._noteId);
    return !guestEditor
}
function annotationActionAllowed(label,target){
    if(label==='新建批注')return canEditAnnotation(null,target);
    const id=target?.closest?.('[data-note-id]')?.dataset.noteId||target?.closest?.('.annotationNavRow')?.dataset.nodeId||
        (annotationControl(target)?target.closest?.('.visualDocument')?._owner??dialog?._noteId:null)||selectedNoteId;
    if(label==='删除批注')return !!id&&canEditAnnotation(id,target);
    return !!id&&!!target?.closest?.(noteLabelSelector)&&['剪切','解除绑定','移除此处标记'].includes(label)&&canEditAnnotation(id,target)
}
function permissionMenuItems(items,target){
    return items.map(([name,fn,disabled,checked])=>[name,fn,!!disabled||
        !(readOnlyActions.has(name)||annotationActionAllowed(name,target)||
          (['撤销','重做'].includes(name)?dialog.open&&canEditControl(target)||canUndoEntry(name==='重做'):canEditControl(target)&&name!=='删除批注'&&name!=='新建批注')),checked])
}
function requireEditAccess(target=null){
    if(!dialog.open&&panes[active]?.history){showToast('历史版本只读，请切换到当前文档');return false}
    if(canEditControl(target))return true;
    showToast('没有编辑此内容的权限');return false
}
// Only the active body input receives native editing privileges.
const editorControls='.richText,.editableTitle,.subfigureCaptionInput,math-field';
let activeEditorControl=null,activeMixedDocument=null,activeAcademicTable=null;
function nativeControlEditable(node){
    return canEditControl(node)&&(node===activeEditorControl||annotationControl(node)&&!node.matches('math-field'))
}
function activateEditorControl(node){
    if(!node?.matches?.(editorControls)||!canEditControl(node))return false;
    if(activeEditorControl!==node){
        const previous=activeEditorControl;activeEditorControl=node;
        if(previous?.isConnected)setEditorControlMode(previous)
    }
    setEditorControlMode(node);return true
}
function releaseEditorControl(){
    const previous=activeEditorControl;activeEditorControl=null;
    if(previous?.isConnected)setEditorControlMode(previous)
}
function activateFormulaEditor(field){if(field?.matches('math-field'))activateEditorControl(field)}
function focusEditorControl(node,options){
    if(!node)return;
    activateEditorControl(node);node.focus(options)
}
for(const type of ['pointerdown','focusin'])document.addEventListener(type,e=>{
    if(type==='pointerdown'&&e.button!==0)return;
    const field=e.target.closest?.(editorControls);
    if(field&&canEditControl(field))activateEditorControl(field);
    else if(!isActionSurface(e.target)&&!e.target.closest?.('.documentScopeButton')&&activeEditorControl)releaseEditorControl()
},true);
function setEditorControlMode(node){
    const nativeEditable=nativeControlEditable(node);
    if(node.matches('.richText')){
        // Inactive prose is not an editing host. Do not mark its content as
        // an atomic contenteditable=false island inside selection walkers.
        if(nativeEditable){if(node.contentEditable!=='true')node.contentEditable='true'}
        else if(node.hasAttribute('contenteditable'))node.removeAttribute('contenteditable');
        if(node.tabIndex!==0)node.tabIndex=0;
        if(node.getAttribute('aria-readonly')!==String(!nativeEditable))node.setAttribute('aria-readonly',String(!nativeEditable));
        if(mobileMathQuery.matches)systemKeyboardPolicy(node,nativeEditable);else if(nativeEditable)node.removeAttribute('inputmode');else node.setAttribute('inputmode','none')
    }else if(node.matches('.editableTitle,.subfigureCaptionInput')){
        if(node.readOnly===nativeEditable)node.readOnly=!nativeEditable;
        if(mobileMathQuery.matches)systemKeyboardPolicy(node,nativeEditable);else if(nativeEditable)node.removeAttribute('inputmode');else node.setAttribute('inputmode','none')
    }else if(node.matches('math-field')){
        const policy=mathKeyboardPolicy(nativeEditable);
        systemKeyboardPolicy(node,nativeEditable&&policy==='manual');
        if(node.hasAttribute('read-only')===nativeEditable)node.toggleAttribute('read-only',!nativeEditable);
        if(node.getAttribute('math-virtual-keyboard-policy')!==policy)node.setAttribute('math-virtual-keyboard-policy',policy);
        if(customElements.get('math-field')){
            if(node.readOnly===nativeEditable)node.readOnly=!nativeEditable;
            if(node.mathVirtualKeyboardPolicy!==policy)node.mathVirtualKeyboardPolicy=policy;
            syncMathKeyboardInput(node,policy,nativeEditable)
        }
        const label=nativeEditable?'可编辑数学公式':'数学公式';
        if(node.getAttribute('aria-label')!==label)node.setAttribute('aria-label',label);
        if(node.tabIndex!==0)node.tabIndex=0
    }
}
splitDesktop.addEventListener('change',()=>{
    if(splitDesktop.matches&&[...paneBox.children].some(p=>p._startupDeferred))renderPanes(false,true)
});
// These guards also cover native paste/drop/delete shortcuts and touch gestures.
for(const type of ['beforeinput','cut','paste','drop','dragstart'])document.addEventListener(type,e=>{
    if(canEditControl(e.target)||!e.target.closest?.('.visualDocument,.editableTitle,.navrow'))return;
    e.preventDefault();e.stopImmediatePropagation()
},true);
let toolbarTarget=null,toolbarPoint=null;
let toolbarShortcutText='';
const toolPaths={
    keyboard:'<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h1m4 0h1m4 0h1M6 12h1m4 0h1m4 0h1M7 16h10"/>',
    cut:'<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="m8.2 8.2 12 12M8.2 15.8 20 4"/>',
    copy:'<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
    paste:'<rect x="5" y="5" width="14" height="16" rx="2"/><rect x="9" y="3" width="6" height="4" rx="1" fill="white"/><path d="M9 13h6m-6 4h6"/>',
    note:'<path d="M20 15a3 3 0 0 1-3 3H9l-5 3V6a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3zM9 10h6m-3-3v6"/>',
    speaker:'<path d="M3 9h4l5-4v14l-5-4H3zM16 8a6 6 0 0 1 0 8M19 5a10 10 0 0 1 0 14"/>',
    voice:'<rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5M8 22h8"/>',
    noteDelete:'<path d="M20 15a3 3 0 0 1-3 3H9l-5 3V6a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3zM9 10h6"/>',
    insert:'<path d="M5 3h10l4 4v13H5zM15 3v5h4M9 14h6m-3-3v6"/>',
    undo:'<path d="M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3"/>',
    redo:'<path d="m15 14 5-5-5-5m5 5H10a6 6 0 0 0 0 12h3"/>',
    more:'<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
    toolbar:'<rect x="3" y="6" width="18" height="12" rx="3"/><path d="M7 10v4m5-4v4m5-4v4"/>'
};
function setToolIcon(button,name){
    button.innerHTML='<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+toolPaths[name]+'</svg>';
}
function toolIcon(button,name,label){
    setToolIcon(button,name);
    button.removeAttribute('title');button.setAttribute('aria-label',label);installToolHint(button);return button
}
let hintButton=null,hintTouch=false,hintTimer=0,hintDismiss=0;
function hideToolHint(){
    clearTimeout(hintTimer);clearTimeout(hintDismiss);hintButton=null;$('toolHint').hidden=true
}
function positionToolHint(){
    if(!hintButton)return;
    const tip=$('toolHint');
    if(!hintButton.isConnected||!hintButton.getClientRects().length){hideToolHint();return}
    const v=window.visualViewport,w=v?.width||innerWidth,h=v?.height||innerHeight,ox=v?.offsetLeft||0,oy=v?.offsetTop||0;
    const scale=hintButton.closest('#floatingTools')&&matchMedia('(pointer: coarse), (max-width: 760px)').matches?1/(v?.scale||1):1;
    tip.style.transformOrigin='top left';tip.style.transform=scale===1?'':`scale(${scale})`;
    const r=hintButton.getBoundingClientRect(),tw=tip.offsetWidth*scale,th=tip.offsetHeight*scale,pad=4*scale,gap=8*scale,above=r.top-th-gap;
    tip.style.left=Math.max(ox+pad,Math.min(r.left+(r.width-tw)/2,ox+w-tw-pad))+'px';
    tip.style.top=Math.max(oy+pad,Math.min(above>=oy+pad?above:r.bottom+gap,oy+h-th-pad))+'px'
}
function showToolHint(button,touch){
    hideToolHint();hintButton=button;hintTouch=touch;
    const tip=$('toolHint'),host=button.closest('dialog')||document.body;
    if(tip.parentElement!==host)host.append(tip);
    tip.textContent=button.getAttribute('aria-label')+(touch?'':button.dataset.shortcutHint||'')+(button.dataset.tool==='语音批注'?' · 长按选择麦克风':'');
    tip.hidden=false;positionToolHint()
}
function installToolHint(button){
    let press=null,suppressClick=false;
    button.addEventListener('pointerenter',e=>{
        if(e.pointerType==='touch'||press)return;
        hideToolHint();hintTimer=setTimeout(()=>showToolHint(button,false),350)
    });
    button.addEventListener('pointerleave',e=>{if(e.pointerType!=='touch'&&!press)hideToolHint()});
    button.addEventListener('pointerdown',e=>{
        hideToolHint();suppressClick=false;
        const voice=button.dataset.tool==='语音批注';
        if(e.pointerType!=='touch'&&(!voice||e.button!==0))return;
        press={id:e.pointerId,x:e.clientX,y:e.clientY,fired:false};
        try{button.setPointerCapture(e.pointerId)}catch{}
        hintTimer=setTimeout(()=>{
            if(!press)return;
            press.fired=true;suppressClick=true;
            if(voice)showMicrophones(button);
            else showToolHint(button,true)
        },500)
    });
    button.addEventListener('pointermove',e=>{
        if(press&&e.pointerId===press.id&&Math.hypot(e.clientX-press.x,e.clientY-press.y)>10){
            clearTimeout(hintTimer);suppressClick=true;press=null;hideToolHint()
        }
    });
    for(const type of ['pointerup','pointercancel','lostpointercapture'])button.addEventListener(type,e=>{
        if(!press||e.pointerId!==press.id)return;
        clearTimeout(hintTimer);const fired=press.fired;press=null;
        if(fired){suppressClick=true;hintDismiss=setTimeout(hideToolHint,1400)}
        else if(type!=='pointerup'){suppressClick=true;hideToolHint()}
        else if(button.getAttribute('aria-disabled')!=='true'&&(button.id==='systemKeyboardToggle'||['剪切','复制','粘贴','新建批注','语音批注'].includes(button.dataset.tool)&&([...document.querySelectorAll('.visualDocument')].some(d=>d._mixedRange?.())||toolbarContext()?.event.target.closest('.selectedInlineObject,.selectedObject,.selectedImage')))){
            // Chromium may suppress the compatibility click after dragging
            // a touch selection. Execute the short tap once on pointerup.
            button.click();suppressClick=true
        }
    });
    button.addEventListener('contextmenu',e=>{e.preventDefault();e.stopPropagation()});
    button.addEventListener('click',e=>{
        if(suppressClick||button.getAttribute('aria-disabled')==='true'){
            suppressClick=false;e.preventDefault();e.stopImmediatePropagation();return
        }
        hideToolHint()
    },true);
    button.addEventListener('focus',()=>{if(!press&&button.matches(':focus-visible'))showToolHint(button,false)});
    button.addEventListener('blur',()=>{if(hintButton===button&&!hintTouch)hideToolHint()})
}
function rememberToolbarTarget(e){
    if(!e.target?.closest||isActionSurface(e.target))return;
    if(e.target.closest('.pane,.navrow,#dialog')){toolbarTarget=e.target;toolbarPoint={x:e.clientX,y:e.clientY}}
}
function localRangeArea(r){
    if(!r)return null;
    const a=(r.startContainer.nodeType===Node.ELEMENT_NODE?r.startContainer:r.startContainer.parentElement)?.closest('.richText');
    return a?.contains(r.endContainer)?a:null
}
function toolbarContext(){
    const scope=dialog.open?dialog:paneBox.children[active];
    if(!scope)return null;
    const historical=scope.querySelector('.historyPreview');
    if(historical)return {event:{target:historical,useCurrentSelection:true},explicit:null};
    const usable=t=>t?.isConnected&&scope.contains(t)&&t.getClientRects().length;
    let target=usable(toolbarTarget)?toolbarTarget:null;
    const s=getSelection(),r=s?.rangeCount?s.getRangeAt(0):null;
    const rangeTarget=r&&(r.startContainer.nodeType===Node.ELEMENT_NODE?r.startContainer:r.startContainer.parentElement)?.closest('.richText');
    const mixedDoc=activeMixedDocument?.isConnected&&scope.contains(activeMixedDocument)?activeMixedDocument:null;
    const selected=scope.querySelector('.selectedNoteLabel')||scope.querySelector('.selectedImage,.selectedObject,.selectedInlineObject'),focus=document.activeElement;
    if(focus?.matches('.annotationRow')&&usable(focus))target=focus;
    else if(selected?.classList.contains('selectedNoteLabel')&&usable(selected))target=selected;
    else if(mixedDoc&&usable(mixedDoc))target=localRangeArea(mixedDoc._mixedRange())||mixedDoc;
    else if(usable(rangeTarget)&&!r.collapsed&&!canEditControl(rangeTarget))target=rangeTarget;
    else if(selected&&usable(selected))target=selected;
    else if(usable(focus)&&focus.matches('.figureEmptyRow,.figureRowBreak,.figureImageGap'))target=focus;
    else if(usable(focus)&&focus.matches('math-field'))target=focus;
    else if(usable(rangeTarget)&&(!target||target.closest('.richText')===rangeTarget||focus===rangeTarget))target=rangeTarget;
    else if(usable(focus)&&focus.matches('input,textarea,math-field,.richText'))target=focus;
    else if(!target||target.closest('.toolbar,button:not(.objectNoteMarker,.freeNoteMarker,.figureRowBreak,.figureImageGap),.noteResizeHandle'))target=[...scope.querySelectorAll('.richText,.visualDocument,.page')].find(t=>usable(t)&&t.matches('.richText'))||scope.querySelector('.visualDocument,.page')||scope;
    const rect=target.getBoundingClientRect();
    const rr=mixedDoc?._mixedRange()?.getBoundingClientRect()||(r&&rangeTarget===target?(r.collapsed?caretBounds(r):r.getBoundingClientRect()):null);
    const x=rr?.height?rr.left+rr.width/2:target===toolbarTarget&&toolbarPoint?toolbarPoint.x:rect.left+Math.min(rect.width/2,60);
    const y=rr?.height?rr.top+rr.height/2:target===toolbarTarget&&toolbarPoint?toolbarPoint.y:rect.top+Math.min(rect.height/2,16);
    let explicit=null;
    for(let a=target;a&&scope.contains(a);a=a.parentElement)if(a._contextTarget){explicit=a._contextTarget();break}
    return {event:{target,clientX:x,clientY:y,useCurrentSelection:true},explicit}
}
function currentToolbarItems(preview=false,c=toolbarContext()){
    if(nativeUiSelection())return [];
    const treeRow=!dialog.open&&document.activeElement?.closest('.treeNavRow.selected');
    if(treeRow&&nav.contains(treeRow)&&!panes[active]?.history){
        const n=find(treeRow.dataset.nodeId);
        if(n)return permissionMenuItems(treeNodeMenu(n),treeRow);
    }
    if(!c)return [];
    c.event.preview=preview;
    c.event.mobileToolbar=mobileMathQuery.matches;
    const items=simpleContextMenu(c.event,c.explicit);
    if(!publicEditor){
        const root=c.event.target.closest('.visualDocument')||(dialog.open&&dialog.querySelector('.visualDocument'));
        const record=root?._recordButton;
        const create=items.find(i=>i[0]==='新建批注');
        if(record&&canEditControl(root))items.push(['语音批注',()=>record.click(),record.disabled]);
        else if(!dialog.open&&create)items.push(['语音批注',()=>{
            if(!navigator.mediaDevices?.getUserMedia||!window.MediaRecorder)return showToast('请使用支持录音的浏览器并通过 localhost 或 HTTPS 打开');
            create[1]();
            const button=dialog.open&&dialog.querySelector('.visualDocument')?._recordButton;
            if(button){button.dataset.quick='1';button.click()}
        },create[2]])
    }
    const row=!dialog.open&&document.activeElement?.closest('.annotationRow');
    if(row&&paneBox.children[active]?.contains(row)&&find(row.dataset.noteId)&&!items.some(i=>i[0]==='删除批注'))items.push(['删除批注',()=>deleteNode(find(row.dataset.noteId)),!canEditAnnotation(row.dataset.noteId,row)]);
    return items
}
function toolbarAction(label){
    if(!canEditControl(toolbarContext()?.event.target)&&!readOnlyActions.has(label)&&!annotationActionAllowed(label,toolbarContext()?.event.target)){requireEditAccess();return}
    const item=currentToolbarItems().find(i=>i[0]===label);
    if(item&&!item[2])item[1]();
    else showToast(['剪切','复制'].includes(label)?'请先选中文本或对象':'请先定位正文或对象');
}
function canUndoEntry(redo){const entry=(redo?redoStack:undoStack).at(-1);return !!entry&&(!guestEditor||entry.annotationOnly||reviewOnlyUndo(redo))}
function toolbarUndo(redo){
    if(!dialog.open&&panes[active]?.history)return;
    const root=dialog.open&&dialog.querySelector('.visualDocument');
    if(root?!canEditControl(root):!canUndoEntry(redo))return;
    if(root?._draftHistory)root._draftHistory(redo);
    else if(!dialog.open)undo(redo)
}
function toolbarMore(){
    const m=$('menu'),anchor=$('toolbarMore');
    if(!m.hidden&&m._toolbarAnchor===anchor){m.hidden=true;return}
    menuAt({},toolbarMoreItems(currentToolbarItems()),anchor)
}
function positionToolbarMore(){
    const m=$('menu'),anchor=m._toolbarAnchor;if(m.hidden||!anchor)return;
    if(!anchor.getClientRects().length){m.hidden=true;return}
    const {w,h,ox,oy,scale,pad}=menuViewport(m);
    const r=anchor.getBoundingClientRect(),gap=6*scale;
    m.style.maxHeight=Math.max(0,Math.max(r.top-oy,oy+h-r.bottom)/scale-10)+'px';
    const mw=m.offsetWidth*scale,mh=m.offsetHeight*scale,above=r.top-mh-gap;
    m.style.left=Math.max(ox+pad,Math.min(r.right-mw,ox+w-mw-pad))+'px';
    m.style.top=Math.max(oy+pad,Math.min(above>=oy+pad?above:r.bottom+gap,oy+h-mh-pad))+'px'
}
function positionFloatingTools(){
    const bar=$('floatingTools');if(bar.hidden)return;
    const v=window.visualViewport,w=v?.width||innerWidth,h=v?.height||innerHeight,ox=v?.offsetLeft||0,oy=v?.offsetTop||0;
    const mobile=matchMedia('(pointer: coarse), (max-width: 760px)').matches;
    // VisualViewport dimensions are in layout CSS pixels. Counteract native pinch zoom for the dock only.
    const scale=mobile?1/(v?.scale||1):1;
    bar.style.transformOrigin='top left';bar.style.transform=scale===1?'':`scale(${scale})`;
    // Fixed auto-width boxes shrink to fit the space after their previous left.
    // Keep intrinsic layout width independent of the panned viewport position.
    bar.style.width=mobile?'max-content':'';
    if(mobile){
        const width=Math.max(0,Math.min(410,w/scale-12)),pad=6*scale;
        bar.style.width=width+'px';bar.style.maxWidth=width+'px';
        bar.style.transform='scale('+scale+') translateY(-100%)';
        let bottom=oy+h;
        const system=navigator.virtualKeyboard?.boundingRect;
        if(system?.height>0&&system.top>oy)bottom=Math.min(bottom,system.top);
        const keyboard=window.mathVirtualKeyboard;
        if(keyboard?.visible&&keyboard.boundingRect?.height>0)bottom=Math.min(bottom,keyboard.boundingRect.top);
        bar.style.left=Math.max(ox+pad,ox+(w-width*scale)/2)+'px';
        bar.style.top=Math.max(oy+50*scale,bottom-2*scale)+'px';
        positionToolHint();positionToolbarMore();return
    }
    bar.style.maxWidth=Math.max(0,w-16)+'px';
    let x=ox+(w-bar.offsetWidth)/2,y=oy+h-bar.offsetHeight-12;
    const scope=dialog.open?dialog:paneBox.children[active],s=getSelection(),r=s?.rangeCount?s.getRangeAt(0):null;
    const a=r&&(r.startContainer.nodeType===Node.ELEMENT_NODE?r.startContainer:r.startContainer.parentElement)?.closest('.richText');
    const selected=scope?.querySelector('.selectedNoteLabel')||scope?.querySelector('.selectedImage,.selectedObject,.selectedHistoricalObject,.selectedInlineObject'),focus=document.activeElement;
    const mixed=activeMixedDocument?.isConnected&&scope?.contains(activeMixedDocument)?activeMixedDocument._mixedRange?.():null;
    const anchor=mixed?.getBoundingClientRect()||selected?.getBoundingClientRect()||(a&&scope?.contains(a)&&(focus===a||!r.collapsed)?r.getBoundingClientRect():null)||(focus?.matches('math-field,.editableTitle')&&scope?.contains(focus)?focus.getBoundingClientRect():null);
    const visible=scope?.getBoundingClientRect();
    if(anchor&&visible&&(anchor.width||anchor.height)&&anchor.bottom>=Math.max(oy,visible.top)&&anchor.top<=Math.min(oy+h,visible.bottom)){
        x=anchor.left+anchor.width/2-bar.offsetWidth/2;
        const above=anchor.top-bar.offsetHeight-10,below=anchor.bottom+12;
        if(above>=Math.max(oy+8,visible.top))y=above;
        else if(below+bar.offsetHeight<=oy+h-8)y=below;
    }
    x=Math.max(ox+8,Math.min(x,ox+w-bar.offsetWidth-8));
    y=Math.max(oy+8,Math.min(y,oy+h-bar.offsetHeight-8));
    const palette=activeMathPalette?.getBoundingClientRect();
    if(palette&&x<palette.right&&x+bar.offsetWidth>palette.left&&y<palette.bottom&&y+bar.offsetHeight>palette.top){
        const below=Math.max(palette.bottom,anchor?.bottom||0)+10,above=palette.top-bar.offsetHeight-10;
        if(below+bar.offsetHeight<=oy+h-8)y=below;else if(above>=oy+8)y=above;
        else if(palette.right+bar.offsetWidth+8<=ox+w)x=palette.right+8;else if(palette.left-bar.offsetWidth-8>=ox)x=palette.left-bar.offsetWidth-8
    }
    bar.style.left=x+'px';bar.style.top=y+'px';
    positionToolHint();positionToolbarMore()
}
let toolbarFrame=0;
function scheduleToolbarUpdate(){
    if(toolbarFrame)return;
    toolbarFrame=requestAnimationFrame(()=>{toolbarFrame=0;if(!mouseRangeDragActive&&!editorComposing&&floatingToolsEnabled&&db){
        const bar=$('floatingTools');
        bar.hidden=dialog.open&&!dialog.querySelector('.visualDocument,.historyPreview');
        if(bar.hidden){hideToolHint();return}
        const context=toolbarContext(),editable=canEditControl(context?.event.target),items=currentToolbarItems(true,context);
        for(const b of bar.querySelectorAll('[data-tool]')){
            const label=b.dataset.tool;
            if((dialog.open?dialog.querySelector('.historyPreview'):panes[active]?.history)&&label!=='复制'){b.setAttribute('aria-disabled','true');continue}
            if(b.id==='systemKeyboardToggle'){b.setAttribute('aria-disabled','false');continue}
            if(label===MORE_TOOL){b.setAttribute('aria-disabled',String(!toolbarMoreItems(items,context).some(i=>!i[2])));continue}
            if(!editable&&!readOnlyActions.has(label)&&!annotationActionAllowed(label,context?.event.target)&&!(['撤销','重做'].includes(label)&&canUndoEntry(label==='重做'))){b.setAttribute('aria-disabled','true');continue}
            if(label==='撤销'||label==='重做'){
                const draft=dialog.open&&dialog.querySelector('.visualDocument');
                b.setAttribute('aria-disabled',String(draft?!(draft._canDraftHistory?.(label==='重做')):(!canUndoEntry(label==='重做'))||dialog.open||!(label==='撤销'?undoStack:redoStack).length));
            }else{const item=items.find(i=>i[0]===label);b.setAttribute('aria-disabled',String(!item||!!item[2]))}
        }
        positionFloatingTools()
    }})
}
function refreshFloatingTools(){
    const bar=$('floatingTools'),toggle=$('headerActions');
    document.body.classList.toggle('floatingToolsEnabled',floatingToolsEnabled);
    toggle.classList.toggle('active',floatingToolsEnabled);toggle.setAttribute('aria-pressed',String(floatingToolsEnabled));
    const label=floatingToolsEnabled?'隐藏工具栏':'显示工具栏';toggle.dataset.shortcutHint=toolbarShortcutText;toggle.setAttribute('aria-label',label);
    bar.hidden=!floatingToolsEnabled||(dialog.open&&!dialog.querySelector('.visualDocument,.historyPreview'));
    if(!floatingToolsEnabled){hideToolHint();return}
    const host=dialog.open?dialog:document.body;if(bar.parentElement!==host)host.append(bar);
    positionFloatingTools();scheduleToolbarUpdate()
}
function toggleFloatingTools(){
    floatingToolsEnabled=!floatingToolsEnabled;
    try{localStorage.setItem(FLOATING_TOOLS_KEY,floatingToolsEnabled?'1':'0')}catch{}
    $('menu').hidden=true;refreshFloatingTools();updateShortcutHints()
}
function showFloatingTools(e,items){
    rememberToolbarTarget(e);
    if(floatingToolsEnabled)refreshFloatingTools();
    const doc=e.target.closest('.visualDocument');
    // Touch range selection uses the dock, not an automatic context popup.
    // Keep explicit object/structure menus for targets without text selection.
    const s=getSelection();
    if(doc?._mixedRange?.()||(doc&&s&&!s.isCollapsed&&doc.contains(s.anchorNode)&&doc.contains(s.focusNode))||(e.target.closest('.richText')&&!e.target.closest('.resizeImage,.visualRef,.inlineAnnotation'))||e.target.closest('math-field')?.selectionIsCollapsed===false){
        $('menu').hidden=true;scheduleToolbarUpdate();return
    }
    menuAt(e,items)
}
function initFloatingTools(){
    const bar=$('floatingTools');
    const keyboard=toolIcon(btn('',showSystemKeyboard),'keyboard','弹出键盘');keyboard.id='systemKeyboardToggle';bar.append(keyboard);syncSystemKeyboardControls();
    for(const [name,label] of [['cut','剪切'],['copy','复制'],['paste','粘贴'],['note','新建批注'],...(publicEditor?[]:[['voice','语音批注']]),['noteDelete','删除批注']])bar.append(toolIcon(btn('',()=>toolbarAction(label)),name,label));
    bar.append(toolIcon(btn('',()=>toolbarUndo(false)),'undo','撤销'),toolIcon(btn('',()=>toolbarUndo(true)),'redo','重做'));
    const more=toolIcon(btn('',toolbarMore),'more',MORE_TOOL);more.id='toolbarMore';more.setAttribute('aria-haspopup','menu');bar.append(more);
    for(const b of bar.querySelectorAll('button'))b.dataset.tool=b.getAttribute('aria-label');
    toolIcon($('headerActions'),'toolbar','显示工具栏');
    document.body.classList.toggle('guestEditor',guestEditor);
    scheduleToolbarUpdate();
    refreshFloatingTools()
}
function hideFloatingTools(){if(!floatingToolsEnabled)$('floatingTools').hidden=true;else refreshFloatingTools()}
for(const id of ['menu','floatingTools','headerActions'])$(id).addEventListener('pointerdown',e=>{e.preventDefault();e.stopPropagation()});
function context(e,items,target=null,exact=false){
    if(target)e._contextTarget=()=>typeof target==='function'?target():target;
    const get=ev=>exact?items(ev):simpleContextMenu(ev,typeof target==='function'?target():target);
    const show=ev=>{hideFloatingTools();if(touchContextEvent(ev)){touchMenuAt=Date.now();ev.useCurrentSelection=true;showFloatingTools(ev,get(ev))}else menuAt(ev,get(ev))};
    e.addEventListener('contextmenu',ev=>{if(isActionSurface(ev.target)||nativeUiSelection()||e===dialog&&!editorInteractionTarget(ev.target))return;ev.preventDefault();ev.stopPropagation();clearTimeout(longTimer);show(ev)});
    let start=null,held=false;
    // A long press can synthesize a click on the menu that just opened under the finger.
    e.addEventListener('touchend',ev=>{
        if(held&&ev.cancelable)ev.preventDefault();
        held=false
    },{passive:false});
    e.addEventListener('pointerdown',ev=>{
        held=false;
        if(isActionSurface(ev.target)||e===dialog&&!editorInteractionTarget(ev.target))return;
        if(ev.pointerType==='touch'&&!ev.target.closest('.resizeHandle,.noteResizeHandle')){
            if(ev.target.closest('.visualDocument')?._isProseTouchTarget?.(ev.target)&&window.CSS?.highlights&&window.Highlight){ev.stopPropagation();return}
            clearTimeout(longTimer);start={x:ev.clientX,y:ev.clientY,fired:false};longTimer=setTimeout(()=>{if(start)held=start.fired=true;touchMenuAt=Date.now();ev.useCurrentSelection=true;showFloatingTools(ev,get(ev))},550);ev.stopPropagation()
        }
    });
    e.addEventListener('pointermove',ev=>{if(start&&Math.hypot(ev.clientX-start.x,ev.clientY-start.y)>10){clearTimeout(longTimer);start=null}});
    for(const type of ['pointerup','pointercancel'])e.addEventListener(type,()=>{if(start?.fired)touchMenuAt=Date.now();clearTimeout(longTimer);start=null});
}
document.addEventListener('pointerdown',e=>{touchMenuAt=0;lastTouchPointerAt=e.pointerType==='touch'?Date.now():0;if(!isActionSurface(e.target)){hideToolHint();rememberToolbarTarget(e);$('menu').hidden=true}},true);
document.addEventListener('click',e=>{if(Date.now()-touchMenuAt<500&&!isActionSurface(e.target)){e.preventDefault();e.stopImmediatePropagation()}},true);
document.addEventListener('pointerup',e=>{if(e.button===0)rememberToolbarTarget(e)});
for(const type of ['selectionchange','focusin','focusout','input','pointerup','click','keyup','scroll'])document.addEventListener(type,scheduleToolbarUpdate,true);
let floatingPositionFrame=0;
function scheduleFloatingPosition(){if(!floatingPositionFrame)floatingPositionFrame=requestAnimationFrame(()=>{floatingPositionFrame=0;positionFloatingTools()})}
window.addEventListener('resize',scheduleFloatingPosition);
window.visualViewport?.addEventListener('resize',scheduleFloatingPosition);
window.visualViewport?.addEventListener('scroll',scheduleFloatingPosition);
navigator.virtualKeyboard?.addEventListener('geometrychange',scheduleFloatingPosition);
let previousContextSelection=null;
document.addEventListener('pointerdown',e=>{
    if(e.button!==2&&e.pointerType!=='touch')return;
    const s=window.getSelection();
    previousContextSelection=s?.rangeCount?{range:s.getRangeAt(0).cloneRange(),time:Date.now(),x:e.clientX,y:e.clientY}:null;
},true);
function annotationBinding(e,pane){
    if(!pane)return null;
    // MathLive owns its caret inside the formula. A point annotation belongs
    // immediately after the atomic inline formula, not to a stale DOM selection.
    const atom=e.target.closest('.inlineMathAtom');
    if(atom&&pane.contains(atom))return atom.closest('.visualDocument')?._rangeAnnotationBinding(inlineMathEdge(atom,true))||null;
    const near=(r,pad)=>r&&(r.height||r.width)&&e.clientX>=r.left-pad&&e.clientX<=r.right+pad&&e.clientY>=r.top-pad&&e.clientY<=r.bottom+pad;
    const s=window.getSelection(),prior=e.useCurrentSelection?null:previousContextSelection;
    const logical=e.target.closest('.visualDocument')?._mixedRange?.();
    let r=logical?.cloneRange()||(prior&&Date.now()-prior.time<2000&&Math.hypot(e.clientX-prior.x,e.clientY-prior.y)<32?prior.range:s?.rangeCount?s.getRangeAt(0).cloneRange():null);
    const rangeDoc=e.target.closest('.visualDocument');
    const prose=e.target.closest('.part-text .richText');
    // A toolbar command already has the actual insertion point, including
    // the new paragraph after Enter. Only pointer actions need hit testing.
    if(e.useCurrentSelection&&r?.collapsed&&prose?.contains(r.startContainer)&&pane.contains(prose)){
        return rangeDoc?._rangeAnnotationBinding(r)||null
    }
    if(!r||r.collapsed||!pane.contains(r.startContainer)||!pane.contains(r.endContainer)){
        // Empty lines have no glyph range, and Chromium may
        // not establish a caret at all. Anchor to the actual blank paragraph.
        const blank=prose&&[...prose.children].find(p=>emptyProseLine(p)&&near(p.getBoundingClientRect(),4));
        if(blank){r=document.createRange();r.selectNodeContents(blank);r.collapse(true);return rangeDoc?._rangeAnnotationBinding(r)||null}
    }
    if(!r||!pane.contains(r.startContainer)||!pane.contains(r.endContainer))return null;
    if(!r.collapsed&&rangeDoc?.contains(r.startContainer)&&rangeDoc.contains(r.endContainer)&&!localRangeArea(r))return rangeDoc._rangeAnnotationBinding?.(r)||null;
    const startElement=r.startContainer.nodeType===Node.ELEMENT_NODE?r.startContainer:r.startContainer.parentElement;
    const area=startElement?.closest('.richText'),doc=area?.closest('.visualDocument');
    if(!area||!doc?._owner||!doc._insertBoundAnnotation)return null;
    const rects=[...r.getClientRects()],pad=r.collapsed?22:10;
    if(!rects.some(x=>near(x,pad))&&!near(r.getBoundingClientRect(),pad))return null;
    return doc._rangeAnnotationBinding(r);
}
function freeNotePlacements(n){return Array.isArray(n.freePlacements)?n.freePlacements:[]}
function freeNoteLocation(e){
    const pane=e.target?.closest?.('.pane')||paneBox.children[active],page=pane?.querySelector(':scope > .page');
    const pageId=pane?._readingPane?.id;
    if(!page||!pageId)return null;
    const r=page.getBoundingClientRect();
    if(!r.width)return null;
    return {id:'place-'+uid(),pageId,x:Math.max(0,Math.min(1,(e.clientX-r.left)/r.width)),y:Math.max(0,Math.round(e.clientY-r.top)),floatOffset:{x:14,y:8}}
}
function freeNoteAnchor(placement,pane=null){
    const pages=[...paneBox.querySelectorAll('.pane:not(.historicalPane) > .page')].filter(p=>p.parentElement._readingPane?.id===placement.pageId&&p.getClientRects().length);
    const page=pages.find(p=>p.parentElement===pane)||pages[0];
    if(!page)return null;
    const r=page.getBoundingClientRect(),x=r.left+Math.min(Math.max(0,r.width-18),Math.max(0,r.width*placement.x)),y=r.top+Math.min(Math.max(0,r.height-18),Math.max(0,placement.y));
    return {left:x,right:x,top:y,bottom:y,height:1,width:0}
}
function objectNoteBindings(n){return Array.isArray(n.objectBindings)?n.objectBindings:[]}
function objectNoteAnchor(id,pane=null){
    const nodes=[...document.querySelectorAll('.visualCard[data-object],.resizeImage[data-subfigure],.editableHeading[data-bind-object]')].filter(x=>(x.dataset.object||x.dataset.bindObject)===id&&x.getClientRects().length);
    const a=nodes.find(x=>pane&&x.closest('.pane')===pane)||nodes[0];
    if(!a)return null;const r=a.getBoundingClientRect();return {left:r.right,right:r.right,top:r.top,bottom:r.top,height:Math.max(1,r.height),width:0}
}
function objectAnnotationBinding(source,e){
    if(!source)return null;
    const targetId=source.actualId||source.id,owner=find(source.owner);
    if(!owner)return null;
    const pane=e.target.closest('.pane');
    return {mode:'object',targetId,owner,quote:'',anchorRect:()=>objectNoteAnchor(targetId,pane)}
}
function simpleContextMenu(e,explicit){
    const history=e.target.closest('.historyPreview');
    if(history)return historicalClipboardMenu(history);
    const noteLabel=e.target.closest(noteLabelSelector);
    if(noteLabel?._openNote)return permissionMenuItems(noteLabelMenu(noteLabel),noteLabel);
    const rangeDoc=e.target.closest('.visualDocument');
    if(rangeDoc?._mixedRange?.()&&!localRangeArea(rangeDoc._mixedRange()))return permissionMenuItems([...rangeDoc._clipboardMenu(e),contextCopyItem(e,explicit)].filter(Boolean),e.target);
    const pane=e.target.closest('.pane'),pi=pane?[...paneBox.children].indexOf(pane):active;
    const distance=d=>{const r=d.getBoundingClientRect();return Math.max(r.top-e.clientY,0,e.clientY-r.bottom)};
    const doc=e.target.closest('.visualDocument')||(pane?[...pane.querySelectorAll('.visualDocument')].filter(d=>d.getClientRects().length).sort((a,b)=>distance(a)-distance(b))[0]:null);
    const object=e.target.closest('[data-object]')?.dataset.object;
    // Only actual reference targets qualify; a nearby section is not a target.
    const source=explicit||resolve(object);
    const owner=find(doc?._owner)||find(panes[pi]?.id);
    const draft=dialog.open&&e.target.closest('#dialog');
    // Prose and its surrounding document whitespace allow annotations, not
    // headings, navigation, reference objects or other interface controls.
    const prose=!!(pane&&owner&&spaceOf(owner.id)==='thesis'&&!draft&&!source&&!e.target.closest('button,input,textarea,select,.toolbar,.editableHeading,.breadcrumb,summary,.blockcard,.cards,.visualRef,[data-object],.resizeHandle,.noteResizeHandle'));
    const objectBinding=!draft&&source&&spaceOf(source.owner)==='thesis'?objectAnnotationBinding(source,e):null;
    const binding=objectBinding||(prose?annotationBinding(e,pane):null);
    const result=editorClipboardMenu(e);
    const handoff=contextCopyItem(e,source);if(handoff)result.push(handoff);
    // Surrounding document whitespace has no editable host. Route its paste
    // action to the nearest document just like the insertion menu.
    if(prose&&!rangeDoc&&doc?._clipboardMenu){
        const paste=doc._clipboardMenu({target:doc,clientX:e.clientX,clientY:e.clientY,preview:true}).find(i=>i[0]==='粘贴');
        if(paste)result.push(paste)
    }
    // Insertion lives in the context menu, not a persistent button in the text.
    const insertDoc=e.target.closest('.visualDocument')||(prose?doc:null);
    if(insertDoc?._contentInsertMenu)result.push(...insertDoc._contentInsertMenu(e));
    if(prose||objectBinding)result.push(['新建批注',()=>newAnnotation(binding,e)]);
    if(texTarget(source)&&doc?._internalObjects&&e.target.closest('.visualRef[data-token^="[[ref:"],.visualRef[data-token^="[[eqref:"]'))result.push(...refMenu(source).filter(i=>i[0]!=='复制上下文'||!handoff));
    else if(texTarget(source)&&!draft&&spaceOf(owner?.id)!=='blocks')result.push(['复制交叉引用',()=>copy(refToken(source))]);
    const noteId=draft?dialog._noteId:(source?.kind==='node'&&spaceOf(source.id)==='blocks'?source.id:pane&&owner&&spaceOf(owner.id)==='blocks'?owner.id:null);
    if(noteId&&find(noteId))result.push(['删除批注',()=>deleteNode(find(noteId))]);
    return permissionMenuItems(result,e.target);
}
function newAnnotation(binding,e){
    const freePlacement=!binding?freeNoteLocation(e):null;
    const initial='';
    newNode('blocks',null,initial,id=>{
        if(binding?.mode==='object'){showToast('批注已绑定对象');return}
        if(binding&&!binding.doc._insertBoundAnnotation(id,binding))showToast('原文字位置已变化，批注已保留但未绑定');
        else showToast(binding?'批注已创建并绑定':freePlacement?'批注已保留在创建位置':'已创建批注')
    },{floating:true,x:e.clientX,y:e.clientY,annotation:true,binding,freePlacement,anchorRect:binding?.mode==='object'?binding.anchorRect:binding?()=>binding.area.isConnected?(caretBounds(binding.range)||binding.area.getBoundingClientRect()):null:freePlacement?()=>freeNoteAnchor(freePlacement):null});
}
function refToken(t){return '[['+(t.kind==='equation'?'eqref':'ref')+':'+(t.actualId||t.id)+']]'}
function refMenu(t){return [...(texTarget(t)?[['复制交叉引用',()=>copy(refToken(t))],['复制上下文',()=>copyContext({owner:t.owner,object:t.kind==='node'?null:t.id})]]:[]),['当前页定位',()=>jump(t.id)],['分屏打开',()=>jump(t.id,true)]]}
function annotationClipboardMenu(n){
    const items=[['复制',()=>writeEditorClipboard(annotationClipboard(n))]];
    if(!annotationLocations(n).length)items.unshift(['剪切',()=>{
        if(canEditAnnotation(n.id)&&!annotationLocations(n).length)return writeEditorClipboard(annotationClipboard(n,true))
    },!canEditAnnotation(n.id)]);
    return items
}
function nodeMenu(n){return spaceOf(n.id)==='blocks'?[...annotationClipboardMenu(n),['复制上下文',()=>copyContext({note:n.id})],...annotationLocationMenu(n),['删除批注',()=>deleteNode(n)]]:treeNodeMenu(n)}
function alignHeadingEdit(pi,target,location,rect,caretY){
    const pane=paneBox.children[pi];
    const top=pane.scrollTop+rect.top+rect.height/2-caretY;
    const page=target.closest('.page');
    const missing=Math.ceil(top-pane.scrollTop+pane.getBoundingClientRect().bottom-page.getBoundingClientRect().bottom);
    if(missing>0){
        // A short final section may need more room below the caret than
        // the usual end-of-page padding provides.
        page.style.paddingBottom=(parseFloat(getComputedStyle(page).paddingBottom)+missing)+'px'
    }
    pane.scrollTop=top;
    rememberScopeTarget(pane,target,location);
    capturePane(pane);syncDirectorySelection(pi);rememberPosition()
}
function splitAtHeading(n,pi,level,title,before,after,enter,caretY){
    const path=[...ancestors(n),n.id];
    if(level>path.length+1)return false;
    checkpoint(null,n.id);
    const node=newThesisNode(path[level-2]||null);
    node.title=title;node.body=after;n.body=before;
    // Keep reading order when a new heading precedes existing subheadings.
    const outline=flat('thesis'),index=outline.indexOf(n)+1;
    for(const child of outline.slice(index)){
        if(child.level<=level)break;
        if(child.level===level+1)child.parent=node.id
    }
    outline.splice(index,0,node);db.thesis=outline;
    normalizeOrder('thesis');
    // Keep the surrounding text on screen. Widen the scope only when the
    // new sibling would be outside the chapter currently being rendered.
    const parents=ancestors(node),scope=panes[pi].id;
    if(scope!==DOCUMENT_ROOT&&!parents.includes(scope)){
        const next=node.parent||DOCUMENT_ROOT,locked=lockedPages();
        replacePane(pi,next);
        if(locked)replacePane(1-pi,next)
    }
    parents.forEach(id=>open.add(id));
    change(true);
    const pane=paneBox.children[pi];
    pane._restoringReading=false;
    const heading=scopePositionTarget(pane,{owner:node.id,heading:true});
    const input=heading.querySelector('.editableTitle');
    if(enter)ensureChapterOwner(pane,node.id)._focusBodyStart();
    else{
        input.focus({preventScroll:true});input.setSelectionRange(0,0)
    }
    alignHeadingEdit(pi,heading,{owner:node.id,heading:true},input.getBoundingClientRect(),caretY);
    return true
}
function removeEmptyHeading(n,pi,title){
    const rect=title.getBoundingClientRect();
    const outline=flat('thesis'),index=outline.indexOf(n),previous=outline[index-1];
    if(!previous){showToast('首章前没有可合并的正文');return}
    if(all().some(x=>[...x.body.matchAll(refPattern())].some(m=>m[1]==='ref'&&m[2]===n.id))&&!confirm('删除标题会使章节交叉引用失效。仍然删除？'))return;
    checkpoint(null,n.id);
    const boundary=visualParts(previous.body).length;
    previous.body=[previous.body.trimEnd(),n.body].filter(Boolean).join('\n\n');
    const path=[...ancestors(previous),previous.id];
    for(const child of children('thesis',n.id))child.parent=path[n.level-1]||n.parent;
    outline.splice(index,1);db.thesis=outline;
    for(const pane of panes)if(!pane.history&&pane.id===n.id)pane.id=previous.id;
    normalizeOrder('thesis');
    change(true);
    const pane=paneBox.children[pi];
    pane._restoringReading=false;
    const doc=ensureChapterOwner(pane,previous.id);
    if(!doc?._focusBoundary(boundary,true,false))return;
    const area=document.activeElement,card=area.closest('.visualCard');
    const line=area.querySelector('p')||area;
    alignHeadingEdit(pi,card,scopeCardLocation(card),line.getBoundingClientRect(),rect.top+rect.height/2)
}
function newThesisNode(parent){
    const id='sec-'+uid();
    return {id,title:'',numbered:true,parent,level:1,number:'',file:'thesis/'+id+'.md',source:'',order:db.thesis.length,body:''}
}
function createEmptyThesis(parent=null,after=null){
    if(!requireEditAccess())return;
    checkpoint();const n=newThesisNode(parent),id=n.id;
    const list=db.thesis;
    if(after){const sibling=find(after),last=descendants('thesis',after).at(-1)||sibling;list.splice(list.indexOf(last)+1,0,n)}else list.push(n);
    normalizeOrder('thesis');const full=panes[active].id===DOCUMENT_ROOT;change(full);select(id,active,null,false,full,true);return id;
}
function bindDirectoryKeys(row,id){
    row.addEventListener('keydown',e=>{
        if(!['Enter','Backspace','Delete'].includes(e.key)||e.defaultPrevented||e.isComposing||e.keyCode===229||e.ctrlKey||e.metaKey||e.altKey||e.shiftKey||e.target!==row||!row.classList.contains('selected')||dialog.open||!$('menu').hidden)return;
        if(view!=='thesis'||guestEditor||panes[active]?.history)return;
        e.preventDefault();e.stopPropagation();
        if(e.repeat)return;
        const root=id===DOCUMENT_ROOT,n=root?null:db.thesis.find(x=>x.id===id);
        if(!root&&!n)return;
        if(e.key==='Enter'){
            const created=createEmptyThesis(n?.parent||null,n?.id||null);
            if(created){const pane=paneBox.children[active];ensureChapterOwner(pane,created);[...pane?.querySelectorAll('.editableHeading')||[]].find(h=>h.dataset.bindObject===created)?.querySelector('.editableTitle')?.focus({preventScroll:true})}
        }else if(n)deleteNode(n)
    })
}
const SECTION_CLIPBOARD='PaperEditer-section-v1:';
function sectionClipboard(n,doc=db){
    const nodes=historyPageNodes(doc,n.id);
    if(!nodes.length)return '';
    const index=documentIndex(doc),ids=new Set(nodes.flatMap(x=>[x.id,...objectIds(x)]));
    const aliasMap=Object.fromEntries([...index.aliases].filter(([,t])=>ids.has(t.actualId)).map(([id,t])=>[id,t.actualId]));
    return SECTION_CLIPBOARD+JSON.stringify({workspace:currentWorkspace?.id,origin:location.origin+appBasePath,nodes:nodes.map(x=>({id:x.id,parent:x.parent||null,title:x.title||'',numbered:sectionNumbered(x),restart:x.restart,body:x.body})),aliases:aliasMap,assets:clipboardAssetPaths(nodes.map(x=>x.body).join('\n\n'),doc)});
}
function sectionClipboardValue(text){
    if(typeof text!=='string'||!text.startsWith(SECTION_CLIPBOARD))return null;
    try{
        const p=JSON.parse(text.slice(SECTION_CLIPBOARD.length)),nodes=p.nodes;
        if(!Array.isArray(nodes)||!nodes.length||nodes.length>4000||typeof p.workspace!=='string'||typeof p.origin!=='string')return null;
        const ids=new Set();
        for(const [i,n] of nodes.entries()){
            if(!n||typeof n.id!=='string'||ids.has(n.id)||typeof n.title!=='string'||n.title.length>500||('restart' in n&&(!n.numbered||typeof n.restart!=='string'||!/^(auto|(?:arabic|Alph|alph|Roman|chinese):[1-9]\d{0,3})$/.test(n.restart)))||('numbered' in n&&typeof n.numbered!=='boolean')||typeof n.body!=='string'||n.body.length>3000000||(i>0&&!ids.has(n.parent)))return null;
            ids.add(n.id)
        }
        return p
    }catch{return null}
}
function copySection(n,doc=db){const value=sectionClipboard(n,doc);if(value)return copy(value)}
function copiedSectionNodes(payload,parent,assetMap=new Map()){
    const map=new Map(),missing=new Set();
    for(const n of payload.nodes){
        map.set(n.id,'sec-'+uid());
        for(const o of objectList(n)){
            map.set(o.id,o.kind+'-'+uid());
            if(o.kind==='figure')for(const [i,m] of [...o.body.matchAll(figureImagePattern())].entries())map.set(figureImageId(m[3],o.id,i),'subfig-'+uid());
        }
    }
    for(const [alias,id] of Object.entries(payload.aliases||{}))if(map.has(id)&&!map.has(alias))map.set(alias,map.get(id));
    const rewriteRefs=raw=>raw.replace(refPattern(),(m,k,id)=>{
        if(k==='embed'||k==='endembed')return '';
        if(k==='cite')return m;
        if(map.has(id))return '[['+k+':'+map.get(id)+']]';
        if(!resolve(id))missing.add(id);
        return m
    });
    const nodes=payload.nodes.map((n,i)=>{
        const id=map.get(n.id);
        let body=n.body.replace(objectPattern(),(raw,k,old,flags,content)=>{
            let updated=content;
            if(k==='figure'){
                let at=0;
                updated=updated.replace(figureImagePattern(),(m,alt,url,title)=>{
                    const caption=subfigureCaption(title);
                    return subfigureCaptionMarkup(alt,assetMap.get(url)||url,title,map.get(figureImageId(title,old,at++)),caption===null?null:rewriteRefs(caption))
                })
            }else if(k==='table'){
                const model=tableData(content);
                if(model){for(const item of [...model.rows,...model.cols,...model.cells])item.id=uid();updated=tableSource(content.split('\n')[0],model)}
            }
            return ':::'+k+' '+map.get(old)+(flags?' '+flags:'')+'\n'+updated+(updated.endsWith('\n')?'':'\n')+':::'
        });
        body=body.replace(figureImagePattern(),(m,alt,url,title)=>assetMap.has(url)?'!['+alt+']('+assetMap.get(url)+(title?' "'+title+'"':'')+')':m);
        body=rewriteRefs(body);
        return {id,title:n.title,numbered:sectionNumbered(n),...(n.restart&&n.restart!=='auto'?{restart:n.restart}:{}),parent:i?map.get(n.parent):parent||null,level:1,number:'',file:'thesis/'+id+'.md',source:'',order:0,body}
    });
    return {nodes,missing}
}
let sectionPasting=false;
async function pasteSection(after,text){
    if(sectionPasting||!requireEditAccess())return;
    const workspace=currentWorkspace?.id,anchor=after?.id;
    sectionPasting=true;
    try{
        const payload=sectionClipboardValue(text??await readEditorClipboard(true));
        if(!payload){showToast('剪贴板中没有章节');return}
        const cross=crossObjectTransfer(payload);
        const assets=cross?transferClipboardAssets(payload.nodes.map(n=>n.body).join('\n\n'),payload):new Map();
        if(workspace!==currentWorkspace?.id||guestEditor||panes[active]?.history||!db.thesis.some(n=>n.id===anchor))throw new Error('粘贴位置已变化，请重新选择章节');
        if(db.thesis.length+payload.nodes.length>4000)throw new Error('章节数量超过上限');
        const n=find(anchor),{nodes,missing}=copiedSectionNodes(payload,n.parent,assets),last=descendants('thesis',n.id).at(-1)||n;
        checkpoint(null,n.id);
        db.thesis.splice(db.thesis.indexOf(last)+1,0,...nodes);
        normalizeOrder('thesis');const full=panes[active].id===DOCUMENT_ROOT;change(full);select(nodes[0].id,active,null,false,full,true);
        nav.querySelector('.treeNavRow.selected')?.focus({preventScroll:true});
        const cited=cross&&nodes.some(x=>[...x.body.matchAll(refPattern())].some(m=>m[1]==='cite'));
        showToast('已粘贴 '+nodes.length+' 个章节'+(missing.size?'；'+missing.size+' 个外部引用需检查':'')+(cited?'；请检查目标文档的参考文献':''))
    }catch(e){showToast('粘贴章节失败：'+e.message)}
    finally{sectionPasting=false}
}
function setSectionNumbered(n,value,rule=null){
    if(!requireEditAccess()||!db.thesis.includes(n))return false;
    const restart=value?(rule||(Object.hasOwn(db.chapterSeries||{},n.id)?'auto':undefined)):undefined;
    if(sectionNumbered(n)===value&&n.restart===restart)return false;
    endTypingUndo();checkpoint(null,n.id);n.numbered=value;
    if(restart)n.restart=restart;else delete n.restart;
    change(false);renderNav();return true;
}
function restartNumbering(n){
    if(!requireEditAccess())return;
    const d=showDialog('重新编号'),form=el('form','numberingForm');
    const format=el('select'),start=el('input'),preview=el('div','numberingPreview');
    const [style,value]=(numberingStarts.get(n.id)||'arabic:1').split(':');
    for(const [key,text] of Object.entries(numberFormats))format.add(new Option(text,key));
    format.value=style;start.type='number';start.min='1';start.max='9999';start.required=true;start.value=value;
    const fields=el('div','numberingFields'),actions=el('div','numberingActions');
    for(const [text,input] of [['编号格式',format],['起始值',start]]){
        const label=el('label','',text);label.append(input);fields.append(label);
    }
    const apply=el('button','primary','应用');apply.type='submit';
    actions.append(btn('取消',()=>dialog.close()),apply);
    preview.setAttribute('aria-live','polite');
    form.append(fields,preview,el('div','small','后续同级章节沿用此格式，直到下一个编号起点。'),actions);
    d.append(form);
    const rule=()=>format.value+':'+start.valueAsNumber;
    const siblings=children('thesis',n.parent||null),i=siblings.indexOf(n);
    const child=children('thesis',n.id).find(sectionNumbered);
    const outline=db.thesis.map(x=>({...x,body:''})),target=outline.find(x=>x.id===n.id);
    const update=()=>{
        apply.disabled=!start.validity.valid;
        if(apply.disabled){preview.textContent='请输入 1 至 9999 之间的整数';return}
        Object.assign(target,{numbered:true,restart:rule()});
        const index=documentIndex({thesis:outline,blocks:[],chapterSeries:db.chapterSeries});
        const line=(x,cls='')=>{if(x)preview.append(el('div',cls,[index.numbers.get(x.id),x.title||'未命名'].filter(Boolean).join('　')))};
        preview.replaceChildren();line(siblings[i-1],'small');line(n,'numberingCurrent');
        line(child,'numberingChild');
        if(!n.parent){
            const prefix=index.numbers.get(n.id);
            preview.append(el('div','small numberingChild','图 '+prefix+'.1　表 '+prefix+'.1　式 ('+prefix+'.1)'));
        }
        line(siblings[i+1]);
    };
    form.oninput=update;format.onchange=update;
    form.onsubmit=e=>{
        e.preventDefault();
        if(!start.validity.valid)return;
        dialog.close();
        if(!db.thesis.includes(n)){showToast('目录已更新，请重新选择章节');return}
        setSectionNumbered(n,true,rule());
        nav.querySelector('.treeNavRow[data-node-id="'+CSS.escape(n.id)+'"]')?.focus({preventScroll:true});
    };
    update();format.focus();
}
function numberingMenu(n,inherited){
    const rule=numberingStarts.get(n.id),enabled=!!numbers.get(n.id);
    const suffix=rule?'　'+numberFormats[rule.split(':')[0]]:'';
    return [['自动编号',()=>setSectionNumbered(n,true),inherited,enabled&&!rule],
            ['重新编号…'+suffix,()=>restartNumbering(n),inherited,!!rule],
            ['无编号',()=>setSectionNumbered(n,false),inherited,!enabled]];
}
function treeNodeMenu(n){const t=resolve(n.id),inherited=!!n.parent&&!numbers.get(n.parent);return [['分屏打开',()=>navigateSection(n.id,active,true)],...(texTarget(t)?[['复制交叉引用',()=>copy(refToken(t))]]:[]),['复制上下文',()=>copyContext({owner:n.id})],['复制章节',()=>copySection(n)],['粘贴章节',()=>pasteSection(n)],...numberingMenu(n,inherited),['新建同级目录',()=>createEmptyThesis(n.parent||null,n.id)],['新建子目录',()=>createEmptyThesis(n.id)],['删除',()=>deleteNode(n)]]}
function historicalSectionMenu(n,doc){return [['分屏打开',()=>navigateSection(n.id,active,true)],['复制上下文',()=>copyContext({doc,owner:n.id,version:versionText(panes[active])})],['复制章节',()=>copySection(n,doc)]]}
const TREE_NEST_DELAY=600;
let treeDrop=null;
function clearTreeDrop(){
    if(!treeDrop)return;
    clearTimeout(treeDrop.timer);clearTreeDropPaint(treeDrop);treeDrop=null
}
function updateTreeDrop(row,n,e){
    const source=find(dragging);
    if(guestEditor||!source||source.id===n.id||spaceOf(source.id)!==spaceOf(n.id)||ancestors(n).includes(source.id)){clearTreeDrop();return null}
    const rect=row.getBoundingClientRect(),pos=(e.clientY-rect.top)/rect.height;
    const center=pos>=.25&&pos<=.75,side=pos<.5?'before':'after';
    if(!treeDrop||treeDrop.row!==row||treeDrop.center!==center){
        clearTreeDrop();const state={row,node:n,space:view,center,where:side,ready:center&&view==='blocks',timer:null};treeDrop=state;
        if(center&&!state.ready)state.timer=setTimeout(()=>{if(treeDrop===state&&dragging&&row.isConnected){state.ready=true;state.where='inside';paintTreeDrop(state)}},TREE_NEST_DELAY)
    }
    treeDrop.where=treeDrop.ready?'inside':side;paintTreeDrop(treeDrop);return treeDrop.where
}
function clearTreeDropPaint(state){
    if(!state.marker)return;
    state.marker.classList.remove('drop-before','drop-after','drop-inside');state.marker.style.removeProperty('--drop-indent');state.marker=null
}
function paintTreeDrop(state){
    let marker=state.row;
    // Inserting after an expanded node means after its entire visible subtree,
    // at the target's level, not between the parent and its first child.
    if(state.space==='thesis'&&state.where==='after'&&!search.trim()){
        for(let next=state.row.nextElementSibling;next?.dataset.nodeId;next=next.nextElementSibling){
            const node=find(next.dataset.nodeId),chain=ancestors(node);
            if(!chain.includes(state.node.id))break;
            if(node.id!==dragging&&!chain.includes(dragging))marker=next;
        }
    }
    const indent=state.row.style.paddingLeft||'0px';
    if(state.marker===marker&&state.paintedWhere===state.where)return;
    clearTreeDropPaint(state);state.marker=marker;state.paintedWhere=state.where;
    marker.style.setProperty('--drop-indent',indent);marker.classList.add('drop-'+state.where)
}
function bindAnnotationDelete(row,id){
    row.tabIndex=0;
    row.addEventListener('keydown',e=>{
        if(e.key!=='Delete'||e.defaultPrevented||e.isComposing||e.keyCode===229||e.ctrlKey||e.metaKey||e.altKey||e.shiftKey||e.target!==row)return;
        e.preventDefault();e.stopPropagation();
        if(!e.repeat&&canEditAnnotation(id,row))deleteNode(find(id))
    });
}
function focusAnnotationNav(id){
    const row=[...nav.querySelectorAll('.annotationNavRow')].find(row=>row.dataset.nodeId===id);
    row?.focus({preventScroll:true})
}
function openAnnotationFromList(id,keepAnnotationNav=false){
    if(panes[active]?.id!==id||paneBox.children[active]?.scrollTop>2)recordNavigation();
    select(id,null,null,keepAnnotationNav);focusAnnotationNav(id)
}
// Search the content projection, never the serialized object representation.
let searchProjectionEpoch=-1;
const searchProjectionCache=new Map();
function searchBodyText(body,refLabel=null){
    const live=!refLabel;
    if(live){
        if(searchProjectionEpoch!==reviewModelEpoch){searchProjectionCache.clear();searchProjectionEpoch=reviewModelEpoch}
        if(searchProjectionCache.has(body))return searchProjectionCache.get(body);
        refLabel=(kind,id)=>kind==='cite'||resolve(id)?referenceLabel(kind,id):'';
    }
    function mathText(tex){
        try{
            const html=katex.renderToString(tex,{output:'mathml',throwOnError:true,strict:'ignore',trust:false,macros:{'\\textmu':'\\mu'}});
            const template=document.createElement('template');template.innerHTML=html;
            template.content.querySelectorAll('annotation,annotation-xml').forEach(n=>n.remove());
            return template.content.textContent;
        }catch{return tex}
    }
    function prose(raw){
        const host=el('div');
        for(const [marker,t] of markdownSlots(host,raw,{FORBID_TAGS:['img','input','textarea','button','select','form']})){
            const value=t.kind==='math'||t.kind==='display'?mathText(t.value):t.kind==='embed'||t.kind==='endembed'?'':refLabel(t.kind,t.value);
            marker.replaceWith(document.createTextNode(value));
        }
        return host.textContent;
    }
    const text=visualParts(body).map(p=>{
        if(p.kind==='text')return prose(p.raw);
        if(p.kind==='equation')return mathText(p.body);
        if(p.kind==='figure'){
            const [caption,...rest]=p.body.split('\n');
            const source=rest.join('\n');
            const subcaptions=[...source.matchAll(figureImagePattern())].map(m=>subfigureCaption(m[3])||'');
            return [prose(caption),...subcaptions,prose(source.replace(figureImagePattern(),''))].join(' ');
        }
        if(p.kind==='table'){
            const model=tableData(p.body);
            if(model)return [p.body.split('\n')[0],...model.cells.slice().sort((a,b)=>a.r-b.r||a.c-b.c).map(c=>c.text),model.note].map(v=>prose(v||'')).join(' ');
            return prose(p.body);
        }
        return '';
    }).join(' ').replace(/\s+/g,' ').trim();
    if(live)searchProjectionCache.set(body,text);
    return text;
}
// Advance the leftmost occurrence until one term runs out.
function searchWindow(source,query){
    const text=source.toLowerCase(),terms=[...new Set(query.trim().toLowerCase().split(/\s+/))];
    const hits=terms.map(term=>({term,start:text.indexOf(term)}));
    if(hits.some(h=>h.start<0))return null;
    if(terms.length===1)return [{start:hits[0].start,end:hits[0].start+terms[0].length}];
    let best=null,width=Infinity;
    const limit=96+terms.reduce((n,t)=>n+t.length,0);
    while(true){
        let first=hits[0],end=0;
        for(const h of hits){
            if(h.start<first.start)first=h;
            end=Math.max(end,h.start+h.term.length);
        }
        const span=end-first.start;
        if(span<=limit&&span<width){
            width=span;
            best=hits.map(({start,term})=>({start,end:start+term.length})).sort((a,b)=>a.start-b.start);
        }
        first.start=text.indexOf(first.term,first.start+1);
        if(first.start<0)return best;
    }
}
function searchExcerpt(source,query){
    const hits=searchWindow(source,query);
    if(!hits)return '';
    const at=hits[0].start,start=Math.max(0,at-14),end=Math.min(source.length,Math.max(at+40,...hits.map(h=>h.end+14)));
    return (start?'…':'')+source.slice(start,end)+(end<source.length?'…':'');
}
function numberSearchKey(value){
    return value.toLowerCase().replace(/(?<=\d)[‐‑–—−－-](?=\d)/g,'.');
}
function matchesNumber(name,query){
    const key=numberSearchKey(name),q=numberSearchKey(query);
    return key.replace(/\s+/g,'').includes(q.replace(/\s+/g,''))||!!searchWindow(key,q);
}
function numberedSearchLabel(t){
    const kind={figure:'\u56fe',subfigure:'\u5b50\u56fe',table:'\u8868',equation:'\u516c\u5f0f'}[t.kind];
    return kind&&t.number?kind+' '+t.number:'';
}
let searchJumpTimer,searchJumpElement;
function clearSearchJump(){
    clearTimeout(searchJumpTimer);
    CSS.highlights?.delete('paper-search-hit');
    searchJumpElement?.classList.remove('searchJumpHighlight','highlight');
    searchJumpElement=null;
}
// Locate rendered text without changing the editable DOM or native selection.
function searchTextRanges(roots,query){
    let text='';const runs=[];
    for(const root of roots){
        if(text)text+=' ';
        const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT,{acceptNode:n=>n.parentElement.closest('button,script,style,.katex-mathml,.reviewInlineGhost,.visualCardHead,.textPartTools')?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT});
        let node;
        while(node=walker.nextNode()){runs.push({node,start:text.length,end:text.length+node.length});text+=node.data}
    }
    const hits=searchWindow(text,query);
    if(!hits)return null;
    return hits.map(({start,end})=>{
        const first=runs.find(r=>r.end>start),last=runs.find(r=>r.end>=end);
        const range=document.createRange();
        range.setStart(first.node,start-first.start);range.setEnd(last.node,end-last.start);
        return range;
    });
}
function openSearchHit(id,query,object=null,other=false){
    const destination=navigationDestination(other);clearSearchJump();
    try{
    select(id,destination.pi,null,view==='blocks',true);
    const pane=paneBox.children[active];if(!pane)return;
    const historical=!!panes[active].history;
    let heading,body,parts,target,ranges;
    if(historical){
        pane.querySelector('.historyPageDiff')?._finishHistoryLoading?.();
        body=[...pane.querySelectorAll('.historyDiffSection')].find(s=>s._viewportOwner===id&&!s._viewportNote);
        heading=body?.querySelector('.historyDiffHeading');
        parts=[...body?.querySelectorAll(':scope > .viewportDiffPart')||[]];
        if(object)target=parts.find(g=>g._viewportPart?.id===object)||[...body?.querySelectorAll('.historicalFigureImage')||[]].find(g=>g.dataset.subfigure===object);
    }else{
        body=ensureChapterOwner(pane,id);
        heading=[...pane.querySelectorAll('.editableHeading')].find(h=>h.dataset.bindObject===id);
        parts=[...body?.querySelectorAll(':scope > .visualBody > .visualCard')||[]];
        if(object)target=[...body?.querySelectorAll('[data-object]')||[]].find(e=>e.dataset.object===object);
    }
    if(!target&&!object){
        const title=heading?.querySelector('.editableTitle');
        if(title&&searchWindow((heading.querySelector('.headingNumber')?.textContent||'')+' '+title.value,query))target=heading;
        else if(heading&&(ranges=searchTextRanges([heading],query)))target=heading;
        else{
            ranges=searchTextRanges(parts.map(p=>p.querySelector('.visualCardContent')||p),query);
            if(ranges)target=parts.find(p=>p.contains(ranges[0].startContainer));
        }
        if(!target)target=parts.find(p=>searchWindow(searchBodyText(p._part?.raw||p._viewportPart?.raw||''),query))||heading||parts[0];
    }
    const range=ranges?.[0];
    if(!target)return;
    const card=target.closest('.visualCard');if(card?.classList.contains('folded'))card._setFolded?.(false);
    pane._restoringReading=false;
    if(range&&CSS.highlights&&window.Highlight){
        const highlight=new Highlight(...ranges);highlight.priority=2;CSS.highlights.set('paper-search-hit',highlight);
    }else{
        searchJumpElement=target;target.classList.add('searchJumpHighlight','highlight');
    }
    const rect=range?.getClientRects()[0]||target.getBoundingClientRect(),viewport=pane.getBoundingClientRect();
    const toolbar=pane.querySelector(':scope > .toolbar')?.offsetHeight||0;
    pane.scrollTop+=rect.top+rect.height/2-viewport.top-(toolbar+pane.clientHeight)/2;
    if(object||card)alignLockedPeer(active,{owner:id,object:object||card?.dataset.object||null,index:parts.indexOf(card||target)});
    capturePane(pane);rememberPosition();
    searchJumpTimer=setTimeout(clearSearchJump,2500);
    }finally{finishNavigation(destination)}
}
function renderHistoricalNav(h){
    const selectedId=directorySelection();
    const list=historyNavNodes(h),base=h.comparison?h.comparison.doc:h.past,doc=historyTargetDoc(h),current=documentIndex(doc),previous=documentIndex(base);
    const ids=new Set(list.map(n=>n.id)),targetIds=new Set(doc.thesis.map(n=>n.id));
    const kids=id=>list.filter(n=>(ids.has(n.parent)?n.parent:null)===(id||null));
    const branches=list.filter(n=>kids(n.id).length),collapsed=branches.every(n=>!open.has(n.id));
    const fold=btn(collapsed?'全部展开':'全部折叠',()=>{for(const n of branches){if(collapsed)open.add(n.id);else open.delete(n.id)}renderNav()},'foldAllButton navFoldButton');fold.disabled=!branches.length;
    $('sideTools').append(fold);
    const query=search.trim().toLowerCase();
    const title=n=>[current.numbers.get(n.id)||previous.numbers.get(n.id),n.title].filter(Boolean).join(' ');
    function add(n,depth,hit=false,searchSource=''){
        const children=kids(n.id),row=el('div','navrow treeNavRow'+(selectedId===n.id?' selected':'')+(!targetIds.has(n.id)?' historyNavRemoved':''));
        row.dataset.nodeId=n.id;row.tabIndex=-1;row.style.paddingLeft=Math.min(depth,8)*12+'px';
        const toggle=btn(children.length?(open.has(n.id)?'▾':'▸'):'·',()=>{if(open.has(n.id))open.delete(n.id);else open.add(n.id);renderNav()},'navToggle');
        const source=targetIds.has(n.id)?doc:base,items=()=>hit?[['分屏打开',()=>openSearchHit(n.id,query,null,true)],...historicalSectionMenu(n,source).filter(([name])=>name!=='分屏打开')]:historicalSectionMenu(n,source);
        row.append(toggle,el('span','navlabel',title(n)),btn('⋯',e=>menuAt(e,items())));
        row.addEventListener('click',e=>{const other=e.ctrlKey||e.metaKey;if(hit)openSearchHit(n.id,query,null,other);else navigateSection(n.id,active,other);nav.querySelector('.treeNavRow.selected')?.focus({preventScroll:true})});
        if(hit){const excerpt=searchExcerpt(searchSource,query);if(excerpt)row.querySelector('.navlabel').append(el('span','searchhit',excerpt))}
        context(row,items,null,true);nav.append(row);
        if(!hit&&open.has(n.id))for(const c of children)add(c,depth+1);
    }
    if(query){
        const targets=new Map([...previous.targets,...current.targets]);
        for(const t of targets.values()){
            if(!ids.has(t.owner)||h.mode==='additions'&&!current.targets.has(t.id))continue;
            const name=numberedSearchLabel(t);if(!name||!matchesNumber(name,query))continue;
            const row=el('div','navrow objectSearchRow');row.dataset.searchObject=t.id;const items=()=>[['分屏打开',()=>openSearchHit(t.owner,query,t.id,true)]];row.append(el('span','navlabel',name),btn('⋯',e=>menuAt(e,items())));row.addEventListener('click',e=>openSearchHit(t.owner,query,t.id,e.ctrlKey||e.metaKey));context(row,items,null,true);nav.append(row);
        }
        const historicalRef=(kind,id)=>{
            if(kind==='cite')return '['+id+']';
            const target=current.targets.get(id)||current.aliases.get(id)||previous.targets.get(id)||previous.aliases.get(id);
            const value=target?.number||target?.title||'';
            return kind==='eqref'&&value?'('+value+')':value;
        };
        for(const n of list){const source=searchBodyText(n.body,historicalRef);if(searchWindow(title(n),query)||searchWindow(source,query))add(n,0,true,source)}
    }else for(const n of kids(null))add(n,0);
    renderNavEmpty(query,'此版本没有章节');
}
function renderNavEmpty(query,fallback=''){
    if(nav.childElementCount||(!query&&!fallback))return;
    const message=el('div','empty',query?'未找到匹配内容':fallback);
    message.setAttribute('role','status');
    nav.append(message);
}
function renderNav(){
    $('clearSearch').hidden=!search;
    if(!db)return;
    const selectedId=directorySelection();
    syncLiveComparison();
    const focusedAnnotation=document.activeElement?.matches('.annotationNavRow')?document.activeElement.dataset.nodeId:null;
    const focusedTree=document.activeElement?.matches('.treeNavRow.selected')?document.activeElement.dataset.nodeId:null;
    const focusedRoot=document.activeElement?.matches('.documentRoot.selected');
    clearTreeDrop();
    const h=view==='thesis'?panes[active]?.history:null;
    const sidebarTop=h?$('sidebar').scrollTop:0;
    nav.replaceChildren();
    $('newNode').hidden=view==='blocks'||!!h;$('newNode').disabled=guestEditor||!!h;
    if(view==='blocks'){
        $('sideTools').replaceChildren();$('newNode').title='新建批注';
        $('sideTools').append(annotationSortControls());
        const query=search.trim().toLowerCase();
        for(const n of sortedAnnotations().filter(n=>!query||searchWindow(searchBodyText(n.body),query))){
            const row=el('div','navrow annotationNavRow'+(selectedId===n.id?' selected':''));row.dataset.nodeId=n.id;
            row.append(el('span','navlabel',query?searchExcerpt(searchBodyText(n.body),query):blockLabel(n.body)),btn('⋯',e=>menuAt(e,nodeMenu(n))));
            bindAnnotationDelete(row,n.id);
            row.addEventListener('click',e=>{if(e.detail<=1){if(e.ctrlKey||e.metaKey){const place=annotationLocations(n)[0];if(place)jumpAnnotation(n.id,place,true)}else if(query){openSearchHit(n.id,query);focusAnnotationNav(n.id)}else openAnnotationFromList(n.id,true)}});
            row.addEventListener('dblclick',e=>{
                if(e.target.closest('button'))return;
                e.preventDefault();const place=annotationLocations(n)[0];
                if(annotationLocationLabel(place)!=null)jumpAnnotation(n.id,place)
            });
            context(row,()=>nodeMenu(n),null,true);nav.append(row)
        }
        renderNavEmpty(query);
        if(focusedAnnotation)focusAnnotationNav(focusedAnnotation);
        rememberPosition();return
    }
    $('sideTools').replaceChildren();
    if(panes.length>1||h){const info=el('span','navVersion',`${panes.length>1?(active===0?'左页':'右页')+' · ':''}${versionText(panes[active])}`);info.title=info.textContent;$('sideTools').append(info)}
    const rootTitle=documentTitle(h?historyTargetDoc(h):db),rootButton=btn(rootTitle,e=>{navigateSection(DOCUMENT_ROOT,active,e.ctrlKey||e.metaKey);$('sideTools').querySelector('.documentRoot.selected')?.focus({preventScroll:true})},'documentRoot');rootButton.title=rootTitle;rootButton.classList.toggle('selected',selectedId===DOCUMENT_ROOT);rootButton.setAttribute('aria-label','全文：'+rootTitle);context(rootButton,()=>[['分屏打开',()=>navigateSection(DOCUMENT_ROOT,active,true)]],null,true);$('sideTools').prepend(rootButton);
    if(!h)bindDirectoryKeys(rootButton,DOCUMENT_ROOT);
    if(focusedRoot&&rootButton.classList.contains('selected'))rootButton.focus({preventScroll:true});
    if(h){
        renderHistoricalNav(h);syncDirectorySelection();
        if(focusedTree===selectedId)nav.querySelector('.treeNavRow.selected')?.focus({preventScroll:true});
        $('sidebar').scrollTop=sidebarTop;
        rememberPosition();return
    }
    const branches=db[view].filter(n=>children(view,n.id).length).map(n=>n.id);
    const collapsed=branches.every(id=>!open.has(id));
    const foldButton=btn(collapsed?'全部展开':'全部折叠',()=>{
        for(const n of db[view]){if(collapsed){if(children(view,n.id).length)open.add(n.id)}else open.delete(n.id)}
        renderNav()
    },'foldAllButton navFoldButton');
    foldButton.disabled=!branches.length;foldButton.title='仅展开或折叠导航目录';
    $('sideTools').append(foldButton);
    $('newNode').title=view==='blocks'?'新建批注':'新建章节';
    const list=db[view];
    const query=search.trim().toLowerCase();
    function add(n,depth,hit=false,source=n.body){
        const row=el('div','navrow treeNavRow'+(selectedId===n.id?' selected':''));
        row.style.paddingLeft=Math.min(depth,8)*12+'px';row.dataset.nodeId=n.id;row.draggable=true;row.tabIndex=-1;
        const kids=children(view,n.id);
        const toggle=btn(kids.length?(open.has(n.id)?'▾':'▸'):'·',()=>{if(open.has(n.id))open.delete(n.id);else open.add(n.id);renderNav()},'navToggle');
        const rowMenu=()=>hit?[['分屏打开',()=>openSearchHit(n.id,query,null,true)],...nodeMenu(n).filter(([name])=>name!=='分屏打开')]:nodeMenu(n);
        const t=el('span','navlabel',label(n));row.append(toggle,t,btn('⋯',e=>menuAt(e,rowMenu())));
        if(hit){const excerpt=searchExcerpt(source,query);if(excerpt)t.append(el('span','searchhit',excerpt))}
        row.addEventListener('click',e=>{const other=e.ctrlKey||e.metaKey;if(hit)openSearchHit(n.id,query,null,other);else navigateSection(n.id,active,other);nav.querySelector('.treeNavRow.selected')?.focus({preventScroll:true})});context(row,rowMenu,()=>resolve(n.id),true);
        bindDirectoryKeys(row,n.id);
        row.addEventListener('dragstart',e=>{if(guestEditor){e.preventDefault();return}clearTreeDrop();dragging=n.id;e.dataTransfer.setData('text/plain',n.id);row.classList.add('dragging')});
        row.addEventListener('dragend',()=>{clearTreeDrop();dragging=null;row.classList.remove('dragging')});
        row.addEventListener('dragover',e=>{if(updateTreeDrop(row,n,e))e.preventDefault()});
        row.addEventListener('dragleave',e=>{if(treeDrop?.row===row&&!row.contains(e.relatedTarget))clearTreeDrop()});
        row.addEventListener('drop',e=>{e.preventDefault();const where=updateTreeDrop(row,n,e),id=dragging;clearTreeDrop();dragging=null;if(where)moveTo(id,n.id,where)});
        nav.append(row);if(!hit&&open.has(n.id))for(const child of kids)add(child,depth+1);
    }
    if(query){
        const compact=s=>s.toLowerCase().replace(/\s+/g,'');
        const numberQuery=compact(numberSearchKey(query));
        for(const t of targets.values()){
            const name=numberedSearchLabel(t);
            if(!name||!matchesNumber(name,query))continue;
            // A bare parent figure number already has its own result.
            const parent=t.kind==='subfigure'&&resolve(t.parentId);
            if(parent&&(numberQuery===compact(parent.number)||numberQuery===compact(numberedSearchLabel(parent))))continue;
            const row=el('div','navrow objectSearchRow');row.dataset.searchObject=t.id;
            const heading=el('span','navlabel',name+(t.kind==='equation'||t.kind==='subfigure'?'':' '+t.title));
            const items=()=>[['分屏打开',()=>openSearchHit(t.owner,query,t.actualId||t.id,true)]];heading.append(el('span','searchhit',label(find(t.owner))));row.append(heading,btn('⋯',e=>menuAt(e,items())));
            row.addEventListener('click',e=>openSearchHit(t.owner,query,t.actualId||t.id,e.ctrlKey||e.metaKey));context(row,items,null,true);nav.append(row);
        }
        for(const n of list){
            const source=searchBodyText(n.body);
            if(searchWindow(label(n),query)||searchWindow(source,query))add(n,0,true,source);
        }
    }
    else for(const n of children(view,null))add(n,0);
    renderNavEmpty(query,'尚无章节，点击 ＋ 新建。');
    syncDirectorySelection();
    if(focusedTree===selectedId)nav.querySelector('.treeNavRow.selected')?.focus({preventScroll:true});
    rememberPosition();
}
function normalizeOrder(space){db[space]=flat(space);db[space].forEach((n,i)=>{n.order=i;n.level=ancestors(n).length+1})}
function moveTo(id,other,where){
    if(!requireEditAccess())return;
    const n=find(id),t=find(other);if(!n||!t||id===other||spaceOf(id)!==spaceOf(other))return;
    const s=spaceOf(id);if(ancestors(t).includes(id)){showToast('不能移动到自己的下级');return}
    checkpoint();n.parent=where==='inside'?other:(t.parent||null);
    const list=db[s];list.splice(list.indexOf(n),1);
    let at=list.indexOf(t);if(where==='after'||where==='inside')at++;
    if(where==='inside'){const last=descendants(s,other).at(-1);if(last)at=list.indexOf(last)+1}
    list.splice(Math.max(0,at),0,n);normalizeOrder(s);if(n.parent)open.add(n.parent);change(true);
}
function changeSoftAnnotationVisibility(){
    const positions=[...paneBox.children].filter(p=>p.clientHeight).map(p=>({pane:p,card:firstVisibleChapterCard(p),top:p.scrollTop,left:p.scrollLeft}));
    for(const r of positions)r.offset=r.card?.getBoundingClientRect().top;
    if(selectedNoteId&&deletedAnnotation(selectedNoteId))clearNoteLabel();
    let invalid=false;
    for(const p of panes)if(!p.history&&p.id&&deletedAnnotation(p.id)){p.id=null;p.edit=false;invalid=true}
    change(false,null,true);
    if(view==='blocks')renderNav();
    if(invalid)renderPanes(false,true);
    if(dialog.open&&dialog._trashView)showTrash();
    for(const {pane,card,top,left,offset} of positions){
        if(!pane.isConnected)continue;
        pane.scrollTop=card?.isConnected&&!card.hidden?pane.scrollTop+card.getBoundingClientRect().top-offset:top;
        pane.scrollLeft=left;capturePane(pane)
    }
    rememberPosition();scheduleViewportLines()
}
function deleteNode(n){
    if(!n)return;
    const s=spaceOf(n.id);if(s==='blocks'?!canEditAnnotation(n.id):!requireEditAccess())return;
    const kids=s==='blocks'?[]:descendants(s,n.id);
    const nodeIds=new Set([n.id,...kids.map(x=>x.id)]);
    if(s==='blocks'&&dialog.open&&nodeIds.has(dialog._noteId))closeWorkbenchDialog();
    const ids=new Set([...nodeIds,...[n,...kids].flatMap(objectIds),...[...targets.values(),...aliases.values()].filter(t=>nodeIds.has(t.owner)).map(t=>t.id)]);
    if(s==='thesis'){
        const count=all().filter(x=>!nodeIds.has(x.id)&&[...x.body.matchAll(refPattern())].some(m=>['ref','eqref'].includes(m[1])&&ids.has(m[2]))).length;
        if(count&&!confirm('删除“'+n.title+'”'+(kids.length?'及 '+kids.length+' 个下级':'')+'会导致 '+count+' 个节点中的交叉引用失效。仍然删除？'))return;
    }
    if(dialog.open&&ids.has(dialog._noteId))closeWorkbenchDialog();
    checkpoint(null,n.id);
    if(s==='blocks'){
        if(!n.deletedAt)n.deletedAt=new Date().toISOString();
        changeSoftAnnotationVisibility();return
    }
    db[s]=db[s].filter(x=>!nodeIds.has(x.id));panes.forEach(p=>{if(!p.history&&nodeIds.has(p.id)){p.id=null;p.edit=false}});change(true)
}
function restoreTrash(entry){
    if(!canEditAnnotation(entry.id))return;
    const n=find(entry.id);if(!n?.deletedAt)return;
    checkpoint(null,n.id);delete n.deletedAt;
    const query=search.trim().toLowerCase();
    if(view==='blocks'&&query&&!searchWindow(searchBodyText(n.body),query)){
        clearSearchJump();search='';$('search').value=''
    }
    changeSoftAnnotationVisibility();
    if(view==='blocks'){
        const row=[...paneBox.querySelectorAll('.activepane .annotationRow')].find(row=>row.dataset.noteId===n.id);
        row?.scrollIntoView({block:'nearest'})
    }
}
function purgeTrashEntries(entries){
    const nodes=entries.map(e=>find(e.id)).filter(n=>n?.deletedAt&&canEditAnnotation(n.id));
    if(!nodes.length)return;
    const removed=new Set(nodes.map(n=>n.id)),ids=new Set(nodes.flatMap(n=>[n.id,...objectIds(n)]));
    checkpoint(null,nodes[0].id,'annotation-preserve-view');
    db.blocks=db.blocks.filter(x=>!removed.has(x.id));
    for(const x of all()){
        x.body=visibleAnnotationBody(x.body,ids);
        if(removed.has(x.parent))x.parent=null;
        if(x.objectBindings)x.objectBindings=x.objectBindings.filter(b=>!ids.has(b.targetId));
        if(x.freePlacements)x.freePlacements=x.freePlacements.filter(p=>!removed.has(p.pageId));
        if(removed.has(x.annotation?.owner))delete x.annotation
    }
    normalizeOrder('blocks')
    change(true);showTrash()
}
function purgeTrash(entry){
    if(!canEditAnnotation(entry.id)||!confirm('永久删除该批注及其关联锚点？'))return;
    purgeTrashEntries([entry]);
}
function clearTrash(){
    const entries=trashEntries();
    if(guestEditor||!entries.length||entries.some(e=>!canEditAnnotation(e.id)))return;
    if(!confirm('清空回收站中的 '+entries.length+' 条批注及其关联锚点？已提交的 Git 历史将保留。'))return;
    purgeTrashEntries(entries);
}
function showTrash(){
    const d=showDialog('回收站');
    dialog._trashView=true;
    const entries=trashEntries();
    if(!entries.length){d.append(el('p','muted','回收站为空'));return}
    const clear=btn('清空回收站',clearTrash);clear.disabled=entries.some(e=>!canEditAnnotation(e.id));d.append(clear);
    for(const entry of entries){
        const row=el('div','trashRow'),info=el('div');
        info.append(el('strong','',blockLabel(entry.nodes[0].body)),el('div','small',new Date(entry.deletedAt).toLocaleString()+(entry.nodes.length>1?' · '+entry.nodes.length+' 个批注':'')));
        const restore=btn('恢复',()=>restoreTrash(entry));restore.disabled=!canEditAnnotation(entry.id);
        const purge=btn('永久删除',()=>purgeTrash(entry));purge.disabled=!canEditAnnotation(entry.id);
        row.append(info,restore,purge);d.append(row);
    }
}
let dialogPlacementVersion=0;
function closeWorkbenchDialog(){
    if(!dialog.open)return;
    // MediaRecorder delivers its last chunk asynchronously, even after stop().
    const record=dialog._commitNote&&dialog.querySelector('.visualDocument')?._recordButton;
    if(record?._finishOnClose){record._finishOnClose();return}
    const commit=dialog._commitNote;dialog._commitNote=null;
    if(commit)commit();else dialog.close()
}
function showDialog(title,options={}){
    dialog._trashView=false;
    if(dialog.open&&dialog._commitNote)closeWorkbenchDialog();
    clearNoteLabel();
    dialog._commitNote=null;
    dialog._noteId=null;
    dialog._noteValue=null;
    hideFloatingTools();
    dialog._placementController?.abort();dialog._placementController=null;
    const generation=++dialogPlacementVersion;
    dialog._relativeOffset=null;
    dialog._noteSize=null;
    dialog.style.width='';dialog.style.height='';dialog.style.maxWidth='';dialog.style.maxHeight='';
    dialog.classList.remove('blankNoteDialog');
    releaseReviewNoteRanges();
    const d=$('dialogBody'),h=el('h2','',title);d.inert=reconnecting;d.replaceChildren(h);
    const floating=!!options.floating;
    if(dialog.open&&dialog.classList.contains('floatingDialog')!==floating)dialog.close();
    dialog.classList.toggle('floatingDialog',floating);
    dialog.style.left='';dialog.style.top='';dialog.style.margin='';
    if(!dialog.open){if(floating)dialog.show();else dialog.showModal()}
    refreshFloatingTools();
    if(floating){
        const anchored=typeof options.anchorRect==='function';
        let dragging=false;
        const initial=options.relativeOffset;let unanchoredPosition={x:(options.x??innerWidth/2)+14,y:(options.y??innerHeight/3)+12};
        if(anchored)dialog._relativeOffset={x:Number.isFinite(initial?.x)?initial.x:14,y:Number.isFinite(initial?.y)?initial.y:8};
        const position=(x,y)=>{
            const v=window.visualViewport,left=v?.offsetLeft||0,top=v?.offsetTop||0;
            const right=left+(v?.width||innerWidth);
            let bottom=top+(v?.height||innerHeight);
            const keyboard=navigator.virtualKeyboard?.boundingRect;
            if(keyboard?.height>0&&keyboard.top>top)bottom=Math.min(bottom,keyboard.top);
            const tools=$('floatingTools');
            if(dialog.classList.contains('blankNoteDialog')&&mobileMathQuery.matches&&floatingToolsEnabled&&!tools.hidden)bottom-=tools.offsetHeight+4;
            dialog.style.maxWidth=Math.max(0,right-left-16)+'px';
            dialog.style.maxHeight=Math.max(0,bottom-top-16)+'px';
            dialog.style.margin='0';
            dialog.style.left=Math.max(left+8,Math.min(x,right-dialog.offsetWidth-8))+'px';
            dialog.style.top=Math.max(top+8,Math.min(y,bottom-dialog.offsetHeight-8))+'px'
        };
        const currentAnchor=()=>{try{const r=options.anchorRect?.();return r&&r.height>0&&Number.isFinite(r.left)?r:null}catch{return null}};
        const place=()=>{if(generation!==dialogPlacementVersion||!dialog.open||!dialog.classList.contains('floatingDialog'))return;if(anchored){const r=currentAnchor();if(r&&!dragging)position(r.left+dialog._relativeOffset.x,r.bottom+dialog._relativeOffset.y)}else if(!dragging)position(unanchoredPosition.x,unanchoredPosition.y)};
        place();requestAnimationFrame(place);
        if(anchored){const follow=()=>{if(generation!==dialogPlacementVersion||!dialog.open)return;place();requestAnimationFrame(follow)};requestAnimationFrame(follow)}
        else{
            const controller=new AbortController(),opts={signal:controller.signal};dialog._placementController=controller;
            dialog.addEventListener('close',()=>controller.abort(),{once:true,...opts});
            window.addEventListener('resize',place,opts);
            window.visualViewport?.addEventListener('resize',place,opts);
            window.visualViewport?.addEventListener('scroll',place,opts);
            navigator.virtualKeyboard?.addEventListener('geometrychange',place,opts);
        }
        h.addEventListener('pointerdown',e=>{
            if(e.button!==0)return;e.preventDefault();h.setPointerCapture(e.pointerId);dragging=true;
            const r=dialog.getBoundingClientRect(),x=e.clientX,y=e.clientY;
            const move=ev=>position(r.left+ev.clientX-x,r.top+ev.clientY-y);
            const end=()=>{h.removeEventListener('pointermove',move);h.removeEventListener('pointerup',end);h.removeEventListener('pointercancel',end);const a=currentAnchor(),box=dialog.getBoundingClientRect();if(anchored&&a){dialog._relativeOffset={x:Math.round(box.left-a.left),y:Math.round(box.top-a.bottom)};options.onPositionChange?.({...dialog._relativeOffset})}else if(!anchored){unanchoredPosition={x:box.left,y:box.top}}dragging=false};
            h.addEventListener('pointermove',move);h.addEventListener('pointerup',end);h.addEventListener('pointercancel',end)
        })
    }
    return d
}
function remapCopiedObjects(s,own=null,force=false,map=new Map()){
    const occupied=occupiedObjectIds();
    s=s.replace(objectPattern(),(m,k,id)=>{
        if(force||occupied.has(id))map.set(id,k+'-'+uid());
        if(k==='figure'){
            m=normalizeFigureImages(m,id);
            m=m.replace(figureImagePattern(),(full,alt,url,title)=>{
                const child=figureImageId(title,id,0);
                if(force||occupied.has(child))map.set(child,'subfig-'+uid());
                return figureImageMarkup(alt,url,title,map.get(child)||child)
            })
        }
        return map.has(id)?m.replace(':::'+k+' '+id,':::'+k+' '+map.get(id)):m
    });
    for(const [alias,t] of aliases)if(map.has(t.actualId)&&!map.has(alias))map.set(alias,map.get(t.actualId));
    const rewrite=raw=>raw.replace(refPattern(),(m,k,id)=>k!=='cite'&&map.has(id)?'[['+k+':'+map.get(id)+']]':m);
    return rewrite(s.replace(figureImagePattern(),(m,alt,url,title)=>{
        const caption=subfigureCaption(title);
        if(caption===null)return m;
        return subfigureCaptionMarkup(alt,url,title,figureImageId(title,'clipboard',0),rewrite(caption))
    }))
}
// Locate the actual changed content in the restored snapshot, not the page
// that happens to be visible when Undo or Redo is invoked.
function undoLocation(before,after,origin){
    if(origin?.preserveView)return {preserveView:true};
    const old=[...before.thesis,...before.blocks],now=[...after.thesis,...after.blocks];
    const oldById=new Map(old.map(n=>[n.id,n])),nowById=new Map(now.map(n=>[n.id,n]));
    const changed=now.filter(n=>!syncEqual(n,oldById.get(n.id))),removed=old.filter(n=>!nowById.has(n.id));
    const preferred=changed.find(n=>n.id===origin?.owner)||removed.find(n=>n.id===origin?.owner);
    if(origin?.owner===DOCUMENT_ROOT&&(before.title!==after.title||!syncEqual(before.cover,after.cover)))return {owner:DOCUMENT_ROOT,pane:origin?.pane,title:true,coverKey:Object.keys({...before.cover,...after.cover}).find(k=>before.cover?.[k]!==after.cover?.[k])};
    const n=preferred||changed.find(n=>!oldById.has(n.id))||removed[0]||changed.find(n=>n.body!==oldById.get(n.id)?.body)||changed[0];
    if(!n)return before.title!==after.title?{owner:DOCUMENT_ROOT,pane:origin?.pane,title:true}:null;
    const note=(after.blocks.some(x=>x.id===n.id)||before.blocks.some(x=>x.id===n.id));
    if(note&&origin?.view==='thesis')return {preserveView:true};
    if(!nowById.has(n.id)){
        const list=note?after.blocks:after.thesis,previous=note?before.blocks:before.thesis;
        const fallback=nowById.get(n.parent)||list[Math.min(previous.findIndex(x=>x.id===n.id),list.length-1)];
        return {owner:fallback?.id,overview:note,pane:origin?.pane,title:true}
    }
    const previous=oldById.get(n.id);
    if(note&&previous&&!!previous.deletedAt!==!!n.deletedAt)return {preserveView:true};
    if(note&&origin?.overview)return {owner:n.id,overview:true,pane:origin.pane};
    if(!previous||previous.body===n.body)return {owner:n.id,pane:origin?.pane,title:!note};
    return {owner:n.id,pane:origin?.pane,...undoBodyLocation(previous.body,n.body)}
}
function undoBodyLocation(before,after){
    const a=visualParts(before),b=visualParts(after);let index=0;
    while(index<a.length&&index<b.length&&a[index].raw===b[index].raw)index++;
    const old=a[index],part=b[index];
    let offset=old&&part&&old.kind===part.kind?undoOffset(old.raw,part.raw):0;
    if(index>=b.length){index=Math.max(0,b.length-1);offset=b[index]?.raw.length||0}
    return {index,object:b[index]?.id,offset,...undoObjectField(old,b[index])}
}
function undoOffset(a,b){
    let i=0;while(i<a.length&&i<b.length&&a[i]===b[i])i++;return i
}
// Resolve editable subfields from the restored content, not the currently
// focused control (which may belong to another chapter or the toolbar).
function undoObjectField(a,b){
    if(!a||!b||a.id!==b.id||a.kind!==b.kind||!['figure','table'].includes(b.kind))return {};
    const field=(name,old,now,id)=>({field:name,fieldId:id,offset:undoOffset(old,now)});
    const x=a.body.split('\n')[0],y=b.body.split('\n')[0];
    if(x!==y)return field('caption',x,y);
    if(b.kind==='figure'){
        const captions=p=>new Map([...p.body.matchAll(figureImagePattern())].map((m,i)=>[figureImageId(m[3],p.id,i),subfigureCaption(m[3])??'']));
        const before=captions(a);
        for(const [id,now] of captions(b))if(before.has(id)&&before.get(id)!==now)return field('subfigure',before.get(id),now,id);
    }else{
        const x=tableData(a.body),y=tableData(b.body);
        if(x&&y){
            if(x.note!==y.note)return field('note',x.note,y.note);
            const before=new Map(x.cells.map(c=>[c.id,c.text]));
            for(const cell of y.cells)if(before.has(cell.id)&&before.get(cell.id)!==cell.text)return field('cell',before.get(cell.id),cell.text,cell.id)
        }
    }
    return {}
}
function undoTextCaret(area,offset){
    // Compare serialized prefixes so Markdown formatting and atomic inline
    // objects do not count as ordinary rendered characters.
    const range=document.createRange(),prefix=document.createRange();
    prefix.selectNodeContents(area);
    // A changed inline formula occupies a serialized range but has no prose
    // text nodes. Restore its adjacent caret, not a distant text node.
    const prefixLength=()=>{const fragment=area.cloneNode(false);fragment.append(prefix.cloneContents());return richMarkdown(fragment,true).length};
    for(const atom of area.querySelectorAll('.inlineMathAtom')){
        prefix.setEndBefore(atom);const start=prefixLength();
        prefix.setEndAfter(atom);const end=prefixLength();
        if(offset<start||offset>end)continue;
        focusEditorControl(area,{preventScroll:true});const selection=getSelection();
        selection.removeAllRanges();selection.addRange(inlineMathEdge(atom,offset>start));
        return ()=>atom.getBoundingClientRect()
    }
    const points=[];
    const walker=document.createTreeWalker(area,NodeFilter.SHOW_TEXT,{acceptNode:n=>n.parentElement.closest('[contenteditable=false],math-field,.reviewInlineGhost')?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT});
    let node;while(node=walker.nextNode())points.push(node);
    let lo=0,hi=points.length-1;
    const length=(n,i)=>{prefix.setEnd(n,i);return prefixLength()};
    while(lo<hi){const mid=(lo+hi)>>1;if(length(points[mid],points[mid].length)<offset)lo=mid+1;else hi=mid}
    node=points[lo];
    if(node){let l=0,h=node.length;while(l<h){const m=(l+h)>>1;if(length(node,m)<offset)l=m+1;else h=m}range.setStart(node,l);range.collapse(true)}
    else{range.selectNodeContents(area);range.collapse(false)}
    focusEditorControl(area,{preventScroll:true});const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
    return ()=>caretBounds(range)
}
// The restored caret is authoritative; only reveal it when outside the readable area.
function revealUndoRect(scroller,rect,caret=false){
    if(!rect?.height||!scroller?.clientHeight)return;
    const bounds=scroller.getBoundingClientRect(),v=window.visualViewport;
    const toolbar=scroller.querySelector(':scope > .toolbar');
    const top=Math.max(bounds.top,toolbar?.getBoundingClientRect().bottom||bounds.top,v?.offsetTop||0);
    const bottom=Math.min(bounds.bottom,(v?.offsetTop||0)+(v?.height||innerHeight));
    if(bottom<=top)return;
    if(caret?rect.top>=top&&rect.bottom<=bottom:rect.bottom>top&&rect.top<bottom)return;
    if(rect.top<top)scroller.scrollTop+=rect.top-top-8;
    else if(rect.bottom>bottom)scroller.scrollTop+=Math.min(rect.bottom-bottom+8,rect.top-top-8);
}
function captureUndoAnchor(pane,previous){
    if(!previous||!previous.top||pane._readingPane.history)return;
    const card=firstVisibleChapterCard(pane,(pane.querySelector(':scope > .toolbar')?.offsetHeight||0)+8);
    if(!card)return;
    const rect=card.getBoundingClientRect(),bounds=pane.getBoundingClientRect();
    if(rect.top<bounds.bottom)previous.anchor={...scopeCardLocation(card),offset:rect.top-bounds.top}
}
function restoreUndoViewport(pane,viewports){
    if(!pane)return;
    pane._restoringReading=false;
    const previous=viewports.get(pane._readingPane);
    if(!previous||previous.id!==pane._readingId)return;
    const anchor=previous.anchor;
    const card=anchor&&scopePositionTarget(pane,anchor);
    if(card?.getClientRects().length)pane.scrollTop+=card.getBoundingClientRect().top-pane.getBoundingClientRect().top-anchor.offset;
    else pane.scrollTop=previous.top;
    pane.scrollLeft=previous.left
}
function focusUndoCard(doc,location){
    const cards=[...doc.querySelectorAll(':scope > .visualBody > .visualCard')];
    const card=(location.object&&cards.find(c=>c.dataset.object===location.object))||cards[Math.min(location.index??0,cards.length-1)];
    card?._setFolded?.(false);
    const field=location.field;
    const area=field==='caption'?card?.querySelector(':scope > .visualCardContent > .richText'):
        field==='note'?card?.querySelector(':scope > .visualCardContent > .academicTableNote'):
        field==='cell'?[...card?.querySelectorAll('[data-cell] .richText')||[]].find(c=>c.closest('[data-cell]').dataset.cell===location.fieldId):
        field==='subfigure'?[...card?.querySelectorAll('[data-subfigure] .subfigureCaptionInput')||[]].find(c=>c.closest('[data-subfigure]').dataset.subfigure===location.fieldId):
        card?.matches('.part-text')&&card.querySelector('.richText');
    let measure;
    if(area&&canEditControl(area)){
        if(area.matches('textarea,input')){
            focusEditorControl(area,{preventScroll:true});area.setSelectionRange(location.offset??0,location.offset??0);measure=()=>area.getBoundingClientRect()
        }else measure=undoTextCaret(area,location.offset??0)
    }
    else if(card&&card._part.kind!=='text')card._selectWhole?.();
    else doc.focus({preventScroll:true});
    return {card,index:cards.indexOf(card),measure}
}
function focusUndoLocation(location,viewports){
    if(!location)return;
    if(location.preserveView){
        for(const pane of paneBox.children)restoreUndoViewport(pane,viewports);
        rememberPosition();scheduleToolbarUpdate();return
    }
    const {owner,overview}=location;
    if(owner===DOCUMENT_ROOT){const pi=livePaneIndex(location.pane);if(pi<0)return;if(panes[pi].id!==DOCUMENT_ROOT)select(DOCUMENT_ROOT,pi);const pane=paneBox.children[pi],title=location.coverKey?[...pane?.querySelectorAll('.coverFieldInput')||[]].find(x=>x.dataset.coverKey===location.coverKey):pane?.querySelector('.documentTitleInput');if(title){if(title.closest('details'))title.closest('details').open=true;restoreUndoViewport(pane,viewports);focusEditorControl(title,{preventScroll:true});revealUndoRect(pane,title.getBoundingClientRect())}return}
    if(overview){
        if(view!=='blocks'||panes[active]?.id)setView('blocks');
        const row=[...paneBox.querySelectorAll('.annotationRow')].find(r=>r.dataset.noteId===owner);
        if(row){const pane=row.closest('.pane');restoreUndoViewport(pane,viewports);row.focus({preventScroll:true});revealUndoRect(pane,row.getBoundingClientRect());capturePane(pane);rememberPosition()}
        return
    }
    if(!owner||!find(owner))return;
    const pi=spaceOf(owner)===view&&panes[location.pane]&&!panes[location.pane].history?location.pane:active;
    const existing=paneBox.children[pi];
    const contains=spaceOf(owner)===view&&existing&&(panes[pi].id===DOCUMENT_ROOT||panes[pi].id===owner||ancestors(find(owner)).includes(panes[pi].id));
    if(!contains)select(owner,pi);else activateReviewPane(pi);
    const pane=paneBox.children[active];if(!pane)return;
    const doc=ensureChapterOwner(pane,owner);if(!doc)return;
    for(let parent=doc.parentElement;parent&&parent!==pane;parent=parent.parentElement)if(parent.tagName==='DETAILS')parent.open=true;
    restoreUndoViewport(pane,viewports);
    const heading=[...pane.querySelectorAll('.editableHeading')].find(h=>h.dataset.bindObject===owner);
    let card,index=0,measure,target;
    if(location.title){
        const input=heading?.querySelector('.editableTitle');
        if(input&&canEditControl(input))focusEditorControl(input,{preventScroll:true});
        target=heading||doc
    }else{
        ({card,index,measure}=focusUndoCard(doc,location));target=card||doc
    }
    // Focus/selection and MathLive layout can move the browser's scroll
    // container. Apply the saved viewport after focus, before measuring.
    restoreUndoViewport(pane,viewports);
    const rect=measure?.();
    revealUndoRect(pane,rect?.height?rect:target.getBoundingClientRect(),!!rect?.height);
    if(lockedPages()){
        const peer=paneBox.children[1-active];
        if(peer?.clientHeight)restoreUndoViewport(peer,viewports);
        alignLockedPeer(active,{owner,object:card?.dataset.object||null,index},true)
    }
    capturePane(pane);rememberPosition();scheduleToolbarUpdate()
}
function restoreLocalUndoBody(current,snapshot,location){
    if(!location?.owner||location.title||location.overview||location.preserveView||spaceOf(location.owner)!=='thesis')return false;
    const before=current.thesis.find(n=>n.id===location.owner),after=snapshot.thesis.find(n=>n.id===location.owner),node=find(location.owner);
    if(!before||!after||!node||before.body===after.body)return false;
    // Only a single body change qualifies. Node identity must be retained
    // because mounted editors close over the live node object.
    const patched=current.thesis.map(n=>n.id===before.id?{...n,body:after.body}:n);
    if(!syncEqual(patched,snapshot.thesis)||!syncEqual(current.blocks,snapshot.blocks)||!syncEqual(current.trash,snapshot.trash)||current.title!==snapshot.title||!syncEqual(current.cover,snapshot.cover))return false;
    const docs=[...paneBox.querySelectorAll('.pane:not(.historicalPane) .visualDocument')].filter(d=>d._owner===node.id);
    if(!docs.length)return false;
    const plans=docs.map(d=>d._planUndoBody?.(after.body));if(plans.some(p=>!p))return false;
    node.body=after.body;for(const apply of plans)apply();
    change(false,docs[0]);
    // Undo restores a completed edit, not an in-progress keystroke.
    // Rebuild deletion geometry before measuring the restored caret.
    if(liveDiff)refreshReviewProjection();
    return true
}
function restoreSoftAnnotationUndo(current,snapshot){
    if(!syncEqual(current.thesis,snapshot.thesis)||!syncEqual(current.trash,snapshot.trash)||current.title!==snapshot.title||!syncEqual(current.cover,snapshot.cover)||current.blocks.length!==snapshot.blocks.length)return false;
    const edits=[];
    for(let i=0;i<current.blocks.length;i++){
        const {deletedAt:before,...a}=current.blocks[i],{deletedAt:after,...b}=snapshot.blocks[i];
        if(!syncEqual(a,b))return false;
        if(before!==after)edits.push([a.id,after])
    }
    if(!edits.length)return false;
    for(const [id,deletedAt] of edits){const n=find(id);if(deletedAt)n.deletedAt=deletedAt;else delete n.deletedAt}
    changeSoftAnnotationVisibility();return true
}
function undo(redo){
    endTypingUndo();if(reviewBusy||!canUndoEntry(redo)||(!dialog.open&&panes[active]?.history))return;const only=reviewOnlyUndo(redo);
    const a=redo?redoStack:undoStack,b=redo?undoStack:redoStack;if(!a.length){showToast('无可'+(redo?'重做':'撤销')+'的操作');return}
    const s=a.pop(),current=reviewUndoSnapshot();b.push({...current,undoOrigin:s.undoOrigin,annotationOnly:s.annotationOnly});
    const location=only?null:undoLocation(current,s,s.undoOrigin);
    const viewports=new Map([...paneBox.children].filter(p=>p.clientHeight).map(p=>[p._readingPane,{id:p._readingId,top:p.scrollTop,left:p.scrollLeft}]));
    reviewRestoreUndo(s.review);if(s.review?.taskId===reviewTask?.taskId)reviewSelected=s.reviewSelected||null;
    if(only){refreshReviewUI();const u=currentReviewUnits().find(u=>u.key===reviewSelected);if(u)jumpReview(u);scheduleToolbarUpdate();return}
    if(restoreSoftAnnotationUndo(current,s))return;
    if(restoreLocalUndoBody(current,s,location)){focusUndoLocation(location,viewports);return}
    for(const pane of paneBox.children)captureUndoAnchor(pane,viewports.get(pane._readingPane));
    db.thesis=s.thesis;db.blocks=s.blocks;db.trash=s.trash;if(s.title)db.title=s.title;else delete db.title;if(s.cover)db.cover=s.cover;else delete db.cover;updateDocumentIdentity();panes.forEach(p=>{if(!p.history&&p.id!==DOCUMENT_ROOT&&(!find(p.id)||deletedAnnotation(p.id)))p.id=null});change(true);for(const pane of paneBox.children)restoreUndoViewport(pane,viewports);focusUndoLocation(location,viewports);if(dialog.open&&dialog._trashView===true)showTrash()
}
function math(e,tex,display=false){
    try{katex.render(tex,e,{displayMode:display,throwOnError:false,strict:'ignore',trust:false,macros:{'\\textmu':'\\mu'}})}
    catch(err){e.textContent=tex;e.title=err.message}
}
function refSpan(kind,id){
    if(kind==='cite'){const s=el('span','muted citationRef','['+id.replaceAll(',',', ')+']');s.title='参考文献键：'+id;return s}
    const note=db.blocks.find(n=>n.id===id);if(note)return el('span','muted',blockLabel(note.body));
    const t=resolve(id);
    if(!t)return el('span','badref','〔未解析：'+id+'〕');
    const s=el('a','ref',referenceLabel(kind,id));s.href='#';s.dataset.ref=id;s.title=t.title||id;
    s.addEventListener('click',e=>{e.preventDefault();e.stopPropagation();jump(id,e.shiftKey||e.ctrlKey||e.metaKey)});
    context(s,()=>refMenu(t),()=>resolve(t.id)||t,true);return s
}
async function previewImageBlob(src,turns,original=false){
    const response=await fetch(src);
    if(!response.ok)throw new Error('图片读取失败');
    const blob=await response.blob();
    if(!turns&&(original||blob.type==='image/png'))return blob;
    const worker=new Worker(appURL('/image-worker.js'));
    try{
        return await new Promise((resolve,reject)=>{
            const fail=()=>reject(new Error('图片转换失败'));
            worker.onerror=worker.onmessageerror=fail;
            worker.onmessage=({data})=>data?resolve(data):fail();
            worker.postMessage({blob,turns})
        })
    }finally{worker.terminate()}
}
async function applyImageRotation(wrap,src,turns){
    const workspace=currentWorkspace?.id,job=Symbol();
    wrap._rotationJob=job;
    const current=()=>workspace===currentWorkspace?.id&&wrap._rotationJob===job;
    const valid=()=>wrap.isConnected&&canEditControl(wrap)&&wrap.querySelector('img')?.getAttribute('src')===src;
    try{
        const image=pendingImage(await previewImageBlob(src,turns));
        if(!current())return;
        if(!valid())throw new Error('原图已变化，未应用旋转');
        const uploaded=await visualImageUpload(image,workspace);
        if(!current())return;
        if(!uploaded)throw new Error('图片上传失败，正文未修改');
        if(!valid()||!wrap._replaceImage(image.url))throw new Error('原图已变化，未应用旋转')
    }catch(error){if(current())showToast(error.message)}
    finally{if(wrap._rotationJob===job)delete wrap._rotationJob}
}
function showImagePreview(src,alt,wrap=null){
    src=nativeImageURL(src);
    const name=decodeURIComponent(new URL(src,location.href).pathname.split('/').pop());
    const d=showDialog(alt||name||'图片'),f=el('img','imagefull'),actions=el('div','imagePreviewActions'),status=el('div','imagePreviewStatus');
    const frame=el('div','imagePreviewFrame');
    const viewport=el('div','imagePreviewViewport');
    viewport.append(frame);
    frame.append(f);
    let turns=0,zoom=1,x=0,y=0,gesture=null;
    const pointers=new Map();
    const clampZoom=value=>Math.max(.1,Math.min(8,value));
    function setZoom(scale,dx,dy){
        // Keep a draggable patch visible even when the image passes behind the toolbar.
        const area=viewport.getBoundingClientRect(),bar=actions.getBoundingClientRect();
        const limit=(offset,size,span,inset=0)=>{
            const edge=(span+size)/2-Math.min(32,size,span/2);
            return Math.max(-edge,Math.min(Math.max(0,edge-inset),offset))
        };
        zoom=scale;
        const width=frame.offsetWidth*zoom,height=frame.offsetHeight*zoom;
        x=limit(dx,width,area.width);
        const center=area.left+area.width/2+x;
        const overBar=center+width/2>bar.left&&center-width/2<bar.right;
        y=limit(dy,height,area.height,overBar?area.bottom-bar.top:0);
        frame.style.transform=`translate(${x}px,${y}px) scale(${zoom})`
    }
    viewport.addEventListener('wheel',e=>{
        if(!f.naturalWidth||!e.deltaY)return;
        e.preventDefault();
        const delta=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?viewport.clientHeight:1);
        const scale=clampZoom(zoom*Math.exp(-delta*.002));
        const rect=viewport.getBoundingClientRect(),ratio=scale/zoom;
        const px=e.clientX-rect.left-rect.width/2,py=e.clientY-rect.top-rect.height/2;
        if(scale===zoom)return;
        if(scale<=1&&scale<zoom)setZoom(scale,0,0);
        else if(e.target===viewport)setZoom(scale,x,y);
        else setZoom(scale,px+(x-px)*ratio,py+(y-py)*ratio)
    },{passive:false});
    function measureGesture(){
        const [a,b=a]=pointers.values();
        return {cx:(a.clientX+b.clientX)/2,cy:(a.clientY+b.clientY)/2,
            distance:Math.max(1,Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY))}
    }
    function startGesture(blank=false){
        gesture=pointers.size?{...measureGesture(),x,y,zoom,blank}:null
    }
    viewport.addEventListener('pointerdown',e=>{
        if(e.button!==0||pointers.size>=2)return;
        e.target.setPointerCapture(e.pointerId);
        pointers.set(e.pointerId,e);
        startGesture(pointers.size===1&&e.target===viewport)
    },true);
    viewport.addEventListener('pointermove',e=>{
        if(!pointers.has(e.pointerId))return;
        pointers.set(e.pointerId,e);
        const {cx,cy,distance}=measureGesture(),g=gesture;
        const dx=cx-g.cx,dy=cy-g.cy;
        if(g.blank&&Math.hypot(dx,dy)<8)return;
        g.blank=false;
        const scale=clampZoom(g.zoom*distance/g.distance),ratio=scale/g.zoom;
        const rect=viewport.getBoundingClientRect();
        const px=g.cx-rect.left-rect.width/2,py=g.cy-rect.top-rect.height/2;
        setZoom(scale,dx+px+(g.x-px)*ratio,dy+py+(g.y-py)*ratio)
    });
    function endGesture(e){
        if(!pointers.delete(e.pointerId))return;
        const dismiss=gesture.blank&&e.type==='pointerup';
        startGesture();
        if(dismiss)closeWorkbenchDialog()
    }
    for(const type of ['pointerup','pointercancel','lostpointercapture'])viewport.addEventListener(type,endGesture);
    function rotate(step){
        setZoom(1,0,0);
        turns=(turns+step+4)%4;
        status.textContent='';
        frame.classList.toggle('sideways',turns%2===1);
        f.style.rotate=turns*90+'deg';
        applyButton.disabled=!turns
    }
    function rotationButton(step,label){
        const button=btn(step<0?'↶':'↷',()=>rotate(step));
        button.title=label;button.setAttribute('aria-label',label);button.disabled=true;
        return button
    }
    const left=rotationButton(-1,'向左旋转 90°'),right=rotationButton(1,'向右旋转 90°');
    f.onload=()=>{
        frame.style.setProperty('--photo-width',f.naturalHeight+'px');
        frame.style.setProperty('--photo-ratio',f.naturalHeight/f.naturalWidth);
        left.disabled=right.disabled=false
    };
    f.src=src;f.alt=alt||name;f.draggable=false;
    // Preserve the browser's native image menu (also useful on HTTP clients
    // that cannot use the async system clipboard).
    for(const type of ['contextmenu','pointerdown'])f.addEventListener(type,e=>e.stopPropagation());
    status.setAttribute('role','status');
    const copyButton=btn('复制图像',async()=>{
        if(!navigator.clipboard?.write||!window.ClipboardItem){status.textContent='当前浏览器不支持直接复制，请右键或长按图片复制';return}
        copyButton.disabled=true;status.textContent='';
        try{
            // Start the clipboard write during the click, before awaiting
            // network/decoding work, to retain browser user activation.
            const png=previewImageBlob(src,turns);
            png.catch(()=>{});
            await navigator.clipboard.write([new ClipboardItem({'image/png':png})]);
            localClipboard=null;localClipboardPreferred=false;
            status.textContent='图像已复制';
        }catch{status.textContent='复制失败，请检查剪贴板权限，或右键/长按图片复制'}
        finally{copyButton.disabled=false}
    });
    copyButton.classList.add('imagePreviewCopy');
    copyButton.setAttribute('aria-keyshortcuts','Control+C Meta+C');
    copyButton.title='Ctrl+C / ⌘C';
    const saveButton=btn('保存图像',async()=>{
        saveButton.disabled=true;status.textContent='';
        try{
            const angle=turns;
            const url=URL.createObjectURL(await previewImageBlob(src,angle,true)),a=el('a');a.href=url;
            const extension=name.match(/\.[^.]+$/)?.[0];
            a.download=alt&&extension&&alt.toLowerCase().endsWith(extension.toLowerCase())&&!/[\\/:*?"<>|]/.test(alt)?alt:name;
            if(angle)a.download=a.download.replace(/\.[^.]+$/,'')+'-rotated.png';
            d.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
        }catch{status.textContent='保存失败，请重试'}
        finally{saveButton.disabled=false}
    });
    const applyButton=btn('应用到正文',()=>{
        if(!turns||!wrap?.isConnected||!canEditControl(wrap))return;
        closeWorkbenchDialog();
        void applyImageRotation(wrap,src,turns)
    },'imagePreviewApply');
    applyButton.disabled=true;
    actions.append(left,right);
    if(wrap?._replaceImage&&canEditControl(wrap))actions.append(applyButton);
    actions.append(copyButton,saveButton,btn('关闭',closeWorkbenchDialog));
    const controls=el('div','imagePreviewControls');
    controls.append(status,actions);
    d.append(viewport,controls);
    const resize=new ResizeObserver(()=>setZoom(zoom,x,y));
    resize.observe(viewport);
    dialog.addEventListener('close',()=>resize.disconnect(),{once:true});
    copyButton.focus({preventScroll:true});
}
function markdown(raw,host,onImageResize=null){
    raw=visibleAnnotationBody(raw,deletedAnnotationTargets);
    const cell=host.matches('[data-cell]');
    if(!cell&&!raw.trim())return;
    const fragment=el('div');
    for(const [p,t] of markdownSlots(fragment,raw,{},null,cell)){
        if(t.kind==='math'||t.kind==='display'){const a=el(t.kind==='math'?'span':'div',t.kind==='display'?'mathscroll':'previewInlineMath');math(a,t.value,t.kind==='display');p.replaceWith(a)}
        else if(t.kind==='endembed')p.remove();
        else if(t.kind==='embed')p.replaceWith(visualRef(t.kind,t.value));
        else p.replaceWith(refSpan(t.kind,t.value))
    }
    if(raw.includes('\u2003'))formatSymbolRows(fragment);
    for(const t of fragment.querySelectorAll('table')){const wrap=el('div','tablescroll');t.replaceWith(wrap);wrap.append(t)}
    let imageIndex=-1;
    for(const img of fragment.querySelectorAll('img')){
        if(!assetSource(img).startsWith('/assets/')){img.replaceWith(el('span','badref','图片来源不在本地资源目录'));continue}
        const index=++imageIndex,src=assetSource(img),key='wb-image-width:'+src;
        const wrap=el('div','imgwrap resizeImage');let w=figureWidth(img.title,onImageResize?100:localStorage.getItem(key)||100);wrap.style.width=w+'%';img.removeAttribute('title');
        wrap._setImageWidth=value=>{w=value;wrap.style.width=wrap.parentElement?.matches('.figureImageRow')?figureRowWidthStyle(w):w+'%'};
        wrap._getImageWidth=()=>w;
        function activate(){document.querySelectorAll('.resizeImage.selectedImage').forEach(x=>{if(x!==wrap)x.classList.remove('selectedImage')});wrap.classList.add('selectedImage');wrap.closest('.visualCard')?._selectImage?.(wrap)}
        function full(){showImagePreview(img.getAttribute('src'),img.alt,wrap)}
        function commit(widths=null){if(onImageResize)onImageResize(src,w,index,widths);else localStorage.setItem(key,String(w))}
        // Freeze every other image's displayed width. The selected image can
        // only use the unoccupied width of its explicit row.
        function resizeContext(){
            const row=wrap.parentElement, siblings=row.matches('.figureImageRow')?[...row.querySelectorAll(':scope > .resizeImage')]:[wrap];
            const other=siblings.filter(x=>x!==wrap),max=Math.max(0,Math.round((100-other.reduce((sum,x)=>sum+x._getImageWidth(),0))*1000)/1000);
            const gap=siblings.length>1?parseFloat(getComputedStyle(row).columnGap)||0:0;
            const usable=Math.max(1,(row.clientWidth||wrap.getBoundingClientRect().width)-gap*(siblings.length-1));
            return {siblings,max,usable}
        }
        function commitResize(siblings){
            // Old rows may contain several 100% images. Record their already
            // displayed widths once, so a reload cannot rescale the siblings.
            const changes=siblings.filter(x=>x===wrap||x._figureSourceWidth!==x._getImageWidth()).map(x=>[Number(x.dataset.imageIndex),x._getImageWidth()]);
            commit(siblings.length>1?changes:null);
            for(const x of siblings)x._figureSourceWidth=x._getImageWidth()
        }
        prepareLazyImage(img);img.draggable=false;img.addEventListener('click',e=>{e.stopPropagation();activate()});img.addEventListener('dblclick',e=>{e.stopPropagation();full()});
        img.replaceWith(wrap);wrap.append(img);context(wrap,()=>[['查看原图',full],['恢复原始显示大小',()=>{if(!canEditControl(wrap))return;const {siblings,max}=resizeContext();wrap._setImageWidth(max);commitResize(siblings)}],...(wrap.closest('.visualCard')?._menu?.()||[])]);
        for(const corner of ['nw','ne','sw','se']){
            const h=el('span','resizeHandle '+corner);h.setAttribute('role','button');h.setAttribute('aria-label','拖动图片'+corner+'角缩放');wrap.append(h);
            h.addEventListener('pointerdown',e=>{if(!canEditControl(wrap))return;e.preventDefault();e.stopPropagation();activate();h.setPointerCapture(e.pointerId);const startX=e.clientX,startY=e.clientY,startW=wrap.getBoundingClientRect().width,startH=wrap.getBoundingClientRect().height,available=wrap.parentElement.clientWidth||startW,signX=corner.endsWith('e')?1:-1,signY=corner.startsWith('s')?1:-1;let moved=false;
                const {siblings,max,usable}=resizeContext(),initial=w;
                const move=ev=>{const dx=(ev.clientX-startX)*signX,dy=(ev.clientY-startY)*signY*(startW/Math.max(1,startH));const delta=Math.abs(dx)>=Math.abs(dy)?dx:dy;if(Math.abs(delta)>2)moved=true;if(!moved)return;
                    const target=Math.max(Math.min(1,max),Math.min(max,Math.round((startW+delta)/usable*1000)/10));
                    wrap._setImageWidth(target)
                };
                const end=ev=>{h.removeEventListener('pointermove',move);h.removeEventListener('pointerup',end);h.removeEventListener('pointercancel',end);if(ev.type==='pointercancel')wrap._setImageWidth(initial);else if(moved&&w!==initial)commitResize(siblings)};h.addEventListener('pointermove',move);h.addEventListener('pointerup',end);h.addEventListener('pointercancel',end)
            })
        }
    }
    host.append(...fragment.childNodes);
}
function annotationLocationIndex(){
    const index=new Map(db.blocks.map(n=>[n.id,[]]));
    for(const n of all())for(const m of ownerProjection(n).refs)if(m[1]==='embed'&&index.has(m[2]))index.get(m[2]).push({owner:n.id,kind:'text',start:m.index,end:m.index+m[0].length});
    for(const note of db.blocks){const places=index.get(note.id);
        for(const b of objectNoteBindings(note)){const target=resolve(b.targetId);places.push({owner:target?.owner||b.targetId,kind:'object',targetId:b.targetId,binding:b})}
        for(const p of freeNotePlacements(note))places.push({owner:p.pageId,kind:'free',placementId:p.id,placement:p})
    }return index
}
function annotationLocations(note,index=null){return (index||annotationLocationIndex()).get(note.id)||[]}
function annotationLocationLabel(place){
    if(!place)return null;
    if(place.kind==='free'&&place.owner===DOCUMENT_ROOT)return '全文';
    const owner=find(place.owner);
    return owner?label(owner):null
}
let annotationSort='document', annotationTimeOrder=null, annotationOrderRequest=null;
try{if(localStorage.getItem(accountStoragePrefix+'wb:annotation-sort')==='time')annotationSort='time'}catch{}
function annotationOrderKey(){return JSON.stringify([currentWorkspace?.id,db?.revision])}
function sortedAnnotations(index=annotationLocationIndex()){
    const chapters=flat('thesis'),positions=new Map([[DOCUMENT_ROOT,[-1,-1]]]);
    chapters.forEach((n,i)=>{
        positions.set(n.id,[i,-1]);
        for(const m of ownerProjection(n).matches){
            positions.set(m[2],[i,m.index]);
            if(m[1]==='figure'){let j=0;for(const img of m[4].matchAll(figureImagePattern()))positions.set(figureImageId(img[3],m[2],j++),[i,m.index+img.index+1])}
        }
    });
    const location=n=>{
        const p=annotationLocations(n,index)[0],owner=positions.get(p?.owner);
        if(!owner)return [Infinity,0,0];
        if(p.kind==='text')return [owner[0],p.start,0];
        if(p.kind==='object')return [...(positions.get(p.targetId)||positions.get(resolve(p.targetId)?.actualId)||owner),0];
        return [owner[0],Infinity,p.placement.y||0];
    };
    const order=annotationTimeOrder?.workspace===currentWorkspace?.id&&!annotationTimeOrder?.error?annotationTimeOrder:null;
    const ranks=new Map((order?.ids||[]).map((id,i)=>[id,i]));
    const base=new Map((syncBase?.blocks||[]).map(n=>[n.id,n]));
    const entries=activeAnnotations().map(n=>({n,pos:location(n),rank:!syncEqual(n,base.get(n.id))?-1:ranks.get(n.id)??(currentWorkspace?.native&&order?-1:Infinity)}));
    entries.sort((a,b)=>{
        if(annotationSort==='time'&&a.rank!==b.rank)return a.rank<b.rank?-1:1;
        for(let i=0;i<3;i++)if(a.pos[i]!==b.pos[i])return a.pos[i]<b.pos[i]?-1:1;
        return 0
    });
    return entries.map(e=>e.n)
}
function annotationSortControls(){
    const controls=el('div','annotationSortControls');
    for(const [mode,label] of [['document','正文顺序'],['time','修改时间']]){
        const button=btn(label,()=>{
            annotationSort=mode;
            try{localStorage.setItem(accountStoragePrefix+'wb:annotation-sort',mode)}catch{}
            if(annotationTimeOrder&&(mode==='time'||annotationTimeOrder.error))annotationTimeOrder.key=null;
            renderNav();refreshAnnotationLists()
        },annotationSort===mode?'active':'');
        button.setAttribute('aria-pressed',String(annotationSort===mode));controls.append(button)
    }
    if(annotationSort==='time'&&(currentWorkspace?.history||guestEditor)){
        const state=annotationTimeOrder?.key===annotationOrderKey()?annotationTimeOrder:null;
        if(!state||state.indexing||state.error)controls.append(el('span','small',state?.error?'读取失败 · 点击修改时间重试':'正在读取修改时间…'));
        requestAnnotationOrder()
    }
    return controls
}
function requestAnnotationOrder(){
    if(view!=='blocks'||annotationSort!=='time'||!(currentWorkspace?.history||guestEditor))return;
    const key=annotationOrderKey(),workspace=currentWorkspace.id;
    if(annotationOrderRequest===key||annotationTimeOrder?.key===key)return;
    annotationOrderRequest=key;
    api('/api/annotation-order?workspace='+encodeURIComponent(workspace)).then(result=>{
        if(annotationOrderKey()!==key)return;
        annotationTimeOrder={key,workspace,ids:result.ids,indexing:result.indexing};
        if(result.indexing)setTimeout(()=>{if(annotationTimeOrder?.key===key&&annotationTimeOrder.indexing){annotationTimeOrder.key=null;requestAnnotationOrder()}},1200)
    }).catch(()=>{if(annotationOrderKey()===key)annotationTimeOrder={key,workspace,ids:[],error:true}}).finally(()=>{
        if(annotationOrderRequest===key)annotationOrderRequest=null;
        if(annotationOrderKey()===key&&view==='blocks'&&annotationSort==='time'){renderNav();refreshAnnotationLists()}
    })
}
const ANNOTATION_CLIPBOARD='PaperEditer-annotation-v1:';
function annotationClipboard(note,cut=false){
    const body=dialog.open&&dialog._noteId===note.id&&dialog._noteValue?dialog._noteValue():note.body;
    return ANNOTATION_CLIPBOARD+JSON.stringify({workspace:currentWorkspace?.id,id:note.id,body,floatSize:note.floatSize,cut})
}
function singleFileClipboard(text){return /^\[\[file:[a-f0-9]{64}:\d{1,12}:[^\]\n]+\]\]$/.test(text.trim())}
function annotationClipboardValue(text){
    if(!text.startsWith(ANNOTATION_CLIPBOARD))return null;
    try{const n=JSON.parse(text.slice(ANNOTATION_CLIPBOARD.length));return typeof n.body==='string'?n:null}catch{return null}
}
function clearAnnotationPlacement(n){delete n.annotation;delete n.objectBindings;delete n.freePlacements}
// Keep the Markdown clipboard readable, with a private trailer for the
// selected annotations. Their content is snapshotted, not a live link.
const RANGE_NOTE_TRAILER='\n\n<!-- PaperEditer-range-annotations-v1:';
function rangeNoteClipboard(raw,notes,cut,map){
    if(!notes.length)return raw;
    return raw+RANGE_NOTE_TRAILER+encodeURIComponent(JSON.stringify({workspace:currentWorkspace?.id,cut,notes:notes.map(({note,binding})=>({id:note.id,body:note.body,floatSize:note.floatSize,binding:binding?{...binding,targetId:map.get(binding.targetId)||binding.targetId}:null}))}))+' -->'
}
function rangeNoteClipboardValue(text){
    text=objectTransferValue(text)?.raw||normalizeLineEndings(text);
    const i=text.lastIndexOf(RANGE_NOTE_TRAILER);if(i<0||!text.endsWith(' -->'))return null;
    try{const payload=JSON.parse(decodeURIComponent(text.slice(i+RANGE_NOTE_TRAILER.length,-4)));if(!Array.isArray(payload.notes)||!payload.notes.every(n=>typeof n.id==='string'&&typeof n.body==='string'))return null;return {...payload,raw:text.slice(0,i)}}catch{return null}
}
function prepareRangePaste(text,owner,force=false){
    const payload=rangeNoteClipboardValue(text);
    if(!payload)return remapCopiedObjects(prepareAnnotationPaste(text,owner),owner,force);
    const map=new Map(),raw=remapCopiedObjects(payload.raw,owner,force,map),notes=new Map();
    const internal=spaceOf(owner)!=='thesis';
    for(const n of payload.notes){
        if(internal){notes.set(n.id,blockLabel(n.body));continue}
        const source=payload.workspace===currentWorkspace?.id&&db.blocks.find(x=>x.id===n.id);
        const note=payload.cut&&source&&!annotationLocations(source).length?source:annotationCopy(n);
        clearAnnotationPlacement(note);notes.set(n.id,note.id);
        if(!n.binding)note.annotation={owner};
        if(n.binding){const targetId=map.get(n.binding.targetId)||n.binding.targetId;note.objectBindings=[{...clone(n.binding),targetId}]}
    }
    return raw.replace(refPattern(),(m,k,id)=>['embed','endembed'].includes(k)&&notes.has(id)?(internal?(k==='embed'?notes.get(id):''):'[['+k+':'+notes.get(id)+']]'):m)
}
function annotationCopy(n){
    const id='block-'+uid(),body=remapCopiedObjects(n.body.replace(refPattern(),(m,k,target)=>k==='endembed'?'':k==='embed'||(['ref','eqref'].includes(k)&&db.blocks.some(x=>x.id===target))?(find(target)?blockLabel(find(target).body):target):m),null,true);
    const copy={id,body,parent:null,level:1,order:db.blocks.length,number:'',file:'blocks/'+id+'.md',source:''};
    if(n.floatSize)copy.floatSize=clone(n.floatSize);db.blocks.push(copy);return copy
}
function prepareAnnotationPaste(text,owner){
    const internal=spaceOf(owner)!=='thesis';
    const payload=annotationClipboardValue(text)||(!internal&&singleFileClipboard(text)?{body:text.trim()}:null);
    if(payload){
        if(internal)return payload.body.replace(refPattern(),(m,k,id)=>k==='endembed'?'':k==='embed'?(find(id)?blockLabel(find(id).body):id):m);
        const source=payload.workspace===currentWorkspace?.id&&db.blocks.find(n=>n.id===payload.id);
        const note=payload.cut&&source&&!annotationLocations(source).length?source:annotationCopy(payload);
        clearAnnotationPlacement(note);note.annotation={owner};return '[[embed:'+note.id+']]'
    }
    const claimed=new Set(),mapped=new Map();
    return text.replace(refPattern(),(m,k,id)=>{
        if(k==='endembed')return !internal&&mapped.has(id)?'[[endembed:'+mapped.get(id)+']]':'';
        const source=db.blocks.find(n=>n.id===id);
        if(k!=='embed')return source&&['ref','eqref'].includes(k)?blockLabel(source.body):m;
        if(!source)return '（批注不可用：'+id+'）';
        if(internal)return blockLabel(source.body);
        const note=!claimed.has(id)&&!annotationLocations(source).length?source:annotationCopy(source);
        claimed.add(id);mapped.set(id,note.id);clearAnnotationPlacement(note);note.annotation={owner};return '[[embed:'+note.id+']]'
    })
}
function annotationLocationMenu(note){
    const place=annotationLocations(note)[0];
    return annotationLocationLabel(place)!=null?[['定位批注',()=>jumpAnnotation(note.id,place)],['分屏打开',()=>jumpAnnotation(note.id,place,true)]]:[]
}
function highlightNetworkTarget(target){
    if(!target)return;target.classList.add('networkJumpHighlight');
    target.scrollIntoView({block:'center',behavior:'instant'});
    setTimeout(()=>target.classList.remove('networkJumpHighlight'),3000)
}
function jumpAnnotation(center,place,other=false){
    const note=find(center);
    const current=note&&!deletedAnnotation(center)&&annotationLocations(note).find(p=>p.owner===place.owner&&p.kind===place.kind&&(p.kind==='object'?p.targetId===place.targetId:p.kind==='free'?p.placementId===place.placementId:true));
    if(annotationLocationLabel(current)==null||(current.kind==='object'&&!resolve(current.targetId))){showToast('原批注位置已不存在');return}
    place=current;const id=place.owner;
    const destination=navigationDestination(other,{live:true});if(dialog.open)closeWorkbenchDialog();
    try{
    if(!other&&view==='blocks')switchView('thesis');
    if(!other&&panes[active]?.history){const prior=panes[active];panes[active]=makePane({id:prior.id,navigationSlot:prior.navigationSlot});pageLocked=false}
    select(id,other?destination.pi:null,null,false,place.kind!=='free');
    const pane=paneBox.children[active];
    ensureChapterOwner(pane,id);
    const belongs=el=>el.closest('.visualDocument')?._owner===id;
    const marker=[...pane.querySelectorAll(noteLabelSelector)].find(el=>el.dataset.noteId===center&&(place.kind==='text'?belongs(el):place.kind==='object'?el.dataset.targetId===place.targetId:el.dataset.placementId===place.placementId));
    if(!marker){showToast('批注绑定仍在，无法显示定位标签');return}
    const card=marker.closest('.visualCard');if(card?.classList.contains('folded'))card._setFolded?.(false);
    highlightNetworkTarget(marker);
    const doc=marker.closest('.visualDocument'),cards=[...doc?.querySelectorAll('.visualCard')||[]];
    alignLockedPeer(active,{owner:id,object:card?.dataset.object||null,index:cards.indexOf(card)});
    if(!other||!splitDesktop.matches)marker._openNote?.();
    }finally{finishNavigation(destination)}
}
function renderAnnotationLocation(host,n,index=null){
    const place=annotationLocations(n,index)[0],dest=annotationLocationLabel(place);
    const key=JSON.stringify([place,dest]);if(host.dataset.key===key)return;host.dataset.key=key;
    host.replaceChildren(dest!=null?btn('定位批注 · '+dest,e=>jumpAnnotation(n.id,place,e.ctrlKey||e.metaKey),'annotationLocation'):el('span','muted','未放置'))
}
function refreshAnnotationLists(){
    if(view==='blocks'){
        const rows=[...nav.querySelectorAll('.annotationNavRow')],byId=new Map(rows.map(row=>[row.dataset.nodeId,row]));
        const ordered=sortedAnnotations().map(n=>byId.get(n.id)).filter(Boolean);
        if(ordered.some((row,i)=>row!==rows[i])){
            const focused=document.activeElement;
            for(const row of ordered)nav.append(row);
            if(nav.contains(focused))focused.focus({preventScroll:true})
        }
        requestAnnotationOrder()
    }
    for(const row of nav.querySelectorAll('.annotationNavRow')){
        const n=find(row.dataset.nodeId),label=row.querySelector('.navlabel');
        if(n&&label){const text=blockLabel(n.body);if(label.textContent!==text)label.textContent=text}
    }
    for(const host of paneBox.querySelectorAll('[data-annotation-list]'))renderAnnotationList(host);
    for(const host of paneBox.querySelectorAll('[data-annotation-location]')){const n=find(host.dataset.annotationLocation);if(n)renderAnnotationLocation(host,n)}
}
function renderAnnotationList(host){
    const index=annotationLocationIndex(),notes=sortedAnnotations(index),entries=notes.map(n=>[n.id,n.body,blockLabel(n.body,180),annotationLocations(n,index),annotationLocations(n,index).map(annotationLocationLabel)]);
    const key=JSON.stringify([entries,trashEntries().length,search,db.annotationAuthors,annotationSort,annotationTimeOrder?.key,annotationTimeOrder?.indexing,annotationTimeOrder?.error]);if(host.dataset.key===key)return;host.dataset.key=key;
    const focusedId=host.contains(document.activeElement)&&document.activeElement.matches('.annotationRow')?document.activeElement.dataset.noteId:null;
    const actions=el('div','blockOverviewActions');actions.append(annotationSortControls(),btn('回收站'+(trashEntries().length?' ('+trashEntries().length+')':''),showTrash,'trashButton'));
    host.replaceChildren(actions);
    const list=el('div','annotationList');
    const query=search.trim().toLowerCase();
    for(const n of notes.filter(n=>!query||searchWindow(searchBodyText(n.body),query))){
        const row=el('article','blockcard annotationRow');row.dataset.noteId=n.id;bindAnnotationDelete(row,n.id);
        row.addEventListener('click',e=>{if(!e.target.closest('button'))row.focus({preventScroll:true})});
        row.append(btn(query?searchExcerpt(searchBodyText(n.body),query):blockLabel(n.body,180),()=>openAnnotationFromList(n.id),'annotationExcerpt'));const attribution=annotationAttribution(n.id);if(attribution)row.append(el('span','annotationAttribution',attribution));
        const loc=el('div','annotationLocationRow');renderAnnotationLocation(loc,n,index);loc.append(btn('删除',()=>deleteNode(n),'annotationDelete'));loc.lastChild.disabled=!canEditAnnotation(n.id);loc.append(btn('⋯',e=>menuAt(e,nodeMenu(n))));row.append(loc);
        context(row,()=>nodeMenu(n),null,true);list.append(row)
    }
    host.append(list);if(!list.childNodes.length)host.append(el('div','empty','暂无批注'))
    if(focusedId)[...list.children].find(row=>row.dataset.noteId===focusedId)?.focus({preventScroll:true})
}
function blockOverview(page){
    const list=el('div');list.dataset.annotationList='1';page.append(el('h1','title','批注一览'),list);renderAnnotationList(list)
}
// Keep large pages responsive by yielding between bounded rendering jobs.
// Jobs belong to a single pane, and are never run after it is removed.
function chapterWork(pane,node,step){
    const job={node,step,cancelled:false};
    (pane._chapterJobs||=[]).push(job);scheduleChapterWork(pane);return job
}
function scheduleChapterWork(pane){
    if(!pane||pane._chapterFrame||!pane._chapterJobs?.length)return;
    pane._chapterFrame=requestAnimationFrame(()=>{
        pane._chapterFrame=0;
        setTimeout(()=>{
            if(!pane.isConnected){pane._chapterJobs=[];return}
            pane._chapterJobs=pane._chapterJobs.filter(j=>!j.cancelled&&j.node.isConnected);
            const jobs=pane._chapterJobs.filter(j=>!j.node.closest('details.child:not([open])'));
            if(!jobs.length)return;
            if(editorComposing||editorPointer||touchRangeDragging(pane)||Date.now()-lastEditorInput<120){scheduleChapterWork(pane);return}
            const viewport=pane.getBoundingClientRect();
            const distance=j=>{const r=j.node.getBoundingClientRect();return Math.max(0,viewport.top-r.bottom,r.top-viewport.bottom)};
            let job=jobs[0],best=distance(job);
            for(const candidate of jobs.slice(1)){const d=distance(candidate);if(d<best){job=candidate;best=d}}
            if(pane._readingId===DOCUMENT_ROOT&&!pane._readingPane.history&&(!pane.clientHeight||best>Math.max(1800,pane.clientHeight*2)))return;
            const anchor=pane._readingId===DOCUMENT_ROOT&&!pane._readingPane.history?firstVisibleChapterCard(pane):null,y=anchor?.getBoundingClientRect().top;
            if(job.step())job.cancelled=true;
            if(anchor?.isConnected&&y!=null)pane.scrollTop+=anchor.getBoundingClientRect().top-y;
            pane._chapterJobs=pane._chapterJobs.filter(j=>!j.cancelled);
            if(pane._chapterJobs.some(j=>!j.node.closest('details.child:not([open])')))scheduleChapterWork(pane);
            else chapterRenderSettled(pane)
        },0)
    })
}
function chapterRenderSettled(pane){
    if(!pane.isConnected)return;
    refreshTextAnnotations();scheduleViewportLines();
}
function largeChapter(n){
    if(!n||spaceOf(n.id)!=='thesis')return false;
    const nodes=[n,...descendants('thesis',n.id)];
    return nodes.length>6||nodes.reduce((sum,x)=>sum+x.body.length,0)>18000||nodes.reduce((sum,x)=>sum+visualParts(x.body).length,0)>65
}
function chapterPlaceholder(height){
    const e=el('div','chapterLoading','\u6b63\u5728\u52a0\u8f7d\u2026');e.setAttribute('aria-busy','true');
    e.style.minHeight=Math.min(12000,Math.max(38,height))+'px';return e
}
function schedulePaneReading(pane){
    if(pane._restoringReading||pane._readingScrollTimer)return;
    pane._readingScrollTimer=setTimeout(()=>{pane._readingScrollTimer=null;if(!pane.isConnected||pane._restoringReading)return;capturePane(pane);syncDirectorySelection([...paneBox.children].indexOf(pane));rememberPosition()},100)
}
function chapterEstimate(n,pi){
    const folds=pageFoldState(pi);
    function estimate(x){return Math.max(38,Math.ceil(x.body.length/70)*28)+children('thesis',x.id).reduce((sum,c)=>sum+36+(folds.has('section:'+c.id)?0:estimate(c)),0)}
    return estimate(n)
}
// Explicit navigation must not depend on the background queue having reached
// its destination. Materialize the ancestor path and destination body now.
function ensureChapterOwner(pane,owner,finish=true){
    if(!pane||!owner)return null;
    if(owner===DOCUMENT_ROOT)return pane.querySelector('.documentTitleHeading');
    const n=find(owner);if(!n)return null;
    for(const id of [...ancestors(n),owner]){
        const d=[...pane.querySelectorAll('details.child')].find(x=>x.dataset.sectionId===id);
        if(d){d.open=true;d._populate?.()}
    }
    const doc=[...pane.querySelectorAll('.visualDocument')].find(d=>d._owner===owner);
    if(finish)doc?._finishChapterLoading?.();return doc
}
function renderChild(n,host,pi,progressivePane=null){
    const d=el('details','child');d.dataset.sectionId=n.id;const s=el('summary',''),collapsedTitle=el('span','childCollapsedTitle',label(n));s.append(collapsedTitle);d.append(s);
    let pending=null,placeholder=null;
    function mount(){
        if(!d.open||d.dataset.loaded)return true;
        if(pending)pending.cancelled=true;pending=null;placeholder?.remove();placeholder=null;
        d.dataset.loaded='1';const b=el('div','childbody');
        editor(n,b,pi,s,progressivePane);for(const x of children(spaceOf(n.id),n.id))renderChild(x,b,pi,progressivePane);d.append(b);
        const doc=b.querySelector(':scope > .visualDocument');
        if(progressivePane&&doc){if(doc._finishChapterLoading)projectChapterBatch(doc,[...doc.querySelectorAll('.visualCard')]);else projectLoadedChapter(doc)}
        return true
    }
    function populate(force=false){
        if(!d.open||d.dataset.loaded)return;
        if(force||!progressivePane){mount();return}
        if(pending&&!pending.cancelled)return;
        placeholder=chapterPlaceholder(chapterEstimate(n,pi));d.append(placeholder);
        pending=chapterWork(progressivePane,placeholder,()=>{if(!d.open){placeholder?.remove();placeholder=null;pending=null;return true}return mount()})
    }
    const foldKey='section:'+n.id,initialPageKey=pageFoldKey(pi);
    d._populate=(force=true)=>populate(force);
    d.open=!pageFoldState(pi).has(foldKey);populate();
    d.addEventListener('toggle',()=>{if(!d.isConnected||pageFoldKey(pi)!==initialPageKey)return;populate();if(progressivePane&&d.open)scheduleChapterWork(progressivePane);if(setPageFold(pi,foldKey,!d.open))captureReading()});
    context(s,()=>nodeMenu(n),()=>resolve(n.id),true);host.append(d)
}
function scrollFullDocumentTarget(pi,id,object=null,directoryJump=false,syncPeer=true){
    const pane=paneBox.children[pi];if(!pane)return;
    pane._restoringReading=false;pane._scopeScrolled=true;pane._scopeAnchor=null;
    let target;
    if(panes[pi].history){pane.querySelector('.historyPageDiff')?._finishHistoryLoading?.();const section=[...pane.querySelectorAll('.historyDiffSection')].find(s=>s._viewportOwner===id&&!s._viewportNote);target=object?[...section?.querySelectorAll('.viewportDiffPart,.historicalFigureImage')||[]].find(g=>g._viewportPart?.id===object||g.dataset.subfigure===object):section}
    else{const doc=ensureChapterOwner(pane,id);target=object?[...doc?.querySelectorAll('[data-object]')||[]].find(e=>e.dataset.object===object):[...pane.querySelectorAll('.editableHeading')].find(e=>e.dataset.bindObject===id)||doc}
    if(target||id===DOCUMENT_ROOT){
        if(directoryJump){
            if(id===DOCUMENT_ROOT)pane.scrollTop=0;
            else if(target)pane.scrollTop+=target.getBoundingClientRect().top-pane.getBoundingClientRect().top-(pane.querySelector(':scope > .toolbar')?.offsetHeight||0)-8;
            pane._directoryJump={id,top:pane.scrollTop};
            if(syncPeer&&lockedPages())scrollFullDocumentTarget(1-pi,id,null,true,false);
        }else if(target){
            pane._directoryJump=null;target.closest('.visualCard')?._setFolded?.(false);highlightNetworkTarget(target);alignLockedPeer(pi,{owner:id,object});
        }
        capturePane(pane);syncDirectorySelection(pi);rememberPosition()
    }
}
const COVER_LABELS={'en/title':'\u82f1\u6587\u9898\u76ee','zh/author':'\u4f5c\u8005','en/author':'\u4f5c\u8005\uff08\u82f1\u6587\uff09','zh/supervisor':'\u5bfc\u5e08','en/supervisor':'\u5bfc\u5e08\uff08\u82f1\u6587\uff09','id':'\u5b66\u53f7','zh/major':'\u4e13\u4e1a','en/major':'\u4e13\u4e1a\uff08\u82f1\u6587\uff09','zh/department':'\u5b66\u9662','en/department':'\u5b66\u9662\uff08\u82f1\u6587\uff09','zh/degree':'\u5b66\u4f4d','en/degree':'\u5b66\u4f4d\uff08\u82f1\u6587\uff09','date':'\u65e5\u671f'};
function renderCoverFields(page){
    if(!db.cover)return;
    const details=el('details','coverProperties'),summary=el('summary','','\u6587\u6863\u5c5e\u6027');details.append(summary);
    for(const [key,label] of Object.entries(COVER_LABELS)){
        if(key!=='date'&&!Object.hasOwn(db.cover,key))continue;
        const row=el('label','coverField'+(key==='en/title'?' coverEnglishTitle':''));
        const input=el('input','editableTitle coverFieldInput');input.value=db.cover[key]??'';input.maxLength=1000;input.dataset.coverKey=key;row.dataset.coverKey=key;input.setAttribute('aria-label',label);setEditorControlMode(input);
        row.append(el('span','coverFieldLabel',label),input);
        const commit=edit=>{
            if(!canEditControl(input)||!db.cover)return;
            const value=input.value.trim();
            if(value===(db.cover[key]??''))return;
            if(key==='date'&&value){
                const match=/^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(value),year=Number(match?.[1]),month=Number(match?.[2]),day=Number(match?.[3]||1);
                const leap=year%4===0&&(year%100!==0||year%400===0),days=[31,leap?29:28,31,30,31,30,31,31,30,31,30,31];
                if(!match||year<1||month<1||month>12||day<1||day>days[month-1]){showToast('\u8bf7\u8f93\u5165 YYYY-MM \u6216 YYYY-MM-DD');input.value=db.cover[key]??'';return}
            }
            checkpoint(edit,DOCUMENT_ROOT);
            if(key==='date'&&!value)delete db.cover[key];else db.cover[key]=value;
            for(const peer of document.querySelectorAll('.coverFieldInput'))if(peer.dataset.coverKey===key&&peer!==input)peer.value=value;
            change(false);
        };
        if(key==='date'){
            input.placeholder='YYYY-MM / YYYY-MM-DD';
            input.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();input.blur()}});
            input.addEventListener('blur',()=>commit(null));
        }else bindCommittedTextInput(input,commit);
        input.addEventListener('blur',()=>{input.value=db.cover?.[key]??''});
        (key==='en/title'?page:details).append(row);
    }
    if(details.childElementCount>1)page.append(details);
}
function renderDocumentTitle(page,pi){
    const heading=el('div','editableHeading documentTitleHeading');heading.dataset.bindObject=DOCUMENT_ROOT;
    const input=el('input','editableTitle documentTitleInput');input.value=documentTitle();input.maxLength=1000;input.setAttribute('aria-label','文档标题');setEditorControlMode(input);
    bindCommittedTextInput(input,edit=>{const title=input.value.trim();if(!title||title===documentTitle())return;checkpoint(edit,DOCUMENT_ROOT);db.title=title;updateDocumentIdentity();change(false);renderNav()});
    input.addEventListener('blur',()=>{input.value=documentTitle()});heading.append(input);page.append(heading);
    renderCoverFields(page);
}
function switchPane(pi){
    if(!panes[pi]||pi===active)return;
    const old=panes[active],next=panes[pi],pane=paneBox.children[pi];
    if(!pane||pane._readingPane!==next){captureReading();active=pi;readingInteracted=true;renderNav();renderPanes(false,true);return}
    capturePane(paneBox.children[active]);active=pi;readingInteracted=true;
    for(const [i,p] of [...paneBox.children].entries())p.classList.toggle('activepane',i===pi);
    syncLiveComparison();
    if(view==='thesis'&&!old.history&&!next.history){
        const version=$('sideTools').querySelector('.navVersion');
        syncDirectorySelection(pi);
        if(version){version.textContent=(pi===0?'\u5de6\u9875':'\u53f3\u9875')+' \u00b7 '+versionText(next);version.title=version.textContent}
    }else renderNav();
    updateReviewToolbar();rememberPosition();
    if(!splitDesktop.matches)restorePane(pane,next,false);
    scheduleChapterWork(pane);scheduleViewportLines();scheduleToolbarUpdate()
}
function renderPanes(preserveHome=false,preserveUnchanged=false,deferHidden=false){
    if(!db)return;
    syncLiveComparison();
    const focusedAnnotation=paneBox.contains(document.activeElement)&&document.activeElement.matches('.annotationRow')?document.activeElement.dataset.noteId:null;
    cancelHistoryDiffRefresh();
    const oldPanes=[...paneBox.children];
    const retained=new Set(preserveHome||preserveUnchanged?oldPanes.filter((old,i)=>panes[i]&&old._readingPane===panes[i]&&old._readingId===panes[i].id&&(!panes[i].history||old._historyReadingKey===historyRenderKey(panes[i].history))):[]);
    for(const old of paneBox.children)capturePane(old);
    detachHistoryRender(retained);
    for(const old of oldPanes)if(!retained.has(old))old.remove();
    panes.forEach((p,pi)=>{
        if(deferHidden&&!splitDesktop.matches&&pi!==active&&!retained.has(oldPanes[pi])){
            const placeholder=el('section','pane');placeholder._startupDeferred=true;
            paneBox.insertBefore(placeholder,paneBox.children[pi]||null);return
        }
        if(retained.has(oldPanes[pi])){const pane=oldPanes[pi];pane.classList.toggle('activepane',active===pi);const bar=pane.querySelector(':scope > .toolbar');if(bar){bar.querySelector('.paneSwitch')?.remove();bar.querySelector('.closePane')?.remove();if(panes.length>1){bar.prepend(btn('切换 '+(pi===0?'右页':'左页'),()=>switchPane(1-pi),'paneSwitch'));bar.append(btn('关闭本页',()=>closePane(pi),'closePane'))}}return}
        const pane=el('section','pane'+(pi===active?' activepane':''));pane._readingPane=p;pane._readingId=p.id;bindScopePosition(pane);pane.addEventListener('scroll',()=>{schedulePaneReading(pane);scheduleChapterWork(pane)},{passive:true});pane.addEventListener('pointerdown',()=>{if(active!==pi){captureReading();active=pi;for(let i=0;i<paneBox.children.length;i++)paneBox.children[i].classList.toggle('activepane',i===pi);renderNav();scheduleChapterWork(pane)}});
        if(p.history){pane.classList.add('historicalPane');pane._historyReadingKey=historyRenderKey(p.history);renderHistoricalPage(pane,p,pi);return}
        const toolbar=el('div','toolbar');const page=el('article','page');
        if(panes.length>1)toolbar.append(btn('切换 '+(pi===0?'右页':'左页'),()=>switchPane(1-pi),'paneSwitch'));
        if(view==='thesis')toolbar.append(documentScopeButton(pi));
        const n=deletedAnnotation(p.id)?null:find(p.id);
        if(p.id===DOCUMENT_ROOT&&view==='thesis'){
            page.classList.add('fullDocumentPage');const foldButton=btn('本页全部折叠',()=>togglePageFolds(pi),'foldAllButton pageFoldButton');toolbar.append(foldButton);renderDocumentTitle(page,pi);for(const c of children('thesis',null))renderChild(c,page,pi,pane);
        }else if(n){
            const foldButton=btn('本页全部折叠',()=>togglePageFolds(pi),'foldAllButton pageFoldButton');foldButton.title='仅展开或折叠当前正文页';toolbar.append(foldButton);
            const path=ancestors(n).map(id=>find(id)).filter(Boolean);const bc=el('div','breadcrumb');bc.append(el('span','',spaceOf(n.id)==='thesis'?'文档树':'批注一览'));for(const a of path){bc.append(document.createTextNode(' / '));const link=el('a','ref',label(a));link.href='#';link.addEventListener('click',e=>{e.preventDefault();navigateSection(a.id,pi)});bc.append(link)}page.append(bc);
            const progressivePane=largeChapter(n)?pane:null;
            editor(n,page,pi,null,progressivePane);if(spaceOf(n.id)==='thesis'){for(const c of children('thesis',n.id))renderChild(c,page,pi,progressivePane)}
            else{const host=el('section','annotationLocationRow');host.dataset.annotationLocation=n.id;page.append(host);renderAnnotationLocation(host,n)}
        }else if(view==='blocks')blockOverview(page);else page.append(el('div','empty','从左侧目录选择章节'));
        context(pane,e=>{
            const docs=[...page.querySelectorAll('.visualDocument')].filter(d=>d.getClientRects().length);
            const distance=d=>{const r=d.getBoundingClientRect();return Math.max(r.top-e.clientY,0,e.clientY-r.bottom)};
            const doc=e.target.closest('.visualDocument')||docs.sort((a,b)=>distance(a)-distance(b))[0];
            if(doc?._blankMenu)return doc._blankMenu(e);
            return [[view==='blocks'?'新建批注':'新建章节',()=>newNode(view)],['撤销',()=>undo(false)],['重做',()=>undo(true)]]
        });
        toolbar.append(paneVersionLabel(p));
        if(panes.length>1)toolbar.append(btn('关闭本页',()=>closePane(pi),'closePane'));
        if(toolbar.childNodes.length)pane.append(toolbar);pane.append(page);paneBox.insertBefore(pane,paneBox.children[pi]||null);updatePageFoldButton(pi);restorePane(pane,p)
    });
    applySplitWidths();
    for(const [pi,p] of panes.entries())if(p.history||retained.has(paneBox.children[pi])&&oldPanes.length!==panes.length)restorePane(paneBox.children[pi],p);
    refreshFreeNotes();
    refreshHistoricalAnnotationRanges();
    if(focusedAnnotation)[...paneBox.querySelectorAll('.annotationRow')].find(row=>row.dataset.noteId===focusedAnnotation)?.focus({preventScroll:true});
    $('dual').hidden=view==='blocks';$('dual').textContent=panes.length===2?'单页':'双页';
    updatePageLock();
    refreshReviewUI();
    syncDirectorySelection();
    rememberPosition();
    scheduleToolbarUpdate();
}
$('treeTab').onclick=()=>setView('thesis');$('blockTab').onclick=()=>setView('blocks');
drawer.addEventListener('pointerdown',e=>e.preventDefault());
drawer.onclick=()=>{
    if(splitDesktop.matches){
        for(const pane of paneBox.children)capturePane(pane);
        sidebarCollapsed=!sidebarCollapsed;
        try{localStorage.setItem('wb:sidebar-collapsed',sidebarCollapsed?'1':'0')}catch{}
        syncSidebarLayout();applySplitWidths();restoreLayoutReading();
    }else{drawerOpen=!drawerOpen;syncSidebarLayout()}
};
sidebarOverlay.onclick=mobileClose;
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&drawerOpen){mobileClose();drawer.focus({preventScroll:true})}});
$('search').oninput=e=>{clearSearchJump();search=e.target.value;renderNav();if(view==='blocks')refreshAnnotationLists()};
$('clearSearch').onclick=()=>{const input=$('search');input.value='';input.dispatchEvent(new Event('input'));input.focus({preventScroll:true})};
$('newNode').onclick=()=>newNode(view);
$('dual').onclick=()=>{if(view==='blocks')return;captureReading();readingInteracted=true;if(panes.length===1){panes.push(makePane({id:(panes[0].id===DOCUMENT_ROOT||find(panes[0].id))?panes[0].id:defaultHomeLayout().panes[0].id,edit:false}));active=1}else{panes=[panes[active]];active=0}pageLocked=false;renderPanes();renderNav()};
$('closeDialog').onclick=()=>closeWorkbenchDialog();
const saveVersion=btn('保存',()=>{closeWorkbenchDialog();markVersion()});
saveVersion.id='saveVersion';saveVersion.hidden=true;
$('historyButton').onclick=()=>$('historyPanel').hidden?showHistory():closeHistoryPanel();
$('shortcutSettings').onclick=shortcutSettings;
async function openWorkspaceDialog(initialCatalog=null){
    if(dialog._commitNote)closeWorkbenchDialog();
    const d=showDialog('文件');
    dialog.scrollTop=0;
    d.firstElementChild.classList.add('workspaceFiles');
    if(currentWorkspace&&db){
        const current=el('section','fileCurrent'),identity=el('div','fileIdentity');
        identity.append(el('span','small','当前项目'),el('strong','',documentTitle()));
        if(!publicEditor&&currentWorkspace.path)identity.append(el('span','small',currentWorkspace.path));
        const tools=el('div','fileTools');
        tools.append(saveVersion,shareButton,exportPdf);
        current.append(identity,tools,exportPanel);
        d.append(current);
        exportRender();
        if(!publicEditor&&exportEnabled)pollExports();
    }
    d.append(el('strong','',publicEditor?'共享项目':'打开或新建项目'));
    const pathHelp=el('p','small',publicEditor?'\u9009\u62e9\u5df2\u5171\u4eab\u7684\u6587\u6863\u3002':'\u8f93\u5165\u670d\u52a1\u5668\u4e0a PE-TeX \u9879\u76ee\u76ee\u5f55\u6216 main.tex \u7684\u7edd\u5bf9\u8def\u5f84\u3002\u65b0\u5efa\u9879\u76ee\u9700\u6307\u5b9a\u8def\u5f84\u3002');
    d.append(pathHelp);
    const form=el('form','workspacePathForm'),input=el('input','workspacePath');input.type='text';input.required=true;input.autocomplete='off';input.autocapitalize='off';input.spellcheck=false;input.placeholder='项目目录或 main.tex 的绝对路径';input.setAttribute('aria-label','服务器文件路径');
    const submit=el('button','','\u6253\u5f00');submit.type='submit';form.append(input,submit);d.append(form);
    const template=el('select');template.setAttribute('aria-label','\u65b0\u5efa\u9879\u76ee\u6a21\u677f');

    const create=btn('\u65b0\u5efa\u9879\u76ee',()=>openPath(input.value,'new',catalogData?.nativeProfile?{template:template.value,blank:true}:{}));
    const actions=el('div','workspaceFileActions');actions.append(template,create);d.append(actions);if(publicEditor){form.hidden=true;actions.hidden=true}
    const message=el('p','small');d.append(message);
    const filter=el('input','workspacePath');filter.type='search';filter.placeholder='\u641c\u7d22\u6587\u4ef6\u540d\u6216\u8def\u5f84';filter.setAttribute('aria-label','\u641c\u7d22\u6587\u4ef6');d.append(filter);
    const list=el('div','workspaceRecentList');d.append(list);
    let catalogData=null;
    filter.oninput=()=>{if(catalogData)renderRecent(catalogData)};
    async function openPath(path,mode='open',extra={}){
        if(submit.disabled)return;
        if(!path.trim()&&(mode!=='new'||catalogData?.nativeProfile)){input.reportValidity();return;}
        input.disabled=submit.disabled=create.disabled=true;for(const button of list.querySelectorAll('button'))button.disabled=true;message.textContent=mode==='new'?'正在新建…':'正在打开…';
        try{
            clearTimeout(timer);
            while(saving||syncBusy)await new Promise(r=>setTimeout(r,50));
            if(dirty)await save();
            if(dirty)throw new Error('当前工作区有未保存的内容，不能切换。');
            captureReading();await Promise.all([flushReading(),flushReviewWrite()]);
            const target=await api('/api/workspaces/'+mode,{path:path.trim(),...extra,...(publicEditor?{}:{browser:true})});
            window.location.assign(documentURL(target.id));
        }catch(e){message.textContent=e.message;input.disabled=submit.disabled=create.disabled=false;for(const button of list.querySelectorAll('button'))button.disabled=false}
    }
    if(!publicEditor){
        const panel=el('div','serverFolders'),rows=el('div','serverFolderRows');
        const back=btn('↑ 上一级',()=>browse(parentPath));
        const close=btn('收起',()=>{generation++;panel.hidden=true;input.focus()});
        const launch=btn('浏览',()=>browse(input.value));
        let parentPath=null,generation=0;
        panel.hidden=true;panel.append(back,close,rows);form.after(panel);form.insertBefore(launch,submit);
        async function browse(path){
            const request=++generation;
            message.textContent='';panel.hidden=false;back.disabled=true;
            rows.replaceChildren(el('span','small','正在读取服务器目录…'));
            try{
                const data=await api('/api/workspaces/directory',{path});
                if(request!==generation||!panel.isConnected)return;
                parentPath=data.parent;back.disabled=!parentPath;
                input.value=data.path;input.scrollLeft=input.scrollWidth;
                rows.replaceChildren();
                for(const item of data.entries){
                    const row=btn(item.name,()=>item.directory?browse(item.path):openPath(item.path),'serverEntry');
                    row.dataset.kind=item.directory?'folder':'file';
                    rows.append(row);
                }
                if(!rows.childElementCount)rows.append(el('span','small','没有子目录或 main.tex'));
                rows.scrollTop=0;
                (rows.querySelector('button')||close).focus({preventScroll:true});
            }catch(e){if(request===generation)rows.replaceChildren(el('span','danger',e.message))}
        }
        input.addEventListener('input',()=>{generation++;panel.hidden=true});
        input.addEventListener('keydown',e=>{
            if(e.key==='ArrowDown'){e.preventDefault();browse(input.value)}
        });
        panel.addEventListener('keydown',e=>{
            if(e.key==='Backspace'){e.preventDefault();if(!back.disabled)browse(parentPath)}
            if(e.key==='ArrowDown'||e.key==='ArrowUp'){
                e.preventDefault();
                const row=e.target.closest('.serverEntry');
                (row?(e.key==='ArrowDown'?row.nextElementSibling:row.previousElementSibling):rows.querySelector('button'))?.focus();
            }
        });
        for(const target of [form,panel])target.addEventListener('keydown',e=>{
            if(e.ctrlKey&&e.key==='Enter'){e.preventDefault();form.requestSubmit(submit)}
        });
    }
    form.addEventListener('submit',e=>{e.preventDefault();openPath(input.value)});
    async function changeRecords(endpoint,payload){
        if(submit.disabled)return;
        input.disabled=submit.disabled=create.disabled=true;
        try{renderRecent(await api('/api/workspaces/'+endpoint,payload));message.textContent='';}
        catch(e){message.textContent=e.message}
        finally{input.disabled=submit.disabled=create.disabled=false}
    }
    function renderRecent(catalog){
        catalogData=catalog;list.replaceChildren();
        if(!publicEditor){
            const native=!!catalog.nativeProfile;
            template.hidden=!native;
            if(native){
                const selected=template.value;
                template.replaceChildren();
                for(const id of catalog.nativeTemplates||[]){const o=el('option',null,id);o.value=id;template.append(o)}
                if([...template.options].some(o=>o.value===selected))template.value=selected;
                create.disabled=!template.options.length;
            }
            create.textContent=native?'\u65b0\u5efa\u9879\u76ee':'\u65b0\u5efa\u6587\u4ef6';
            pathHelp.textContent='输入服务器路径，或浏览服务器目录。新建时填写新项目目录。';
        }
        const q=filter.value.trim().toLocaleLowerCase();
        const visible=catalog.files.filter(f=>(!publicEditor&&f.path.toLocaleLowerCase().includes(q))||(f.title||f.name).toLocaleLowerCase().includes(q));
        const favorites=catalog.files.filter(f=>f.favorite);
        function reorder(from,to){
            const paths=favorites.map(f=>f.path),a=paths.indexOf(from),b=paths.indexOf(to);
            if(a<0||b<0||a===b)return;
            paths.splice(a,1);paths.splice(b,0,from);changeRecords('reorder',{paths});
        }
        for(const [title,group] of [['\u6536\u85cf',visible.filter(f=>f.favorite)],['\u6700\u8fd1\u6253\u5f00',visible.filter(f=>!f.favorite)]]){
            list.append(el('h3','',title));
            if(!group.length)list.append(el('p','small',title==='\u6536\u85cf'?'\u6682\u65e0\u6536\u85cf':'\u6682\u65e0\u6253\u5f00\u8bb0\u5f55\u3002'));
            for(const f of group){
                const row=el('div','workspaceRecentRow');
                const available=f.id&&(!f.availability||f.availability==='present');
                const b=available?el('a','workspaceRecent'):el('button','workspaceRecent');
                b.draggable=false;
                const selectingText=e=>{
                    const s=getSelection();
                    return e.detail!==0&&s&&!s.isCollapsed&&b.contains(s.anchorNode);
                };
                if(available){
                    b.href=documentURL(f.id);
                    b.onclick=async e=>{
                        if(e.ctrlKey||e.metaKey||e.shiftKey||e.altKey||e.button!==0)return;
                        e.preventDefault();
                        if(selectingText(e))return;
                        if(submit.disabled)return;
                        if(f.id===documentId){dialog.close();return}
                        submit.disabled=true;
                        try{
                            if(db&&!await flushDocument())return;
                            captureReading();await Promise.all([flushReading(),flushReviewWrite()]);
                            window.location.assign(b.href);
                        }catch(err){message.textContent=err.message}
                        finally{submit.disabled=false}
                    };
                }else{
                    b.type='button';
                    b.onclick=e=>{if(!selectingText(e))openPath(f.path)};
                }
                const recordTitle=el('strong','',(f.id===documentId&&db?documentTitle():f.title||f.name)+(f.id===documentId?'\uff08\u5f53\u524d\uff09':''));
                if(!publicEditor&&f.shared){const mark=el('span','workspaceSharedMark',' ↗');mark.title='已共享';mark.setAttribute('aria-label','已共享');recordTitle.append(mark)}
                b.append(recordTitle);if(!publicEditor)b.append(el('span','small',f.path));
                if(f.availability&&f.availability!=='present')b.append(el('span','small',f.availability==='missing'?'\u6587\u4ef6\u5df2\u4e22\u5931':'\u6587\u4ef6\u6682\u4e0d\u53ef\u8bbf\u95ee'));
                const star=btn(f.favorite?'\u2605':'\u2606',()=>changeRecords('favorite',{path:f.path,favorite:!f.favorite}),'workspaceRecordAction');
                star.title=f.favorite?'\u53d6\u6d88\u6536\u85cf':'\u6dfb\u52a0\u6536\u85cf';star.setAttribute('aria-label',star.title+' '+f.name);
                const remove=btn('\u5220\u9664\u8bb0\u5f55',()=>changeRecords('forget',{path:f.path}),'workspaceForget');remove.title='\u4ec5\u5220\u9664\u8bb0\u5f55\uff0c\u4fdd\u7559\u6587\u4ef6\u53ca\u5386\u53f2';
                const controls=el('div','workspaceRecordActions');row.append(b,controls);controls.append(star);
                if(f.favorite){
                    const i=favorites.findIndex(x=>x.path===f.path);
                    const up=btn('\u2191',()=>reorder(f.path,favorites[i-1]?.path),'workspaceRecordAction');up.disabled=i===0;up.title='\u5411\u4e0a\u79fb\u52a8\u6536\u85cf';
                    const down=btn('\u2193',()=>reorder(f.path,favorites[i+1]?.path),'workspaceRecordAction');down.disabled=i===favorites.length-1;down.title='\u5411\u4e0b\u79fb\u52a8\u6536\u85cf';
                    controls.append(up,down);
                }
                if(!publicEditor&&f.availability&&f.availability!=='present'){
                    const locate=btn('\u91cd\u65b0\u5b9a\u4f4d',()=>{
                        const target=input.value.trim();
                        if(!target){message.textContent='\u8bf7\u5728\u4e0a\u65b9\u8f93\u5165\u65b0\u6587\u4ef6\u7684\u7edd\u5bf9\u8def\u5f84\uff0c\u518d\u70b9\u51fb\u91cd\u65b0\u5b9a\u4f4d\u3002';input.focus();return}
                        if(confirm('\u5c06\u6b64\u6587\u4ef6\u5173\u8054\u5230\u9009\u4e2d\u7684\u5386\u53f2\u4e0e\u6536\u85cf\uff1f'))openPath(target,'open',{attachFrom:f.path})
                    },'workspaceRecordAction');controls.append(locate)
                }
                remove.setAttribute('aria-label','\u5220\u9664\u6253\u5f00\u8bb0\u5f55 '+f.name);if(!publicEditor)controls.append(remove);list.append(row)
            }
        }
        if(!visible.length&&q)list.append(el('p','small','\u6ca1\u6709\u5339\u914d\u6587\u4ef6'));
    }
    const asCopy=btn('\u4f5c\u4e3a\u65b0\u526f\u672c\u6253\u5f00',()=>{if(input.value.trim()&&confirm('\u4e3a\u6b64\u6587\u4ef6\u5efa\u7acb\u72ec\u7acb\u5386\u53f2\uff1f'))openPath(input.value,'open',{newCopy:true})});actions.append(asCopy);
    try{
        const catalog=initialCatalog?.files?initialCatalog:await api('/api/workspaces');
        renderRecent(catalog);
    }catch(e){message.textContent=e.message}
}
$('openWorkspace').onclick=openWorkspaceDialog;
$('workspaceName').onclick=openWorkspaceDialog;
$('workspaceName').onkeydown=e=>{
    if(e.key==='Enter'||e.key===' '){e.preventDefault();openWorkspaceDialog()}
};
context(dialog,e=>dialog.querySelector('.historyList')?[]:simpleContextMenu(e),null,true);
dialog.addEventListener('close',()=>{if(!dialog.open){releaseReviewNoteRanges();clearNoteLabel();hideFloatingTools();$('menu').hidden=true;dialog._noteId=null}});
$('headerActions').onclick=toggleFloatingTools;
dialog.addEventListener('cancel',e=>{if(dialog._commitNote){e.preventDefault();closeWorkbenchDialog()}});
document.addEventListener('pointerdown',e=>{
    if(!dialog.open||isActionSurface(e.target))return;
    const r=dialog.getBoundingClientRect();
    const imageBlank=dialog.querySelector('.imagePreviewActions')&&(e.target===dialog||e.target===$('dialogBody')||(e.pointerType!=='touch'&&e.target.classList.contains('imagePreviewViewport')));
    if(imageBlank||e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom){
        if(dialog._commitNote&&dialog.querySelector('.visualDocument')?._recordButton?._finishOnClose){
            // Keep the original selection and consume the dismissing tap while the note finishes.
            e.preventDefault();e.stopImmediatePropagation();
            try{dialog.setPointerCapture(e.pointerId)}catch{}
        }
        closeWorkbenchDialog()
    }
},true);
document.addEventListener('click',e=>{if(isActionSurface(e.target))return;$('menu').hidden=true;if(!e.target.closest('.resizeImage'))document.querySelectorAll('.selectedImage').forEach(x=>x.classList.remove('selectedImage'))});
const SHORTCUT_KEY='wb:tool-shortcuts:v2';
const combo=(key,alt=false,shift=false)=>({ctrl:true,alt,shift,key});
const defaultShortcuts={
    '剪切':combo('x'),'复制':combo('c'),'粘贴':combo('v'),
    '新建批注':combo('f'),'语音批注':combo('d',false,true),
    '添加公式':{ctrl:false,alt:true,shift:false,key:'='},
    '复制交叉引用':combo('r',true),'复制上下文':combo('c',true),'撤销':combo('z'),'重做':combo('y'),
    '显示/隐藏工具栏':combo('t',true),
    '上一处':{ctrl:false,alt:false,shift:false,key:'pageup'},
    '下一处':{ctrl:false,alt:false,shift:false,key:'pagedown'}
};
const reviewShortcutTools=new Set(['上一处','下一处']);
function shortcutKeyLabel(key){return key==='pageup'?'Page Up':key==='pagedown'?'Page Down':key.toUpperCase()}
function shortcutLabel(s){return s?[s.ctrl?'Ctrl':'',s.alt?'Alt':'',s.shift?'Shift':'',shortcutKeyLabel(s.key)].filter(Boolean).join('+'):'未设置'}
function validShortcut(s,label){return s===null||!!(s&&typeof s.key==='string'&&/^(?:[a-z0-9=]|pageup|pagedown)$/.test(s.key)&&['ctrl','alt','shift'].every(k=>typeof s[k]==='boolean')&&(s.ctrl||s.alt||reviewShortcutTools.has(label)&&['pageup','pagedown'].includes(s.key)))}
let toolShortcuts=(()=>{
    const result=clone(defaultShortcuts);
    try{
        const saved=JSON.parse(localStorage.getItem(SHORTCUT_KEY));
        if(saved){
            if(!Object.hasOwn(saved,'新建批注')&&Object.hasOwn(saved,'新建批注/知识块'))saved['新建批注']=saved['新建批注/知识块'];
            for(const label of Object.keys(result))if(Object.hasOwn(saved,label)&&validShortcut(saved[label],label))result[label]=saved[label];
            if(!Object.hasOwn(saved,'复制上下文')&&Object.entries(result).some(([label,s])=>label!=='复制上下文'&&shortcutLabel(s)===shortcutLabel(result['复制上下文'])))result['复制上下文']=null;
        }
        else{
            const old=JSON.parse(localStorage.getItem('wb:new-note-shortcut:v1'));
            if(old&&validShortcut(old)&&!Object.entries(result).some(([label,s])=>label!=='新建批注'&&shortcutLabel(s)===shortcutLabel(old)))result['新建批注']=old
        }
    }catch{}
    return result
})();
// The server owns the shared settings. Only a previously customized browser
// may seed an empty server; a revision check prevents competing migrations.
let shortcutRevision=null,shortcutRefresh=null,shortcutSaving=false;
let legacyShortcuts=syncEqual(toolShortcuts,defaultShortcuts)?null:clone(toolShortcuts);
function applySharedShortcuts(result){
    shortcutRevision=result.revision;
    toolShortcuts=clone(defaultShortcuts);for(const label of Object.keys(toolShortcuts))if(result.shortcuts&&Object.hasOwn(result.shortcuts,label)&&validShortcut(result.shortcuts[label],label))toolShortcuts[label]=result.shortcuts[label];
    if(!Object.hasOwn(result.shortcuts||{},'语音批注')&&Object.entries(toolShortcuts).some(([k,s])=>k!=='语音批注'&&shortcutLabel(s)==='Ctrl+Shift+D'))toolShortcuts['语音批注']=null;
    updateShortcutHints();
    if(result.shortcuts)legacyShortcuts=null;
}
function syncShortcuts(){
    if(shortcutSaving)return Promise.resolve();
    if(shortcutRefresh)return shortcutRefresh;
    shortcutRefresh=(async()=>{
        let result=await api('/api/shortcuts');
        if(result.shortcuts===null&&legacyShortcuts){
            try{result=await api('/api/shortcuts',{revision:null,shortcuts:legacyShortcuts})}
            catch(e){if(e.status!==409)throw e;result=await api('/api/shortcuts')}
        }
        applySharedShortcuts(result);
    })().catch(e=>console.warn('Shortcut sync:',e)).finally(()=>{shortcutRefresh=null});
    return shortcutRefresh;
}
function updateShortcutHints(){
    for(const b of $('floatingTools').querySelectorAll('[data-tool]')){
        const label=b.dataset.tool,s=toolShortcuts[label];b.dataset.shortcutHint=s?' ('+shortcutLabel(s)+')':'';
        if(s)b.setAttribute('aria-keyshortcuts',shortcutLabel(s).replace('Ctrl','Control'));else b.removeAttribute('aria-keyshortcuts')
    }
    const toggle=$('headerActions'),s=toolShortcuts['显示/隐藏工具栏'];
    toolbarShortcutText=s?' ('+shortcutLabel(s)+')':'';
    toggle.dataset.shortcutHint=toolbarShortcutText
    updateReviewShortcutHints()
}
function updateReviewShortcutHints(scope=document){
    for(const b of scope.querySelectorAll('[data-review-action="prev"],[data-review-action="next"],[data-history-review-action="prev"],[data-history-review-action="next"]')){
        const label=(b.dataset.reviewAction||b.dataset.historyReviewAction)==='prev'?'上一处':'下一处',s=toolShortcuts[label];
        b.title=label+(s?' ('+shortcutLabel(s)+')':'');
        if(s)b.setAttribute('aria-keyshortcuts',[s.ctrl?'Control':'',s.alt?'Alt':'',s.shift?'Shift':'',s.key==='pageup'?'PageUp':s.key==='pagedown'?'PageDown':s.key.toUpperCase()].filter(Boolean).join('+'));
        else b.removeAttribute('aria-keyshortcuts')
    }
}
function settingsTabs(d,active){
    const row=el('div','edittools settingsTabs');
    if(!publicEditor){const service=btn('网络服务',serviceSettingsDialog);service.disabled=active==='service';row.append(service)}
    if(collaborationAvailable){const account=btn(guestEditor?'登录':publicEditor?'个人账号':'账号管理',guestEditor?guestLoginDialog:collaborationDialog);account.disabled=active==='collaboration';row.append(account)}
    const shortcut=btn('快捷键',shortcutSettings);shortcut.disabled=active==='shortcuts';row.append(shortcut);
    if(nativeProfile&&!publicEditor){const rules=btn('AI 规则',aiRulesDialog);rules.disabled=active==='ai-rules';row.append(rules)}
    d.append(row);
}
async function aiRulesDialog(){
    const d=showDialog('设置');settingsTabs(d,'ai-rules');
    const desc=el('p','small','全局 AI 编写行为规则，适用于所有 PeTeX 文档。保存后 petex rules 同时输出固定源码规范和这些行为规则。');
    const input=el('textarea','editor');input.setAttribute('aria-label','AI 规则');input.spellcheck=false;input.rows=12;input.maxLength=32768;input.disabled=true;
    const msg=el('p','small'),row=el('div','edittools');msg.setAttribute('role','status');
    let defaults='';
    const reset=btn('恢复默认',()=>{input.value=defaults;msg.textContent='保存后生效。'});
    const save=btn('保存',async()=>{
        input.disabled=reset.disabled=save.disabled=true;
        try{const result=await api('/api/settings/ai-rules',{rules:input.value});input.value=result.rules;defaults=result.default;msg.textContent='已保存。'}
        catch(e){msg.textContent=e.message}
        finally{input.disabled=reset.disabled=save.disabled=false}
    });
    reset.disabled=save.disabled=true;row.append(reset,save);d.append(desc,input,row,msg);
    try{const result=await api('/api/settings/ai-rules');input.value=result.rules;defaults=result.default;input.disabled=reset.disabled=save.disabled=false}
    catch(e){msg.textContent=e.message}
}
function accountField(label,type='text',value=''){
    const wrap=el('label','accountField'),input=el('input');input.type=type;input.value=value;input.autocomplete='off';wrap.append(el('span','small',label),input);return {wrap,input}
}
function randomAccountPassword(){
    const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_';
    return Array.from(crypto.getRandomValues(new Uint8Array(20)),v=>alphabet[v%alphabet.length]).join('')
}
function loginCredentials(url,name,password){return ['PaperEditer',...(url?['网址：'+url+'/']:[]),'用户名：'+name,...(password!==null?['密码：'+password]:[])].join('\n')}
function accountPasswordField(value=''){
    const field=accountField('密码','password',value);field.input.autocomplete='new-password';
    const inputRow=el('div','accountPasswordInput');field.input.replaceWith(inputRow);
    const visibility=btn('显示',()=>{field.input.type=field.input.type==='password'?'text':'password';visibility.textContent=field.input.type==='password'?'显示':'隐藏'});
    const generate=btn('随机生成',()=>{field.input.value=randomAccountPassword();field.input.type='text';visibility.textContent='隐藏';field.input.dispatchEvent(new Event('input'))});
    field.mask=()=>{field.input.type='password';visibility.textContent='显示'};
    inputRow.append(field.input,visibility,generate);return field
}
function documentShareURL(base,id){return base?base.replace(/\/+$/,'')+'/?'+new URLSearchParams({doc:id}):''}
async function shareDocumentDialog(){
    if(!db||!currentWorkspace)return;
    const id=currentWorkspace.id,title=documentTitle(),d=showDialog('分享文档'),generation=dialogPlacementVersion;
    const content=el('div','collaborationSettings shareSettings'),message=el('p','small'),preview=el('div','sharePreview');
    d.append(content);content.append(el('strong','',title));
    const sharingRow=el('label','accountEnable shareState'),sharing=el('input'),sharingText=el('span');
    sharing.type='checkbox';sharing.setAttribute('aria-label','共享文档');sharing.disabled=true;sharingRow.append(sharing,sharingText);
    if(!publicEditor)content.append(sharingRow);
    const selectAccount=el('select');selectAccount.setAttribute('aria-label','协作账号');
    selectAccount.append(new Option('不选择账号',''));
    const field=el('label','accountField');field.append(el('span','','协作账号'),selectAccount);
    if(!publicEditor)content.append(field);
    const address=el('div','shareAddress'),hint=el('p','small');preview.append(address,hint);content.append(preview,message);
    let state=null,busy=false;
    const valid=()=>dialog.open&&dialogPlacementVersion===generation;
    const getShare=()=>api('/api/share?doc='+encodeURIComponent(id));
    function render(){
        const url=documentShareURL(state?.shareUrl,state?.publicId||id);
        sharing.checked=!!state?.shared;sharing.disabled=busy||!state;
        sharingText.textContent=state?.shared?'已共享':'未共享（复制分享信息时自动开启）';
        address.textContent=url||'尚未识别公网入口，请在网络服务中配置外部访问地址';
        hint.textContent=selectAccount.value?'复制时附上该账号的登录信息':state?.anonymousEnabled?'匿名查看及批注':'访问者需要登录';
        button.disabled=busy||!url;
        selectAccount.disabled=busy;
    }
    async function changeSharing(enabled){
        busy=true;message.textContent='';render();
        try{
            if(enabled&&!await flushDocument())return;
            await api('/api/share',{id,shared:enabled});
            if(!valid())return;
            state=await getShare();
            showToast(enabled?'已开启共享':'已关闭公网访问，副本继续同步');
        }catch(e){if(valid()){message.textContent=e.message;try{state=await getShare()}catch{}}}
        finally{busy=false;if(valid())render()}
    }
    sharing.onchange=()=>changeSharing(sharing.checked);
    async function copyShare(){
        busy=true;message.textContent='';render();
        try{
            let account=null;
            state=await getShare();
            if(selectAccount.value&&!publicEditor){
                const r=await api('/api/collaboration/credentials?id='+encodeURIComponent(selectAccount.value));
                account=r.accounts[0];if(!account?.enabled)throw new Error('该账号已停用或不存在');
                state.shareUrl=r.shareUrl;
            }
            const url=documentShareURL(state.shareUrl,state.publicId||id);
            if(!url)throw new Error('尚未识别公网入口');
            if(!valid())return;
            if(!publicEditor&&!state.shared){
                if(!await flushDocument())return;
                await api('/api/share',{id,shared:true});
                state=await getShare();
                if(!valid())return;
            }
            const info=[title,url,...(account?['用户名：'+account.name,...(account.password!==null?['密码：'+account.password]:[])]:[])].join('\n');
            await copy(info);
            if(account?.password===null)message.textContent='该账号的密码未保存，仅复制了用户名。';
        }catch(e){if(valid()){message.textContent=e.message;try{state=await getShare()}catch{}}}finally{busy=false;if(valid())render()}
    }
    const button=btn('复制分享信息',()=>copyShare());
    content.append(button);button.disabled=true;selectAccount.onchange=render;
    try{
        state=await getShare();
        if(!publicEditor){
            const result=await api('/api/collaboration');
            state={...state,shareUrl:result.shareUrl,anonymousEnabled:result.config.anonymousEnabled};
            for(const a of result.accounts.filter(a=>a.enabled))selectAccount.append(new Option(a.name,a.id));
        }
        if(valid()){selectAccount.options[0].textContent=state.anonymousEnabled?'不选择账号（匿名访问）':'不选择账号（需要登录）';render()}
    }catch(e){if(valid())message.textContent=e.message}
}
function guestLoginDialog(){
    const d=showDialog('PaperEditer 登录');dialog.classList.add('guestLogin');
    const generation=dialogPlacementVersion;
    dialog.addEventListener('close',()=>{
        dialog.classList.remove('guestLogin');
        if(!documentId&&!dialog.open&&generation===dialogPlacementVersion)openWorkspaceDialog();
    },{once:true});
    const name=accountField('用户名'),password=accountField('密码','password'),error=el('p','small');
    name.input.autocomplete='username';password.input.autocomplete='current-password';
    const form=el('form','guestLoginForm'),submit=el('button','','登录');submit.type='submit';
    form.append(name.wrap,password.wrap,submit,btn('匿名查看并批注',()=>closeWorkbenchDialog()),error);
    form.addEventListener('submit',async e=>{e.preventDefault();submit.disabled=true;try{if(db&&!await flushDocument())return;await api('/api/auth/login',{name:name.input.value,password:password.input.value});location.reload()}catch(e){error.textContent=e.message}finally{submit.disabled=false}});
    d.append(form,el('p','small','匿名访客可查看文档和新增、编辑自己的批注。登录后可以编辑正文。'));
}
function shortcutSettings(){
    const d=showDialog('设置');settingsTabs(d,'shortcuts');let values=clone(toolShortcuts);const revision=shortcutRevision;
    const desc=el('p','small','快捷键由服务端统一保存，所有设备和文档共享。点击组合键输入框后按键，或使用下拉框选择；清除可禁用该工具的自定义快捷键。浏览器原生剪贴快捷键仍可使用。');
    const list=el('div','shortcutList'),msg=el('p','small','Ctrl+F 默认替代浏览器查找。上一处、下一处仅在 Diff／审阅中生效。系统保留的快捷键可能无法使用。');
    const modifiers=[['c','Ctrl'],['a','Alt'],['ca','Ctrl+Alt'],['cs','Ctrl+Shift'],['as','Alt+Shift'],['cas','Ctrl+Alt+Shift']];
    const modValue=v=>v?[v.ctrl?'c':'',v.alt?'a':'',v.shift?'s':''].join(''):'c';
    function set(label,value){
        if(!validShortcut(value,label)){msg.textContent='请选择有效的组合键；仅上一处／下一处允许不带 Ctrl 或 Alt 的 Page Up／Page Down。';return false}
        if(value?.ctrl&&!value.alt&&!value.shift&&['s','r','w','t','l','n'].includes(value.key)){msg.textContent='请避开保存、刷新和浏览器窗口快捷键。';return false}
        if(value&&Object.entries(values).some(([k,v])=>k!==label&&v&&shortcutLabel(v)===shortcutLabel(value))){msg.textContent=shortcutLabel(value)+' 已分配给其他工具，请先修改或清除。';return false}
        values[label]=value;msg.textContent='';return true
    }
    function draw(){
        list.replaceChildren();
        for(const label of Object.keys(values)){
            const row=el('div','shortcutRow'),name=el('span','',label),controls=el('div','shortcutControls');
            const input=el('input');input.readOnly=true;input.dataset.shortcutCapture='1';input.setAttribute('aria-label',label==='新建批注'?'新建批注快捷键':label+'快捷键');
            const mod=el('select'),key=el('select');
            mod.setAttribute('aria-label',label+'修饰键');key.setAttribute('aria-label',label+'按键');
            if(reviewShortcutTools.has(label))mod.append(new Option('无修饰键',''),new Option('Shift','s'));
            for(const [v,t] of modifiers)mod.append(new Option(t,v));
            for(const k of [...'abcdefghijklmnopqrstuvwxyz0123456789=','pageup','pagedown'])key.append(new Option(shortcutKeyLabel(k),k));
            function sync(){const v=values[label];input.value=shortcutLabel(v);mod.value=modValue(v);key.value=v?.key||'a'}
            function applySelect(){set(label,{ctrl:mod.value.includes('c'),alt:mod.value.includes('a'),shift:mod.value.includes('s'),key:key.value});sync()}
            mod.onchange=applySelect;key.onchange=applySelect;
            input.addEventListener('keydown',e=>{
                if(e.key==='Tab'||e.key==='Escape')return;
                e.preventDefault();e.stopPropagation();
                if(e.key==='Backspace'||e.key==='Delete'){set(label,null);sync();return}
                const v={ctrl:e.ctrlKey||e.metaKey,alt:e.altKey,shift:e.shiftKey,key:e.key.toLowerCase()};
                if(validShortcut(v,label)){set(label,v);sync()}
            });
            sync();controls.append(input,mod,key,btn('清除',()=>{set(label,null);sync()}));row.append(name,controls);list.append(row)
        }
    }
    draw();
    const row=el('div','edittools');
    const reset=btn('恢复默认',()=>{values=clone(defaultShortcuts);draw();msg.textContent='已恢复默认，保存后生效。'});
    const saveButton=btn('保存',async()=>{
        if(shortcutSaving)return;
        shortcutSaving=true;saveButton.disabled=true;reset.disabled=true;
        for(const control of list.querySelectorAll('input,select,button'))control.disabled=true;
        const snapshot=clone(values);
        try{
            await shortcutRefresh;
            const result=await api('/api/shortcuts',{revision,shortcuts:snapshot});
            applySharedShortcuts(result);
            if(list.isConnected&&dialog.open)dialog.close();
            showToast('快捷键已保存至所有设备');
        }catch(e){msg.textContent='保存失败：'+e.message}
        finally{shortcutSaving=false;saveButton.disabled=false;reset.disabled=false;for(const control of list.querySelectorAll('input,select,button'))control.disabled=false;syncShortcuts()}
    });
    row.append(reset,saveButton);
    d.append(desc,list,msg,row)
}
document.addEventListener('keydown',e=>{
    const previewCopy=dialog.open&&dialog.querySelector('.imagePreviewCopy');
    if(previewCopy&&!e.defaultPrevented&&!e.isComposing&&e.keyCode!==229&&(e.ctrlKey||e.metaKey)&&!e.altKey&&!e.shiftKey&&e.key.toLowerCase()==='c'){
        e.preventDefault();e.stopImmediatePropagation();if(!e.repeat)previewCopy.click();return
    }
    if(e.defaultPrevented||e.isComposing||e.keyCode===229||!db||e.target.closest?.('.shortcutList'))return;
    const key=e.key.toLowerCase(),matches=s=>s&&s.ctrl===(e.ctrlKey||e.metaKey)&&s.alt===e.altKey&&s.shift===e.shiftKey&&s.key===key;
    let label=Object.keys(toolShortcuts).find(k=>matches(toolShortcuts[k]));
    if(!label&&matches(combo('i'))){
        const field=e.target.closest?.('math-field');
        if(!field||field.readOnly||field.mode==='latex'||!canEditControl(field))return;
        e.preventDefault();e.stopImmediatePropagation();
        if(!e.repeat)toggleMathStyle(field);
        return
    }
    if(!label&&matches(combo('b'))){
        const bold=proseBoldAction(e.target);
        if(!bold)return;
        e.preventDefault();e.stopImmediatePropagation();
        if(!e.repeat)bold[1]();
        return
    }
    if(!label&&shortcutLabel(toolShortcuts['重做'])==='Ctrl+Y'&&(e.ctrlKey||e.metaKey)&&e.shiftKey&&!e.altKey&&key==='z')label='重做';
    if(!label||label==='语音批注'&&publicEditor)return;
    if(reviewShortcutTools.has(label)){
        if(dialog.open||e.target.closest?.('input:not(.editableTitle),textarea,select,#menu,#exportPanel,.ML__keyboard'))return;
        const pane=e.target.closest?.('#panes > .pane'),pi=pane?[...paneBox.children].indexOf(pane):active;
        if(!editorEventContext(e)&&!e.target.closest?.('.reviewControls,.reviewGhost'))return;
        if(!panes[pi]?.history&&(!liveDiff||view!=='thesis'||reviewPaneMode(pi)==='normal'))return;
        e.preventDefault();e.stopImmediatePropagation();
        if(!e.repeat){
            activateReviewPane(pi);
            if(panes[pi]?.history)stepHistoryReview(panes[pi].history,label==='上一处'?-1:1);
            else stepReview(label==='上一处'?-1:1,pi)
        }
        return
    }
    if(!editorEventContext(e))return;
    const sectionRow=!dialog.open&&e.target.closest?.('.treeNavRow');
    if(label==='复制上下文'){
        const row=e.target.closest?.('.treeNavRow,.annotationNavRow,.annotationRow'),item=row?contextCopyItem({target:row}):currentToolbarItems().find(i=>i[0]===label);
        if(!item||item[2])return;e.preventDefault();e.stopImmediatePropagation();if(!e.repeat)item[1]();return
    }
    if(e.target.matches?.('.annotationNavRow,.annotationRow')&&['剪切','复制'].includes(label)){
        const n=find(e.target.dataset.nodeId||e.target.dataset.noteId);
        const item=n&&annotationClipboardMenu(n).find(([name])=>name===label);
        if(item){e.preventDefault();e.stopImmediatePropagation();if(!e.repeat&&!item[2])item[1]()}
        return
    }
    if(sectionRow&&nav.contains(sectionRow)&&['复制','粘贴'].includes(label)){
        e.preventDefault();e.stopImmediatePropagation();if(e.repeat)return;
        const h=panes[active]?.history,id=sectionRow.dataset.nodeId;
        if(h){const target=historyTargetDoc(h),base=h.comparison?h.comparison.doc:h.past,source=target.thesis.some(n=>n.id===id)?target:base,n=source.thesis.find(n=>n.id===id);if(label==='复制'&&n)copySection(n,source);else showToast('历史版本只读')}
        else {const n=find(id);if(n){if(label==='复制')copySection(n);else pasteSection(n)}}
        return
    }
    if(label==='复制'&&(historicalSelection()||historicalObjectClipboard(document)||liveReadOnlySelectionRoot())&&matches(defaultShortcuts[label]))return;
    if(label==='添加公式'){
        if(e.target.closest?.('input,textarea,select,math-field')||dialog.open&&!dialog.querySelector('.visualDocument')||(!dialog.open&&panes[active]?.history))return;
        e.preventDefault();e.stopImmediatePropagation();if(!e.repeat)toolbarAction(label);return
    }
    const control=e.target.closest?.('input,textarea,select,math-field'),rich=e.target.closest?.('.richText,.visualDocument');
    if(['剪切','复制','粘贴'].includes(label)&&matches(defaultShortcuts[label])&&(control||rich)&&!e.target.closest?.('.selectedNoteLabel'))return;
    if(dialog.open&&!dialog.querySelector('.visualDocument')&&label!=='显示/隐藏工具栏')return;
    if(['撤销','重做'].includes(label)&&control&&!rich&&!control.matches('.editableTitle'))return;
    // A freshly converted formula has no native edit to undo yet. Restore the
    // original text through document undo; subsequent math edits stay native.
    if(['撤销','重做'].includes(label)&&e.target.closest?.('math-field')&&matches(defaultShortcuts[label])&&!(label==='撤销'&&e.target.closest('math-field')._undoTextConversion))return;
    e.preventDefault();e.stopImmediatePropagation();if(e.repeat)return;
    if(label==='显示/隐藏工具栏')toggleFloatingTools();
    else if(label==='撤销'||label==='重做')toolbarUndo(label==='重做');
    else toolbarAction(label);
},true);
document.addEventListener('keydown',e=>{
    if(dialog.open&&!e.defaultPrevented&&editorEnterAction(e)==='save'&&!e.composedPath().some(x=>x.tagName==='MATH-FIELD')){
        if(!e.target.closest('button:not(.figureImageGap,.figureRowBreak)')&&dialog.contains(e.target)){e.preventDefault();closeWorkbenchDialog();return}
    }
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'){e.preventDefault();if(currentWorkspace?.history)markVersion();else if(syncNeeded&&!dialog.open)syncNow(true);else save()}
});

// Native fullscreen must be requested directly from a trusted click/tap.
const fullscreenButton=document.createElement('button');
fullscreenButton.id='fullscreenToggle';
fullscreenButton.type='button';
$('shortcutSettings').after(fullscreenButton);
const revealHeaderButton=btn('⌄',()=>setFullscreenHeader(false));
revealHeaderButton.id='revealFullscreenHeader';
revealHeaderButton.type='button';
revealHeaderButton.setAttribute('aria-label','显示顶部栏');
revealHeaderButton.title='显示顶部栏';
revealHeaderButton.hidden=true;
document.body.append(revealHeaderButton);
let fullscreenBusy=false;
const fullscreenElement=()=>document.fullscreenElement||document.webkitFullscreenElement;
const immersiveMode=()=>document.body.classList.contains('immersiveMode');
const fullscreenActive=()=>!!fullscreenElement()||immersiveMode();
const headerHidden=()=>document.body.classList.contains('fullscreenHeaderHidden');
function setFullscreenHeader(hide){
    hide=!!hide&&fullscreenActive();
    if(headerHidden()===hide)return;
    document.body.classList.toggle('fullscreenHeaderHidden',hide);
    revealHeaderButton.hidden=!hide;
    requestAnimationFrame(positionFloatingTools);
}
function fullscreenGestureAllowed(target){
    return fullscreenActive()&&!dialog.open&&$('menu').hidden&&!$('sidebar').classList.contains('open')&&
        target?.closest?.('.pane.activepane')&&!target.closest('button,input,textarea,select,math-field,.resizeHandle,.noteResizeHandle,.visualHandle,.tablescroll,.mathscroll')&&
        (getSelection()?.isCollapsed!==false)&&![...target.closest('.pane').querySelectorAll('.visualDocument')].some(d=>d._isTouchRangeDragging?.());
}
// Measure deliberate touch motion, not changes in scrollTop caused by layout,
// restoring a reading position, a short page, or the on-screen keyboard.
let headerTouch=null,headerTouchScroll=null;
paneBox.addEventListener('touchstart',e=>{
    headerTouch=null;headerTouchScroll=null;
    if(e.touches.length!==1||!fullscreenGestureAllowed(e.target))return;
    const t=e.touches[0];
    headerTouch={x:t.clientX,y:t.clientY,id:t.identifier,target:e.target};
    const pane=e.target.closest('.pane');
    headerTouchScroll={pane,top:pane.scrollTop,until:performance.now()+800,done:false};
},{passive:true});
paneBox.addEventListener('touchmove',e=>{
    if(headerTouchScroll)headerTouchScroll.until=performance.now()+800;
    if(!headerTouch||e.touches.length!==1||!fullscreenGestureAllowed(headerTouch.target)){headerTouch=null;return}
    const t=e.touches[0];if(t.identifier!==headerTouch.id)return;
    const dx=t.clientX-headerTouch.x,dy=t.clientY-headerTouch.y;
    if(Math.abs(dx)>28&&Math.abs(dx)>Math.abs(dy)){headerTouch=null;return}
    if(Math.abs(dy)>=36&&Math.abs(dy)>Math.abs(dx)*1.4){
        if(headerTouchScroll)headerTouchScroll.done=true;
        setFullscreenHeader(dy<0);headerTouch=null;
    }
},{passive:true});
for(const event of ['touchend','touchcancel'])paneBox.addEventListener(event,()=>{headerTouch=null},{passive:true});
// Some mobile engines coalesce touchmove while scrolling on the compositor.
// A real change in the touched pane is an independent direction signal.
paneBox.addEventListener('scroll',e=>{
    const g=headerTouchScroll;
    if(!g||g.done||g.pane!==e.target||performance.now()>g.until||!fullscreenGestureAllowed(g.pane))return;
    const dy=g.pane.scrollTop-g.top;
    if(Math.abs(dy)>=30){g.done=true;setFullscreenHeader(dy>0)}
},{capture:true,passive:true});
let headerWheel=0,headerWheelAt=0;
paneBox.addEventListener('wheel',e=>{
    if(e.ctrlKey||Math.abs(e.deltaX)>Math.abs(e.deltaY)||!fullscreenGestureAllowed(e.target))return;
    const delta=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?innerHeight:1),now=performance.now();
    if(now-headerWheelAt>220||Math.sign(delta)!==Math.sign(headerWheel))headerWheel=0;
    headerWheelAt=now;headerWheel+=delta;
    if(Math.abs(headerWheel)>=36){setFullscreenHeader(headerWheel>0);headerWheel=0}
},{passive:true});
function syncFullscreen(){
    if(fullscreenElement())document.body.classList.remove('immersiveMode');
    const on=fullscreenActive();
    document.body.classList.toggle('fullscreenActive',on);
    if(!on)setFullscreenHeader(false);
    const label=on?'退出全屏':'全屏';
    fullscreenButton.setAttribute('aria-label',label);
    fullscreenButton.setAttribute('aria-pressed',String(on));
    fullscreenButton.title=label;
    fullscreenButton.innerHTML='<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'+(on?'M3 9h6V3 M21 9h-6V3 M3 15h6v6 M21 15h-6v6':'M9 3H3v6 M15 3h6v6 M9 21H3v-6 M15 21h6v-6')+'"/></svg>';
    requestAnimationFrame(positionFloatingTools);
}
function enterImmersive(){
    document.body.classList.add('immersiveMode');
    syncFullscreen();
    showToast('已进入沉浸模式，上滑隐藏顶部栏，下滑恢复');
}
fullscreenButton.addEventListener('click',async()=>{
    if(fullscreenBusy)return;
    fullscreenBusy=true;
    try{
        if(immersiveMode()){document.body.classList.remove('immersiveMode');return}
        if(fullscreenElement()){
            const exit=document.exitFullscreen||document.webkitExitFullscreen;
            if(exit)await exit.call(document);
            return
        }
        const root=document.documentElement;
        const request=root.requestFullscreen||root.webkitRequestFullscreen;
        if(!request){enterImmersive();return}
        try{
            const result=request.call(root);
            if(result?.then)await result;
            else await new Promise(resolve=>setTimeout(resolve,500));
            if(!fullscreenElement())enterImmersive();
        }catch{enterImmersive()}
    }catch{showToast('无法退出原生全屏，请使用浏览器退出操作')}
    finally{fullscreenBusy=false;syncFullscreen()}
});
for(const event of ['fullscreenchange','webkitfullscreenchange'])document.addEventListener(event,syncFullscreen);
document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&immersiveMode()&&!dialog.open&&$('menu').hidden){
        document.body.classList.remove('immersiveMode');syncFullscreen();
    }
});
syncFullscreen();

// Installation is optional; keep the live paper workspace on the server.
const standaloneQuery=matchMedia('(display-mode: standalone)');
const installedMode=()=>standaloneQuery.matches||navigator.standalone===true;
const installButton=btn('安装',installPaperEditer);
installButton.id='installApp';
installButton.title='安装 PaperEditer 应用';
installButton.setAttribute('aria-label','安装 PaperEditer 应用');
fullscreenButton.after(installButton);
let installPrompt=null,appInstalled=false;
function syncInstallButton(){
    installButton.hidden=installedMode()||appInstalled;
    document.body.classList.toggle('installedApp',installedMode());
}
window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();installPrompt=e;syncInstallButton()});
window.addEventListener('appinstalled',()=>{installPrompt=null;appInstalled=true;syncInstallButton()});
standaloneQuery.addEventListener?.('change',syncInstallButton);
function installInstructions(){
    const d=showDialog('安装 PaperEditer');
    d.append(el('p','','在支持安装网页应用的浏览器中，将 PaperEditer 添加到主屏幕后即可独立启动。'));
    if(!window.isSecureContext)d.append(el('p','small','当前访问地址不是安全环境，网页应用安装通常需要 HTTPS。请使用受信任的 HTTPS 访问地址。'));
    d.append(el('p','','Android：打开浏览器菜单，查找“安装应用”或“添加到主屏幕”。如果 Edge 仅创建普通快捷方式，可尝试 Chrome。'));
    d.append(el('p','','iPhone / iPad：通过 Safari 的分享菜单选择“添加到主屏幕”，如有“作为网页 App 打开”选项，请启用。'));
    d.append(el('p','small','安装不复制论文文件；应用仍需要连接原服务器，不提供离线编辑。'));
}
async function installPaperEditer(){
    if(!installPrompt){installInstructions();return}
    const prompt=installPrompt;installPrompt=null;
    try{await prompt.prompt();await prompt.userChoice}catch{installInstructions()}
}
syncInstallButton();


// Theme is a per-browser preference, not part of the paper or its history.
const themeQuery=matchMedia('(prefers-color-scheme: dark)');
let themePreference=null;
try{themePreference=localStorage.getItem('wb:theme')}catch{}
const themeButton=btn('',()=>{
    themePreference=document.documentElement.dataset.theme==='dark'?'light':'dark';
    try{localStorage.setItem('wb:theme',themePreference)}catch{}
    syncTheme();
});
themeButton.id='themeToggle';
themeButton.type='button';
$('shortcutSettings').after(themeButton);
function syncTheme(){
    const dark=themePreference==='dark'||(themePreference!=='light'&&themeQuery.matches);
    const theme=dark?'dark':'light';
    document.documentElement.dataset.theme=theme;
    document.body.setAttribute('theme',theme); // MathLive's explicit theme hook.
    document.querySelector('meta[name="theme-color"]').content=dark?'#1e2227':'#ffffff';
    themeButton.textContent=dark?'浅色':'深色';
    themeButton.title=dark?'切换至浅色模式':'切换至深色模式';
    themeButton.setAttribute('aria-label','深色模式');
    themeButton.setAttribute('aria-pressed',String(dark));
}
syncTheme();
themeQuery.addEventListener('change',syncTheme);
window.addEventListener('storage',e=>{
    if(e.key==='wb:theme'||e.key===null){themePreference=e.key===null?null:e.newValue;syncTheme()}
});

// Keep one row on phones. Move the actual controls, not copies, so their
// disabled/hidden state, handlers and native fullscreen activation are shared.
// Export is independent of the editing surface. Only the initial save is
// awaited; the server owns the background job and immutable revision.
const shareButton=btn('分享',shareDocumentDialog);shareButton.id='shareButton';shareButton.hidden=true;
const exportPanel=el('section');exportPanel.id='exportPanel';exportPanel.hidden=true;
exportPanel.setAttribute('aria-label','导出任务');
const exportPdf=btn('编译 PDF',()=>startExport('pdf'));
exportPdf.id='compilePdf';exportPdf.hidden=true;
const exportJobs=el('div','exportJobs');
const exportNotice=el('div','small');
exportPanel.append(exportNotice,exportJobs);
let exportWorkspace=null,exportEnabled=false,exportStarting=false,exportPolling=false,exportTimer=null,exportRows=[];
let exportGeneration=0;
const exportStages={queued:'已排队',snapshot:'正在准备编译文件',converting:'转换 LaTeX',checking:'自动检查',compiling:'编译 PDF',bibliography:'生成参考文献',rendering:'生成 PDF',compressing:'压缩文件',copying:'保存文件',complete:'已完成',failed:'导出失败',cancelling:'正在取消',cancelled:'已取消'};
const exportActive=j=>j.state==='running'||j.state==='cancelling';
const exportCancelling=new Set();
const exportItems=new Map();
const dismissedExportErrors=new Set();
function showExportError(job){
    if(dismissedExportErrors.has(job.id))return false;
    try{return localStorage.getItem(workspaceStorageKey('wb:dismissed-export-error'))!==job.id}
    catch{return true}
}
function exportRender(){
    shareButton.hidden=!currentWorkspace||!db||!collaborationAvailable;
    exportPdf.hidden=exportPanel.hidden=publicEditor||!exportEnabled;
    const running=exportEnabled&&exportRows.find(exportActive);
    const progress=running?(running.state==='cancelling'?'正在取消':'编译 '+running.progress+'%'):'';
    const fileLabel=progress?'文件 · '+progress:'文件';
    if($('openWorkspace').textContent!==fileLabel)$('openWorkspace').textContent=fileLabel;
    if(progress)headerMore.dataset.compile=running.progress+'%';else delete headerMore.dataset.compile;
    if(publicEditor)return;
    exportPdf.disabled=!!running||exportStarting;
    const notice=running?.state==='cancelling'?'正在取消编译…':
        exportStarting||running?.stage==='snapshot'?'正在准备编译文件…':running?'正在后台编译 · 已用 '+Math.max(0,Math.floor((Date.now()-Date.parse(running.created))/1000))+' 秒 · 进度为估算值':'';
    if(exportNotice.textContent!==notice&&!nativeUiSelection()?.containsNode(exportNotice,true))exportNotice.textContent=notice;
    const visible=exportRows.filter((j,index)=>j.state==='failed'
        ?index===0&&showExportError(j):j.state!=='cancelled');
    const liveIds=new Set(visible.map(j=>j.id));
    for(const [id,entry] of exportItems)if(!liveIds.has(id)){entry.item.remove();exportItems.delete(id)}
    for(const [index,j] of visible.entries()){
        const signature=JSON.stringify([j,exportCancelling.has(j.id)]);
        const existing=exportItems.get(j.id);
        if(existing?.signature===signature){
            if(exportJobs.children[index]!==existing.item)exportJobs.insertBefore(existing.item,exportJobs.children[index]||null);
            continue;
        }
        if(existing&&nativeUiSelection()?.containsNode(existing.item,true))continue;
        const item=el('div','exportJob');
        item.dataset.jobId=j.id;
        const label=el('div','exportJobTitle',j.format==='pdf'?'PDF':'LaTeX 包');
        const info=el('span','small',exportStages[j.stage]||j.stage);
        label.append(info);item.append(label);
        if(exportActive(j)){
            const bar=el('progress');bar.max=100;bar.value=j.progress;
            bar.setAttribute('aria-label','导出进度');
            item.append(bar,el('div','small','约 '+j.progress+'%'));
            const cancel=btn(j.state==='cancelling'||exportCancelling.has(j.id)?'正在取消…':'取消导出',()=>cancelExport(j),'exportCancel');
            cancel.disabled=j.state==='cancelling'||exportCancelling.has(j.id);item.append(cancel);
        }else if(j.state==='complete'){
            const a=el('a','exportDownload','下载 '+(j.format==='pdf'?'PDF':'LaTeX 压缩包'));
            a.href=appURL('/api/exports/download/'+encodeURIComponent(j.id)+'?workspace='+encodeURIComponent(j.workspace),j.workspace);
            a.download=j.filename;a.addEventListener('click',()=>showToast('已发起下载，请查看浏览器下载进度'));item.append(a);
            if(j.warnings?.length)item.append(el('div','small danger','审阅版 · '+j.warnings.length+' 处悬空引用：'+j.warnings.join('、')));
        }else if(j.state==='failed'){
            const clear=btn('清除错误',()=>{
                dismissedExportErrors.add(j.id);
                try{localStorage.setItem(workspaceStorageKey('wb:dismissed-export-error'),j.id)}catch{}
                exportRender();
            },'exportCancel');
            item.append(clear,el('div','small danger',j.error||'导出失败'));
        }
        item.append(el('div','small',j.created?new Date(j.created).toLocaleString()+' · '+String(j.revision).slice(0,8):''));
        if(existing)existing.item.remove();
        exportItems.set(j.id,{signature,item});
        exportJobs.insertBefore(item,exportJobs.children[index]||null);
    }
}
function scheduleExportPoll(){
    if(publicEditor)return;
    clearTimeout(exportTimer);
    if(currentWorkspace?.history)exportTimer=setTimeout(pollExports,exportRows.some(exportActive)?1200:4000);
}
function bootstrapExports(workspace,result){
    if(publicEditor){exportRender();return}
    exportGeneration++;
    exportWorkspace=workspace?.id||null;
    exportEnabled=!!result?.enabled;exportRows=result?.jobs||[];
    exportRender();if(result?.jobsDeferred)pollExports();else scheduleExportPoll();
}
async function pollExports(){
    if(publicEditor)return;
    clearTimeout(exportTimer);
    if(exportPolling)return;
    exportPolling=true;
    const workspace=currentWorkspace?.id||null;
    const generation=exportGeneration;
    if(workspace!==exportWorkspace){
        exportWorkspace=workspace;exportRows=[];exportEnabled=false;exportRender();
    }
    try{
        if(workspace&&currentWorkspace?.history){
            const result=await api('/api/exports?workspace='+encodeURIComponent(workspace));
            if(currentWorkspace?.id!==workspace||generation!==exportGeneration)return;
            const previous=new Map(exportRows.map(j=>[j.id,j.state]));
            const rows=result.jobs||[],enabled=!!result.enabled;
            exportEnabled=enabled;exportRows=rows;
            for(const j of exportRows)if(['running','cancelling'].includes(previous.get(j.id))&&!exportActive(j))showToast(j.state==='complete'?'编译完成，请在「文件」中下载':j.state==='cancelled'?'导出已取消':'编译失败，请在「文件」中查看原因');
            exportRender();
        }
    }catch(e){
        if(currentWorkspace?.id===workspace&&generation===exportGeneration&&e.status===409){exportEnabled=false;exportRender()}
    }finally{
        exportPolling=false;
        scheduleExportPoll();
    }
}
async function startExport(format){
    if(publicEditor)return;
    if(exportStarting||!exportEnabled||!db)return;
    const workspace=currentWorkspace?.id;
    exportStarting=true;exportRender();
    try{
        if(!await flushDocument()||workspace!==currentWorkspace?.id)throw new Error('请先保存当前修改后再导出');
        const payload={format,revision:db.revision};
        const job=await api('/api/exports',payload);
        if(workspace!==currentWorkspace?.id)return;
        exportRows=[job,...exportRows.filter(j=>j.id!==job.id)];exportRender();
        showToast('已开始后台导出，可继续编辑');
    }catch(e){showToast(e.message)}
    finally{exportStarting=false;exportRender();pollExports()}
}
async function cancelExport(j){
    if(j.state!=='running'||exportCancelling.has(j.id))return;
    exportCancelling.add(j.id);exportRender();
    try{
        const result=await api('/api/exports/cancel',{job:j.id});
        if(currentWorkspace?.id===j.workspace){exportRows=exportRows.map(row=>row.id===j.id?result:row);showToast(result.state==='complete'?'导出已完成':result.state==='cancelled'?'导出已取消':'正在取消导出');}
    }catch(e){showToast(e.message)}
    finally{exportCancelling.delete(j.id);exportRender();pollExports()}
}
const compactHeaderQuery=matchMedia('(width <= 1199px)');
const compactHeader=document.querySelector('header');
const headerMore=btn('更多',()=>setHeaderMore(headerMorePanel.hidden));
headerMore.id='headerMore';headerMore.type='button';
headerMore.setAttribute('aria-label','更多页面操作');
headerMore.setAttribute('aria-controls','headerMorePanel');
setToolIcon(headerMore,'more');
const headerMorePanel=el('div');headerMorePanel.id='headerMorePanel';headerMorePanel.hidden=true;
const headerIdentity=el('div');headerIdentity.id='headerIdentity';headerIdentity.hidden=true;
$('workspaceName').before(headerIdentity);
const headerIdentityItems=['workspaceName','status'].map(id=>{
    const control=$(id),marker=document.createComment(id);
    control.before(marker);return {control,marker};
});
const headerStatusDetail=el('div');headerStatusDetail.id='headerStatusDetail';headerMorePanel.append(headerStatusDetail);
const headerMoreItems=['headerTabs','headerActions','fullscreenToggle','openWorkspace','historyButton','dual','pageLock','shortcutSettings','themeToggle','installApp'].map(id=>{
    const control=$(id),marker=document.createComment(id);
    control.before(marker);return {control,marker};
});

compactHeader.append(headerMore,headerMorePanel);
function setHeaderMore(open){
    open=!!open&&compactHeaderQuery.matches&&!headerHidden();
    headerMorePanel.hidden=!open;headerMore.setAttribute('aria-expanded',String(open));
}
function syncCompactHeader(){
    setHeaderMore(false);
    for(const {control,marker} of headerIdentityItems){
        if(compactHeaderQuery.matches)headerIdentity.append(control);
        else marker.after(control);
    }
    headerIdentity.hidden=!compactHeaderQuery.matches;
    for(const {control,marker} of headerMoreItems){
        if(compactHeaderQuery.matches)headerMorePanel.append(control);
        else marker.after(control);
    }
    headerMore.hidden=!compactHeaderQuery.matches;
}
function syncHeaderStatus(){
    const value=$('status').textContent;
    const normal=/^(已加载|已同步|已保存|已保存版本)$/.test(value);
    $('status').title=db?.sourceError||db?.projectionError||(db||unopenedDraft?'查看保存与同步':value);
    headerStatusDetail.textContent=value;
    const actionable=!!(db||unopenedDraft||workspaceChanged);
    headerStatusDetail.tabIndex=actionable?0:-1;
    headerStatusDetail.style.cursor=actionable?'pointer':'';
    if(actionable)headerStatusDetail.setAttribute('role','button');else headerStatusDetail.removeAttribute('role');
    $('status').classList.toggle('statusAttention',!normal);
    $('status').classList.toggle('statusError',/失败|冲突|异常|切换|中断|断开|离线/.test(value));
    headerMore.classList.toggle('statusAttention',!normal);
    headerMore.classList.toggle('statusError',/失败|冲突|异常|切换|中断|断开|离线/.test(value));
    headerMore.title='更多页面操作 · '+value;
    headerMore.setAttribute('aria-label','更多页面操作 · '+value);
}
new MutationObserver(syncHeaderStatus).observe($('status'),{childList:true,characterData:true,subtree:true});
syncHeaderStatus();syncCompactHeader();
function handleStatus(){
    if(db||unopenedDraft||workspaceChanged)showNativeSaveDetails();

}
for(const node of [$('status'),headerStatusDetail]){
    const openStatus=()=>{setHeaderMore(false);handleStatus()};
    node.addEventListener('click',openStatus);
    node.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();openStatus()}});
}
compactHeaderQuery.addEventListener('change',syncCompactHeader);
headerMorePanel.addEventListener('click',e=>{if(e.target.closest('button'))setHeaderMore(false)},true);
document.addEventListener('pointerdown',e=>{if(!headerMorePanel.hidden&&!e.target.closest('#headerMore,#headerMorePanel'))setHeaderMore(false)},true);
document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&!headerMorePanel.hidden){e.stopImmediatePropagation();setHeaderMore(false);headerMore.focus()}
},true);
new MutationObserver(()=>{if(headerHidden())setHeaderMore(false)}).observe(document.body,{attributes:true,attributeFilter:['class']});

window.addEventListener('pagehide',()=>{captureReading();flushReading()});
document.addEventListener('visibilitychange',()=>{if(document.hidden){captureReading();flushReading();readingInteracted=false;if(currentWorkspace?.native&&dirty&&!saving)save()}else syncNow()});
window.addEventListener('focus',()=>syncNow());
document.addEventListener('visibilitychange',()=>{if(!document.hidden)syncShortcuts()});
window.addEventListener('focus',()=>syncShortcuts());
setInterval(()=>{if(!document.hidden)syncShortcuts()},1500);
document.addEventListener('focusout',()=>setTimeout(()=>syncNow(),0),true);
for(const type of ['beforeinput','input','keydown'])document.addEventListener(type,e=>{if(e.target.closest?.('.richText,.editableTitle,math-field,textarea'))lastEditorInput=Date.now()},true);
document.addEventListener('compositionstart',()=>{editorComposing=true},true);
document.addEventListener('compositionend',()=>{editorComposing=false;lastEditorInput=Date.now();if(historyDiffTimer!==null)refreshHistoryDiff();refreshTextAnnotations();scheduleViewportLines();scheduleToolbarUpdate();if(syncNeeded)scheduleSyncRetry()},true);
document.addEventListener('pointerdown',e=>{if(e.target.closest?.('.visualDocument,.editableTitle'))editorPointer=true},true);
for(const type of ['pointerup','pointercancel'])window.addEventListener(type,()=>{editorPointer=false;if(syncNeeded)scheduleSyncRetry()},true);
window.addEventListener('blur',()=>{editorPointer=false;editorComposing=false});
// Opt-in, local-only diagnostic. Never transmit text, key values, IDs,
// selection contents, or document paths.
if(collaborationSession.imeProbe&&nativeProfile&&!publicEditor&&mobileMathQuery.matches){
    let probeRows=[],probeTimer=0,probeId=0;
    const probeKind=n=>n?.closest?.('.rangeInput')?'range':n?.closest?.('math-field')?'math':n?.closest?.('.richText')?(annotationControl(n)?'note':'prose'):n?.closest?.('.editableTitle,.subfigureCaptionInput')?'title':n?.closest?.('#systemKeyboardToggle')?'keyboard':'other';
    const probeData=v=>typeof v!=='string'||!v?'none':/^\d+$/.test(v)?'digits':/^[a-zA-Z]+$/.test(v)?'latin':/[^\x00-\x7f]/.test(v)?'nonascii':'other';
    function probeState(n){
        const f=document.activeElement,h=n?.closest?.('.richText,.rangeInput,.editableTitle,.subfigureCaptionInput,math-field'),s=getSelection();
        return [probeKind(f),h?.isConnected?1:0,h?.isContentEditable?1:0,h?.inputMode==='text'?1:h?.inputMode==='none'?2:0,
            h?.getAttribute('virtualkeyboardpolicy')==='manual'?1:0,h===f?1:0,h?.contains(s?.anchorNode)?1:0,
            h?.matches('input,textarea')?h.value.length:h?.textContent?.length||0,
            editorComposing?1:0,mobileKeyboardRequested?1:0,observedSystemKeyboard?1:0,activeMixedDocument?1:0];
    }
    function addProbe(row){
        if(probeRows.length<128)probeRows.push(row);
        if(!probeTimer)probeTimer=setTimeout(()=>{
            probeTimer=0;const rows=probeRows;probeRows=[];
            fetch(appURL('/api/ime-probe'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({rows}),keepalive:true}).catch(()=>{});
        },600)
    }
    const events=['focusin','focusout','keydown','beforeinput','input','compositionstart','compositionupdate','compositionend'];
    const inputs=['insertText','insertCompositionText','insertReplacementText','insertFromComposition','deleteCompositionText','deleteContentBackward','insertLineBreak','insertParagraph','deleteContentForward'];
    for(const type of events)document.addEventListener(type,e=>{
        const kind=probeKind(e.target);if(kind==='other'&&type!=='focusin'&&type!=='focusout')return;
        const n=++probeId,key=e.key==='Process'||e.keyCode===229?'process':e.key?.length===1?probeData(e.key):e.key==='Unidentified'?'unknown':'none';
        const info=[n,events.indexOf(type),kind,inputs.includes(e.inputType)?e.inputType:'other',probeData(e.data),key,e.isComposing?1:0,e.cancelable?1:0];
        addProbe([...info,0,e.defaultPrevented?1:0,...probeState(e.target)]);
        setTimeout(()=>addProbe([...info,1,e.defaultPrevented?1:0,...probeState(e.target)]),0)
    },true);
    addProbe([0,-1,'other','other','none','none',0,0,0,0,...probeState(document.activeElement)]);
}
let syncEvents;
if(typeof EventSource==='function'){syncEvents=new EventSource(appURL('/api/events'));syncEvents.addEventListener('change',signalSync)}
setInterval(()=>syncNow(),1500); // Fallback for buffered proxies, offline edits and reconnects.
window.addEventListener('offline',waitForReconnect);
window.addEventListener('keydown',e=>{
    if(reconnecting&&e.key!=='Escape'&&e.key!=='Tab'&&!e.target.closest?.('button,[role=button]')){
        e.preventDefault();e.stopImmediatePropagation();
    }
},true);
window.addEventListener('online',()=>syncNow());
window.addEventListener('beforeunload',e=>{captureReading();flushReading();if(dirty){if(currentWorkspace?.native&&!saving)save();e.preventDefault();e.returnValue=''}});
document.addEventListener('DOMContentLoaded',async()=>{
    initFloatingTools();
    updateShortcutHints();
    if(typeof editor!=='function'||typeof newNode!=='function'||!window.marked||!window.DOMPurify){
        status('\u6587\u6863\u52a0\u8f7d\u5931\u8d25');
        paneBox.replaceChildren(el('p','empty','\u6587\u6863\u52a0\u8f7d\u5931\u8d25'));
        revealInitialHeader();return;
    }
    // MathLive registers its element asynchronously on some browsers. Do not
    // prevent ordinary text editing while the formula component is loading.
    customElements.whenDefined('math-field').then(()=>{
        window.mathVirtualKeyboard?.addEventListener?.('geometrychange',positionFloatingTools);
        window.mathVirtualKeyboard?.addEventListener?.('virtual-keyboard-toggle',()=>requestAnimationFrame(positionFloatingTools));
    });
    // Fetch document capabilities and shortcut settings concurrently.
    syncShortcuts();
    if(publicEditor&&location.protocol==='https:')api('/api/access/observe',{url:location.origin+appBasePath}).catch(()=>{});
    if(documentId){
        await load(false);
        const resumed=new URLSearchParams(location.search).get('resume')==='1';
        if(!db&&resumed&&!retryProjection&&!unopenedDraft){location.replace(appBasePath+'/?list=1');return}
        if(db&&resumed)history.replaceState(history.state,'',documentURL(documentId));
        if(db&&!guestEditor){
            const remember=()=>{
                if(document.hidden)return;
                document.removeEventListener('visibilitychange',remember);
                fetch(mountedURL('/api/workspaces/remember'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:documentId}),keepalive:true}).catch(e=>console.warn('Remember document:',e));
            };
            document.addEventListener('visibilitychange',remember);remember();
        }
    }else{
        let catalog=null;
        if(!guestEditor&&new URLSearchParams(location.search).get('list')!=='1'){
            try{
                catalog=await api('/api/workspaces');
                if(catalog.lastDocument&&catalog.files.some(f=>f.id===catalog.lastDocument&&f.availability==='present')){
                    location.replace(documentURL(catalog.lastDocument)+'&resume=1');return;
                }
            }catch(e){console.warn('Resume document:',e)}
        }
        for(const id of ['treeTab','blockTab','dual','newNode','search'])$(id).disabled=true;
        status('\u9009\u62e9\u6587\u6863');updateHistoryControls();bootstrapExports(null,null);revealInitialHeader();
        const openButton=btn('\u6253\u5f00\u6587\u6863',openWorkspaceDialog);
        const home=el('div','empty');home.append(openButton);paneBox.replaceChildren(home);
        if(!guestEditor||sessionStorage.getItem('pe:guest-view:'+appBasePath))await openWorkspaceDialog(catalog);
    }
    if(guestEditor){const login=btn('登录',guestLoginDialog);$('shortcutSettings').before(login);if(!sessionStorage.getItem('pe:guest-view:'+appBasePath)){sessionStorage.setItem('pe:guest-view:'+appBasePath,'1');guestLoginDialog()}}
});
