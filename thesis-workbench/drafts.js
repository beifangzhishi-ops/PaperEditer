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
    draftPending.set(key,value);if(draftRunning)return;draftRunning=true;
    draftQueue=(async()=>{while(draftPending.size){const [key,value]=draftPending.entries().next().value;draftPending.delete(key);try{await draftAccess(key,value)}catch(e){console.warn(e);if(!draftWarning){draftWarning=true;showToast('浏览器无法保存本地草稿，请不要关闭页面。')}}}})().finally(()=>{draftRunning=false});
}
