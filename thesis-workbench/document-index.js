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
const ownerProjectionCache=new WeakMap();
function ownerProjection(n){
    const prior=ownerProjectionCache.get(n);
    if(prior?.body===n.body&&prior.id===n.id)return prior;
    const matches=[...n.body.matchAll(objectPattern())],refs=[...n.body.matchAll(refPattern())];
    const objects=matches.map(m=>({kind:m[1],id:m[2],flags:m[3]||'',body:m[4],owner:n.id,raw:m[0]}));
    const tokens=refs.map(m=>m[0]);
    const next={id:n.id,body:n.body,objects,tokens,refs,matches};ownerProjectionCache.set(n,next);return next;
}
const objectList=n=>ownerProjection(n).objects.map(o=>({...o}));
function objectIds(n){return objectList(n).flatMap(o=>[o.id,...(o.kind==='figure'?[...o.body.matchAll(figureImagePattern())].map((m,i)=>figureImageId(m[3],o.id,i)):[])])}
function occupiedObjectIds(){return new Set(all().flatMap(n=>[n.id,...objectIds(n)]))}
function sectionNumbered(n){return n.numbered??!/^(abstract|front|back)-/.test(n.id)}
function chapterLabel(index,style){
    if(style==='arabic')return String(index);
    let label='';
    const base=style==='alph'?97:65;
    while(index>0){
        index--;
        label=String.fromCharCode(base+index%26)+label;
        index=Math.floor(index/26);
    }
    return label;
}
function documentIndex(doc){
    const targets=new Map(),numbers=new Map(),aliases=new Map();
    const byParent={thesis:new Map(),blocks:new Map()};
    for(const space of ['thesis','blocks'])for(const n of doc[space]){
        const parent=n.parent||null,group=byParent[space];
        if(!group.has(parent))group.set(parent,[]);
        group.get(parent).push(n)
    }
    const series=new Map(Object.entries(doc.chapterSeries||{}));
    let chapter=0,style='arabic',counters={};
    function walk(space,parent,prefix,chap,parentNumbered=true){
        let sec=0;
        for(const n of byParent[space].get(parent||null)||[]){
            const isRoot=!parent, formal=space==='thesis'&&parentNumbered&&sectionNumbered(n);
            if(isRoot&&space==='thesis'&&series.has(n.id)){
                const next=series.get(n.id);
                // Repeated appendix roles share the template's single appendix switch.
                if(next!=='appendix'||style!=='appendix')chapter=0;
                style=next;
            }
            let number='';
            if(formal){
                if(isRoot){number=chapterLabel(++chapter,style)}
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
let reviewModelEpoch=0,indexedOwners=new Map();
function reindex(){
    deletedAnnotationTargets=deletedTargets(db);reviewModelEpoch++;({targets,numbers,aliases}=documentIndex(db));
    indexedOwners=new Map(db.thesis.map(n=>[n.id,ownerProjection(n)]));
}
function updateOwnerIndex(owner){
    const n=db.thesis.find(n=>n.id===owner),prior=indexedOwners.get(owner);
    if(!n||!prior)return false;
    const next=ownerProjection(n);
    if(!syncEqual(prior.tokens,next.tokens)||!syncEqual(prior.objects,next.objects))return false;
    indexedOwners.set(owner,next);reviewModelEpoch++;return true;
}
const resolve=id=>targets.get(id)||aliases.get(id);
function referenceLabel(kind,id){
    if(kind==='cite')return '['+id+']';
    const t=resolve(id);
    if(!t)return '〔未解析：'+id+'〕';
    const value=t.number||t.title||id;
    return kind==='eqref'?'('+value+')':value
}
const texTarget=t=>!!t&&spaceOf(t.owner)==='thesis'&&!!(t.kind==='node'||t.number||db.originalLabels?.[t.id]||db.thesis.some(n=>[...n.body.matchAll(refPattern())].some(m=>['ref','eqref'].includes(m[1])&&m[2]===t.id)));
