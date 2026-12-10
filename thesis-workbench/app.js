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
    if(!id||!/^\/(?:assets\/|api\/(?:state|history(?:\/item)?|annotation-order|exports(?:\/download\/[^?]+)?)(?:\?|$))/.test(path))return url;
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
function setMarkdownHTML(host,html){
    const template=document.createElement('template');template.innerHTML=html;
    for(const img of template.content.querySelectorAll('img')){
        const src=assetSource(img);
        if(src.startsWith('/assets/'))img.setAttribute('src',nativeImageURL(src));
        img.removeAttribute('srcset');
    }
    host.replaceChildren(template.content);
}
// Markdown code spans escape inline HTML. Recover protected tokens from both
// actual DOM slots and escaped text before constructing editor/reference nodes.
function inlineTokenPattern(){return /(?<!\\)\$\$([\s\S]+?)\$\$|(?<!\\)\$([^\n$]+?)\$|(?<!\\)\\\[([\s\S]+?)\\\]|(?<!\\)\\\(([\s\S]+?)\\\)|\[\[(ref|eqref|embed|endembed|cite):([^\]\n]+)\]\]/g}
function markdownSlots(host,raw,sanitizeOptions={}){
    const tokens=[];
    let prefix='wb-slot:';
    while(raw.includes(prefix))prefix+=':';
    const hold=(kind,value)=>'<span data-wb-token="'+prefix+(tokens.push({kind,value})-1)+'"></span>';
    const src=raw.replace(inlineTokenPattern(),(m,dm,im,bd,bi,k,id)=>dm!=null?hold('display',dm):im!=null?hold('math',im):bd!=null?hold('display',bd):bi!=null?hold('math',bi):hold(k,id));
    setMarkdownHTML(host,DOMPurify.sanitize(proseMarkdown.parse(src,{gfm:true,breaks:false}),{...sanitizeOptions,ADD_ATTR:['data-wb-token']}));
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
        return token?[[marker,token]]:[]
    })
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
function subfigureCaptionLine(index,value){
    const line=el('div','subfigureCaption');
    line.append(el('span','subfigureCaptionNumber','('+subfigureLetter(index)+')'));
    if(value)line.append(el('span','subfigureCaptionText',value));
    return line
}
let db, view='thesis', panes=[makePane({id:null,edit:false})], active=0, homeLayout=null, open=new Set(), targets=new Map(), numbers=new Map(), aliases=new Map(), search='', dragging=null, timer, saving=false, dirty=false, conflict=false, version=0, toastTimer, longTimer;
let undoStack=[], redoStack=[];
let syncBase=null,syncBusy=false,syncNeeded=false,syncConflict=null,syncLoading=false,workspaceChanged=false,reconnecting=false;
let syncSignalPending=false,syncRetryTimer=null,lastEditorInput=0,editorComposing=false,editorPointer=false,imageUploads=0;
const SYNC_IDLE_MS=650;
let draftDB=null,draftQueue=Promise.resolve(),draftWarning=false,draftRunning=false;
const draftPending=new Map();
const draftTab=(()=>{try{let id=sessionStorage.getItem('wb:draft-tab');if(!id){id=uid();sessionStorage.setItem('wb:draft-tab',id)}return id}catch{return uid()}})();
const paneBox=$('panes'), nav=$('nav'), dialog=$('dialog');
// The separators live beside (not inside) the scroll panes, preserving
// existing pane indices, focus and saved reading positions while dragging.
const splitLayout=$('layout'),splitSidebar=$('sidebar'),splitDesktop=matchMedia('(min-width: 761px)');
const splitKey='wb:split-widths:v1';
let splitWidths=(()=>{try{const v=JSON.parse(localStorage.getItem(splitKey)||'{}');return {nav:Number.isFinite(v?.nav)?v.nav:294,pane:Number.isFinite(v?.pane)?v.pane:.5}}catch{return {nav:294,pane:.5}}})();
const splitClamp=(v,min,max)=>Math.max(min,Math.min(max,v));
function splitNavBounds(){return [160,Math.max(160,Math.min(splitLayout.clientWidth*.5,splitLayout.clientWidth-(panes.length>1?400:240)))]}
function splitPaneBounds(){const w=paneBox.clientWidth||1,min=Math.min(180,w*.4)/w;return [min,1-min]}
function applySplitWidths(){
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
    const h=el('div','layoutSplitHandle');h.id=kind==='nav'?'navSplitHandle':'paneSplitHandle';
    h.setAttribute('role','separator');h.setAttribute('aria-orientation','vertical');h.setAttribute('aria-label',label);h.title=label;h.tabIndex=0;
    function set(value){splitWidths[kind]=splitClamp(value,...(kind==='nav'?splitNavBounds():splitPaneBounds()));applySplitWidths()}
    h.addEventListener('pointerdown',e=>{
        if(e.button!==0||!splitDesktop.matches)return;e.preventDefault();e.stopPropagation();
        const x=e.clientX,start=kind==='nav'?splitSidebar.getBoundingClientRect().width:paneBox.firstElementChild.getBoundingClientRect().width/paneBox.clientWidth;
        h.setPointerCapture(e.pointerId);document.body.classList.add('layoutSplitting');
        const move=ev=>{if(ev.pointerId!==e.pointerId)return;set(start+(ev.clientX-x)/(kind==='nav'?1:paneBox.clientWidth))};
        const end=ev=>{if(ev.pointerId!==e.pointerId)return;h.removeEventListener('pointermove',move);h.removeEventListener('pointerup',end);h.removeEventListener('pointercancel',end);h.removeEventListener('lostpointercapture',end);document.body.classList.remove('layoutSplitting');saveSplitWidths()};
        h.addEventListener('pointermove',move);for(const type of ['pointerup','pointercancel','lostpointercapture'])h.addEventListener(type,end)
    });
    h.addEventListener('keydown',e=>{
        const [min,max]=kind==='nav'?splitNavBounds():splitPaneBounds(),step=kind==='nav'?16:16/(paneBox.clientWidth||1);
        if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;e.preventDefault();e.stopPropagation();
        const value=kind==='nav'?splitSidebar.getBoundingClientRect().width:paneBox.firstElementChild.getBoundingClientRect().width/(paneBox.clientWidth||1);
        set(e.key==='Home'?min:e.key==='End'?max:value+(e.key==='ArrowLeft'?-step:step));saveSplitWidths()
    });
    h.addEventListener('dblclick',e=>{e.preventDefault();set(kind==='nav'?294:.5);saveSplitWidths()});
    splitLayout.append(h);return h
}
const navSplitHandle=makeSplitHandle('nav','调整导航栏宽度'),paneSplitHandle=makeSplitHandle('pane','调整左右页宽度');
function positionSplitHandles(){
    navSplitHandle.hidden=!splitDesktop.matches;paneSplitHandle.hidden=!splitDesktop.matches||panes.length!==2||paneBox.children.length!==2;
    if(!splitDesktop.matches)return;
    const left=splitLayout.getBoundingClientRect().left,navWidth=splitSidebar.getBoundingClientRect().width;
    navSplitHandle.style.left=(splitSidebar.getBoundingClientRect().right-left)+'px';
    const [nmin,nmax]=splitNavBounds();navSplitHandle.setAttribute('aria-valuemin',Math.round(nmin));navSplitHandle.setAttribute('aria-valuemax',Math.round(nmax));navSplitHandle.setAttribute('aria-valuenow',Math.round(navWidth));
    if(!paneSplitHandle.hidden){const first=paneBox.firstElementChild,rect=first.getBoundingClientRect(),[min,max]=splitPaneBounds();paneSplitHandle.style.left=(rect.right-left)+'px';paneSplitHandle.setAttribute('aria-valuemin',Math.round(min*100));paneSplitHandle.setAttribute('aria-valuemax',Math.round(max*100));paneSplitHandle.setAttribute('aria-valuenow',Math.round(rect.width/paneBox.clientWidth*100))}
}
let splitViewportWidth=innerWidth;
window.addEventListener('resize',()=>{if(innerWidth!==splitViewportWidth){splitViewportWidth=innerWidth;applySplitWidths()}});
splitDesktop.addEventListener('change',applySplitWidths);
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
    return [...nodes.slice(id===DOCUMENT_ROOT?0:1).map(x=>'section:'+x.id),...nodes.flatMap(x=>[
        ...objectList(x).map(o=>'object:'+x.id+':'+o.id),
        ...[...x.body.matchAll(/^\s*\[\[embed:([^\]\n]+)\]\]\s*$/gm)].map(m=>'object:'+x.id+':'+m[1])
    ])]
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
function readPosition(){
    try{return JSON.parse(localStorage.getItem(workspaceStorageKey(READING_KEY))||'null')}catch{return null}
}
function panePosition(p){return {id:p.id,reading:p.history?null:p.reading||null,reviewMode:p.history?'normal':p.version.mode,...(p.liveComparison?{liveComparison:{entry:p.liveComparison.entry}}:{})}}
function positionSnapshot(){
    return {view,active,open:[...open],panes:panes.map(savedPane),pageLocked:lockedPages(),pageFolds:pageFoldStates,liveDiff:savedLiveDiff(),...(homeLayout?{home:{active:homeLayout.active,panes:homeLayout.panes.map(savedPane),pageLocked:homeLayout.pageLocked===true}}:{})}
}
function savedPane(p){
    const state=panePosition(p);
    const h=p.history;
    if(h)state.history={entry:{id:h.entry.id,time:h.entry.time,message:h.entry.message,tag:h.entry.tag,exportTags:h.entry.exportTags},comparison:h.comparison?{entry:h.comparison.entry?{id:h.comparison.entry.id}:null}:null,reading:h.reading||null,mode:h.mode||'diff'};
    return state;
}
function livePane(p){
    return makePane({id:typeof p.id==='string'&&(p.id===DOCUMENT_ROOT||find(p.id)&&!deletedAnnotation(p.id))?p.id:null,edit:false,reading:p.reading||null});
}
async function restoreSavedHistory(p,saved){
    if(!saved?.entry?.id||!currentWorkspace?.history)return false;
    const workspace=currentWorkspace.id;
    const [past,base]=await Promise.all([historySnapshot(workspace,saved.entry.id),saved.comparison?.entry?.id?historySnapshot(workspace,saved.comparison.entry.id):null]);
    const snapshot={entry:saved.entry,doc:past},mode=saved.mode==='additions'?'additions':'diff';
    p.setVersion(saved.comparison?paneVersion(snapshot,{entry:saved.comparison.entry,doc:base||{thesis:[],blocks:[]}},mode):paneVersion('live',snapshot,mode,true));
    p.reading=saved.reading||null;
    return true;
}
async function restoreLayout(saved){
    const restored=saved.panes.slice(0,2).map(livePane);
    await Promise.all(restored.map(async(p,pi)=>{const history=saved.panes[pi]?.history;if(!history)return;
        try{if(!await restoreSavedHistory(p,history))throw new Error('History unavailable');p.id=saved.panes[pi].id||null}
        catch(e){console.warn(e);restored[pi]=livePane(saved.panes[pi]);showToast('无法恢复历史查看位置')}
    }));
    await Promise.all(restored.map(async(p,pi)=>{if(p.history)return;
        const s=saved.panes[pi],entry=s.liveComparison?.entry,mode=['normal','diff','review','additions'].includes(s.reviewMode)?s.reviewMode:'diff';
        try{if(entry?.id)p.setVersion(paneVersion('live',{entry,doc:await historySnapshot(currentWorkspace.id,entry.id)},mode));
            else if(liveDiff&&s.reviewMode!=='normal'&&!s.history)p.setVersion(paneVersion('live',{entry:liveDiff.entry,doc:liveDiff.past},s.reviewMode||liveDiff.mode));
        }catch(e){console.warn(e);p.setVersion(paneVersion());showToast('无法恢复正文 Diff 基准')}
    }));
    return {panes:restored,active:Math.max(0,Math.min(restored.length-1,Number(saved.active)||0)),pageLocked:saved.pageLocked===true&&canLockPages(restored)};
}
function defaultHomeLayout(){return {panes:[makePane({id:db.thesis.find(n=>n.id==='chap:introduction')?.id||db.thesis[0]?.id||DOCUMENT_ROOT,edit:false})],active:0}}
function replacePane(pi,id,object=null){
    const previous=panes[pi],old=paneBox.children[pi];
    if(old&&old._readingPane===previous)capturePane(old);
    panes[pi]=makePane({id,edit:false,object,...(previous?{navigationSlot:previous.navigationSlot}:{})},previous?.version||paneVersion());
}
function flushReading(){
    clearTimeout(readingTimer);
    const pending=readingPending;readingPending=null;
    if(!pending)return readingFlight;
    readingFlight=readingFlight.catch(()=>{}).then(async()=>{
        const r=await fetch(appURL('/api/reading'),{method:'POST',headers:{'Content-Type':'application/json',...documentHeaders(pending.id)},body:pending.body,keepalive:pending.body.length<16000});
        if(!r.ok)throw new Error('Reading position: HTTP '+r.status);
    }).catch(e=>{console.warn(e);if(currentWorkspace?.id===pending.id&&readingLast===pending.body)readingLast=''});
    return readingFlight;
}
function rememberPosition(){
    if(!readingReady||!db||!readingInteracted||!currentWorkspace)return;
    const body=JSON.stringify(positionSnapshot());
    try{localStorage.setItem(workspaceStorageKey(READING_KEY),body)}catch{}
    if(body===readingLast){if(!readingPending)readingInteracted=false;return}
    readingLast=body;readingPending={id:currentWorkspace.id,body};clearTimeout(readingTimer);readingTimer=setTimeout(()=>{readingInteracted=false;flushReading()},350);
}
function readingInteraction(e){if(e.target.closest?.('#panes,#nav,#sideTools,#treeTab,#blockTab,#dual'))readingInteracted=true}
for(const type of ['pointerdown','wheel','touchstart','keydown'])document.addEventListener(type,readingInteraction,{capture:true,passive:true});
function firstVisibleChapterCard(pane,inset=8){
    const top=pane.getBoundingClientRect().top+inset;
    for(const doc of pane.querySelectorAll('.visualDocument')){
        if(doc.closest('details.child:not([open])')||!doc.getClientRects().length||doc.getBoundingClientRect().bottom<=top)continue;
        const cards=[...doc.querySelector(':scope > .visualBody').children].filter(c=>c.matches('.visualCard:not([hidden])'));
        let lo=0,hi=cards.length;
        while(lo<hi){const mid=(lo+hi)>>1;if(cards[mid].getBoundingClientRect().bottom<=top)lo=mid+1;else hi=mid}
        if(cards[lo])return cards[lo]
    }
    return null
}
function capturePane(pane){
    const p=pane._readingPane;
    if(!p||!pane.isConnected||pane._readingId!==p.id||pane._restoringReading||!pane.clientHeight)return;
    if(p.history){
        const h=p.history;
        if(pane._historyReadingKey!==historyRenderKey(h))return;
        const top=pane.getBoundingClientRect().top;
        const parts=[...pane.querySelectorAll('.viewportDiffPart')];
        const part=parts.find(c=>c.getClientRects().length&&c.getBoundingClientRect().bottom>top+8);
        let anchor=null;
        if(part&&pane.scrollTop>0){
            const section=part.closest('.historyDiffSection'),rect=part.getBoundingClientRect();
            const siblings=section?[...section.querySelectorAll('.viewportDiffPart')]:parts;
            anchor={owner:section?._viewportOwner||null,sectionKey:section?._historySectionKey,index:siblings.indexOf(part),fraction:(top-rect.top)/Math.max(1,rect.height)};
        }
        h.reading={top:pane.scrollTop,anchor};
        return;
    }
    const top=pane.getBoundingClientRect().top;
    const card=firstVisibleChapterCard(pane);
    const rootTitle=p.id===DOCUMENT_ROOT&&pane.querySelector('.documentTitleHeading');
    if(rootTitle&&rootTitle.getBoundingClientRect().bottom>top+8){p.reading={top:pane.scrollTop,anchor:null};return}
    let anchor=null;
    if(card){
        const doc=card.closest('.visualDocument'),siblings=[...doc.querySelectorAll('.visualCard')];
        anchor={owner:doc._owner,index:siblings.indexOf(card),object:card.dataset.object||null,offset:card.getBoundingClientRect().top-top};
    }
    p.reading={top:pane.scrollTop,anchor,expanded:[...pane.querySelectorAll('details.child[open]')].map(d=>d.dataset.sectionId).filter(Boolean)};
}
function captureReading(){
    for(const pane of paneBox.children)capturePane(pane);
    rememberPosition();
}
function restorePane(pane,p){
    const r=p.history?p.history.reading:p.reading;
    if(!r||!pane.clientHeight)return;
    const originalTop=Number(r.top)||0;
    if(r.anchor?.owner&&!p.history){
        const doc=ensureChapterOwner(pane,r.anchor.owner,false),cards=[...doc?.querySelectorAll('.visualCard')||[]];
        if(doc?._finishChapterLoading&&!(r.anchor.object?cards.some(c=>c.dataset.object===r.anchor.object):cards[r.anchor.index]))doc._finishChapterLoading()
    }
    if(r.anchor?.owner&&p.history)pane.querySelector('.historyPageDiff')?._finishHistoryLoading?.();
    pane._restoringReading=true;
    const apply=()=>{
        if(!pane.isConnected||!pane._restoringReading)return;
        const a=r.anchor;
        if(p.history){
            const section=a?.owner?[...pane.querySelectorAll('.historyDiffSection')].find(d=>a.sectionKey?d._historySectionKey===a.sectionKey:d._viewportOwner===a.owner):pane;
            const part=a&&section?.querySelectorAll('.viewportDiffPart')[a.index];
            const rect=part?.getBoundingClientRect();
            pane.scrollTop=rect?pane.scrollTop+rect.top-pane.getBoundingClientRect().top+(Number(a.fraction)||0)*rect.height:originalTop;
            return;
        }
        const doc=a&&[...pane.querySelectorAll('.visualDocument')].find(d=>d._owner===a.owner);
        const cards=doc?[...doc.querySelectorAll('.visualCard')]:[];
        const card=a&&(a.object?cards.find(c=>c.dataset.object===a.object):cards[a.index]);
        pane.scrollTop=card?pane.scrollTop+card.getBoundingClientRect().top-pane.getBoundingClientRect().top-(Number(a.offset)||0):originalTop;
    };
    const finish=()=>{if(!pane._restoringReading)return;pane._restoringReading=false};
    const cancel=()=>finish();
    for(const type of ['wheel','touchstart','pointerdown','keydown'])pane.addEventListener(type,cancel,{once:true,passive:true});
    apply();requestAnimationFrame(()=>{apply();requestAnimationFrame(apply)});
    // Images and math fonts can change the height of preceding content.
    for(const ms of [150,400,900,1600])setTimeout(()=>{if(pane._restoringReading){apply();if(ms===1600)finish()}},ms);
}
const activeAnnotations=(doc=db)=>doc.blocks.filter(n=>!n.deletedAt);
const deletedAnnotation=id=>db.blocks.some(n=>n.id===id&&n.deletedAt);
let deletedAnnotationTargets=new Set();
function deletedTargets(doc){return new Set(doc.blocks.filter(n=>n.deletedAt).flatMap(n=>[n.id,...objectIds(n)]))}
function visibleAnnotationBody(raw,targets){return raw.replace(refPattern(),(m,k,id)=>k!=='cite'&&targets.has(id)?'':m)}
function visibleHistoryNode(n,targets){const body=visibleAnnotationBody(n.body,targets);return body===n.body?n:{...n,body}}
const trashEntries=()=>guestEditor?[]:db.blocks.filter(n=>n.deletedAt).map(n=>({id:n.id,deletedAt:n.deletedAt,nodes:[n]})).sort((a,b)=>b.deletedAt.localeCompare(a.deletedAt));
const all=()=>[...db.thesis,...db.blocks];
const find=id=>all().find(x=>x.id===id);
const spaceOf=id=>id===DOCUMENT_ROOT||db.thesis.some(n=>n.id===id)?'thesis':'blocks';
const children=(space,id)=>db[space].filter(n=>(n.parent||null)===(id||null));
const label=n=>[numbers.get(n.id)||'',spaceOf(n.id)==='blocks'?blockLabel(n.body):n.title].filter(Boolean).join(' ');
const ancestors=n=>{const a=[];let p=n;while(p&&p.parent){p=find(p.parent);if(!p||a.includes(p.id))break;a.unshift(p.id)}return a};
const descendants=(space,id)=>{let out=[];for(const n of children(space,id)){out.push(n,...descendants(space,n.id))}return out};
const flat=space=>descendants(space,null);
const objectList=n=>[...n.body.matchAll(objectPattern())].map(m=>({kind:m[1],id:m[2],flags:m[3]||'',body:m[4],owner:n.id,raw:m[0]}));
function objectIds(n){return objectList(n).flatMap(o=>[o.id,...(o.kind==='figure'?[...o.body.matchAll(figureImagePattern())].map((m,i)=>figureImageId(m[3],o.id,i)):[])])}
function occupiedObjectIds(){return new Set(all().flatMap(n=>[n.id,...objectIds(n)]))}
function sectionNumbered(n){return n.numbered??!/^(abstract|front|back)-/.test(n.id)}
function documentIndex(doc){
    const targets=new Map(),numbers=new Map(),aliases=new Map();
    const byParent={thesis:new Map(),blocks:new Map()};
    for(const space of ['thesis','blocks'])for(const n of doc[space]){
        const parent=n.parent||null,group=byParent[space];
        if(!group.has(parent))group.set(parent,[]);
        group.get(parent).push(n)
    }
    let chapter=0,counters={};
    function walk(space,parent,prefix,chap,parentNumbered=true){
        let sec=0;
        for(const n of byParent[space].get(parent||null)||[]){
            const isRoot=!parent, formal=space==='thesis'&&parentNumbered&&sectionNumbered(n);
            let number='';
            if(formal){
                if(isRoot){chapter++;number=String(chapter)}
                else {sec++;number=prefix+'.'+sec}
            }
            const objectChapter=isRoot?number:chap;
            numbers.set(n.id,number);
            if(space==='thesis')targets.set(n.id,{kind:'node',owner:n.id,id:n.id,number,title:n.title});
            for(const o of space==='thesis'?objectList(n):[]){
                const key=space+'|'+objectChapter+'|'+o.kind;
                counters[key]=(counters[key]||0)+(!o.flags.includes('unnumbered')?1:0);
                o.number=o.flags.includes('unnumbered')?'':(objectChapter?objectChapter+'.':'')+counters[key];
                o.title=o.kind==='equation'?'公式 '+o.number:o.body.split('\n')[0];
                if(!targets.has(o.id))targets.set(o.id,o);
                if(o.kind==='figure'){
                    let i=0;for(const m of o.body.matchAll(figureImagePattern())){
                        const id=figureImageId(m[3],o.id,i),letter=subfigureLetter(i++);
                        if(!targets.has(id))targets.set(id,{kind:'subfigure',id,parentId:o.id,owner:n.id,number:o.number?o.number+letter:letter,title:subfigureCaption(m[3])||'子图 '+(o.number||'')+letter});
                    }
                }
            }
            walk(space,n.id,number,objectChapter,formal);
        }
    }
    walk('thesis',null,'','');walk('blocks',null,'','');
    // Retain the original labels for export, but display one shared figure number.
    const original=doc.originalLabels||{};
    for(const [id,x] of Object.entries(original)){
        if(targets.has(id)||!x.number)continue;
        const m=String(x.number).match(/^(\d+\.\d+)([a-z])$/i);
        if(!m)continue;
        const parent=[...targets.values()].find(t=>t.kind==='figure'&&original[t.id]?.number===m[1]);
        if(parent)aliases.set(id,{...parent,id,actualId:parent.id,number:parent.number});
    }
    return {targets,numbers,aliases};
}
let reviewModelEpoch=0;
function reindex(){deletedAnnotationTargets=deletedTargets(db);reviewModelEpoch++;({targets,numbers,aliases}=documentIndex(db))}
const resolve=id=>targets.get(id)||aliases.get(id);
function referenceLabel(kind,id){
    if(kind==='cite')return '['+id+']';
    const t=resolve(id);
    if(!t)return '〔未解析：'+id+'〕';
    const value=t.number||t.title||id;
    return kind==='eqref'?'('+value+')':value
}
const texTarget=t=>!!t&&spaceOf(t.owner)==='thesis'&&!!(t.kind==='node'||t.number||db.originalLabels?.[t.id]||db.thesis.some(n=>[...n.body.matchAll(refPattern())].some(m=>['ref','eqref'].includes(m[1])&&m[2]===t.id)));
function showToast(t){$('toast').textContent=t;$('toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,3000)}
let savedStatus='加载中',replicaStatusData=null,replicaWarning='',replicaPollBusy=false,replicaShown=new Set(),replicaIssueSince=new Map(),replicaIssueDialogGeneration=null;
const accountSyncIndicator=el('button');accountSyncIndicator.id='accountSyncIndicator';accountSyncIndicator.hidden=true;
$('status').after(accountSyncIndicator);
const accountSyncLabels={synced:'已同步',waiting:'等待同步',retrying:'等待同步',applying:'同步中',syncing:'同步中',paused:'同步冲突',conflict:'同步冲突',interrupted:'同步中断',missing:'副本缺失',uninitialized:'等待初始化',error:'同步异常'};
function accountSyncText(){return accountSyncLabels[db?.syncStatus?.status]||'等待同步'}
function showAccountSyncStatus(){
    if(!publicEditor&&replicaWarning)return showReplicaIssues();
    if(!publicEditor){const d=showDialog('账户副本同步');d.append(accountSyncPanel())}
    else showNativeSaveDetails()
}
accountSyncIndicator.onclick=showAccountSyncStatus;
function status(t){savedStatus=t;renderReplicaStatus()}
function renderReplicaStatus(){
    const node=$('status'),account=!!(currentWorkspace?.native&&db?.syncStatus),value=savedStatus+(!account&&replicaWarning?' · '+replicaWarning:'');
    if(node.textContent!==value)node.textContent=value;
    node.title=db?.sourceError||(currentWorkspace?.native?'查看保存状态':'');
    const actionable=!!(!account&&replicaWarning)||!!(currentWorkspace?.native&&db);
    node.classList.toggle('replicaStatusWarning',!!(!account&&replicaWarning)||!!(currentWorkspace?.native&&db?.sourceError));node.style.cursor=actionable?'pointer':'';
    node.tabIndex=actionable?0:-1;
    if(actionable)node.setAttribute('role','button');else node.setAttribute('role','status');
    accountSyncIndicator.hidden=!account;
    if(account){
        const state=db.syncStatus.status,issue=['conflict','paused','interrupted','error','missing'].includes(state)||!!replicaWarning;
        const label=replicaWarning||accountSyncText();
        accountSyncIndicator.textContent=issue?'!':state==='synced'?'✓':state==='applying'||state==='syncing'?'↻':'◷';
        accountSyncIndicator.title=label;accountSyncIndicator.setAttribute('aria-label','副本同步：'+label);
        accountSyncIndicator.classList.toggle('statusError',issue);
    }
    refreshNativeSaveDetails();
}
function refreshNativeSaveDetails(){
    const panel=document.getElementById('nativeSaveDetails');if(!panel||!db)return;
    const reasons={opening:'正在检查历史',queued:'等待后台提交','staged-changes':'存在外部暂存变更','index-locked':'Git 索引被占用','git-operation':'Git 正在执行其他操作','detached-head':'Git HEAD 未指向分支','head-changed':'Git 版本已变化'};
    panel.children[0].textContent='浏览器：'+(reconnecting?'等待重连':dirty?(saving?'发送中':'存在未发送修改'):'已同步');
    panel.children[1].textContent='TeX 源码：'+(db.sourceError?'落盘异常':db.sourcePending?'等待落盘':'已落盘');
    panel.children[2].textContent='Git 历史：'+(db.sourcePending||db.sourceError?'最新内容尚未提交':db.historyPending==='opening'?'正在检查':db.historyPending?'尚未提交（'+(reasons[db.historyPending]||db.historyPending)+'）':'已提交');
    if(panel.children[3])panel.children[3].textContent='账户副本：'+accountSyncText()+(['paused','conflict','interrupted'].includes(db.syncStatus?.status)?' · 等待管理员处理':'');
}
function showNativeSaveDetails(){
    if(!currentWorkspace?.native||!db)return;
    const d=showDialog('保存状态'),panel=el('div');panel.id='nativeSaveDetails';
    for(let i=0;i<(db.syncStatus?4:3);i++)panel.append(el('p'));
    d.append(panel);refreshNativeSaveDetails();
}
function replicaIssues(data){
    if(!data?.enabled||!data.replica||data.replica.paused)return [];
    const labels={paused:'待处理冲突',interrupted:'同步中断',missing:'副本缺失',uninitialized:'等待初始化',error:'同步失败'};
    const issues=[];
    if(data.replica.error)issues.push({key:'service:error',name:'公网服务',label:'同步异常'});
    for(const doc of data.documents||[]){const state=data.replica.documents[doc.id];if(labels[state?.status])issues.push({key:doc.id+':'+state.status,id:doc.id,name:doc.name,label:labels[state.status],status:state.status})}
    return issues;
}
function actionableReplicaIssues(issues,now=Date.now()){
    return issues.filter(i=>['paused','interrupted'].includes(i.status)||now-(replicaIssueSince.get(i.key)??now)>=30000);
}
function showReplicaIssues(){
    const issues=actionableReplicaIssues(replicaIssues(replicaStatusData));
    if(!issues.length)return serviceSettingsDialog();
    for(const issue of issues)replicaShown.add(issue.key);
    const d=showDialog('公网同步异常');
    replicaIssueDialogGeneration=dialogPlacementVersion;
    d.append(el('p','small','文档仍可在两侧保存。请处理以下同步问题，以恢复内网与公网之间的更新。'));
    for(const issue of issues){
        const row=el('div','networkAddressRow');row.append(el('span','',issue.name+' · '+issue.label));
        row.append(btn('处理',()=>['paused','interrupted'].includes(issue.status)?reviewReplica(issue.id):serviceSettingsDialog()));d.append(row);
    }
    d.append(btn('稍后处理',()=>dialog.close()));
}
async function pollReplicaStatus(){
    if(!collaborationAvailable||publicEditor||document.hidden||replicaPollBusy)return;
    replicaPollBusy=true;
    try{
        replicaStatusData=await api('/api/settings/replica-status');
        const observed=replicaIssues(replicaStatusData),now=Date.now();
        const observedKeys=new Set(observed.map(i=>i.key));
        for(const key of replicaIssueSince.keys())if(!observedKeys.has(key))replicaIssueSince.delete(key);
        for(const issue of observed)if(!replicaIssueSince.has(issue.key))replicaIssueSince.set(issue.key,now);
        const issues=actionableReplicaIssues(observed,now),keys=new Set(issues.map(i=>i.key));
        replicaShown=new Set([...replicaShown].filter(k=>keys.has(k)));
        replicaWarning=issues.length?'公网同步异常（'+issues.length+'）':'';
        renderReplicaStatus();
        if(!issues.length&&dialog.open&&replicaIssueDialogGeneration===dialogPlacementVersion)dialog.close();
        if(issues.some(i=>!replicaShown.has(i.key))&&!dialog.open&&!document.querySelector('dialog[open]'))showReplicaIssues();
    }catch(e){/* Local save/reconnect status is independent of replica polling. */}
    finally{replicaPollBusy=false}
}
async function api(url,body,signal){
    let r;try{r=await fetch(body===undefined?appURL(url):mountedURL(url),body===undefined?{signal}:{method:'POST',headers:{'Content-Type':'application/json',...documentHeaders(/^\/api\/(?:workspaces\/|settings\/|collaboration|shortcuts|auth\/|account\/|access\/)/.test(url)?null:currentWorkspace?.id)},body:JSON.stringify(body),signal})}catch(e){throw Object.assign(e,{temporary:true})}
    let v;try{v=await r.json()}catch(e){throw Object.assign(new Error('HTTP '+r.status),{status:r.status,temporary:r.ok||[502,503,504].includes(r.status)})}
    if(!r.ok)throw Object.assign(new Error(v.error||'HTTP '+r.status),{status:r.status,detail:v,temporary:[502,503,504].includes(r.status)});return v
}
function stripAnnotationTitles(state){for(const n of state.blocks||[])delete n.title;if(Object.hasOwn(state,"trash"))state.trash=[];return state}
function snapshotContent(s){return clone({thesis:s.thesis,blocks:s.blocks,trash:[],...(s.title?{title:s.title}:{})})}
function editableSnapshot(){return snapshotContent(db)}
function durableCollaboration(){return !!(currentWorkspace?.history||publicEditor)}
// Three-way reconciliation. Stable node IDs, not whole-document last-writer-wins.
function syncEqual(a,b){
    if(a===b)return true;
    if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
    const keys=Object.keys(a);return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&syncEqual(a[k],b[k]));
}
function nodeContent(n){if(!n)return undefined;const {parent,order,level,...content}=n;return content}
function mergeAddedAnchors(base,local,remote){
    const pattern=/\[\[(?:embed|endembed):([^\]]+)\]\]/g,original=new Set([...base.matchAll(pattern)].map(m=>m[1]));
    function additions(raw){
        const ids=new Set(),gaps=new Map(),parts=[];let end=0,size=0;
        for(const m of raw.matchAll(pattern)){
            if(original.has(m[1]))continue;
            const part=raw.slice(end,m.index);parts.push(part);size+=part.length;ids.add(m[1]);
            if(!gaps.has(size))gaps.set(size,[]);gaps.get(size).push(m[0]);end=m.index+m[0].length;
        }
        parts.push(raw.slice(end));return parts.join('')===base?{ids,gaps}:null;
    }
    const a=additions(local),b=additions(remote);if(!a||!b||[...a.ids].some(id=>b.ids.has(id)))return null;
    const parts=[];let end=0;
    for(const at of [...new Set([...a.gaps.keys(),...b.gaps.keys()])].sort((x,y)=>x-y)){
        parts.push(base.slice(end,at),...(a.gaps.get(at)||[]),...(b.gaps.get(at)||[]));end=at;
    }
    return parts.join('')+base.slice(end);
}
function mergeAddedNodes(original,mine,theirs){
    const ids=new Set(original.map(n=>n.id)),layout=seq=>seq.map(n=>[n.id,n.parent||null]);
    function additions(seq){
        if(!syncEqual(layout(seq.filter(n=>ids.has(n.id))),layout(original)))return null;
        const gaps=new Map();let at=0;
        for(const n of seq){if(ids.has(n.id))at++;else{if(!gaps.has(at))gaps.set(at,[]);gaps.get(at).push(n)}}return gaps;
    }
    const a=additions(mine),b=additions(theirs);if(!a||!b)return null;
    const added=new Set([...a.values()].flat().map(n=>n.id));if([...b.values()].flat().some(n=>added.has(n.id)))return null;
    const result=[];for(let at=0;at<=original.length;at++){result.push(...(a.get(at)||[]),...(b.get(at)||[]));if(at<original.length)result.push(original[at])}return result;
}
function mergeBody(base,local,remote,resolveConflict){
    const anchors=mergeAddedAnchors(base,local,remote);if(anchors!==null)return anchors;
    // Paragraphs and explicit equation/figure/table blocks are indivisible units.
    // Preserve the exact original Markdown including blank lines.
    if(!window.Diff?.diffArrays)return null;
    function chunks(raw){const out=[];let end=0;const prose=s=>{if(s)out.push(...s.split(/(\n[ \t]*\n+)/).filter(Boolean))};for(const m of raw.matchAll(objectPattern())){prose(raw.slice(end,m.index));out.push(m[0]);end=m.index+m[0].length}prose(raw.slice(end));return out}
    const original=chunks(base);
    function edits(raw){let at=0,change=null;const result=[],parts=Diff.diffArrays(original,chunks(raw),{timeout:250});if(!parts)return null;for(const part of parts){if(!part.added&&!part.removed){if(change){result.push(change);change=null}at+=part.count;continue}if(!change)change={start:at,end:at,values:[]};if(part.removed){at+=part.count;change.end=at}else change.values.push(...part.value)}if(change)result.push(change);return result}
    const a=edits(local),b=edits(remote);if(!a||!b)return null;
    const overlaps=(x,y)=>x.start===y.start||Math.max(x.start,y.start)<Math.min(x.end,y.end)||(x.start===x.end&&x.start>=y.start&&x.start<=y.end)||(y.start===y.end&&y.start>=x.start&&y.start<=x.end);
    const remaining=[...a.map(h=>({...h,side:'local'})),...b.map(h=>({...h,side:'remote'}))],combined=[];
    while(remaining.length){
        const group=[remaining.shift()];for(let i=0;i<group.length;i++)for(let j=remaining.length-1;j>=0;j--)if(group[i].side!==remaining[j].side&&overlaps(group[i],remaining[j]))group.push(...remaining.splice(j,1));
        const start=Math.min(...group.map(h=>h.start)),end=Math.max(...group.map(h=>h.end)),left=group.filter(h=>h.side==='local'),right=group.filter(h=>h.side==='remote');
        if(!left.length||!right.length){combined.push(...group);continue}
        const apply=edits=>{const value=original.slice(start,end);for(const h of edits.sort((x,y)=>y.start-x.start))value.splice(h.start-start,h.end-h.start,...h.values);return value.join('')};
        const l=apply(left),r=apply(right);if(l!==r&&!resolveConflict)return null;
        combined.push({start,end,values:[l===r?l:resolveConflict(start,end,l,r)]});
    }
    const result=[...original];for(const h of combined.sort((x,y)=>y.start-x.start))result.splice(h.start,h.end-h.start,...h.values);return result.join('');
}
function mergeSnapshots(base,local,remote,choices={}){
    [base,local,remote]=[base,local,remote].map(s=>stripAnnotationTitles(clone(s)));
    if(syncEqual(local,remote)||syncEqual(base,local))return {state:remote,conflicts:[]};
    if(syncEqual(base,remote))return {state:local,conflicts:[]};
    const conflicts=[];
    function choose(key,label,a,b){if(!choices[key])conflicts.push({key,label,local:a,remote:b});return choices[key]==='remote'?b:a}
    function select(key,label,o,a,b){if(syncEqual(a,b)||syncEqual(b,o))return a;if(syncEqual(a,o))return b;return choose(key,label,a,b)}
    const result={};
    const title=select('document:title','文档标题',base.title,local.title,remote.title);if(title)result.title=title;
    for(const space of ['thesis','blocks']){
        const original=base[space],mine=local[space],theirs=remote[space],maps=[original,mine,theirs].map(list=>new Map(list.map(n=>[n.id,n]))),[om,lm,rm]=maps;
        const layout=list=>list.map(n=>[n.id,n.parent||null]);
        const ol=layout(original),ll=layout(mine),rl=layout(theirs);
        const deleteEdit=original.some(n=>(!lm.has(n.id)&&rm.has(n.id)&&!syncEqual(nodeContent(n),nodeContent(rm.get(n.id))))||(!rm.has(n.id)&&lm.has(n.id)&&!syncEqual(nodeContent(n),nodeContent(lm.get(n.id)))));
        const additions=space==='blocks'&&!deleteEdit?mergeAddedNodes(original,mine,theirs):null;
        const structureConflict=deleteEdit||(!additions&&!syncEqual(ol,ll)&&!syncEqual(ol,rl)&&!syncEqual(ll,rl));
        const key='structure:'+space;
        if(structureConflict&&!choices[key])conflicts.push({key,label:(space==='thesis'?'文档树':'批注')+'：目录结构或删除冲突',local:mine,remote:theirs});
        const selected=structureConflict?(choices[key]==='remote'?theirs:mine):syncEqual(ol,ll)?theirs:syncEqual(ol,rl)||syncEqual(ll,rl)?mine:additions||mine;
        result[space]=selected.map((n,i)=>{
            const o=om.get(n.id),a=lm.get(n.id),b=rm.get(n.id);let value;
            if(!a||!b)value=nodeContent(n);
            else if(!o)value=select(space+':'+n.id,(space==='blocks'?blockLabel(n.body):n.title)||n.id,undefined,nodeContent(a),nodeContent(b));
            else{
                const ac=nodeContent(a),bc=nodeContent(b),oc=nodeContent(o);
                if(syncEqual(ac,bc)||syncEqual(bc,oc))value=ac;
                else if(syncEqual(ac,oc))value=bc;
                else{
                    // Independently edited fields and nonoverlapping body objects can merge.
                    value={};for(const field of new Set([...Object.keys(oc),...Object.keys(ac),...Object.keys(bc)])){
                        const x=oc[field],y=ac[field],z=bc[field];let v;
                        if(field==='body'&&!syncEqual(x,y)&&!syncEqual(x,z)&&!syncEqual(y,z)){
                            const merged=mergeBody(x,y,z,(start,end,l,r)=>choose(space+':'+n.id+':body:'+start+':'+end,((space==='blocks'?blockLabel(n.body):n.title)||n.id)+'：正文对象',l,r));v=merged===null?choose(space+':'+n.id+':body',((space==='blocks'?blockLabel(n.body):n.title)||n.id)+'：正文',y,z):merged;
                        }else v=select(space+':'+n.id+':'+field,((space==='blocks'?blockLabel(n.body):n.title)||n.id)+'：'+field,x,y,z);
                        if(v!==undefined)value[field]=v;
                    }
                }
            }
            return {...value,parent:n.parent||null,order:i,level:n.level};
        });
    }
    result.trash=[];
    // Moving an explicitly identified object can appear as a deletion plus
    // insertion in a textual diff. Never introduce duplicate stable IDs.
    function identityCounts(s){const counts=new Map(),add=id=>counts.set(id,(counts.get(id)||0)+1);for(const n of [...s.thesis,...s.blocks]){add(n.id);for(const m of n.body.matchAll(objectPattern()))add(m[2]);for(const m of n.body.matchAll(/wb-id:([^\s"]+)/g))add(m[1])}return counts}
    const originalCounts=[base,local,remote].map(identityCounts);
    if([...identityCounts(result)].some(([id,count])=>count>Math.max(1,...originalCounts.map(m=>m.get(id)||0)))){
        const k='identity-transaction';if(!choices[k])return {state:local,conflicts:[{key:k,label:'对象移动或复制冲突（避免重复 ID）',local,remote}]};
        return {state:choices[k]==='remote'?remote:local,conflicts:[]};
    }
    return {state:result,conflicts};
}
function draftKey(){return accountStoragePrefix+(currentWorkspace?.id||'directory')+':'+draftTab}
function openDraftDB(){
    if(!draftDB)draftDB=new Promise((resolve,reject)=>{const r=indexedDB.open('PaperEditer-drafts',1);r.onupgradeneeded=()=>r.result.createObjectStore('drafts');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});
    return draftDB;
}
async function draftAccess(key,value,read=false){const store=await openDraftDB();return new Promise((resolve,reject)=>{const tx=store.transaction('drafts',read?'readonly':'readwrite'),s=tx.objectStore('drafts');const r=read?s.get(key):value?s.put(value,key):s.delete(key);tx.oncomplete=()=>resolve(r.result);tx.onerror=tx.onabort=()=>reject(tx.error||r.error)})}
function persistDraft(){
    if(!db||!syncBase)return;
    const key=draftKey(),value=dirty?{base:syncBase,local:editableSnapshot(),revision:db.revision,clipboardAssets:db.clipboardAssets||{}}:null;
    draftPending.set(key,value);if(draftRunning)return;draftRunning=true;
    draftQueue=(async()=>{while(draftPending.size){const [key,value]=draftPending.entries().next().value;draftPending.delete(key);try{await draftAccess(key,value)}catch(e){console.warn(e);if(!draftWarning){draftWarning=true;showToast('浏览器无法保存本地草稿，请不要关闭页面。')}}}})().finally(()=>{draftRunning=false});
}
function refreshNativeImages(versions){
    if(versions==null||JSON.stringify(versions)===JSON.stringify(db?.assetVersion))return;
    db.assetVersion=versions;
    for(const img of document.querySelectorAll('img[src*="/assets/"]')){
        const url=new URL(img.src,window.location.href);
        if(url.searchParams.has('history'))continue;
        const next=nativeImageURL(assetSource(img));
        if(next!==url.pathname+url.search)img.src=next;
    }
}
function syncStatus(){status(workspaceChanged?'工作区已切换 · 请刷新':conflict?'保存冲突 · 点击刷新处理':reconnecting?(dirty?'等待重连 · 草稿保留':'等待重连'):dirty?(currentWorkspace?.native?'待发送':'待保存'):db?.syncStatus?(db.sourceError?'保存失败 · 内存保留':db.sourcePending?'保存中':'已保存'):db?.collaborationBranch?'已保存 · 独立版本':currentWorkspace?.native?(db?.sourceError?'落盘异常 · 内存保留':db?.sourcePending?'已接收':'\u5df2\u4fdd\u5b58'):'已同步')}
function waitForReconnect(){reconnecting=true;syncNeeded=true;persistDraft();syncStatus()}
function applySynced(remote,merged,preserveEditor=false){
    const before=editableSnapshot();syncBase=clone({thesis:remote.thesis,blocks:remote.blocks,trash:[],...(remote.title?{title:remote.title}:{})});
    const local=clone(merged),redraw=!syncEqual(before,local);
    const caret=redraw&&!preserveEditor?captureSyncCaret():null;
    if(redraw&&preserveEditor){for(const space of ['thesis','blocks'])for(let i=0;i<db[space].length;i++){const n=db[space][i],next=local[space][i];if(!syncEqual(n,next)){for(const k of Object.keys(n))if(!Object.hasOwn(next,k))delete n[k];Object.assign(n,next)}}db.trash=local.trash}
    else if(redraw){Object.assign(db,local);if(!local.title)delete db.title;updateDocumentIdentity()}
    Object.assign(db,{revision:remote.revision,originalLabels:remote.originalLabels,importReport:remote.importReport,paragraphs:remote.paragraphs,annotationAuthors:remote.annotationAuthors||{},collaborationBranch:!!remote.collaborationBranch,historyPending:remote.historyPending||null,sourcePending:!!remote.sourcePending,sourceError:remote.sourceError||null,syncStatus:remote.syncStatus||null});
    acceptAssetPaths(remote.assetPaths);
    dirty=!syncEqual(local,syncBase);conflict=false;syncConflict=null;syncNeeded=false;version++;
    if(redraw){undoStack=[];redoStack=[];panes.forEach(p=>{if(!p.history&&p.id&&p.id!==DOCUMENT_ROOT&&(!find(p.id)||deletedAnnotation(p.id)))p.id=null});reindex();renderNav();if(preserveEditor){refreshObjectLabels();refreshObjectAnnotations();refreshFreeNotes();refreshAnnotationLists()}else{renderPanes();restoreSyncCaret(caret)}}
    if(!redraw&&view==='blocks')refreshAnnotationLists();
    if(redraw&&preserveEditor)refreshHistoryDiff();if(redraw)reviewDocumentChanged('remote');persistDraft();syncStatus();if(dirty){clearTimeout(timer);timer=setTimeout(save,100)}
}
async function mergePlan(base,local,remote,choices={}){
    if(!durableCollaboration()||syncEqual(local,remote)||syncEqual(base,local)||syncEqual(base,remote))return mergeSnapshots(base,local,remote,choices);
    return api('/api/merge',{base,local,remote,choices});
}
async function reconcile(remote,base=syncBase,local=editableSnapshot(),respectFocus=false){
    const remoteData={thesis:remote.thesis,blocks:remote.blocks,trash:[],...(remote.title?{title:remote.title}:{})},at=version,workspace=currentWorkspace?.id;
    // Preserve the actual submission before experimental reconciliation.
    // A same-account conflict is still reviewed by that account.
    if(durableCollaboration()&&!syncEqual(base,local)){
        const snapshot={...local,revision:db.revision,clipboardAssets:{...db.clipboardAssets}};
        try{
            const r=await api('/api/save',{...snapshot,title:snapshot.title??null,collaborationProtocol:1});
            if(workspace!==currentWorkspace?.id)return;
            acceptSaveResult(r,snapshot,at);
            return;
        }catch(e){
            if(e.status!==409)throw e;
            if(at!==version){syncNeeded=true;return}
            if(e.detail?.recoveryCase||e.detail?.missingBase){
                conflict=true;dirty=true;syncConflict={remote,base,local,missingBase:!!e.detail?.missingBase};persistDraft();syncStatus();
                return;
            }
        }
    }
    const m=await mergePlan(base,local,remoteData);
    if(workspace!==currentWorkspace?.id)return;
    if(at!==version){syncNeeded=true;status('有新版本 · 等待同步');return}
    if(m.conflicts.length){conflict=true;dirty=true;syncConflict={remote,base,local};persistDraft();syncStatus();showToast('检测到并发冲突，草稿已保留。点击刷新处理。');return}
    const preserve=respectFocus&&syncCanPreserve(local,m.state);
    if(respectFocus&&!preserve&&!syncCanApply()){syncNeeded=true;status('有新版本 · 结束输入后同步');scheduleSyncRetry();return}
    applySynced(remote,m.state,preserve);
}
function downloadSyncDraft(name,data){const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'})),a=el('a');a.href=url;a.download=name+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}
function conflictVersionText(value){return typeof value==='string'?value:JSON.stringify(value,null,2)??'（不存在）'}
function conflictDiff(c,bundle=false,source=false){
    const local=conflictVersionText(c.local),remote=conflictVersionText(c.remote);
    const textOnly=typeof c.local==='string'&&typeof c.remote==='string';
    // Compare server -> local. Character-level changes are useful for Chinese
    // prose and TeX; structured values and large conflicts use line changes.
    let changes=null;
    try{if(Math.max(local.length,remote.length)<=200000){
        const compare=textOnly&&Math.max(local.length,remote.length)<=12000?window.Diff?.diffChars:window.Diff?.diffLines;
        changes=compare?.(remote,local,{timeout:200})
    }}catch{}
    const grid=el('div','conflictDiffGrid'),views={};
    for(const [side,title] of source?[['local','服务端内存版本'],['remote','磁盘 TeX 版本']]:bundle?[['local','当前版本'],['remote','导入版本']]:[['local','本地版本'],['remote','服务器版本']]){
        const panel=el('div','conflictDiffPanel'),pre=el('pre','conflictDiffText');
        pre.setAttribute('aria-label',title+'内容');pre.tabIndex=0;
        panel.append(el('h4','',title),pre);views[side]={panel,pre};grid.append(panel);
    }
    if(bundle){
        // Both independently edited versions are NEW relative to the same
        // historical base. Never imply the imported side is older.
        const original=conflictVersionText(c.base);
        for(const [side,value] of [['local',local],['remote',remote]]){
            const compare=typeof c.base==='string'&&typeof c[side]==='string'&&Math.max(original.length,value.length)<=12000?window.Diff?.diffChars:window.Diff?.diffLines;
            const parts=Math.max(original.length,value.length)<=200000?compare?.(original,value,{timeout:200}):null;
            if(parts)for(const p of parts)views[side].pre.append(el('span',p.added?'conflictAdded':p.removed?'conflictRemoved':'',p.value));
            else views[side].pre.textContent=value
        }
    }else if(changes){
        for(const part of changes){
            if(!part.removed)views.local.pre.append(el('span',part.added?'conflictAdded':'',part.value));
            if(!part.added)views.remote.pre.append(el('span',part.removed?'conflictRemoved':'',part.value))
        }
    }else{views.local.pre.textContent=local;views.remote.pre.textContent=remote}
    for(const [side,value] of [['local',local],['remote',remote]])if(value==='')views[side].pre.append(el('span','conflictEmpty','（空内容）'));
    return {grid,views,highlighted:!!changes}
}
async function saveNativeMemorySnapshot(button,result){
    if(!currentWorkspace?.native||button.disabled)return;
    button.disabled=true;
    result.textContent='正在保存服务端内存快照…';
    try{
        const saved=await api('/api/native-memory-snapshot',{});
        const url=URL.createObjectURL(new Blob([saved.snapshotJson],{type:'application/json'}));
        const a=el('a');a.href=url;a.download=saved.filename;a.click();
        setTimeout(()=>URL.revokeObjectURL(url),60000);
        if(saved.backupError){
            result.textContent='已发起 JSON 下载；服务器本地备份失败：'+saved.backupError;
        }else{
            result.textContent='已发起 JSON 下载；服务器备份：'+saved.path;
        }
        showToast('请查看浏览器下载进度');
    }catch(e){result.textContent=e.message}
    finally{button.disabled=false}
}
function nativeMemoryBackupControl(){
    const box=el('div',''),result=el('p','small');
    const button=btn('下载内存快照 (JSON)',()=>saveNativeMemorySnapshot(button,result));
    box.append(button,result);
    return box;
}
async function showNativeSourceReview(){
    if(!currentWorkspace?.native||!await flushDocument())return;
    const workspace=currentWorkspace.id,at=version;
    const d=showDialog('处理 TeX 落盘异常');
    d.append(el('p','small','服务端内存与磁盘源码均已保留。逐项选择冲突内容，其他不冲突的修改会自动合并。'));
    const fields=el('div'),choices={};let token=null,generation=0;
    const done=btn('确认合并并落盘',async()=>{
        if(done.disabled||workspace!==currentWorkspace?.id||at!==version||dirty||saving){showToast('文档已变化，请重新打开冲突处理');return}
        done.disabled=true;
        try{
            await api('/api/native-source-review',{token,choices,apply:true});
            if(!fields.isConnected)return;
            dialog.close();await syncNow(true);
        }catch(e){fields.replaceChildren(el('p','muted',e.message),btn('重新检查',()=>showNativeSourceReview()))}
    });
    d.append(nativeMemoryBackupControl(),fields,done);
    async function draw(){
        const request=++generation;done.disabled=true;
        fields.replaceChildren(el('p','small','检查磁盘与内存版本…'));
        let plan;
        try{plan=await api('/api/native-source-review',{token,choices})}
        catch(e){if(fields.isConnected)fields.replaceChildren(el('p','muted',e.message),btn('重新检查',()=>showNativeSourceReview()));return}
        if(request!==generation||!fields.isConnected||workspace!==currentWorkspace?.id)return;
        token=plan.token;fields.replaceChildren();
        for(const c of plan.conflicts){
            const row=el('section','conflictItem');row.append(el('h3','',c.label));
            const {grid,views}=conflictDiff(c,false,true);
            for(const [side,title] of [['local','内存版本'],['remote','磁盘版本']])views[side].panel.append(btn('采用'+title,()=>{choices[c.key]=side;draw()}));
            row.append(grid);fields.append(row);
        }
        if(!plan.conflicts.length)fields.append(el('p','',plan.pending?'已无未解决冲突，确认后落盘。':'当前没有待落盘修改。'));
        done.disabled=!plan.pending||!!plan.conflicts.length;
    }
    draw();
}
function showSyncConflict(){
    if(!syncConflict)return;
    const {remote,base}=syncConflict,local=editableSnapshot(),server={thesis:remote.thesis,blocks:remote.blocks,trash:[],...(remote.title?{title:remote.title}:{})},choices={};
    const d=showDialog('处理并发修改');d.append(el('p','small','双方草稿均保留。选择每个冲突项的版本，其他不冲突的修改会自动合并。目录或回收站冲突以完整操作为单位。'));
    const legend=el('p','conflictLegend');legend.append(el('span','conflictAdded','绿色：本地新增或修改'),el('span','conflictRemoved','红色：服务器独有或被本地替换'),el('span','small','对比方向：服务器 → 本地'));d.append(legend);
    const backups=el('div','');backups.append(btn('导出本地草稿',()=>downloadSyncDraft('local-draft',{base,local,revision:db.revision,clipboardAssets:db.clipboardAssets||{}})),btn('导出服务器版本',()=>downloadSyncDraft('server-draft',server)));d.append(backups);
    if(syncConflict.missingBase){
        d.append(el('p','muted','\u670d\u52a1\u5668\u7f3a\u5c11\u8349\u7a3f\u57fa\u7ebf\uff0c\u5df2\u4fdd\u7559\u8349\u7a3f\u3002\u8bf7\u5bfc\u51fa\u8349\u7a3f\u4ea4\u7531\u7ba1\u7406\u5458\u6062\u590d\uff0c\u4e0d\u4f1a\u731c\u6d4b\u5408\u5e76\u3002'));
        return;
    }
    const fields=el('div');d.append(fields);let plan=null,generation=0;
    const done=btn('确认合并并保存',()=>{if(!plan||plan.conflicts.length)return;dialog.close();applySynced(remote,plan.state)});d.append(done);
    async function draw(){
        const token=++generation;done.disabled=true;fields.replaceChildren(el('p','small','计算合并差异…'));
        let m;try{m=await mergePlan(base,local,server,choices)}catch(e){if(fields.isConnected)fields.replaceChildren(el('p','muted',e.message),btn('重试',draw));return}
        if(token!==generation||!fields.isConnected||!dialog.open)return;plan=m;fields.replaceChildren();
        for(const c of m.conflicts){
            const row=el('section','conflictItem');row.append(el('h3','',c.label));
            const {grid,views,highlighted}=conflictDiff(c);
            if(!highlighted)row.append(el('p','small muted','差异过大或计算超时，以下显示双方完整原文（未高亮）。'));
            for(const [side,title] of [['local','本地版本'],['remote','服务器版本']])views[side].panel.append(btn('采用'+title,()=>{choices[c.key]=side;draw()}));
            row.append(grid);fields.append(row)
        }
        done.disabled=!!m.conflicts.length;if(!m.conflicts.length)fields.append(el('p','','已选择全部冲突项。确认后保存。'))
    }draw();
}
function captureSyncCaret(){
    const focus=document.activeElement,area=focus?.closest('.richText'),doc=focus?.closest('.visualDocument'),pane=focus?.closest('.pane'),card=focus?.closest('.visualCard');
    if(!doc||!pane||!card)return null;
    const index=[...doc.querySelectorAll('.visualCard')].indexOf(card),paragraph=card.dataset.paragraphIndex;
    const info={owner:doc._owner,pane:[...paneBox.children].indexOf(pane),index,raw:card._part?.raw,id:card.dataset.object,paragraphId:db.paragraphs?.[doc._owner]?.[paragraph]?.id};
    if(focus.matches('math-field'))return {...info,math:true,selection:focus.selection};
    const s=getSelection();if(!area||!s?.rangeCount||!s.isCollapsed||!area.contains(s.anchorNode))return null;
    const r=document.createRange();r.selectNodeContents(area);r.setEnd(s.anchorNode,s.anchorOffset);
    return {...info,offset:r.toString().length,areaIndex:[...card.querySelectorAll('.richText')].indexOf(area)};
}
function restoreSyncCaret(info){
    if(!info)return;
    const doc=ensureChapterOwner(paneBox.children[info.pane],info.owner);
    if(!doc)return;
    const cards=[...doc.querySelectorAll('.visualCard')];let card;
    if(info.id)card=cards.find(c=>c.dataset.object===info.id);
    else if(info.paragraphId){const i=db.paragraphs?.[info.owner]?.findIndex(p=>p.id===info.paragraphId);if(i>=0)card=cards.find(c=>c.dataset.paragraphIndex===String(i))}
    else{const matching=cards.filter(c=>c._part?.raw===info.raw);card=matching.length===1?matching[0]:cards[info.index]?._part?.raw===info.raw?cards[info.index]:null}
    if(!card)return;
    if(info.math){const field=card.querySelector('math-field');if(field){activateFormulaEditor(field);focusEditorControl(field,{preventScroll:true});try{field.selection=info.selection}catch{}}return}
    const area=card.querySelectorAll('.richText')[info.areaIndex];if(!area||!canEditControl(area))return;
    const walker=document.createTreeWalker(area,NodeFilter.SHOW_TEXT);let n,left=info.offset,r=document.createRange();
    while(n=walker.nextNode()){if(left<=n.length){r.setStart(n,left);r.collapse(true);break}left-=n.length}
    if(!n){r.selectNodeContents(area);r.collapse(false)}
    focusEditorControl(area,{preventScroll:true});const s=getSelection();s.removeAllRanges();s.addRange(r);
}
function syncCanApply(){
    if(dialog.open||dragging||!$('menu').hidden||imageUploads||editorComposing||editorPointer||touchRangeDragging()||mobileRangeGesture(document))return false;
    const focus=document.activeElement;
    if(!focus?.closest('.richText,.editableTitle,math-field,textarea')||!canEditControl(focus))return true;
    const s=getSelection();if(s&&!s.isCollapsed&&focus.contains(s.anchorNode))return false;
    return Date.now()-lastEditorInput>=SYNC_IDLE_MS;
}
function syncCanPreserve(local,merged){
    if(syncEqual(local,merged))return true;
    if(dialog.open||dragging||!$('menu').hidden||imageUploads||touchRangeDragging())return false;
    // Keep the live editor DOM and node references intact for changes in
    // unrelated, non-rendered chapters. Structural/knowledge changes may
    // affect visible references and are deferred until the editor loses focus.
    if(local.title!==merged.title||!syncEqual(local.blocks,merged.blocks)||!syncEqual(local.trash,merged.trash))return false;
    const visible=new Set([...paneBox.querySelectorAll('.visualDocument')].map(d=>d._owner));
    for(const p of panes){if(!p.history&&p.id){if(p.id===DOCUMENT_ROOT){for(const n of db.thesis)visible.add(n.id)}else{visible.add(p.id);for(const n of descendants(spaceOf(p.id),p.id))visible.add(n.id)}}}
    if(local.thesis.length!==merged.thesis.length)return false;
    return local.thesis.every((n,i)=>{const next=merged.thesis[i];return n.id===next.id&&n.parent===next.parent&&n.order===next.order&&n.level===next.level&&(!visible.has(n.id)||syncEqual(n,next))});
}
function scheduleSyncRetry(delay=SYNC_IDLE_MS){clearTimeout(syncRetryTimer);syncRetryTimer=setTimeout(()=>{if(syncNeeded||syncSignalPending)syncNow()},delay)}
function signalSync(){syncSignalPending=true;syncNow()}
async function syncNow(force=false){
    if(!db||!syncBase||syncLoading||syncBusy||saving||conflict||workspaceChanged||document.hidden&&!force)return;
    syncBusy=true;syncSignalPending=false;const workspace=currentWorkspace?.id;
    try{
        const r=await api('/api/state?since='+encodeURIComponent(db.revision)+'&workspace='+encodeURIComponent(workspace||'directory'));
        if(syncLoading||workspace!==currentWorkspace?.id)return;
        if(r.workspace?.id!==workspace){workspaceChanged=true;persistDraft();syncStatus();return}
        const wasReconnecting=reconnecting;reconnecting=false;
        refreshNativeImages(r.assetVersion);
        if(r.unchanged||r.revision===db.revision){db.collaborationBranch=!!r.collaborationBranch;db.historyPending=r.historyPending||null;db.sourcePending=!!r.sourcePending;db.sourceError=r.sourceError||null;db.syncStatus=r.syncStatus||null;syncNeeded=false;syncStatus();if(!dirty)await adoptReview(r.reviewState);if(reviewWritePending&&!dirty)flushReviewWrite();return}
        await reconcile(r,syncBase,editableSnapshot(),!force);
        if(!dirty&&db.revision===r.revision)await adoptReview(r.reviewState);
    }catch(e){if(e.temporary){waitForReconnect();return}if(e.status>=500)status('文档异常 · 草稿保留');if(force)showToast(e.message);else console.warn(e)}
    finally{syncBusy=false;if(syncSignalPending&&!conflict&&!workspaceChanged)scheduleSyncRetry(0);else if(dirty&&!conflict&&!workspaceChanged&&!syncNeeded){clearTimeout(timer);timer=setTimeout(save,100)}}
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
    if(e.target.closest?.('#bundleImportDialog')||document.querySelector('#bundleImportDialog[open]:not(.bundleModeless)'))return;
    if(e.isComposing||e.keyCode===229)return;
    if(e.ctrlKey||e.metaKey||e.altKey||['Enter','Tab','Escape','Home','End','PageUp','PageDown'].includes(e.key)||e.key.startsWith('Arrow'))endTypingUndo()
},true);
function undoOrigin(owner=null){
    const focus=document.activeElement,doc=focus?.closest('.visualDocument');
    return {owner:owner||doc?._owner||focus?.closest('.annotationRow')?.dataset.noteId||focus?.closest('[data-bind-object]')?.dataset.bindObject||null,pane:active,view,overview:view==='blocks'&&!panes[active]?.id}
}
function checkpoint(edit=null,owner=null,kind=null){if(annotationEditBefore&&annotationEditCheckpointed)return;const annotationOnly=kind==='annotation'||!!owner&&db.blocks.some(n=>n.id===owner);pushEditHistory(undoStack,()=>({...annotationEditBefore||reviewUndoSnapshot(),undoOrigin:undoOrigin(owner),annotationOnly}),annotationEditBefore?null:edit,30);if(annotationEditBefore)annotationEditCheckpointed=true;redoStack=[]}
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
function change(structural=false,localTextDoc=null,annotationVisibility=false){dirty=true;version++;reindex();if(annotationVisibility)refreshSoftAnnotationTokens();reviewDocumentChanged('local',localTextDoc);syncStatus();persistDraft();if(currentWorkspace?.native){if(!timer&&!saving)timer=setTimeout(()=>{timer=null;save()},150)}else{clearTimeout(timer);timer=setTimeout(save,850)}if(structural){renderNav();renderPanes()}else{if(view==='thesis'&&search.trim())renderNav();refreshObjectLabels();refreshObjectAnnotations();refreshFreeNotes();refreshAnnotationLists();refreshHistoryDiff()}scheduleToolbarUpdate()}
function acceptSaveResult(r,snapshot,v){
    if(r.savedState&&v===version){
        const merged=snapshotContent(r.savedState),local=snapshotContent(snapshot);
        const preserve=syncCanPreserve(local,merged);
        if(preserve||syncCanApply()){
            applySynced(r.savedState,merged,preserve);
            return;
        }
    }
    acceptAssetPaths(r.assetPaths);
    db.collaborationBranch=!!r.collaborationBranch;
    db.historyPending=r.historyPending||null;db.sourcePending=!!r.sourcePending;db.sourceError=r.sourceError||null;db.syncStatus=r.syncStatus||db.syncStatus||null;
    db.revision=r.savedState?r.submittedRevision:r.revision;
    const paragraphs=r.savedState?r.submittedParagraphs:r.paragraphs;
    if(paragraphs)db.paragraphs=paragraphs;
    if(r.annotationAuthors)db.annotationAuthors=r.annotationAuthors;
    syncBase=snapshotContent(snapshot);
    if(view==='blocks'||r.annotationAuthors)refreshAnnotationLists();
    dirty=v!==version;
    if(r.savedState&&db.revision!==r.revision){syncNeeded=true;scheduleSyncRetry()}
    persistDraft();
    if(!currentWorkspace?.native&&!dirty&&!db.collaborationBranch&&!syncNeeded)status('\u5df2\u4fdd\u5b58');else syncStatus();
}
async function save(){
    clearTimeout(timer);timer=null;
    if(!dirty||saving||conflict||workspaceChanged||syncLoading||syncBusy)return;
    if(syncNeeded){await syncNow();return}
    saving=true;const v=version, snapshot={...editableSnapshot(),revision:db.revision,clipboardAssets:{...db.clipboardAssets}};
    status(currentWorkspace?.native?'发送中':'保存中');
    try{
        const r=await api('/api/save',{...snapshot,title:snapshot.title??null,collaborationProtocol:1});
        acceptSaveResult(r,snapshot,v);
    }catch(e){if(e.temporary){waitForReconnect()}else if(e.status===409){syncNeeded=true;status('等待同步 · 请结束当前输入');persistDraft()}else{status('保存失败 · 草稿保留');showToast(e.message);console.warn(e)}}
    finally{saving=false;if(!dirty&&reviewWritePending)flushReviewWrite();if(reconnecting)return;if(syncNeeded||syncSignalPending)syncNow();else if(dirty&&!conflict&&v!==version){clearTimeout(timer);timer=setTimeout(save,currentWorkspace?.native?150:850)}}
}
let markingVersion=false;
function updateHistoryControls(){
    const enabled=!guestEditor&&!!currentWorkspace?.history&&!!db;
    $('saveVersion').hidden=!enabled;$('historyButton').hidden=!enabled;
    document.body.classList.toggle('historyEnabled',enabled);
}
async function flushDocument(){
    if(dialog._commitNote)closeWorkbenchDialog();
    if(!db||workspaceChanged)return false;
    for(let i=0;i<5;i++){
        while(saving||syncBusy)await new Promise(r=>setTimeout(r,40));
        if(conflict){showSyncConflict();return false}
        if(workspaceChanged)return false;
        if(syncNeeded)await syncNow(true);
        else if(dirty)await save();
        else return true;
        if(reconnecting)return false;
    }
    if(conflict)showSyncConflict();else if(dirty)showToast('请先完成当前修改的保存');
    return !dirty&&!conflict&&!workspaceChanged;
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
function historyMarkdown(raw,host){
    if(!raw?.trim())return;
    const fragment=el('div','historicalMarkdown');
    for(const [marker,t] of markdownSlots(fragment,raw,{FORBID_TAGS:['input','textarea','button','select','form'],FORBID_ATTR:['contenteditable','autofocus','tabindex']})){
        if(t.kind==='math'||t.kind==='display'){const span=el(t.kind==='display'?'div':'span','historicalMath');span.dataset.tex=t.value;math(span,t.value,t.kind==='display');marker.replaceWith(span)}
        else if(t.kind==='embed')marker.replaceWith(historicalAnnotation(t.value));
        else if(t.kind==='endembed'){const end=el('span','historicalAnnotationEnd');end.hidden=true;end.dataset.noteId=t.value;marker.replaceWith(end)}
        else marker.replaceWith(el('span','historicalRef'+(t.kind==='cite'?' citationRef':''),t.kind==='cite'?'['+t.value+']':'〔'+t.value+'〕'));
    }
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
function historyDestination(){
    if(paneTargetVersion(panes[active])!=='live')return active;
    const historical=panes.findIndex(p=>paneTargetVersion(p)!=='live');
    if(historical>=0)return historical;
    return panes.length===1?1:1-active;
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
    if(dialog.open)dialog.close();$('menu').hidden=true;mobileClose();active=pi;renderNav();renderPanes(true);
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
                const before=old?.querySelector('.subfigureCaptionText')?.textContent||'',after=now?.querySelector('.subfigureCaptionText')?.textContent||'';
                host.append(copy);
                if(before===after&&!!old===!!now)return false;
                const line=copy.querySelector('.subfigureCaption')||old.cloneNode(true);
                if(!line.parentNode)copy.append(line);
                line.querySelector('.subfigureCaptionText')?.remove();
                if(!old||!now){line.classList.add(now?'historyAdded':'historyRemoved');if(before||after)line.append(el('span','subfigureCaptionText',after||before))}
                else{const value=el('span','subfigureCaptionText');historyDiffText(before,after,value);line.append(value)}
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
function historyRenderedPart(p){
    const host=el('div','historyRenderedPart');
    if(p.kind==='text')historyMarkdown(p.raw,host);
    else if(p.kind==='embed'){const line=el('p');line.append(historicalAnnotation(p.ref));host.append(line)}
    else{
        const box=el('section','historicalObject');box.append(el('div','small',({equation:'公式',figure:'图',table:'表'}[p.kind]||'')));
        if(p.kind==='equation'){const m=el('div','mathscroll historicalMath');math(m,p.body.trim(),true);box.append(m)}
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
                        prepareLazyImage(img,m[2]);img.src=nativeImageURL(m[2]);img.alt=m[1];wrap.append(img);
                        const value=subfigureCaption(m[3]);if(count>1||value!==null)wrap.append(subfigureCaptionLine(index,value));
                        index++;row.append(wrap)
                    }
                    images.append(row)
                }
                box.append(images);historyMarkdown(caption,box)
            }else historyMarkdown(p.body,box)
        }else if(p.kind!=='table'||!renderAcademicTable(p.body,box,historyMarkdown))historyMarkdown(p.body,box);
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
function historyPartPairs(before,after,identity=p=>p.kind==='text'?'text:'+p.raw:p.kind+':'+(p.id||p.ref)){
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
function historyPageNotes(doc,nodes){
    const ids=new Set(nodes.flatMap(n=>[n.id,...objectIds(n)])),embedded=new Set(nodes.flatMap(n=>[...n.body.matchAll(refPattern())].filter(m=>m[1]==='embed').map(m=>m[2])));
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
    if(!host){host=el('div','historyPageDiff');for(const type of ['click','keydown'])host.addEventListener(type,e=>{if(e.target.closest('.historicalAnnotation'))host._finishHistoryLoading?.()},true)}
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
    const oldNotes=historyPageNotes(oldDoc,oldNodes),newNotes=historyPageNotes(newDoc,newNodes);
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
    if(id===DOCUMENT_ROOT){const root=el('section','historyDiffSection documentTitleHistory'),heading=el('h3','historyDiffHeading documentTitleHeading');root._viewportOwner=DOCUMENT_ROOT;root._historySectionKey=DOCUMENT_ROOT;changes=historyDiffText(documentTitle(oldDoc),documentTitle(newDoc),heading);root.append(heading);host.append(root)}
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
                if(!isNote){const changed=sectionNumbered(a)!==sectionNumbered(b);const text=n=>(n.title||'')+(changed?(sectionNumbered(n)?'（自动编号）':'（无编号）'):'');changes=historyDiffText(text(a),text(b),title)||changes;section.append(title);}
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
        const page=freeNotePlacements(note).find(p=>nodes.some(n=>n.id===p.pageId));
        const s=pageSections.find(s=>s._viewportOwner===page?.pageId);
        return s?{target:s.querySelector('.historyDiffHeading')||s,chapter:true}:null;
    };
    for(const [key,records] of noteSections)for(const {section,a,b} of records){
        const current=locateInDiff(b,newNodes,'new');
        const previous=locateInDiff(a,oldNodes,'old');
        const destination=current||previous;
        const liveNote=!h.comparison&&b;
        if(current?.chapter&&liveNote){
            const place=annotationLocations(liveNote).find(p=>p.kind==='free'&&newNodes.some(n=>n.id===p.owner));
            if(place){section.prepend(btn('定位批注',()=>jumpAnnotation(key,place),'historyAnnotationJump annotationLocation'));continue}
        }
        if(destination)section.prepend(btn(destination.chapter?'定位所在章节':'定位批注',()=>highlightNetworkTarget(destination.target),'historyAnnotationJump annotationLocation'));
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
    if(panes.length>1)toolbar.append(btn('切换 '+(pi===0?'右页':'左页'),()=>switchPane(1-pi),'mobileOnly paneSwitch'));
    toolbar.append(el('span','historyReadOnly','历史差异 · 只读'));
    historyReviewControls(toolbar,h);
    const exit=btn('退出 Diff',()=>exitHistoricalDiff(historyPaneIndex(h)));exit.dataset.historyReviewAction='exit';toolbar.append(exit,paneVersionLabel(p),el('div','spacer'));
    if(panes.length>1)toolbar.append(btn('关闭本页',()=>closePane(historyPaneIndex(h)),'closePane'));
    page.append(el('h2','historyPreviewHeading',entry.tag?.name||new Date(entry.time).toLocaleString()),el('p','small',entry.id.slice(0,12)+' · '+(entry.message||'')));
    const host=historyRenderHost(h);page.append(host);renderHistoryDiff(host,h,pane);
    pane.append(toolbar,page);paneBox.insertBefore(pane,paneBox.children[pi]||null);updateHistoryReviewToolbar(pane,h);
}
async function restoreHistory(entry){
    if(!confirm('恢复整个文档至此版本？当前版本仍会保留在历史中。'))return;
    if(!await flushDocument())return;
    try{
        await api('/api/history/restore',{id:entry.id,revision:db.revision});
        dialog.close();await syncNow(true);showToast('已恢复历史版本');
    }catch(e){showToast(e.message)}
}
let lastHistoryList=null;
async function showHistory(){
    if(!currentWorkspace?.history||!db)return;
    const workspace=currentWorkspace.id,d=showDialog('历史版本');
    const heading=el('div','historyControls');
    const expand=btn('全部展开',()=>{const groups=[...list.querySelectorAll('details.historyGroup')];const opened=groups.every(x=>x.open);groups.forEach(x=>{x.open=!opened;renderGroup(x)});expand.textContent=opened?'全部展开':'全部折叠'});
    const authorFilter=el('select');authorFilter.setAttribute('aria-label','\u4fee\u6539\u8005');authorFilter.append(el('option','','\u5168\u90e8\u4fee\u6539\u8005'));authorFilter.firstChild.value='';authorFilter.onchange=()=>draw(true);heading.append(authorFilter,expand);d.append(heading);
    const native=!!currentWorkspace.native;
    let historyNotice=null,historyRefresh=null;
    if(native){
        const stateRow=el('div','historyControls');
        historyNotice=el('span','small','\u6b63\u5728\u68c0\u67e5\u5df2\u4fdd\u5b58\u5185\u5bb9\u7684 Git \u5386\u53f2\u2026');
        historyNotice.setAttribute('role','status');
        historyRefresh=btn('\u5237\u65b0\u5386\u53f2',()=>refreshList(true));
        stateRow.append(historyNotice,historyRefresh);d.append(stateRow);
    }
    function showHistoryStatus(result){
        if(!historyNotice)return;
        const h=result?.historyStatus;
        const reasons={
            'staged-changes':'Agent \u5df2\u6709\u6682\u5b58\u53d8\u66f4',
            'index-locked':'Git \u7d22\u5f15\u88ab\u5360\u7528',
            'git-operation':'Git \u6b63\u5728\u5408\u5e76\u6216\u6267\u884c\u5176\u4ed6\u64cd\u4f5c',
            'detached-head':'Git HEAD \u672a\u6307\u5411\u5206\u652f',
            'head-changed':'Git \u7248\u672c\u5df2\u53d8\u5316',checking:'正在后台检查'
        };
        historyNotice.textContent=h?.state==='complete'
            ?'最近一次后台检查：已保存内容均已记录'
            :h?.state==='pending'
            ?'\u6700\u65b0\u5df2\u4fdd\u5b58\u5185\u5bb9\u5c1a\u672a\u5b8c\u6574\u8bb0\u5f55'+(reasons[h.reason]?'\uff08'+reasons[h.reason]+'\uff09':'')
            :h?.state==='error'
            ?'\u5386\u53f2\u8bb0\u5f55\u5f02\u5e38\uff1a'+h.reason
            :'\u6682\u65f6\u65e0\u6cd5\u786e\u8ba4\u5386\u53f2\u662f\u5426\u5b8c\u6574';
    }
    const list=el('div','historyList'),body=el('div'),footer=el('div');list.append(body,footer);d.append(list);
    const cached=native&&lastHistoryList?.workspace===workspace?lastHistoryList.result:null;
    let entries=cached?[...cached.items]:[],more=cached?!!cached.more:true,loading=null,loadError='',viewSequence=0,listHead=cached?.head||null,listVersion=cached?.version||null,listTotal=cached?.total||0;
    let refreshing=false,previewing=false,rendered=0,day='',group=null,last=null;
    const rowCache=new Map(),dateCache=new Map(),clockCache=new Map();
    const valid=()=>dialog.open&&d.contains(list)&&list.isConnected&&workspace===currentWorkspace?.id;
    function date(t){if(!dateCache.has(t))dateCache.set(t,new Date(t).toLocaleDateString());return dateCache.get(t)}
    function clock(t){if(!clockCache.has(t))clockCache.set(t,new Date(t).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'}));return clockCache.get(t)}
    const auto=entry=>!entry.tag&&!entry.exportTags?.length&&['editor','migration','initial'].includes(entry.source);
    const sameGroup=(newer,older)=>auto(newer)&&auto(older)&&newer.authorId===older.authorId&&date(newer.time)===date(older.time)&&Math.abs(new Date(newer.time)-new Date(older.time))<=5*60*1000;
    async function preview(entry,grouped=false,compareTarget=false){
        const token=++viewSequence;previewing=true;
        try{
            const pi=active,target=panes[pi]?.history;
            if(compareTarget&&target?.comparison){
                if(entry.id===target.entry.id){showToast('已在查看该版本，请选择其他历史版本');return}
                const past=await historySnapshot(workspace,entry.id);
                if(!valid()||token!==viewSequence)return;
                const currentIndex=entries.findIndex(e=>e.id===target.entry.id),selectedIndex=entries.findIndex(e=>e.id===entry.id);
                let selectedNewer;
                if(currentIndex>=0&&selectedIndex>=0)selectedNewer=selectedIndex<currentIndex;
                else{ // The active commit may not appear in a paginated history list.
                    let offset=0;
                    while(true){const r=await api(historyURL('/api/history',{offset,limit:100}));if(!valid()||token!==viewSequence)return;
                        const first=r.items.find(e=>e.id===entry.id||e.id===target.entry.id);
                        if(first){selectedNewer=first.id===entry.id;break}
                        if(!r.more||!r.items.length)throw new Error('无法确定两个历史版本的先后关系');offset+=r.items.length;
                    }
                }
                const [newer,newDoc,older,oldDoc]=selectedNewer?[entry,past,target.entry,target.past]:[target.entry,target.past,entry,past];
                openHistoricalVersion(newer,newDoc,{entry:older,doc:oldDoc},pi);return;
            }
            let base=null;
            if(!compareTarget){
                let i=entries.findIndex(x=>x.id===entry.id);
                if(i<0)return;
                while(true){
                    if(i+1>=entries.length&&more){if(!await fetchMore()||!valid()||token!==viewSequence)return;continue}
                    if(grouped&&entries[i+1]&&sameGroup(entries[i],entries[i+1])){i++;continue}
                    base=entries[i+1]||null;break;
                }
            }
            const [past,baseDoc]=await Promise.all([historySnapshot(workspace,entry.id),base?historySnapshot(workspace,base.id):null]);
            if(!valid()||token!==viewSequence)return;
            if(compareTarget)openLiveDiff(entry,past);
            else {
                if(view==='blocks')switchView('thesis');
                openHistoricalVersion(entry,past,{entry:base,doc:baseDoc||{thesis:[],blocks:[]}},historyDestination(),panes[active]?.id);
            }
        }catch(e){if(valid())showToast(e.message)}finally{if(token===viewSequence)previewing=false}
    }
    function row(entry){
        if(rowCache.has(entry))return rowCache.get(entry);
        const r=el('div','historyRow'),name=el('span','historyName',entry.tag?.name||entry.exportTags?.map(t=>t.name).join(' / ')||entry.message||'自动保存'),meta=el('span','small',[clock(entry.time),entry.author,entry.id.slice(0,8)].filter(Boolean).join(' · '));r.dataset.commit=entry.id;
        const title=el('div','historyTitle');title.append(name,meta);if(entry.tag&&entry.exportTags?.length)title.append(el('span','small',entry.exportTags.map(t=>t.name).join(' / ')));r.append(title);
        title.onclick=()=>preview(entry);
        async function setName(value,clear=false){
            try{const result=await api('/api/history/tag',{id:entry.id,name:value,clear});entry.tag=result.tag;rowCache.delete(entry);draw(true)}
            catch(e){showToast(e.message)}
        }
        function rename(){
            const input=el('input','historyRename');input.value=entry.tag?.name||new Date(entry.time).toLocaleString();input.maxLength=200;input.setAttribute('aria-label','版本名称');
            name.replaceWith(input);input.focus();input.select();
            for(const type of ['contextmenu','pointerdown'])input.addEventListener(type,e=>e.stopPropagation());
            input.onkeydown=e=>{e.stopPropagation();if(e.key==='Enter'){e.preventDefault();const value=input.value.trim();if(value)setName(value);else showToast('请输入版本名称')}else if(e.key==='Escape'){e.preventDefault();input.replaceWith(name)}};
            input.onblur=()=>{if(input.isConnected)input.replaceWith(name)};
        }
        const menu=()=>[['查看差异',()=>preview(entry,false,true)],['复制版本 ID',()=>copy(entry.id)],['恢复版本',()=>restoreHistory(entry)],['设置版本名称',rename],...(entry.tag?[['清除版本名称',()=>setName(null,true)]]:[])];
        context(r,menu,null,true);
        r.append(btn('⋯',e=>menuAt(e,menu()),'historyMore'));if(entry.tag||entry.exportTags?.length)r.classList.add('named');rowCache.set(entry,r);return r;
    }
    function renderGroup(g){
        if(!g.open)return;
        while(g._rendered<g._entries.length)g.append(row(g._entries[g._rendered++]));
    }
    function draw(reset=false){
        const opened=new Set(reset?[...body.querySelectorAll('details[open]')].flatMap(x=>x._entries.map(e=>e.id)):[]);
        if(reset){body.replaceChildren();rendered=0;day='';group=null;last=null}
        const selectedAuthor=authorFilter.value;
        const authors=new Map(entries.filter(x=>x.authorId).map(x=>[x.authorId,x.author]));
        const authorKey=JSON.stringify([...authors]);
        if(authorFilter._key!==authorKey){
            authorFilter._key=authorKey;authorFilter.replaceChildren();
            const all=el('option','','全部修改者');all.value='';authorFilter.append(all);
            for(const [id,name] of authors){const option=el('option','',name);option.value=id;authorFilter.append(option)}
            authorFilter.value=selectedAuthor;
        }
        for(;rendered<entries.length;rendered++){
            const entry=entries[rendered];
            if(authorFilter.value&&entry.authorId!==authorFilter.value){group=null;last=null;continue}
            const nextDay=date(entry.time);
            if(day!==nextDay){day=nextDay;group=null;body.append(el('h4','historyDate',day))}
            if(!auto(entry)){group=null;body.append(row(entry))}
            else{
                if(!group||!last||!sameGroup(last,entry)){
                    group=el('details','historyGroup');group.dataset.group=entry.id;group.open=opened.has(entry.id);
                    const summary=el('summary'),versions=group,groupTitle=btn('',e=>{e.preventDefault();e.stopPropagation();preview(entry,true)},'historyGroupTitle');summary.append(groupTitle);group.append(summary);group._summary=groupTitle;group._entries=[];group._rendered=0;group._first=entry.time;body.append(group);
                    context(summary,()=>[[versions.open?'折叠版本组':'展开版本组',()=>{versions.open=!versions.open}],['查看差异',()=>preview(entry,true,true)]],null,true);
                    versions.addEventListener('toggle',()=>{renderGroup(versions);expand.textContent=[...body.querySelectorAll('details.historyGroup')].every(x=>x.open)?'全部折叠':'全部展开'});
                }
                group._entries.push(entry);
                if(opened.has(entry.id))group.open=true;
                renderGroup(group);
                group._summary.textContent=clock(entry.time)+'–'+clock(group._first)+' · '+(entry.author?entry.author+' · ':'')+group._entries.length+' 个自动版本';
            }
            last=entry;
        }
        footer.replaceChildren();
        if(loading)footer.append(el('p','small','加载历史…'));
        else if(loadError){footer.append(el('p','small','历史加载失败：'+loadError),btn('重试',fetchMore))}
        else{
            if(!entries.length)footer.append(el('p','muted','没有历史版本'));
            if(more)footer.append(btn('加载更多',fetchMore));
        }
    }
    async function refreshList(manual=false){
        if(!valid()||loading||refreshing||previewing||list.querySelector('.historyRename'))return;
        if(!entries.length&&loadError){if(manual)await fetchMore();return}
        refreshing=true;if(historyRefresh)historyRefresh.disabled=true;
        const token=viewSequence,length=entries.length;
        const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),45000);
        const still=()=>valid()&&token===viewSequence&&!previewing&&!loading&&entries.length===length&&!list.querySelector('.historyRename');
        try{
            const first=await api(historyURL('/api/history',{offset:0,limit:100,partial:1}),undefined,controller.signal);
            if(!still())return;
            showHistoryStatus(first);
            if(first.version===listVersion&&first.head===listHead)return;
            const next=[...first.items];let hasMore=first.more;
            const oldHeadIndex=next.findIndex(e=>e.id===listHead);
            const targetLength=length+Math.max(0,oldHeadIndex,first.total-listTotal);
            while(hasMore&&next.length<targetLength){
                const r=await api(historyURL('/api/history',{offset:next.length,limit:100,partial:1,head:first.head}),undefined,controller.signal);
                if(!still()||r.version!==first.version)return;
                next.push(...r.items);hasMore=r.more&&r.items.length>0;
            }
            if(!still())return;
            // Keep unchanged entry objects and their row DOM when the head or tags change.
            const existing=new Map(entries.map(e=>[e.id,e]));
            entries=next.map(e=>{const old=existing.get(e.id);return old&&JSON.stringify(old)===JSON.stringify(e)?old:e});
            const keep=new Set(entries);for(const e of rowCache.keys())if(!keep.has(e))rowCache.delete(e);
            listHead=first.head||null;listVersion=first.version||null;listTotal=first.total;more=!!hasMore;loadError='';
            lastHistoryList={workspace,result:first};
            draw(true);
        }catch(e){if(valid()&&manual)showHistoryStatus({historyStatus:{state:'error',reason:e.message||'网络连接失败'}})}
        finally{clearTimeout(timeout);refreshing=false;if(valid()&&historyRefresh)historyRefresh.disabled=false}
    }
    async function pollHistory(){
        if(!valid())return;
        await refreshList();
        if(valid())setTimeout(pollHistory,2000);
    }
    async function fetchMore(){
        if(!valid())return false;if(loading)return loading;
        loadError='';
        if(historyRefresh)historyRefresh.disabled=true;
        const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),45000);
        loading=(async()=>{
            try{
                const result=await api(historyURL('/api/history',{offset:entries.length,limit:100,partial:1,...(listHead?{head:listHead}:{})}),undefined,controller.signal);
                if(!valid())return false;
                if(result.historyStatus)showHistoryStatus(result);
                if(native&&!entries.length){lastHistoryList={workspace,result};listVersion=result.version||null;listTotal=result.total}
                listHead=result.head||listHead;entries.push(...result.items);more=!!result.more&&result.items.length>0;
                return true;
            }
            catch(e){if(valid())loadError=controller.signal.aborted?'请求超时，请重试':e.message||'网络连接失败';return false}
        })();
        draw();
        try{return await loading}finally{
            clearTimeout(timeout);loading=null;
            if(valid()){if(historyRefresh)historyRefresh.disabled=false;if(loadError&&!entries.length)showHistoryStatus(null);draw()}
        }
    }
    if(cached){draw();await refreshList()}
    else await fetchMore();
    if(native&&valid())setTimeout(pollHistory,2000);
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
        const nextWorkspace=result.workspace||null;
        readingReady=false;readingInteracted=false;readingLast='';
        if(nextWorkspace?.id!==currentWorkspace?.id){
            resetNavigationHistory();
            currentWorkspace=nextWorkspace;readingReady=false;readingRestored=false;panes=[makePane({id:null,edit:false})];active=0;pageLocked=false;homeLayout=null;open=new Set();view='thesis';search='';$('search').value='';
            try{
                pageFoldStates=JSON.parse(localStorage.getItem(workspaceStorageKey(PAGE_FOLD_KEY))||'{}')||{}
            }catch{pageFoldStates={}}
        }
        stripAnnotationTitles(result);db=clone(result);updateDocumentIdentity();db.trash=[];dirty=false;conflict=false;undoStack=[];redoStack=[];
        updateHistoryControls();
        bootstrapExports(nextWorkspace,initialExports);
        syncBase=editableSnapshot();syncConflict=null;syncNeeded=false;workspaceChanged=false;reconnecting=false;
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
        if(view==='thesis'&&live&&!live.id)live.id=db.thesis.find(n=>n.id==='chap:introduction')?.id||db.thesis[0]?.id||DOCUMENT_ROOT;
        for(const p of panes){if(!p.history&&p.id&&p.id!==DOCUMENT_ROOT&&(!find(p.id)||deletedAnnotation(p.id)))p.id=null;p.edit=false}
        syncLiveComparison();
        if(firstReadingLoad&&!hadNavState){for(const n of all())if(children(spaceOf(n.id),n.id).length)open.add(n.id)}
        $('treeTab').classList.toggle('active',view==='thesis');$('blockTab').classList.toggle('active',view==='blocks');
        detachHistoryRender();historyRenderCache.clear();
        paneBox.replaceChildren();
        for(const id of ['treeTab','blockTab','dual','newNode','search'])$(id).disabled=false;
        if(db.collaborationBranch||currentWorkspace?.native)syncStatus();else status('已加载');renderNav();renderPanes(false,false,initialOpen);readingReady=true;
        // Migrate a previously stored local position only if the server has none.
        if(!result.readingPosition&&r){readingInteracted=true;rememberPosition();readingInteracted=false}
        try{const draft=await draftAccess(draftKey(),null,true);if(draft?.base&&draft?.local){stripAnnotationTitles(draft.base);stripAnnotationTitles(draft.local);Object.assign(db,clone(draft.local),{revision:draft.revision,clipboardAssets:draft.clipboardAssets||{}});if(!draft.local.title)delete db.title;updateDocumentIdentity();syncBase=draft.base;dirty=true;reindex();renderNav();renderPanes();await reconcile(result,draft.base,draft.local);if(conflict)showSyncConflict();else showToast('已恢复本地未保存草稿。')}}catch(e){console.warn(e);showToast('无法读取本地草稿。')}
    }catch(e){detachHistoryRender();historyRenderCache.clear();readingReady=false;db=null;currentWorkspace=null;resetNavigationHistory();updateHistoryControls();bootstrapExports(null,null);readingRestored=false;nav.replaceChildren();$('sideTools').replaceChildren();$('workspaceName').textContent='PaperEditer';for(const id of ['treeTab','blockTab','dual','newNode','search'])$(id).disabled=true;status('未打开文件');paneBox.replaceChildren(el('p','empty',e.message));console.error(e)}
    finally{paneBox.inert=false;splitSidebar.inert=false;revealInitialHeader();syncLoading=false;if(dirty&&!conflict&&!workspaceChanged){clearTimeout(timer);timer=setTimeout(save,100)}}
}
function mobileClose(){$('sidebar').classList.remove('open');$('overlay').classList.remove('show')}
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
    view=v;syncLiveComparison();$('treeTab').classList.toggle('active',v==='thesis');$('blockTab').classList.toggle('active',v==='blocks');search='';$('search').value='';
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
function select(id,pi=null,object=null,keepAnnotationNav=false,preserveScope=false){
    const requested=pi??active;
    if(preserveScope&&view==='thesis'&&panes[requested]?.id===DOCUMENT_ROOT&&id!==DOCUMENT_ROOT&&(spaceOf(id)==='thesis'||panes[requested].history&&historyNavNodes(panes[requested].history).some(n=>n.id===id))){resetReviewNavigation(requested);activateReviewPane(requested);scrollFullDocumentTarget(requested,id,object);mobileClose();return}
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
// Navigation history is session-local and independent of document undo.
const navigationBack=[],navigationForward=[];
const NAVIGATION_LIMIT=100;
let navigationPointerCaret=null;
function updateNavigationButtons(){
    $('navBack').disabled=!navigationBack.length||!db;
    $('navForward').disabled=!navigationForward.length||!db;
}
function resetNavigationHistory(){
    navigationBack.length=navigationForward.length=0;navigationPointerCaret=null;updateNavigationButtons()
}
function navigationPaneState(p){
    return {id:p.id,slot:p.navigationSlot,version:{...p.version},reading:p.reading?clone(p.reading):null}
}
function captureNavigation(pi=active){
    if(!db||!panes[pi])return null;
    const p=panes[pi],element=paneBox.children[pi];
    if(element)capturePane(element);
    let caret=captureSyncCaret();
    if(!caret&&navigationPointerCaret?.slot===p.navigationSlot)caret=navigationPointerCaret.caret;
    if(caret?.pane!==pi||p.history)caret=null;
    const locked=lockedPages(),peer=locked?panes[1-pi]:null;
    if(peer&&paneBox.children[1-pi])capturePane(paneBox.children[1-pi]);
    return {view,pi,pane:navigationPaneState(p),peer:peer?navigationPaneState(peer):null,caret}
}
function pushNavigation(stack,location){
    if(!location)return;
    stack.push(location);if(stack.length>NAVIGATION_LIMIT)stack.shift()
}
function recordNavigation(pi=active){
    const location=captureNavigation(pi);navigationPointerCaret=null;
    if(!location)return;
    pushNavigation(navigationBack,location);navigationForward.length=0;updateNavigationButtons()
}
function navigateSection(id,pi=active){
    if(panes[pi]?.id!==id||paneBox.children[pi]?.scrollTop>2)recordNavigation();
    select(id,pi)
}
function navigationExists(location){
    const p=location.pane;
    if(!p.id)return location.view==='blocks';
    if(p.id===DOCUMENT_ROOT)return location.view==='thesis';
    const v=p.version;
    if(v.target==='live'&&!v.readonlyLive)return !!find(p.id)&&!deletedAnnotation(p.id);
    const doc=v.target==='live'?db:v.target.doc;
    return !![...doc.thesis,...doc.blocks,...(v.mode==='additions'?[]:v.base?.doc.thesis||[])].find(n=>n.id===p.id)
}
function navigationRestorePane(state){
    return makePane({id:state.id,edit:false,reading:state.reading?clone(state.reading):null,navigationSlot:state.slot},state.version)
}
function restoreNavigation(location){
    if(dialog.open)closeWorkbenchDialog();
    clearSearchJump();$('menu').hidden=true;mobileClose();
    captureReading();switchView(location.view);
    const state=location.pane;
    let pi=panes.findIndex(p=>p.navigationSlot===state.slot);
    if(pi<0){
        pi=location.view==='blocks'?0:Math.min(location.pi,panes.length);
        if(location.view==='thesis'&&panes.length===1&&location.pi===0){
            // A surviving right page should not be overwritten when the left page was closed.
            panes.unshift(null);pi=0;
        }
    }
    if(pi>=panes.length)panes.push(navigationRestorePane(state));
    else panes[pi]=navigationRestorePane(state);
    active=pi;readingInteracted=true;
    if(pageLocked){
        if(!canLockPages())pageLocked=false;
        else{
            const peer=panes[1-pi],saved=location.peer;
            if(saved&&saved.slot===peer.navigationSlot)panes[1-pi]=navigationRestorePane(saved);
            else panes[1-pi]=makePane({...peer,id:state.id,object:null,reading:state.reading?clone(state.reading):null});
            pageLocked=canLockPages();
        }
    }
    if(state.reading?.anchor&&!panes[pi].history)unfoldPageAnchor(pi,state.reading.anchor);
    if(state.id){const h=panes[pi].history;(h?historyAncestors(h,state.id):ancestors(find(state.id))).forEach(id=>open.add(id))}
    resetReviewNavigation(pi);renderNav();renderPanes(false,true);
    if(location.caret&&!panes[pi].history&&editingEnabled)restoreSyncCaret({...location.caret,pane:pi});
    rememberPosition()
}
function stepNavigation(delta){
    const from=delta<0?navigationBack:navigationForward,to=delta<0?navigationForward:navigationBack;
    while(from.length){
        const location=from.pop();if(!navigationExists(location))continue;
        pushNavigation(to,captureNavigation());navigationPointerCaret=null;
        restoreNavigation(location);break
    }
    updateNavigationButtons()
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
    if(dialog.open&&!dialog._commitNote||document.querySelector('#bundleImportDialog[open]'))return;
    e.preventDefault();e.stopImmediatePropagation();if(!e.repeat)stepNavigation(e.key==='ArrowLeft'?-1:1)
},true);
function jump(id,other=false){const t=resolve(id);if(!t){showToast('未找到引用：'+id);return}recordNavigation();if(dialog.open&&dialog._commitNote)closeWorkbenchDialog();select(t.owner,other?(active===0?1:0):active,t.kind==='node'?null:(t.actualId||t.id),false,true)}
async function copy(s){await writeEditorClipboard(s);showToast('已复制，可直接粘贴')}
function menuAt(e,items,anchor=null){
    items=modeMenuItems(items,e.target||toolbarContext()?.event.target);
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
const isActionSurface=e=>!!e?.closest?.('#menu,#floatingTools,#headerActions,#exportButton,#exportPanel,.mathPalette,.ML__keyboard,.caretHandle');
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
document.addEventListener('pointerdown',e=>{if(!isActionSurface(e.target)||e.target.closest?.('#exportButton,#exportPanel'))editorPointerContext=editorInteractionTarget(e.target)},true);
function editorEventContext(e){
    if(nativeUiSelection()||e.target.closest?.('#exportButton,#exportPanel'))return false;
    if(editorInteractionTarget(e.target)||isActionSurface(e.target))return true;
    return (e.target===document.body||e.target===document.documentElement)&&(editorPointerContext||editorInteractionTarget(getSelection()?.anchorNode));
}
// Keep the Markdown payload readable; only structured editor copies need provenance.
const OBJECT_TRANSFER_TRAILER='\n\n<!-- PaperEditer-object-transfer-v1:';
function objectTransferClipboard(raw,doc=db){
    if(!raw||!currentWorkspace?.id||!(/(^:::(?:figure|table|equation|subfigure)\s|!\[|\[\[cite:)/m.test(raw)||rangeNoteClipboardValue(raw)))return raw;
    return raw+OBJECT_TRANSFER_TRAILER+encodeURIComponent(JSON.stringify({workspace:currentWorkspace.id,origin:location.origin+appBasePath,assets:clipboardAssetPaths(raw,doc)}))+' -->'
}
function objectTransferValue(text){
    text=text.replace(/\r\n/g,'\n');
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
    return value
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
function historicalObjectClipboard(scope){
    const node=selectedHistoricalObject;
    if(!node?.isConnected||!scope.contains(node)||!node.getClientRects().length)return null;
    if(node.matches('.historicalMath'))return formulaClipboardText(node.dataset.tex||'');
    const group=node.closest('.viewportDiffPart');if(!group)return null;
    const raw=(node.closest('.historyRemoved')?group.dataset.historyBefore:group.dataset.historyAfter)||group.dataset.historyBefore;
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
function historicalClipboardMenu(scope){
    const selection=historicalSelection(scope),raw=historicalObjectClipboard(scope);
    const value=selection?.toString()||objectTransferClipboard(raw);
    const items=[['复制',()=>writeEditorClipboard(value),!value]];
    if(!selection&&raw){
        const node=selectedHistoricalObject,equation=formulaClipboardObject(raw);
        const tex=node.matches('.historicalMath[data-tex]')?node.dataset.tex:equation?.[4].trim();
        if(tex)items.push(mathMLMenuItem(tex,!!equation||node.tagName==='DIV'))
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
    const value=historicalSelection()?.toString()||objectTransferClipboard(historicalObjectClipboard(document));if(!value||!e.clipboardData)return;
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
    if(e.target.closest?.('#bundleImportDialog')||document.querySelector('#bundleImportDialog[open]:not(.bundleModeless)'))return;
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
// A fresh mobile page opens for reading. Editing always requires an explicit switch.
let editingEnabled=!guestEditor&&!(matchMedia('(pointer:coarse)').matches||innerWidth<=760);
const MODE_TOOL='切换查看/编辑模式';
const MORE_TOOL='更多操作';
const MORE_ACTIONS=new Set(['复制为 MathML','复制章节','粘贴章节','添加公式','添加独立公式','插入交叉引用','插入空行','删除空行','添加子图题','编辑子图题','仅显示子图编号','删除子图题']);
const mobileMathQuery=matchMedia('(pointer:coarse), (max-width:760px)');
// The system IME is an explicit mobile tool, not a side effect of a caret,
// logical range, edit-mode switch or MathLive focus.
let mobileKeyboardRequested=false,systemKeyboardOwner=null;
const systemKeyboardControls='.richText,.editableTitle,.subfigureCaptionInput,.rangeInput,math-field';
function systemKeyboardPolicy(node,editable=true){
    if(!mobileMathQuery.matches)return;
    if(node.getAttribute('virtualkeyboardpolicy')!=='manual')node.setAttribute('virtualkeyboardpolicy','manual');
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
    if(!editingEnabled&&!canEditControl(document.activeElement)){
        if(guestEditor||(!dialog.open&&panes[active]?.history)){requireEditMode();return}
        toggleEditMode()
    }
    clearTimeout(keyboardGeometryTimer);
    const vk=navigator.virtualKeyboard,focus=document.activeElement;
    mobileKeyboardRequested=true;syncSystemKeyboardControls();
    const target=systemKeyboardTarget();
    if(!target){mobileKeyboardRequested=false;syncSystemKeyboardControls();showToast('请先选择可编辑的内容');return}
    prepareSystemKeyboardTarget(target);
    if(target.matches('math-field')&&document.activeElement!==target){
        target.shadowRoot?.querySelector('[part="keyboard-sink"]')?.focus({preventScroll:true})
    }
    // Only request opening. Android's IME owns the dismissal action.
    if(vk){try{vk.show()}catch{}}
    else if(target===focus&&!observedSystemKeyboard&&!target.matches('math-field')){
        const s=getSelection(),r=s?.rangeCount?s.getRangeAt(0).cloneRange():null;
        const start=target.selectionStart,end=target.selectionEnd;
        target.blur();target.focus({preventScroll:true});
        if(r&&target.contains(r.startContainer)&&target.contains(r.endContainer)){s.removeAllRanges();s.addRange(r)}
        if(start!=null&&end!=null)target.setSelectionRange(start,end)
    }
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
function toolbarMoreItems(items,context=toolbarContext()){
    const result=items.filter(i=>MORE_ACTIONS.has(i[0]));
    if(mobileMathQuery.matches&&canEditControl(context?.event.target))result.push([mobileMathKeyboardEnabled?'关闭公式键盘':'开启公式键盘',toggleMobileMathKeyboard]);
    return result
}
const readOnlyActions=new Set(['复制为 MathML','复制章节','复制','复制交叉引用','复制批注','复制正文（含公式源码）','复制对象源码','复制公式','高级：复制源码','当前页定位','另一页打开','定位批注','查看原图','打开批注','展开内容','折叠内容','展开下级','折叠下级','保存','查看差异','复制版本 ID','恢复版本','展开版本组','折叠版本组','设置版本名称','清除版本名称']);
// Annotation editing is independent of the global thesis editing switch.
function annotationControl(node){return !!(node?._noteEditor||node?.closest?.('.visualDocument')?._internalObjects)}
function canEditAnnotation(id=null,target=null){
    if(target?.closest?.('.historyPreview,.historicalPane')||!dialog.open&&panes[active]?.history)return false;
    return guestOwnsNote(id)
}
function canEditControl(node){
    if(node?.closest?.('.historyPreview,.historicalPane'))return false;
    if(annotationControl(node))return guestOwnsNote(node?.closest?.('.visualDocument')?._owner??dialog?._noteId);
    return !guestEditor&&editingEnabled
}
function annotationActionAllowed(label,target){
    if(label==='新建批注')return canEditAnnotation(null,target);
    const id=target?.closest?.('[data-note-id]')?.dataset.noteId||target?.closest?.('.annotationNavRow')?.dataset.nodeId||
        (annotationControl(target)?target.closest?.('.visualDocument')?._owner??dialog?._noteId:null)||selectedNoteId;
    if(label==='删除批注')return !!id&&canEditAnnotation(id,target);
    return !!id&&!!target?.closest?.(noteLabelSelector)&&['剪切','解除绑定','移除此处标记'].includes(label)&&canEditAnnotation(id,target)
}
function modeMenuItems(items,target){
    return items.map(([name,fn,disabled,checked])=>[name,fn,!!disabled||
        !(readOnlyActions.has(name)||annotationActionAllowed(name,target)||
          (['撤销','重做'].includes(name)?dialog.open&&canEditControl(target)||canUndoInMode(name==='重做'):canEditControl(target)&&name!=='删除批注'&&name!=='新建批注')),checked])
}
function requireEditMode(target=null){
    if(!dialog.open&&panes[active]?.history){showToast('历史版本只读，请切换到当前文档');return false}
    if(canEditControl(target))return true;
    showToast('当前为查看模式，请先切换到编辑模式');return false
}
// The mode grants permission; only the current native input receives it.
const modeControls='.richText,.editableTitle,.subfigureCaptionInput,math-field';
let activeEditorControl=null,activeMixedDocument=null,activeAcademicTable=null;
function nativeControlEditable(node){
    return canEditControl(node)&&(node===activeEditorControl||annotationControl(node)&&!node.matches('math-field'))
}
function activateEditorControl(node){
    if(!node?.matches?.(modeControls)||!canEditControl(node))return false;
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
    const field=e.target.closest?.(modeControls);
    if(field&&canEditControl(field))activateEditorControl(field);
    else if(!isActionSurface(e.target)&&activeEditorControl)releaseEditorControl()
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
function syncEditMode(){
    const b=$('editModeToggle');
    if(b){
        setToolIcon(b,editingEnabled?'edit':'eye');
        b.setAttribute('aria-label',editingEnabled?'编辑模式（切换到查看模式）':'查看模式（切换到编辑模式）');
        b.setAttribute('aria-pressed',String(editingEnabled));b.classList.toggle('active',editingEnabled);
    }
    document.body.classList.toggle('viewMode',!editingEnabled);
    $('newNode').disabled=!editingEnabled||!!panes[active]?.history;
    scheduleToolbarUpdate()
}
function toggleEditMode(){
    if(guestEditor){guestLoginDialog();return}
    const pane=paneBox.children[active],s=getSelection(),range=s?.rangeCount?s.getRangeAt(0).cloneRange():null;
    const area=localRangeArea(range),bodyRange=area&&pane?.contains(area)&&!annotationControl(area);
    const backward=range&&!range.collapsed&&s.anchorNode===range.endContainer&&s.anchorOffset===range.endOffset;
    const mixed=activeMixedDocument?.isConnected&&pane?.contains(activeMixedDocument)?activeMixedDocument:null;
    const leaving=editingEnabled;
    const previous=activeEditorControl,root=previous?.closest('.visualDocument');
    if(leaving&&previous&&!annotationControl(previous)&&previous===document.activeElement)previous.blur();
    editingEnabled=!leaving;
    if(leaving){
        if(previous&&!annotationControl(previous)){
            releaseEditorControl();
            if(previous.matches('math-field')){hideMathPalette();if(window.mathVirtualKeyboard?.visible)window.mathVirtualKeyboard.hide()}
        }
        if(activeAcademicTable&&!annotationControl(activeAcademicTable))activeAcademicTable._tableDeactivate?.()
    }
    $('menu').hidden=true;hideToolHint();syncEditMode();
    if(!dialog.open&&!panes[active]?.history){
        if(!leaving&&mixed?._mixedRange?.())mixed._focusMixedForEdit?.();
        else if(!leaving&&bodyRange&&(!range.collapsed||mobileMathQuery.matches)){
            focusEditorControl(area,{preventScroll:true});
            if(backward)s.setBaseAndExtent(range.endContainer,range.endOffset,range.startContainer,range.startOffset);
            else s.setBaseAndExtent(range.startContainer,range.startOffset,range.endContainer,range.endOffset)
        }else if(leaving&&bodyRange&&area.isConnected&&range.startContainer.isConnected){
            if(backward)s.setBaseAndExtent(range.endContainer,range.endOffset,range.startContainer,range.startOffset);
            else s.setBaseAndExtent(range.startContainer,range.startOffset,range.endContainer,range.endOffset)
        }
        (mixed||area?.closest('.visualDocument')||root)?._syncScrollRange?.()
    }
    showToast(editingEnabled?'编辑模式：点击正文或公式输入':'查看模式：已关闭正文编辑')
}
// These guards also cover native paste/drop/delete shortcuts and touch gestures.
for(const type of ['beforeinput','cut','paste','drop','dragstart'])document.addEventListener(type,e=>{
    if(canEditControl(e.target)||!e.target.closest?.('.visualDocument,.editableTitle,.navrow'))return;
    e.preventDefault();e.stopImmediatePropagation()
},true);
let toolbarTarget=null,toolbarPoint=null;
let toolbarShortcutText='';
const toolPaths={
    keyboard:'<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h1m4 0h1m4 0h1M6 12h1m4 0h1m4 0h1M7 16h10"/>',
    eye:'<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    edit:'<path d="m15 5 4 4M4 20l4-1 12-12a2.8 2.8 0 0 0-4-4L4 15zM4 20h16"/>',
    cut:'<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="m8.2 8.2 12 12M8.2 15.8 20 4"/>',
    copy:'<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
    paste:'<rect x="5" y="5" width="14" height="16" rx="2"/><rect x="9" y="3" width="6" height="4" rx="1" fill="white"/><path d="M9 13h6m-6 4h6"/>',
    note:'<path d="M20 15a3 3 0 0 1-3 3H9l-5 3V6a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3zM9 10h6m-3-3v6"/>',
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
    tip.textContent=button.getAttribute('aria-label')+(touch?'':button.dataset.shortcutHint||'');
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
        if(e.pointerType!=='touch')return;
        press={id:e.pointerId,x:e.clientX,y:e.clientY,fired:false};
        try{button.setPointerCapture(e.pointerId)}catch{}
        hintTimer=setTimeout(()=>{if(!press)return;press.fired=true;suppressClick=true;showToolHint(button,true)},500)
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
        else if(button.getAttribute('aria-disabled')!=='true'&&(button.id==='systemKeyboardToggle'||button.id==='editModeToggle'||['剪切','复制','粘贴','新建批注'].includes(button.dataset.tool)&&([...document.querySelectorAll('.visualDocument')].some(d=>d._mixedRange?.())||toolbarContext()?.event.target.closest('.selectedInlineObject,.selectedObject,.selectedImage')))){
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
    else if(selected&&usable(selected))target=selected;
    else if(usable(focus)&&focus.matches('.figureEmptyRow,.figureRowBreak,.figureImageGap'))target=focus;
    else if(usable(focus)&&focus.matches('math-field'))target=focus;
    else if(usable(rangeTarget)&&(!target||target.closest('.richText')===rangeTarget||focus===rangeTarget))target=rangeTarget;
    else if(usable(focus)&&focus.matches('input,textarea,math-field,.richText'))target=focus;
    else if(!target||target.closest('.toolbar,button:not(.objectNoteMarker,.freeNoteMarker,.figureRowBreak,.figureImageGap),.noteResizeHandle'))target=[...scope.querySelectorAll('.richText,.visualDocument,.page')].find(t=>usable(t)&&t.matches('.richText'))||scope.querySelector('.visualDocument,.page')||scope;
    const rect=target.getBoundingClientRect();
    const rr=mixedDoc?._mixedRange()?.getBoundingClientRect()||(r&&rangeTarget===target?r.getBoundingClientRect():null);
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
        if(n)return modeMenuItems(treeNodeMenu(n),treeRow);
    }
    if(c)c.event.preview=preview;
    if(!c)return [];
    const items=simpleContextMenu(c.event,c.explicit);
    const row=!dialog.open&&document.activeElement?.closest('.annotationRow');
    if(row&&paneBox.children[active]?.contains(row)&&find(row.dataset.noteId)&&!items.some(i=>i[0]==='删除批注'))items.push(['删除批注',()=>deleteNode(find(row.dataset.noteId)),!canEditAnnotation(row.dataset.noteId,row)]);
    return items
}
function toolbarAction(label){
    if(!canEditControl(toolbarContext()?.event.target)&&!readOnlyActions.has(label)&&!annotationActionAllowed(label,toolbarContext()?.event.target)){requireEditMode();return}
    const item=currentToolbarItems().find(i=>i[0]===label);
    if(item&&!item[2])item[1]();
    else showToast(['剪切','复制'].includes(label)?'请先选中文本或对象':'请先定位正文或对象');
}
function canUndoInMode(redo){const entry=(redo?redoStack:undoStack).at(-1);return !!entry&&(editingEnabled||entry.annotationOnly||reviewOnlyUndo(redo))}
function toolbarUndo(redo){
    if(!dialog.open&&panes[active]?.history)return;
    const root=dialog.open&&dialog.querySelector('.visualDocument');
    if(root?!canEditControl(root):!canUndoInMode(redo))return;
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
            if(label===MODE_TOOL||b.id==='systemKeyboardToggle'){b.setAttribute('aria-disabled','false');continue}
            if(label===MORE_TOOL){b.setAttribute('aria-disabled',String(!toolbarMoreItems(items,context).some(i=>!i[2])));continue}
            if(!editable&&!readOnlyActions.has(label)&&!annotationActionAllowed(label,context?.event.target)&&!(['撤销','重做'].includes(label)&&canUndoInMode(label==='重做'))){b.setAttribute('aria-disabled','true');continue}
            if(label==='撤销'||label==='重做'){
                const draft=dialog.open&&dialog.querySelector('.visualDocument');
                b.setAttribute('aria-disabled',String(draft?!(draft._canDraftHistory?.(label==='重做')):(!canUndoInMode(label==='重做'))||dialog.open||!(label==='撤销'?undoStack:redoStack).length));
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
    const mode=toolIcon(btn('',toggleEditMode),'eye',MODE_TOOL);mode.id='editModeToggle';bar.append(mode);
    const keyboard=toolIcon(btn('',showSystemKeyboard),'keyboard','弹出键盘');keyboard.id='systemKeyboardToggle';bar.append(keyboard);syncSystemKeyboardControls();
    for(const [name,label] of [['cut','剪切'],['copy','复制'],['paste','粘贴'],['note','新建批注'],['noteDelete','删除批注']])bar.append(toolIcon(btn('',()=>toolbarAction(label)),name,label));
    bar.append(toolIcon(btn('',()=>toolbarUndo(false)),'undo','撤销'),toolIcon(btn('',()=>toolbarUndo(true)),'redo','重做'));
    const more=toolIcon(btn('',toolbarMore),'more',MORE_TOOL);more.id='toolbarMore';more.setAttribute('aria-haspopup','menu');bar.append(more);
    for(const b of bar.querySelectorAll('button'))b.dataset.tool=b.getAttribute('aria-label');
    toolIcon($('headerActions'),'toolbar','显示工具栏');
    syncEditMode();
    refreshFloatingTools()
}
function hideFloatingTools(){if(!floatingToolsEnabled)$('floatingTools').hidden=true;else refreshFloatingTools()}
for(const id of ['menu','floatingTools','headerActions'])$(id).addEventListener('pointerdown',e=>{e.preventDefault();e.stopPropagation()});
function context(e,items,target=null,exact=false){
    if(target)e._contextTarget=()=>typeof target==='function'?target():target;
    const get=ev=>exact?items(ev):simpleContextMenu(ev,typeof target==='function'?target():target);
    const show=ev=>{hideFloatingTools();if(touchContextEvent(ev)){touchMenuAt=Date.now();ev.useCurrentSelection=true;showFloatingTools(ev,get(ev))}else menuAt(ev,get(ev))};
    e.addEventListener('contextmenu',ev=>{if(isActionSurface(ev.target)||nativeUiSelection()||e===dialog&&!editorInteractionTarget(ev.target))return;ev.preventDefault();ev.stopPropagation();clearTimeout(longTimer);show(ev)});
    let start=null;
    e.addEventListener('pointerdown',ev=>{
        if(isActionSurface(ev.target)||e===dialog&&!editorInteractionTarget(ev.target))return;
        if(ev.pointerType==='touch'&&!ev.target.closest('.resizeHandle,.noteResizeHandle')){
            if(ev.target.closest('.visualDocument')?._isProseTouchTarget?.(ev.target)&&window.CSS?.highlights&&window.Highlight){ev.stopPropagation();return}
            clearTimeout(longTimer);start={x:ev.clientX,y:ev.clientY,fired:false};longTimer=setTimeout(()=>{if(start)start.fired=true;touchMenuAt=Date.now();ev.useCurrentSelection=true;showFloatingTools(ev,get(ev))},550);ev.stopPropagation()
        }
    });
    e.addEventListener('pointermove',ev=>{if(start&&Math.hypot(ev.clientX-start.x,ev.clientY-start.y)>10){clearTimeout(longTimer);start=null}});
    for(const type of ['pointerup','pointercancel'])e.addEventListener(type,()=>{if(start?.fired)touchMenuAt=Date.now();clearTimeout(longTimer);start=null});
}
document.addEventListener('pointerdown',e=>{lastTouchPointerAt=e.pointerType==='touch'?Date.now():0;if(!isActionSurface(e.target)){hideToolHint();rememberToolbarTarget(e);$('menu').hidden=true}},true);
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
    if(!r||r.collapsed||!pane.contains(r.startContainer)||!pane.contains(r.endContainer)){
        // Empty lines have no glyph range, and in reading mode Chromium may
        // not establish a caret at all. Anchor to the actual blank paragraph.
        const area=e.target.closest('.part-text .richText');
        const blank=area&&[...area.children].find(p=>p.matches('p,div')&&!p.textContent.replace(/\u200b/g,'').trim()&&!p.querySelector('math-field,[data-token],img')&&near(p.getBoundingClientRect(),4));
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
function placeExistingFreeNote(id,placement){
    const n=find(id);if(!n||!placement)return;
    checkpoint();n.freePlacements=[...freeNotePlacements(n),placement];change(false)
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
function bindNoteToObject(id,binding){
    const n=find(id);if(!n||!binding||id===binding.targetId)return;
    if(objectNoteBindings(n).some(x=>x.targetId===binding.targetId)){showToast('该批注已绑定此对象');return}
    checkpoint();n.objectBindings=[...objectNoteBindings(n),{targetId:binding.targetId,floatOffset:{x:14,y:8}}];change(false)
}
function simpleContextMenu(e,explicit){
    const history=e.target.closest('.historyPreview');
    if(history)return historicalClipboardMenu(history);
    const noteLabel=e.target.closest(noteLabelSelector);
    if(noteLabel?._openNote)return modeMenuItems(noteLabelMenu(noteLabel),noteLabel);
    const rangeDoc=e.target.closest('.visualDocument');
    if(rangeDoc?._mixedRange?.()&&!localRangeArea(rangeDoc._mixedRange()))return modeMenuItems(rangeDoc._clipboardMenu(e),e.target);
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
    if(texTarget(source)&&doc?._internalObjects&&e.target.closest('.visualRef[data-token^="[[ref:"],.visualRef[data-token^="[[eqref:"]'))result.push(...refMenu(source));
    else if(texTarget(source)&&!draft&&spaceOf(owner?.id)!=='blocks')result.push(['复制交叉引用',()=>copy(refToken(source))]);
    const noteId=draft?dialog._noteId:(source?.kind==='node'&&spaceOf(source.id)==='blocks'?source.id:pane&&owner&&spaceOf(owner.id)==='blocks'?owner.id:null);
    if(noteId&&find(noteId))result.push(['删除批注',()=>deleteNode(find(noteId))]);
    return modeMenuItems(result,e.target);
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
function refMenu(t){return [...(texTarget(t)?[['复制交叉引用',()=>copy(refToken(t))]]:[]),['当前页定位',()=>jump(t.id)],['另一页打开',()=>jump(t.id,true)]]}
function nodeMenu(n){return spaceOf(n.id)==='blocks'?[...annotationLocationMenu(n),['删除批注',()=>deleteNode(n)]]:treeNodeMenu(n)}
function createEmptyThesis(parent=null,after=null){
    if(!requireEditMode())return;
    checkpoint();const id='sec-'+uid(),n={id,title:'',numbered:true,parent,level:1,number:'',file:'thesis/'+id+'.md',source:'',order:db.thesis.length,body:''};
    const list=db.thesis;
    if(after){const sibling=find(after),last=descendants('thesis',after).at(-1)||sibling;list.splice(list.indexOf(last)+1,0,n)}else list.push(n);
    normalizeOrder('thesis');change(false);select(id);return id;
}
function bindDirectoryKeys(row,id){
    row.addEventListener('keydown',e=>{
        if(!['Enter','Backspace','Delete'].includes(e.key)||e.defaultPrevented||e.isComposing||e.keyCode===229||e.ctrlKey||e.metaKey||e.altKey||e.shiftKey||e.target!==row||!row.classList.contains('selected')||dialog.open||document.querySelector('#bundleImportDialog[open]')||!$('menu').hidden)return;
        if(view!=='thesis'||!editingEnabled||panes[active]?.history)return;
        e.preventDefault();e.stopPropagation();
        if(e.repeat)return;
        const root=id===DOCUMENT_ROOT,n=root?null:db.thesis.find(x=>x.id===id);
        if(!root&&!n)return;
        if(e.key==='Enter'){
            const created=createEmptyThesis(n?.parent||null,n?.id||null);
            if(created)paneBox.children[active]?.querySelector('.editableHeading .editableTitle')?.focus({preventScroll:true});
        }else if(n)deleteNode(n)
    })
}
const SECTION_CLIPBOARD='PaperEditer-section-v1:';
function sectionClipboard(n,doc=db){
    const nodes=historyPageNodes(doc,n.id);
    if(!nodes.length)return '';
    const index=documentIndex(doc),ids=new Set(nodes.flatMap(x=>[x.id,...objectIds(x)]));
    const aliasMap=Object.fromEntries([...index.aliases].filter(([,t])=>ids.has(t.actualId)).map(([id,t])=>[id,t.actualId]));
    return SECTION_CLIPBOARD+JSON.stringify({workspace:currentWorkspace?.id,origin:location.origin+appBasePath,nodes:nodes.map(x=>({id:x.id,parent:x.parent||null,title:x.title||'',numbered:sectionNumbered(x),body:x.body})),aliases:aliasMap,assets:clipboardAssetPaths(nodes.map(x=>x.body).join('\n\n'),doc)});
}
function sectionClipboardValue(text){
    if(typeof text!=='string'||!text.startsWith(SECTION_CLIPBOARD))return null;
    try{
        const p=JSON.parse(text.slice(SECTION_CLIPBOARD.length)),nodes=p.nodes;
        if(!Array.isArray(nodes)||!nodes.length||nodes.length>4000||typeof p.workspace!=='string'||typeof p.origin!=='string')return null;
        const ids=new Set();
        for(const [i,n] of nodes.entries()){
            if(!n||typeof n.id!=='string'||ids.has(n.id)||typeof n.title!=='string'||n.title.length>500||('numbered' in n&&typeof n.numbered!=='boolean')||typeof n.body!=='string'||n.body.length>3000000||(i>0&&!ids.has(n.parent)))return null;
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
        return {id,title:n.title,numbered:sectionNumbered(n),parent:i?map.get(n.parent):parent||null,level:1,number:'',file:'thesis/'+id+'.md',source:'',order:0,body}
    });
    return {nodes,missing}
}
let sectionPasting=false;
async function pasteSection(after,text){
    if(sectionPasting||!requireEditMode())return;
    const workspace=currentWorkspace?.id,anchor=after?.id;
    sectionPasting=true;
    try{
        const payload=sectionClipboardValue(text??await readEditorClipboard(true));
        if(!payload){showToast('剪贴板中没有章节');return}
        const cross=crossObjectTransfer(payload);
        const assets=cross?transferClipboardAssets(payload.nodes.map(n=>n.body).join('\n\n'),payload):new Map();
        if(workspace!==currentWorkspace?.id||!editingEnabled||panes[active]?.history||!db.thesis.some(n=>n.id===anchor))throw new Error('粘贴位置已变化，请重新选择章节');
        if(db.thesis.length+payload.nodes.length>4000)throw new Error('章节数量超过上限');
        const n=find(anchor),{nodes,missing}=copiedSectionNodes(payload,n.parent,assets),last=descendants('thesis',n.id).at(-1)||n;
        checkpoint(null,n.id);
        db.thesis.splice(db.thesis.indexOf(last)+1,0,...nodes);
        normalizeOrder('thesis');change(false);select(nodes[0].id);
        nav.querySelector('.treeNavRow.selected')?.focus({preventScroll:true});
        const cited=cross&&nodes.some(x=>[...x.body.matchAll(refPattern())].some(m=>m[1]==='cite'));
        showToast('已粘贴 '+nodes.length+' 个章节'+(missing.size?'；'+missing.size+' 个外部引用需检查':'')+(cited?'；请检查目标文档的参考文献':''))
    }catch(e){showToast('粘贴章节失败：'+e.message)}
    finally{sectionPasting=false}
}
function setSectionNumbered(n,value){if(!requireEditMode()||spaceOf(n.id)!=='thesis'||sectionNumbered(n)===value)return false;endTypingUndo();checkpoint(null,n.id);n.numbered=value;change(false);renderNav();return true}
function treeNodeMenu(n){const t=resolve(n.id),inherited=!!n.parent&&!numbers.get(n.parent);return [...(texTarget(t)?[['复制交叉引用',()=>copy(refToken(t))]]:[]),['复制章节',()=>copySection(n)],['粘贴章节',()=>pasteSection(n)],['自动编号',()=>setSectionNumbered(n,!sectionNumbered(n)),inherited,!!numbers.get(n.id)],['新建同级目录',()=>createEmptyThesis(n.parent||null,n.id)],['新建子目录',()=>createEmptyThesis(n.id)],['删除',()=>deleteNode(n)]]}
function historicalSectionMenu(n,doc){return [['复制章节',()=>copySection(n,doc)]]}
const TREE_NEST_DELAY=600;
let treeDrop=null;
function clearTreeDrop(){
    if(!treeDrop)return;
    clearTimeout(treeDrop.timer);clearTreeDropPaint(treeDrop);treeDrop=null
}
function updateTreeDrop(row,n,e){
    const source=find(dragging);
    if(!editingEnabled||!source||source.id===n.id||spaceOf(source.id)!==spaceOf(n.id)||ancestors(n).includes(source.id)){clearTreeDrop();return null}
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
function searchExcerpt(source,query){
    const at=source.toLowerCase().indexOf(query);
    if(at<0)return '';
    const start=Math.max(0,at-14),end=Math.min(source.length,at+Math.max(40,query.length));
    return (start?'\u2026':'')+source.slice(start,end)+(end<source.length?'\u2026':'');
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
function searchTextRange(root,query){
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT,{acceptNode:n=>n.parentElement.closest('button,script,style,.katex-mathml,.reviewInlineGhost,.visualCardHead,.textPartTools')?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT});
    let text='',node;const runs=[];
    while(node=walker.nextNode()){runs.push({node,start:text.length,end:text.length+node.length});text+=node.data}
    const at=text.toLowerCase().indexOf(query);if(at<0)return null;
    const first=runs.find(r=>r.end>at),last=runs.find(r=>r.end>=at+query.length);
    if(!first||!last)return null;
    const range=document.createRange();range.setStart(first.node,at-first.start);range.setEnd(last.node,at+query.length-last.start);return range
}
function openSearchHit(id,query,object=null){
    recordNavigation();clearSearchJump();
    select(id,active,null,view==='blocks',true);
    const pane=paneBox.children[active];if(!pane)return;
    const historical=!!panes[active].history;
    let heading,body,parts,target,range;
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
        if(title&&((heading.querySelector('.headingNumber')?.textContent||'')+' '+title.value).toLowerCase().includes(query))target=heading;
        else if(heading&&(range=searchTextRange(heading,query)))target=heading;
        else for(const part of parts){
            const scope=part.querySelector('.visualCardContent')||part;
            const match=searchTextRange(scope,query);
            if(match){range=match;target=part;break}
        }
        if(!target)target=parts.find(p=>searchBodyText(p._part?.raw||p._viewportPart?.raw||'').toLowerCase().includes(query))||heading||parts[0];
    }
    if(!target)return;
    const card=target.closest('.visualCard');if(card?.classList.contains('folded'))card._setFolded?.(false);
    pane._restoringReading=false;
    if(range&&CSS.highlights&&window.Highlight){
        const highlight=new Highlight(range);highlight.priority=2;CSS.highlights.set('paper-search-hit',highlight);
    }else{
        searchJumpElement=target;target.classList.add('searchJumpHighlight','highlight');
    }
    const rect=range?.getClientRects()[0]||target.getBoundingClientRect(),viewport=pane.getBoundingClientRect();
    const toolbar=pane.querySelector(':scope > .toolbar')?.offsetHeight||0;
    pane.scrollTop+=rect.top+rect.height/2-viewport.top-(toolbar+pane.clientHeight)/2;
    if(object||card)alignLockedPeer(active,{owner:id,object:object||card?.dataset.object||null,index:parts.indexOf(card||target)});
    capturePane(pane);rememberPosition();
    searchJumpTimer=setTimeout(clearSearchJump,2500);
}
function renderHistoricalNav(h){
    const list=historyNavNodes(h),base=h.comparison?h.comparison.doc:h.past,doc=historyTargetDoc(h),current=documentIndex(doc),previous=documentIndex(base);
    const ids=new Set(list.map(n=>n.id)),targetIds=new Set(doc.thesis.map(n=>n.id));
    const kids=id=>list.filter(n=>(ids.has(n.parent)?n.parent:null)===(id||null));
    const branches=list.filter(n=>kids(n.id).length),collapsed=branches.every(n=>!open.has(n.id));
    const fold=btn(collapsed?'全部展开':'全部折叠',()=>{for(const n of branches){if(collapsed)open.add(n.id);else open.delete(n.id)}renderNav()},'foldAllButton navFoldButton');fold.disabled=!branches.length;
    $('sideTools').append(fold);
    const query=search.trim().toLowerCase(),compact=s=>s.toLowerCase().replace(/\s+/g,'');
    const title=n=>[current.numbers.get(n.id)||previous.numbers.get(n.id),n.title].filter(Boolean).join(' ');
    function add(n,depth,hit=false,searchSource=''){
        const children=kids(n.id),row=el('div','navrow treeNavRow'+(panes[active].id===n.id?' selected':'')+(!targetIds.has(n.id)?' historyNavRemoved':''));
        row.dataset.nodeId=n.id;row.tabIndex=-1;row.style.paddingLeft=Math.min(depth,8)*12+'px';
        const toggle=btn(children.length?(open.has(n.id)?'▾':'▸'):'·',()=>{if(open.has(n.id))open.delete(n.id);else open.add(n.id);renderNav()},'navToggle');
        const source=targetIds.has(n.id)?doc:base,items=()=>historicalSectionMenu(n,source);
        row.append(toggle,el('span','navlabel',title(n)),btn('⋯',e=>menuAt(e,items())));
        row.addEventListener('click',()=>{if(hit)openSearchHit(n.id,query);else navigateSection(n.id);nav.querySelector('.treeNavRow.selected')?.focus({preventScroll:true})});
        if(hit){const excerpt=searchExcerpt(searchSource,query);if(excerpt)row.querySelector('.navlabel').append(el('span','searchhit',excerpt))}
        context(row,items,null,true);nav.append(row);
        if(!hit&&open.has(n.id))for(const c of children)add(c,depth+1);
    }
    if(query){
        const targets=new Map([...previous.targets,...current.targets]);
        for(const t of targets.values()){
            if(!ids.has(t.owner)||h.mode==='additions'&&!current.targets.has(t.id))continue;
            const name=numberedSearchLabel(t);if(!name||!compact(name).includes(compact(query)))continue;
            const row=el('div','navrow objectSearchRow');row.dataset.searchObject=t.id;row.append(el('span','navlabel',name));row.addEventListener('click',()=>openSearchHit(t.owner,query,t.id));nav.append(row);
        }
        const historicalRef=(kind,id)=>{
            if(kind==='cite')return '['+id+']';
            const target=current.targets.get(id)||current.aliases.get(id)||previous.targets.get(id)||previous.aliases.get(id);
            const value=target?.number||target?.title||'';
            return kind==='eqref'&&value?'('+value+')':value;
        };
        for(const n of list){const source=searchBodyText(n.body,historicalRef);if(title(n).toLowerCase().includes(query)||source.toLowerCase().includes(query))add(n,0,true,source)}
    }else for(const n of kids(null))add(n,0);
    if(!list.length)nav.append(el('div','empty','此版本没有章节'));
}
function renderNav(){
    $('clearSearch').hidden=!search;
    if(!db)return;
    syncLiveComparison();
    const focusedAnnotation=document.activeElement?.matches('.annotationNavRow')?document.activeElement.dataset.nodeId:null;
    const focusedTree=document.activeElement?.matches('.treeNavRow.selected')?document.activeElement.dataset.nodeId:null;
    const focusedRoot=document.activeElement?.matches('.documentRoot.selected');
    clearTreeDrop();
    nav.replaceChildren();
    const h=view==='thesis'?panes[active]?.history:null;
    $('newNode').hidden=view==='blocks'||!!h;$('newNode').disabled=!editingEnabled||!!h;
    if(view==='blocks'){
        $('sideTools').replaceChildren();$('newNode').title='新建批注';
        $('sideTools').append(annotationSortControls());
        const query=search.trim().toLowerCase();
        for(const n of sortedAnnotations().filter(n=>!query||searchBodyText(n.body).toLowerCase().includes(query))){
            const row=el('div','navrow annotationNavRow'+(panes[active].id===n.id?' selected':''));row.dataset.nodeId=n.id;
            row.append(el('span','navlabel',query?searchExcerpt(searchBodyText(n.body),query):blockLabel(n.body)),btn('⋯',e=>menuAt(e,nodeMenu(n))));
            bindAnnotationDelete(row,n.id);
            row.addEventListener('click',e=>{if(e.detail<=1){if(query){openSearchHit(n.id,query);focusAnnotationNav(n.id)}else openAnnotationFromList(n.id,true)}});
            row.addEventListener('dblclick',e=>{
                if(e.target.closest('button'))return;
                e.preventDefault();const place=annotationLocations(n)[0];
                if(place&&find(place.owner))jumpAnnotation(n.id,place)
            });
            context(row,()=>nodeMenu(n),null,true);nav.append(row)
        }
        if(focusedAnnotation)focusAnnotationNav(focusedAnnotation);
        rememberPosition();return
    }
    $('sideTools').replaceChildren();
    if(panes.length>1||h){const info=el('span','navVersion',`${panes.length>1?(active===0?'左页':'右页')+' · ':''}${versionText(panes[active])}`);info.title=info.textContent;$('sideTools').append(info)}
    const rootTitle=documentTitle(h?historyTargetDoc(h):db),rootButton=btn(rootTitle,()=>{navigateSection(DOCUMENT_ROOT);$('sideTools').querySelector('.documentRoot.selected')?.focus({preventScroll:true})},'documentRoot');rootButton.title=rootTitle;rootButton.classList.toggle('selected',panes[active].id===DOCUMENT_ROOT);rootButton.setAttribute('aria-label','全文：'+rootTitle);$('sideTools').prepend(rootButton);
    if(!h)bindDirectoryKeys(rootButton,DOCUMENT_ROOT);
    if(focusedRoot&&rootButton.classList.contains('selected'))rootButton.focus({preventScroll:true});
    if(h){renderHistoricalNav(h);if(focusedTree===panes[active].id)nav.querySelector('.treeNavRow.selected')?.focus({preventScroll:true});rememberPosition();return}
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
        const row=el('div','navrow treeNavRow'+(panes[active].id===n.id?' selected':''));
        row.style.paddingLeft=Math.min(depth,8)*12+'px';row.dataset.nodeId=n.id;row.draggable=true;row.tabIndex=-1;
        const kids=children(view,n.id);
        const toggle=btn(kids.length?(open.has(n.id)?'▾':'▸'):'·',()=>{if(open.has(n.id))open.delete(n.id);else open.add(n.id);renderNav()},'navToggle');
        const rowMenu=()=>nodeMenu(n);
        const t=el('span','navlabel',label(n));row.append(toggle,t,btn('⋯',e=>menuAt(e,rowMenu())));
        if(hit){const excerpt=searchExcerpt(source,query);if(excerpt)t.append(el('span','searchhit',excerpt))}
        row.addEventListener('click',()=>{if(hit)openSearchHit(n.id,query);else navigateSection(n.id);nav.querySelector('.treeNavRow.selected')?.focus({preventScroll:true})});context(row,rowMenu,()=>resolve(n.id),true);
        bindDirectoryKeys(row,n.id);
        row.addEventListener('dragstart',e=>{if(!editingEnabled){e.preventDefault();return}clearTreeDrop();dragging=n.id;e.dataTransfer.setData('text/plain',n.id);row.classList.add('dragging')});
        row.addEventListener('dragend',()=>{clearTreeDrop();dragging=null;row.classList.remove('dragging')});
        row.addEventListener('dragover',e=>{if(updateTreeDrop(row,n,e))e.preventDefault()});
        row.addEventListener('dragleave',e=>{if(treeDrop?.row===row&&!row.contains(e.relatedTarget))clearTreeDrop()});
        row.addEventListener('drop',e=>{e.preventDefault();const where=updateTreeDrop(row,n,e),id=dragging;clearTreeDrop();dragging=null;if(where)moveTo(id,n.id,where)});
        nav.append(row);if(!hit&&open.has(n.id))for(const child of kids)add(child,depth+1);
    }
    if(query){
        const compact=s=>s.toLowerCase().replace(/\s+/g,'');
        const numberQuery=compact(query);
        for(const t of targets.values()){
            const name=numberedSearchLabel(t);
            if(!name||!compact(name).includes(numberQuery))continue;
            // A bare parent figure number already has its own result.
            const parent=t.kind==='subfigure'&&resolve(t.parentId);
            if(parent&&(numberQuery===compact(parent.number)||numberQuery===compact(numberedSearchLabel(parent))))continue;
            const row=el('div','navrow objectSearchRow');row.dataset.searchObject=t.id;
            const heading=el('span','navlabel',name+(t.kind==='equation'||t.kind==='subfigure'?'':' '+t.title));
            heading.append(el('span','searchhit',label(find(t.owner))));row.append(heading);
            row.addEventListener('click',()=>openSearchHit(t.owner,query,t.actualId||t.id));nav.append(row);
        }
        for(const n of list){
            const source=searchBodyText(n.body);
            if(label(n).toLowerCase().includes(query)||source.toLowerCase().includes(query))add(n,0,true,source);
        }
    }
    else for(const n of children(view,null))add(n,0);
    if(!list.length)nav.append(el('div','empty','尚无章节，点击 ＋ 新建。'));
    if(focusedTree===panes[active].id)nav.querySelector('.treeNavRow.selected')?.focus({preventScroll:true});
    rememberPosition();
}
function normalizeOrder(space){db[space]=flat(space);db[space].forEach((n,i)=>{n.order=i;n.level=ancestors(n).length+1})}
function moveTo(id,other,where){
    if(!requireEditMode())return;
    const n=find(id),t=find(other);if(!n||!t||id===other||spaceOf(id)!==spaceOf(other))return;
    const s=spaceOf(id);if(ancestors(t).includes(id)){showToast('不能移动到自己的下级');return}
    checkpoint();n.parent=where==='inside'?other:(t.parent||null);
    const list=db[s];list.splice(list.indexOf(n),1);
    let at=list.indexOf(t);if(where==='after'||where==='inside')at++;
    if(where==='inside'){const last=descendants(s,other).at(-1);if(last)at=list.indexOf(last)+1}
    list.splice(Math.max(0,at),0,n);normalizeOrder(s);if(n.parent)open.add(n.parent);change(true);
}
function moveRelative(n,d){const s=spaceOf(n.id),sib=children(s,n.parent),i=sib.indexOf(n);if(sib[i+d])moveTo(n.id,sib[i+d].id,d<0?'before':'after')}
function indent(n){const s=spaceOf(n.id),sib=children(s,n.parent),i=sib.indexOf(n);if(i>0)moveTo(n.id,sib[i-1].id,'inside')}
function outdent(n){if(n.parent)moveTo(n.id,n.parent,'after')}
function mergePrev(n){
    const s=spaceOf(n.id),sib=children(s,n.parent),p=sib[sib.indexOf(n)-1];
    if(!p){showToast('没有上一节点');return}
    if(!confirm('将“'+n.title+'”合并至“'+p.title+'”？引用原节点的链接也会迁移。'))return;
    checkpoint();p.body+='\n\n## '+n.title+'\n\n'+n.body;
    for(const c of children(s,n.id))c.parent=p.id;
    for(const a of all())a.body=a.body.replace(refPattern(),(m,k,id)=>id===n.id?'[['+k+':'+p.id+']]':m);
    db[s]=db[s].filter(x=>x!==n);normalizeOrder(s);panes.forEach(x=>{if(!x.history&&x.id===n.id)x.id=p.id});change(true);
}
// Soft deletion changes annotation visibility, not the prose model. Keep the
// mounted editors, chapter loading jobs and reading anchors intact.
function changeSoftAnnotationVisibility(){
    const positions=[...paneBox.children].filter(p=>p.clientHeight).map(p=>({pane:p,card:firstVisibleChapterCard(p),top:p.scrollTop,left:p.scrollLeft}));
    for(const r of positions)r.offset=r.card?.getBoundingClientRect().top;
    if(selectedNoteId&&deletedAnnotation(selectedNoteId))clearNoteLabel();
    let invalid=false;
    for(const p of panes)if(!p.history&&p.id&&deletedAnnotation(p.id)){p.id=null;p.edit=false;invalid=true}
    change(false,null,true);
    if(view==='blocks')renderNav();
    if(invalid)renderPanes(false,true);
    for(const {pane,card,top,left,offset} of positions){
        if(!pane.isConnected)continue;
        pane.scrollTop=card?.isConnected&&!card.hidden?pane.scrollTop+card.getBoundingClientRect().top-offset:top;
        pane.scrollLeft=left;capturePane(pane)
    }
    rememberPosition();scheduleViewportLines()
}
function deleteNode(n){
    if(!n)return;
    const s=spaceOf(n.id);if(s==='blocks'?!canEditAnnotation(n.id):!requireEditMode())return;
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
    checkpoint(null,n.id);delete n.deletedAt;changeSoftAnnotationVisibility();showTrash()
}
function purgeTrash(entry){
    if(!canEditAnnotation(entry.id)||!confirm('永久删除该批注及其关联锚点？'))return;
    const n=find(entry.id);if(!n?.deletedAt)return;
    checkpoint(null,n.id,'annotation');
    const ids=new Set([n.id,...objectIds(n)]);
    db.blocks=db.blocks.filter(x=>x!==n);
    for(const x of all()){
        x.body=visibleAnnotationBody(x.body,ids);
        if(x.parent===n.id)x.parent=null;
        if(x.objectBindings)x.objectBindings=x.objectBindings.filter(b=>!ids.has(b.targetId));
        if(x.freePlacements)x.freePlacements=x.freePlacements.filter(p=>p.pageId!==n.id);
        if(x.annotation?.owner===n.id)delete x.annotation
    }
    normalizeOrder('blocks')
    change(true);showTrash()
}
function showTrash(){
    const d=showDialog('回收站');
    const entries=trashEntries();
    if(!entries.length){d.append(el('p','muted','回收站为空'));return}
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
    const commit=dialog._commitNote;dialog._commitNote=null;
    if(commit)commit();else dialog.close()
}
function showDialog(title,options={}){
    if(dialog.open&&dialog._commitNote)closeWorkbenchDialog();
    clearNoteLabel();
    dialog._commitNote=null;
    dialog._noteId=null;
    dialog._noteValue=null;
    hideFloatingTools();
    const generation=++dialogPlacementVersion;
    dialog._relativeOffset=null;
    dialog._noteSize=null;
    dialog.style.width='';dialog.style.height='';
    dialog.classList.remove('blankNoteDialog');
    releaseReviewNoteRanges();
    const d=$('dialogBody'),h=el('h2','',title);d.replaceChildren(h);
    const floating=!!options.floating;
    if(dialog.open&&dialog.classList.contains('floatingDialog')!==floating)dialog.close();
    dialog.classList.toggle('floatingDialog',floating);
    dialog.style.left='';dialog.style.top='';dialog.style.margin='';
    if(!dialog.open){if(floating)dialog.show();else dialog.showModal()}
    refreshFloatingTools();
    if(floating){
        const anchored=typeof options.anchorRect==='function';
        let dragging=false;
        const initial=options.relativeOffset;
        if(anchored)dialog._relativeOffset={x:Number.isFinite(initial?.x)?initial.x:14,y:Number.isFinite(initial?.y)?initial.y:8};
        const position=(x,y)=>{dialog.style.margin='0';dialog.style.left=Math.max(8,Math.min(x,innerWidth-dialog.offsetWidth-8))+'px';dialog.style.top=Math.max(8,Math.min(y,innerHeight-dialog.offsetHeight-8))+'px'};
        const currentAnchor=()=>{try{const r=options.anchorRect?.();return r&&r.height>0&&Number.isFinite(r.left)?r:null}catch{return null}};
        const place=()=>{if(generation!==dialogPlacementVersion||!dialog.open||!dialog.classList.contains('floatingDialog'))return;if(anchored){const r=currentAnchor();if(r&&!dragging)position(r.left+dialog._relativeOffset.x,r.bottom+dialog._relativeOffset.y)}else if(!dragging)position((options.x??innerWidth/2)+14,(options.y??innerHeight/3)+12)};
        place();requestAnimationFrame(place);
        if(anchored){const follow=()=>{if(generation!==dialogPlacementVersion||!dialog.open)return;place();requestAnimationFrame(follow)};requestAnimationFrame(follow)}
        h.addEventListener('pointerdown',e=>{
            if(e.button!==0)return;e.preventDefault();h.setPointerCapture(e.pointerId);dragging=true;
            const r=dialog.getBoundingClientRect(),x=e.clientX,y=e.clientY;
            const move=ev=>position(r.left+ev.clientX-x,r.top+ev.clientY-y);
            const end=()=>{h.removeEventListener('pointermove',move);h.removeEventListener('pointerup',end);h.removeEventListener('pointercancel',end);const a=currentAnchor(),box=dialog.getBoundingClientRect();if(anchored&&a){dialog._relativeOffset={x:Math.round(box.left-a.left),y:Math.round(box.top-a.bottom)};options.onPositionChange?.({...dialog._relativeOffset})}dragging=false};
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
    const old=[...before.thesis,...before.blocks],now=[...after.thesis,...after.blocks];
    const oldById=new Map(old.map(n=>[n.id,n])),nowById=new Map(now.map(n=>[n.id,n]));
    const changed=now.filter(n=>!syncEqual(n,oldById.get(n.id))),removed=old.filter(n=>!nowById.has(n.id));
    const preferred=changed.find(n=>n.id===origin?.owner)||removed.find(n=>n.id===origin?.owner);
    if(origin?.owner===DOCUMENT_ROOT&&before.title!==after.title)return {owner:DOCUMENT_ROOT,pane:origin?.pane,title:true};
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
    return {index,object:b[index]?.id||b[index]?.ref,offset,...undoObjectField(old,b[index])}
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
function restoreUndoViewport(pane,viewports){
    if(!pane)return;
    pane._restoringReading=false;
    const previous=viewports.get(pane._readingPane);
    if(previous&&previous.id===pane._readingId){pane.scrollTop=previous.top;pane.scrollLeft=previous.left}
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
    if(owner===DOCUMENT_ROOT){const pi=livePaneIndex(location.pane);if(pi<0)return;if(panes[pi].id!==DOCUMENT_ROOT)select(DOCUMENT_ROOT,pi);const pane=paneBox.children[pi],title=pane?.querySelector('.documentTitleInput');if(title){restoreUndoViewport(pane,viewports);focusEditorControl(title,{preventScroll:true});revealUndoRect(pane,title.getBoundingClientRect())}return}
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
    if(!syncEqual(patched,snapshot.thesis)||!syncEqual(current.blocks,snapshot.blocks)||!syncEqual(current.trash,snapshot.trash)||current.title!==snapshot.title)return false;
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
    if(!syncEqual(current.thesis,snapshot.thesis)||!syncEqual(current.trash,snapshot.trash)||current.title!==snapshot.title||current.blocks.length!==snapshot.blocks.length)return false;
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
    endTypingUndo();if(reviewBusy||!canUndoInMode(redo)||(!dialog.open&&panes[active]?.history))return;const only=reviewOnlyUndo(redo);
    const a=redo?redoStack:undoStack,b=redo?undoStack:redoStack;if(!a.length){showToast('无可'+(redo?'重做':'撤销')+'的操作');return}
    const s=a.pop(),current=reviewUndoSnapshot();b.push({...current,undoOrigin:s.undoOrigin,annotationOnly:s.annotationOnly});
    const location=only?null:undoLocation(current,s,s.undoOrigin);
    const viewports=new Map([...paneBox.children].filter(p=>p.clientHeight).map(p=>[p._readingPane,{id:p._readingId,top:p.scrollTop,left:p.scrollLeft}]));
    reviewRestoreUndo(s.review);if(s.review?.taskId===reviewTask?.taskId)reviewSelected=s.reviewSelected||null;
    if(only){refreshReviewUI();const u=currentReviewUnits().find(u=>u.key===reviewSelected);if(u)jumpReview(u);scheduleToolbarUpdate();return}
    if(restoreSoftAnnotationUndo(current,s))return;
    if(restoreLocalUndoBody(current,s,location)){focusUndoLocation(location,viewports);return}
    db.thesis=s.thesis;db.blocks=s.blocks;db.trash=s.trash;if(s.title)db.title=s.title;else delete db.title;updateDocumentIdentity();panes.forEach(p=>{if(!p.history&&p.id!==DOCUMENT_ROOT&&(!find(p.id)||deletedAnnotation(p.id)))p.id=null});change(true);for(const pane of paneBox.children)restoreUndoViewport(pane,viewports);focusUndoLocation(location,viewports)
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
    s.addEventListener('click',e=>{e.preventDefault();e.stopPropagation();jump(id,e.shiftKey)});
    context(s,()=>refMenu(t),()=>resolve(t.id)||t);return s
}
function showImagePreview(src,alt){
    src=nativeImageURL(src);
    const name=decodeURIComponent(new URL(src,location.href).pathname.split('/').pop());
    const d=showDialog(alt||name||'图片'),f=el('img','imagefull'),actions=el('div','imagePreviewActions'),status=el('div','imagePreviewStatus');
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
            const png=fetch(f.src).then(async response=>{
                if(!response.ok)throw new Error('Image unavailable');
                const blob=await response.blob();
                if(blob.type==='image/png')return blob;
                const bitmap=await createImageBitmap(blob);
                try{
                    const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;
                    canvas.getContext('2d').drawImage(bitmap,0,0);
                    return await new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('PNG conversion failed')),'image/png'));
                }finally{bitmap.close()}
            });
            png.catch(()=>{});
            await navigator.clipboard.write([new ClipboardItem({'image/png':png})]);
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
            const response=await fetch(src);
            if(!response.ok)throw new Error('Image unavailable');
            const url=URL.createObjectURL(await response.blob()),a=el('a');a.href=url;
            const extension=name.match(/\.[^.]+$/)?.[0];
            a.download=alt&&extension&&alt.toLowerCase().endsWith(extension.toLowerCase())&&!/[\\/:*?"<>|]/.test(alt)?alt:name;
            d.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
        }catch{status.textContent='保存失败，请重试'}
        finally{saveButton.disabled=false}
    });
    actions.append(copyButton,saveButton,btn('关闭',closeWorkbenchDialog));
    d.append(f,actions,status);
    copyButton.focus({preventScroll:true});
}
function markdown(raw,host,trail=[],onImageResize=null){
    raw=visibleAnnotationBody(raw,deletedAnnotationTargets);
    if(!raw.trim())return;
    const fragment=el('div');
    for(const [p,t] of markdownSlots(fragment,raw)){
        if(t.kind==='math'||t.kind==='display'){const a=el(t.kind==='math'?'span':'div',t.kind==='display'?'mathscroll':'');math(a,t.value,t.kind==='display');p.replaceWith(a)}
        else if(t.kind==='endembed')p.remove();
        else if(t.kind==='embed'){
            const n=find(t.value);const d=el('details','embed');d.append(el('summary','',n?'批注：'+blockLabel(n.body):'失效嵌入：'+t.value));
            if(n&&!trail.includes(n.id)){d.addEventListener('toggle',()=>{if(d.open&&!d.dataset.loaded){d.dataset.loaded='1';const b=el('div','content');renderBody(n,b,[...trail,n.id]);d.append(b,btn('打开批注',()=>navigateSection(n.id)))}})}
            else d.append(el('div','muted','循环引用或对象不存在'));
            p.replaceWith(d)
        }else p.replaceWith(refSpan(t.kind,t.value))
    }
    for(const t of fragment.querySelectorAll('table')){const wrap=el('div','tablescroll');t.replaceWith(wrap);wrap.append(t)}
    let imageIndex=-1;
    for(const img of fragment.querySelectorAll('img')){
        if(!assetSource(img).startsWith('/assets/')){img.replaceWith(el('span','badref','图片来源不在本地资源目录'));continue}
        const index=++imageIndex,src=assetSource(img),key='wb-image-width:'+src;
        const wrap=el('div','imgwrap resizeImage');let w=figureWidth(img.title,onImageResize?100:localStorage.getItem(key)||100);wrap.style.width=w+'%';img.removeAttribute('title');
        wrap._setImageWidth=value=>{w=value;wrap.style.width=wrap.parentElement?.matches('.figureImageRow')?figureRowWidthStyle(w):w+'%'};
        wrap._getImageWidth=()=>w;
        function activate(){document.querySelectorAll('.resizeImage.selectedImage').forEach(x=>{if(x!==wrap)x.classList.remove('selectedImage')});wrap.classList.add('selectedImage');wrap.closest('.visualCard')?._selectImage?.(wrap);wrap.closest('.visualDocument')?.focus({preventScroll:true})}
        function full(){showImagePreview(img.getAttribute('src'),img.alt)}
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
function renderBody(n,host,trail=[n.id]){
    let pos=0;
    for(const m of n.body.matchAll(objectPattern())){
        markdown(n.body.slice(pos,m.index),host,trail);pos=m.index+m[0].length;
        const [raw,kind,id,flags,body]=m,t=resolve(id)||{id,kind,owner:n.id,title:id,number:''};
        const box=el('section','object');box.dataset.object=id;
        const h=el('div','objecthead');h.append(el('span','objnum',(kind==='equation'?'公式':kind==='figure'?'图':'表')+(t.number?' '+t.number:'')),el('div','spacer'));
        if(resolve(id)){h.append(btn('⋯',e=>menuAt(e,[...refMenu(t),['复制对象源码',()=>copy(raw)]])));context(box,()=>refMenu(t),()=>resolve(t.id))}
        box.append(h);
        if(kind==='equation'){const b=el('div','mathscroll');math(b,body.trim(),true);box.append(b)}
        else if(kind!=='table'||!renderAcademicTable(body,box,(raw,host)=>markdown(raw,host,trail))){const lines=body.split('\n');const cap=lines.shift();const b=el('div');markdown(lines.join('\n'),b,trail);const c=el('div','caption');markdown(cap,c,trail);if(kind==='table')box.append(c,b);else box.append(b,c)}
        host.append(box)
    }
    markdown(n.body.slice(pos),host,trail);
}
function annotationLocationIndex(){
    const index=new Map(db.blocks.map(n=>[n.id,[]]));
    for(const n of all())for(const m of n.body.matchAll(refPattern()))if(m[1]==='embed'&&index.has(m[2]))index.get(m[2]).push({owner:n.id,kind:'text',start:m.index,end:m.index+m[0].length});
    for(const note of db.blocks){const places=index.get(note.id);
        for(const b of objectNoteBindings(note)){const target=resolve(b.targetId);places.push({owner:target?.owner||b.targetId,kind:'object',targetId:b.targetId,binding:b})}
        for(const p of freeNotePlacements(note))places.push({owner:p.pageId,kind:'free',placementId:p.id,placement:p})
    }return index
}
function annotationLocations(note,index=null){return (index||annotationLocationIndex()).get(note.id)||[]}
let annotationSort='document', annotationTimeOrder=null, annotationOrderRequest=null;
try{if(localStorage.getItem(accountStoragePrefix+'wb:annotation-sort')==='time')annotationSort='time'}catch{}
function annotationOrderKey(){return JSON.stringify([currentWorkspace?.id,db?.revision])}
function sortedAnnotations(index=annotationLocationIndex()){
    const chapters=flat('thesis'),positions=new Map();
    chapters.forEach((n,i)=>{
        positions.set(n.id,[i,-1]);
        for(const m of n.body.matchAll(objectPattern())){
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
function annotationClipboardValue(text){
    if(!text.startsWith(ANNOTATION_CLIPBOARD))return null;
    try{const n=JSON.parse(text.slice(ANNOTATION_CLIPBOARD.length));return typeof n.body==='string'?n:null}catch{return null}
}
function clearAnnotationPlacement(n){delete n.annotation;delete n.textBindings;delete n.objectBindings;delete n.freePlacements}
// Keep the Markdown clipboard readable, with a private trailer for the
// selected annotations. Their content is snapshotted, not a live link.
const RANGE_NOTE_TRAILER='\n\n<!-- PaperEditer-range-annotations-v1:';
function rangeNoteClipboard(raw,notes,cut,map){
    if(!notes.length)return raw;
    return raw+RANGE_NOTE_TRAILER+encodeURIComponent(JSON.stringify({workspace:currentWorkspace?.id,cut,notes:notes.map(({note,binding})=>({id:note.id,body:note.body,floatSize:note.floatSize,binding:binding?{...binding,targetId:map.get(binding.targetId)||binding.targetId}:null}))}))+' -->'
}
function rangeNoteClipboardValue(text){
    text=objectTransferValue(text)?.raw||text.replace(/\r\n/g,'\n');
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
    const payload=annotationClipboardValue(text),internal=spaceOf(owner)!=='thesis';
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
function splitLegacyAnnotationPlacements(){
    const index=annotationLocationIndex(),edits=new Map();
    for(const n of [...db.blocks]){
        const places=annotationLocations(n,index);if(places.length<2)continue;
        const old=clone(n);
        places.forEach((place,i)=>{
            const note=i?annotationCopy(old):n;clearAnnotationPlacement(note);
            if(place.kind==='text'){
                const owner=find(place.owner);note.annotation={owner:place.owner};
                if(old.annotation?.owner===place.owner&&old.annotation.floatOffset)note.annotation.floatOffset=clone(old.annotation.floatOffset);
                if(i&&owner){if(!edits.has(owner.id))edits.set(owner.id,[]);edits.get(owner.id).push({...place,id:note.id})}
            }else if(place.kind==='object')note.objectBindings=[clone(place.binding)];else note.freePlacements=[clone(place.placement)]
        })
    }
    for(const [owner,positions] of edits){const n=find(owner);for(const p of positions.sort((a,b)=>b.start-a.start))n.body=n.body.slice(0,p.start)+'[[embed:'+p.id+']]'+n.body.slice(p.end)}
}
function annotationLocationMenu(note){
    const place=annotationLocations(note)[0];
    return place&&find(place.owner)?[['定位批注',()=>jumpAnnotation(note.id,place)]]:[]
}
function highlightNetworkTarget(target){
    if(!target)return;target.classList.add('networkJumpHighlight');
    target.scrollIntoView({block:'center',behavior:'instant'});
    setTimeout(()=>target.classList.remove('networkJumpHighlight'),3000)
}
function jumpAnnotation(center,place){
    const id=place.owner,note=find(center),dest=find(id);if(!dest||!note)return;
    recordNavigation();if(dialog.open)closeWorkbenchDialog();
    select(id,null,null,false,true);
    const pane=paneBox.children[active];
    ensureChapterOwner(pane,id);
    const belongs=el=>el.closest('.visualDocument')?._owner===id;
    const marker=[...pane.querySelectorAll(noteLabelSelector)].find(el=>el.dataset.noteId===center&&(place.kind==='text'?belongs(el):place.kind==='object'?el.dataset.targetId===place.targetId:el.dataset.placementId===place.placementId));
    if(!marker){showToast('原批注位置已不存在');return}
    const card=marker.closest('.visualCard');if(card?.classList.contains('folded'))card._setFolded?.(false);
    highlightNetworkTarget(marker);
    const doc=marker.closest('.visualDocument'),cards=[...doc?.querySelectorAll('.visualCard')||[]];
    alignLockedPeer(active,{owner:id,object:card?.dataset.object||null,index:cards.indexOf(card)});
    marker._openNote?.()
}
function renderAnnotationLocation(host,n,index=null){
    const place=annotationLocations(n,index)[0],dest=place&&find(place.owner);
    const key=JSON.stringify([place,dest&&label(dest)]);if(host.dataset.key===key)return;host.dataset.key=key;
    host.replaceChildren(dest?btn('定位批注 · '+label(dest),()=>jumpAnnotation(n.id,place),'annotationLocation'):el('span','muted','未放置'))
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
    const index=annotationLocationIndex(),notes=sortedAnnotations(index),entries=notes.map(n=>[n.id,n.body,blockLabel(n.body,180),annotationLocations(n,index),annotationLocations(n,index).map(p=>find(p.owner)&&label(find(p.owner)))]);
    const key=JSON.stringify([entries,trashEntries().length,search,db.annotationAuthors,annotationSort,annotationTimeOrder?.key,annotationTimeOrder?.indexing,annotationTimeOrder?.error]);if(host.dataset.key===key)return;host.dataset.key=key;
    const focusedId=host.contains(document.activeElement)&&document.activeElement.matches('.annotationRow')?document.activeElement.dataset.noteId:null;
    const actions=el('div','blockOverviewActions');actions.append(annotationSortControls(),btn('回收站'+(trashEntries().length?' ('+trashEntries().length+')':''),showTrash,'trashButton'));
    host.replaceChildren(actions);
    const list=el('div','annotationList');
    const query=search.trim().toLowerCase();
    for(const n of notes.filter(n=>!query||searchBodyText(n.body).toLowerCase().includes(query))){
        const row=el('article','blockcard annotationRow');row.dataset.noteId=n.id;bindAnnotationDelete(row,n.id);
        row.addEventListener('click',e=>{if(!e.target.closest('button'))row.focus({preventScroll:true})});
        row.append(btn(query?searchExcerpt(searchBodyText(n.body),query):blockLabel(n.body,180),()=>openAnnotationFromList(n.id),'annotationExcerpt'));const attribution=annotationAttribution(n.id);if(attribution)row.append(el('span','annotationAttribution',attribution));
        const loc=el('div','annotationLocationRow');renderAnnotationLocation(loc,n,index);loc.append(btn('删除',()=>deleteNode(n),'annotationDelete'));loc.lastChild.disabled=!canEditAnnotation(n.id);row.append(loc);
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
    pane._readingScrollTimer=setTimeout(()=>{pane._readingScrollTimer=null;if(!pane.isConnected||pane._restoringReading)return;capturePane(pane);rememberPosition()},100)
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
function scrollFullDocumentTarget(pi,id,object=null){
    const pane=paneBox.children[pi];if(!pane)return;
    pane._restoringReading=false;
    let target;
    if(panes[pi].history){pane.querySelector('.historyPageDiff')?._finishHistoryLoading?.();const section=[...pane.querySelectorAll('.historyDiffSection')].find(s=>s._viewportOwner===id&&!s._viewportNote);target=object?[...section?.querySelectorAll('.viewportDiffPart,.historicalFigureImage')||[]].find(g=>g._viewportPart?.id===object||g.dataset.subfigure===object):section}
    else{const doc=ensureChapterOwner(pane,id);target=object?[...doc?.querySelectorAll('[data-object]')||[]].find(e=>e.dataset.object===object):[...pane.querySelectorAll('.editableHeading')].find(e=>e.dataset.bindObject===id)||doc}
    if(target){target.closest('.visualCard')?._setFolded?.(false);highlightNetworkTarget(target);alignLockedPeer(pi,{owner:id,object});capturePane(pane);rememberPosition()}
}
function renderDocumentTitle(page,pi){
    const heading=el('div','editableHeading documentTitleHeading');heading.dataset.bindObject=DOCUMENT_ROOT;
    const input=el('input','editableTitle documentTitleInput');input.value=documentTitle();input.maxLength=1000;input.setAttribute('aria-label','文档标题');setEditorControlMode(input);
    bindCommittedTextInput(input,edit=>{const title=input.value.trim();if(!title||title===documentTitle())return;checkpoint(edit,DOCUMENT_ROOT);db.title=title;updateDocumentIdentity();change(false);renderNav()});
    input.addEventListener('blur',()=>{input.value=documentTitle()});heading.append(input);page.append(heading);
}
function switchPane(pi){
    if(!panes[pi]||pi===active)return;
    const old=panes[active],next=panes[pi],pane=paneBox.children[pi];
    if(!pane||pane._readingPane!==next){captureReading();active=pi;readingInteracted=true;renderNav();renderPanes(false,true);return}
    capturePane(paneBox.children[active]);active=pi;readingInteracted=true;
    for(const [i,p] of [...paneBox.children].entries())p.classList.toggle('activepane',i===pi);
    syncLiveComparison();
    if(view==='thesis'&&!old.history&&!next.history){
        const root=$('sideTools').querySelector('.documentRoot'),version=$('sideTools').querySelector('.navVersion');
        if(root)root.classList.toggle('selected',next.id===DOCUMENT_ROOT);
        for(const row of nav.querySelectorAll('.treeNavRow'))row.classList.toggle('selected',row.dataset.nodeId===next.id);
        if(version){version.textContent=(pi===0?'\u5de6\u9875':'\u53f3\u9875')+' \u00b7 '+versionText(next);version.title=version.textContent}
    }else renderNav();
    updateReviewToolbar();rememberPosition();
    if(!splitDesktop.matches&&next.history)restorePane(pane,next);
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
        if(retained.has(oldPanes[pi])){const pane=oldPanes[pi];pane.classList.toggle('activepane',active===pi);const bar=pane.querySelector(':scope > .toolbar');if(bar){bar.querySelector('.paneSwitch')?.remove();bar.querySelector('.closePane')?.remove();if(panes.length>1){bar.prepend(btn('切换 '+(pi===0?'右页':'左页'),()=>switchPane(1-pi),'mobileOnly paneSwitch'));bar.append(btn('关闭本页',()=>closePane(pi),'closePane'))}}return}
        const pane=el('section','pane'+(pi===active?' activepane':''));pane._readingPane=p;pane._readingId=p.id;pane.addEventListener('scroll',()=>{schedulePaneReading(pane);scheduleChapterWork(pane)},{passive:true});pane.addEventListener('pointerdown',()=>{if(active!==pi){captureReading();active=pi;for(let i=0;i<paneBox.children.length;i++)paneBox.children[i].classList.toggle('activepane',i===pi);renderNav();scheduleChapterWork(pane)}});
        if(p.history){pane.classList.add('historicalPane');pane._historyReadingKey=historyRenderKey(p.history);renderHistoricalPage(pane,p,pi);return}
        const toolbar=el('div','toolbar');const page=el('article','page');
        if(panes.length>1)toolbar.append(btn('切换 '+(pi===0?'右页':'左页'),()=>switchPane(1-pi),'mobileOnly paneSwitch'));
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
    rememberPosition();
    scheduleToolbarUpdate();
}
$('treeTab').onclick=()=>setView('thesis');$('blockTab').onclick=()=>setView('blocks');
$('drawer').onclick=()=>{$('sidebar').classList.toggle('open');$('overlay').classList.toggle('show')};$('overlay').onclick=mobileClose;
$('search').oninput=e=>{clearSearchJump();search=e.target.value;renderNav();if(view==='blocks')refreshAnnotationLists()};
$('clearSearch').onclick=()=>{const input=$('search');input.value='';input.dispatchEvent(new Event('input'));input.focus({preventScroll:true})};
$('newNode').onclick=()=>newNode(view);
$('dual').onclick=()=>{if(view==='blocks')return;captureReading();readingInteracted=true;if(panes.length===1){panes.push(makePane({id:(panes[0].id===DOCUMENT_ROOT||find(panes[0].id))?panes[0].id:defaultHomeLayout().panes[0].id,edit:false}));active=1}else{panes=[panes[active]];active=0}pageLocked=false;renderPanes();renderNav()};
$('refresh').onclick=()=>{if(dialog._commitNote)closeWorkbenchDialog();if(conflict){showSyncConflict();return}if(workspaceChanged||!db){load();return}if(currentWorkspace?.native&&db?.sourceError){showNativeSourceReview();return}syncNow(true)};$('closeDialog').onclick=()=>closeWorkbenchDialog();
$('saveVersion').onclick=markVersion;$('historyButton').onclick=()=>showHistory();
$('shortcutSettings').onclick=shortcutSettings;
async function openWorkspaceDialog(initialCatalog=null){
    if(dialog._commitNote)closeWorkbenchDialog();
    const d=showDialog('打开文件');
    const pathHelp=el('p','small',publicEditor?'\u9009\u62e9\u5df2\u5171\u4eab\u7684\u6587\u6863\u3002':'\u8f93\u5165\u670d\u52a1\u5668\u4e0a PE-TeX \u9879\u76ee\u76ee\u5f55\u6216 main.tex \u7684\u7edd\u5bf9\u8def\u5f84\u3002\u65b0\u5efa\u9879\u76ee\u9700\u6307\u5b9a\u8def\u5f84\u3002');
    d.append(pathHelp);
    const form=el('form','workspacePathForm'),input=el('input','workspacePath');input.type='text';input.required=true;input.autocomplete='off';input.autocapitalize='off';input.spellcheck=false;input.placeholder='C:\\projects\\paper\\main.tex';input.setAttribute('aria-label','\u6587\u6863\u6587\u4ef6\u8def\u5f84');
    const submit=el('button','','\u6253\u5f00');submit.type='submit';form.append(input,submit);d.append(form);
    const template=el('select');template.setAttribute('aria-label','\u65b0\u5efa\u9879\u76ee\u6a21\u677f');
    for(const [id,name] of [['article','Article'],['book','Book']]){const o=el('option',null,name);o.value=id;template.append(o)}
    const create=btn('\u65b0\u5efa\u9879\u76ee',()=>openPath(input.value,'new',catalogData?.nativeProfile?{template:template.value,blank:true}:{}));
    const nativeImport=btn('\u5bfc\u5165\u901a\u7528 LaTeX',()=>showToast('\u901a\u7528 LaTeX \u5bfc\u5165\u6682\u672a\u5b9e\u73b0'));
    const actions=el('div','workspaceFileActions');actions.append(template,create,nativeImport);d.append(actions);if(publicEditor){form.hidden=true;actions.hidden=true}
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
            if(dirty||conflict)throw new Error('当前工作区有未保存的内容，不能切换。');
            captureReading();await Promise.all([flushReading(),flushReviewWrite()]);
            const target=await api('/api/workspaces/'+mode,{path:path.trim(),...extra,...(publicEditor?{}:{browser:true})});
            window.location.assign(documentURL(target.id));
        }catch(e){message.textContent=e.message;input.disabled=submit.disabled=create.disabled=false;for(const button of list.querySelectorAll('button'))button.disabled=false}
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
            template.hidden=nativeImport.hidden=!native;
            create.textContent=native?'\u65b0\u5efa\u9879\u76ee':'\u65b0\u5efa\u6587\u4ef6';
            input.placeholder=native?'C:\\projects\\paper\\main.tex':'C:\\projects\\paper.json';
            pathHelp.textContent=native?'\u8f93\u5165\u9879\u76ee\u76ee\u5f55\u6216 main.tex \u7edd\u5bf9\u8def\u5f84\u3002\u65b0\u5efa\u65f6\u53ef\u7559\u7a7a\uff0c\u521b\u5efa\u7a7a\u767d\u9879\u76ee\u3002':'\u8f93\u5165 .json \u6587\u4ef6\u7edd\u5bf9\u8def\u5f84\u3002';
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
context(dialog,e=>dialog.querySelector('.historyList')?[]:simpleContextMenu(e),null,true);
dialog.addEventListener('close',()=>{if(!dialog.open){releaseReviewNoteRanges();clearNoteLabel();hideFloatingTools();$('menu').hidden=true;dialog._noteId=null}});
$('headerActions').onclick=toggleFloatingTools;
initFloatingTools();
dialog.addEventListener('cancel',e=>{if(dialog._commitNote){e.preventDefault();closeWorkbenchDialog()}});
document.addEventListener('pointerdown',e=>{
    if(!dialog.open||isActionSurface(e.target))return;
    const r=dialog.getBoundingClientRect();
    const imageBlank=dialog.querySelector('.imagePreviewActions')&&(e.target===dialog||e.target===$('dialogBody'));
    if(imageBlank||e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)closeWorkbenchDialog()
},true);
document.addEventListener('click',e=>{if(isActionSurface(e.target))return;$('menu').hidden=true;if(!e.target.closest('.resizeImage'))document.querySelectorAll('.selectedImage').forEach(x=>x.classList.remove('selectedImage'))});
const SHORTCUT_KEY='wb:tool-shortcuts:v2';
const combo=(key,alt=false,shift=false)=>({ctrl:true,alt,shift,key});
const defaultShortcuts={
    [MODE_TOOL]:combo('e',true),
    '剪切':combo('x'),'复制':combo('c'),'粘贴':combo('v'),
    '新建批注':combo('f'),
    '添加公式':{ctrl:false,alt:true,shift:false,key:'='},
    '复制交叉引用':combo('r',true),'撤销':combo('z'),'重做':combo('y'),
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
            for(const label of Object.keys(result))if(Object.hasOwn(saved,label)&&validShortcut(saved[label],label))result[label]=saved[label]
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
    toolShortcuts=clone(defaultShortcuts);for(const label of Object.keys(toolShortcuts))if(result.shortcuts&&Object.hasOwn(result.shortcuts,label)&&validShortcut(result.shortcuts[label],label))toolShortcuts[label]=result.shortcuts[label];updateShortcutHints();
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
async function collaborationDialog(){
    if(guestEditor){guestLoginDialog();return}
    const d=showDialog('设置');settingsTabs(d,'collaboration');
    const content=el('div','collaborationSettings');d.append(content);const generation=dialogPlacementVersion;
    const valid=()=>dialog.open&&generation===dialogPlacementVersion;
    const error=el('p','small');
    async function run(fn){try{error.textContent='';await fn()}catch(e){error.textContent=e.message}}
    if(publicEditor){
        await run(async()=>{
            content.append(el('h3','',collaborationSession.user.name));
            const old=accountField('当前密码','password'),next=accountField('新密码','password');content.append(el('h3','','修改密码'),old.wrap,next.wrap,btn('修改密码',()=>run(async()=>{if(db&&!await flushDocument())return;await api('/api/account/password',{oldPassword:old.input.value,password:next.input.value});location.reload()})),btn('退出登录',()=>run(async()=>{if(db&&!await flushDocument())return;await api('/api/auth/logout',{});location.reload()})));
        });content.append(error);return
    }
    let result;
    function render(){
        if(!valid())return;
        content.replaceChildren();const cfg=result.config;
        const admin=accountField('管理员显示名称','text',cfg.adminName);
        let savedAdmin=cfg.adminName;
        const adminSave=btn('保存名称',()=>run(async()=>{
            adminSave.disabled=true;try{const r=await api('/api/collaboration',{action:'config',config:{adminName:admin.input.value.trim()}});savedAdmin=r.config.adminName;admin.input.value=savedAdmin;showToast('已保存名称')}finally{syncAdmin()}
        }));
        function syncAdmin(){const dirty=admin.input.value.trim()!==savedAdmin;adminSave.disabled=!dirty||!admin.input.value.trim();adminSave.classList.toggle('active',!adminSave.disabled)}
        admin.input.addEventListener('input',syncAdmin);syncAdmin();
        content.append(el('h3','','管理员账号'),el('p','small','本机和受信任内网共用此身份，无需登录。'),admin.wrap,adminSave);
        content.append(el('h3','','协作账号'));
        const accounts=el('div','accountCards');content.append(accounts);
        function accountCard(user){
            const row=el('div','collaborationAccountRow');row.dataset.accountId=user.id;
            const name=accountField('用户名','text',user.name),password=accountPasswordField(user.password||'');
            const state=el('p','small'),hint=el('p','small');let busy=false;
            const savedName=()=>name.input.value.trim().normalize('NFKC');
            const passwordChanged=()=>password.input.value!==(user.password||'');
            const changed=()=>savedName()!==user.name||passwordChanged();
            async function update(values){
                busy=true;sync();try{
                    const r=await api('/api/collaboration',{action:'update',id:user.id,...values});
                    const updated=r.accounts.find(a=>a.id===user.id);Object.assign(user,updated);result.shareUrl=r.shareUrl;
                    if('name' in values)name.input.value=user.name;
                    if('password' in values){user.password=values.password;password.input.value=user.password;password.mask()}
                    showToast('已保存账号')
                }finally{busy=false;sync()}
            }
            const save=btn('保存',()=>run(async()=>{
                const values={};if(savedName()!==user.name)values.name=savedName();if(passwordChanged())values.password=password.input.value;
                if(Object.keys(values).length)await update(values)
            }));
            const share=btn('复制登录信息',()=>run(async()=>{
                const latest=await api('/api/collaboration/credentials?id='+encodeURIComponent(user.id));const a=latest.accounts[0];if(!a)throw new Error('账号不存在');
                await copy(loginCredentials(latest.shareUrl,a.name,a.password))
            }));
            const enable=btn(user.enabled?'停用':'启用',()=>run(()=>update({enabled:!user.enabled})));
            function sync(){
                const dirty=changed(),canSave=dirty&&!!savedName()&&(!passwordChanged()||password.input.value.length>=8&&password.input.value.length<=256);
                save.disabled=busy||!canSave;save.classList.toggle('active',!save.disabled);
                name.input.disabled=password.input.disabled=busy;for(const b of password.wrap.querySelectorAll('button'))b.disabled=busy;
                share.disabled=enable.disabled=busy;enable.textContent=user.enabled?'停用':'启用';
                share.textContent=user.password===null?'复制网址和账号':result.shareUrl?'复制登录信息':'复制账号和密码';
                state.textContent=user.enabled?'正常':'已停用';
                password.input.placeholder=user.password===null?'旧密码尚未记录，可输入或随机生成':'';
                hint.textContent=dirty?'有未保存修改，复制的是已保存的登录信息。':user.password===null?'旧密码不可逆，用户下次登录后自动记录；也可输入密码或随机生成后保存。':'';
                hint.hidden=!hint.textContent;
            }
            name.input.addEventListener('input',sync);password.input.addEventListener('input',sync);
            const actions=el('div','edittools');actions.append(save,share,enable);row.append(state,name.wrap,password.wrap,actions,hint);sync();return row
        }
        for(const user of result.accounts)accounts.append(accountCard(user));
        const name=accountField('新用户名'),password=accountPasswordField(randomAccountPassword());
        const create=btn('创建账号',()=>run(async()=>{
            const username=name.input.value.trim().normalize('NFKC'),secret=password.input.value;create.disabled=true;
            try{const r=await api('/api/collaboration',{action:'create',name:username,password:secret});result.shareUrl=r.shareUrl;const user=r.accounts.find(a=>a.name===username);accounts.append(accountCard({...user,password:secret}));name.input.value='';password.input.value=randomAccountPassword();password.mask();showToast('账号已创建')}finally{syncCreate()}
        }));
        function syncCreate(){create.disabled=!name.input.value.trim()||password.input.value.length<8||password.input.value.length>256;create.classList.toggle('active',!create.disabled)}
        name.input.addEventListener('input',syncCreate);password.input.addEventListener('input',syncCreate);syncCreate();
        const form=el('div','collaborationAccountRow');form.append(name.wrap,password.wrap,create);content.append(el('h3','','创建账号'),form,error)
    }
    await run(async()=>{const status=await api('/api/collaboration'),credentials=await api('/api/collaboration/credentials');result={...status,...credentials};render()});if(!result)content.append(error)
}
async function reviewReplica(id){
    const call=payload=>api('/api/collaboration',payload);
    try{
        const preview=await call({action:'sync-review',id});
        if(!preview.conflicts.length&&preview.status==='paused'){
            await call({action:'sync-review',id,versions:preview.versions,choices:{}});
            pollReplicaStatus();return;
        }
        const d=showDialog('处理公网副本冲突'),choices={},rows=el('div'),msg=el('p','small','请选择保留哪一侧的修改。无冲突修改将自动合并。');
        if(preview.status==='interrupted'&&!preview.conflicts.length)msg.textContent='上次写入结果无法确认，请核对文档后确认恢复同步。';
        d.append(msg,rows);
        const save=btn('应用合并',async()=>{
            save.disabled=true;
            try{const result=await call({action:'sync-review',id,versions:preview.versions,choices});
                if(result.status!=='synced'){msg.textContent='仍有冲突或新修改，请重新检查。';return}
                dialog.close();showToast('文档同步已恢复');pollReplicaStatus();
            }catch(e){msg.textContent=e.message}finally{save.disabled=false}
        });
        d.append(save);
        for(const c of preview.conflicts){
            const item=el('div','conflictItem'),diff=conflictDiff(c);
            item.append(el('h4','',c.label||c.key),diff.grid);
            const select=el('select');select.append(new Option('请选择',''),new Option('保留内网','local'),new Option('保留公网','remote'));
            diff.views.local.panel.querySelector('h4').textContent='内网本体';diff.views.remote.panel.querySelector('h4').textContent='公网副本';
            select.onchange=()=>{choices[c.key]=select.value;save.disabled=preview.conflicts.some(c=>!choices[c.key])};item.append(select);rows.append(item);
        }
        save.disabled=preview.conflicts.length>0;
    }catch(e){showToast(e.message)}
}
async function recoveryBranchDialog(item){
    const d=showDialog('\u7528\u6237\u72ec\u7acb\u7248\u672c'),body=el('div'),msg=el('p','small');d.append(msg,body);
    const request=(action,extra={})=>api('/api/collaboration',{action,side:item.side,id:item.document,key:item.key,...extra});
    const active=()=>d.isConnected&&dialog.open;
    const describe=el('p','small',item.name+' \u00b7 '+item.actor.name+' \u00b7 '+(item.side==='public'?'\u516c\u7f51':'\u5185\u7f51'));
    d.prepend(describe);
    const cases=el('div');d.append(el('h4','','\u539f\u59cb\u63d0\u4ea4\u4e0e\u5f02\u5e38\u8bb0\u5f55'),cases);
    try{
        const records=await request('branch-cases');if(!active())return;
        for(const record of records.items){
            const row=el('div','networkAddressRow'),download=btn('\u5bfc\u51fa\u590d\u73b0\u8d44\u6599',async()=>{
                download.disabled=true;try{const data=await request('branch-case',{case:record.id});downloadSyncDraft('recovery-'+record.id,data)}
                catch(e){msg.textContent=e.message}finally{download.disabled=false}
            });
            row.append(el('span','small',record.time+' \u00b7 '+record.status),download);cases.append(row);
        }
        if(!item.active){msg.textContent='\u5df2\u5f52\u6863\uff0c\u539f\u59cb\u63d0\u4ea4\u4ecd\u7136\u4fdd\u7559\u3002';return}
        const preview=await request('branch-review');if(!active())return;
        if(preview.error){msg.textContent='\u5408\u5e76\u7a0b\u5e8f\u5f02\u5e38\uff0c\u72ec\u7acb\u7248\u672c\u4ecd\u53ef\u4fdd\u5b58\u3002';return}
        msg.textContent='\u53ef\u9009\u62e9\u51b2\u7a81\u9879\u5408\u5e76\u3002\u539f\u59cb\u7248\u672c\u548c\u8bb0\u5f55\u4e0d\u4f1a\u88ab\u5220\u9664\u3002';
        const choices={},save=btn('\u786e\u8ba4\u5408\u5e76',async()=>{
            save.disabled=true;
            try{
                const r=await request('branch-review',{versions:preview.versions,choices});
                if(r.status==='merged'){showToast('\u72ec\u7acb\u7248\u672c\u5df2\u5408\u5e76');dialog.close();return}
                msg.textContent='\u6709\u65b0\u4fee\u6539\u6216\u5c1a\u6709\u51b2\u7a81\uff0c\u8bf7\u91cd\u65b0\u9884\u89c8\u3002';
                body.append(btn('\u91cd\u65b0\u9884\u89c8',()=>recoveryBranchDialog(item)));
            }catch(e){msg.textContent=e.message}finally{save.disabled=false}
        });
        for(const c of preview.conflicts){
            const row=el('div','conflictItem'),diff=conflictDiff(c);
            diff.views.local.panel.querySelector('h4').textContent='\u7528\u6237\u72ec\u7acb\u7248\u672c';
            diff.views.remote.panel.querySelector('h4').textContent='\u5171\u4eab\u7248\u672c';
            const select=el('select');
            select.append(new Option('\u8bf7\u9009\u62e9',''),new Option('\u4fdd\u7559\u7528\u6237\u7248\u672c','local'),new Option('\u4fdd\u7559\u5171\u4eab\u7248\u672c','remote'));
            select.onchange=()=>{choices[c.key]=select.value;save.disabled=preview.conflicts.some(c=>!choices[c.key])};
            row.append(el('h4','',c.label||c.key),diff.grid,select);body.append(row);
        }
        save.disabled=preview.conflicts.length>0;body.append(save);
    }catch(e){msg.textContent=e.message}
}

function renderedAccountConflict(c){
    if(!c.rendered)return conflictDiff(c);
    const a=c.rendered.local,b=c.rendered.remote;
    const grid=el('div','conflictDiffGrid renderedConflictGrid'),views={};
    for(const [side,value] of [['local',a],['remote',b]]){
        const panel=el('div','conflictDiffPanel'),pre=el('div','renderedConflictBody');
        panel.append(el('h4'),pre);grid.append(panel);views[side]={panel,pre};
        if(value===null)pre.append(el('p','conflictEmpty','（此版本不存在）'));
        else if(value.deleted)pre.append(el('p','conflictEmpty','（此版本已删除批注）'));
    }
    const pairs=historyPartPairs(visualParts(a?.body||''),visualParts(b?.body||''));
    const changed=pairs.map(({a,b})=>!a||!b||a.raw!==b.raw);
    const visible=changed.map((v,i)=>v||changed[i-1]||changed[i+1]);
    const render=(part,changed)=>{
        const node=historyRenderedPart(part);
        // Conflicts may concern a different document or a divergent
        // commit. Never show an unrelated current-workspace image.
        for(const img of node.querySelectorAll('img')){
            const placeholder=el('span','conflictImagePlaceholder','〔图像：'+(img.alt||'见图题')+'〕');
            img.replaceWith(placeholder);
        }
        if(changed)node.classList.add('renderedConflictChanged');
        return node;
    };
    if(a?.title!==b?.title)for(const [side,value] of [['local',a],['remote',b]]){
        if(value)views[side].pre.append(el('h3','renderedConflictChanged',value.title));
    }
    function appendPairs(all){
        let skipped=0;
        const flush=()=>{if(!skipped)return;for(const side of ['local','remote'])views[side].pre.append(el('p','conflictOmitted','… '+skipped+' 段相同内容 …'));skipped=0};
        pairs.forEach((pair,i)=>{
            if(!all&&!visible[i]){skipped++;return}flush();
            for(const [side,part] of [['local',pair.a],['remote',pair.b]]){
                if(part)views[side].pre.append(render(part,changed[i]));
                else views[side].pre.append(el('p','conflictEmpty','（此处无对应内容）'));
            }
        });
        flush();
    }
    appendPairs(false);
    const controls=el('div','renderedConflictControls');
    if(visible.some(v=>!v)){
        let full=false;
        const toggle=btn('展开相同段落',()=>{
            full=!full;toggle.textContent=full?'仅显示差异':'展开相同段落';
            for(const [side,value] of [['local',a],['remote',b]]){
                views[side].pre.replaceChildren();
                if(value===null)views[side].pre.append(el('p','conflictEmpty','（此版本不存在）'));
                else{
                    if(value.deleted)views[side].pre.append(el('p','conflictEmpty','（此版本已删除批注）'));
                    if(a?.title!==b?.title)views[side].pre.append(el('h3','renderedConflictChanged',value.title));
                }
            }
            appendPairs(full);
        });
        controls.append(toggle);
    }
    if(!changed.some(Boolean)&&a?.title===b?.title&&a?.deleted===b?.deleted)
        controls.append(el('p','small','正文渲染一致；文件可能存在批注属性或源码结构差异。'));
    const details=el('details','renderedConflictSource'),summary=el('summary','','查看原始文件（高级）');
    details.append(summary);
    details.addEventListener('toggle',()=>{if(details.open&&details.children.length===1){
        const raw=conflictDiff(c);
        raw.views.local.panel.querySelector('h4').textContent='共享版本';
        raw.views.remote.panel.querySelector('h4').textContent='账户副本';
        details.append(raw.grid);
    }});
    controls.append(details);
    return {grid,views,controls};
}
async function reviewAccountSync(item){
    const d=showDialog('账户同步冲突'),body=el('div'),msg=el('p','small');d.append(msg,body);
    const request=(extra={})=>api('/api/account-sync',{action:'review',side:item.side,id:item.document,key:item.key,...extra});
    try{
        const preview=await request();if(!d.isConnected)return;
        if(!preview.conflicts?.length){msg.textContent=preview.detail||accountSyncLabels[preview.status]||preview.status;return}
        const choices={},save=btn('确认合并',async()=>{
            save.disabled=true;
            try{const result=await request({versions:preview.versions,choices});
                if(result.status==='synced'){dialog.close();showToast('已同步');return}
                msg.textContent=result.detail||'版本已变化或仍有冲突，请重新检查';body.append(btn('重新检查',()=>reviewAccountSync(item)));
            }catch(e){msg.textContent=e.message}finally{save.disabled=false}
        });
        msg.textContent=item.name+' · '+item.actor.name+' · 请选择每个冲突文件要保留的版本（高亮为不同内容，相同段落默认折叠）';
        for(const c of preview.conflicts){
            const row=el('div','conflictItem'),diff=renderedAccountConflict(c),select=el('select');
            diff.views.local.panel.querySelector('h4').textContent='共享版本';diff.views.remote.panel.querySelector('h4').textContent='账户副本';
            select.append(new Option('请选择',''),new Option('保留共享版本','local'),new Option('保留账户副本','remote'));
            select.onchange=()=>{choices[c.key]=select.value;save.disabled=preview.conflicts.some(c=>!choices[c.key])};
            row.append(el('h4','',c.label||c.key),diff.grid);if(diff.controls)row.append(diff.controls);row.append(select);body.append(row);
        }
        save.disabled=true;body.append(save);
    }catch(e){msg.textContent=e.message}
}
function accountSyncPanel(){
    const panel=el('section','networkSettingsSection'),list=el('div'),msg=el('p','small');
    const refresh=async()=>{
        try{const r=await api('/api/account-sync');list.replaceChildren();msg.textContent=r.publicUnavailable?'公网服务暂不可用':'';
            for(const item of r.items){const row=el('div','networkAddressRow');row.append(el('span','small',item.name+' · '+item.actor.name+' · '+(item.side==='public'?'公网':'本地')+' · '+(accountSyncLabels[item.status]||item.status)));if(['paused','conflict','interrupted'].includes(item.status))row.append(btn('处理',()=>reviewAccountSync(item)));list.append(row)}
            if(!r.items.length)list.append(el('p','small','暂无账户副本'));
        }catch(e){msg.textContent=e.message}
    };
    panel.append(el('h3','','账户副本同步'),el('p','small','各账户独立保存，无冲突自动同步；冲突由管理员处理。'),btn('刷新',refresh),msg,list);refresh();return panel;
}
function recoveryBranchesPanel(){
    const panel=el('section','networkSettingsSection'),list=el('div'),msg=el('p','small');
    const refresh=async()=>{
        try{
            const r=await api('/api/collaboration',{action:'branch-list'});if(!list.isConnected)return;
            list.replaceChildren();msg.textContent=r.publicUnavailable?'\u516c\u7f51\u5206\u652f\u5217\u8868\u6682\u4e0d\u53ef\u7528\u3002':'';
            for(const item of r.items){
                const row=el('div','networkAddressRow'),where=item.side==='public'?'\u516c\u7f51':'\u5185\u7f51';
                row.append(el('span','small',item.name+' \u00b7 '+item.actor.name+' \u00b7 '+where+' \u00b7 '+(item.active?'\u5f85\u5408\u5e76':'\u5df2\u5f52\u6863')+' ('+item.cases+')'),btn(item.active?'\u5904\u7406':'\u67e5\u770b',()=>recoveryBranchDialog(item)));
                list.append(row);
            }
            if(!r.items.length)list.append(el('p','small','\u6682\u65e0\u72ec\u7acb\u7248\u672c\u6216\u5f02\u5e38\u8bb0\u5f55\u3002'));
        }catch(e){msg.textContent=e.message}
    };
    panel.append(el('h3','','\u7528\u6237\u72ec\u7acb\u7248\u672c'),el('p','small','\u5404\u8d26\u53f7\u72ec\u7acb\u7f16\u8f91\uff0c\u4e0d\u81ea\u52a8\u5408\u5165\u5171\u4eab\u7248\u672c\u3002\u7531\u7ba1\u7406\u5458\u786e\u8ba4\u53d1\u5e03\u3002'),btn('\u5237\u65b0',refresh),msg,list);
    refresh();return panel;
}
async function serviceSettingsDialog(){
    const d=showDialog('设置');
    settingsTabs(d,'service');
    const generation=dialogPlacementVersion;
    const panel=el('div','collaborationSettings networkSettings');d.append(panel);
    const message=el('p','small','正在读取服务设置...');panel.append(message);
    const valid=()=>d.isConnected&&dialog.open&&generation===dialogPlacementVersion;
    const request=(body,endpoint='/api/settings/service')=>api(endpoint,body);
    try{
        const data=await request();
        if(!d.isConnected||!dialog.open||generation!==dialogPlacementVersion)return;
        message.textContent=data.buildType==='release'?'发行版':'开发版';
        const local=el('section','networkSettingsSection');local.append(el('h3','','管理服务'));
        const mode=el('select'),port=el('input');
        mode.append(new Option('自动选择端口','auto'),new Option('固定端口','fixed'));
        mode.value=data.service.portMode;mode.setAttribute('aria-label','端口模式');
        port.type='number';port.min=1024;port.max=65535;port.value=data.service.preferredPort;port.setAttribute('aria-label','端口');
        const msg=el('p','small','修改端口后下次启动生效。');
        const save=btn('保存管理服务设置',async()=>{
            save.disabled=true;
            try{await request({portMode:mode.value,preferredPort:Number(port.value)});msg.textContent='已保存，下次启动生效。'}
            catch(e){msg.textContent=e.message}finally{save.disabled=false}
        });
        const controls=el('div','networkPortRow');controls.append(mode,port);
        const exit=btn('停止服务',async()=>{
            if(!confirm('请确认其他窗口和设备已保存。停止后管理服务和协作服务都将关闭，所有设备断开连接。需要在服务器电脑或通过其他管理工具重新启动。继续？'))return;
            exit.disabled=true;
            try{
                if(db&&!(await flushDocument()))throw new Error('请先完成保存');
                await request({},'/api/settings/stop');
                syncEvents?.close();
                msg.textContent='服务已停止。可关闭网页，再次点击 PaperEditer 启动。';
                for(const control of panel.querySelectorAll('button,input,select'))control.disabled=true;
            }catch(e){msg.textContent=e.message;exit.disabled=false}
        });
        const address='http://127.0.0.1:'+data.port,locationRow=el('div','networkAddressRow');locationRow.append(el('span','small','当前监听：'+address),btn('复制地址',()=>copy(address)));
        local.append(el('p','small','完整管理权限，无需登录。仅监听回环地址，外部访问由独立转发工具控制；不要公开此端口。'),controls,locationRow);
        const localActions=el('div','networkActions');localActions.append(save,msg);local.append(localActions);panel.append(local);
        if(nativeProfile)panel.append(accountSyncPanel());
        if(!collaborationAvailable){const process=el('section','networkSettingsSection');process.append(exit);panel.append(process);return}
        const remote=await api('/api/collaboration');if(!valid())return;
        const cfg=remote.config,section=el('section','networkSettingsSection');section.append(el('h3','','协作服务'));
        const enable=el('input');enable.type='checkbox';enable.checked=cfg.enabled;const line=el('label','accountEnable');line.append(enable,el('span','','启用协作服务'));
        const publicPort=accountField('监听端口','number',String(cfg.port)),url=accountField('外部访问地址（选填）','url',cfg.publicUrl);url.input.placeholder='留空自动识别';
        const result=el('p','small',remote.running?'协作服务运行中':'协作服务未启动'),observed=el('span','small');
        let externalAddress='';
        const copyExternal=btn('复制外部访问地址',async()=>{try{updateExternal(await api('/api/collaboration'));if(externalAddress)await copy(externalAddress.replace(/\/+$/,'')+'/')}catch(e){result.textContent=e.message}});
        const externalRow=el('div','networkAddressRow');externalRow.append(observed,copyExternal);
        function updateExternal(state){externalAddress=state.shareUrl||state.config.publicUrl||state.observedUrl||'';observed.textContent=(state.config.publicUrl?'手动地址：':'自动识别地址：')+(externalAddress||'尚未识别');copyExternal.disabled=!externalAddress}
        updateExternal(remote);
        const guest=el('input');guest.type='checkbox';guest.checked=cfg.anonymousEnabled;const guestLabel=el('label','accountEnable');guestLabel.append(guest,el('span','','允许匿名查看及批注'));
        const guestInfo=el('p','small','开启后访客无需登录即可查看所有已共享文档及添加批注。');
        const apply=btn('保存并应用',async()=>{if(guest.checked&&!cfg.anonymousEnabled&&!confirm('开启后，所有已共享的文档均可匿名查看及批注。继续？'))return;apply.disabled=true;try{const r=await api('/api/collaboration',{action:'config',config:{enabled:enable.checked,port:Number(publicPort.input.value),publicUrl:url.input.value.trim(),anonymousEnabled:guest.checked}});result.textContent=r.running?'协作服务运行中，设置已应用':'协作服务已关闭，设置已保存';url.input.value=r.config.publicUrl;updateExternal(r);Object.assign(cfg,r.config);if(r.running&&!r.config.publicUrl&&!r.observedUrl)alert('配置好反向代理后，建议手动访问一次外部登录页以自动识别网址，或手动输入外部访问地址。')}catch(e){result.textContent=e.message}finally{apply.disabled=false}});
        const remoteActions=el('div','networkActions');remoteActions.append(apply,result);
        section.append(line,publicPort.wrap,url.wrap,externalRow,guestLabel,guestInfo,remoteActions);panel.append(section);
        if(remote.replica){
            const syncPanel=el('section','networkSettingsSection'),info=el('div'),actions=el('div','networkActions');
            syncPanel.append(el('h3','','公网副本同步'),el('p','small','本体保留在内网。公网副本每 10 秒同步；冲突仅暂停对应文档，不影响双方保存。'),actions,info);
            panel.append(syncPanel);
            const call=payload=>api('/api/collaboration',payload);
            let syncState=remote;
            async function refresh(payload){
                try{syncState=payload?await call(payload):await api('/api/collaboration');if(info.isConnected)draw()}
                catch(e){info.prepend(el('p','small',e.message))}
            }
            function draw(){
                const r=syncState.replica;if(!r)return;
                actions.replaceChildren(btn('刷新',()=>refresh()),btn('立即同步',()=>refresh({action:'sync-now'})),
                    btn(r.paused?'恢复同步':'暂停同步',()=>refresh({action:r.paused?'sync-resume':'sync-pause'})));
                info.replaceChildren(el('p','small',r.error?'运行错误：'+r.error:r.paused?'同步已暂停':syncState.running?'自动同步已启用':'公网服务未启动'));
                for(const doc of syncState.documents){
                    const state=r.documents[doc.id],labels={synced:'已同步',retrying:'自动重试中',paused:'待处理冲突',interrupted:'同步中断',missing:'副本缺失',uninitialized:'等待初始化',error:'同步失败'};
                    const row=el('div','networkAddressRow');
                    const h=state?.history,history=h&&!h.done?' · 历史同步中'+(Number.isInteger(h.remaining)&&h.total?'（'+(h.total-h.remaining)+'/'+h.total+'）':''):'';
                    row.append(el('span','small',doc.name+(doc.shared===false?' · 未共享':'')+' · '+(labels[state?.status]||'等待同步')+history));
                    if(['paused','interrupted'].includes(state?.status))row.append(btn('处理',()=>reviewReplica(doc.id)));
                    info.append(row);
                }
            }
            draw();
        }
        if(!nativeProfile)panel.append(recoveryBranchesPanel());
        const process=el('section','networkSettingsSection');process.append(exit);panel.append(process);
    }catch(e){message.textContent=e.message||'无法读取服务设置。'}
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
updateShortcutHints();
document.addEventListener('keydown',e=>{
    if(e.target.closest?.('#bundleImportDialog')||document.querySelector('#bundleImportDialog[open]:not(.bundleModeless)'))return;
    const previewCopy=dialog.open&&dialog.querySelector('.imagePreviewCopy');
    if(previewCopy&&!e.defaultPrevented&&!e.isComposing&&e.keyCode!==229&&(e.ctrlKey||e.metaKey)&&!e.altKey&&!e.shiftKey&&e.key.toLowerCase()==='c'){
        e.preventDefault();e.stopImmediatePropagation();if(!e.repeat)previewCopy.click();return
    }
    if(e.defaultPrevented||e.isComposing||e.keyCode===229||!db||e.target.closest?.('.shortcutList'))return;
    const key=e.key.toLowerCase(),matches=s=>s&&s.ctrl===(e.ctrlKey||e.metaKey)&&s.alt===e.altKey&&s.shift===e.shiftKey&&s.key===key;
    let label=Object.keys(toolShortcuts).find(k=>matches(toolShortcuts[k]));
    if(!label&&shortcutLabel(toolShortcuts['重做'])==='Ctrl+Y'&&(e.ctrlKey||e.metaKey)&&e.shiftKey&&!e.altKey&&key==='z')label='重做';
    if(!label)return;
    if(reviewShortcutTools.has(label)){
        if(dialog.open||document.querySelector('#bundleImportDialog[open]')||e.target.closest?.('input:not(.editableTitle),textarea,select,#menu,#exportPanel,.ML__keyboard'))return;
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
    if(sectionRow&&nav.contains(sectionRow)&&['复制','粘贴'].includes(label)){
        e.preventDefault();e.stopImmediatePropagation();if(e.repeat)return;
        const h=panes[active]?.history,id=sectionRow.dataset.nodeId;
        if(h){const target=historyTargetDoc(h),base=h.comparison?h.comparison.doc:h.past,source=target.thesis.some(n=>n.id===id)?target:base,n=source.thesis.find(n=>n.id===id);if(label==='复制'&&n)copySection(n,source);else showToast('历史版本只读')}
        else {const n=find(id);if(n){if(label==='复制')copySection(n);else pasteSection(n)}}
        return
    }
    if(label==='复制'&&(historicalSelection()||historicalObjectClipboard(document))&&matches(defaultShortcuts[label]))return;
    if(label==='添加公式'){
        if(e.target.closest?.('input,textarea,select,math-field')||dialog.open&&!dialog.querySelector('.visualDocument')||(!dialog.open&&panes[active]?.history))return;
        e.preventDefault();e.stopImmediatePropagation();if(!e.repeat)toolbarAction(label);return
    }
    if(label===MODE_TOOL){
        if(dialog.open&&!dialog.querySelector('.visualDocument'))return;
        e.preventDefault();e.stopImmediatePropagation();if(!e.repeat)toggleEditMode();return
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
    if(e.target.closest?.('#bundleImportDialog')||document.querySelector('#bundleImportDialog[open]:not(.bundleModeless)'))return;
    if(dialog.open&&!e.defaultPrevented&&editorEnterAction(e)==='save'&&!e.composedPath().some(x=>x.tagName==='MATH-FIELD')){
        if(!e.target.closest('button:not(.figureImageGap,.figureRowBreak)')&&dialog.contains(e.target)){e.preventDefault();closeWorkbenchDialog();return}
    }
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'){e.preventDefault();if(currentWorkspace?.history)markVersion();else if(conflict)showSyncConflict();else if(syncNeeded&&!dialog.open)syncNow(true);else save()}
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
    if(e.target.closest?.('#bundleImportDialog')||document.querySelector('#bundleImportDialog[open]:not(.bundleModeless)'))return;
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
let bundleImportSession=null;
const bundleDialog=el('dialog');bundleDialog.id='bundleImportDialog';document.body.append(bundleDialog);
bundleDialog.addEventListener('cancel',e=>{e.preventDefault();bundleImportSession?.cancel?.()});
function bundleImportPanel(title,modeless){
    if(bundleDialog.open)bundleDialog.close();
    bundleDialog.classList.toggle('bundleModeless',modeless);bundleDialog.classList.remove('bundleCollapsed');
    bundleDialog.replaceChildren(el('h2','',title));
    if(modeless)bundleDialog.show();else bundleDialog.showModal();
    return bundleDialog
}
async function showBundleImport(){
    if(publicEditor)return;
    if(bundleImportSession){bundleDialog.focus();showToast('请先完成或取消当前导入');return}
    if(reviewBusy||!reviewConfirmLoss())return;
    if(!await flushDocument())return;
    const workspace=currentWorkspace?.id;
    if(!workspace)return;
    const d=showDialog('导入 PaperEditer 文档包');
    const file=el('input');file.type='file';file.accept='.zip,application/zip';
    const mode=el('select');
    for(const [value,label] of [['merge','选择历史基准并合并'],['replace','覆盖当前版本'],...(!publicEditor?[['new','作为独立文档打开']]:[])]){
        const option=el('option','',label);option.value=value;mode.append(option)
    }
    d.append(file,mode,el('p','small','当前修改会自动保存。覆盖期间禁止编辑；合并期间可继续编辑。'));
    const next=btn('继续',async()=>{
        if(!file.files[0]){showToast('请选择文档包');return}
        next.disabled=true;
        const selected=file.files[0],kind=mode.value;
        if(!await flushDocument()||workspace!==currentWorkspace?.id||!dialog.open||!d.contains(file)){next.disabled=false;return}
        const session={workspace,kind,token:null,closed:false};
        bundleImportSession=session;
        dialog.close();
        const panel=bundleImportPanel(kind==='merge'?'合并导入':'导入文档包',kind==='merge');
        const message=el('p','small','上传并校验资源…'),controls=el('div'),result=el('div');
        panel.append(message,controls,result);
        const controller=new AbortController();
        const cancel=async()=>{
            if(session.closed||session.applying)return;
            session.closed=true;controller.abort();
            if(bundleImportSession===session)bundleImportSession=null;
            if(session.token&&workspace===currentWorkspace?.id)try{await api('/api/bundle/import',{token:session.token,cancel:true})}catch(e){console.warn(e)}
            if(panel.contains(message)&&bundleDialog.open)bundleDialog.close();
        };
        session.cancel=cancel;
        controls.append(btn('取消导入',cancel));
        if(kind==='merge')controls.append(btn('收起 / 展开合并面板',()=>bundleDialog.classList.toggle('bundleCollapsed')));
        const valid=()=>!session.closed&&bundleImportSession===session&&bundleDialog.open&&workspace===currentWorkspace?.id;
        const call=(params)=>api('/api/bundle/import',{token:session.token,mode:kind,...params});
        try{
            const response=await fetch(mountedURL('/api/bundle/upload'),{method:'POST',headers:{'Content-Type':'application/octet-stream',...documentHeaders(workspace)},body:selected,signal:controller.signal});
            const uploaded=await response.json();
            if(!response.ok)throw new Error(uploaded.error||'上传失败');
            session.token=uploaded.token;
            if(!valid()){if(workspace===currentWorkspace?.id)await call({cancel:true});return}
            message.textContent=selected.name+' · 导出时间 '+(uploaded.exportedAt||'未知');
            if(kind==='new'){
                const path=el('input');path.placeholder='新文档的绝对 .json 路径';path.style.width='100%';
                const dir=currentWorkspace.path?.replace(/[^/\\]+$/,'')||'';
                path.value=dir+selected.name.replace(/\.zip$/i,'')+'.json';
                result.append(path,btn('创建独立文档',async()=>{
                    try{
                        session.applying=true;await captureReading();await flushReading();
                        const r=await call({path:path.value.trim()});session.closed=true;bundleImportSession=null;bundleDialog.close();
                        window.location.assign(documentURL(r.id));showToast('已创建 '+r.path)
                    }catch(e){session.applying=false;showToast(e.message)}
                }));return
            }
            let base=null,choices={},plan=null,generation=0;
            const fields=el('div'),summary=el('p','small'),apply=btn(kind==='merge'?'确认合并':'确认覆盖',async()=>{
                if(!plan||plan.conflicts.length||!valid())return;
                apply.disabled=true;
                try{
                    if(!await flushDocument()||!valid())return;
                    if(db.revision!==plan.revision){choices={};showToast('当前版本已变化，请重新预览');await preview();return}
                    session.applying=true;
                    // The short final transaction is modal, while the entire
                    // merge preview and conflict selection remain modeless.
                    if(kind==='merge'){bundleDialog.close();bundleDialog.classList.remove('bundleModeless');bundleDialog.showModal()}
                    const previous=await historySnapshot(workspace,plan.before);
                    const r=await call({base,choices,revision:plan.revision,commit:true});
                    if(r.conflicts.length){session.applying=false;await preview();return}
                    session.closed=true;bundleImportSession=null;bundleDialog.close();
                    await syncNow(true);
                    if(r.changed)openLiveDiff({id:plan.before,time:new Date().toISOString(),message:'导入前版本'},previous,true);
                    showToast(r.changed?'导入已完成':'内容无变化');
                }catch(e){session.applying=false;if(e.status===409){choices={};await syncNow(true);await preview()}else showToast(e.message)}
                finally{if(valid()){session.applying=false;if(kind==='merge'&&!bundleDialog.classList.contains('bundleModeless')){bundleDialog.close();bundleDialog.classList.add('bundleModeless');bundleDialog.show()}apply.disabled=!plan||!!plan.conflicts.length}}
            });
            apply.disabled=true;
            const localAll=btn('全部保留当前',()=>bulk('local')),remoteAll=btn('全部采用导入',()=>bulk('remote'));
            localAll.hidden=remoteAll.hidden=true;
            function bulk(side){for(const c of plan?.conflicts||[])choices[c.key]=side;preview()}
            async function preview(){
                if(!valid()||kind==='merge'&&!base)return;
                const sequence=++generation;apply.disabled=true;fields.replaceChildren(el('p','small','计算合并结果…'));
                try{
                    if(!await flushDocument()||!valid())return;
                    if(plan&&plan.revision!==db.revision){choices={};showToast('当前版本已变化，已重新计算合并')}
                    const p=await call({base,choices,revision:db.revision});
                    if(sequence!==generation||!valid())return;
                    plan=p;fields.replaceChildren();
                    const current=editableSnapshot();
                    const changes=['thesis','blocks'].reduce((count,space)=>{
                        const before=new Map(current[space].map(n=>[n.id,n]));
                        const after=new Map(p.state[space].map(n=>[n.id,n]));
                        return count+[...new Set([...before.keys(),...after.keys()])].filter(id=>!syncEqual(before.get(id),after.get(id))).length
                    },0);
                    summary.textContent='预计变化 '+changes+' 个章节或批注；'+p.conflicts.length+' 项冲突。';
                    for(const c of p.conflicts){
                        const row=el('section','conflictItem');row.append(el('h3','',c.label));
                        const {grid,views}=conflictDiff(c,true);
                        for(const [side,label] of [['local','当前版本'],['remote','导入版本']])views[side].panel.append(btn('采用'+label,()=>{choices[c.key]=side;preview()}));
                        row.append(grid);fields.append(row)
                    }
                    localAll.hidden=remoteAll.hidden=!p.conflicts.length;apply.disabled=!!p.conflicts.length;
                }catch(e){if(valid()){plan=null;summary.textContent=e.message;fields.replaceChildren(btn('重新预览',preview))}}
            }
            if(kind==='merge'){
                const select=el('select'),filter=el('select'),more=btn('加载更多历史',fetchMore),rows=[];
                select.setAttribute('aria-label','共同基准版本');select.style.width='100%';
                for(const [value,label] of [['all','全部版本'],['named','命名版本'],['exports','导出版本']]){
                    const option=el('option','',label);option.value=value;filter.append(option)
                }
                filter.value='exports';
                function draw(){
                    const placeholder=el('option','','请选择发给对方的历史版本');placeholder.value='';select.replaceChildren(placeholder);
                    for(const e of rows){
                        if(filter.value==='exports'&&!e.exportTags?.length||filter.value==='named'&&!e.tag&&!e.exportTags?.length)continue;
                        const names=e.exportTags?.length?e.exportTags.map(t=>t.name):[e.tag?.name||e.message||'自动保存'];
                        for(const label of names){const o=el('option','',label+' · '+new Date(e.time).toLocaleString()+' · '+e.id.slice(0,8));o.value=e.id;select.append(o)}
                    }
                    select.value=base||'';
                }
                async function fetchMore(){
                    more.disabled=true;
                    try{const r=await api(historyURL('/api/history',{offset:rows.length,limit:100}));if(!valid())return;rows.push(...r.items);more.hidden=!r.more;draw()}catch(e){showToast(e.message)}finally{more.disabled=false}
                }
                filter.onchange=draw;select.onchange=()=>{base=select.value||null;choices={};plan=null;apply.disabled=true;preview()};
                result.append(el('h3','','选择共同基准版本'),filter,select,more,btn('查看基准版本 Diff',async()=>{
                    if(!base)return;
                    try{
                        const entry=rows.find(x=>x.id===base),past=await historySnapshot(workspace,base);
                        if(valid()&&entry)openLiveDiff(entry,past);
                    }catch(e){showToast(e.message)}
                }));
                await fetchMore();
            }
            result.append(summary,localAll,remoteAll,fields,apply);
            if(kind==='replace')await preview();
        }catch(e){if(valid())message.textContent=e.message}
    });d.append(next);
}
bundleDialog.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();bundleImportSession?.cancel?.()}e.stopPropagation()});
bundleDialog.addEventListener('close',()=>{if(bundleImportSession&&!bundleImportSession.applying&&!bundleDialog.open)bundleImportSession.cancel?.()});
const shareButton=btn('分享',shareDocumentDialog);shareButton.id='shareButton';shareButton.hidden=true;$('shortcutSettings').before(shareButton);
const exportButton=btn('导出',()=>{exportPanel.hidden=!exportPanel.hidden;exportButton.setAttribute('aria-expanded',String(!exportPanel.hidden));if(!exportPanel.hidden){positionExportPanel();pollExports()}});
exportButton.id='exportButton';exportButton.hidden=true;
exportButton.setAttribute('aria-haspopup','true');
exportButton.setAttribute('aria-expanded','false');
exportButton.setAttribute('aria-controls','exportPanel');
$('shortcutSettings').before(exportButton);
const exportPanel=el('section');exportPanel.id='exportPanel';exportPanel.hidden=true;
exportPanel.setAttribute('aria-label','导出任务');
const exportTemplateBox=el('div','exportTemplateBox');
const exportTemplateLabel=el('label','small','LaTeX 模板');
const exportTemplateSelect=el('select');exportTemplateSelect.id='exportTemplateSelect';
exportTemplateLabel.htmlFor=exportTemplateSelect.id;
const exportMappingDetails=el('details');
const exportMappingSummary=el('summary','small','文档映射（JSON）');
const exportMappingText=el('textarea');exportMappingText.id='exportMappingText';exportMappingText.rows=9;
exportMappingText.setAttribute('aria-label','LaTeX 文档映射 JSON');exportMappingText.spellcheck=false;
const exportMappingHelp=el('div','small');
exportMappingDetails.append(exportMappingSummary,exportMappingHelp,exportMappingText);
exportTemplateBox.append(exportTemplateLabel,exportTemplateSelect,exportMappingDetails);
const exportPdf=btn('导出为 PDF',()=>startExport('pdf'));
const exportLatex=btn('导出为 LaTeX 包',()=>startExport('latex'));
const exportBundle=btn('导出为 PaperEditer 文档包',()=>startExport('bundle'));
const exportOptions=el('div','exportOptions');exportOptions.append(exportPdf,exportLatex,exportBundle);
const nativeExport=btn('\u5bfc\u51fa\u4e3a\u901a\u7528 LaTeX',()=>showToast('\u901a\u7528 LaTeX \u5bfc\u51fa\u6682\u672a\u5b9e\u73b0'));nativeExport.id='nativeExportButton';nativeExport.hidden=true;exportButton.before(nativeExport);
const importButton=btn('导入',()=>currentWorkspace?.native?showToast('\u901a\u7528 LaTeX \u5bfc\u5165\u6682\u672a\u5b9e\u73b0'):showBundleImport());importButton.id='importButton';importButton.hidden=true;exportButton.before(importButton);
const exportJobs=el('div','exportJobs');
const exportNotice=el('div','small');
exportPanel.append(exportTemplateBox,exportOptions,exportNotice,exportJobs);
document.body.append(exportPanel);
let bundleEnabled=false;
let exportWorkspace=null,exportEnabled=false,exportStarting=false,exportPolling=false,exportTimer=null,exportRows=[];
let exportGeneration=0;
let exportTemplates=[],exportTemplateSignature='',exportSavedMappings={},exportDraftMappings={};
function renderExportMapping(){
    const id=exportTemplateSelect.value,t=exportTemplates.find(x=>x.id===id);
    exportMappingDetails.hidden=!t;
    if(!t)return;
    const blank={metadata:Object.fromEntries(Object.keys(t.metadata).map(k=>[k,k==='title'?documentTitle():''])),placements:Object.fromEntries(Object.keys(t.slots).filter(k=>k!=='body').map(k=>[k,[]])),headings:t.headings};
    exportMappingText.value=exportDraftMappings[id]??JSON.stringify(exportSavedMappings[id]||blank,null,2);
    exportMappingHelp.textContent='必填 metadata：'+t.required.join('、')+'。placements 填目录节点 ID；未指定的章节均输出到正文。';
}
function updateExportTemplates(result){
    exportTemplates=result?.templates||[];
    exportSavedMappings=result?.settings?.mappings||{};
    const signature=JSON.stringify([exportWorkspace,exportTemplates]);
    if(signature===exportTemplateSignature)return;
    exportTemplateSignature=signature;
    exportDraftMappings={};
    const entries=exportTemplates;
    exportTemplateSelect.replaceChildren(...entries.map(t=>{const o=el('option',null,t.name);o.value=t.id;return o}));
    const saved=result?.settings?.template;
    exportTemplateSelect.value=entries.some(t=>t.id===saved)?saved:(entries[0]?.id||'');
    renderExportMapping();
}
exportTemplateSelect.addEventListener('change',()=>{
    renderExportMapping();
});
exportMappingText.addEventListener('input',()=>{exportDraftMappings[exportTemplateSelect.value]=exportMappingText.value});
const exportStages={queued:'已排队',snapshot:'读取已保存版本',converting:'转换 LaTeX',checking:'自动检查',compiling:'编译 PDF',bibliography:'生成参考文献',rendering:'生成 PDF',compressing:'压缩文件',copying:'保存文件',complete:'已完成',failed:'导出失败',cancelling:'正在取消',cancelled:'已取消'};
const exportActive=j=>j.state==='running'||j.state==='cancelling';
const exportCancelling=new Set();
const exportItems=new Map();
function exportPanelAnchor(){return compactHeaderQuery.matches?headerMore:exportButton}
function positionExportPanel(){
    const rect=exportPanelAnchor().getBoundingClientRect();
    exportPanel.style.top=(rect.bottom+7)+'px';
    exportPanel.style.right=Math.max(8,Math.min(innerWidth-exportPanel.offsetWidth-8,innerWidth-rect.right))+'px';
}
function hideExportPanel(){exportPanel.hidden=true;exportButton.setAttribute('aria-expanded','false')}
function exportRender(){
    const native=!!currentWorkspace?.native;
    shareButton.hidden=!currentWorkspace||!db||!collaborationAvailable;
    if(publicEditor){exportButton.hidden=importButton.hidden=nativeExport.hidden=true;return}
    exportButton.hidden=!exportEnabled&&!bundleEnabled;importButton.hidden=!bundleEnabled&&!native;
    if(exportButton.hidden)hideExportPanel();
    exportPdf.hidden=!exportEnabled;exportLatex.hidden=!exportEnabled||native;exportBundle.hidden=!bundleEnabled||native;
    nativeExport.hidden=!native;exportPdf.textContent=native?'\u5f00\u59cb\u7f16\u8bd1':'\u5bfc\u51fa\u4e3a PDF';
    importButton.textContent=native?'\u5bfc\u5165 LaTeX':'\u5bfc\u5165';
    exportTemplateBox.hidden=native||!exportEnabled||!exportTemplates.length;
    const running=exportRows.find(exportActive);
    const verb=native?'\u7f16\u8bd1':'\u5bfc\u51fa';
    const buttonText=running?(running.state==='cancelling'?'\u6b63\u5728\u53d6\u6d88':verb+' '+running.progress+'%'):(native?verb+' PDF':verb);
    if(exportButton.textContent!==buttonText)exportButton.textContent=buttonText;
    exportPdf.disabled=exportLatex.disabled=exportBundle.disabled=!!running||exportStarting;
    exportTemplateSelect.disabled=exportMappingText.disabled=!!running||exportStarting;
    const notice=exportStarting?'正在保存当前版本…':'导出开始后可继续编辑，文件对应开始导出时的已保存版本。';
    if(exportNotice.textContent!==notice&&!nativeUiSelection()?.containsNode(exportNotice,true))exportNotice.textContent=notice;
    const visible=exportRows.filter(j=>j.state!=='cancelled');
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
        const label=el('div','exportJobTitle',j.format==='pdf'?'PDF':j.format==='bundle'?'PaperEditer 文档包':'LaTeX 包');
        const info=el('span','small',exportStages[j.stage]||j.stage);
        label.append(info);item.append(label);
        if(exportActive(j)){
            const bar=el('progress');bar.max=100;bar.value=j.progress;
            bar.setAttribute('aria-label','导出进度');
            item.append(bar,el('div','small',j.progress+'% · '+(exportStages[j.stage]||j.stage)));
            const cancel=btn(j.state==='cancelling'||exportCancelling.has(j.id)?'正在取消…':'取消导出',()=>cancelExport(j),'exportCancel');
            cancel.disabled=j.state==='cancelling'||exportCancelling.has(j.id);item.append(cancel);
        }else if(j.state==='complete'){
            const a=el('a','exportDownload','下载 '+(j.format==='pdf'?'PDF':j.format==='bundle'?'文档包':'LaTeX 压缩包'));
            a.href=appURL('/api/exports/download/'+encodeURIComponent(j.id)+'?workspace='+encodeURIComponent(j.workspace),j.workspace);
            a.download=j.filename;a.addEventListener('click',()=>showToast('已发起下载，请查看浏览器下载进度'));item.append(a);
            if(j.warnings?.length)item.append(el('div','small danger','审阅版 · '+j.warnings.length+' 处悬空引用：'+j.warnings.join('、')));
        }else if(j.state==='failed')item.append(el('div','small danger',j.error||'导出失败'));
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
    if(exportWorkspace!==workspace?.id)hideExportPanel();
    exportWorkspace=workspace?.id||null;
    updateExportTemplates(result);
    exportEnabled=!!result?.enabled;bundleEnabled=!!result?.bundleEnabled;exportRows=result?.jobs||[];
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
        exportWorkspace=workspace;exportRows=[];exportEnabled=bundleEnabled=false;exportRender();
        updateExportTemplates(null);
    }
    try{
        if(workspace&&currentWorkspace?.history){
            const result=await api('/api/exports?workspace='+encodeURIComponent(workspace));
            if(currentWorkspace?.id!==workspace||generation!==exportGeneration)return;
            const previous=new Map(exportRows.map(j=>[j.id,j.state]));
            const rows=result.jobs||[],enabled=!!result.enabled;
            exportEnabled=enabled;bundleEnabled=!!result.bundleEnabled;exportRows=rows;
            updateExportTemplates(result);
            for(const j of exportRows)if(['running','cancelling'].includes(previous.get(j.id))&&!exportActive(j))showToast(j.state==='complete'?'导出已完成，点击导出下载':j.state==='cancelled'?'导出已取消':'导出失败，点击导出查看原因');
            exportRender();
        }
    }catch(e){
        if(currentWorkspace?.id===workspace&&generation===exportGeneration&&e.status===409){exportEnabled=bundleEnabled=false;exportRender()}
    }finally{
        exportPolling=false;
        scheduleExportPoll();
    }
}
async function startExport(format){
    if(publicEditor)return;
    if(exportStarting||!(format==='bundle'?bundleEnabled:exportEnabled)||!db)return;
    const workspace=currentWorkspace?.id;
    exportStarting=true;exportRender();
    try{
        if(!await flushDocument()||workspace!==currentWorkspace?.id)throw new Error('请先保存当前修改后再导出');
        const payload={format,revision:db.revision};
        if(!currentWorkspace?.native&&format!=='bundle'&&exportTemplates.length){
            payload.template=exportTemplateSelect.value;
            try{payload.mapping=JSON.parse(exportMappingText.value)}catch{exportMappingDetails.open=true;throw new Error('文档映射必须是有效的 JSON')}
        }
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
document.addEventListener('pointerdown',e=>{if(!exportPanel.hidden&&!e.target.closest('#exportButton,#exportPanel'))hideExportPanel()},true);
document.addEventListener('keydown',e=>{
    if(e.target.closest?.('#bundleImportDialog')||document.querySelector('#bundleImportDialog[open]:not(.bundleModeless)'))return;if(e.key==='Escape'&&!exportPanel.hidden){hideExportPanel();exportPanelAnchor().focus()}});
window.addEventListener('resize',()=>{if(!exportPanel.hidden)positionExportPanel()});

const compactHeaderQuery=matchMedia('(max-width: 760px)');
const compactHeader=document.querySelector('header');
const headerMore=btn('更多',()=>setHeaderMore(headerMorePanel.hidden));
headerMore.id='headerMore';headerMore.type='button';
headerMore.setAttribute('aria-label','更多页面操作');
headerMore.setAttribute('aria-controls','headerMorePanel');
setToolIcon(headerMore,'more');
const headerMorePanel=el('div');headerMorePanel.id='headerMorePanel';headerMorePanel.hidden=true;
const headerIdentity=el('div');headerIdentity.id='headerIdentity';headerIdentity.hidden=true;
$('workspaceName').before(headerIdentity);
const headerIdentityItems=['workspaceName','status','accountSyncIndicator'].map(id=>{
    const control=$(id),marker=document.createComment(id);
    control.before(marker);return {control,marker};
});
const headerStatusDetail=el('div');headerStatusDetail.id='headerStatusDetail';headerMorePanel.append(headerStatusDetail);
const headerMoreItems=['openWorkspace','shareButton','importButton','nativeExportButton','saveVersion','exportButton','historyButton','dual','pageLock','refresh','shortcutSettings','themeToggle','installApp'].map(id=>{
    const control=$(id),marker=document.createComment(id);
    control.before(marker);return {control,marker};
});
$('refresh').setAttribute('aria-label','重新读取文件');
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
    if(!exportPanel.hidden)positionExportPanel();
}
function syncHeaderStatus(){
    const value=$('status').textContent;
    const normal=/^(已加载|已同步|已保存|已保存版本)$/.test(value);
    $('status').title=db?.sourceError||(currentWorkspace?.native&&db?'查看保存状态':value);
    headerStatusDetail.textContent=value;
    const actionable=!!(currentWorkspace?.native&&db)||!!replicaWarning;
    headerStatusDetail.tabIndex=actionable?0:-1;
    headerStatusDetail.style.cursor=actionable?'pointer':'';
    if(actionable)headerStatusDetail.setAttribute('role','button');else headerStatusDetail.removeAttribute('role');
    const sourceError=!!(currentWorkspace?.native&&db?.sourceError);
    $('refresh').classList.toggle('statusError',sourceError);
    $('refresh').title=sourceError?'处理 TeX 落盘异常':'重新读取文件';
    $('refresh').setAttribute('aria-label',$('refresh').title);
    $('status').classList.toggle('statusAttention',!normal);
    $('status').classList.toggle('statusError',/失败|冲突|异常|切换|中断/.test(value));
    headerMore.classList.toggle('statusAttention',!normal);
    headerMore.classList.toggle('statusError',/失败|冲突|异常|切换|中断/.test(value));
    headerMore.title='更多页面操作 · '+value;
    headerMore.setAttribute('aria-label','更多页面操作 · '+value);
}
new MutationObserver(syncHeaderStatus).observe($('status'),{childList:true,characterData:true,subtree:true});
syncHeaderStatus();syncCompactHeader();
if(!publicEditor){
    const handleStatus=()=>{if(currentWorkspace?.native&&db?.sourceError)showNativeSourceReview();else if(replicaWarning)showReplicaIssues();else if(currentWorkspace?.native&&db)showNativeSaveDetails()};
    $('status').addEventListener('click',handleStatus);
    $('status').addEventListener('keydown',e=>{if((replicaWarning||currentWorkspace?.native&&db)&&(e.key==='Enter'||e.key===' ')){e.preventDefault();handleStatus()}});
    headerStatusDetail.addEventListener('click',()=>{setHeaderMore(false);handleStatus()});
    headerStatusDetail.addEventListener('keydown',e=>{if((replicaWarning||currentWorkspace?.native&&db)&&(e.key==='Enter'||e.key===' ')){e.preventDefault();setHeaderMore(false);handleStatus()}});
    setInterval(pollReplicaStatus,5000);pollReplicaStatus();
    document.addEventListener('visibilitychange',()=>{if(!document.hidden)pollReplicaStatus()});
}else{
    $('status').addEventListener('click',showNativeSaveDetails);
    $('status').addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();showNativeSaveDetails()}});
    headerStatusDetail.addEventListener('click',()=>{setHeaderMore(false);showNativeSaveDetails()});
}
compactHeaderQuery.addEventListener('change',syncCompactHeader);
headerMorePanel.addEventListener('click',e=>{if(e.target.closest('button'))setHeaderMore(false)},true);
document.addEventListener('pointerdown',e=>{if(!headerMorePanel.hidden&&!e.target.closest('#headerMore,#headerMorePanel'))setHeaderMore(false)},true);
document.addEventListener('keydown',e=>{
    if(e.target.closest?.('#bundleImportDialog')||document.querySelector('#bundleImportDialog[open]:not(.bundleModeless)'))return;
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
let syncEvents;
if(typeof EventSource==='function'){syncEvents=new EventSource(appURL('/api/events'));syncEvents.addEventListener('change',signalSync)}
setInterval(()=>syncNow(),1500); // Fallback for buffered proxies, offline edits and reconnects.
window.addEventListener('online',()=>syncNow());
window.addEventListener('beforeunload',e=>{captureReading();flushReading();if(dirty){if(currentWorkspace?.native&&!saving)save();e.preventDefault();e.returnValue=''}});
document.addEventListener('DOMContentLoaded',async()=>{
    if(typeof editor!=='function'||typeof newNode!=='function'||!window.marked||!window.DOMPurify){
        status('??????????');
        paneBox.replaceChildren(el('p','empty','??????????'));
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
        if(!db&&resumed){location.replace(appBasePath+'/?list=1');return}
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
