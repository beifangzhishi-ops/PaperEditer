/* Review is a presentation/session layer, never part of the document. */
'use strict';
let liveDiff=null,reviewTask=null,reviewBase=null,reviewVersion=0,reviewSelected=null,reviewBusy=false;
let reviewWriteTimer=null,reviewWriteFlight=null,reviewWritePending=false,reviewProjectionTimer=null;
let reviewAdditionFrame=0;
let reviewAdditionFull=false,reviewInputNavTimer=null;
const reviewAdditionDocs=new Set();
const reviewIndexCache=new WeakMap();
// Historical snapshots are immutable; the current document is updated in
// place. Pair caches belong to snapshot identities, not to the visible pane.
const reviewUnitCache=new WeakMap();
let pendingReviewPointer=null;
let reviewPrevious=null;
let reviewSelectionPane=null;
const reviewCaretTargets=new WeakMap();
const reviewStrip=raw=>String(raw||'').replace(/\[\[(?:embed|endembed):[^\]\n]+\]\]/g,'');
const reviewKey=(...values)=>JSON.stringify(values);
function reviewSignature(value){
    // Persist compact fingerprints rather than a second copy of the thesis.
    const s=JSON.stringify(value);let a=2166136261,b=5381;
    for(let i=0;i<s.length;i++){a=Math.imul(a^s.charCodeAt(i),16777619);b=Math.imul(b,33)^s.charCodeAt(i)}
    return s.length+':'+(a>>>0).toString(16)+':'+(b>>>0).toString(16)
}
function reviewParts(raw){
    const result=[];let cursor=0,paragraphIndex=0;
    for(const [index,part] of visualParts(raw||'').entries()){
        const start=raw.indexOf(part.raw,cursor),end=start+part.raw.length;cursor=end;
        const clean=reviewStrip(part.raw).trim();
        const para=part.kind==='text'?paragraphIndex++:null;
        if(!clean||part.kind==='embed')continue;
        result.push({...part,raw:clean,original:part.raw,visualIndex:index,paragraphIndex:para,start,end,
            ...(part.body!==undefined?{body:reviewStrip(part.body)}:{})})
    }
    return result
}
function reviewNodeMap(doc){return new Map((doc?.thesis||[]).map(n=>[n.id,n]))}
function reviewUnder(id,root,map){
    const seen=new Set();
    while(id&&!seen.has(id)){if(id===root)return true;seen.add(id);id=map.get(id)?.parent}
    return false
}
function reviewInsertOffset(node,parts,index){return parts[index]?.start??node.body.length}
function reviewNoteOwner(doc,n){
    if(!n)return null;
    if(freeNotePlacements(n).some(p=>p.pageId===DOCUMENT_ROOT))return DOCUMENT_ROOT;
    for(const t of doc.thesis||[]){
        if([...t.body.matchAll(refPattern())].some(m=>m[1]==='embed'&&m[2]===n.id))return t.id;
        if(objectNoteBindings(n).some(b=>b.targetId===t.id||objectIds(t).includes(b.targetId)))return t.id;
        if(freeNotePlacements(n).some(p=>p.pageId===t.id))return t.id
    }
    return null
}
function reviewUnits(oldDoc,newDoc,notes=false){
    if(!oldDoc||!newDoc)return [];
    let targets=reviewUnitCache.get(oldDoc);
    if(!targets){targets=new WeakMap();reviewUnitCache.set(oldDoc,targets)}
    let pair=targets.get(newDoc);
    if(!pair){pair={alignments:new Map(),results:new Map()};targets.set(newDoc,pair)}
    const live=oldDoc===db||newDoc===db;
    const stamp=live?reviewModelEpoch+':'+version:'snapshot';
    if(pair.stamp!==stamp||pair.paragraphs!==newDoc.paragraphs||pair.oldParagraphs!==oldDoc.paragraphs){
        pair.stamp=stamp;pair.paragraphs=newDoc.paragraphs;pair.oldParagraphs=oldDoc.paragraphs;pair.results.clear()
    }
    if(!pair.results.has(notes))pair.results.set(notes,buildReviewUnits(oldDoc,newDoc,notes,pair.alignments));
    return pair.results.get(notes)
}
function buildReviewUnits(oldDoc,newDoc,notes,alignments){
    const before=reviewNodeMap(oldDoc),after=reviewNodeMap(newDoc),units=[],removed=[],added=[];
    const add=(u,signature)=>{u.signature=reviewSignature(signature);units.push(u);return u};
    const oldNodes=oldDoc.thesis||[],newNodes=newDoc.thesis||[];
    if(documentTitle(oldDoc)!==documentTitle(newDoc))add({key:reviewKey('title',DOCUMENT_ROOT),kind:'title',owner:DOCUMENT_ROOT,old:{title:documentTitle(oldDoc),stored:oldDoc.title},now:{title:documentTitle(newDoc),stored:newDoc.title}},[oldDoc.title,newDoc.title]);
    for(const key of Object.keys({...oldDoc.cover,...newDoc.cover})){
        const old=oldDoc.cover?.[key],now=newDoc.cover?.[key];
        if(old!==now)add({key:reviewKey('cover',key),kind:'title',owner:DOCUMENT_ROOT,coverKey:key,old:{title:old??'',stored:old},now:{title:now??'',stored:now}},[old,now]);
    }
    // A subtree added/removed in one operation is one unit. Existing children
    // that move in or out of that subtree are still independent changes.
    const structural=(nodes,other,map,side)=>{
        for(const n of nodes){
            if(other.has(n.id)||n.parent&&!other.has(n.parent)&&map.has(n.parent))continue;
            const members=nodes.filter(x=>!other.has(x.id)&&reviewUnder(x.id,n.id,map));
            add({key:reviewKey('section',n.id),kind:'section',owner:n.id,side,nodes:members,
                ids:members.map(x=>x.id),old:side==='old'?n:null,now:side==='new'?n:null},
                [side,members.map(x=>[x.id,x.parent,x.title,reviewStrip(x.body)])])
        }
    };
    structural(newNodes,before,after,'new');structural(oldNodes,after,before,'old');
    const moved=new Set(newNodes.filter(n=>before.has(n.id)&&(before.get(n.id).parent||null)!==(n.parent||null)).map(n=>n.id));
    for(const parent of new Set(newNodes.map(n=>n.parent||null))){
        const a=oldNodes.filter(n=>(n.parent||null)===parent&&after.has(n.id)&&!moved.has(n.id)).map(n=>n.id);
        const b=newNodes.filter(n=>(n.parent||null)===parent&&before.has(n.id)&&!moved.has(n.id)).map(n=>n.id);
        for(const c of window.Diff?.diffArrays(a,b,{timeout:100})||[])if(c.added)c.value.forEach(id=>moved.add(id))
    }
    let cache=reviewIndexCache.get(oldDoc);
    if(!cache){cache=new Map();reviewIndexCache.set(oldDoc,cache)}
    for(const n of newNodes){
        const old=before.get(n.id);if(!old)continue;
        if(moved.has(n.id))add({key:reviewKey('move',n.id),kind:'move',owner:n.id,old,now:n},[old.parent,n.parent,n.order]);
        if(old.title!==n.title||sectionNumbered(old)!==sectionNumbered(n)||old.restart!==n.restart)add({key:reviewKey('title',n.id),kind:'title',owner:n.id,old,now:n},[old.title,n.title,sectionNumbered(old),sectionNumbered(n),old.restart,n.restart]);
        if(old.body===n.body)continue;
        const cached=cache.get(n.id);
        let bodyUnits;
        if(cached?.body===n.body&&cached.old===old.body)bodyUnits=cached.units;
        else{
            bodyUnits=[];
            const a=reviewParts(old.body),b=reviewParts(n.body);
            const pairs=historyLayoutPairs(a,b);
            for(let k=0;k<pairs.length;k++){
                const p=pairs[k];if(p.layoutOnly)continue;
                const group=[p],side=p.a&&!p.b?'old':p.b&&!p.a?'new':'both';
                // Consecutive inserted/deleted prose is one navigation stop.
                if(side!=='both'&&(p.a||p.b).kind==='text'){
                    while(k+1<pairs.length){
                        const q=pairs[k+1],part=q.a||q.b;
                        if(q.layoutOnly||part?.kind!=='text'||(side==='old'?!!q.b:!!q.a))break;
                        group.push(q);k++
                    }
                }
                const olds=group.filter(x=>x.a).map(x=>x.a),news=group.filter(x=>x.b).map(x=>x.b);
                const first=olds[0]||news[0],id=first?.id;
                // An old paragraph's position in the immutable base is stable.
                // A new prose block is keyed by its insertion boundary.
                const paragraphId=olds.length?oldDoc.paragraphs?.[n.id]?.[olds[0].paragraphIndex]?.id:null;
                const priorObject=side==='new'?b.slice(0,p.j).reverse().find(x=>x.id)?.id||null:null;
                const key=id?reviewKey('object',n.id,id,side):reviewKey('prose',n.id,paragraphId||p.i,side==='new'?'insert':'base',priorObject);
                const u={key,kind:'body',owner:n.id,side,oldParts:olds,newParts:news,pairs:group,
                    anchorStart:p.i,anchorEnd:p.i+olds.length,
                    start:news[0]?.start??reviewInsertOffset(n,b,p.j),
                    end:news.at(-1)?.end??reviewInsertOffset(n,b,p.j),
                    visualIndex:news[0]?.visualIndex??b[p.j]?.visualIndex??Infinity,
                    signature:reviewSignature([olds.map(historyPartContent),news.map(historyPartContent)])};
                bodyUnits.push(u)
            }
            cache.set(n.id,{body:n.body,old:old.body,units:bodyUnits})
        }
        for(const u of bodyUnits){units.push(u);if(u.side==='old'&&u.oldParts[0]?.id)removed.push(u);if(u.side==='new'&&u.newParts[0]?.id)added.push(u)}
    }
    // A moved explicit object must be rejected as a single atomic edit,
    // otherwise restoring the deletion could create a duplicate object ID.
    for(const a of removed){
        const b=added.find(x=>x.newParts[0].id===a.oldParts[0].id);
        if(!b)continue;
        units.splice(units.indexOf(a),1);units.splice(units.indexOf(b),1);
        add({key:reviewKey('object-move',a.oldParts[0].id),kind:'objectMove',owner:b.owner,side:'both',
            source:b,destination:a,visualIndex:b.visualIndex},[a.signature,b.signature])
    }
    if(notes){
        const a=new Map(activeAnnotations(oldDoc).map(n=>[n.id,n])),b=new Map(activeAnnotations(newDoc).map(n=>[n.id,n]));
        const movedNotes=historyMovedAnnotations([...a.values()],[...b.values()],[...oldNodes,...a.values()],[...newNodes,...b.values()],alignments);
        for(const id of new Set([...b.keys(),...a.keys()])){
            const x=a.get(id),y=b.get(id);
            if(syncEqual(reviewNoteValue(x),reviewNoteValue(y))&&!movedNotes.has(id))continue;
            const owner=reviewNoteOwner(newDoc,y)||reviewNoteOwner(oldDoc,x);
            add({key:reviewKey('note',id),kind:'note',owner:owner||newNodes[0]?.id||oldNodes[0]?.id,old:x,now:y,noteId:id,moved:movedNotes.has(id)},
                [x,y,movedNotes.has(id)])
        }
    }
    const ranks=reviewRanks(oldDoc,newDoc);
    return units.sort((a,b)=>(ranks.get(a.owner)??Infinity)-(ranks.get(b.owner)??Infinity)||
        (a.kind==='move'||a.kind==='section'?-2:a.kind==='title'?-1:a.visualIndex??Infinity)-
        (b.kind==='move'||b.kind==='section'?-2:b.kind==='title'?-1:b.visualIndex??Infinity))
}
function reviewRanks(oldDoc,newDoc){
    const oldNodes=oldDoc.thesis||[],newNodes=newDoc.thesis||[],ranks=new Map(newNodes.map((n,i)=>[n.id,i]));
    ranks.set(DOCUMENT_ROOT,-1);
    const live=new Set(newNodes.map(n=>n.id));
    for(const [i,n] of oldNodes.entries())if(!ranks.has(n.id)){
        const next=oldNodes.slice(i+1).find(x=>live.has(x.id));
        ranks.set(n.id,next?ranks.get(next.id)-.5+i/(oldNodes.length+1)*.49:newNodes.length+i)
    }
    return ranks
}
function reviewTaskMatches(pi=active){return !!reviewTask&&reviewTask.entry.id===paneLiveComparison(pi)?.entry.id}
function reviewNoteValue(n){
    if(!n)return null;
    const {file,order,floatSize,...value}=n;
    for(const field of ['objectBindings','freePlacements'])if(Array.isArray(value[field]))value[field]=value[field].map(({floatOffset,...binding})=>binding);
    if(value.annotation){const {floatOffset,...annotation}=value.annotation;value.annotation=annotation}
    return value
}
function reviewNotePosition(doc,n){
    if(!n)return '不存在';
    const placement=historyAnnotationPlacements([...(doc.thesis||[]),...(doc.blocks||[])]),anchor=placement.anchors.get(n.id)?.embed;
    const owner=reviewNoteOwner(doc,n),name=owner===DOCUMENT_ROOT?'全文':doc.thesis.find(x=>x.id===owner)?.title||'批注';
    if(anchor){const body=placement.texts.get(anchor.owner)||'';return name+' · '+body.slice(Math.max(0,anchor.offset-16),anchor.offset)+'│'+body.slice(anchor.offset,anchor.offset+16)}
    const object=objectNoteBindings(n)[0];
    if(object)return name+' · '+(object.targetId===owner?'章节':'对象 '+object.targetId);
    if(freeNotePlacements(n).length)return name+' · 自由位置';
    return '未放置'
}
function reviewNoteStatus(u){return !u.old?'added':!u.now?'removed':'modified'}
function reviewNoteStatusLabel(u){return !u.old?'\u65b0\u589e':!u.now?'\u5220\u9664':'\u5df2\u4fee\u6539'}
function reviewNoteDiffPreview(u,body=u.now?.body||'',base=paneLiveComparison()?.past){
    const preview=el('div','historyPageDiff historyNotePreview reviewNoteDiffPreview');
    if(u.moved||!u.old||!u.now){
        const position=el('div','small');
        position.append(el('span','historyRemoved',reviewNotePosition(base,u.old)),document.createTextNode(' → '),el('span','historyAdded',reviewNotePosition(db,u.now)));preview.append(position)
    }
    historyDiffBody(u.old?.body||'',body,preview);return preview
}
function reviewNoteDiffFor(chip,id){
    const pi=[...paneBox.children].indexOf(chip.closest('.pane'));
    if(!liveDiff||pi<0||panes[pi]?.history||!reviewIsDiffMode(reviewPaneMode(pi)))return null;
    return {pane:panes[pi],id}
}
function attachReviewNoteDiff(doc,context){
    if(!context)return;
    doc.root._reviewNoteContext={...context,getValue:doc.getValue};
    // Opening a note does not change the body projection. Extend its
    // highlight registry only with the newly created note cards.
    projectReviewNote(false);
    paintReviewAdditions(true,[...doc.root.querySelectorAll('.visualCard')])
}
function releaseReviewCardRanges(cards){
    const registry=CSS.highlights,highlight=registry?.get('paper-review-added');
    if(!highlight)return;
    for(const card of cards){
        for(const range of card._reviewRanges||[])highlight.delete(range);
        delete card._reviewRanges
    }
    if(!highlight.size)registry.delete('paper-review-added')
}
function releaseReviewNoteRanges(){releaseReviewCardRanges(dialog.querySelectorAll('.visualCard'))}
function reviewNoteDraftChanged(value,edit,localText){
    const doc=dialog.querySelector('.visualDocument');
    if(!doc?._reviewNoteContext||!liveDiff)return;
    queueReviewProjection(localText?doc:null)
}
function reviewPendingCount(){
    if(!reviewTask||!reviewBase||!db)return 0;
    return reviewUnits(reviewBase,db).filter(u=>reviewTask.units[u.key]?.status!=='accepted').length
}
function reviewConfirmLoss(){
    const count=reviewPendingCount();
    return !count||confirm('未完成审阅：还有 '+count+' 处修改未审阅。继续操作可能导致本轮审阅进度丢失，是否继续？')
}
function reviewUndoState(){return reviewTask?clone(reviewTask):null}
function reviewRestoreUndo(snapshot){
    if(snapshot?.taskId&&snapshot.taskId===reviewTask?.taskId){reviewTask=clone(snapshot);reviewWritePending=true;queueReviewWrite()}
}
function reviewUndoSnapshot(){return {...editableSnapshot(),review:reviewUndoState(),reviewSelected}}
function reviewOnlyUndo(redo){
    const s=(redo?redoStack:undoStack).at(-1);
    return !!s&&s.review?.taskId===reviewTask?.taskId&&!!reviewTask&&
        syncEqual(snapshotContent(s),editableSnapshot())
}
// Follow pending content through local splits, joins, and cross-owner moves.
function reviewPendingFragments(units,old){
    const result=new Set();
    if(reviewPrevious?.taskId!==reviewTask.taskId)return result;
    const pending=reviewPrevious.units.filter(u=>old[u.key]?.status==='pending');
    const byOwner=new Map();
    for(const u of pending){
        for(const part of u.kind==='objectMove'?[u.source,u.destination]:u.kind==='body'?[u]:[]){
            if(!part.newParts.length)continue;
            if(!byOwner.has(part.owner))byOwner.set(part.owner,[]);
            byOwner.get(part.owner).push(part)
        }
    }
    for(const [owner,items] of byOwner){
        const before=reviewPrevious.bodies.get(owner),after=find(owner)?.body;
        if(before==null||after==null||before===after)continue;
        const pairs=historyPartPairs(reviewParts(before),reviewParts(after)),indices=new Set();
        const touched=p=>p.a&&items.some(u=>u.newParts.some(x=>x.visualIndex===p.a.visualIndex));
        for(let i=0;i<pairs.length;){
            const p=pairs[i++];
            if(p.a&&p.b&&p.a.raw===p.b.raw){if(touched(p))indices.add(p.b.visualIndex);continue}
            const run=[p];
            while(i<pairs.length&&(!pairs[i].a||!pairs[i].b||pairs[i].a.raw!==pairs[i].b.raw))run.push(pairs[i++]);
            if(run.some(touched))for(const x of run)if(x.b)indices.add(x.b.visualIndex)
        }
        for(const u of units)if(u.kind==='body'&&u.owner===owner&&u.newParts.some(p=>indices.has(p.visualIndex)))result.add(u.key)
    }
    for(const u of units){
        const parts=u.kind==='objectMove'?u.source.newParts:u.kind==='body'?u.newParts:[];
        if(!parts.length)continue;
        if(pending.some(p=>p.owner!==u.owner&&(p.kind==='objectMove'?p.source.newParts:p.kind==='body'?p.newParts:[]).some(x=>parts.some(y=>x.id?x.id===y.id:x.raw===y.raw))))result.add(u.key)
    }
    return result
}
function reviewReconcile(origin='remote'){
    if(!reviewTask||!reviewBase||!db)return;
    const old=reviewTask.units,units=reviewUnits(reviewBase,db),next={};
    // When identities become ambiguous after a split/join, keep the pending
    // state rather than accidentally accepting unseen text.
    const pending=Object.values(old).filter(x=>x.status==='pending');
    const fragments=origin==='local'?reviewPendingFragments(units,old):new Set();
    for(const u of units){
        const previous=old[u.key];
        const ambiguous=pending.some(x=>x.owner===u.owner&&(
            u.kind==='body'&&x.kind==='body'&&Number.isInteger(x.anchorStart)&&
            u.anchorStart<=x.anchorEnd&&x.anchorStart<=u.anchorEnd||
            x.kind==='section'||u.kind==='section'));
        const status=fragments.has(u.key)?'pending':previous?(origin==='remote'&&previous.signature!==u.signature?'pending':previous.status):
            origin==='local'&&!ambiguous?'accepted':'pending';
        next[u.key]={status,owner:u.owner,signature:u.signature,kind:u.kind,...(u.kind==='body'?{anchorStart:u.anchorStart,anchorEnd:u.anchorEnd}:{})}
    }
    reviewPrevious={taskId:reviewTask.taskId,units,bodies:new Map(db.thesis.map(n=>[n.id,n.body]))};
    if(!syncEqual(old,next)){reviewTask.units=next;queueReviewWrite()}
}
function queueReviewWrite(){
    reviewWritePending=true;clearTimeout(reviewWriteTimer);
    reviewWriteTimer=setTimeout(flushReviewWrite,250)
}
async function flushReviewWrite(){
    clearTimeout(reviewWriteTimer);
    if(reviewWriteFlight){await reviewWriteFlight;if(reviewWritePending&&!dirty&&!saving)return flushReviewWrite();return}
    if(!reviewWritePending||dirty||saving||!currentWorkspace?.id)return;
    const workspace=currentWorkspace.id,payload={version:reviewVersion,state:reviewUndoState()};
    reviewWritePending=false;
    reviewWriteFlight=(async()=>{
        try{
            const response=await fetch(appURL('/api/review'),{method:'POST',headers:{'Content-Type':'application/json',...documentHeaders(workspace)},body:JSON.stringify(payload),keepalive:JSON.stringify(payload).length<16000});
            const result=await response.json();if(workspace!==currentWorkspace?.id)return;
            if(response.status===409&&Number.isInteger(result.version)){
                reviewWritePending=false;await adoptReview(result,true);showToast('其他设备已更新审阅进度，已同步');return
            }
            if(!response.ok)throw new Error(result.error||'审阅进度保存失败');
            reviewVersion=result.version
        }catch(e){if(workspace===currentWorkspace?.id){reviewWritePending=true;console.warn(e);showToast('审阅进度尚未同步')}}
    })();
    try{await reviewWriteFlight}finally{reviewWriteFlight=null}
}
async function adoptReview(record,force=false){
    if(!record||!Number.isInteger(record.version)||!force&&(record.version===reviewVersion||reviewWritePending||reviewWriteFlight||editorComposing||editorPointer))return;
    const workspace=currentWorkspace?.id,state=record.state;
    const past=state?await historySnapshot(workspace,state.entry.id):null;
    if(workspace!==currentWorkspace?.id)return;
    reviewVersion=record.version;reviewTask=state?clone(state):null;reviewBase=past;
    for(const p of [...panes,...(homeLayout?.panes||[])])if(p.version.mode==='review'&&!reviewTaskMatchesEntry(p.liveComparison?.entry))p.version.mode='diff';
    syncLiveComparison();
    reviewReconcile('remote');refreshReviewUI()
}
async function restoreReview(record,saved){
    clearTimeout(reviewWriteTimer);clearTimeout(reviewProjectionTimer);
    reviewWritePending=false;reviewTask=null;reviewBase=null;reviewVersion=0;reviewSelected=null;reviewSelectionPane=null;liveDiff=null;
    if(record){
        try{await adoptReview(record,true)}
        catch(e){reviewVersion=record.version||0;reviewTask=record.state||null;reviewBase=null;showToast('无法读取审阅基准，可重新选择历史版本');console.warn(e)}
    }
    if(saved?.entry?.id){
        try{
            const past=await historySnapshot(currentWorkspace.id,saved.entry.id);
            liveDiff={entry:saved.entry,past,mode:['normal','additions'].includes(saved.mode)?saved.mode:saved.mode==='review'&&reviewTaskMatchesEntry(saved.entry)?'review':'diff'}
        }catch(e){console.warn(e)}
    }
}
function reviewTaskMatchesEntry(entry){return reviewTask?.entry.id===entry?.id}
function paneLiveComparison(pi=active){return panes[pi]?.history?null:panes[pi]?.liveComparison||null}
function syncLiveComparison(){
    const list=view==='blocks'&&homeLayout?homeLayout.panes:panes;
    const preferred=list[view==='blocks'&&homeLayout?homeLayout.active:active];
    const p=preferred?.liveComparison?preferred:list.find(p=>p.liveComparison);
    liveDiff=p?.liveComparison||null;
}
function reviewPaneMode(pi=active){
    const comparison=paneLiveComparison(pi);if(!comparison)return 'normal';
    const mode=panes[pi].version.mode;
    return mode==='review'&&!reviewTaskMatches(pi)?'diff':mode
}
function reviewIsDiffMode(mode){return mode==='diff'||mode==='additions'}
function reviewShowsDeletions(node){
    const note=node.closest('.visualDocument')?._reviewNoteContext;
    const pane=note?panes.indexOf(note.pane):[...paneBox.children].indexOf(node.closest('.pane'));
    return pane<0||reviewPaneMode(pane)!=='additions'
}
function savedLiveDiff(){return liveDiff?{entry:liveDiff.entry,mode:liveDiff.mode}:null}
function activateReviewPane(pi){switchPane(pi)}
function resetReviewNavigation(pi=active){
    if(pendingReviewPointer?.model===panes[pi])pendingReviewPointer=null;
    if(panes[pi])reviewCaretTargets.delete(panes[pi]);
    if(!reviewSelectionPane||reviewSelectionPane===panes[pi]){reviewSelected=null;reviewSelectionPane=null}
}
function setPaneReviewMode(pi,mode){
    const p=panes[pi];if(!p||p.history)return;
    if(mode!=='normal'&&!p.liveComparison){if(!liveDiff)return;p.setVersion(paneVersion('live',{entry:liveDiff.entry,doc:liveDiff.past},mode))}
    else p.version.mode=mode;
    syncLiveComparison();
    resetReviewNavigation(pi);
    refreshReviewUI();readingInteracted=true;rememberPosition()
}
function startReview(pi=active){
    const comparison=paneLiveComparison(pi)||liveDiff;if(!comparison)return;
    if(!reviewTaskMatchesEntry(comparison.entry)){
        if(reviewTask&&!reviewConfirmLoss())return;
        reviewTask={taskId:uid(),entry:clone(comparison.entry),units:{}};
        reviewBase=comparison.past;
        reviewReconcile('remote');queueReviewWrite()
    }else if(!reviewBase){reviewBase=comparison.past;reviewReconcile('remote')}
    setPaneReviewMode(pi,'review')
}
function setReviewMode(mode,pi=active){
    if(!liveDiff||reviewBusy)return;
    activateReviewPane(pi);
    if(mode==='review'){startReview(pi);return}
    setPaneReviewMode(pi,mode)
}
function openLiveDiff(entry,past,imported=false){
    if(reviewBusy)return false;
    if(!imported&&reviewTask&&!reviewTaskMatchesEntry(entry)&&!reviewConfirmLoss())return false;
    if(imported||reviewTask&&!reviewTaskMatchesEntry(entry)){
        reviewTask=null;reviewBase=null;queueReviewWrite()
    }
    captureReading();
    if(view==='blocks')switchView('thesis');
    if(panes[active]?.history){panes[active]=latestPaneFromHistory(panes[active]);pageLocked=pageLocked&&canLockPages()}
    resetReviewNavigation(active);
    panes[active]=makePane(panes[active],paneVersion('live',{entry:clone(entry),doc:past},'diff'));syncLiveComparison();
    if(dialog.open)dialog.close();$('menu').hidden=true;mobileClose();readingInteracted=true;
    renderNav();renderPanes(true);rememberPosition();return true
}
function exitLiveDiff(){
    if(reviewBusy)return;liveDiff=null;reviewSelected=null;reviewSelectionPane=null;
    for(const p of [...panes,...(homeLayout?.panes||[])])if(!p.history){p.setVersion(paneVersion());reviewCaretTargets.delete(p)}
    refreshReviewUI();readingInteracted=true;rememberPosition()
}
function exitPaneDiff(pi){
    if(reviewBusy)return;
    if(panes[pi]?.history){exitHistoricalDiff(pi);return}
    const p=panes[pi];if(!p)return;
    activateReviewPane(pi);p.setVersion(paneVersion());resetReviewNavigation(pi);syncLiveComparison();refreshReviewUI();readingInteracted=true;rememberPosition()
}
function reviewDocumentChanged(origin='local',doc=null){
    reviewReconcile(origin);
    if(!liveDiff)return;
    if(canProjectLocalReview(doc)){
        clearTimeout(reviewInputNavTimer);
        reviewInputNavTimer=setTimeout(finishReviewInputNavigation,650)
    }else{clearTimeout(reviewInputNavTimer);reviewInputNavTimer=null;updateReviewToolbar()}
    queueReviewProjection(doc)
}
function canProjectLocalReview(doc){
    return !!(doc&&liveDiff&&view==='thesis'&&!panes.some((p,i)=>!p.history&&reviewPaneMode(i)==='review'))
}
function finishReviewInputNavigation(){
    if(reviewInputNavTimer===null)return;
    if(editorComposing||editorPointer||mouseRangeDragActive||pendingReviewPointer?.down){clearTimeout(reviewInputNavTimer);reviewInputNavTimer=setTimeout(finishReviewInputNavigation,250);return}
    clearTimeout(reviewInputNavTimer);reviewInputNavTimer=null;
    if(!liveDiff)return;
    syncReviewCaretFromSelection();updateReviewToolbar()
}
function queueReviewProjection(doc=null){
    if(canProjectLocalReview(doc))reviewAdditionDocs.add(doc);
    else reviewAdditionFull=true;
    scheduleReviewAdditions();clearTimeout(reviewProjectionTimer);
    const run=()=>{
        if(editorComposing||editorPointer){reviewProjectionTimer=setTimeout(run,250);return}
        refreshReviewProjection()
    };
    reviewProjectionTimer=setTimeout(run,2200)
}
// Green paint follows the edited native hosts on the next frame. Full
// document navigation and the read-only deletion projection settle on idle.
function scheduleReviewAdditions(){
    if(!liveDiff||reviewAdditionFrame)return;
    reviewAdditionFrame=requestAnimationFrame(()=>{
        reviewAdditionFrame=0;
        if(!liveDiff||editorComposing||reviewProjectionTimer===null)return;
        const docs=[...reviewAdditionDocs],full=reviewAdditionFull;
        reviewAdditionDocs.clear();reviewAdditionFull=false;
        if(full)refreshReviewProjection(true);
        else if(docs.length)projectLocalReviewAdditions(docs)
    })
}
document.addEventListener('compositionend',scheduleReviewAdditions,true);
function currentReviewUnits(pi=active){
    const mode=reviewPaneMode(pi);
    const comparison=paneLiveComparison(pi);if(!comparison||mode==='normal'||!db)return [];
    const units=reviewUnits(comparison.past,db,reviewIsDiffMode(mode));
    if(mode==='additions')return units.filter(u=>u.side!=='old'&&(u.kind!=='note'||u.now));
    return mode==='review'?units.filter(u=>reviewTask?.units[u.key]?.status!=='accepted'):units
}
function reviewLocation(u,pi=active){
    if(u.owner===DOCUMENT_ROOT)return DOCUMENT_ROOT;
    if(find(u.owner)&&spaceOf(u.owner)==='thesis')return u.owner;
    const old=paneLiveComparison(pi)?.past?.thesis||[],map=new Map(old.map(n=>[n.id,n]));
    let parent=map.get(u.owner)?.parent;
    while(parent){if(find(parent))return parent;parent=map.get(parent)?.parent}
    const i=old.findIndex(n=>n.id===u.owner);
    return old.slice(i+1).find(n=>find(n.id))?.id||old.slice(0,Math.max(0,i)).reverse().find(n=>find(n.id))?.id||db.thesis[0]?.id||null
}
// Selection changes on pointerdown, before the browser delivers the click.
// Reserve the widest position counter so wrapping cannot move the hit target.
function updateReviewCount(count,total,index,review=false){
    const suffix=review?' 处待审阅':' 处差异';
    const value=review&&!total?'审阅完成':(index>=0?(index+1)+' / ':'')+total+suffix;
    const reserve=review&&!total?value:total+' / '+total+suffix;
    let visible=count.querySelector('.reviewCountValue'),space=count.querySelector('.reviewCountReserve');
    if(!visible){visible=el('span','reviewCountValue');space=el('span','reviewCountReserve');space.setAttribute('aria-hidden','true');count.replaceChildren(visible,space)}
    if(visible.textContent!==value)visible.textContent=value;
    if(space.textContent!==reserve)space.textContent=reserve;
}
function reviewControls(pane){
    let bar=pane.querySelector(':scope > .toolbar');
    if(!bar){bar=el('div','toolbar');pane.prepend(bar)}
    const controls=el('div','reviewControls');
    const modes=el('div','reviewModes');
    const paneIndex=()=>[...paneBox.children].indexOf(pane);
    const toggle=btn('Diff',()=>{const pi=paneIndex();setReviewMode(reviewPaneMode(pi)==='diff'?'additions':'diff',pi)});
    toggle.dataset.reviewToggle='';modes.append(toggle);
    controls.append(modes);
    const nav=el('div','reviewNavigation');
    for(const [key,label,fn] of [['prev','上一处',()=>stepReview(-1,paneIndex())],['next','下一处',()=>stepReview(1,paneIndex())],
        ['accept','接受',()=>acceptReview()],['reject','拒绝',()=>rejectReview()]]){
        const button=btn(label,()=>{activateReviewPane(paneIndex());fn()});button.dataset.reviewAction=key;nav.append(button)
    }
    const count=el('span','small reviewCount');nav.append(count);controls.append(nav);
    const exit=btn('退出 Diff',()=>exitPaneDiff(paneIndex()));exit.dataset.reviewAction='exit';controls.append(exit);
    bar.append(controls);updateReviewShortcutHints(controls)
}
function updateComparisonToggle(toggle,mode,entry){
    const additions=mode==='additions';
    toggle.textContent=additions?'增量':'Diff';
    toggle.classList.toggle('active',reviewIsDiffMode(mode));
    const action=mode==='diff'?'当前 Diff · 切换为增量':additions?'当前增量 · 切换为 Diff':'进入 Diff';
    const basis=entry?[entry.tag?.name,entry.id.slice(0,8)].filter(Boolean).join(' · '):'初始空版本';
    toggle.title='对照版本：'+basis+' · '+action;
    toggle.setAttribute('aria-label',toggle.title)
}
function updateReviewToolbar(){
    for(const [pi,pane] of [...paneBox.children].entries()){
        const existing=pane.querySelector('.reviewControls');
        if(!liveDiff||pane.classList.contains('historicalPane')||view!=='thesis'){existing?.remove();continue}
        if(!existing)reviewControls(pane);
        const c=pane.querySelector('.reviewControls'),mode=reviewPaneMode(pi);
        const units=currentReviewUnits(pi),index=units.findIndex(u=>u.key===reviewSelectedFor(pi));
        const toggle=c.querySelector('[data-review-toggle]');
        const comparison=paneLiveComparison(pi)||liveDiff;
        updateComparisonToggle(toggle,mode,comparison.entry);toggle.disabled=reviewBusy;
        const exit=c.querySelector('[data-review-action="exit"]');exit.hidden=mode==='normal';exit.disabled=reviewBusy;
        const nav=c.querySelector('.reviewNavigation');nav.hidden=mode==='normal';
        updateReviewCount(c.querySelector('.reviewCount'),units.length,index,mode==='review');
        for(const b of nav.querySelectorAll('button')){
            const action=b.dataset.reviewAction;b.hidden=['accept','reject'].includes(action)&&mode!=='review';
            b.disabled=reviewBusy||!units.length||(['accept','reject'].includes(action)&&index<0)||(action==='reject'&&guestEditor)
        }
        c.title='对照版本：'+(comparison.entry.tag?.name||new Date(comparison.entry.time).toLocaleString())
    }
}
function refreshReviewUI(){updateReviewToolbar();refreshReviewProjection()}
function reviewSelectedFor(pi){
    return !reviewSelectionPane||reviewSelectionPane===panes[pi]?reviewSelected:null
}
function reviewSelect(key,pi=active){
    if(pendingReviewPointer?.model===panes[pi])pendingReviewPointer=null;
    if(key&&!currentReviewUnits(pi).some(u=>u.key===key))key=null;
    if(reviewSelected===key&&reviewSelectionPane===panes[pi])return;
    reviewSelected=key;reviewSelectionPane=panes[pi]||null;
    paintReviewSelection();updateReviewToolbar()
}
function reviewTarget(unit,pane){
    const matches=[...pane.querySelectorAll('[data-review-unit]')].filter(e=>
        (e._reviewKeys?.has(unit.key)||e.dataset.reviewUnit===unit.key)&&e.getClientRects().length);
    return matches.find(e=>!matches.some(other=>other!==e&&other.contains(e)))
}
function paintReviewSelection(){
    for(const e of paneBox.querySelectorAll('.pane:not(.historicalPane) .reviewSelected'))e.classList.remove('reviewSelected');
    const pi=reviewSelectionPane?panes.indexOf(reviewSelectionPane):active,pane=paneBox.children[pi];
    if(reviewSelected&&pane&&!pane.classList.contains('historicalPane')&&reviewPaneMode(pi)!=='normal'){
        reviewTarget({key:reviewSelected},pane)?.classList.add('reviewSelected')
    }
}
function reviewElement(node){return node?.nodeType===Node.ELEMENT_NODE?node:node?.parentElement}
function reviewPositionAt(pane,target,selection=null){
    target=reviewElement(target);
    if(!target||!pane.contains(target))return null;
    const ghost=target.closest('.reviewGhost');
    if(ghost)return {key:ghost.dataset.reviewUnit};
    const card=target.closest('.visualCard'),doc=card?.closest('.visualDocument');
    if(card&&doc){
        const indices=[...reviewCardMap(doc)].filter(([,c])=>c===card).map(([i])=>i);
        if(!indices.length)return {owner:doc._owner,index:0};
        let offset=0;
        const area=target.closest('.richText');
        if(area&&indices.length>1){
            // Native editing can temporarily hold several Markdown paragraphs
            // in one card. Count the preceding serialized parts, not its box.
            let block=target;while(block&&block.parentElement!==area&&block!==area)block=block.parentElement;
            if(block===area&&selection?.focusNode===area)block=area.childNodes[selection.focusOffset];
            if(block&&block!==area){
                const prefix=el('div','richText');
                for(const n of area.childNodes){if(n===block)break;prefix.append(n.cloneNode(true))}
                offset=visualParts(richMarkdown(prefix)).length
            }
        }
        return {owner:doc._owner,index:indices[Math.min(offset,indices.length-1)],exact:true}
    }
    const cover=target.closest('.coverField');
    if(cover?.dataset.coverKey)return {key:reviewKey('cover',cover.dataset.coverKey)};
    const heading=target.closest('.editableHeading');
    if(heading)return {owner:heading.dataset.bindObject,index:-1,exact:true};
    const owner=target.closest('.visualDocument')?._owner||target.closest('details.child')?.dataset.sectionId||pane._readingId;
    return owner?{owner,index:-3}:null
}
function reviewUnitAtPosition(units,pos){
    if(!pos)return null;
    if(pos.key)return units.find(u=>u.key===pos.key)||null;
    if(!pos.exact)return null;
    const at=(u)=>u.owner===pos.owner&&u.newParts?.some(p=>p.visualIndex===pos.index);
    return units.find(u=>u.kind==='section'&&u.side==='new'&&u.ids.includes(pos.owner)||
        u.kind==='body'&&at(u)||u.kind==='objectMove'&&at(u.source)||
        u.kind==='title'&&u.owner===pos.owner&&pos.index===-1)||null
}
function reviewViewportTop(pane){
    return Math.max(pane.getBoundingClientRect().top,pane.querySelector(':scope > .toolbar')?.getBoundingClientRect().bottom||0)
}
function reviewInViewport(pane,target){
    if(!target?.isConnected||!pane.contains(target)||!target.getClientRects().length)return false;
    const rect=target.getBoundingClientRect();
    return rect.bottom>reviewViewportTop(pane)&&rect.top<pane.getBoundingClientRect().bottom
}
function reviewStoredPosition(pane,stored){
    if(!stored)return null;
    const target=reviewElement(stored.node);
    if(target?.isConnected)return reviewInViewport(pane,target)?reviewPositionAt(pane,stored.node,stored):null;
    // Returning from the annotation overview reconstructs the body DOM.
    // Resolve the saved logical position against the new cards instead.
    const pos=stored.position;
    if(!pos)return null;
    const doc=[...pane.querySelectorAll('.visualDocument')].find(d=>d._owner===pos.owner);
    const card=pos.index===-1?[...pane.querySelectorAll('.editableHeading')].find(h=>h.dataset.bindObject===pos.owner):doc&&reviewCardMap(doc).get(pos.index);
    return reviewInViewport(pane,card)?pos:null
}
function reviewLivePosition(pi,units){
    const pane=paneBox.children[pi],model=panes[pi];if(!pane)return null;
    const key=reviewSelectedFor(pi),selected=key&&units.find(u=>u.key===key);
    if(selected&&reviewInViewport(pane,reviewTarget(selected,pane)))return {key};
    const stored=reviewStoredPosition(pane,reviewCaretTargets.get(model));
    if(stored)return stored;
    // No caret (e.g. clicking the chapter tree or scrolling): use the first
    // visible body position, before that part rather than a previous jump.
    const top=reviewViewportTop(pane);
    const first=[...pane.querySelectorAll('.editableHeading,.visualCard,.reviewGhost')].find(e=>
        e.getClientRects().length&&e.getBoundingClientRect().bottom>top+1);
    const pos=first&&reviewPositionAt(pane,first);
    if(pos?.key)return {...pos,before:true};
    if(pos)return {...pos,index:pos.index===-1?-3:pos.index-.5,exact:false};
    return {owner:model?.id,index:-3}
}
function reviewUnitPosition(u){
    return u.kind==='section'||u.kind==='move'?-2:u.kind==='title'?-1:
        u.kind==='body'&&u.side==='old'?(u.visualIndex??Infinity)-.25:u.visualIndex??Infinity
}
function reviewStepUnit(units,pos,delta,oldDoc,newDoc,wrap=true){
    if(!units.length)return null;
    const boundary=wrap?(delta>0?units[0]:units.at(-1)):null;
    const current=reviewUnitAtPosition(units,pos);
    if(current){
        const i=units.indexOf(current);
        return units[i+(pos.before?(delta>0?0:-1):delta)]||boundary
    }
    const ranks=reviewRanks(oldDoc,newDoc),rank=ranks.get(pos?.owner);
    if(rank===undefined)return delta>0?units[0]:units.at(-1);
    const ordered=delta>0?units:[...units].reverse();
    return ordered.find(u=>{
        const r=ranks.get(u.owner);
        if(r===undefined)return false;
        return delta>0?r>rank||r===rank&&reviewUnitPosition(u)>pos.index:
            r<rank||r===rank&&reviewUnitPosition(u)<pos.index
    })||boundary
}
function clearReviewJumpSelection(pane){
    getSelection()?.removeAllRanges();
    if(pane.contains(document.activeElement)&&document.activeElement.closest('.richText,.editableTitle,math-field'))document.activeElement.blur();
    for(const doc of pane.querySelectorAll('.visualDocument')){doc._clearObject?.();doc._clearMixed?.()}
    clearNoteLabel();clearHistoricalObject();
    for(const e of pane.querySelectorAll('.networkJumpHighlight'))e.classList.remove('networkJumpHighlight')
}
function jumpReview(unit,pi=active){
    if(!unit||!liveDiff)return;
    pi=livePaneIndex(pi);if(pi<0)return;
    const owner=reviewLocation(unit,pi);
    const pane=paneBox.children[pi];
    if(pane)clearReviewJumpSelection(pane);
    if(owner&&(!pane||!ensureChapterOwner(pane,owner)))select(owner,pi);
    const dest=paneBox.children[pi]||paneBox.firstElementChild;
    if(!dest)return;
    dest.tabIndex=-1;dest.focus({preventScroll:true});
    reviewCaretTargets.delete(panes[pi]);activateReviewPane(pi);
    // Open folded chapters/objects before resolving the final target.
    ensureChapterOwner(dest,owner);
    reviewSelected=unit.key;reviewSelectionPane=panes[pi];
    if(unit.coverKey){const row=[...dest.querySelectorAll('.coverField')].find(e=>e.dataset.coverKey===unit.coverKey);const details=row?.closest('details');if(details)details.open=true}
    refreshReviewProjection();const target=reviewTarget(unit,dest);
    if(target){target.closest('.visualCard')?._setFolded?.(false);dest._restoringReading=false;target.scrollIntoView({block:'center',behavior:'instant'})}
    else showToast('已定位到修改所在章节');
    if(lockedPages()){
        const body=unit.kind==='objectMove'?unit.source:unit;
        alignLockedPeer(pi,{owner,object:body.newParts?.[0]?.id||null,visualIndex:body.visualIndex,index:body.visualIndex==null?0:undefined});
    }
    paintReviewSelection();updateReviewToolbar()
}
function stepReview(delta,pi=active){
    if(reviewBusy)return;
    flushPendingReviewCaret();
    finishReviewInputNavigation();
    const units=currentReviewUnits(pi);if(!units.length)return;
    const next=reviewStepUnit(units,reviewLivePosition(pi,units),delta,paneLiveComparison(pi).past,db,reviewIsDiffMode(reviewPaneMode(pi)));
    if(next){recordNavigation(pi);jumpReview(next,pi)}
}
function nextReviewAfter(units,index){
    const remaining=currentReviewUnits(),next=units.slice(index+1).find(u=>remaining.some(x=>x.key===u.key));
    reviewSelected=null;reviewSelectionPane=null;
    if(next)jumpReview(remaining.find(u=>u.key===next.key));
    else if(remaining.length)jumpReview(remaining.at(-1));
    else refreshReviewUI()
}
function acceptReview(){
    if(reviewBusy||reviewPaneMode()!=='review'||!reviewTaskMatches())return;
    const units=currentReviewUnits(),i=units.findIndex(u=>u.key===reviewSelectedFor(active));if(i<0)return;
    endTypingUndo();checkpoint();
    const u=units[i];reviewTask.units[u.key]={...reviewTask.units[u.key],status:'accepted',owner:u.owner,signature:u.signature};
    queueReviewWrite();nextReviewAfter(units,i);scheduleToolbarUpdate()
}
function reviewNormalize(nodes){
    const ids=new Set(nodes.map(n=>n.id)),out=[],seen=new Set();
    for(const n of nodes)if(n.parent&&!ids.has(n.parent))throw new Error('请先恢复目标父章节');
    function walk(parent,level){for(const n of nodes)if((n.parent||null)===parent&&!seen.has(n.id)){seen.add(n.id);n.level=level;n.order=out.length;out.push(n);walk(n.id,level+1)}}
    walk(null,1);if(out.length!==nodes.length)throw new Error('目录存在冲突，无法拒绝此项');return out
}
function reviewPutNode(nodes,n,base){
    const i=base.findIndex(x=>x.id===n.id),after=base.slice(i+1).find(x=>(x.parent||null)===(n.parent||null)&&nodes.some(y=>y.id===x.id));
    const at=after?nodes.findIndex(x=>x.id===after.id):nodes.length;
    nodes.splice(at,0,n)
}
function reviewCandidate(unit){
    const past=paneLiveComparison().past,result=editableSnapshot(),nodes=result.thesis,base=past.thesis,old=reviewNodeMap(past);
    const node=nodes.find(n=>n.id===unit.owner);
    if(unit.kind==='title'&&unit.coverKey){
        result.cover={...result.cover};if(unit.old.stored===undefined)delete result.cover[unit.coverKey];else result.cover[unit.coverKey]=unit.old.stored;
        if(!Object.keys(result.cover).length)delete result.cover;
    }
    else if(unit.kind==='title'&&unit.owner===DOCUMENT_ROOT){if(unit.old.stored)result.title=unit.old.stored;else delete result.title}
    else if(unit.kind==='title'){node.title=unit.old.title;if('numbered' in unit.old)node.numbered=unit.old.numbered;else delete node.numbered;if(unit.old.restart)node.restart=unit.old.restart;else delete node.restart}
    else if(unit.kind==='move'){
        nodes.splice(nodes.indexOf(node),1);node.parent=unit.old.parent;reviewPutNode(nodes,node,base)
    }else if(unit.kind==='section'){
        const ids=new Set(unit.ids);
        if(unit.side==='new'){
            for(const n of nodes)if(!ids.has(n.id)&&ids.has(n.parent)){
                const parent=old.get(n.id)?.parent??unit.now.parent;
                n.parent=parent||null
            }
            result.thesis=nodes.filter(n=>!ids.has(n.id))
        }else{
            for(const n of unit.nodes){const restored={...clone(n),body:reviewStrip(n.body)};reviewPutNode(nodes,restored,base)}
        }
    }else{
        const edits=unit.kind==='objectMove'?[unit.destination,unit.source]:[unit];
        for(const owner of new Set(edits.map(u=>u.owner))){
            const n=nodes.find(x=>x.id===owner);
            for(const u of edits.filter(x=>x.owner===owner).sort((a,b)=>b.start-a.start||b.end-a.end)){
                const replacement=u.oldParts.map(x=>x.raw).join('\n\n');
                const insertion=u.start===u.end&&replacement;
                n.body=n.body.slice(0,u.start)+(insertion?(u.start?'\n\n':'')+replacement+(u.end<n.body.length?'\n\n':''):replacement)+n.body.slice(u.end)
            }
        }
    }
    result.thesis=reviewNormalize(result.thesis);
    return result
}
async function rejectReview(){
    if(reviewBusy||reviewPaneMode()!=='review'||!reviewTaskMatches()||!requireEditAccess())return;
    const selected=reviewSelectedFor(active);if(!selected)return;
    reviewBusy=true;updateReviewToolbar();const workspace=currentWorkspace.id;
    try{
        if(!await flushDocument()||workspace!==currentWorkspace?.id)return;
        const units=currentReviewUnits(),i=units.findIndex(u=>u.key===selected);if(i<0)return;
        const u=units[i],before=reviewUndoSnapshot(),candidate=reviewCandidate(u);
        paneBox.inert=true;saving=true;status('保存中');
        const r=await api('/api/save',captureSubmission(candidate,{reviewAction:'reject'}),AbortSignal.timeout(5000));
        if(workspace!==currentWorkspace?.id)return;
        endTypingUndo();pushEditHistory(undoStack,before,null,30);redoStack=[];
        Object.assign(db,r.reviewDocument||candidate,{revision:r.revision,restoreEpoch:r.restoreEpoch??db.restoreEpoch??null,paragraphs:r.paragraphs,sourcePending:!!r.sourcePending,sourceError:r.sourceError||null,historyPending:r.historyPending||null});if(!candidate.title)delete db.title;if(!candidate.cover)delete db.cover;updateDocumentIdentity();
        syncBase=editableSnapshot();dirty=false;version++;persistDraft();reindex();reviewReconcile('local');
        for(const p of panes)if(!p.history&&p.id&&p.id!==DOCUMENT_ROOT&&!find(p.id))p.id=reviewLocation(u);
        renderNav();renderPanes();syncStatus();nextReviewAfter(units,i)
    }catch(e){if(e.temporary)waitForReconnect();else if(e.status===409)syncNeeded=true;else showToast(e.message)}
    finally{saving=false;paneBox.inert=false;reviewBusy=false;updateReviewToolbar();queueReviewWrite();scheduleToolbarUpdate();if(syncNeeded||syncSignalPending)syncNow()}
}
// Inline deletion ghosts have no light-DOM contents. Their isolated shadow
// tree participates in line wrapping but never in native document ranges,
// MathLive or serialization. Block deletions remain outside edit hosts.
function removeReviewGhosts(root,selector='.reviewGhost',shouldRemove=()=>true){
    const parents=new Set();
    for(const ghost of root.querySelectorAll(selector)){
        if(!shouldRemove(ghost))continue;
        if(ghost.classList.contains('reviewInlineGhost'))parents.add(ghost.parentNode);
        ghost.remove()
    }
    for(const parent of parents)parent.normalize();
    return parents.size>0
}
function clearReviewProjection(){
    removeReviewGhosts(paneBox);
    for(const pane of paneBox.children)pane.classList.remove('reviewAdditionsOnly');
    removeReviewGhosts(dialog);
    for(const ghost of paneBox.querySelectorAll('.reviewNoteFallback'))ghost.remove();
    for(const marker of paneBox.querySelectorAll('[data-note-diff]')){delete marker.dataset.noteDiff;marker.removeAttribute('aria-description')}
    for(const e of paneBox.querySelectorAll('[data-review-unit]')){
        delete e.dataset.reviewUnit;e.classList.remove('reviewSelected','reviewGreen','reviewTitleAdded');delete e._reviewKeys
    }
    clearReviewAdditions();
}
function clearReviewAdditions(){
    for(const root of [paneBox,dialog]){
        for(const card of root.querySelectorAll('.visualCard')){delete card._reviewPaint;delete card._reviewTablePaint;delete card._reviewPairKeys;delete card._reviewPaintRaw;delete card._reviewRanges}
        for(const e of root.querySelectorAll('.reviewGreen,.reviewTitleAdded'))e.classList.remove('reviewGreen','reviewTitleAdded');
    }
    CSS.highlights?.delete('paper-review-added')
}
function reviewPairDOM(a,b){
    const host=el('div','reviewPair');
    if(!a||!b){const node=historyRenderedPart(a||b);node.classList.add(a?'historyRemoved':'historyAdded');host.append(node)}
    else if(historyAcademicTableDiff(a,b,host)){}
    else if(a.kind===b.kind&&a.kind!=='equation')historyDiffDOM(historyRenderedPart(a),historyRenderedPart(b),host);
    else for(const [p,cls] of [[a,'historyRemoved'],[b,'historyAdded']]){const node=historyRenderedPart(p);node.classList.add(cls);host.append(node)}
    return host
}
function reviewGhost(unit,host,before=null){
    const ghost=el('div','reviewGhost');ghost.dataset.reviewUnit=unit.key;ghost.contentEditable='false';
    for(const event of ['pointerdown','click','contextmenu','dblclick'])ghost.addEventListener(event,e=>e.stopPropagation());
    for(const event of ['copy','cut','paste','beforeinput','keydown'])ghost.addEventListener(event,e=>e.stopPropagation());
    host.insertBefore(ghost,before);return ghost
}
function reviewMark(target,unit){
    if(!target)return;target.dataset.reviewUnit=unit.key;(target._reviewKeys||=new Set()).add(unit.key)
}
function reviewCardMap(doc){
    const map=new Map();let index=0;
    for(const card of doc.querySelectorAll(':scope > .visualBody > .visualCard')){
        const parts=liveCardParts(card);card._reviewVisualStart=index;
        for(const p of parts)map.set(index++,card)
    }
    return map
}
function reviewInlineDeletion(node){
    return !!node.parentElement?.closest('p,h1,h2,h3,h4,h5,h6,li,td,th,blockquote')&&
        !node.matches('p,h1,h2,h3,h4,h5,h6,li,td,th,blockquote,div,section,table,ul,ol,pre');
}
function reviewOldFragments(group,part,inline=false){
    const removed=[...group.querySelectorAll('.historyRemoved')].filter(e=>!e.parentElement.closest('.historyRemoved'));
    if(part?.kind==='text')return removed.filter(e=>!inline||!reviewInlineDeletion(e)).map(e=>e.cloneNode(true));
    if(!removed.length)return [];
    // Preserve complete table/figure/math geometry rather than extracting
    // a table cell or image from its required layout context.
    const node=historyRenderedPart(part);node.classList.add('historyRemoved');return [node]
}
// Both thesis and note drafts use native live cards, with deletion ghosts
// outside the stored parts and CSS highlights on the actual editable text.
function projectReviewBody(doc,cards,u,unit,additionsOnly,onlyCards=null){
    for(const p of u.pairs){
        const card=p.b?cards.get(p.b.visualIndex):cards.get(u.visualIndex);
        if(onlyCards&&!onlyCards.has(card))continue;
        if(additionsOnly&&(!p.b||!card))continue;
        if(p.b&&card)(card._reviewPairKeys||=[]).push(reviewPaintPairKey(p,card));
        if(card&&tableSameStructure(p.a,p.b)){
            const fields=tableChangedFields(p.a,p.b);card._reviewTablePaint=fields.map(field=>({...field,unit}));
            for(const field of fields){const dest=field.key==='caption'?card.querySelector('.tableCaption'):field.key==='note'?card.querySelector('.academicTableNote'):[...card.querySelectorAll('[data-cell]')].find(c=>c.dataset.cell===field.key);if(dest&&!additionsOnly)reviewMark(dest,unit)}
            continue
        }
        const group=reviewPairDOM(p.a,p.b);
        if(p.a&&!additionsOnly&&reviewShowsDeletions(doc)){
            const fragments=reviewOldFragments(group,p.a,!!(p.b?.kind==='text'&&card?.querySelector('.richText')));
            if(fragments.length){
                const host=card||doc,first=card?card.querySelector(':scope > .visualCardContent'):null;
                const ghost=reviewGhost(unit,host,first);ghost.append(...fragments);reviewMark(ghost,unit)
            }
        }
        if(p.b&&card){
            if(!additionsOnly)reviewMark(card,unit);
            if(p.b.kind==='text'){
                (card._reviewPaint||=[]).push({group,index:p.b.visualIndex-card._reviewVisualStart,unit})
            }else if(group.querySelector('.historyAdded'))card.classList.add('reviewGreen')
        }
    }
}
function reviewPaintPairKey(pair,card){return JSON.stringify([pair.a?.raw,pair.b?.raw,pair.b?.visualIndex-card._reviewVisualStart])}
// The full projection establishes a baseline for all visible cards. Native
// prose edits only realign their own chapter (or note draft); unchanged cards
// retain their rendered diff, ranges and existing deletion ghosts.
function projectLocalReviewAdditions(edited){
    const docs=new Set();
    for(const doc of edited){
        if(doc._reviewNoteContext){if(dialog.open&&dialog.contains(doc))docs.add(doc);continue}
        for(const pane of paneBox.children){
            const pi=[...paneBox.children].indexOf(pane);
            if(panes[pi]?.history||!reviewIsDiffMode(reviewPaneMode(pi)))continue;
            for(const other of pane.querySelectorAll('.visualDocument'))if(other._owner===doc._owner)docs.add(other)
        }
    }
    const repaint=new Set();
    for(const doc of docs){
        const context=doc._reviewNoteContext;
        if(context&&!reviewIsDiffMode(reviewPaneMode(panes.indexOf(context.pane))))continue;
        const pi=context?panes.indexOf(context.pane):[...paneBox.children].indexOf(doc.closest('.pane')),comparison=paneLiveComparison(pi);if(!comparison)continue;
        const old=(context?comparison.past.blocks:comparison.past.thesis).find(n=>n.id===doc._owner);
        const cards=reviewCardMap(doc);
        if(!context&&!old){for(const card of cards.values())card.classList.add('reviewGreen');continue}
        const current=context?context.getValue():find(doc._owner)?.body;
        if(current===undefined)continue;
        const pairs=historyLayoutPairs(reviewParts(old?.body||''),reviewParts(current)),byCard=new Map();
        for(const pair of pairs){
            if(pair.layoutOnly||!pair.b)continue;
            const card=cards.get(pair.b.visualIndex);if(!card)continue;
            if(!byCard.has(card))byCard.set(card,[]);
            byCard.get(card).push(pair)
        }
        for(const card of new Set(cards.values())){
            const next=byCard.get(card)||[],keys=next.map(pair=>reviewPaintPairKey(pair,card)),previous=card._reviewPairKeys||[];
            if(!keys.length&&!previous.length)continue;
            if(card._reviewPaintRaw===card._part.raw&&keys.length===previous.length&&keys.every((key,i)=>key===previous[i]))continue;
            delete card._reviewPaint;delete card._reviewTablePaint;delete card._reviewPairKeys;
            card.classList.remove('reviewGreen');for(const n of card.querySelectorAll('.reviewGreen'))n.classList.remove('reviewGreen');
            const unit={key:reviewKey('local-paint',doc._owner)};
            projectReviewBody(doc,cards,{pairs:next},unit,true);repaint.add(card)
        }
    }
    if(repaint.size)paintReviewAdditions(false,repaint)
}
function projectReviewNote(additionsOnly){
    if(!dialog.open)return;
    const doc=dialog.querySelector('.visualDocument'),context=doc?._reviewNoteContext;
    if(!context)return;
    const pi=panes.indexOf(context.pane);
    if(pi<0||panes[pi].history||!reviewIsDiffMode(reviewPaneMode(pi)))return;
    const old=paneLiveComparison(pi).past.blocks.find(n=>n.id===context.id);
    const before=reviewParts(old?.body||''),after=reviewParts(context.getValue());
    const cards=reviewCardMap(doc),unit={key:reviewKey('note',context.id)};
    for(const pair of historyLayoutPairs(before,after)){
        if(pair.layoutOnly)continue;
        projectReviewBody(doc,cards,{pairs:[pair],visualIndex:after[pair.j]?.visualIndex??Infinity},unit,additionsOnly)
    }
}
// Deleted labels are projections of the old binding, not new document content.
function projectDeletedNote(marker,u,pane,docs,mapFor){
    const old=paneLiveComparison([...paneBox.children].indexOf(pane)).past.thesis.find(n=>n.id===u.owner),doc=docs.get(u.owner);
    const binding=objectNoteBindings(u.old)[0];
    if(binding){
        const id=binding.targetId;
        const target=[...pane.querySelectorAll('.editableHeading[data-bind-object],.visualCard[data-object],.resizeImage[data-subfigure]')].find(e=>(e.dataset.subfigure||e.dataset.object||e.dataset.bindObject)===id);
        const parent=target?.matches('.visualCard')?target.querySelector(':scope > .visualCardHead'):target;
        if(parent){marker.classList.add('reviewObjectNote');parent.append(marker);return true}
        // The object itself may also have been removed from the current version.
        const ghost=[...pane.querySelectorAll('.reviewGhost')].find(e=>{
            if([...e.querySelectorAll('[data-subfigure]')].some(image=>image.dataset.subfigure===id))return true;
            const parts=old&&reviewParts(old.body).filter(p=>p.id===id||objectIds({body:p.original}).includes(id));
            return parts?.some(p=>e._reviewKeys?.has(reviewKey('object',old.id,p.id,'old'))||e._reviewKeys?.has(reviewKey('object-move',p.id)))
        });
        if(ghost){const image=[...ghost.querySelectorAll('[data-subfigure]')].find(e=>e.dataset.subfigure===id);(image||ghost).append(marker);return true}
    }
    const free=freeNotePlacements(u.old)[0],page=pane.querySelector(':scope > .page');
    if(free&&page&&pane._readingPane?.id===free.pageId){
        marker.classList.add('reviewFreeNote');marker.style.left='clamp(0px,'+(free.x*100)+'%,calc(100% - 80px))';marker.style.top='clamp(0px,'+free.y+'px,calc(100% - 24px))';page.append(marker);return true
    }
    if(!old||!doc)return false;
    const before=reviewParts(old.body),after=reviewParts(find(old.id)?.body||''),cards=mapFor(doc);
    const token='[[embed:'+u.noteId+']]';
    const oldParts=visualParts(old.body),original=oldParts.find(p=>p.raw.includes(token));
    if(!original)return false;
    const pairs=historyLayoutPairs(before,after),pair=pairs.find(p=>p.a?.original.includes(token));
    const card=pair?.b&&cards.get(pair.b.visualIndex),area=card?.querySelector('.richText');
    if(area&&original.kind==='text'){
        const rendered=historyRenderedPart(original),label=[...rendered.querySelectorAll('.historicalAnnotation')].find(e=>e.dataset.noteId===u.noteId);
        if(label){
            const source=historyLiveRuns(rendered,true),target=historyLiveRuns(area,true);
            const offset=source.runs.filter(r=>r.node.compareDocumentPosition(label)&Node.DOCUMENT_POSITION_FOLLOWING).at(-1)?.end||0;
            const changes=window.Diff?.diffArrays(historyLiveTokens(source),historyLiveTokens(target),{timeout:60});
            let a=0,b=0,mapped=null;
            for(const c of changes||[]){const len=c.value.length;if(c.added){b+=len;continue}if(a<=offset&&offset<=a+len){mapped=b+(c.removed?0:offset-a);break}a+=len;if(!c.removed)b+=len}
            const range=mapped!==null&&reviewInlineBoundary(target,mapped);
            if(range){marker.classList.add('reviewGhost','reviewInlineGhost','reviewInlineNote');marker.textContent='';marker.contentEditable='false';range.insertNode(marker);return true}
        }
    }
    // A removed paragraph or standalone anchor belongs at its old block boundary.
    const index=oldParts.indexOf(original);
    const next=pair?after[pair.j]:pairs.find(p=>p.a?.visualIndex>index&&p.b)?.b;
    const body=doc.querySelector(':scope > .visualBody');
    if(body){body.insertBefore(marker,next?cards.get(next.visualIndex)||null:null);return true}
    return false
}
function projectLoadedChapter(doc){
    if(!doc.isConnected||!liveDiff||view!=='thesis')return;
    const pi=[...paneBox.children].indexOf(doc.closest('.pane'));
    if(pi<0||reviewPaneMode(pi)==='normal')return;
    if(editorComposing||editorPointer||reviewInputNavTimer!==null||Date.now()-lastEditorInput<650&&doc.contains(document.activeElement)){queueReviewProjection(doc);return}
    refreshReviewProjection(false,doc)
}
// Paint only the newly mounted cards. Navigation still comes from the full
// document model, so unloaded differences remain reachable.
function projectChapterBatch(doc,batch){
    if(!doc.isConnected||!liveDiff||view!=='thesis'||!batch.length)return;
    const pane=doc.closest('.pane'),pi=[...paneBox.children].indexOf(pane),mode=reviewPaneMode(pi);
    if(pi<0||mode==='normal')return;
    if(reviewInputNavTimer!==null&&canProjectLocalReview(doc)){queueReviewProjection(doc);return}
    const previous=pane._chapterReviewUnits;
    const comparison=paneLiveComparison(pi);
    if(!previous||previous.version!==version||previous.diff!==comparison||previous.mode!==mode||mode==='review')pane._chapterReviewUnits={version,diff:comparison,mode,units:currentReviewUnits(pi)};
    const cards=reviewCardMap(doc),selected=new Set(batch);
    const project=(u,unit)=>{if(u.owner===doc._owner)projectReviewBody(doc,cards,u,unit,false,selected)};
    for(const u of pane._chapterReviewUnits.units){
        if(u.kind==='body')project(u,u);
        else if(u.kind==='objectMove'){project(u.source,u);project(u.destination,u)}
        else if(u.kind==='section'&&u.side==='new'&&u.ids.includes(doc._owner))for(const card of batch){card.classList.add('reviewGreen');reviewMark(card,u)}
    }
    paintReviewAdditions(true,batch)
}
function refreshReviewProjection(additionsOnly=false,loadedDoc=null){
    if(!additionsOnly&&!loadedDoc){clearTimeout(reviewProjectionTimer);reviewProjectionTimer=null;reviewAdditionDocs.clear();reviewAdditionFull=false;finishReviewInputNavigation()}
    const anchors=additionsOnly?[]:[...paneBox.children].filter(p=>!loadedDoc||p.contains(loadedDoc)).map(p=>{const card=firstVisibleChapterCard(p,12);return [p,card,card?.getBoundingClientRect().top]});
    if(!loadedDoc){if(additionsOnly)clearReviewAdditions();else clearReviewProjection()}
    else{
        removeReviewGhosts(loadedDoc);
        for(const card of loadedDoc.querySelectorAll('.visualCard')){delete card._reviewPaint;delete card._reviewTablePaint;delete card._reviewPairKeys;delete card._reviewPaintRaw;card.classList.remove('reviewGreen')}
        for(const e of loadedDoc.querySelectorAll('.reviewGreen'))e.classList.remove('reviewGreen');
    }
    if(!liveDiff||view!=='thesis'){for(const [p,c,y] of anchors)if(c?.isConnected)p.scrollTop+=c.getBoundingClientRect().top-y;return}
    for(const [pi,pane] of [...paneBox.children].entries()){
        if(pane.classList.contains('historicalPane'))continue;
        if(loadedDoc&&!pane.contains(loadedDoc))continue;
        pane.classList.toggle('reviewAdditionsOnly',reviewPaneMode(pi)==='additions');
        if(reviewPaneMode(pi)==='normal')continue;
        const comparison=paneLiveComparison(pi);
        const units=currentReviewUnits(pi);
        const docs=new Map((loadedDoc?[loadedDoc]:[...pane.querySelectorAll('.visualDocument')]).filter(d=>!d._finishChapterLoading||additionsOnly).map(d=>[d._owner,d]));
        const headings=new Map([...pane.querySelectorAll('.editableHeading')].filter(e=>docs.has(e.dataset.bindObject)||!loadedDoc&&e.dataset.bindObject===DOCUMENT_ROOT).map(e=>[e.dataset.bindObject,e]));
        const heading=id=>headings.get(id);
        const maps=new Map();
        const mapFor=d=>{if(!maps.has(d))maps.set(d,reviewCardMap(d));return maps.get(d)};
        function bodyUnit(u,unit){
            const doc=docs.get(u.owner);if(!doc)return;
            projectReviewBody(doc,mapFor(doc),u,unit,additionsOnly)
        }
        for(const u of units){
            if(u.kind==='body'){bodyUnit(u,u);continue}
            if(u.kind==='objectMove'){bodyUnit(u.destination,u);bodyUnit(u.source,u);continue}
            if(u.kind==='title'&&u.coverKey){
                if(loadedDoc)continue;
                const h=heading(DOCUMENT_ROOT);if(!h)continue;
                const row=[...pane.querySelectorAll('.coverField')].find(e=>e.dataset.coverKey===u.coverKey);
                if(row){row.querySelector('.coverFieldInput')?.classList.add('reviewTitleAdded');if(!additionsOnly)reviewMark(row,u)}
                if(!additionsOnly&&reviewShowsDeletions(row||h)&&u.old.stored!==undefined){const ghost=reviewGhost(u,(row||h).parentElement,row||h);ghost.append(el('span','historyRemoved',(COVER_LABELS[u.coverKey]||u.coverKey)+'：'+u.old.title));reviewMark(ghost,u)}
                continue;
            }
            if(u.kind==='title'){
                const h=heading(u.owner);if(!h)continue;
                const numberingChanged=u.owner!==DOCUMENT_ROOT&&numberingDescription(u.old)!==numberingDescription(u.now);
                const oldTitle=(u.old.title||'未命名')+(numberingChanged?'（'+numberingDescription(u.old)+'）':'');
                if(additionsOnly){h.querySelector('.editableTitle')?.classList.add('reviewTitleAdded');continue}
                if(reviewShowsDeletions(h)){const ghost=reviewGhost(u,h.parentElement,h);ghost.append(el('span','historyRemoved',oldTitle));reviewMark(ghost,u)}
                h.querySelector('.editableTitle')?.classList.add('reviewTitleAdded');reviewMark(h,u);continue
            }
            if(u.kind==='move'){
                const h=heading(u.owner);if(h&&!reviewShowsDeletions(h)){h.querySelector('.editableTitle')?.classList.add('reviewTitleAdded');if(!additionsOnly)reviewMark(h,u);continue}if(additionsOnly)continue;if(h){const ghost=reviewGhost(u,h.parentElement,h);ghost.append(el('span','historyRemoved','原目录位置：'+(comparison.past.thesis.find(n=>n.id===u.old.parent)?.title||'根目录')),el('span','historyAdded',' 目录位置已修改'));reviewMark(h,u)}continue
            }
            if(u.kind==='section'&&u.side==='new'){
                for(const id of u.ids){const doc=docs.get(id),h=heading(id);if(h){h.querySelector('.editableTitle')?.classList.add('reviewTitleAdded');if(!additionsOnly)reviewMark(h,u)}if(doc)for(const card of doc.querySelectorAll('.visualCard')){card.classList.add('reviewGreen');if(!additionsOnly)reviewMark(card,u)}}continue
            }
            if(additionsOnly)continue;
            if(u.kind==='note'){
                if(loadedDoc&&reviewLocation(u,pi)!==loadedDoc._owner)continue;
                const markers=[...pane.querySelectorAll('.inlineAnnotation,.objectNoteMarker,.freeNoteMarker')].filter(e=>e.dataset.noteId===u.noteId);
                for(const marker of markers){marker.dataset.noteDiff=reviewNoteStatus(u);marker.setAttribute('aria-description',reviewNoteStatusLabel(u));reviewMark(marker,u)}
                if(!markers.length){
                    const doc=docs.get(reviewLocation(u,pi));if(!doc)continue;
                    const marker=btn('批注'+reviewNoteStatusLabel(u),e=>{
                        reviewSelect(u.key,pi);
                        if(u.now&&find(u.noteId))openAnnotationNote(find(u.noteId),marker,e);
                        else{
                            const d=showDialog('已删除批注',{floating:true,anchorRect:()=>marker.isConnected?marker.getBoundingClientRect():null});
                            d.append(reviewNoteDiffPreview(u,undefined,comparison.past))
                        }
                    });
                    marker.classList.add('reviewNoteFallback');marker.dataset.noteDiff=reviewNoteStatus(u);
                    marker.setAttribute('aria-label','\u6279\u6ce8'+reviewNoteStatusLabel(u));marker.dataset.deletedNoteId=u.noteId;
                    reviewMark(marker,u);
                    if(u.now||!u.old||!projectDeletedNote(marker,u,pane,docs,mapFor))doc.insertBefore(marker,doc.querySelector(':scope > .visualBody'))
                }
                continue
            }
            const location=reviewLocation(u,pi),doc=docs.get(location);
            if(!doc&&!(u.kind==='section'&&!db.thesis.length))continue;
            const host=doc||pane.querySelector('.page'),ghost=reviewGhost(u,host,doc?.querySelector(':scope > .visualBody')||null);
            if(u.kind==='section'){
                for(const n of u.nodes){ghost.append(el('h3','historyRemoved',n.title||'未命名'));for(const p of reviewParts(n.body)){const r=historyRenderedPart(p);r.classList.add('historyRemoved');ghost.append(r)}}
            }
            reviewMark(ghost,u)
        }
    }
    if(loadedDoc)paintReviewAdditions(!additionsOnly,[...loadedDoc.querySelectorAll('.visualCard')]);
    else{
        projectReviewNote(additionsOnly);paintReviewAdditions(!additionsOnly);
        if(!additionsOnly)for(const doc of paneBox.querySelectorAll('.visualDocument'))if(doc._finishChapterLoading)projectChapterBatch(doc,[...doc.querySelectorAll('.visualCard')]);
    }
    if(additionsOnly)return;
    for(const [p,c,y] of anchors)if(c?.isConnected)p.scrollTop+=c.getBoundingClientRect().top-y;
    paintReviewSelection();scheduleViewportLines()
}
// Project the old fragment at the exact new-side boundary. Resolve against
// text/atomic runs rather than DOM child indices (annotations and formulas
// have different rendered structures in the historical and native editors).
function reviewInlineBoundary(target,offset){
    const candidates=target.runs.filter(r=>r.start<=offset&&offset<=r.end);
    const run=candidates.find(r=>(r.node.parentElement||r.node).closest('p,h1,h2,h3,h4,h5,h6,li,td,th,blockquote'))||candidates[0];
    if(!run)return null;
    const range=document.createRange();
    if(run.atomic){
        if(offset===run.start)range.setStartBefore(run.node);else range.setStartAfter(run.node)
    }else range.setStart(run.node,offset-run.start);
    range.collapse(true);return range
}
function reviewInsertInline(range,fragment,unit){
    const ghost=el('span','reviewGhost reviewInlineGhost historyRemoved');
    ghost.contentEditable='false';ghost.setAttribute('aria-hidden','true');
    ghost.dataset.reviewUnit=unit.key;
    const shadow=ghost.attachShadow({mode:'open'});
    if(fragment.matches('.historicalMath')||fragment.querySelector('.katex')){
        const link=el('link');link.rel='stylesheet';link.href=appURL('/vendor/katex/dist/katex.min.css');shadow.append(link)
    }
    const style=el('style');style.textContent='.historicalMath{display:inline-block;vertical-align:middle}.historicalRef{font-size:.9em}.historyRemoved{background:inherit;color:inherit;text-decoration:line-through}';
    shadow.append(style,fragment.cloneNode(true));range.insertNode(ghost)
}
function reviewPaintDeletions(card,target,removed,changes){
    let a=0,b=0;const equal=[];
    for(const c of changes||[]){
        const len=c.value.length;
        if(!c.added&&!c.removed)equal.push({start:a,end:a+len,target:b});
        if(!c.added)a+=len;if(!c.removed)b+=len
    }
    const placements=[];
    for(const deletion of removed){
        const span=equal.find(s=>s.start<=deletion.offset&&deletion.offset<=s.end);
        const range=span&&reviewInlineBoundary(target,span.target+deletion.offset-span.start);
        if(range)placements.push({range,deletion});
        else{
            // If a native edit is still settling, do not guess a character
            // position. Keep the change visible until the next projection.
            const ghost=reviewGhost(deletion.unit,card,card.querySelector(':scope > .visualCardContent'));
            ghost.append(deletion.node.cloneNode(true));reviewMark(ghost,deletion.unit)
        }
    }
    // Insert from right to left so earlier text offsets remain valid.
    for(const {range,deletion} of placements.reverse())reviewInsertInline(range,deletion.node,deletion.unit)
}
// Keep the last deletion projection during ordinary native typing. Only
// detach ghosts touched by the edit or blocking a directional deletion.
function reviewGhostBlocksEdit(ghost,range,direction){
    if(!range.collapsed)return range.intersectsNode(ghost);
    if(!direction)return false;
    const parent=ghost.parentNode,index=[...parent.childNodes].indexOf(ghost);
    const boundary=direction<0?index+1:index;
    const side=range.comparePoint(parent,boundary);
    if(side!==0&&side!==direction)return false;
    const gap=range.cloneRange();
    if(direction<0)gap.setStartAfter(ghost);else gap.setEndBefore(ghost);
    const content=gap.cloneContents();
    return !content.textContent&&!content.querySelector('math-field,.inlineMathAtom,.visualRef,.inlineAnnotation,.annotationEnd,img,br')
}
function reviewClearInlineForInput(e){
    const area=e.target.closest?.('.richText');
    if(!area||!canEditControl(area)||!area.querySelector('.reviewInlineGhost'))return;
    const selection=getSelection(),range=selection?.rangeCount?selection.getRangeAt(0):null;
    const type=e.inputType||'',direction=e.key==='Backspace'||/Backward$/.test(type)?-1:e.key==='Delete'||/Forward$/.test(type)?1:0;
    const targets=[...(e.getTargetRanges?.()||[])].map(r=>{
        const target=document.createRange();target.setStart(r.startContainer,r.startOffset);target.setEnd(r.endContainer,r.endOffset);return target
    });
    const local=range&&area.contains(range.startContainer)&&area.contains(range.endContainer);
    const removed=removeReviewGhosts(area,'.reviewInlineGhost',ghost=>!local||reviewGhostBlocksEdit(ghost,range,direction)||targets.some(r=>reviewGhostBlocksEdit(ghost,r,0)));
    if(!removed)return;
    if(!reviewProjectionTimer){
        const run=()=>{if(editorComposing||editorPointer){reviewProjectionTimer=setTimeout(run,250);return}refreshReviewProjection()};
        reviewProjectionTimer=setTimeout(run,2200)
    }
}
for(const type of ['beforeinput','compositionstart'])document.addEventListener(type,reviewClearInlineForInput,true);
document.addEventListener('keydown',e=>{if(['Backspace','Delete'].includes(e.key)&&!e.isComposing)reviewClearInlineForInput(e)},true);
function paintReviewAdditions(inlineDeletions=true,onlyCards=null){
    if(!liveDiff||editorComposing)return;
    const registry=CSS.highlights,existing=onlyCards&&registry?.get('paper-review-added');
    let highlight=existing||(window.Highlight?new Highlight():null),ranges=[];
    if(highlight)highlight.priority=-2;
    for(const card of onlyCards||[...paneBox.querySelectorAll('.visualCard'),...(dialog.open?dialog.querySelectorAll('.visualCard'):[])]){
        if(existing)for(const range of card._reviewRanges||[])existing.delete(range);
        ranges=[];card._reviewRanges=ranges;card._reviewPaintRaw=card._part?.raw;
        for(const field of card._reviewTablePaint||[]){
            const area=field.key==='caption'?card.querySelector('.tableCaption'):field.key==='note'?card.querySelector('.academicTableNote'):[...card.querySelectorAll('[data-cell]')].find(c=>c.dataset.cell===field.key)?.querySelector('.richText');if(!area)continue;
            const diff=el('div');tableFieldDiff(field,diff);const source=historyLiveRuns(diff,true),target=historyLiveRuns(area,true);
            projectRuns(card,source,target,source.removed.map(x=>({...x,unit:field.unit})))
        }
        if(!card._reviewPaint?.length){for(const r of ranges)highlight?.add(r);continue}
        const area=card.querySelector('.richText');if(!area)continue;
        for(const n of area.querySelectorAll('.reviewGreen'))n.classList.remove('reviewGreen');
        const target=historyLiveRuns(area,true);
        // Map changed rendered text onto the untouched native edit host.
        const source={text:'',runs:[]},removed=[];
        const parts=liveCardParts(card);
        for(const [i,p] of parts.entries()){
            const hit=card._reviewPaint.find(x=>x.index===i);
            const layout=historyLiveRuns(hit?.group||historyRenderedPart(p),true),offset=source.text.length;
            source.text+=layout.text;source.runs.push(...layout.runs.map(r=>({...r,start:r.start+offset,end:r.end+offset,added:!!hit&&r.added})));
            if(hit)for(const deletion of layout.removed)if(reviewInlineDeletion(deletion.node))removed.push({...deletion,offset:offset+deletion.offset,unit:hit.unit})
        }
        projectRuns(card,source,target,removed)
        for(const r of ranges)highlight?.add(r)
    }
    function projectRuns(card,source,target,removed){
        const changes=window.Diff?.diffArrays(historyLiveTokens(source),historyLiveTokens(target),{timeout:60});
        if(!changes){if(inlineDeletions&&reviewShowsDeletions(card))reviewPaintDeletions(card,target,removed,null);return}
        let a=0,b=0;
        for(const c of changes){
            const len=c.value.length;
            if(!c.added&&!c.removed)for(const run of source.runs){
                if(!run.added||run.end<=a||run.start>=a+len)continue;
                const start=b+Math.max(a,run.start)-a,end=b+Math.min(a+len,run.end)-a;
                for(const dest of target.runs){
                    if(dest.end<=start||dest.start>=end)continue;
                    if(dest.atomic){dest.node.classList.add('reviewGreen');continue}
                    const r=document.createRange();r.setStart(dest.node,Math.max(start,dest.start)-dest.start);r.setEnd(dest.node,Math.min(end,dest.end)-dest.start);ranges.push(r)
                }
            }
            if(!c.added)a+=len;if(!c.removed)b+=len
        }
        if(inlineDeletions&&reviewShowsDeletions(card))reviewPaintDeletions(card,target,removed,changes)
    }
    if(highlight?.size)registry?.set('paper-review-added',highlight);
    else registry?.delete('paper-review-added')
}
function stepHistoryReview(h,delta){
        flushPendingReviewCaret();
        const pi=historyPaneIndex(h),pane=paneBox.children[pi],units=historyReviewUnits(h);
        if(!pane)return;
        pane.querySelector('.historyPageDiff')?._finishHistoryLoading?.();
        const u=reviewStepUnit(units,historyReviewPosition(pane,h,units),delta,h.comparison?h.comparison.doc:h.past,h.comparison?h.past:db);
        if(!u)return;
        recordNavigation(pi);clearReviewJumpSelection(pane);
        if(panes[pi].id!==DOCUMENT_ROOT)selectHistoricalPage(u.owner,null,pi);
        h=panes[pi].history;
        h.reviewSelected=u.key;reviewCaretTargets.delete(panes[pi]);
        active=pi;for(const [i,p] of [...paneBox.children].entries())p.classList.toggle('activepane',i===pi);
        const dest=paneBox.children[pi];dest?.querySelector('.historyPageDiff')?._finishHistoryLoading?.();const target=historyReviewTarget(dest,u);
        if(dest){dest._restoringReading=false;dest.tabIndex=-1;dest.focus({preventScroll:true})}
        target?.scrollIntoView({block:'center',behavior:'instant'});
        if(lockedPages()){const body=u.kind==='objectMove'?u.source:u;alignLockedPeer(pi,{owner:u.owner,object:body.newParts?.[0]?.id||null,visualIndex:body.visualIndex,index:body.visualIndex??0})}
        updateHistoryReviewToolbar(dest,h);renderNav()
}
function historyReviewControls(toolbar,h){
    const toggle=btn('Diff',()=>{
        const pi=historyPaneIndex(h),pane=paneBox.children[pi];
        if(!pane)return;
        activateReviewPane(pi);panes[pi].version.mode=h.mode==='additions'?'diff':'additions';h.reviewSelected=null;reviewCaretTargets.delete(panes[pi]);
        pane.querySelector('.historyPageDiff')?.classList.toggle('historyAdditionsOnly',h.mode==='additions');
        refreshHistoricalAnnotationRanges();updateHistoryReviewToolbar(pane,h);scheduleViewportLines();
        readingInteracted=true;capturePane(pane);renderNav();rememberPosition()
    });
    toggle.dataset.historyReviewToggle='';toolbar.append(toggle);
    const prev=btn('上一处',()=>stepHistoryReview(h,-1)),next=btn('下一处',()=>stepHistoryReview(h,1));
    prev.dataset.historyReviewAction='prev';next.dataset.historyReviewAction='next';
    toolbar.append(prev,next,el('span','small historyReviewCount'));updateReviewShortcutHints(toolbar)
}
function historyReviewUnits(h){
    const units=reviewUnits(h.comparison?h.comparison.doc:h.past,h.comparison?h.past:db,true);
    return h.mode==='additions'?units.filter(u=>u.side!=='old'&&(u.kind!=='note'||u.now)):units
}
function historyReviewGroupMatch(group,u){
    const section=group.closest('.historyDiffSection');
    if(section?._viewportOwner!==u.owner||!group._historyChanged)return false;
    if(group._viewportIndex>=0&&u.newParts?.some(p=>p.visualIndex===group._viewportIndex))return true;
    if(group._viewportIndex<0){
        const oldIndex=[...section.querySelectorAll(':scope > .viewportDiffPart')].filter(g=>g.dataset.historyBefore).indexOf(group);
        return u.oldParts?.some(p=>p.visualIndex===oldIndex)
    }
    return false
}
function historyReviewTarget(pane,u){
    if(!pane||!u)return null;
    const additions=pane.querySelector('.historyPageDiff')?.classList.contains('historyAdditionsOnly');
    const sections=[...pane.querySelectorAll('.historyPageDiff > .historyDiffSection')].filter(s=>!additions||!s.classList.contains('historyRemoved')),section=sections.find(s=>s._viewportOwner===(u.kind==='note'?u.noteId:u.owner));
    if(u.kind==='body'||u.kind==='objectMove'){
        const part=u.kind==='objectMove'?u.source:u;
        return [...(section?.querySelectorAll(':scope > .viewportDiffPart')||[])].find(g=>(!additions||!g.classList.contains('historyDeletedPart'))&&historyReviewGroupMatch(g,part))||section
    }
    if(u.coverKey)return [...section?.querySelectorAll('.coverHistoryField')||[]].find(e=>e.dataset.coverKey===u.coverKey)||section;
    return section?.querySelector(':scope > .historyDiffHeading')||section
}
function historyPositionAt(pane,target,units){
    target=reviewElement(target);
    const section=target?.closest('.historyDiffSection');
    if(!section||!pane.contains(section))return {owner:pane._readingPane?.id,index:-3};
    const owner=section._viewportOwner,group=target.closest('.viewportDiffPart'),cover=target.closest('.coverHistoryField');
    if(cover?.dataset.coverKey)return {key:reviewKey('cover',cover.dataset.coverKey)};
    const unit=units.find(u=>u.kind==='note'&&u.noteId===owner||
        u.kind==='section'&&u.ids.includes(owner)||
        group&&(u.kind==='body'&&historyReviewGroupMatch(group,u)||u.kind==='objectMove'&&(historyReviewGroupMatch(group,u.source)||historyReviewGroupMatch(group,u.destination)))||
        !group&&u.kind==='title'&&!u.coverKey&&u.owner===owner);
    if(unit)return {key:unit.key};
    if(group){
        const index=group._viewportIndex;
        return {owner,index:index<0?Infinity:index,exact:true}
    }
    return {owner,index:-1,exact:true}
}
function historyReviewPosition(pane,h,units){
    const selected=units.find(u=>u.key===h.reviewSelected);
    if(selected&&reviewInViewport(pane,historyReviewTarget(pane,selected)))return {key:selected.key};
    const stored=reviewCaretTargets.get(pane._readingPane);
    if(stored&&reviewInViewport(pane,reviewElement(stored.node)))return historyPositionAt(pane,stored.node,units);
    const top=reviewViewportTop(pane);
    const first=[...pane.querySelectorAll('.historyDiffHeading,.viewportDiffPart')].find(e=>e.getClientRects().length&&e.getBoundingClientRect().bottom>top+1);
    const pos=historyPositionAt(pane,first,units);
    return pos.key?{...pos,before:true}:{...pos,index:pos.index===-1?-3:pos.index-.5,exact:false}
}
function updateHistoryReviewToolbar(pane,h){
    if(!pane||!h)return;
    const toggle=pane.querySelector('[data-history-review-toggle]');
    if(toggle)updateComparisonToggle(toggle,h.mode,h.comparison?h.comparison.entry:h.entry);
    const units=historyReviewUnits(h),index=units.findIndex(u=>u.key===h.reviewSelected);
    for(const e of pane.querySelectorAll('.reviewSelected'))e.classList.remove('reviewSelected');
    if(index>=0)historyReviewTarget(pane,units[index])?.classList.add('reviewSelected');
    for(const b of pane.querySelectorAll('[data-history-review-action]'))if(b.dataset.historyReviewAction!=='exit')b.disabled=!units.length;
    const count=pane.querySelector('.historyReviewCount');if(count)updateReviewCount(count,units.length,index)
}
function reviewRememberCaret(node,selection=null){
    const target=reviewElement(node),pane=target?.closest('.pane'),pi=[...paneBox.children].indexOf(pane);
    if(pi<0||!target.closest('.page')||target.closest('.rangeHandle,.caretHandle'))return;
    const p=panes[pi];if(!p)return;
    if(p.history){
        reviewCaretTargets.set(p,{node,focusNode:selection?.focusNode,focusOffset:selection?.focusOffset});
        const units=historyReviewUnits(p.history),key=reviewUnitAtPosition(units,historyPositionAt(pane,node,units))?.key||null;
        if(p.history.reviewSelected!==key){p.history.reviewSelected=key;updateHistoryReviewToolbar(pane,p.history)}
    }else if(liveDiff&&reviewPaneMode(pi)!=='normal'&&view==='thesis'){
        const stored={node,focusNode:selection?.focusNode,focusOffset:selection?.focusOffset};
        const pos=reviewPositionAt(pane,node,stored);stored.position=pos;
        reviewCaretTargets.set(p,stored);
        const units=currentReviewUnits(pi);
        reviewSelect(reviewUnitAtPosition(units,pos)?.key||null,pi)
    }
}
function reviewReturnFromNote(pane,chip){
    const pi=[...paneBox.children].indexOf(pane);
    if(pi<0||!liveDiff||view!=='thesis'||!reviewIsDiffMode(reviewPaneMode(pi)))return;
    activateReviewPane(pi);
    // The note editor has its own selection; resume at its body anchor.
    if(chip.isConnected)reviewRememberCaret(chip);
    else reviewSelect(null,pi);
    pane.tabIndex=-1;pane.focus({preventScroll:true})
}
// A text gesture must be painted before resolving its review navigation
// position. Selection changes during the gesture only update the pending
// target; explicit difference jumps can consume it synchronously.
function flushPendingReviewCaret(pending=pendingReviewPointer){
    if(!pending||pending!==pendingReviewPointer||pending.down)return;
    pendingReviewPointer=null;
    const {model,target,pane}=pending;
    if(panes[active]!==model||paneBox.children[active]!==pane||!target.isConnected||dialog.open)return;
    const selection=getSelection(),focus=selection?.focusNode;
    if(pending.selectionChanged&&reviewElement(focus)?.closest('.pane')===pane)reviewRememberCaret(focus,selection);
    else reviewRememberCaret(target)
}
paneBox.addEventListener('pointerdown',e=>{
    if(!liveDiff&&!panes.some(p=>p.history))return;
    if(!e.target.closest?.('.page'))return;
    const pane=e.target.closest('.pane'),pi=[...paneBox.children].indexOf(pane);
    if(pi<0)return;
    pendingReviewPointer=null;
    activateReviewPane(pi);
    if(e.button===0&&(panes[pi]?.history||reviewPaneMode(pi)!=='normal')&&e.target.closest('.richText,.editableTitle,.viewportDiffPart,.objectNoteMarker,.freeNoteMarker')){
        pendingReviewPointer={model:panes[pi],pane,target:e.target,id:e.pointerId,down:true,selectionChanged:false};
    }else reviewRememberCaret(e.target)
},true);
window.addEventListener('pointerup',e=>{
    const pending=pendingReviewPointer;
    if(!pending||pending.id!==e.pointerId)return;
    pending.down=false;
    // The native selection/mixed-range paint gets a frame before navigation.
    requestAnimationFrame(()=>setTimeout(()=>flushPendingReviewCaret(pending),0))
},true);
window.addEventListener('pointercancel',e=>{if(pendingReviewPointer?.id===e.pointerId)pendingReviewPointer=null},true);
window.addEventListener('blur',()=>{pendingReviewPointer=null});
function syncReviewCaretFromSelection(){
    if(mouseRangeDragActive||editorComposing||touchRangeDragging()||!liveDiff&&!panes.some(p=>p.history))return;
    const selection=getSelection();
    // Chromium can resolve an element-offset caret to the wrong side of a
    // shadow-DOM deletion ghost on the next native insertion. Express the
    // same boundary as a live text offset before the browser edits it.
    const node=selection?.focusNode;
    if(liveDiff&&selection?.isCollapsed&&node?.nodeType===Node.ELEMENT_NODE){
        const area=node.closest('.richText');
        if(area===document.activeElement&&canEditControl(area)&&!node.closest('[contenteditable=false],math-field')&&area.querySelector('.reviewInlineGhost')){
            const left=node.childNodes[selection.focusOffset-1],right=node.childNodes[selection.focusOffset];
            if(left?.nodeType===Node.TEXT_NODE&&left.length)selection.collapse(left,left.length);
            else if(right?.nodeType===Node.TEXT_NODE&&right.length)selection.collapse(right,0)
        }
    }
    if(pendingReviewPointer){
        pendingReviewPointer.selectionChanged=true;
        return
    }
    if(reviewInputNavTimer!==null)return;
    if(selection?.focusNode&&reviewElement(selection.focusNode)?.closest('.pane')===paneBox.children[active])reviewRememberCaret(selection.focusNode,selection)
}
document.addEventListener('selectionchange',syncReviewCaretFromSelection);
paneBox.addEventListener('toggle',e=>{
    if(liveDiff&&e.target.matches?.('details.child')&&e.target.open){clearTimeout(reviewProjectionTimer);reviewProjectionTimer=setTimeout(refreshReviewProjection,0)}
},true);
window.addEventListener('pagehide',()=>{flushReviewWrite()});
