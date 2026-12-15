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
function defaultHomeLayout(){return {panes:[makePane({id:db.thesis[0]?.id||DOCUMENT_ROOT,edit:false})],active:0}}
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
function restorePane(pane,p,settle=true){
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
    if(!settle){apply();finish();return}
    const cancel=()=>finish();
    for(const type of ['wheel','touchstart','pointerdown','keydown'])pane.addEventListener(type,cancel,{once:true,passive:true});
    apply();requestAnimationFrame(()=>{apply();requestAnimationFrame(apply)});
    // Images and math fonts can change the height of preceding content.
    for(const ms of [150,400,900,1600])setTimeout(()=>{if(pane._restoringReading){apply();if(ms===1600)finish()}},ms);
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
// Resolve where a navigation acts independently of what it opens.
function navigationDestination(other=false,{inherit=true,live=false}={}){
    if(view==='blocks'&&other)switchView('thesis');
    const source=active,pi=other?1-source:source;
    if(other){
        captureReading();
        const origin=panes[source];
        pageLocked=false;
        if(!panes[pi])panes[pi]=makePane({id:origin.id,reading:origin.reading},origin.version);
        recordNavigation(pi);
        if(inherit||live){
            const peer=panes[pi],version=live?paneVersion():origin.version;
            panes[pi]=makePane({id:origin.id,reading:null,navigationSlot:peer.navigationSlot},version);
        }
    }else recordNavigation(pi);
    return {source,pi,other}
}
function finishNavigation(destination){
    // On narrow screens only one pane is visible; show the newly opened target.
    if(destination.other&&splitDesktop.matches&&view==='thesis')switchPane(destination.source)
}
function navigateSection(id,pi=active,other=false){
    if(other){const destination=navigationDestination(true);select(id,destination.pi,null,false,true,true);finishNavigation(destination);return}
    if(directorySelection(pi)!==id||paneBox.children[pi]?.scrollTop>2)recordNavigation(pi);
    select(id,pi,null,false,true,true)
}
// The root id is the reading scope, not the currently visible chapter.
function directorySelection(pi=active){
    const p=panes[pi],pane=paneBox.children[pi];
    if(p?.id!==DOCUMENT_ROOT)return p?.id;
    if(pane?._readingPane!==p||!pane.clientHeight)return p.reading?.anchor?.owner||DOCUMENT_ROOT;
    const jump=pane._directoryJump;
    if(jump&&Math.abs(pane.scrollTop-jump.top)<2)return jump.id;
    pane._directoryJump=null;
    const line=pane.getBoundingClientRect().top+(pane.querySelector(':scope > .toolbar')?.offsetHeight||0)+12;
    let owner=DOCUMENT_ROOT;
    const headings=p.history?pane.querySelectorAll('.historyDiffSection'):pane.querySelectorAll('details.child');
    for(const h of headings){
        const id=p.history?(h._viewportNote?null:h._viewportOwner):h.dataset.sectionId;
        if(id&&h.getClientRects().length&&h.getBoundingClientRect().top<=line)owner=id;
    }
    return owner
}
function syncDirectorySelection(pi=active){
    if(pi!==active||view!=='thesis')return;
    const id=directorySelection(pi);
    $('sideTools').querySelector('.documentRoot')?.classList.toggle('selected',id===DOCUMENT_ROOT);
    const rows=[...nav.querySelectorAll('.treeNavRow')];
    const p=panes[pi],visible=new Set(rows.map(r=>r.dataset.nodeId));
    const shown=visible.has(id)?id:id&&id!==DOCUMENT_ROOT?[...(p.history?historyAncestors(p.history,id):ancestors(find(id)))].reverse().find(x=>visible.has(x)):null;
    for(const row of rows)row.classList.toggle('selected',row.dataset.nodeId===shown)
}
function documentScopeButton(pi){
    const full=panes[pi].id===DOCUMENT_ROOT;
    const button=btn(full?'全文模式':'章节模式',()=>toggleDocumentScope([...paneBox.children].indexOf(button.closest('.pane'))),'documentScopeButton');
    button.classList.toggle('active',full);
    button.title=full?'切换为章节模式':'切换为全文模式';
    button.setAttribute('aria-pressed',String(full));
    return button
}
function toggleDocumentScope(pi){
    if(view!=='thesis'||!panes[pi])return;
    activateReviewPane(pi);
    const p=panes[pi],pane=paneBox.children[pi];
    capturePane(pane);
    const full=p.id===DOCUMENT_ROOT,owner=full?directorySelection(pi):p.id;
    const list=p.history?historyNavNodes(p.history):db.thesis;
    const chapter=list.find(n=>n.id===owner)?.id||list[0]?.id;
    if(full&&!chapter)return;
    const reading=p.reading?clone(p.reading):null;
    select(full?chapter:DOCUMENT_ROOT,pi);
    const next=panes[pi],mounted=paneBox.children[pi];
    if(!full&&chapter)scrollFullDocumentTarget(pi,chapter,null,true);
    if(reading?.anchor?.owner&&(!full||reading.anchor.owner===chapter||
        (p.history?historyAncestors(p.history,reading.anchor.owner):ancestors(find(reading.anchor.owner))).includes(chapter))){
        next.reading=reading;restorePane(mounted,next,false);mounted._directoryJump=null;capturePane(mounted);
        if(lockedPages())alignLockedPeer(pi,reading.anchor)
    }
    syncDirectorySelection(pi);rememberPosition()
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
        const pi=panes.findIndex(p=>p.navigationSlot===location.pane.slot);
        pushNavigation(to,captureNavigation(pi>=0?pi:active));navigationPointerCaret=null;
        restoreNavigation(location);break
    }
    updateNavigationButtons()
}
