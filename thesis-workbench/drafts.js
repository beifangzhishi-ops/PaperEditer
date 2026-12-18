let draftDB=null,draftQueue=Promise.resolve(),draftWarning=false,draftRunning=false;
const draftPending=new Map();
const draftTab=(()=>{try{let id=sessionStorage.getItem('wb:draft-tab');if(!id){id=uid();sessionStorage.setItem('wb:draft-tab',id)}return id}catch{return uid()}})();
function draftKey(){return accountStoragePrefix+(currentWorkspace?.id||documentId||'directory')+':'+draftTab}
function openDraftDB(){
    if(!draftDB)draftDB=new Promise((resolve,reject)=>{const r=indexedDB.open('PaperEditer-drafts',1);r.onupgradeneeded=()=>r.result.createObjectStore('drafts');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});
    return draftDB;
}
async function draftAccess(key,value,read=false){const store=await openDraftDB();return new Promise((resolve,reject)=>{const tx=store.transaction('drafts',read?'readonly':'readwrite'),s=tx.objectStore('drafts');const r=read?s.get(key):value?s.put(value,key):s.delete(key);tx.oncomplete=()=>resolve(r.result);tx.onerror=tx.onabort=()=>reject(tx.error||r.error)})}
let draftProjection=null;
function draftContent(owner=null){
    const workspace=currentWorkspace?.id;
    if(draftProjection?.workspace===workspace&&draftProjection.version===version)return draftProjection.state;
    const prior=draftProjection;
    let state;
    if(owner&&prior?.workspace===workspace&&prior.version===version-1){
        const i=db.thesis.findIndex(n=>n.id===owner);
        if(i>=0&&prior.state.thesis[i]?.id===owner){
            const thesis=prior.state.thesis.slice();thesis[i]=clone(db.thesis[i]);state={...prior.state,thesis};
        }
    }
    if(!state)state=editableSnapshot();
    draftProjection={workspace,version,state};return state;
}
// Capture from the live tab, independently of the server, connection and
// IndexedDB. Use the same base/local representation as draft recovery.
function browserDraft(local){
    return {base:syncBase,local,revision:db.revision,restoreEpoch:db.restoreEpoch??null,clipboardAssets:{...db.clipboardAssets}};
}
function exportBrowserDraft(){
    const draft=db?browserDraft(editableSnapshot()):unopenedDraft;
    if(!draft)return;
    const capturedAt=new Date().toISOString();
    downloadSyncDraft('petex-draft-'+capturedAt.replace(/[:.]/g,'-'),{
        ...draft,documentId:currentWorkspace?.id||documentId,capturedAt
    });
}
function persistDraft(owner=null){
    if(!db||!syncBase)return;
    if(!dirty)draftProjection={workspace:currentWorkspace?.id,version,state:syncBase};
    const key=draftKey(),value=dirty?browserDraft(draftContent(owner)):null;
    queueDraft(key,value);
}
function queueDraft(key,value){
    draftPending.set(key,value);if(draftRunning)return;draftRunning=true;
    draftQueue=(async()=>{while(draftPending.size){const [key,value]=draftPending.entries().next().value;draftPending.delete(key);try{await draftAccess(key,value)}catch(e){console.warn(e);if(!draftWarning){draftWarning=true;showToast('浏览器无法保存本地草稿，请不要关闭页面。')}}}})().finally(()=>{draftRunning=false});
}

// One recovery copy per document and tab, independent of pending delivery.
let lostDraft=null,firstEditAt=0,lastEditAt=0;
function downloadLostDraft(){if(lostDraft)downloadSyncDraft('petex-lost-'+Date.now(),lostDraft)}
const lostNotice=el('div'),lostDownload=btn('存在修改丢失，点击下载草稿',downloadLostDraft);
const dismissLost=btn('×',()=>{
    lostNotice.hidden=true;
    lostDraft.dismissed=true;
    queueDraft(draftKey()+':lost',lostDraft);
});
dismissLost.setAttribute('aria-label','关闭草稿提示');
dismissLost.title='关闭提示，草稿仍可在保存与同步中下载';
lostNotice.id='lostDraft';lostNotice.hidden=true;
lostNotice.style.cssText='position:fixed;bottom:calc(16px + env(safe-area-inset-bottom));left:50%;transform:translateX(-50%);z-index:10000;background:#943c16;color:white;border-radius:8px;white-space:nowrap';
for(const button of [lostDownload,dismissLost])button.style.cssText='background:transparent;color:inherit;border:0;height:42px;padding:0 12px;vertical-align:middle';
dismissLost.style.cssText+='font-size:21px;width:42px;border-left:1px solid #ffffff50';
lostNotice.append(lostDownload,dismissLost);
document.body.append(lostNotice);
function showLostDraft(value){
    lostDraft=value;lostNotice.hidden=!value||!!value.dismissed;firstEditAt=lastEditAt=0;
    if($('downloadLostDraft'))$('downloadLostDraft').hidden=!value;
}
function keepLostDraft(draft){
    showLostDraft({...draft,documentId:currentWorkspace.id,capturedAt:new Date().toISOString()});
    queueDraft(draftKey()+':lost',lostDraft);
}
function noteSuccessfulEdit(){
    if(!lostDraft)return;
    const now=Date.now();
    if(!firstEditAt||now-lastEditAt>3000)firstEditAt=now;
    lastEditAt=now;
    if(now-firstEditAt>=10000){
        showLostDraft(null);queueDraft(draftKey()+':lost',null);
    }
}
