/* Structured academic tables. Coordinates describe a rectangular tiling;
   stable row, column and cell IDs survive edits and reordering. */
'use strict';
const tablePrefix='wb-table:';
function tableData(body){
    const at=body.indexOf('\n'),raw=body.slice(at+1).trim();
    if(at<0||!raw.startsWith(tablePrefix))return null;
    return JSON.parse(raw.slice(tablePrefix.length));
}
function tableSource(caption,model){return caption.replace(/\n+/g,' ')+'\n\n'+tablePrefix+JSON.stringify(model)}
function tableCell(r,c,text=''){return {id:uid(),r,c,rs:1,cs:1,text,align:'center',valign:'middle'}}
function newTableData(nr,nc){return {v:1,rows:Array.from({length:nr},()=>({id:uid(),height:0})),cols:Array.from({length:nc},()=>({id:uid(),width:1})),header:1,width:100,style:'three',note:'',cells:Array.from({length:nr*nc},(_,i)=>tableCell(Math.floor(i/nc),i%nc))}}
function tableGrid(m){
    const grid=m.rows.map(()=>m.cols.map(()=>null));
    for(const cell of m.cells)for(let r=cell.r;r<cell.r+cell.rs;r++)for(let c=cell.c;c<cell.c+cell.cs;c++)grid[r][c]=cell;
    return grid;
}
function tableRebuild(m,grid){
    const spans=new Map();
    for(let r=0;r<grid.length;r++)for(let c=0;c<grid[r].length;c++){
        const cell=grid[r][c]||tableCell(r,c);grid[r][c]=cell;
        const x=spans.get(cell)||{r,c,endR:r,endC:c,count:0};x.endR=Math.max(x.endR,r);x.endC=Math.max(x.endC,c);x.count++;spans.set(cell,x);
    }
    if([...spans.values()].some(s=>(s.endR-s.r+1)*(s.endC-s.c+1)!==s.count))return false;
    m.cells=[...spans].map(([cell,s])=>({...cell,r:s.r,c:s.c,rs:s.endR-s.r+1,cs:s.endC-s.c+1}));return true;
}
function tableEdge(m,cell,side){
    if(cell.edges&&side in cell.edges)return cell.edges[side];
    if(m.style==='grid')return .5;
    if(m.style==='none'||side==='left'||side==='right')return 0;
    const edge=side==='top'?cell.r:cell.r+cell.rs;
    if(edge===0||edge===m.rows.length)return 1.5;
    if(m.style==='horizontal'||edge===m.header)return .5;
    return 0;
}
function tableContentSignature(p){
    const m=tableData(p.body);if(!m)return p.raw;
    return JSON.stringify([p.kind,p.id,p.flags,p.body.split('\n')[0],m.note,m.header,m.rows.map(r=>r.id),m.cols.map(c=>c.id),m.cells.slice().sort((a,b)=>a.r-b.r||a.c-b.c).map(({id,r,c,rs,cs,text})=>[id,r,c,rs,cs,text])]);
}
function tableSameStructure(a,b){
    if(a?.kind!=='table'||b?.kind!=='table')return false;
    const x=tableData(a.body),y=tableData(b.body);if(!x||!y)return false;
    const shape=m=>JSON.stringify([m.header,m.rows.map(r=>r.id),m.cols.map(c=>c.id),m.cells.slice().sort((a,b)=>a.r-b.r||a.c-b.c).map(({id,r,c,rs,cs})=>[id,r,c,rs,cs])]);return shape(x)===shape(y)
}
function tableChangedFields(a,b){
    const x=tableData(a.body),y=tableData(b.body),old=new Map(x.cells.map(c=>[c.id,c.text]));
    return [{key:'caption',old:a.body.split('\n')[0],now:b.body.split('\n')[0]},{key:'note',old:x.note,now:y.note},...y.cells.map(c=>({key:c.id,old:old.get(c.id),now:c.text}))].filter(f=>f.old!==f.now)
}
function tableFieldDiff(field,host){
    const old=el('div'),now=el('div');historyMarkdown(field.old,old);historyMarkdown(field.now,now);historyDiffDOM(old,now,host)
}
function historyAcademicTableDiff(a,b,host){
    if(!tableSameStructure(a,b))return false;
    const node=historyRenderedPart(b),box=node.querySelector('.historicalObject');
    for(const field of tableChangedFields(a,b)){
        let dest=field.key==='caption'?box.querySelector('.tableCaption'):field.key==='note'?box.querySelector('.academicTableNote'):[...box.querySelectorAll('[data-cell]')].find(c=>c.dataset.cell===field.key);
        if(!dest&&field.key==='note'){dest=el('div','academicTableNote');box.append(dest)}
        if(dest){dest.replaceChildren();tableFieldDiff(field,dest)}
    }
    host.append(node);return true
}
function tableLayout(m,makeCell){
    const table=el('table','visualTable academicTable');
    const group=el('colgroup'),total=m.cols.reduce((s,c)=>s+c.width,0);
    for(const c of m.cols){const col=el('col');col.style.width=(100*c.width/total)+'%';group.append(col)}table.append(group);
    const tbody=el('tbody');table.append(tbody);
    for(let r=0;r<m.rows.length;r++){
        const tr=el('tr');if(m.rows[r].height)tr.style.height=m.rows[r].height+'px';tbody.append(tr);
        for(const cell of m.cells.filter(c=>c.r===r).sort((a,b)=>a.c-b.c)){
            const td=el(r<m.header?'th':'td');td.dataset.cell=cell.id;td.rowSpan=cell.rs;td.colSpan=cell.cs;
            td.style.textAlign=cell.align;td.style.verticalAlign=cell.valign;
            for(const side of ['top','right','bottom','left']){
                const width=tableEdge(m,cell,side);td.style.setProperty('border-'+side,width?width+'pt solid currentColor':'0 solid transparent');
            }
            makeCell(td,cell);tr.append(td)
        }
    }
    return table;
}
function academicTableFrame(frame,width){
    frame.style.setProperty('--academic-table-scale',width/100);
}
function academicTableScroll(wrap,frame,host){
    const hint=el('div','academicTableScrollHint','↔ 左右滑动查看完整表格');
    hint.hidden=true;wrap.append(frame);host.append(wrap,hint);
    const observer=new ResizeObserver(()=>{
        if(!wrap.isConnected){observer.disconnect();return}
        hint.hidden=wrap.scrollWidth<=wrap.clientWidth+1;
    });
    observer.observe(wrap);observer.observe(frame);
}
function renderAcademicTable(body,host,render){
    const m=tableData(body);if(!m)return false;
    const cap=el('div','caption tableCaption');render(body.split('\n')[0],cap);host.append(cap);
    const wrap=el('div','tablescroll academicTableRead'),frame=el('div','academicTableFrame');academicTableFrame(frame,m.width);frame.append(tableLayout(m,(td,c)=>render(c.text,td)));academicTableScroll(wrap,frame,host);
    if(m.note.replace(/<br>/g,'').trim()){const note=el('div','academicTableNote');render(m.note,note);host.append(note)}
    return true;
}
function editAcademicTable(p,content,card,root,internal,bindRich,save){
    let m=tableData(p.body),table=null,anchor=null,selection=null,drag=null,tap=null;
    if(!m)return null;
    const wrap=el('div','tablescroll academicTableWrap'),tools=el('div','academicTableTools'),frame=el('div','academicTableFrame');frame.tabIndex=0;
    const cap=visualRich(p.body.split('\n')[0],commit,true,internal),note=visualRich(m.note,edit=>{const value=richMarkdown(note);m.note=value.replace(/<br>/g,'').trim()?value:'';commit(edit)},false,internal);cap.classList.add('tableCaption');note.classList.add('academicTableNote');
    bindRich(cap,p);bindRich(note,p);content.append(cap);academicTableScroll(wrap,frame,content);content.append(tools,note);
    card.classList.add('academicTableCard');
    card._tableActivate=()=>{if(activeAcademicTable&&activeAcademicTable!==card)activeAcademicTable._tableDeactivate?.();activeAcademicTable=card;card.classList.add('academicTableActive')};
    card._tableDeactivate=()=>{if(activeAcademicTable===card)activeAcademicTable=null;card.classList.remove('academicTableActive');selection=anchor=null;paint()};
    function noteState(){note.classList.toggle('tableNoteEmpty',!m.note.trim())}
    noteState();
    function commit(edit=null){noteState();p.body=tableSource(richMarkdown(cap),m);save(p,edit)}
    const editable=()=>canEditControl(root);
    const blank=(r,c)=>tableCell(r,c);
    function rect(a,b=a){
        let x={r:Math.min(a.r,b.r),c:Math.min(a.c,b.c),endR:Math.max(a.r+a.rs,b.r+b.rs)-1,endC:Math.max(a.c+a.cs,b.c+b.cs)-1};
        let before;do{before=JSON.stringify(x);for(const cell of m.cells)if(cell.r<=x.endR&&cell.r+cell.rs-1>=x.r&&cell.c<=x.endC&&cell.c+cell.cs-1>=x.c){x.r=Math.min(x.r,cell.r);x.c=Math.min(x.c,cell.c);x.endR=Math.max(x.endR,cell.r+cell.rs-1);x.endC=Math.max(x.endC,cell.c+cell.cs-1)}}while(before!==JSON.stringify(x));return x
    }
    function chosen(){return selection?m.cells.filter(c=>c.r>=selection.r&&c.r<=selection.endR&&c.c>=selection.c&&c.c<=selection.endC):[]}
    function paint(){const ids=new Set(chosen().map(c=>c.id));for(const td of table?.querySelectorAll('[data-cell]')||[])td.classList.toggle('tableCellSelected',ids.has(td.dataset.cell));frame.classList.toggle('tableHasSelection',!!selection)}
    function select(cell,extend=false){card._tableActivate();if(!extend||!anchor)anchor=cell;selection=rect(anchor,cell);paint()}
    function selectRange(r,c,endR,endC){const g=tableGrid(m);anchor=g[r][c];selection=rect(anchor,g[endR][endC]);paint()}
    function selected(){if(!selection)select(m.cells[0]);return selection}
    function byId(id){return m.cells.find(c=>c.id===id)}
    function cellAt(target){return byId(target?.closest?.('[data-cell]')?.dataset.cell)}
    function change(action){if(!editable())return;const previous=JSON.stringify(m),oldSelection=selection&&{...selection};const ok=action();if(ok===false){m=JSON.parse(previous);selection=oldSelection;anchor=selection?tableGrid(m)[selection.r][selection.c]:null;draw();frame.focus({preventScroll:true});return}commit();draw();frame.focus({preventScroll:true})}
    function resetSelection(r=0,c=0){selection=null;anchor=null;const g=tableGrid(m);select(g[Math.max(0,Math.min(r,m.rows.length-1))][Math.max(0,Math.min(c,m.cols.length-1))])}
    function addAxis(axis,at){
        const rows=axis==='r',items=rows?m.rows:m.cols,g=tableGrid(m);
        if((rows?m.rows.length>=500:m.cols.length>=100)||(m.rows.length+(rows?1:0))*(m.cols.length+(rows?0:1))>10000)return false;
        if(rows){g.splice(at,0,m.cols.map((_,c)=>at>0&&at<g.length&&g[at-1][c]===g[at][c]?g[at][c]:blank(at,c)));if(at<m.header)m.header++}
        else for(let r=0;r<g.length;r++)g[r].splice(at,0,at>0&&at<g[r].length&&g[r][at-1]===g[r][at]?g[r][at]:blank(r,at));
        items.splice(at,0,rows?{id:uid(),height:0}:{id:uid(),width:items[Math.max(0,at-1)]?.width||1});tableRebuild(m,g);resetSelection(rows?at:selected().r,rows?selected().c:at);return true;
    }
    function deleteAxis(axis){const x=selected(),rows=axis==='r',items=rows?m.rows:m.cols,start=rows?x.r:x.c,end=rows?x.endR:x.endC,count=end-start+1;if(count>=items.length){showToast('至少保留一行和一列');return false}const g=tableGrid(m);if(rows){g.splice(start,count);m.header-=Math.max(0,Math.min(end+1,m.header)-start)}else for(const row of g)row.splice(start,count);items.splice(start,count);tableRebuild(m,g);resetSelection(x.r,x.c);return true}
    function moveAxis(axis,from,to){if(from===to)return false;const rows=axis==='r',g=tableGrid(m),items=rows?m.rows:m.cols;if(rows)g.splice(to,0,g.splice(from,1)[0]);else for(const row of g)row.splice(to,0,row.splice(from,1)[0]);if(!tableRebuild(m,g)){showToast('请先拆分跨越移动范围的单元格');return false}items.splice(to,0,items.splice(from,1)[0]);resetSelection(rows?to:0,rows?0:to);return true}
    function merge(){const x=selected(),cells=chosen();if(cells.length<2)return false;const g=tableGrid(m),first=g[x.r][x.c];first.text=cells.slice().sort((a,b)=>a.r-b.r||a.c-b.c).map(c=>c.text).filter(Boolean).join('\n\n');delete first.edges;for(let r=x.r;r<=x.endR;r++)for(let c=x.c;c<=x.endC;c++)g[r][c]=first;tableRebuild(m,g);select(byId(first.id));return true}
    function split(){const cells=chosen();if(!cells.some(c=>c.rs>1||c.cs>1))return false;const g=tableGrid(m);for(const cell of cells)for(let r=cell.r;r<cell.r+cell.rs;r++)for(let c=cell.c;c<cell.c+cell.cs;c++)if(r!==cell.r||c!==cell.c)g[r][c]=blank(r,c);tableRebuild(m,g);return true}
    function setBorders(kind,width){const x=selected(),g=tableGrid(m);for(const cell of chosen())for(const side of ['top','right','bottom','left']){
        const outer=side==='top'?cell.r===x.r:side==='bottom'?cell.r+cell.rs-1===x.endR:side==='left'?cell.c===x.c:cell.c+cell.cs-1===x.endC;
        const match=kind==='all'||kind==='outer'&&outer||kind===side&&outer||kind==='horizontal'&&!outer&&['top','bottom'].includes(side)||kind==='vertical'&&!outer&&['left','right'].includes(side);
        if(!match)continue;(cell.edges||={})[side]=width;
        const adjacent=[];if(side==='top'&&cell.r>0)for(let c=cell.c;c<cell.c+cell.cs;c++)adjacent.push(g[cell.r-1][c]);if(side==='bottom'&&cell.r+cell.rs<m.rows.length)for(let c=cell.c;c<cell.c+cell.cs;c++)adjacent.push(g[cell.r+cell.rs][c]);if(side==='left'&&cell.c>0)for(let r=cell.r;r<cell.r+cell.rs;r++)adjacent.push(g[r][cell.c-1]);if(side==='right'&&cell.c+cell.cs<m.cols.length)for(let r=cell.r;r<cell.r+cell.rs;r++)adjacent.push(g[r][cell.c+cell.cs]);const opposite={top:'bottom',bottom:'top',left:'right',right:'left'}[side];for(const neighbor of adjacent)if(neighbor!==cell)(neighbor.edges||={})[opposite]=width;
    }}
    function menu(){const x=selected();return [
        ['在上方插入行',()=>change(()=>addAxis('r',x.r))],['在下方插入行',()=>change(()=>addAxis('r',x.endR+1))],['在左侧插入列',()=>change(()=>addAxis('c',x.c))],['在右侧插入列',()=>change(()=>addAxis('c',x.endC+1))],['删除行',()=>change(()=>deleteAxis('r'))],['删除列',()=>change(()=>deleteAxis('c'))],['合并单元格',()=>change(merge),chosen().length<2],['拆分单元格',()=>change(split),!chosen().some(c=>c.rs>1||c.cs>1)],['平均列宽',()=>change(()=>{const cols=m.cols.slice(x.c,x.endC+1),avg=cols.reduce((s,c)=>s+c.width,0)/cols.length;cols.forEach(c=>c.width=avg)})],['平均行高',()=>change(()=>{const rs=[...table.rows].slice(x.r,x.endR+1),avg=rs.reduce((s,r)=>s+r.getBoundingClientRect().height,0)/rs.length;m.rows.slice(x.r,x.endR+1).forEach(r=>r.height=Math.min(1000,avg))})],['表头至当前行',()=>change(()=>{m.header=x.endR+1})],['取消表头',()=>change(()=>{m.header=0})],['清空单元格',()=>change(()=>chosen().forEach(c=>c.text=''))]
    ]}
    card._tableMenu=e=>{if(!editable())return [];card._tableActivate();const cell=cellAt(e.target);if(cell&&!chosen().includes(cell))select(cell);return menu()};
    function addSelect(label,values,onChange){
        let current=values[0][0];
        const control=btn('',()=>{
            if(!editable()||!card.isConnected)return;
            const rect=control.getBoundingClientRect();
            menuAt({target:control,clientX:rect.left,clientY:rect.bottom+3},values.filter(([value])=>value!=='').map(([value,text])=>[text,()=>{if(!editable()||!card.isConnected)return;choice.value=value;onChange(value)}]));
        },'tableChoice');
        control.title=label;control.setAttribute('aria-label',label);control.setAttribute('aria-haspopup','menu');
        const choice={get value(){return current},set value(v){current=v;control.textContent=values.find(([value])=>value===v)?.[1]||label}};
        choice.value=current;tools.append(control);return choice
    }
    const style=addSelect('表格样式',[['three','三线表'],['grid','全边框'],['horizontal','仅横线'],['none','无边框']],value=>change(()=>{m.style=value;m.cells.forEach(c=>delete c.edges)}));
    const align=addSelect('水平对齐',[['','水平对齐'],['left','左对齐'],['center','居中'],['right','右对齐']],value=>{if(value)change(()=>chosen().forEach(c=>c.align=value))});
    const valign=addSelect('垂直对齐',[['','垂直对齐'],['top','顶端'],['middle','居中'],['bottom','底端']],value=>{if(value)change(()=>chosen().forEach(c=>c.valign=value))});
    const weight=addSelect('边框线宽',[['0','无线'],['0.5','0.5 pt'],['1','1 pt'],['1.5','1.5 pt'],['2','2 pt']],()=>{});weight.value='0.5';
    const border=addSelect('边框位置',[['','边框'],['top','上边框'],['bottom','下边框'],['left','左边框'],['right','右边框'],['outer','外边框'],['horizontal','内部横线'],['vertical','内部竖线'],['all','全部边框']],value=>{if(value)change(()=>{selected();setBorders(value,Number(weight.value))})});
    tools.append(btn('行列操作',e=>{if(editable()){const rect=e.currentTarget.getBoundingClientRect();menuAt({target:e.currentTarget,clientX:rect.left,clientY:rect.bottom+3},menu())}}),btn('合并',()=>change(merge)),btn('拆分',()=>change(split)));
    function revealCell(cell){
        const td=[...table.querySelectorAll('[data-cell]')].find(td=>td.dataset.cell===cell.id);
        if(td){const r=td.getBoundingClientRect(),w=wrap.getBoundingClientRect();if(r.left<w.left)wrap.scrollLeft+=r.left-w.left;else if(r.right>w.left+wrap.clientWidth)wrap.scrollLeft+=Math.min(r.right-w.left-wrap.clientWidth,r.left-w.left)}
        return td
    }
    function startEdit(cell){if(!editable())return;select(cell);const area=revealCell(cell)?.querySelector('.richText');focusEditorControl(area,{preventScroll:true});if(area){const range=document.createRange();range.selectNodeContents(area);range.collapse(false);getSelection().removeAllRanges();getSelection().addRange(range)}}
    function nextCell(cell,step){const cells=m.cells.slice().sort((a,b)=>a.r-b.r||a.c-b.c),i=cells.findIndex(c=>c.id===cell.id);if(i+step>=cells.length){change(()=>addAxis('r',m.rows.length));startEdit(tableGrid(m).at(-1)[0])}else if(i+step>=0)startEdit(cells[i+step])}
    function axisControls(){
        const top=el('div','tableColHandles'),left=el('div','tableRowHandles'),g=tableGrid(m),total=m.cols.reduce((s,c)=>s+c.width,0);
        function handle(axis,i){const b=el('button','tableAxisHandle','⠿');b.type='button';b.title=axis==='r'?'选择或拖动行':'选择或拖动列';b.draggable=true;b.dataset.axis=axis;b.dataset.index=i;
            b.addEventListener('click',()=>{if(!editable())return;axis==='r'?selectRange(i,0,i,m.cols.length-1):selectRange(0,i,m.rows.length-1,i);frame.focus({preventScroll:true})});
            b.addEventListener('dragstart',e=>{e.dataTransfer.setData('application/x-paperedit-table-axis',axis+':'+i);e.dataTransfer.effectAllowed='move'});
            b.addEventListener('dragover',e=>{if(e.dataTransfer.types.includes('application/x-paperedit-table-axis'))e.preventDefault()});b.addEventListener('drop',e=>{const [a,n]=e.dataTransfer.getData('application/x-paperedit-table-axis').split(':');if(a===axis){e.preventDefault();e.stopPropagation();change(()=>moveAxis(axis,Number(n),i))}});return b}
        function resize(target,axis,i,inside=false){
            const h=el('span','tableResize '+(axis==='c'?'tableResizeCol':'tableResizeRow')+(inside?' tableCellResize':''));h.title=axis==='c'?'拖动调整列宽':'拖动调整行高';h.dataset.axis=axis;h.dataset.index=i;target.append(h);
            h.addEventListener('pointerdown',e=>{
                if(!editable()||e.button!==0)return;e.preventDefault();e.stopPropagation();h.setPointerCapture(e.pointerId);card._tableActivate();
                const col=axis==='c',start=col?e.clientX:e.clientY,initialWidth=m.width;
                // Use page-relative widths so changing one column leaves all other physical widths fixed.
                const widths=m.cols.map(c=>initialWidth*c.width/total),initial=col?widths[i]:table.rows[i].getBoundingClientRect().height;
                const frameStyle=getComputedStyle(frame),available=100,pxPerPercent=(frame.clientWidth-parseFloat(frameStyle.paddingLeft)-parseFloat(frameStyle.paddingRight))/100;
                const edge=w=>w+Math.max(0,available-w)/2;
                const min=col?Math.max(Math.min(initial,20/pxPerPercent),initial+(10-initialWidth)):16,max=col?initial+(100-initialWidth):1000,cols=table.querySelectorAll('col');let value=initial,nextWidth=initialWidth,moved=false;
                const move=ev=>{
                    const delta=(col?ev.clientX:ev.clientY)-start;if(!moved&&Math.abs(delta)<2)return;moved=true;
                    // A centered table moves its left edge as it grows; keep the dragged divider under the pointer.
                    const targetEdge=edge(initialWidth)+delta/pxPerPercent;
                    const changeWidth=(targetEdge<available?2*targetEdge-available:targetEdge)-initialWidth;
                    value=Math.max(min,Math.min(max,initial+(col?changeWidth:delta)));
                    if(col){
                        widths[i]=value;nextWidth=Math.max(10,Math.min(100,initialWidth+value-initial));
                        widths.forEach((w,j)=>{cols[j].style.width=100*w/nextWidth+'%';top.children[j].style.flex=w});
                        previewWidth(nextWidth)
                    }else table.rows[i].style.height=value+'px'
                };
                const clean=()=>{h.removeEventListener('pointermove',move);h.removeEventListener('pointerup',end);h.removeEventListener('pointercancel',cancel);h.removeEventListener('lostpointercapture',cancel)};
                const end=()=>{clean();if(moved&&value!==initial)change(()=>{if(col){m.cols.forEach((c,j)=>c.width=widths[j]);m.width=nextWidth}else m.rows[i].height=value});else if(moved)draw()};
                const cancel=()=>{clean();if(moved)draw()};h.addEventListener('pointermove',move);h.addEventListener('pointerup',end);h.addEventListener('pointercancel',cancel);h.addEventListener('lostpointercapture',cancel)
            })
        }
        m.cols.forEach((c,i)=>{const b=handle('c',i);b.style.flex=c.width;resize(b,'c',i);top.append(b)});m.rows.forEach((r,i)=>{const b=handle('r',i);b.style.height=table.rows[i].getBoundingClientRect().height+'px';resize(b,'r',i);left.append(b)});
        for(const td of table.querySelectorAll('[data-cell]')){const cell=byId(td.dataset.cell);resize(td,'c',cell.c+cell.cs-1,true);resize(td,'r',cell.r+cell.rs-1,true)}
        frame.append(top,left);const resizeObserver=new ResizeObserver(()=>{if(!left.isConnected){resizeObserver.disconnect();return}[...left.children].forEach((b,i)=>{b.style.height=table.rows[i]?.getBoundingClientRect().height+'px'});left.style.top=table.offsetTop+'px'});resizeObserver.observe(table);left.style.top=table.offsetTop+'px';
        const size=el('div','tableWidthControl'),range=el('input'),widthLabel=el('span','small');
        function previewWidth(width){academicTableFrame(frame,width);range.value=width;widthLabel.textContent=Number(width.toFixed(1))+'%'}
        range.type='range';range.min=10;range.max=100;range.step='any';range.title='表格总宽度';range.setAttribute('aria-label','表格总宽度');previewWidth(m.width);
        range.addEventListener('input',()=>{if(editable())previewWidth(Number(range.value))});range.addEventListener('change',()=>change(()=>{m.width=Number(range.value)}));size.append(el('span','small','表宽'),range,widthLabel);tools.querySelector('.tableWidthControl')?.remove();tools.append(size)
    }
    function draw(){
        style.value=m.style;align.value=valign.value=border.value='';academicTableFrame(frame,m.width);frame.replaceChildren();
        table=tableLayout(m,(td,cell)=>{const area=visualRich(cell.text,edit=>{cell.text=richMarkdown(area);commit(edit)},false,internal,true);bindRich(area,p);td.append(area);
            area.addEventListener('keydown',e=>{if(!editable()||e.target.closest('math-field'))return;if(e.key==='Tab'){e.preventDefault();e.stopPropagation();nextCell(cell,e.shiftKey?-1:1)}else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();select(cell);frame.focus({preventScroll:true})}},true);
        });frame.append(table);axisControls();paint();
    }
    // MathLive normally focuses on pointerdown, before a touch pan is known.
    // Let the scroll container own the gesture; focus the formula only on a tap.
    frame.addEventListener('pointerdown',e=>{
        const field=e.target.closest('math-field');
        if(e.pointerType!=='touch'||!editable()||!field||!e.isPrimary)return;
        e.preventDefault();e.stopPropagation();tap={id:e.pointerId,x:e.clientX,y:e.clientY,cell:cellAt(field),field}
    },true);
    frame.addEventListener('pointerdown',e=>{if(!editable()||e.button!==0||e.target.closest('button,input,select,math-field,.visualRef'))return;const cell=cellAt(e.target);if(!cell)return;if(document.activeElement?.closest('[data-cell]')?.dataset.cell===cell.id&&!e.shiftKey)return;if(e.pointerType==='touch'){e.preventDefault();tap={id:e.pointerId,x:e.clientX,y:e.clientY,cell};return}e.preventDefault();e.stopPropagation();getSelection()?.removeAllRanges();select(cell,e.shiftKey);frame.focus({preventScroll:true});drag={id:e.pointerId};e.target.closest('[data-cell]').setPointerCapture(e.pointerId)});
    frame.addEventListener('pointermove',e=>{if(tap?.id===e.pointerId&&Math.hypot(e.clientX-tap.x,e.clientY-tap.y)>10)tap=null;if(drag?.id!==e.pointerId)return;const cell=cellAt(document.elementFromPoint(e.clientX,e.clientY));if(cell&&table.contains(document.elementFromPoint(e.clientX,e.clientY)))select(cell,true)});
    for(const event of ['pointerup','pointercancel'])frame.addEventListener(event,e=>{
        if(drag?.id===e.pointerId)drag=null;
        if(tap?.id!==e.pointerId)return;
        const t=tap;tap=null;
        if(event==='pointerup'&&Math.hypot(e.clientX-t.x,e.clientY-t.y)<=10){
            e.preventDefault();getSelection()?.removeAllRanges();select(t.cell);
            if(t.field){e.stopPropagation();focusEditorControl(t.field,{preventScroll:true});const offset=t.field.getOffsetFromPoint(e.clientX,e.clientY);if(offset>=0)t.field.position=offset}
            else frame.focus({preventScroll:true})
        }
    },true);
    frame.addEventListener('dblclick',e=>{const cell=cellAt(e.target);if(cell){e.preventDefault();startEdit(cell)}});
    frame.addEventListener('keydown',e=>{if(!editable()||e.target!==frame)return;const x=selected(),g=tableGrid(m),cell=g[x.r][x.c];if(e.key==='Enter'||e.key==='F2'){e.preventDefault();e.stopPropagation();startEdit(cell);return}if(e.key==='Escape'){selection=anchor=null;paint();card._selectWhole();e.stopPropagation();return}if(e.key==='Delete'||e.key==='Backspace'){e.preventDefault();e.stopPropagation();change(()=>chosen().forEach(c=>c.text=''));return}if(e.key==='Tab'){e.preventDefault();e.stopPropagation();nextCell(cell,e.shiftKey?-1:1);return}const dir={ArrowUp:[-1,0],ArrowDown:[1,0],ArrowLeft:[0,-1],ArrowRight:[0,1]}[e.key];if(dir){e.preventDefault();e.stopPropagation();const next=g[Math.max(0,Math.min(m.rows.length-1,(dir[0]>0?x.endR:x.r)+dir[0]))][Math.max(0,Math.min(m.cols.length-1,(dir[1]>0?x.endC:x.c)+dir[1]))];select(next,e.shiftKey);revealCell(next);return}if(e.key.length===1&&!e.ctrlKey&&!e.metaKey&&!e.altKey){e.preventDefault();e.stopPropagation();cell.text=e.key;commit();draw();startEdit(byId(cell.id))}});
    for(const event of ['copy','cut'])frame.addEventListener(event,e=>{if(e.target!==frame||!selection)return;const g=tableGrid(m),x=selection,rows=[];for(let r=x.r;r<=x.endR;r++){const row=[];for(let c=x.c;c<=x.endC;c++){const cell=g[r][c];row.push(cell.r===r&&cell.c===c?cell.text.replace(/\t/g,' ').replace(/\r?\n/g,' '):'')}rows.push(row.join('\t'))}e.clipboardData.setData('text/plain',rows.join('\n'));e.preventDefault();e.stopPropagation();if(event==='cut')change(()=>chosen().forEach(c=>c.text=''))});
    frame.addEventListener('paste',e=>{if(!editable())return;const raw=e.clipboardData.getData('text/plain');if(e.target!==frame&&!raw.includes('\t'))return;e.preventDefault();e.stopPropagation();const x=selected(),rows=raw.replace(/\r\n/g,'\n').replace(/\n$/,'').split('\n').map(r=>r.split('\t')),nr=x.r+rows.length,nc=x.c+Math.max(...rows.map(r=>r.length));if(nr>500||nc>100||nr*nc>10000){showToast('粘贴范围过大');return}change(()=>{while(m.rows.length<nr)addAxis('r',m.rows.length);while(m.cols.length<nc)addAxis('c',m.cols.length);const g=tableGrid(m);for(let r=0;r<rows.length;r++)for(let c=0;c<rows[r].length;c++){const cell=g[x.r+r][x.c+c];if(cell.rs!==1||cell.cs!==1){showToast('请先拆分粘贴范围内的合并单元格');return false}}for(let r=0;r<rows.length;r++)for(let c=0;c<rows[r].length;c++)g[x.r+r][x.c+c].text=rows[r][c];selectRange(x.r,x.c,nr-1,nc-1)})},true);
    draw();return [['表格操作',e=>{if(editable())menuAt(e,menu())}]];
}
