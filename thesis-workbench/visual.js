/* Visual editor. Markdown and TeX are internal persistence formats. */
'use strict';
function fileToken(id,size,name){
    const encoded=name.replace(/[^\p{L}\p{N} .-]/gu,c=>encodeURIComponent(c).replace(/[*_!'()]/g,x=>'%'+x.charCodeAt(0).toString(16)));
    return '[[file:'+id+':'+size+':'+encoded+']]'
}
const pendingVoiceFiles=new Map();
function downloadVoice(file){
    const a=el('a');a.download=file.name;a.href=URL.createObjectURL(file);a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),60000)
}
async function uploadNoteFile(file,workspace){
    const r=await fetch(appURL('/api/attachments'),{method:'POST',headers:{'Content-Type':'application/octet-stream',...documentHeaders(workspace)},body:file});
    const result=await r.json();
    if(!r.ok)throw Error(result.error);
    return result.id
}
async function persistVoice(file,workspace,id){
    const key=workspace+':'+id,url=URL.createObjectURL(file);
    pendingVoiceFiles.set(key,url);
    try{
        for(let attempt=0;;attempt++){
            try{
                if(await uploadNoteFile(file,workspace)!==id)throw Error('录音校验失败');
                break
            }catch(err){
                if(attempt>=2||currentWorkspace?.id!==workspace)throw err;
                await new Promise(resolve=>setTimeout(resolve,1000*(attempt+1)))
            }
        }
        for(const audio of document.querySelectorAll('audio'))if(audio.src===url&&audio.paused&&!audio.currentTime)audio.src=audio.dataset.remote;
    }catch(err){
        downloadVoice(file);showToast('录音上传失败，已请求下载原音，请重新添加附件：'+err.message);
    }finally{
        if(pendingVoiceFiles.get(key)===url)pendingVoiceFiles.delete(key);
        setTimeout(()=>URL.revokeObjectURL(url),60000)
    }
}
window.addEventListener('beforeunload',e=>{if(pendingVoiceFiles.size){e.preventDefault();e.returnValue=''}});
const microphoneKey='wb:microphone';
function preferredMicrophone(){
    try{return localStorage.getItem(microphoneKey)||''}catch{return ''}
}
async function showMicrophones(button,authorize=false){
    const devices=navigator.mediaDevices;
    if(!devices?.enumerateDevices||!devices.getUserMedia)return showToast('当前浏览器无法选择麦克风');
    const menu=$('menu');
    menuAt({},[['正在查找麦克风…',null,true]],button);
    const pending=menu.firstChild;
    const active=()=>!menu.hidden&&menu.firstChild===pending;
    try{
        if(authorize){
            const stream=await devices.getUserMedia({audio:true});
            stream.getTracks().forEach(track=>track.stop())
        }
        const inputs=(await devices.enumerateDevices()).filter(d=>d.kind==='audioinput');
        if(!active())return;
        const selected=preferredMicrophone();
        function option(id,label){
            return [label,()=>{
                try{
                    if(id)localStorage.setItem(microphoneKey,id);
                    else localStorage.removeItem(microphoneKey)
                }catch{return showToast('浏览器无法保存麦克风设置')}
                showToast('下次录音使用：'+label)
            },false,id===selected]
        }
        const items=[['选择麦克风',null,true],option('','系统默认')];
        const named=inputs.filter(d=>d.deviceId&&d.deviceId!=='default'&&d.deviceId!=='communications');
        named.forEach((d,i)=>items.push(option(d.deviceId,d.label||'麦克风 '+(i+1))));
        if(!authorize&&!inputs.some(d=>d.label))items.push(['授权并查看麦克风',()=>showMicrophones(button,true)]);
        else if(!named.length)items.push(['浏览器只提供系统默认输入',null,true]);
        if(selected&&!named.some(d=>d.deviceId===selected))items.push(['首选设备不可用，将使用系统默认',null,true]);
        menuAt({},items,button)
    }catch(err){
        if(active()){menu.hidden=true;showToast('无法读取麦克风，请检查浏览器权限：'+err.message)}
    }
}
async function openVoiceStream(){
    const id=preferredMicrophone();
    if(id){
        try{return await navigator.mediaDevices.getUserMedia({audio:{deviceId:{exact:id}}})}
        catch(err){
            if(!['OverconstrainedError','NotFoundError'].includes(err.name))throw err;
            showToast('首选麦克风不可用，本次使用系统默认')
        }
    }
    return navigator.mediaDevices.getUserMedia({audio:true})
}
function voiceMeter(record){
    const meter=btn('',()=>record.click(),'voiceMeter');
    const label=el('span','','准备麦克风…'),wave=el('span','voiceWave');
    const bars=Array.from({length:32},()=>el('i'));
    wave.append(...bars);wave.hidden=true;
    meter.append(wave,label);meter.disabled=true;
    meter.addEventListener('pointerdown',e=>e.preventDefault());
    document.body.append(meter);
    let context,timer,analyser,samples;
    function position(){
        const v=visualViewport,scale=v?.scale||1;
        const bar=$('floatingTools').getBoundingClientRect();
        const bottom=(v?.offsetTop||0)+(v?.height||innerHeight);
        meter.style.left=((v?.offsetLeft||0)+(v?.width||innerWidth)/2)+'px';
        meter.style.top=(Math.min(bottom,bar.height&&bar.top>bottom-140/scale?bar.top:bottom)-8/scale)+'px';
        meter.style.transform='translate(-50%,-100%) scale('+1/scale+')'
    }
    position();
    try{context=new AudioContext();context.resume().catch(()=>{})}catch{}
    return {
        start(stream){
            meter.disabled=false;meter.setAttribute('aria-label','停止录音并插入');
            try{
                const node=context.createAnalyser();node.fftSize=2048;
                context.createMediaStreamSource(stream).connect(node);
                samples=new Float32Array(node.fftSize);analyser=node;wave.hidden=false
            }catch{}
            const start=performance.now();
            function tick(){
                position();
                const seconds=Math.floor((performance.now()-start)/1000);
                const time=(analyser?'':'录音中 ')+Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
                if(label.textContent!==time)label.textContent=time;
                if(!analyser)return;
                analyser.getFloatTimeDomainData(samples);
                let sum=0;
                for(const x of samples)sum+=x*x;
                const rms=Math.sqrt(sum/samples.length);
                const bar=wave.firstElementChild;
                bar.style.height=Math.round(2+22*Math.min(1,Math.sqrt(Math.max(0,rms-0.002)*5)))+'px';
                wave.append(bar)
            }
            tick();timer=setInterval(tick,55)
        },
        close(){
            clearInterval(timer);meter.remove();
            if(context){context.close().catch(()=>{});context=null}
        }
    }
}
function noteFile(value,editable){
    const token='[[file:'+value+']]';
    if(editable===false)return document.createTextNode(token);
    const match=value.match(/^([a-f0-9]{64}):(\d{1,12}):(.+)$/);
    if(!match)return document.createTextNode(token);
    const [,id,size,encoded]=match;
    let name;
    try{name=decodeURIComponent(encoded)}catch{return document.createTextNode(token)}
    const card=el('span','noteFile');
    card.contentEditable='false';card.dataset.token=token;
    card.append(el('strong','',name),el('small','',Number(size).toLocaleString()+' B'));
    function selectFile(){
        const area=card.closest('.richText');
        if(!area)return;
        area.focus({preventScroll:true});
        const range=document.createRange();range.selectNode(card);
        const selection=getSelection();selection.removeAllRanges();selection.addRange(range)
    }
    card.addEventListener('click',e=>{
        if(!e.target.closest('a,audio,video,button')||e.target.closest('.voiceToggle'))selectFile()
    },true);
    context(card,()=>{
        selectFile();
        return [['剪切',async()=>{
            if(!editable||!canEditControl(card))return;
            await writeEditorClipboard(token);update(null)
        },!editable||!canEditControl(card)],['复制',()=>writeEditorClipboard(token)]]
    },null,true);
    if(publicEditor){card.append(el('small','','本地附件'));return card}
    const url=appURL('/api/attachments/'+id+'?'+new URLSearchParams({name}),currentWorkspace?.id),view=url+'&view=1';
    function link(label,href){
        const a=el('a','',label);a.href=href;a.target='_blank';a.rel='noopener';card.append(a);return a
    }
    const audio=/\.(wav|mp3|ogg|oga|flac|m4a|aac|opus|weba)$/i.test(name);
    const video=/\.(mp4|webm|ogv|mov|m4v)$/i.test(name);
    if(audio||video||/\.(pdf|txt|md|csv|log)$/i.test(name))link('新标签页打开',view);
    link('下载',url).download=name;
    function update(next){
        const host=card.closest('.richText');
        if(!host||!canEditControl(host))return;
        if(next)card.replaceWith(noteFile(next.slice(7,-2),true));else card.remove();
        host.dispatchEvent(new Event('input',{bubbles:true}))
    }
    if(editable){
        card.append(btn('改名',()=>{
            const next=prompt('附件名称',name)?.trim();
            if(next&&next.length<=255&&!/[\\/\x00-\x1f]/.test(next))update(fileToken(id,size,next))
        }),btn('移除',()=>update(null)))
    }
    if(audio||video){
        const media=el(audio?'audio':'video');media.controls=true;media.preload='none';media.src=audio&&pendingVoiceFiles.get(currentWorkspace?.id+':'+id)||view;
        if(media.src.startsWith('blob:'))media.dataset.remote=view;media.playsInline=true;
        media.addEventListener('error',()=>card.append(el('small','','无法播放，请下载原件或检查本地文件')),{once:true});
        if(audio){
            card.classList.add('voiceClip');
            const toggle=btn('',()=>{
                const open=card.classList.toggle('expanded');
                toggle.setAttribute('aria-expanded',String(open));
                toggle.setAttribute('aria-label',open?'收起录音':'播放录音');
                if(open)media.play().catch(err=>{if(err.name!=='AbortError')showToast('无法播放录音')});
                else media.pause()
            },'voiceToggle');
            setToolIcon(toggle,'speaker');
            toggle.setAttribute('aria-expanded','false');toggle.setAttribute('aria-label','播放录音');
            card.prepend(toggle,media)
        }else card.append(media)
    }
    if(!pendingVoiceFiles.has(currentWorkspace?.id+':'+id)){
        fetch(url,{method:'HEAD',cache:'no-store'}).then(response=>{
            if(response.status!==404)return;
            card.classList.remove('voiceClip');card.querySelector('.voiceToggle')?.remove();
            card.querySelectorAll('a,audio,video').forEach(node=>node.remove());
            card.append(el('small','','本地文件不存在'))
        }).catch(()=>card.append(el('small','','无法检查本地文件')))
    }
    for(const event of ['click','pointerdown','mousedown','keydown'])card.addEventListener(event,e=>e.stopPropagation());
    return card
}
function visualParts(raw){
    const list=[];
    function prose(s){for(const x of s.trim().split(/\r?\n[ \t]*\r?\n+/))if(x.trim())list.push({kind:'text',raw:x})}
    let end=0;
    for(const m of raw.matchAll(objectPattern())){prose(raw.slice(end,m.index));list.push({kind:m[1],id:m[2],flags:m[3]||'',raw:m[0],body:m[4]});end=m.index+m[0].length}
    prose(raw.slice(end));
    return list;
}
// Match paragraphs.prose_spans. A lone anchor has its own note ID and
// occupies an editable line without consuming a prose paragraph ID.
const loneAnnotation=/^\s*\[\[embed:([^\]\n]+)\]\]\s*$/;
function indexedParagraph(p){return p.kind==='text'&&!loneAnnotation.test(p.raw)}
// Old notes can contain bare Markdown images. Give standalone image lines the
// same internal figure representation as pasted files, without rewriting a
// note merely by opening it. Do not reinterpret Markdown inside code or links.
function noteParts(raw){
    const parts=[];
    for(const p of visualParts(raw)){
        if(p.kind!=='text'){parts.push(p);continue}
        const tokens=proseMarkdown.lexer(p.raw);
        if(tokens.length!==1||tokens[0].type!=='paragraph'||!tokens[0].tokens?.some(t=>t.type==='image'&&figureImagePattern().test(t.raw))){parts.push(p);continue}
        let pending='';
        const flush=()=>{if(pending.trim())parts.push({kind:'text',raw:pending.trim()});pending=''};
        for(const t of tokens[0].tokens||[]){
            const m=t.type==='image'&&[...t.raw.matchAll(figureImagePattern())][0];
            if(!m||m[0]!==t.raw){pending+=t.raw;continue}
            flush();const id='fig-'+uid(),image=figureImageMarkup(m[1],m[2],m[3],'subfig-'+uid()),body='\n\n'+image;
            parts.push({kind:'figure',id,flags:'',body,raw:':::figure '+id+'\n'+body+'\n:::'});
        }
        flush();
    }
    return parts;
}
// Native MathLive copies a typed LaTeX payload and a $$...$$ text fallback.
// The context menu uses the same text envelope so even browsers which only
// permit text clipboard access can distinguish a formula from ordinary prose.
function formulaClipboardObject(text){
    const raw=text.trim(),matches=[...raw.matchAll(objectPattern())];
    return matches.length===1&&matches[0][1]==='equation'&&matches[0][0]===raw?matches[0]:null
}
function clipboardText(data){return normalizeLineEndings(data?.getData('text/plain')||'')}
function formulaClipboardLatex(data,text=clipboardText(data)){
    const typed=data?.getData('application/x-latex');
    if(typed?.trim())return normalizeLineEndings(typed.trim());
    const object=formulaClipboardObject(text);if(object)return object[4].trim()||null;
    const s=text.trim();
    for(const [open,close] of [['$$','$$'],['\\(','\\)'],['\\[','\\]'],['$','$']]){
        if(!s.startsWith(open)||!s.endsWith(close)||s.length<=open.length+close.length)continue;
        const body=s.slice(open.length,-close.length).trim();
        if(body&&!body.includes(close)&&(open!=='$'||!body.includes('\n')))return body
    }
    return null
}
function formulaClipboardText(tex){return '$$ '+tex+' $$'}
// Embed the KaTeX stylesheet and fonts: SVG image documents cannot fetch external resources.
let formulaImageStylePromise=null;
function formulaImageStyle(){
    if(formulaImageStylePromise)return formulaImageStylePromise;
    formulaImageStylePromise=(async()=>{
        const sheet=[...document.styleSheets].find(s=>s.href&&new URL(s.href).pathname.endsWith('/katex.min.css'));
        if(!sheet)throw Error('KaTeX stylesheet unavailable');
        const rules=await Promise.all([...sheet.cssRules].map(async rule=>{
            if(rule.type!==CSSRule.FONT_FACE_RULE)return rule.cssText;
            const src=rule.style.getPropertyValue('src');
            const urls=[...src.matchAll(/url\(["']?([^"')]+)["']?\)/g)].map(m=>m[1]);
            const url=urls.find(u=>u.endsWith('.woff2'))||urls[0];
            if(!url)throw Error('KaTeX font unavailable');
            const response=await fetch(new URL(url,sheet.href));
            if(!response.ok)throw Error('KaTeX font unavailable');
            const blob=await response.blob();
            const data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(blob)});
            return rule.cssText.replace(/src:\s*[^;]+;/,()=>'src: url("'+data+'") format("'+(url.endsWith('.woff2')?'woff2':'woff')+'");')
        }));
        return rules.join('\n')
    })().catch(error=>{formulaImageStylePromise=null;throw error});
    return formulaImageStylePromise
}
async function formulaImagePNG(tex,display=false){
    const frame=document.createElement('div');
    frame.style.cssText='position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none;width:max-content;height:max-content;font-size:24px;line-height:normal;color:#000';
    const content=document.createElement('div');
    content.setAttribute('xmlns','http://www.w3.org/1999/xhtml');
    content.style.cssText='display:inline-block;box-sizing:border-box;padding:8px;font-size:24px;line-height:normal;color:#000;background:transparent;white-space:nowrap';
    katex.render(tex,content,{displayMode:display,output:'html',throwOnError:true,strict:'ignore',trust:false,macros:{'\\textmu':'\\mu'}});
    const block=content.querySelector('.katex-display');if(block)block.style.margin='0';
    frame.append(content);document.body.append(frame);
    try{
        await document.fonts.ready;
        const css=await formulaImageStyle();
        const rect=content.getBoundingClientRect(),width=Math.ceil(rect.width),height=Math.ceil(rect.height);
        if(!width||!height)throw Error('Empty formula');
        const scale=Math.min(4,8192/width,8192/height,Math.sqrt(16000000/(width*height)));
        const w=Math.ceil(width*scale),h=Math.ceil(height*scale);
        const style=document.createElement('style');style.textContent=css;content.prepend(style);
        const markup=new XMLSerializer().serializeToString(content);
        const svg='<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'" viewBox="0 0 '+width+' '+height+'"><foreignObject width="'+width+'" height="'+height+'">'+markup+'</foreignObject></svg>';
        const image=new Image();
        await new Promise((resolve,reject)=>{image.onload=resolve;image.onerror=reject;image.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg)});
        const canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;
        canvas.getContext('2d').drawImage(image,0,0,w,h);
        return await new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(Error('PNG conversion failed')),'image/png'))
    }finally{frame.remove()}
}
async function copyFormulaImage(tex,display=false){
    try{
        if(!navigator.clipboard?.write||!window.ClipboardItem)throw Error('Clipboard unavailable');
        const png=formulaImagePNG(tex,display);png.catch(()=>{});
        await navigator.clipboard.write([new ClipboardItem({'image/png':png})]);
        localClipboard=null;localClipboardPreferred=false;showToast('已复制公式图片')
    }catch{showToast('无法复制公式图片')}
}
function formulaImageMenuItem(tex,display=false){return ['复制为图片',()=>copyFormulaImage(tex,display),!tex?.trim()]}
function inlineFormulaSource(tex){
    tex=(tex||' ').replace(/\r?\n/g,' ');
    return tex.includes('$')?'\\('+tex+'\\)':'$'+tex+'$'
}
function formulaObjectSource(tex){return ':::equation eq-'+uid()+'\n'+tex+'\n:::'}
function isFormulaLineEnvironment(array){return !!(array?.isMultiline||['aligned','align*'].includes(array?.environmentName))}
function emptyFormulaRow(field){
    // MathLive 0.111's deleteRow only joins single-column multiline arrays.
    // Inspect its caret atom to distinguish a completely empty aligned row
    // from an empty cell beside a nonempty expression; use its row command.
    if(!field.selectionIsCollapsed)return null;
    const model=field._mathfield?.model,atom=model?.at(field.position),array=atom?.parent;
    if(atom?.type!=='first'||array?.type!=='array'||!isFormulaLineEnvironment(array)||array.rowCount<=1)return null;
    const row=array.rows[atom.parentBranch?.[0]];
    return row?.every(cell=>cell?.every(a=>a.type==='first'))?row:null
}
function formulaRowJoin(field){
    if(!field.selectionIsCollapsed||field.mode==='latex')return null;
    const model=field._mathfield?.model,atom=model?.at(field.position),array=atom?.parent;
    if(atom?.type!=='first'||array?.type!=='array'||!isFormulaLineEnvironment(array))return null;
    const [row,col]=atom.parentBranch;
    if(row===0)return null;
    const content=cell=>(cell||[]).filter(a=>a.type!=='first');
    const cells=array.rows[row];
    if(cells.slice(0,col).some(cell=>content(cell).length))return null;
    const tail=cells.flatMap(content);
    if(!tail.length)return null; // Empty rows use the existing native remove-row path.
    const prev=array.rows[row-1];
    let target=prev.length-1;
    while(target>0&&!content(prev[target]).length)target--;
    return {model,array,row,target,head:content(prev[target]),tail};
}
function joinFormulaRow(field,join){
    const {model,array,row,target,head,tail}=join;
    // Native removeRow schedules rendering and input notification; the original
    // delete command has already captured its undo snapshot.
    field.executeCommand('removeRow');
    array.setCell(row-1,target,[...head,...tail]);
    field.position=model.offsetOf(array.getCell(row-1,target)[head.length]);
}
function canBreakDisplayMath(field){
    const model=field._mathfield?.model,atom=model?.at(field.position);
    return !!(model&&atom&&(isFormulaLineEnvironment(model.parentEnvironment)||atom.parent===model.root))
}
function visualMath(tex,display,onInput,note=false){
    const f=document.createElement('math-field');f.className='visualMath'+(display?' displayMath':'');f.setAttribute('contenteditable','true');
    f.setAttribute('aria-label','可编辑数学公式');
    const pendingDefinition=!customElements.get('math-field');
    if(pendingDefinition){f.setAttribute('value',tex);f.textContent=tex;f.inert=true}
    else f.value=tex;
    f._texOriginal=tex;f._texChanged=false;f.dataset.tex=tex;
    if(note){f._noteEditor=true;f.dataset.noteEditor=""}
    setEditorControlMode(f);
    function emptyObject(){return f.mode!=='latex'&&(!f.value.trim()||f._newFormulaPlaceholder&&f.value==='\\square')&&!!f.closest('.visualDocument')?._removeEmptyFormula}
    function removeEmptyObject(){return f.isConnected&&canEditControl(f)&&!f.readOnly&&emptyObject()&&f.closest('.visualDocument')._removeEmptyFormula(f)}
    // System keyboards can emit deletion and line breaks without a physical
    // keydown. Route these operations through the editor commands.
    let keyboardRoot=null;
    function nativeMathInput(e){
        if(e.defaultPrevented||e.isComposing||!canEditControl(f)||f.readOnly||!e.target.matches?.('[part="keyboard-sink"]'))return;
        if(['insertParagraph','insertLineBreak'].includes(e.inputType)&&(!display||canBreakDisplayMath(f))){
            if(e.type==='beforeinput'&&!e.cancelable)return;
            e.preventDefault();e.stopImmediatePropagation();
            if(e.type==='input')e.target.textContent='';
            if(display)f.executeCommand('addRowAfter');else newlineAfterInlineMath(f);return
        }
        const command={deleteContentBackward:'deleteBackward',deleteContentForward:'deleteForward'}[e.inputType];
        if(!command||e.type==='beforeinput'&&!e.cancelable)return;
        e.preventDefault();e.stopImmediatePropagation();
        if(e.type==='input')e.target.textContent='';
        if(command!=='deleteBackward'||!removeEmptyObject())f.executeCommand(command)
    }
    function configure(){if(!f.isConnected)return;try{
        setEditorControlMode(f);
        if(!f.shadowRoot||f.shadowRoot===keyboardRoot)return;
        keyboardRoot=f.shadowRoot;
        for(const type of ['beforeinput','input'])keyboardRoot.addEventListener(type,nativeMathInput,true);
        f.menuItems=[];f.popoverPolicy='off';f.smartFence=true;f.smartSuperscript=true;
        f.mathModeSpace='\\,';
        f.inlineShortcuts={...f.inlineShortcuts,'>=':'\\ge','<=':'\\le','!=':'\\ne'};
    }catch(err){/* Wait for MathLive to mount its internal editor. */}}
    customElements.whenDefined('math-field').then(()=>requestAnimationFrame(()=>{
        if(pendingDefinition){f.value=tex;f.inert=false}
        configure()
    }));
    f.addEventListener('focusin',()=>{configure();if(canEditControl(f))showMathPalette(f)});
    f.addEventListener('keydown',e=>{
        // Native MathLive undo/redo can scroll its enclosing document as it
        // restores the internal selection. Do not move a visible formula.
        if(!e.defaultPrevented&&!e.isComposing&&canEditControl(f)&&(e.ctrlKey||e.metaKey)&&!e.altKey&&['z','y'].includes(e.key.toLowerCase())&&!f._undoTextConversion)preserveClipboardViewport(f);
        if(display&&f.mode!=='latex'&&!e.defaultPrevented&&!e.isComposing&&e.keyCode!==229&&!e.ctrlKey&&!e.altKey&&!e.metaKey&&!e.shiftKey&&canEditControl(f)&&!f.readOnly&&f.selectionIsCollapsed){
            const backwards=e.key==='ArrowLeft';
            if((backwards&&f.position===0||e.key==='ArrowRight'&&f.position===f.lastOffset)&&leaveMathField(f,backwards?'backward':'forward',false)){
                e.preventDefault();e.stopImmediatePropagation();return
            }
        }
        if(e.key==='Backspace'&&!e.defaultPrevented&&!e.isComposing&&e.keyCode!==229&&!e.ctrlKey&&!e.altKey&&!e.metaKey&&removeEmptyObject()){
            e.preventDefault();e.stopImmediatePropagation();return
        }
        if(!display&&e.key==='Enter'&&f.mode!=='latex'&&!e.defaultPrevented&&!e.isComposing&&e.keyCode!==229&&canEditControl(f)&&!f.readOnly){
            e.preventDefault();e.stopImmediatePropagation();newlineAfterInlineMath(f);return
        }
        if(display&&e.key==='Enter'&&f.mode!=='latex'&&!e.defaultPrevented&&!e.isComposing&&e.keyCode!==229&&!e.ctrlKey&&!e.altKey&&!e.metaKey&&canEditControl(f)&&!f.readOnly&&canBreakDisplayMath(f)){
            e.preventDefault();e.stopImmediatePropagation();f.executeCommand('addRowAfter');return
        }
        if(e.key==='Escape'&&canEditControl(f)){e.preventDefault();e.stopPropagation();leaveMathField(f,'forward',true)}
    },true);
    f.addEventListener('move-out',e=>{if(canEditControl(f)&&leaveMathField(f,e.detail.direction,false))e.preventDefault()});
    // A bare accent command has no operand in MathLive. Insert an explicit
    // placeholder instead, otherwise the first typed character replaces the accent.
    f.addEventListener('beforeinput',e=>{
        if(!e.defaultPrevented&&canEditControl(f)&&['historyUndo','historyRedo'].includes(e.inputType))preserveClipboardViewport(f);
        // MathLive's virtual keyboard sends a commit command rather than a
        // physical keydown. Handle that path as well.
        if(!display&&!e.defaultPrevented&&e.cancelable&&!e.isComposing&&e.inputType==='insertLineBreak'&&canEditControl(f)){
            e.preventDefault();queueMicrotask(()=>{if(f.isConnected) newlineAfterInlineMath(f)});return
        }
        if(display&&!e.defaultPrevented&&e.cancelable&&!e.isComposing&&e.inputType==='insertLineBreak'&&canEditControl(f)&&canBreakDisplayMath(f)&&!f._mathfield?.model?.parentEnvironment?.isMultiline){
            e.preventDefault();queueMicrotask(()=>{if(f.isConnected&&canEditControl(f))f.executeCommand('addRowAfter')});return
        }
        if(e.defaultPrevented||!e.cancelable||!canEditControl(f)||!['deleteContentBackward','deleteContentForward'].includes(e.inputType))return;
        if(e.inputType==='deleteContentBackward'&&emptyObject()&&!f.readOnly){
            e.preventDefault();queueMicrotask(removeEmptyObject);return
        }
        const join=e.inputType==='deleteContentBackward'&&formulaRowJoin(f);
        if(join){
            e.preventDefault();queueMicrotask(()=>{
                if(f.isConnected&&canEditControl(f)&&!f.readOnly&&formulaRowJoin(f)?.array===join.array&&formulaRowJoin(f)?.row===join.row)joinFormulaRow(f,join)
            });return
        }
        const row=emptyFormulaRow(f);if(!row)return;
        e.preventDefault();
        // The native deletion has already recorded its undo state. Wait until
        // MathLive releases its beforeinput notification guard.
        queueMicrotask(()=>{if(f.isConnected&&canEditControl(f)&&emptyFormulaRow(f)===row)f.executeCommand('removeRow')});
    });
    f.addEventListener('beforeinput',e=>{
        if(e.defaultPrevented||!e.cancelable||f.mode!=='math'||!canEditControl(f)||!/^\\(?:bar|overline|vec|hat|widehat|tilde|widetilde|dot|ddot)$/.test(e.data||''))return;
        e.preventDefault();
        const template=e.data+'{#?}';
        // Complete the native command first, outside its notification guard.
        queueMicrotask(()=>{if(f.isConnected&&canEditControl(f))f.insert(template,{format:'latex',insertionMode:'replaceSelection',selectionMode:'placeholder'})});
    });
    f.addEventListener('input',e=>{e.stopPropagation();if(!canEditControl(f))return;f._newFormulaPlaceholder=false;f._texChanged=true;f.dataset.tex=f.value;onInput(f.value)});
    // MathLive consumes its own contextmenu event inside the shadow DOM.
    // Route it through the editor menu before the native handler sees it.
    f.addEventListener('contextmenu',e=>{
        e.preventDefault();e.stopImmediatePropagation();
        const items=simpleContextMenu(e);
        if(touchContextEvent(e)){touchMenuAt=Date.now();showFloatingTools(e,items)}
        else menuAt(e,items)
    },true);
    for(const type of ['copy','cut'])f.addEventListener(type,e=>{
        if(!editorEventContext(e)||!e.clipboardData||type==='cut'&&(!canEditControl(f)||f.selectionIsCollapsed))return;
        const tex=f.selectionIsCollapsed?f.value:f.getValue(f.selection,'latex');
        if(!tex)return;
        // Keep the native MathLive atom/JSON export and paste behavior intact.
        e.clipboardData.setData('application/x-latex',tex);
        localClipboard=formulaClipboardText(tex);localClipboardPreferred=false
    },true);
    return f;
}
// Keep the outer caret on a real prose boundary, never in MathLive's
// nested editing host. Adjacent text offsets also give Chromium a visible
// caret when the field loses focus.
function inlineMathEdge(atom,after){
    const r=document.createRange(),sibling=after?atom.nextSibling:atom.previousSibling;
    if(sibling?.nodeType===Node.TEXT_NODE)r.setStart(sibling,after?0:sibling.length);
    else if(after)r.setStartAfter(atom);else r.setStartBefore(atom);
    r.collapse(true);return r
}
function adjacentInlineMath(area,caret,forward){
    const node=caret.startContainer;
    const inside=(node.nodeType===Node.ELEMENT_NODE?node:node.parentElement)?.closest('.inlineMathAtom');
    let atom=inside;
    if(!atom){
        const atoms=[...area.querySelectorAll('.inlineMathAtom')];if(!forward)atoms.reverse();
        for(const candidate of atoms){
            const edge=document.createRange();edge.selectNode(candidate);edge.collapse(forward);
            const cmp=edge.compareBoundaryPoints(Range.START_TO_START,caret);
            if(forward?cmp<0:cmp>0)continue;
            const gap=document.createRange();
            if(forward){gap.setStart(caret.startContainer,caret.startOffset);gap.setEnd(edge.startContainer,edge.startOffset)}
            else{gap.setStart(edge.startContainer,edge.startOffset);gap.setEnd(caret.startContainer,caret.startOffset)}
            const content=gap.cloneContents();
            if(!content.textContent&&!content.querySelector('br,img,[data-token],.inlineMathAtom')&&
                (node.nodeType===Node.ELEMENT_NODE?node:node.parentElement)?.closest('p,li,h1,h2,h3,h4,h5,h6,blockquote')===candidate.closest('p,li,h1,h2,h3,h4,h5,h6,blockquote'))atom=candidate;
            break
        }
    }
    return atom
}
function enterAdjacentInlineMath(e,area){
    if(e.defaultPrevented||e.isComposing||e.keyCode===229||e.shiftKey||e.ctrlKey||e.altKey||e.metaKey||!canEditControl(area)||!['ArrowLeft','ArrowRight'].includes(e.key)||e.composedPath().some(n=>n.tagName==='MATH-FIELD'))return;
    const s=getSelection();
    if(!s?.rangeCount||!s.isCollapsed||!area.contains(s.focusNode))return;
    const forward=e.key==='ArrowRight',atom=adjacentInlineMath(area,s.getRangeAt(0),forward);
    const field=atom?.querySelector('math-field');
    activateFormulaEditor(field);
    if(!field||field.readOnly||typeof field.lastOffset!=='number')return;
    e.preventDefault();e.stopPropagation();
    focusEditorControl(field,{preventScroll:true});field.position=forward?0:field.lastOffset
}
// MathLive itself must remain editable. The wrapper, not its editor, is
// atomic to the surrounding contenteditable prose.
function inlineMathAtom(field){
    const atom=el('span','inlineMathAtom');atom.contentEditable='false';field.dataset.inline='1';atom.append(field);return atom
}
let activeMathField=null,activeMathPalette=null;
function hideMathPalette(){activeMathPalette?.remove();activeMathPalette=null;activeMathField=null}
function positionMathPalette(){
    const bar=activeMathPalette,field=activeMathField;
    if(!bar||!field?.isConnected||!canEditControl(field)){hideMathPalette();return}
    const v=window.visualViewport,w=v?.width||innerWidth,h=v?.height||innerHeight,x=v?.offsetLeft||0,y=v?.offsetTop||0;
    const r=field.getBoundingClientRect(),mobile=matchMedia('(pointer:coarse), (max-width:760px)').matches;
    bar.style.maxWidth=Math.max(0,w-16)+'px';
    const left=mobile?x+8:Math.max(x+8,Math.min(r.left+r.width/2-bar.offsetWidth/2,x+w-bar.offsetWidth-8));
    const above=r.top-bar.offsetHeight-8;
    const top=mobile?y+56:above>=y+56?above:Math.min(r.bottom+8,y+h-bar.offsetHeight-8);
    bar.style.left=left+'px';bar.style.top=Math.max(y+8,top)+'px'
}
function showMathPalette(field){
    if(activeMathField===field&&activeMathPalette?.isConnected)return;
    hideMathPalette();activeMathField=field;activeMathPalette=mathPanel(field);
    (dialog.open&&dialog.contains(field)?dialog:document.body).append(activeMathPalette);positionMathPalette();scheduleToolbarUpdate()
}
document.addEventListener('focusin',e=>{if(!e.target.closest('math-field,.mathPalette,.ML__keyboard'))hideMathPalette()},true);
document.addEventListener('pointerdown',e=>{if(!e.target.closest('math-field,.mathPalette,.ML__keyboard,#floatingTools,#menu'))hideMathPalette()},true);
document.addEventListener('scroll',positionMathPalette,true);
window.addEventListener('resize',positionMathPalette);
window.visualViewport?.addEventListener('resize',positionMathPalette);
window.visualViewport?.addEventListener('scroll',positionMathPalette);
function leaveMathField(field,direction,selectWhole){
    const area=field.closest('.richText'),card=field.closest('.visualCard');
    const backwards=direction==='backward'||direction==='upward';
    if(area){
        const atom=field.closest('.inlineMathAtom')||field;
        focusEditorControl(area,{preventScroll:true});const r=inlineMathEdge(atom,!backwards);
        const s=getSelection();s.removeAllRanges();s.addRange(r);hideMathPalette();return true
    }
    if(!card)return false;
    if(!selectWhole&&card._leaveDisplayMath)return card._leaveDisplayMath(backwards);
    card._selectWhole?.();hideMathPalette();return true
}
// Enter belongs to the surrounding prose, never to an inline math array.
// Leave the complete atom intact even when the math caret is in its middle.
function newlineAfterInlineMath(field){
    const area=field.closest('.richText');
    if(!area||!canEditControl(area)||!leaveMathField(field,'forward',false))return false;
    // Captions and table cells are single-line fields in the persisted object.
    if(!area.classList.contains('compact'))document.execCommand('insertParagraph');
    return true
}
function toggleMathStyle(field){
    if(!canEditControl(field)||!field.isConnected)return;focusEditorControl(field);
    field.applyStyle({variantStyle:field.queryStyle({variantStyle:'up'})==='all'?'italic':'up'},{operation:'set'});
    if(field.dataset.tex!==field.value)field.dispatchEvent(new Event('input',{bubbles:true}))
}
function mathPanel(field){
    const bar=el('div','mathPalette');
    const style=btn('正/斜',()=>toggleMathStyle(field));
    style.title='切换正体/斜体 (Ctrl+I / ⌘I)';
    style.setAttribute('aria-label','切换正体/斜体');
    style.setAttribute('aria-keyshortcuts','Control+I Meta+I');
    style.addEventListener('pointerdown',e=>e.preventDefault());bar.append(style);
    const symbols=[['分数',String.raw`\frac{#@}{#?}`],['上标','^{#?}'],['下标','_{#?}'],['根号',String.raw`\sqrt{#@}`],['积分',String.raw`\int_{#?}^{#?}`],['求和',String.raw`\sum_{#?}^{#?}`],['矩阵',String.raw`\begin{pmatrix}#?&#?\\#?&#?\end{pmatrix}`],['偏导',String.raw`\partial`],['矢量',String.raw`\vec{#@}`],['α',String.raw`\alpha`],['β',String.raw`\beta`],['ρ',String.raw`\rho`],['μ',String.raw`\mu`],['σ',String.raw`\sigma`],['ω',String.raw`\omega`],['π',String.raw`\pi`],['±',String.raw`\pm`],['≤',String.raw`\le`]];
    const glyphs=['a/b','xⁿ','xᵢ','√','∫','∑','▦','∂','x⃗'];
    for(const [i,[name,value]] of symbols.entries()){const b=btn(glyphs[i]||name,()=>{
        if(!canEditControl(field)||!field.isConnected)return;focusEditorControl(field);
        // The initial square is only a visible insertion point, not an operand.
        if(field.value==='\\square'&&!field.selectionIsCollapsed&&field.getValue(field.selection,'latex')==='\\square'){
            field.insert(value.replaceAll('#@','#?'),{insertionMode:'replaceSelection',selectionMode:'placeholder'})
        }else field.insert(value,{insertionMode:'replaceSelection',selectionMode:'placeholder'});
        field.dispatchEvent(new Event('input',{bubbles:true}))
    });b.title=name;b.setAttribute('aria-label',name);b.addEventListener('pointerdown',e=>e.preventDefault());bar.append(b)}
    if(!mobileMathQuery.matches){const keyboard=btn('数学键盘',()=>{focusEditorControl(field);window.mathVirtualKeyboard?.show()});keyboard.addEventListener('pointerdown',e=>e.preventDefault());bar.append(keyboard)}return bar
}
// A note marker is a selectable reference, not an editable text character.
const noteLabelSelector='.inlineAnnotation,.objectNoteMarker,.freeNoteMarker,.noteWindowHandle';
let selectedNoteId=null;
let textAnnotationRanges=[];
let annotatedMath=new Set();
function mathAtomsInRange(range,area){
    return [...area.querySelectorAll('.inlineMathAtom')].filter(atom=>{
        const bounds=document.createRange();bounds.selectNode(atom);
        return range.compareBoundaryPoints(Range.END_TO_START,bounds)<0&&range.compareBoundaryPoints(Range.START_TO_END,bounds)>0;
    })
}
function syncAnnotationMath(){
    const next=new Set(),selected=new Set();
    for(const {chip,math} of textAnnotationRanges)if(chip.isConnected)for(const atom of math||[]){
        next.add(atom);if(chip.dataset.noteId===selectedNoteId)selected.add(atom)
    }
    for(const atom of annotatedMath)if(!next.has(atom))atom.classList.remove('annotationMathHighlight','annotationMathSelected');
    for(const atom of next){atom.classList.add('annotationMathHighlight');atom.classList.toggle('annotationMathSelected',selected.has(atom))}
    annotatedMath=next
}
function syncNoteSelection(){
    syncAnnotationMath();
    for(const chip of document.querySelectorAll(noteLabelSelector)){
        const selected=!!selectedNoteId&&chip.dataset.noteId===selectedNoteId;
        chip.classList.toggle('selectedNoteLabel',selected);
        chip.setAttribute('aria-pressed',String(selected));
    }
    if(globalThis.CSS?.highlights&&typeof Highlight!=='undefined'){
        const ranges=textAnnotationRanges.filter(x=>x.chip.isConnected&&x.chip.dataset.noteId===selectedNoteId&&x.card._part.kind==='text').map(x=>x.range);
        if(ranges.length){const h=new Highlight(...ranges);h.priority=1;CSS.highlights.set('paper-annotation-selected',h)}
        else CSS.highlights.delete('paper-annotation-selected');
    }
}
function clearNoteLabel(){
    if(!selectedNoteId)return;
    selectedNoteId=null;syncNoteSelection();scheduleToolbarUpdate();
}
function selectNoteLabel(chip){
    if(!chip?.isConnected)return;
    for(const root of document.querySelectorAll('.visualDocument')){root._clearObject?.();root._clearMixed?.()}
    selectedNoteId=chip.dataset.noteId;syncNoteSelection();
    const handle=dialog.open&&dialog._noteId===selectedNoteId&&dialog.querySelector('.noteWindowHandle');
    (handle||chip).focus({preventScroll:true});getSelection()?.removeAllRanges();scheduleToolbarUpdate();
}
function noteLabelMenu(chip){
    const id=chip.dataset.noteId,n=find(id);if(!n)return [];
    const detach=()=>{if(!chip.isConnected||!chip._detachNote||!canEditAnnotation(id,chip))return;clearNoteLabel();if(dialog.open&&dialog._noteId===id&&!chip.matches('.noteWindowHandle'))closeWorkbenchDialog();annotationEdit(()=>{checkpoint(null,id,'annotation');chip._detachNote()})};
    if(!chip._detachNote&&!annotationLocations(n).length)return nodeMenu(n);
    return [['剪切',async()=>{if(chip._detachNote&&canEditAnnotation(id,chip)){await writeEditorClipboard(annotationClipboard(n,true));preserveClipboardViewport(chip);detach()}},!chip._detachNote],['复制',()=>writeEditorClipboard(annotationClipboard(n))],['复制上下文',()=>copyContext({note:id})],
        ['打开批注',()=>chip._openNote?.()],
        ['删除批注',()=>{if(!canEditAnnotation(id,chip))return;clearNoteLabel();if(dialog.open)closeWorkbenchDialog();deleteNode(find(id))},!canEditAnnotation(id,chip)],
        ...(chip.matches('.objectNoteMarker')?[['解除绑定',detach]]:chip.matches('.freeNoteMarker')?[['移除此处标记',detach]]:[])];
}
function setupNoteLabel(chip,id,open,detach,windowHandle=false){
    chip.dataset.noteId=id;chip.tabIndex=0;chip.setAttribute('role','button');chip.setAttribute('aria-pressed','false');
    chip.title=windowHandle?'\u70b9\u51fb\u9009\u4e2d\u6279\u6ce8':'\u6253\u5f00\u5e76\u9009\u4e2d\u6279\u6ce8';
    chip._openNote=()=>{const r=chip.getBoundingClientRect();open({clientX:r.left,clientY:r.bottom});if(!windowHandle){const handle=dialog.querySelector('.noteWindowHandle');if(handle)selectNoteLabel(handle)}};
    chip._detachNote=detach;
    chip.addEventListener('pointerdown',e=>{if(e.button===0&&e.pointerType!=='touch')e.preventDefault()});
    chip.addEventListener('click',e=>{e.stopPropagation();if(windowHandle)selectNoteLabel(chip);else chip._openNote()});
    chip.addEventListener('keydown',e=>{
        if(e.defaultPrevented||e.isComposing||e.ctrlKey||e.metaKey||e.altKey||e.shiftKey)return;
        if(e.key==='Enter'||e.key===' '){e.preventDefault();e.stopPropagation();chip._openNote();return}
        if(e.key==='Escape'){clearNoteLabel();scheduleToolbarUpdate();return}
        if(['Delete','Backspace'].includes(e.key)&&chip.classList.contains('selectedNoteLabel')){e.preventDefault();e.stopPropagation();if(!e.repeat&&canEditAnnotation(id,chip))deleteNode(find(id))}
    });
    context(chip,()=>{selectNoteLabel(chip);return noteLabelMenu(chip)},()=>resolve(id),true);
}
document.addEventListener('pointerdown',e=>{if(!isActionSurface(e.target)&&!e.target.closest('.selectedNoteLabel'))clearNoteLabel()},true);
document.addEventListener('focusin',e=>{if(!isActionSurface(e.target)&&!e.target.closest('.selectedNoteLabel'))clearNoteLabel()},true);
document.addEventListener('click',e=>{if(dialog.open&&(e.target===dialog||e.target===$('dialogBody'))){const handle=dialog.querySelector('.noteWindowHandle');if(handle)selectNoteLabel(handle)}});
function textAnnotationAt(e){
    const area=e.target.closest('.richText');
    return textAnnotationRanges.find(({chip,range})=>chip.isConnected&&area?.contains(range.startContainer)&&[...range.getClientRects()].some(r=>e.clientX>=r.left&&e.clientX<=r.right&&e.clientY>=r.top&&e.clientY<=r.bottom))
}
document.addEventListener('click',e=>{
    if(!guestEditor||e.defaultPrevented||e.button!==0||e.shiftKey||e.ctrlKey||e.metaKey||e.altKey||!e.target.closest('.pane .richText')||e.target.closest('[data-token],math-field,a,img,button'))return;
    if(!getSelection()?.isCollapsed||e.target.closest('.visualDocument')?._mixedRange?.())return;
    const hit=textAnnotationAt(e);
    if(hit){e.preventDefault();hit.chip._openNote?.()}
});
function setAnnotationTokenHidden(chip,hidden){
    if(hidden===!!chip._annotationHidden)return;
    if(hidden){
        chip._annotationHidden={className:chip.className,text:chip.textContent};
        chip.className='hiddenAnnotationToken';chip.textContent='';chip.hidden=true
    }else{
        const state=chip._annotationHidden;delete chip._annotationHidden;
        chip.className=state.className;chip.textContent=state.text;chip.hidden=false
    }
}
function refreshSoftAnnotationTokens(){
    for(const chip of document.querySelectorAll('.visualDocument [data-token]')){
        if(chip.closest('.historicalPane,.reviewGhost,.reviewInlineGhost'))continue;
        const m=/^\[\[([^:]+):([^\]]+)\]\]$/.exec(chip.dataset.token);
        if(!m||['cite','endembed'].includes(m[1]))continue;
        if(!chip.matches('.visualRef,.hiddenAnnotationToken'))continue;
        const hidden=deletedAnnotationTargets.has(m[2]);
        setAnnotationTokenHidden(chip,hidden);
        const card=chip.closest('.part-text');
        if(m[1]==='embed'&&card?._part.raw.trim()===chip.dataset.token)card.hidden=hidden
    }
}
function visualRef(kind,id){
    const chip=el('span','visualRef');chip.contentEditable='false';chip.dataset.token='[['+kind+':'+id+']]';
    if(kind==='cite')chip.classList.add('citationRef');
    if(kind==='endembed'){chip.className='annotationEnd';chip.hidden=true;return chip}
    if(kind==='embed'){const n=find(id);chip.textContent='※';chip.classList.add('inlineAnnotation');chip.setAttribute('aria-label','批注');chip.title='批注不存在';if(n)setupNoteLabel(chip,id,e=>{const current=find(id);if(current)openAnnotationNote(current,chip,e)},()=>{
        const area=chip.closest('.richText');if(!area)return;
        annotationEdit(()=>{const note=find(id);if(note)clearAnnotationPlacement(note);const root=chip.closest('.visualDocument');if(root?._detachRangeAnnotation)root._detachRangeAnnotation(id);else{chip.remove();area.dispatchEvent(new Event('input',{bubbles:true}))}});
    });}
    else {const t=resolve(id),note=db.blocks.find(n=>n.id===id);chip.textContent=kind!=='cite'&&note?blockLabel(note.body):referenceLabel(kind,id);if(note)chip.classList.add('legacyNoteRef');else if(['ref','eqref'].includes(kind)&&texTarget(t)){chip.title=t.title;context(chip,()=>refMenu(t),()=>resolve(id)||t,true);chip.addEventListener('click',e=>{e.stopPropagation();jump(id,e.shiftKey||e.ctrlKey||e.metaKey)})}}
    setAnnotationTokenHidden(chip,kind!=='cite'&&deletedAnnotationTargets.has(id));
    return chip
}
// The browser owns the provisional IME text and selection until compositionend.
// Serialize only committed text, so model updates cannot disturb the native IME.
function bindCommittedTextInput(host,changed){
    let composing=false;
    host.addEventListener('compositionstart',e=>{if(e.target===host)composing=true});
    host.addEventListener('compositionend',e=>{
        if(e.target!==host)return;
        composing=false;
        if(canEditControl(host))changed(null);
    });
    host.addEventListener('input',e=>{
        if(e.target!==host||composing||e.isComposing||!canEditControl(host))return;
        changed(typingEdit(e,host),e.inputType);
    });
}
function emptyProseLine(block){
    return !!block?.matches('p,div')&&!block.textContent.replace(/[\u200b\u00a0]/g,'').trim()&&!block.querySelector('math-field,[data-token],img,.reviewGhost')&&block.querySelectorAll('br').length<=1
}
function placeInProseLine(host,block){
    focusEditorControl(host,{preventScroll:true});const s=getSelection();s.collapse(block,0)
}
function visualRich(raw,changed,compact=false,note=false,cell=false){
    const host=el('div','richText'+(compact?' compact':''));host.contentEditable='true';host.spellcheck=false;host.setAttribute('role','textbox');host.setAttribute('aria-multiline','true');
    host._noteEditor=note;
    if(note)host.dataset.noteEditor=""
    setEditorControlMode(host);
    if(cell)host.classList.add('cellText');
    for(const [p,t] of markdownSlots(host,raw,{},null,cell)){
        if(t.kind==='math'||t.kind==='display'){
            const f=visualMath(t.value,false,()=>changed(),note);p.replaceWith(inlineMathAtom(f));
        }else p.replaceWith(visualRef(t.kind,t.value))
    }
    if(!compact&&raw.includes('\u2003'))formatSymbolRows(host);
    // A standalone <br> is a persistent, editable empty paragraph. Ordinary
    // Markdown paragraph separators still do not create extra blank lines.
    for(const br of [...host.children].filter(n=>n.tagName==='BR')){
        const p=el('p');br.replaceWith(p);p.append(br)
    }
    if(!host.childNodes.length){const p=el('p');p.append(el('br'));host.append(p)}
    // Chromium may place a caret in a different empty paragraph when several
    // identical blank blocks share an editing host. Resolve a plain tap by
    // its actual line box, never by the nearest text node in another block.
    if(!compact){
        let down=null;
        const lineAt=e=>[...host.children].find(block=>{if(!emptyProseLine(block))return false;const r=block.getBoundingClientRect();return e.clientY>=r.top&&e.clientY<r.bottom});
        host.addEventListener('pointerdown',e=>{down=e.button===0?{x:e.clientX,y:e.clientY,line:lineAt(e)}:null});
        const correctBlankCaret=e=>{
            if(!canEditControl(host)||e.defaultPrevented||e.shiftKey||e.ctrlKey||e.metaKey||e.target.closest('math-field,[data-token],button,img,a,.reviewGhost'))return;
            const line=lineAt(e),s=getSelection();
            // A repeated tap on a blank row can be a double click; never let
            // word selection in the neighbouring row win. Do not collapse a
            // deliberate drag selection that started on another line.
            if(!line||!down||down.line!==line||Math.hypot(e.clientX-down.x,e.clientY-down.y)>6)return;
            if(!s?.isCollapsed||!line.contains(s.anchorNode)){e.preventDefault();placeInProseLine(host,line)}
        };
        host.addEventListener('click',correctBlankCaret);host.addEventListener('dblclick',correctBlankCaret)
    }
    // Use the same persistent paragraph operation for soft-keyboard line
    // breaks and Shift+Enter. Compact object labels remain single-line.
    host.addEventListener('beforeinput',e=>{
        if(e.target!==host||e.defaultPrevented||!e.cancelable||e.isComposing||!canEditControl(host)||!['insertLineBreak','insertParagraph'].includes(e.inputType))return;
        if(compact){e.preventDefault();return}
        const s=getSelection(),node=s?.anchorNode;
        let line=node?.nodeType===Node.ELEMENT_NODE?node:node?.parentElement;
        while(line&&line!==host&&line.parentElement!==host)line=line.parentElement;
        if(s?.isCollapsed&&line?.parentElement===host&&emptyProseLine(line)){
            e.preventDefault();const next=el('p');next.append(el('br'));line.after(next);placeInProseLine(host,next);
            host.dispatchEvent(new InputEvent('input',{inputType:'insertParagraph',bubbles:true}));return
        }
        if(e.inputType==='insertLineBreak'){e.preventDefault();document.execCommand('insertParagraph')}
    });
    host.addEventListener('keydown',e=>enterAdjacentInlineMath(e,host));
    bindCommittedTextInput(host,(edit,type)=>{if(!compact&&(host.textContent.includes('\u2003')||host.querySelector('.symbolRow')))formatSymbolRows(host);changed(edit,type)});
    // Avoid pasting untrusted HTML; recognized structured text is handled by the parent.
    host.addEventListener('paste',e=>{if(e.defaultPrevented||e.target.closest('math-field'))return;const items=[...(e.clipboardData?.items||[])];if(items.some(x=>x.type.startsWith('image/')))return;e.preventDefault();document.execCommand('insertText',false,clipboardText(e.clipboardData));changed()});
    return host
}
function richMarkdown(host,fragment=false){
    const cell=host.classList.contains('cellText')&&!fragment;
    function walk(n){
        if(n.nodeType===Node.TEXT_NODE)return (n.textContent||'').replace(/\u00a0/g,' ');
        if(n.nodeType!==Node.ELEMENT_NODE)return '';
        if(n.tagName==='MATH-FIELD')return inlineFormulaSource(n.dataset.tex??(n._texChanged?n.value:n._texOriginal||n.value||''));
        if(n.matches('.historicalMath[data-tex]'))return n.tagName==='DIV'?formulaObjectSource(n.dataset.tex):inlineFormulaSource(n.dataset.tex);
        if(n.matches('.reviewInlineGhost,.historicalAnnotation,.historicalAnnotationEnd'))return '';
        if(n.dataset.token)return n.dataset.token;
        const inner=[...n.childNodes].map(walk).join('');
        if(n.tagName==='BR')return '\n';
        if(['B','STRONG'].includes(n.tagName))return '**'+inner+'**';
        if(['I','EM'].includes(n.tagName))return '*'+inner+'*';
        if(n.tagName==='CODE')return '\x60'+inner+'\x60';
        if(/^H[1-6]$/.test(n.tagName))return '\n'+'#'.repeat(+n.tagName[1])+' '+inner+'\n\n';
        if(n.tagName==='LI')return '- '+inner+'\n';
        if(['P','DIV','UL','OL','BLOCKQUOTE'].includes(n.tagName)){
            if(cell&&n.parentElement===host&&n.matches('p,div')){
                const separator=n.hasAttribute('data-cell-html-break')?'<br>':'\n';
                return (n.previousSibling?separator:'')+(inner==='\n'?'':inner)
            }
            if(!fragment&&!host.classList.contains('compact')&&['P','DIV'].includes(n.tagName)&&n.parentElement===host&&
                !inner.replace(refPattern(),(m,k)=>['embed','endembed'].includes(k)?'':m).trim()){
                // Keep the explicit line break when a blank line carries annotations.
                return inner.trim()+'<br>\n\n'
            }
            return inner+'\n\n'
        }
        if(n.tagName==='IMG'&&assetSource(n).startsWith('/assets/'))return '!['+(n.alt||'图片')+']('+assetSource(n)+')';
        return inner;
    }
    const text=[...host.childNodes].map(walk).join('');
    if(cell)return host.childNodes.length===1&&host.firstChild.nodeName==='BR'?'':text;
    return fragment?text.replace(/^\n+|\n+$/g,''):text.trim()
}
// Clip to a content host and expand endpoints inside rendered atomic objects.
function rangeContent(range,host){
    const bounds=document.createRange();bounds.selectNodeContents(host);
    if(range.compareBoundaryPoints(Range.END_TO_START,bounds)>=0||range.compareBoundaryPoints(Range.START_TO_END,bounds)<=0)return null;
    const r=bounds.cloneRange();
    if(host.contains(range.startContainer))r.setStart(range.startContainer,range.startOffset);
    if(host.contains(range.endContainer))r.setEnd(range.endContainer,range.endOffset);
    const atomic=node=>(node.nodeType===1?node:node.parentElement)?.closest('.inlineMathAtom,.historicalMath[data-tex],[data-token],img');
    const a=atomic(r.startContainer),b=atomic(r.endContainer);
    if(a&&a!==host&&host.contains(a))r.setStartBefore(a);
    if(b&&b!==host&&host.contains(b))r.setEndAfter(b);
    return r.collapsed?null:r
}
function selectionMarkdown(range,host,additionsOnly=false){
    const r=rangeContent(range,host);if(!r)return '';
    const holder=el('div');holder.append(r.cloneContents());
    if(additionsOnly)for(const n of holder.querySelectorAll('.historyRemoved'))n.remove();
    return richMarkdown(holder,true)
}
// The document consists of independent editable paragraphs. Keep native
// line movement within each one, and bridge their visual line boundaries.
let verticalCaretX=null;
function caretBounds(range){
    const r=[...range.getClientRects()].find(r=>r.height>0)||range.getBoundingClientRect();
    if(r.height>0)return r;
    // Chromium reports no glyph box on a blank line or beside an inline atom.
    if(range.collapsed){
        const n=range.startContainer,offset=range.startOffset;
        const adjacent=n.nodeType===Node.ELEMENT_NODE?[n.childNodes[offset-1],n.childNodes[offset]]:[offset===0?n.previousSibling:null,offset===n.length?n.nextSibling:null];
        for(const node of adjacent){
            if(node?.nodeType!==Node.ELEMENT_NODE||!node.matches('br,.inlineMathAtom,[contenteditable=false]'))continue;
            const rect=node.getBoundingClientRect();if(rect.height>0)return rect
        }
    }
    return null
}
// Clipboard operations preserve the reading viewport rather than revealing the resulting caret.
const clipboardViewports=new Map();
function releaseClipboardViewport(scroller,state){
    if(clipboardViewports.get(scroller)!==state)return;
    scroller.style.overflowAnchor=state.anchor;
    clipboardViewports.delete(scroller);
    clearTimeout(state.timer);
}
function preserveClipboardViewport(target){
    const scroller=target?.closest('.blankNoteDialog .visualDocument,dialog,.pane');
    if(!scroller||clipboardViewports.has(scroller))return;
    scroller._restoringReading=false;
    const state={top:scroller.scrollTop,left:scroller.scrollLeft,anchor:scroller.style.overflowAnchor};
    clipboardViewports.set(scroller,state);
    scroller.style.overflowAnchor='none';
    const restore=()=>{
        if(clipboardViewports.get(scroller)!==state)return;
        if(!scroller.isConnected){releaseClipboardViewport(scroller,state);return}
        scroller.scrollTop=state.top;scroller.scrollLeft=state.left;
    };
    state.restore=restore;
    queueMicrotask(restore);
    requestAnimationFrame(()=>{restore();requestAnimationFrame(restore)});
    // Mobile keyboard and MathLive can finish moving the viewport after layout.
    state.timer=setTimeout(()=>{restore();releaseClipboardViewport(scroller,state)},350);
}
for(const type of ['cut','copy','paste'])document.addEventListener(type,e=>{if(editorEventContext(e)&&(type==='copy'||canEditControl(e.target)))preserveClipboardViewport(e.target)},true);
document.addEventListener('beforeinput',e=>{if(['insertFromPaste','deleteByCut'].includes(e.inputType)&&editorEventContext(e)&&canEditControl(e.target))preserveClipboardViewport(e.target)},true);
for(const type of ['pointerdown','keydown','wheel','touchstart','touchmove'])document.addEventListener(type,()=>{
    for(const [scroller,state] of clipboardViewports)releaseClipboardViewport(scroller,state)
},{capture:true,passive:true});
window.visualViewport?.addEventListener('resize',()=>{for(const state of clipboardViewports.values())state.restore()});
// Resize only the visible workspace; do not translate the document or
// automatically reveal a caret as the system keyboard opens/closes.
const keyboardViewport=window.visualViewport,keyboardTouch=matchMedia('(pointer:coarse), (max-width:760px)');
let keyboardFrame=0,keyboardHeight=0;
function updateKeyboardViewport(){
    keyboardFrame=0;
    const v=keyboardViewport;
    if(!v||Math.abs(v.scale-1)>=0.01)return;
    const inset=keyboardTouch.matches?Math.max(0,Math.round(innerHeight-v.height)):0;
    const height=inset?Math.round(Math.min(innerHeight,v.offsetTop+v.height)):0;
    if(height===keyboardHeight)return;
    keyboardHeight=height;
    if(height)document.body.style.setProperty('--editor-viewport-height',height+'px');
    else document.body.style.removeProperty('--editor-viewport-height');
}
function scheduleKeyboardViewport(){
    if(!keyboardFrame)keyboardFrame=requestAnimationFrame(updateKeyboardViewport)
}
function mobileRangeGesture(scope){
    return keyboardTouch.matches&&[...scope.querySelectorAll('.visualDocument')].some(d=>d._isTouchRangeDragging?.()||d._mixedRange?.());
}
function touchRangeDragging(scope=document){
    return keyboardTouch.matches&&[...scope.querySelectorAll('.visualDocument')].some(d=>d._isTouchRangeDragging?.());
}
keyboardViewport?.addEventListener('resize',scheduleKeyboardViewport);
keyboardViewport?.addEventListener('scroll',scheduleKeyboardViewport);
window.addEventListener('resize',scheduleKeyboardViewport);
function proseLineRects(area){
    const rects=[];
    const add=(r)=>{if(r.height>0&&Number.isFinite(r.left))rects.push(r)};
    const walker=document.createTreeWalker(area,NodeFilter.SHOW_TEXT|NodeFilter.SHOW_ELEMENT,{
        acceptNode(n){
            if(n.nodeType===Node.TEXT_NODE)return n.parentElement?.closest('[contenteditable=false],math-field')?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT;
            return n.matches('br,math-field,[contenteditable=false]')?NodeFilter.FILTER_ACCEPT:NodeFilter.FILTER_SKIP
        }
    });
    for(let n=walker.nextNode();n;n=walker.nextNode()){
        if(n.nodeType===Node.TEXT_NODE){if(!n.length)continue;const r=document.createRange();r.selectNodeContents(n);for(const box of r.getClientRects())add(box)}
        else if(!n.parentElement?.closest('[contenteditable=false],math-field')){
            if(n.matches('.citationRef')){const r=document.createRange();r.selectNodeContents(n);for(const box of r.getClientRects())add(box)}
            else add(n.getBoundingClientRect())
        }
    }
    return rects;
}
function proseEdge(area,down){
    const rects=proseLineRects(area);
    if(!rects.length){const r=area.getBoundingClientRect();return {y:r.top+Math.min(r.height/2,14),rects:[r]}}
    const center=r=>(r.top+r.bottom)/2;
    const y=(down?Math.min:Math.max)(...rects.map(center));
    const lh=parseFloat(getComputedStyle(area).lineHeight)||26;
    return {y,rects:rects.filter(r=>Math.abs(center(r)-y)<lh*.55)}
}
function enterDisplayMath(card,backwards){
    const field=card?.querySelector('math-field.displayMath');
    activateFormulaEditor(field);
    if(!field||field.readOnly||card.classList.contains('folded')||typeof field.lastOffset!=='number')return false;
    focusEditorControl(field,{preventScroll:true});field.position=backwards?field.lastOffset:0;
    field.scrollIntoView({block:'nearest',inline:'nearest'});return true
}
function crossParagraphArrow(e){
    if(!canEditControl(e.target))return;
    if(e.key!=='ArrowUp'&&e.key!=='ArrowDown'){verticalCaretX=null;return}
    if(e.defaultPrevented||e.isComposing||e.keyCode===229||e.ctrlKey||e.metaKey||e.altKey||e.shiftKey)return;
    if(e.composedPath().some(n=>n.tagName==='MATH-FIELD'))return;
    const area=e.target.closest?.('.part-text .richText');
    const sel=window.getSelection();
    if(!area||!sel?.rangeCount||!sel.isCollapsed||!area.contains(sel.anchorNode))return;
    const range=sel.getRangeAt(0),caret=caretBounds(range),down=e.key==='ArrowDown';
    if(!caret&&area.textContent.trim())return;
    const lh=parseFloat(getComputedStyle(area).lineHeight)||26;
    const edge=proseEdge(area,!down),cy=caret?(caret.top+caret.bottom)/2:edge.y;
    if(verticalCaretX===null)verticalCaretX=caret?.left??area.getBoundingClientRect().left;
    // A paragraph may wrap over many lines; only leave its outermost line.
    if(Math.abs(cy-edge.y)>lh*.58)return;
    const scope=area.closest('.pane')||area.closest('.blankNoteDialog')||area.closest('.visualDocument');
    if(!scope)return;
    // Display equations are editable lines in the same navigation order as prose.
    // Only cross into them from the outermost visual line of the current paragraph.
    const fields=[...scope.querySelectorAll('.part-text .richText,.part-equation math-field.displayMath')].filter(a=>
        a.getClientRects().length&&!a.closest('[hidden]')&&canEditControl(a));
    const next=fields[fields.indexOf(area)+(down?1:-1)];
    if(!next)return;
    if(next.matches('math-field')){
        if(enterDisplayMath(next.closest('.visualCard'),!down))e.preventDefault();
        return
    }
    e.preventDefault();
    const scrollHost=next.closest('.pane')||next.closest('.blankNoteDialog .visualDocument');
    let dest=proseEdge(next,down);
    if(scrollHost){const r=scrollHost.getBoundingClientRect(),top=Math.max(0,r.top)+8,bottom=Math.min(innerHeight,r.bottom)-8;
        if(dest.y<top)scrollHost.scrollTop+=dest.y-top-lh*.5;
        else if(dest.y>bottom)scrollHost.scrollTop+=dest.y-bottom+lh*.5;
        dest=proseEdge(next,down)
    }
    const distance=r=>Math.max(r.left-verticalCaretX,0,verticalCaretX-r.right);
    const fragment=dest.rects.sort((a,b)=>distance(a)-distance(b))[0];
    const x=Math.max(fragment.left+.5,Math.min(verticalCaretX,Math.max(fragment.left+.5,fragment.right-.5)));
    let target=document.caretRangeFromPoint?.(x,dest.y);
    // When the destination column falls on a formula, choose its nearest
    // prose edge rather than jumping to the beginning/end of the paragraph.
    const atom=document.elementsFromPoint(x,dest.y).map(n=>n.closest('.inlineMathAtom')).find(n=>n&&next.contains(n));
    if(atom){const rect=atom.getBoundingClientRect();target=inlineMathEdge(atom,x>rect.left+rect.width/2)}
    else if(!target||!next.contains(target.startContainer)||((target.startContainer.nodeType===Node.ELEMENT_NODE?target.startContainer:target.startContainer.parentElement)?.closest('[contenteditable=false],math-field'))){
        target=document.createRange();target.selectNodeContents(next);target.collapse(down)
    }else target.collapse(true);
    focusEditorControl(next,{preventScroll:true});sel.removeAllRanges();sel.addRange(target)
}
document.addEventListener('keydown',crossParagraphArrow);
document.addEventListener('pointerdown',()=>{verticalCaretX=null},true);
document.addEventListener('input',()=>{verticalCaretX=null},true);
function pendingImage(file){
    const ext={'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif'}[file.type];
    if(!ext)return null;
    const id=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
    return {file,url:'/assets/upload-'+id+'.'+ext,name:file.name||'图片'}
}
async function visualImageUpload(image,workspace){
    const name=image.url.slice('/assets/'.length);
    try{
        const r=await fetch(appURL('/api/upload'),{method:'POST',headers:{'Content-Type':'application/octet-stream','X-PaperEditer-Asset':name,...documentHeaders(workspace)},body:image.file});
        const result=await r.json();if(!r.ok)throw new Error(result.error||'HTTP '+r.status);
        if(workspace!==currentWorkspace?.id||!db)return;
        if(result.path)(db.assetPaths??={})[name]=result.path;
        if(result.version)refreshNativeImages({...db.assetVersion,[name]:result.version});
        // The URL is stable from insertion onward. Retry only the newly
        // available live image, never its figure or surrounding chapter.
        for(const img of document.querySelectorAll('img[src*="/assets/"]')){
            if(assetSource(img)!==image.url||new URL(img.src,location.href).searchParams.has('history'))continue;
            if(img.complete&&!img.naturalWidth)img.src=nativeImageURL(image.url)
        }
        return true
    }catch(e){showToast(e.message);return false}
}
function visualPick(onSelect){
    const existing=dialog.open,d=existing?$('dialogBody'):showDialog('选择引用对象');
    const container=el('div','visualPicker'),q=el('input'),list=el('div','visualPickList');q.placeholder='搜索标题、公式、编号';
    container.append(q,list,btn('取消',()=>{if(existing)container.remove();else dialog.close()}));d.append(container);
    function draw(){list.replaceChildren();const needle=q.value.toLowerCase();for(const t of [...targets.values()].filter(t=>texTarget(t)&&((t.title||'')+' '+t.id+' '+t.number).toLowerCase().includes(needle)).slice(0,80)){
        list.append(btn((t.kind==='equation'?'式 ':t.kind==='figure'?'图 ':t.kind==='table'?'表 ':'')+(t.number||'')+' '+(t.title||t.id),()=>{onSelect(refToken(t));if(existing)container.remove();else dialog.close()}))
    }}q.addEventListener('input',draw);draw();q.focus()
}
let mouseRangeDragActive=false;
function visualDocument(raw,onUpdate,owner=null,pi=null,progressivePane=null){
    const internal=owner===null||spaceOf(owner)==='blocks',parseParts=internal?noteParts:visualParts;
    let parts=parseParts(raw),focused=null,selection=null;
    if(!parts.length)parts=[{kind:'text',raw:''}];
    const root=el('div','visualDocument'),body=el('div','visualBody');
    if(internal)root.dataset.noteEditor="";
    root.append(body);root._owner=owner;root._internalObjects=internal;
    let selectedPart=parts[0],selectedObject=null,selectedInline=null;
    const value=()=>parts.map(p=>p.raw).filter(x=>x.trim()).join('\n\n')+'\n';
    function syncEmptyBody(){
        const empty=!internal&&parts.length===1&&parts[0].kind==='text'&&!parts[0].raw.trim();
        root.classList.toggle('emptySectionBody',empty);root._emptyBodyChanged?.(empty);
        root.classList.toggle('trailingBlock',!internal&&['figure','equation','table'].includes(parts.at(-1)?.kind))
    }
    root._focusEmptyBody=()=>{
        if(!canEditControl(root)||!root.classList.contains('emptySectionBody'))return;
        placeIn(body.querySelector('.part-text .richText'));remember()
    };
    let lastValue=value(),draftUndo=[],draftRedo=[];
    function flush(edit=null,localText=false){
        const source=value(),starts=new Map(),ends=new Set(),keep=[];
        // Drop dangling/reversed endpoints and collapse empty intervals to points.
        // The persistent raw parts and their hidden DOM nodes must agree.
        const normalized=source.replace(refPattern(),(m,k,id,at)=>{
            if(k==='embed'){starts.set(id,at+m.length);return m}
            if(k!=='endembed')return m;
            const start=starts.get(id),inside=start===undefined?'':source.slice(start,at).replace(refPattern(),(token,kind)=>['embed','endembed'].includes(kind)?'':token);
            const valid=start!==undefined&&!ends.has(id)&&!!inside.trim();
            keep.push(valid);if(valid)ends.add(id);return valid?m:''
        });
        if(normalized!==source){
            let index=0;
            for(const p of parts){
                const card=cards().find(c=>c._part===p),nodes=[...card?.querySelectorAll('.annotationEnd')||[]];
                let local=0;
                p.raw=p.raw.replace(refPattern(),(m,k)=>{
                    if(k!=='endembed')return m;
                    const node=nodes[local++];if(keep[index++])return m;node?.remove();return ''
                });
            }
        }
        const s=value();syncEmptyBody();
        if(s===lastValue)return;
        if(dialog.contains(root)){pushEditHistory(draftUndo,lastValue,edit,60);draftRedo=[]}
        lastValue=s;onUpdate(s,edit,localText)
    }
    root._reloadBody=raw=>{
        parts=parseParts(raw);if(!parts.length)parts=[{kind:'text',raw:''}];
        lastValue=value();selectedPart=parts[0];draw()
    };
    // Restore one changed card without invalidating the mounted chapter,
    // pending render jobs, or the DOM of surrounding paragraphs.
    root._planUndoBody=raw=>{
        const next=parseParts(raw),changed=[];
        if(next.length!==parts.length)return null;
        for(let i=0;i<parts.length;i++){
            const a=parts[i],b=next[i];
            if(a.kind!==b.kind||a.id!==b.id)return null;
            if(a.raw!==b.raw)changed.push(i)
        }
        if(changed.length!==1)return null;
        const i=changed[0],part=parts[i],replacement=next[i];
        if(!['text','equation','figure','table'].includes(part.kind))return null;
        const card=cards().find(c=>c._part===part);
        if(!card&&!chapterPendingParts?.has(part))return null;
        return ()=>{
            if(card){clearMixed();clearObject();focused=null;selection=null;releaseReviewCardRanges([card])}
            // Keep the part identity: a pending draw iterator may already
            // reference it, and unchanged card callbacks still own theirs.
            Object.assign(part,replacement);lastValue=value();selectedPart=part;
            if(card){for(const c of drawCards([part],card))refreshObjectAnnotations(c,false);card.remove();refreshParagraphIndices()}
            syncEmptyBody()
        }
    };
    function draftHistory(redo){
        endTypingUndo();
        if(!requireEditAccess(root))return;
        const from=redo?draftRedo:draftUndo,to=redo?draftUndo:draftRedo;if(!from.length)return;
        const before=value(),top=root.scrollTop,left=root.scrollLeft;
        to.push(before);lastValue=from.pop();const location=undoBodyLocation(before,lastValue);
        const apply=root._planUndoBody(lastValue);
        if(apply)apply();else{parts=parseParts(lastValue);if(!parts.length)parts=[{kind:'text',raw:''}];selectedPart=parts[0];selectedObject=null;draw()}
        onUpdate(lastValue);
        if(root._reviewNoteContext&&liveDiff)refreshReviewProjection();
        root.scrollTop=top;root.scrollLeft=left;
        const {card,measure}=focusUndoCard(root,location);
        root.scrollTop=top;root.scrollLeft=left;
        const rect=measure?.();
        revealUndoRect(root,rect?.height?rect:(card||root).getBoundingClientRect(),!!rect?.height)
    }
    root._draftHistory=draftHistory;
    root._canDraftHistory=redo=>!!(redo?draftRedo:draftUndo).length;
    // A visual document has several independent editing hosts. Keep a logical
    // range across them rather than letting the browser edit their outer DOM.
    let mixed=null,anchorPoint=null,focusPoint=null,dragging=false;
    const cards=()=>[...body.children];
    const point=(node,offset)=>({node,offset});
    const edge=(card,end)=>{const area=card._part.kind==='text'&&card.querySelector('.richText');return area?point(area,end?area.childNodes.length:0):point(body,cards().indexOf(card)+(end?1:0))};
    const collapsed=p=>{const r=document.createRange();r.setStart(p.node,p.offset);r.collapse(true);return r};
    const compare=(a,b)=>collapsed(a).compareBoundaryPoints(Range.START_TO_START,collapsed(b));
    const cardOf=n=>(n.nodeType===1?n:n.parentElement)?.closest('.visualCard');
    function rangeOf(a,b){const r=collapsed(a);if(compare(a,b)<=0)r.setEnd(b.node,b.offset);else r.setStart(b.node,b.offset);return r}
    function selectedPieces(r,serialize=false,allowCaret=false){
        if(!r||r.collapsed&&!allowCaret||!body.contains(r.startContainer)||!body.contains(r.endContainer))return [];
        const first=cardOf(r.startContainer),last=cardOf(r.endContainer);
        const candidates=first&&first===last&&first.parentElement===body?[first]:cards();
        return candidates.flatMap(card=>{
            const bounds=document.createRange();bounds.selectNode(card);
            if(r.compareBoundaryPoints(Range.END_TO_START,bounds)>=0||r.compareBoundaryPoints(Range.START_TO_END,bounds)<=0)return [];
            const p=card._part;
            if(p.kind!=='text')return [serialize?{card,p,raw:card._clipboardRaw?.()||p.raw}:{card,p}];
            const area=card.querySelector('.richText'),whole=document.createRange();whole.selectNodeContents(area);
            const local=whole.cloneRange();
            if(area.contains(r.startContainer))local.setStart(r.startContainer,r.startOffset);
            if(area.contains(r.endContainer))local.setEnd(r.endContainer,r.endOffset);
            if(local.collapsed&&!allowCaret)return [];
            if(!serialize)return [{card,p,local}];
            const before=whole.cloneRange(),after=whole.cloneRange();before.setEnd(local.startContainer,local.startOffset);after.setStart(local.endContainer,local.endOffset);
            const md=x=>{const h=el('div');h.append(x.cloneContents());return richMarkdown(h,true)};
            return [{card,p,local,raw:canEditControl(root)?md(local):selectionMarkdown(local,area),before:md(before),after:md(after)}]
        })
    }
    // Store positions, not the text that happens to occupy them.
    root._rangeAnnotationBinding=r=>{
        const node=find(owner);
        if(internal||!node||spaceOf(owner)!=='thesis'||dialog.open||!root.closest('.pane:not(.historicalPane)'))return null;
        const pieces=selectedPieces(r,false,true).filter(p=>p.local);
        if(!pieces.length)return null;
        const first=pieces[0],last=pieces.at(-1),area=first.card.querySelector('.richText');
        const range=first.local.cloneRange();range.collapse(true);
        const end=last.local.cloneRange();end.collapse(false);
        return {doc:root,area,range,end,owner:node,mode:r.collapsed?'caret':'selection'}
    };
    root._detachRangeAnnotation=id=>{
        for(const p of parts)p.raw=p.raw.replace(refPattern(),(m,k,target)=>target===id&&['embed','endembed'].includes(k)?'':m);
        parts=parts.filter(p=>p.raw.trim());if(!parts.length)parts=[{kind:'text',raw:''}];
        draw();flush()
    };
    const isRangeNote=id=>parts.some(p=>p.raw.includes('[[endembed:'+id+']]'));
    function localRangeHasNoteAnchor(r){
        const card=cardOf(r.startContainer);
        return !r.collapsed&&card&&card===cardOf(r.endContainer)&&[...card.querySelectorAll('.inlineAnnotation,.annotationEnd')].some(n=>r.intersectsNode(n))
    }
    function selectedRangeNotes(r,pieces=selectedPieces(r)){
        if(internal||!pieces.length)return [];
        const selected=new Map(),ids=new Set();
        for(const piece of pieces){
            // Selection painting only needs annotation tokens, not the serialized
            // selection and both unselected fragments of every paragraph.
            let raw=piece.raw;
            if(raw===undefined){
                if(!piece.local)raw=piece.card._clipboardRaw?.()||piece.p.raw;
                else if(piece.card.querySelector('.inlineAnnotation')||piece.local.toString().includes('[[embed:')){
                    const host=el('div');host.append(piece.local.cloneContents());raw=richMarkdown(host,true)
                }else continue;
            }
            for(const m of raw.matchAll(refPattern()))if(m[1]==='embed'&&!isRangeNote(m[2])){
                const note=activeAnnotations().find(n=>n.id===m[2]);if(note)selected.set(note.id,{note,piece});
            }
            if(!piece.local)for(const id of objectIds({body:raw}))ids.add(id);
        }
        if(ids.size)for(const note of activeAnnotations())for(const binding of objectNoteBindings(note))if(ids.has(binding.targetId)&&!selected.has(note.id))selected.set(note.id,{note,binding});
        // Free annotations have no text anchor. Include only markers whose
        // page coordinates lie between the selected range endpoints.
        const page=root.closest('.page'),first=pieces[0],last=pieces.at(-1);
        const markers=pieces.length>1&&page?.parentElement?._readingPane?.id===owner?page.querySelectorAll(':scope > .freeNoteLayer .freeNoteMarker'):[];
        if(markers.length){
            const bounds=(piece,end)=>{if(!piece.local)return piece.card.getBoundingClientRect();const range=piece.local.cloneRange();range.collapse(!end);return caretBounds(range)||piece.card.getBoundingClientRect()};
            const top=bounds(first,false).top,bottom=bounds(last,true).bottom;
            for(const marker of markers){
                const b=marker.getBoundingClientRect(),y=(b.top+b.bottom)/2,note=db.blocks.find(n=>n.id===marker.dataset.noteId);
                if(note&&y>=top&&y<=bottom&&!selected.has(note.id)){
                    const piece=pieces.find(p=>p.card.getBoundingClientRect().bottom>=y)||last;
                    selected.set(note.id,{note,piece,free:true})
                }
            }
        }
        return [...selected.values()]
    }
    function nativeRange(){const s=getSelection();return s?.rangeCount&&body.contains(s.anchorNode)&&body.contains(s.focusNode)?s.getRangeAt(0):null}
    function activeMixed(){
        if(mixed&&!mixed.collapsed&&body.contains(mixed.startContainer)&&body.contains(mixed.endContainer))return mixed;
        const r=nativeRange();return r&&!r.collapsed&&(cardOf(r.startContainer)!==cardOf(r.endContainer)||localRangeHasNoteAnchor(r))?r:null
    }
    root._mixedRange=activeMixed;
    // A native same-paragraph range can cover an atomic MathLive wrapper.
    // The browser's plain-text clipboard cannot serialize that formula.
    function clipboardRange(){
        const r=activeMixed();if(r)return r;
        const local=nativeRange(),area=localRangeArea(local);
        return local&&!local.collapsed&&area?.closest('.part-text')&&(mathAtomsInRange(local,area).some(atom=>!atom.contains(local.startContainer)||!atom.contains(local.endContainer))||[...area.querySelectorAll('.reviewInlineGhost,.noteFile')].some(atom=>local.intersectsNode(atom)))?local:null
    }
    // Read-only native Copy events may be targeted at BODY, not this root.
    // Resolve the content from the actual range, independently of focus.
    root._readSelectionRange=()=>{
        const r=activeMixed()||nativeRange()||(getSelection()?.rangeCount?getSelection().getRangeAt(0):null);
        return r&&!r.collapsed&&root.contains(r.startContainer)&&root.contains(r.endContainer)?r:null
    };
    root._readSelectionClipboard=(r=root._readSelectionRange())=>{
        if(!r)return null;
        const area=localRangeArea(r);
        if(area&&area.closest('.part-text')===null)return objectTransferClipboard(selectionMarkdown(r,area));
        const local=rangeContent(r,body);
        if(!local)return null;
        return mixedClipboard(local,false)
    };
    const handles=[el('span','rangeHandle rangeStart'),el('span','rangeHandle rangeEnd')];
    for(const h of handles){h.hidden=true;root.append(h);h.setAttribute('aria-hidden','true')}
    // A logical range spans separate editing hosts. Give the soft keyboard an
    // input target without creating a native selection in the document.
    const rangeInput=el('textarea','rangeInput');rangeInput.hidden=true;rangeInput.tabIndex=-1;systemKeyboardPolicy(rangeInput);rangeInput.setAttribute('aria-label','Selection input');root.append(rangeInput);
    let rangeComposing=false;
    function releaseRangeInput(){if(rangeInput.hidden)return;rangeComposing=false;rangeInput.value='';if(document.activeElement===rangeInput)rangeInput.blur();rangeInput.hidden=true}
    function focusRangeInput(){
        if(!canEditControl(root)||!root.isConnected||!(activeMixed()||objectTarget()))return;
        if(document.activeElement===rangeInput&&rangeInput.value==='\u200b'&&rangeInput.selectionStart===0&&rangeInput.selectionEnd===1)return;
        rangeInput.hidden=false;prepareSystemKeyboardTarget(rangeInput);rangeInput.value='\u200b';rangeInput.focus({preventScroll:true});rangeInput.select()
    }
    root._focusMixedForEdit=()=>{
        const r=activeMixed();if(!r||!canEditControl(root))return;
        if(!mixed){
            const s=getSelection();
            setRange(point(s.anchorNode,s.anchorOffset),point(s.focusNode,s.focusOffset))
        }else if(!mobileKeyboardRequested||document.activeElement!==rangeInput)root.focus({preventScroll:true});
        if(keyboardTouch.matches&&mobileKeyboardRequested)focusRangeInput()
    };
    function commitRangeInput(){
        const r=activeMixed(),text=rangeInput.value.replace(/\u200b/g,'');
        if(r&&canEditControl(root)&&text)replaceMixed(r,text)
    }
    rangeInput.addEventListener('compositionstart',()=>{rangeComposing=true});
    rangeInput.addEventListener('compositionend',()=>{rangeComposing=false;commitRangeInput()});
    rangeInput.addEventListener('input',e=>{if(!rangeComposing&&!e.isComposing)commitRangeInput()});
    const caretHandle=el('span','rangeHandle caretHandle');caretHandle.hidden=true;caretHandle.setAttribute('aria-hidden','true');root.append(caretHandle);
    let caretDragging=false;
    // Non-editable prose cannot display a native insertion caret on touch
    // browsers. Paint one from the collapsed DOM range without making the
    // text host editable or focusing an input (which would open the IME).
    const readingCaret=el('span','readingCaret');readingCaret.hidden=true;readingCaret.setAttribute('aria-hidden','true');root.append(readingCaret);
    let readingCaretActive=false;
    function clearReadingCaret(){readingCaretActive=false;readingCaret.hidden=true}
    function syncReadingCaret(r){
        readingCaret.hidden=true;
        if(!readingCaretActive||canEditControl(root)||dialog.open||!r?.collapsed){clearReadingCaret();return}
        const node=r.startContainer,area=(node.nodeType===1?node:node.parentElement)?.closest('.part-text .richText');
        if(!area||!body.contains(area)){clearReadingCaret();return}
        const b=caretBounds(r),pane=root.closest('.pane'),clip=pane?.getBoundingClientRect();
        if(!b||!clip||b.bottom<=clip.top||b.top>=clip.bottom||b.left<clip.left||b.left>clip.right)return;
        readingCaret.style.left=b.left+'px';readingCaret.style.top=b.top+'px';readingCaret.style.height=b.height+'px';readingCaret.hidden=false
    }
    function proseCaretArea(r){
        if(!r?.collapsed)return null;
        const n=r.startContainer,element=n.nodeType===1?n:n.parentElement,area=element?.closest('.part-text .richText');
        return area&&body.contains(area)&&!element.closest('math-field,[data-token],.inlineMathAtom')?area:null
    }
    function syncCaretHandle(r){
        const area=proseCaretArea(r),editable=area?.isContentEditable;
        const visible=matchMedia('(pointer:coarse)').matches&&area&&(!dialog.open||dialog.contains(root))&&(editable?document.activeElement===area:readingCaretActive);
        if(!visible){if(!caretDragging)caretHandle.hidden=true;return}
        const b=caretBounds(r),pane=root.closest('.pane'),clip=(dialog.contains(root)?root:pane||root).getBoundingClientRect();
        const top=Math.max(0,clip.top,pane?.querySelector(':scope > .toolbar')?.getBoundingClientRect().bottom||0),bottom=Math.min(innerHeight,clip.bottom);
        if(!b||b.bottom<=top||b.bottom>=bottom||b.left<Math.max(0,clip.left)||b.left>Math.min(innerWidth,clip.right)){
            if(!caretDragging)caretHandle.hidden=true;return
        }
        caretHandle.style.left=b.left+'px';caretHandle.style.top=b.bottom+'px';caretHandle.hidden=false
    }
    let ownsHighlight=false;
    let touchTap=null,proseTouch=null,touchLongPressTimer=0,rangeTouchRelease=false,objectTouchRelease=false;
    const proseTouchTarget=target=>!!target.closest('.part-text .richText')&&!target.closest('math-field,.inlineMathAtom,[data-token],img,a,button,input,textarea,select,.resizeImage,.rangeHandle');
    root._isProseTouchTarget=proseTouchTarget;
    root._isTouchRangeDragging=()=>!!proseTouch?.word||dragging&&!!activeMixed();
    function clearHighlight(){if(ownsHighlight&&window.CSS?.highlights){CSS.highlights.delete('paper-range');ownsHighlight=false}}
    let highlightedNotes=[];
    function clearRangeNotes(){for(const chip of highlightedNotes)chip.classList.remove('rangeNoteSelected');highlightedNotes=[]}
    let highlightedMath=new Set();
    function syncRangeMath(r,pieces=selectedPieces(r)){
        const next=new Set();
        if(r&&!r.collapsed)for(const {card} of pieces)for(const atom of card.querySelectorAll('.inlineMathAtom')){
            if(atom.closest('.visualDocument')!==root||atom.closest('.visualCard.rangeSelected'))continue;
            // The outer prose range selects the atom, not MathLive's internal selection.
            if(atom.contains(r.startContainer)&&atom.contains(r.endContainer))continue;
            const bounds=document.createRange();bounds.selectNode(atom);
            if(r.compareBoundaryPoints(Range.END_TO_START,bounds)<0&&r.compareBoundaryPoints(Range.START_TO_END,bounds)>0)next.add(atom)
        }
        for(const atom of highlightedMath)if(!next.has(atom))atom.classList.remove('rangeMathSelected');
        for(const atom of next)if(!highlightedMath.has(atom))atom.classList.add('rangeMathSelected');
        highlightedMath=next
    }
    function clearMixed(keepInput=false){if(activeMixedDocument===root)activeMixedDocument=null;mixed=null;anchorPoint=focusPoint=null;if(!keepInput)releaseRangeInput();clearReadingCaret();caretHandle.hidden=true;for(const c of cards())c.classList.remove('rangeSelected');for(const h of handles)h.hidden=true;clearRangeNotes();syncRangeMath(null);clearHighlight()}
    root._clearMixed=clearMixed;
    function syncRange(){
        const cross=mixed&&!mixed.collapsed&&body.contains(mixed.startContainer)&&body.contains(mixed.endContainer)?mixed:null,r=cross||nativeRange(),pieces=selectedPieces(r);
        if(!rangeInput.hidden&&(!canEditControl(root)||!cross&&!objectTarget()))releaseRangeInput();
        syncReadingCaret(r);
        syncCaretHandle(r);
        const selectedCards=new Set(cross?pieces.filter(x=>!x.local).map(x=>x.card):[]);
        for(const c of body.querySelectorAll(':scope > .rangeSelected'))if(!selectedCards.has(c))c.classList.remove('rangeSelected');
        for(const c of selectedCards)c.classList.add('rangeSelected');
        syncRangeMath(r,pieces);
        clearRangeNotes();
        const ids=new Set(cross?selectedRangeNotes(cross,pieces).map(x=>x.note.id):[]);
        if(cross){highlightedNotes=[...(root.closest('.page')||root).querySelectorAll(noteLabelSelector)].filter(chip=>ids.has(chip.dataset.noteId));for(const chip of highlightedNotes)chip.classList.add('rangeNoteSelected')}
        if(cross&&window.CSS?.highlights&&window.Highlight){CSS.highlights.set('paper-range',new Highlight(...pieces.map(x=>x.local).filter(Boolean)));ownsHighlight=true}else clearHighlight();
        if(!cross||!window.CSS?.highlights||!window.Highlight||!matchMedia('(pointer:coarse)').matches||!r||r.collapsed||!pieces.length){for(const h of handles)h.hidden=true;return}
        for(let i=0;i<2;i++){
            const piece=i?pieces.at(-1):pieces[0],rr=piece.local?.cloneRange();if(rr)rr.collapse(!i);
            const b=rr?caretBounds(rr):piece.card.getBoundingClientRect(),h=handles[i];
            if(!b){h.hidden=true;continue}const x=rr?b.left:i?b.right:b.left,y=rr?b.bottom:i?b.bottom:b.top;
            h.hidden=x<0||x>innerWidth||y<0||y>innerHeight;h.style.left=Math.max(9,Math.min(innerWidth-9,x))+'px';h.style.top=y+'px'
        }
        // A hidden keyboard proxy is not the selection endpoint. Keep it
        // in the visible viewport even when either endpoint is off screen.
        const v=window.visualViewport;
        rangeInput.style.left=((v?.offsetLeft||0)+(v?.width||innerWidth)/2)+'px';
        rangeInput.style.top=((v?.offsetTop||0)+Math.min(80,(v?.height||innerHeight)/4))+'px';
    }
    root._syncRange=syncRange;
    root._syncScrollRange=()=>{if(mixed||readingCaretActive||!caretHandle.hidden||handles.some(h=>!h.hidden))syncRange()};
    root._syncNativeRange=()=>{
        // Logical ranges are painted directly by setRange; removing the native
        // selection must not repeat that entire pass in selectionchange.
        if(mixed&&!mixed.collapsed&&body.contains(mixed.startContainer)&&body.contains(mixed.endContainer))return;
        if(nativeRange()||mixed||ownsHighlight||highlightedMath.size||highlightedNotes.length||readingCaretActive||!caretHandle.hidden)syncRange()
    };
    function setRange(a,b){
        if(dragging&&mixed&&anchorPoint?.node===a.node&&anchorPoint.offset===a.offset&&focusPoint?.node===b.node&&focusPoint.offset===b.offset)return;
        anchorPoint=a;focusPoint=b;const r=rangeOf(a,b);if(selectedObject||selectedInline)clearObject();mixed=r;activeMixedDocument=root;
        const s=getSelection(),active=document.activeElement;
        // Do not dismiss the mobile IME by moving focus to the non-editable
        // root every time a selection handle changes its endpoint.
        if(active!==root&&!(keyboardTouch.matches&&dragging&&root.contains(active)&&(active===rangeInput||active.isContentEditable)))root.focus({preventScroll:true});
        // The logical range and CSS highlight are authoritative. Keeping a
        // native selection across independent hosts makes mobile Chromium
        // intercept the next toolbar tap to dismiss its native selection UI.
        if(window.CSS?.highlights&&window.Highlight){if(s.rangeCount)s.removeAllRanges()}
        else try{s.setBaseAndExtent(a.node,a.offset,b.node,b.offset)}catch{}
        syncRange();scheduleToolbarUpdate()
    }
    // Keyboard extension within a single editing host keeps a native range.
    // This also restores a real caret when reversing a cross-object range.
    function setKeyboardRange(a,b){
        const card=cardOf(b.node),area=card?.querySelector('.part-text .richText');
        if(area&&area.contains(a.node)&&area.contains(b.node)&&!localRangeHasNoteAnchor(rangeOf(a,b))){
            clearMixed();clearObject();if(canEditControl(root))focusEditorControl(area,{preventScroll:true});
            getSelection().setBaseAndExtent(a.node,a.offset,b.node,b.offset);
            syncRange();scheduleToolbarUpdate()
        }else setRange(a,b)
    }
    function pointAt(x,y,fixed){
        const hits=document.elementsFromPoint(x,y);
        let card=hits.map(n=>n.closest('.visualCard')).find(c=>c?.parentElement===body);
        if(!card||card.parentElement!==body)card=cards().filter(c=>c.getClientRects().length).sort((a,b)=>{const d=c=>{const r=c.getBoundingClientRect();return Math.max(r.top-y,y-r.bottom,0)};return d(a)-d(b)})[0];
        if(!card)return null;
        if(card._part.kind!=='text')return edge(card,compare(fixed,edge(card,false))<=0);
        const atom=hits.map(n=>n.closest('.inlineMathAtom')||n.closest('.inlineAnnotation,math-field,[data-token]')).find(n=>n&&card.contains(n));
        if(atom){const r=document.createRange();r.selectNode(atom);return compare(fixed,point(r.startContainer,r.startOffset))<=0?point(r.endContainer,r.endOffset):point(r.startContainer,r.startOffset)}
        const area=card.querySelector('.richText'),r=document.caretRangeFromPoint?.(x,y);
        if(r&&area.contains(r.startContainer)&&!(r.startContainer.nodeType===1?r.startContainer:r.startContainer.parentElement)?.closest('math-field,[data-token]'))return point(r.startContainer,r.startOffset);
        const rect=area.getBoundingClientRect();return edge(card,y>rect.top+rect.height/2||x>rect.right)
    }
    function selectionAnchor(){const s=getSelection();return anchorPoint||(s?.anchorNode&&body.contains(s.anchorNode)?point(s.anchorNode,s.anchorOffset):null)}
    // Each paragraph is a separate editing host. Let Chromium handle a local
    // mouse selection until the pointer leaves that host, then extend the
    // same anchor using the logical document range (including atomic cards).
    let suppressDragClick=false;
    function beginMouseRange(e){
        if(e.pointerType!=='mouse'||e.detail>1||e.target.closest('.subfigureCaption:has(.subfigureCaptionInput:not([readonly]))'))return;
        const area=e.target.closest('.part-text .richText'),startCard=e.target.closest('.visualCard');
        if(!startCard||startCard.parentElement!==body)return;
        const chip=e.target.closest('.inlineAnnotation');
        const atomic=chip||(!area&&startCard._part.kind!=='text'&&!e.target.closest('math-field,input,textarea,select,img,.resizeHandle,.visualHandle,button:not(.objectNoteMarker),a,.richText')?startCard:null);
        if(!atomic&&(!area||e.target.closest('math-field,[data-token],img,a,button,input,textarea,.resizeHandle')))return;
        const hit=atomic?null:document.caretRangeFromPoint?.(e.clientX,e.clientY);
        if(!atomic&&(!hit||!area.contains(hit.startContainer)))return;
        const bounds=atomic?document.createRange():null;if(bounds)bounds.selectNode(atomic);
        const lo=bounds?point(bounds.startContainer,bounds.startOffset):point(hit.startContainer,hit.startOffset),hi=bounds?point(bounds.endContainer,bounds.endOffset):lo;
        let a=lo;const start={x:e.clientX,y:e.clientY};
        const scroller=root.closest('.blankNoteDialog .visualDocument,.pane')||root;
        let crossed=false,latest=start,frame=0,pending=false;
        function update(){
            if(!root.isConnected||!root.contains(a.node))return;
            const rect=scroller.getBoundingClientRect(),x=Math.max(0,Math.min(innerWidth-1,Math.max(rect.left,Math.min(rect.right-1,latest.x)))),y=Math.max(0,Math.min(innerHeight-1,Math.max(rect.top,Math.min(rect.bottom-1,latest.y))));
            const b=pointAt(x,y,a);if(!b)return;
            const sameCard=!atomic&&cardOf(b.node)===startCard;
            const includesNote=sameCard&&localRangeHasNoteAnchor(rangeOf(a,b));
            if(!crossed&&sameCard&&!includesNote)return;
            if(atomic){a=compare(b,lo)<0?hi:lo;if(compare(b,a)===0)return}
            crossed=true;dragging=true;
            if(sameCard&&!includesNote){
                // Returning to the original paragraph restores native editing.
                clearMixed();if(canEditControl(root))focusEditorControl(area,{preventScroll:true});
                getSelection().setBaseAndExtent(a.node,a.offset,b.node,b.offset);
                syncRange();scheduleToolbarUpdate();
            }else setRange(a,b)
        }
        function scroll(){
            frame=0;if(!root.isConnected||!root.contains(a.node)){finish();return}
            const r=scroller.getBoundingClientRect(),top=Math.max(r.top,0),bottom=Math.min(r.bottom,innerHeight),margin=28;
            const delta=latest.y<top+margin?-Math.min(22,(top+margin-latest.y)/3):latest.y>bottom-margin?Math.min(22,(latest.y-bottom+margin)/3):0;
            let scrolled=false;if(delta){const before=scroller.scrollTop;scroller.scrollTop+=delta;scrolled=before!==scroller.scrollTop}
            if(pending||scrolled){pending=false;update()}
            if(crossed)frame=requestAnimationFrame(scroll)
        }
        function move(ev){
            if(!(ev.buttons&1)||!root.isConnected||!root.contains(a.node)){finish();return}
            latest={x:ev.clientX,y:ev.clientY};
            if(!crossed&&Math.hypot(latest.x-start.x,latest.y-start.y)<4)return;
            mouseRangeDragActive=true;
            if(crossed)pending=true;else update();
            if(crossed){ev.preventDefault();if(!frame)frame=requestAnimationFrame(scroll)}
        }
        function finish(ev){
            if(ev?.type==='mouseup'&&crossed){latest={x:ev.clientX,y:ev.clientY};update();ev.preventDefault();suppressDragClick=true}
            dragging=false;cancelAnimationFrame(frame);
            if(mouseRangeDragActive){mouseRangeDragActive=false;scheduleToolbarUpdate();syncReviewCaretFromSelection()}
            document.removeEventListener('mousemove',move,true);document.removeEventListener('mouseup',finish,true);window.removeEventListener('blur',finish);
        }
        document.addEventListener('mousemove',move,true);document.addEventListener('mouseup',finish,true);window.addEventListener('blur',finish);
    }
    root.addEventListener('pointerdown',e=>{
        if(e.target.closest('.rangeHandle'))return;
        const tableCard=e.target.closest('.visualCard');
        if(!isActionSurface(e.target)&&!(e.pointerType==='touch'&&canEditControl(root)&&e.target.closest('.academicTableFrame')&&!e.target.closest('button,input,.tableResize,.visualRef')))activateAcademicTable(canEditControl(root)?tableCard:null);
        if(canEditControl(root)&&e.target.closest('.academicTableFrame,.academicTableTools,.newTablePicker')){clearMixed();clearObject();selectedPart=tableCard?._part||selectedPart;return}
        suppressDragClick=false;
        const touchProse=proseTouchTarget(e.target);
        if(e.pointerType==='touch'&&e.isPrimary&&e.button===0&&!isActionSurface(e.target)&&!e.target.closest('.resizeHandle,.noteResizeHandle')){
            const card=e.target.closest('.visualCard'),atom=e.target.closest('.inlineMathAtom,.richText img');
            const object=!canEditControl(root)&&card?.parentElement===body&&!e.target.closest('button,input,textarea,select,a,[data-token],.objectNoteMarkers,.freeNoteMarker,.resizeImage')?(atom||(card._part.kind!=='text'?card:null)):null;
            const t=touchTap={id:e.pointerId,x:e.clientX,y:e.clientY,time:Date.now(),moved:false,prose:touchProse,object};
            clearTimeout(touchLongPressTimer);touchLongPressTimer=setTimeout(()=>{
                if(touchTap!==t||t.moved)return;
                t.longPress=true;if(t.prose&&proseTouch===t)prepareTouchRange(t)
            },450);
            if(object&&e.target.closest('math-field')){e.preventDefault();e.stopImmediatePropagation();return}
        }
        if(e.button===0&&e.shiftKey){
            let a=selectionAnchor();
            if(!a&&selectedObject){const c=cards().find(c=>c._part===selectedObject);if(c)a=edge(c,e.clientY<c.getBoundingClientRect().top)}
            const b=a&&pointAt(e.clientX,e.clientY,a);
            if(a&&b&&(mixed||cardOf(a.node)!==cardOf(b.node)||localRangeHasNoteAnchor(rangeOf(a,b)))){e.preventDefault();e.stopImmediatePropagation();setRange(a,b);return}
        }
        if(e.button===0&&e.pointerType!=='touch'){clearMixed();if(!e.shiftKey&&!e.ctrlKey&&!e.metaKey&&!e.altKey)beginMouseRange(e)}
    },true);
    root.addEventListener('pointermove',e=>{if(touchTap?.id===e.pointerId&&Math.hypot(e.clientX-touchTap.x,e.clientY-touchTap.y)>10&&!touchTap.word){touchTap.moved=true;clearTimeout(touchLongPressTimer)}},true);
    root.addEventListener('pointerup',e=>{const t=touchTap;if(!t||e.pointerId!==t.id||!e.isPrimary)return;clearTimeout(touchLongPressTimer);touchTap=null;if(!t.moved&&!t.longPress&&Date.now()-t.time<550){clearMixed(!!objectTarget());if(t.object?.isConnected&&!canEditControl(root)){clearTimeout(longTimer);e.preventDefault();e.stopImmediatePropagation();suppressDragClick=true;objectTouchRelease=true;clearNoteLabel();if(t.object.matches('.visualCard'))t.object._selectWhole();else selectInlineObject(t.object);scheduleToolbarUpdate()}}},true);
    root.addEventListener('touchstart',e=>{
        rangeTouchRelease=objectTouchRelease=false;
        if(e.touches.length!==1){finishProseTouch();return}
        if(touchTap?.prose){proseTouch=touchTap;proseTouch.identifier=e.changedTouches[0].identifier}
    },{capture:true,passive:true});
    // Touch events own the claimed prose gesture. Before the hold threshold,
    // leave scrolling to Chromium; afterwards cancel its scroll default.
    root.addEventListener('touchmove',e=>{
        const t=proseTouch,touch=t&&[...e.changedTouches].find(x=>x.identifier===t.identifier);
        if(!touch)return;
        if(!t.word){if(Math.hypot(touch.clientX-t.x,touch.clientY-t.y)>10){t.moved=true;clearTimeout(touchLongPressTimer)}return}
        e.preventDefault();e.stopPropagation();
        if(!t.latest&&Math.hypot(touch.clientX-t.x,touch.clientY-t.y)<=10)return;
        t.latest={x:touch.clientX,y:touch.clientY};updateProseTouch(t);
        if(!t.frame)t.frame=requestAnimationFrame(()=>scrollProseTouch(t))
    },{capture:true,passive:false});
    root.addEventListener('touchend',e=>{
        if(proseTouch&&[...e.changedTouches].some(x=>x.identifier===proseTouch.identifier)){
            const claimed=!!proseTouch.word;finishProseTouch();
            if(claimed){e.preventDefault();suppressDragClick=true;if(canEditControl(root)&&mobileKeyboardRequested)focusRangeInput();return}
        }
        if(objectTouchRelease){objectTouchRelease=false;e.preventDefault();e.stopImmediatePropagation();return}
        if(!rangeTouchRelease)return;rangeTouchRelease=false;
        // Prevent the compatibility click from focusing the original paragraph
        // after releasing the logical range. Keyboard visibility is independent.
        e.preventDefault();suppressDragClick=true;if(canEditControl(root)&&mobileKeyboardRequested)focusRangeInput()
    },{capture:true,passive:false});
    root.addEventListener('touchcancel',()=>finishProseTouch(),true);
    const cancelTouchPointer=e=>{if(touchTap?.id===e.pointerId){if(!touchTap.word)touchTap.moved=true;touchTap=null;clearTimeout(touchLongPressTimer)}};
    root.addEventListener('pointercancel',cancelTouchPointer,true);
    root.addEventListener('lostpointercapture',cancelTouchPointer,true);
    root.addEventListener('selectstart',e=>{if(proseTouch?.longPress&&!proseTouch.moved&&window.CSS?.highlights&&window.Highlight&&e.cancelable)e.preventDefault()},true);
    root.addEventListener('click',e=>{if(suppressDragClick||(e.shiftKey&&activeMixed())){suppressDragClick=false;e.preventDefault();e.stopImmediatePropagation()}},true);
    caretHandle.addEventListener('click',e=>{e.preventDefault();e.stopPropagation()});
    caretHandle.addEventListener('contextmenu',e=>{e.preventDefault();e.stopPropagation()});
    caretHandle.addEventListener('touchstart',e=>e.preventDefault(),{passive:false});
    caretHandle.addEventListener('touchend',e=>{
        e.preventDefault();const r=nativeRange()?.cloneRange(),area=proseCaretArea(r);
        if(area&&canEditControl(area)){focusEditorControl(area,{preventScroll:true});const s=getSelection();s.removeAllRanges();s.addRange(r);remember();syncRange()}
    },{passive:false});
    caretHandle.addEventListener('pointerdown',e=>{
        const initial=nativeRange(),area=proseCaretArea(initial),bounds=initial&&caretBounds(initial);
        if(e.button!==0||!area||!bounds)return;
        e.preventDefault();e.stopPropagation();caretDragging=true;dragging=true;$('menu').hidden=true;clearNoteLabel();
        caretHandle.setPointerCapture(e.pointerId);
        const dx=bounds.left-e.clientX,dy=(bounds.top+bounds.bottom)/2-e.clientY;
        const scroller=root.closest('.blankNoteDialog .visualDocument,.pane')||root;
        let latest=null,frame=0;
        function update(){
            if(!latest||!root.isConnected)return;
            const rect=scroller.getBoundingClientRect(),top=Math.max(0,rect.top,scroller.querySelector(':scope > .toolbar')?.getBoundingClientRect().bottom||0),bottom=Math.min(innerHeight,rect.bottom);
            const x=Math.max(0,rect.left,Math.min(innerWidth-1,rect.right-1,latest.x+dx)),y=Math.max(top+1,Math.min(bottom-1,latest.y+dy));
            const r=document.caretRangeFromPoint?.(x,y),target=proseCaretArea(r);
            if(!target)return;
            if(canEditControl(target)){if(document.activeElement!==target)focusEditorControl(target,{preventScroll:true});focused=target;selectedPart=target.closest('.visualCard')?._part||selectedPart}
            else readingCaretActive=true;
            const s=getSelection();s.removeAllRanges();s.addRange(r);remember();syncRange();scheduleToolbarUpdate()
        }
        function scroll(){
            frame=0;if(!caretDragging||!latest||!root.isConnected)return;
            const rect=scroller.getBoundingClientRect(),top=Math.max(0,rect.top),bottom=Math.min(innerHeight,rect.bottom),y=latest.y+dy,margin=32;
            const delta=y<top+margin?-Math.min(20,(top+margin-y)/3):y>bottom-margin?Math.min(20,(y-bottom+margin)/3):0;
            if(delta){const before=scroller.scrollTop;scroller.scrollTop+=delta;if(before!==scroller.scrollTop)update()}
            frame=requestAnimationFrame(scroll)
        }
        const move=ev=>{if(ev.pointerId!==e.pointerId)return;latest={x:ev.clientX,y:ev.clientY};update();if(!frame)frame=requestAnimationFrame(scroll)};
        const end=ev=>{if(ev.pointerId!==e.pointerId)return;if(ev.type==='pointerup'&&latest){latest={x:ev.clientX,y:ev.clientY};update()}caretDragging=false;dragging=false;cancelAnimationFrame(frame);for(const type of ['pointerup','pointercancel','lostpointercapture'])caretHandle.removeEventListener(type,end);caretHandle.removeEventListener('pointermove',move);syncRange()};
        caretHandle.addEventListener('pointermove',move);for(const type of ['pointerup','pointercancel','lostpointercapture'])caretHandle.addEventListener(type,end)
    });
    root.addEventListener('click',e=>{
        if(canEditControl(root)||!touchContextEvent(e)||e.target.closest('math-field,[data-token],img,a,button,.rangeHandle'))return;
        const area=e.target.closest('.part-text .richText');
        if(!area||!body.contains(area)||!root.closest('.pane:not(.historicalPane)'))return;
        const r=document.caretRangeFromPoint?.(e.clientX,e.clientY);
        if(!r||!area.contains(r.startContainer)||r.startContainer.parentElement?.closest('math-field,[data-token]'))return;
        e.preventDefault();clearMixed();clearObject();clearNoteLabel();
        const s=getSelection();r.collapse(true);s.removeAllRanges();s.addRange(r);
        const hit=textAnnotationAt(e);if(hit){hit.chip._openNote?.();return}
        readingCaretActive=true;syncRange();scheduleToolbarUpdate()
    },true);
    for(let i=0;i<2;i++)handles[i].addEventListener('pointerdown',e=>{
        const r=activeMixed()||nativeRange();if(!r)return;
        e.preventDefault();e.stopPropagation();dragging=true;$('menu').hidden=true;const h=handles[i],fixed=i?point(r.startContainer,r.startOffset):point(r.endContainer,r.endOffset);h.setPointerCapture(e.pointerId);
        const scroller=root.closest('.blankNoteDialog .visualDocument,.pane')||root;
        const handleRect=h.getBoundingClientRect(),dx=handleRect.left+handleRect.width/2-e.clientX,dy=handleRect.top-10-e.clientY,startX=e.clientX,startY=e.clientY;
        let latest=null,frame=0;
        const update=()=>{if(!latest)return;const b=pointAt(latest.x+dx,latest.y+dy,fixed);if(b)setRange(fixed,b)};
        const autoscroll=()=>{
            frame=0;if(!dragging||!latest)return;
            const v=window.visualViewport,rect=scroller.getBoundingClientRect(),top=Math.max(rect.top,v?.offsetTop||0,scroller.querySelector(':scope > .toolbar')?.getBoundingClientRect().bottom||0),bottom=Math.min(rect.bottom,(v?.offsetTop||0)+(v?.height||innerHeight)),margin=40;
            const delta=latest.y<top+margin?-Math.min(20,(top+margin-latest.y)/3):latest.y>bottom-margin?Math.min(20,(latest.y-bottom+margin)/3):0;
            if(delta){const before=scroller.scrollTop;scroller.scrollTop+=delta;if(scroller.scrollTop!==before)update()}
            frame=requestAnimationFrame(autoscroll)
        };
        const move=ev=>{if(!latest&&Math.hypot(ev.clientX-startX,ev.clientY-startY)<4)return;latest={x:ev.clientX,y:ev.clientY};update();if(!frame)frame=requestAnimationFrame(autoscroll)};
        const end=ev=>{dragging=false;cancelAnimationFrame(frame);h.removeEventListener('pointermove',move);h.removeEventListener('pointerup',end);h.removeEventListener('pointercancel',end);h.removeEventListener('lostpointercapture',end);syncRange();if(ev.type==='pointerup'&&ev.pointerType==='touch')rangeTouchRelease=true};
        h.addEventListener('pointermove',move);h.addEventListener('pointerup',end);h.addEventListener('pointercancel',end);h.addEventListener('lostpointercapture',end)
    });
    function prepareTouchRange(t){
        if(!window.CSS?.highlights||!window.Highlight)return;
        if(t.word||t.moved||!root.isConnected)return;
        // A fresh long press starts from the current prose point, never from a
        // native selection left behind by an earlier tap or gesture.
        const r=document.caretRangeFromPoint?.(t.x,t.y),n=r?.startContainer;
        if(n?.nodeType!==Node.TEXT_NODE||!body.contains(n)||!n.textContent.trim())return;
        const segments=[...new Intl.Segmenter(undefined,{granularity:'word'}).segment(n.textContent)];
        const word=segments.find(x=>x.index<=r.startOffset&&x.index+x.segment.length>r.startOffset&&x.isWordLike);if(!word)return;
        clearMixed(document.activeElement===rangeInput);t.word=[point(n,word.index),point(n,word.index+word.segment.length)];
        dragging=true;setRange(...t.word);if(mobileKeyboardRequested&&canEditControl(root))focusRangeInput();$('menu').hidden=true
    }
    function updateProseTouch(t){
        if(!root.isConnected||!body.contains(t.word[0].node)){finishProseTouch();return}
        const scroller=root.closest('.blankNoteDialog .visualDocument,.pane')||root,rect=scroller.getBoundingClientRect();
        const x=Math.max(0,rect.left,Math.min(innerWidth-1,rect.right-1,t.latest.x)),y=Math.max(0,rect.top,Math.min(innerHeight-1,rect.bottom-1,t.latest.y));
        const [lo,hi]=t.word,b=pointAt(x,y,lo);if(!b)return;
        if(compare(b,lo)<0)setRange(hi,b);
        else if(compare(b,hi)>0)setRange(lo,b);
        else setRange(lo,hi)
    }
    function scrollProseTouch(t){
        t.frame=0;if(proseTouch!==t||!root.isConnected)return;
        const scroller=root.closest('.blankNoteDialog .visualDocument,.pane')||root,r=scroller.getBoundingClientRect(),v=window.visualViewport,top=Math.max(v?.offsetTop||0,r.top,scroller.querySelector(':scope > .toolbar')?.getBoundingClientRect().bottom||0),bottom=Math.min((v?.offsetTop||0)+(v?.height||innerHeight),r.bottom),y=t.latest.y;
        const delta=y<top+40?-Math.min(20,(top+40-y)/3):y>bottom-40?Math.min(20,(y-bottom+40)/3):0;
        if(delta){const before=scroller.scrollTop;scroller.scrollTop+=delta;if(before!==scroller.scrollTop)updateProseTouch(t)}
        if(proseTouch===t)t.frame=requestAnimationFrame(()=>scrollProseTouch(t))
    }
    function finishProseTouch(){
        const t=proseTouch;if(!t)return;proseTouch=null;clearTimeout(touchLongPressTimer);cancelAnimationFrame(t.frame||0);
        if(t.word){dragging=false;syncRange()}
    }
    function mixedSelection(r,allowCaret=false){
        const pieces=selectedPieces(r,true,allowCaret);
        return {pieces,notes:r.collapsed?[]:selectedRangeNotes(r,pieces),value:lastValue}
    }
    function mixedClipboard(r,cut,prepared=mixedSelection(r)){
        const {pieces,notes}=prepared,map=new Map();
        const raw=pieces.map(p=>{
            const main=p.raw.replace(refPattern(),(m,k,id)=>k==='endembed'||k==='embed'&&(isRangeNote(id)||deletedAnnotation(id))?'':m);
            return [main,...notes.filter(n=>n.free&&n.piece===p).map(n=>'[[embed:'+n.note.id+']]')].filter(x=>x.trim()).join('\n\n')
        }).filter(Boolean).join('\n\n');
        return objectTransferClipboard(rangeNoteClipboard(cut?raw:remapCopiedObjects(raw,owner,true,map),notes,cut,map))
    }
    function replaceMixed(r,text='',cut=false,allowCaret=false,preparedSelection=mixedSelection(r,allowCaret)){
        if(!canEditControl(root)||!root.isConnected)return;
        const {pieces,notes}=preparedSelection;
        if(!pieces.length||preparedSelection.value!==lastValue||pieces.some(p=>!body.contains(p.card)))return;
        const first=pieces[0],last=pieces.at(-1),i=parts.indexOf(first.p),j=parts.indexOf(last.p);if(i<0||j<i)return;
        return annotationEdit(()=>{
        const noteIds=new Set(notes.map(n=>n.note.id));
        const kept=pieces.flatMap(p=>[...p.raw.matchAll(refPattern())]).filter(m=>['embed','endembed'].includes(m[1])&&isRangeNote(m[2])&&!noteIds.has(m[2]));
        first.before=(first.before||'')+kept.filter(m=>m[1]==='embed').map(m=>m[0]).join('');
        last.after=kept.filter(m=>m[1]==='endembed').map(m=>m[0]).join('')+(last.after||'');
        const stripSelected=raw=>raw?.replace(refPattern(),(m,k,id)=>['embed','endembed'].includes(k)&&noteIds.has(id)?'':m);
        first.before=stripSelected(first.before);last.after=stripSelected(last.after);
        const prepared=text.trim()?prepareRangePaste(text,owner):'',replacement=prepared?parseParts(prepared):[];
        // A copied inline fragment may begin or end with meaningful spaces.
        if(replacement.length===1&&replacement[0].kind==='text'&&!/[\r\n]/.test(prepared))replacement[0].raw=prepared;
        const pastedEnd=replacement.at(-1),pasteMarker='WBPASTE'+uid().replace(/-/g,'')+'END';
        for(const {note} of notes)clearAnnotationPlacement(note);
        if(first.before?.trim()){
            if(replacement[0]?.kind==='text')replacement[0].raw=first.before+replacement[0].raw;
            else replacement.unshift({kind:'text',raw:first.before})
        }
        const caretPart=pastedEnd?.kind==='text'?pastedEnd:!pastedEnd&&replacement.at(-1)?.kind==='text'?replacement.at(-1):null;
        if(last.after?.trim()){
            if(caretPart)caretPart.raw+=pasteMarker;
            if(replacement.at(-1)?.kind==='text')replacement.at(-1).raw+=last.after;
            else replacement.push({kind:'text',raw:last.after})
        }
        const beforeCard=last.card.nextElementSibling;
        const removedParts=new Set(parts.slice(i,j+1)),removed=cards().filter(c=>removedParts.has(c._part));
        parts.splice(i,j-i+1,...replacement);
        if(!parts.length){const empty={kind:'text',raw:''};parts.push(empty);replacement.push(empty)}
        const equationTail=pastedEnd?.kind==='equation'?proseAfterEquation(pastedEnd):null;
        if(equationTail&&!replacement.includes(equationTail)&&!cards().some(c=>c._part===equationTail)&&!chapterPendingParts?.has(equationTail))replacement.push(equationTail);
        clearMixed();clearObject();getSelection()?.removeAllRanges();focused=null;selection=null;
        releaseReviewCardRanges(removed);for(const card of removed)card.remove();
        for(const card of drawCards(replacement,beforeCard)){}
        refreshParagraphIndices();chapterIndicesChanged=!!chapterJob;syncEmptyBody();
        selectedPart=equationTail||pastedEnd||parts[Math.min(i,parts.length-1)];
        let caret=null;
        if(caretPart?.raw.includes(pasteMarker)){
            caretPart.raw=caretPart.raw.replace(pasteMarker,'');
            const area=cards().find(c=>c._part===caretPart)?.querySelector('.richText');
            if(area){const walker=document.createTreeWalker(area,NodeFilter.SHOW_TEXT);for(let n=walker.nextNode();n;n=walker.nextNode()){
                const at=n.data.indexOf(pasteMarker);if(at>=0){n.deleteData(at,pasteMarker.length);caret=document.createRange();caret.setStart(n,at);caret.collapse(true);break}
            }}
        }
        flush(null,true);
        if(!cut)for(const {note} of notes)if(find(note.id))deleteNode(find(note.id));
        if(root.isConnected){if(!cards().some(c=>c._part===selectedPart))root._finishChapterLoading?.();const card=cards().find(c=>c._part===selectedPart),dest=card?.querySelector('.part-text .richText');if(dest){placeIn(dest,!equationTail&&(!!pastedEnd||!!caretPart&&!last.after?.trim()));if(caret){getSelection().removeAllRanges();getSelection().addRange(caret)}remember()}else{root.focus({preventScroll:true})}}})
    }
    function pasteTransferred(text,apply){
        const payload=objectTransferValue(text);if(!payload)return false;
        if(!crossObjectTransfer(payload)){apply(payload.raw);return true}
        if(!canEditControl(root)||!root.isConnected)return true;
        try{
            const result=prepareObjectTransfer(payload);
            preserveClipboardViewport(root);apply(result.text,true);reportObjectTransfer(result)
        }catch(e){showToast(e.message)}
        return true
    }
    // Native and synthetic context-menu pastes use the same destination logic.
    root.addEventListener('paste',e=>{
        if(!editorEventContext(e)||e.target.closest('math-field,input,.subfigureCaptionInput,.academicTableFrame'))return;
        const text=clipboardText(e.clipboardData);
        if(!objectTransferValue(text))return;
        e.preventDefault();e.stopImmediatePropagation();
        if(!canEditControl(root))return;
        const target=e.target,r=clipboardRange(),native=nativeRange()?.cloneRange(),anchor=selectedPart;
        pasteTransferred(text,(raw,cross)=>{
            if(cross&&r){replaceMixed(r,raw);return}
            if(cross&&native&&target.closest('.richText')&&!/^:::subfigure\s*\n/.test(raw)){
                if(root.contains(native.startContainer)&&root.contains(native.endContainer))replaceMixed(native,raw,false,true);
                return
            }
            if(cross){if(!pasteSubfigure(raw,anchor))insertPaste(raw,anchor);return}
            if(!target.isConnected)return;
            const data=new DataTransfer();data.setData('text/plain',raw);
            target.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}))
        })
    },true);
    function mixedMenu(r,e){
        const items=[['剪切',async()=>{if(requireEditAccess(root)){const prepared=mixedSelection(r);await writeEditorClipboard(mixedClipboard(r,true,prepared));preserveClipboardViewport(root);replaceMixed(r,'',true,false,prepared)}}],['复制',()=>writeEditorClipboard(mixedClipboard(r,false))],['粘贴',async()=>{if(requireEditAccess(root)){const t=await readEditorClipboard();if(t!=null){preserveClipboardViewport(root);const apply=(raw,cross)=>{const tex=cross?null:formulaClipboardLatex(null,raw);if(tex)pasteFormulaRange(r,tex,raw);else replaceMixed(r,raw)};if(!pasteTransferred(t,apply))apply(t)}}}]];
        const binding=e&&root._rangeAnnotationBinding(r);if(binding)items.push(['新建批注',()=>newAnnotation(binding,e)]);
        return items
    }
    root.addEventListener('contextmenu',e=>{
        if(touchContextEvent(e)&&proseTouchTarget(e.target)&&window.CSS?.highlights&&window.Highlight){
            e.preventDefault();e.stopImmediatePropagation();
            if(proseTouch&&!proseTouch.moved){proseTouch.longPress=true;prepareTouchRange(proseTouch)}
            return
        }
        const r=activeMixed();if(!r)return;e.preventDefault();e.stopImmediatePropagation();const items=permissionMenuItems(mixedMenu(r,e),root);if(touchContextEvent(e)){touchMenuAt=Date.now();showFloatingTools(e,items)}else menuAt(e,items)
    },true);
    for(const type of ['copy','cut','paste'])root.addEventListener(type,e=>{
        if(!editorEventContext(e))return;
        const r=clipboardRange();if(!r||!e.clipboardData||e.target.closest('math-field'))return;e.preventDefault();e.stopImmediatePropagation();
        if(type==='paste'&&canEditControl(root)&&pasteImage(e,cardOf(r.startContainer)?._part||selectedPart))return;
        if(type==='paste'){if(canEditControl(root)){const text=clipboardText(e.clipboardData),tex=formulaClipboardLatex(e.clipboardData,text);if(tex)pasteFormulaRange(r,tex,text);else replaceMixed(r,text)}return}
        if(type==='cut'&&!canEditControl(root))return;const prepared=mixedSelection(r),text=mixedClipboard(r,type==='cut',prepared);e.clipboardData.setData('text/plain',text);localClipboard=text;localClipboardPreferred=false;if(type==='cut')replaceMixed(r,'',true,false,prepared)
    },true);
    root.addEventListener('keydown',e=>{
        if(e.isComposing||e.keyCode===229)return;
        if(!editorEventContext(e))return;
        if(canEditControl(root)&&e.target.closest('.academicTableFrame'))return;
        if((e.ctrlKey||e.metaKey)&&!e.altKey&&!e.shiftKey&&e.key.toLowerCase()==='a'){
            // Preserve local selection inside a formula or a native control.
            if(e.composedPath().some(n=>n.matches?.('math-field,input,textarea,select')))return;
            e.preventDefault();e.stopImmediatePropagation();
            root._finishChapterLoading?.();
            const list=cards();
            if(list.length)setRange(edge(list[0],false),edge(list.at(-1),true));
            return
        }
        const r=activeMixed();
        if(r&&(e.ctrlKey||e.metaKey)&&!e.altKey&&!e.shiftKey&&['c','x','v'].includes(e.key.toLowerCase())){
            e.preventDefault();e.stopImmediatePropagation();
            const key=e.key.toLowerCase(),items=mixedMenu(r);
            if(key==='c')items[1][1]();else if(canEditControl(root))items[key==='x'?0:2][1]();
            return
        }
        if(r&&['Delete','Backspace'].includes(e.key)){e.preventDefault();e.stopImmediatePropagation();if(canEditControl(root))replaceMixed(r);return}
        if(r&&e.key==='Escape'){clearMixed();getSelection()?.removeAllRanges();return}
        if(r&&!e.shiftKey&&['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(e.key)){
            e.preventDefault();e.stopImmediatePropagation();const forward=['ArrowRight','ArrowDown','End'].includes(e.key),p=forward?point(r.endContainer,r.endOffset):point(r.startContainer,r.startOffset),card=cardOf(p.node),area=card?.querySelector('.part-text .richText');
            clearMixed();const s=getSelection();
            if(area?.contains(p.node)){if(canEditControl(root))focusEditorControl(area,{preventScroll:true});s.collapse(p.node,p.offset)}
            else if(card?._part.kind!=='text'&&card){selectObject(card._part,card);root.focus({preventScroll:true})}
            else if(p.node===body){const c=cards()[forward?p.offset-1:p.offset];if(c?._part.kind==='text')placeIn(c.querySelector('.richText'),forward);else if(c){selectObject(c._part,c);root.focus({preventScroll:true})}}
            return
        }
        if(r&&canEditControl(root)&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&e.key.length===1){e.preventDefault();e.stopImmediatePropagation();replaceMixed(r,e.key);return}
        if(!r&&e.composedPath().some(n=>n.tagName==='MATH-FIELD'))return;
        if(!e.shiftKey||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)||e.ctrlKey||e.altKey||e.metaKey)return;
        const a=selectionAnchor(),s=getSelection(),b=focusPoint||(s?.focusNode&&body.contains(s.focusNode)?point(s.focusNode,s.focusOffset):null);if(!a||!b)return;
        const forward=['ArrowRight','ArrowDown'].includes(e.key),vertical=['ArrowUp','ArrowDown'].includes(e.key),card=cardOf(b.node),list=cards();let next;
        if(card?._part.kind==='text'){
            const area=card.querySelector('.richText'),cursor=collapsed(b);
            // Chromium can get stuck at a nested MathLive editing host.
            // Extend over the whole atom from either side without focusing it.
            const atom=!vertical&&adjacentInlineMath(area,cursor,forward);
            if(atom){
                const dest=inlineMathEdge(atom,forward);
                e.preventDefault();e.stopImmediatePropagation();setKeyboardRange(a,point(dest.startContainer,dest.startOffset));return
            }
            const rest=document.createRange();rest.selectNodeContents(area);if(forward)rest.setStart(b.node,b.offset);else rest.setEnd(b.node,b.offset);
            const frag=rest.cloneContents(),atEdge=!frag.textContent.trim()&&!frag.querySelector('math-field,[data-token],img');
            const caret=caretBounds(collapsed(b)),line=vertical&&proseEdge(area,!forward),atLine=vertical&&caret&&Math.abs((caret.top+caret.bottom)/2-line.y)<(parseFloat(getComputedStyle(area).lineHeight)||26)*.6;
            if(atEdge||atLine)next=list[list.indexOf(card)+(forward?1:-1)];
            else if(r){try{if(canEditControl(root))focusEditorControl(area,{preventScroll:true});s.collapse(b.node,b.offset);s.modify('move',forward?'forward':'backward',vertical?'line':'character');const p=point(s.focusNode,s.focusOffset);if(body.contains(p.node)) {e.preventDefault();setKeyboardRange(a,p);return}}catch{}}
        }else if(b.node===body)next=list[b.offset+(forward?0:-1)];else if(card)next=list[list.indexOf(card)+(forward?1:-1)];
        if(next){e.preventDefault();e.stopImmediatePropagation();setKeyboardRange(a,edge(next,next._part.kind==='text'?!forward:forward));next.scrollIntoView({block:'nearest'})}
    },true);
    root.addEventListener('beforeinput',e=>{
        const r=activeMixed();if(!r||dragging||!canEditControl(root)||e.isComposing||rangeComposing)return;
        if(e.inputType?.startsWith('delete')){e.preventDefault();replaceMixed(r);return}
        if(e.target===rangeInput)return;
        if(e.inputType?.startsWith('insert')){e.preventDefault();if(e.inputType==='insertText'&&e.data)replaceMixed(r,e.data)}
    },true);
    function objectTarget(){
        if(!selectedObject)return null;
        const card=cards().find(c=>c._part===selectedObject);
        return card?.querySelector('.selectedImage')||(card?.classList.contains('selectedObject')?card:null)
    }
    root._focusObjectInput=()=>{
        if(!objectTarget()||!canEditControl(root))return false;
        focusRangeInput();return document.activeElement===rangeInput
    };
    function focusObject(){
        if(mobileKeyboardRequested&&root._focusObjectInput())return;
        root.focus({preventScroll:true})
    }
    function deleteObject(target,cut=false){
        if(!target?.isConnected||target.closest('.visualDocument')!==root||!canEditControl(root))return;
        const card=target.closest('.visualCard');
        if(target===card)removePart(card._part,false,cut);
        else card?._deleteImage?.(target)
    }
    function objectDeleteMenu(e){
        const target=e.target.closest('.resizeImage,.visualCard');
        if(!target||target.closest('.visualDocument')!==root||e.target.closest('.richText,math-field,input,textarea,button,.academicTableFrame,.academicTableTools,.figureEmptyRow'))return [];
        const label=target.matches('.resizeImage')?'删除图片':{figure:'删除组图',table:'删除表格',equation:'删除独立公式'}[target._part?.kind];
        return label?[[label,()=>deleteObject(target)]]:[]
    }
    function selectObject(p,card){
        activateAcademicTable(canEditControl(root)?card:null);
        clearInlineObject();
        selectedObject=p.kind==='text'?null:p;
        document.querySelectorAll('.selectedImage').forEach(x=>x.classList.remove('selectedImage'));
        for(const c of body.children)c.classList.toggle('selectedObject',c===card&&!!selectedObject)
        if(selectedObject)getSelection()?.removeAllRanges()
    }
    function clearInlineObject(){selectedInline?.classList.remove('selectedInlineObject');selectedInline=null}
    function selectInlineObject(atom){
        clearObject();selectedPart=atom.closest('.visualCard')._part;root.focus({preventScroll:true});getSelection()?.removeAllRanges();selectedInline=atom;atom.classList.add('selectedInlineObject')
    }
    function inlineObjectClipboard(){
        if(!selectedInline?.isConnected||canEditControl(root))return null;
        const field=selectedInline.querySelector('math-field');
        if(field)return formulaClipboardText(field.dataset.tex??field.value);
        const host=el('div');host.append(selectedInline.cloneNode(true));return richMarkdown(host)
    }
    function clearObject(){if(selectedObject)releaseRangeInput();clearInlineObject();selectedObject=null;for(const c of body.children){c.classList.remove('selectedObject');c.querySelectorAll('.selectedImage').forEach(x=>x.classList.remove('selectedImage'))}}
    function activateAcademicTable(card){
        if(activeAcademicTable&&activeAcademicTable!==card)activeAcademicTable._tableDeactivate?.();
        if(card?._tableActivate)card._tableActivate();
    }
    root._clearObject=()=>{clearObject();if(activeAcademicTable?.closest('.visualDocument')===root)activateAcademicTable(null)};
    root.addEventListener('focusin',e=>{const card=e.target.closest('.visualCard');if(card)activateAcademicTable(canEditControl(root)?card:null)},true);
    root._clearInlineObject=clearInlineObject;
    root.addEventListener('pointerdown',e=>{if(!e.target.closest('.visualCard'))clearObject()},true);
    function placeIn(area,end=false){
        if(!area)return;
        focusEditorControl(area,{preventScroll:true});const r=document.createRange();r.selectNodeContents(area);r.collapse(!end);
        if(!end&&area.firstChild?.matches?.('p'))r.setStart(area.firstChild,0);
        if(end){
            let node=area;
            while(node.lastChild){
                let last=node.lastChild;
                // Marked adds a formatting newline after the final paragraph;
                // it is not an editable visible caret position.
                while(last.previousSibling&&last.nodeType===Node.TEXT_NODE&&!last.data.trim())last=last.previousSibling;
                if(last.parentElement?.closest('[contenteditable=false],math-field')||last.matches?.('[contenteditable=false],math-field,br,img')){r.setStartAfter(last);node=null;break}
                node=last;
            }
            if(node?.nodeType===Node.TEXT_NODE)r.setStart(node,node.length);
            else if(node&&node!==area)r.setStart(node,node.childNodes.length);
            r.collapse(true)
        }
        const s=getSelection();s.removeAllRanges();s.addRange(r)
    }
    function paragraphCount(card){return liveCardParts(card).filter(indexedParagraph).length}
    function indexParagraphs(card,index){
        const count=paragraphCount(card);
        if(count)card.dataset.paragraphIndex=index;
        else delete card.dataset.paragraphIndex;
        return index+count
    }
    function refreshParagraphIndices(){
        let index=0;
        for(const card of body.querySelectorAll(':scope > .part-text'))index=indexParagraphs(card,index)
    }
    function readProse(area){
        const card=area.closest('.visualCard'),count=paragraphCount(card);
        card._part.raw=richMarkdown(area);
        if(paragraphCount(card)!==count){refreshParagraphIndices();chapterIndicesChanged=!!chapterJob}
    }
    let splitViewport=null;
    root.addEventListener('beforeinput',e=>{
        splitViewport=null;
        if(e.inputType!=='insertParagraph'&&e.inputType!=='insertLineBreak')return;
        const pane=root.closest('.pane');
        if(pane&&e.target.matches('.part-text .richText'))splitViewport={area:e.target,top:pane.scrollTop}
    },true);
    function commitProse(area,edit,type){
        const card=area.closest('.visualCard');
        if(!card)return;
        readProse(area);
        if(type==='insertParagraph'||type==='insertLineBreak'){
            // The browser splits the editable host. Commit the same boundaries
            // as the source parser before another edit takes an undo snapshot.
            const lines=liveCardParts(card),index=parts.indexOf(card._part);
            if(index>=0&&lines.length>1&&lines.every(p=>p.kind==='text')){
                const node=getSelection()?.anchorNode;
                const row=[...area.children].findIndex(line=>line.contains(node));
                releaseReviewCardRanges([card]);
                parts.splice(index,1,...lines);
                const mounted=[...drawCards(lines,card)];
                card.remove();
                refreshParagraphIndices();chapterIndicesChanged=!!chapterJob;
                for(const c of mounted)refreshObjectAnnotations(c,false);
                const target=mounted[row]||mounted.at(-1),next=target.querySelector('.richText');
                const pane=root.closest('.pane'),top=splitViewport?.area===area?splitViewport.top:pane?.scrollTop;
                splitViewport=null;
                placeIn(next);remember();
                flush(edit,true);
                // Replacing the native editing host can shift the browser's
                // scroll anchor. Only the beginning of the new line needs to fit.
                if(pane){
                    pane.scrollTop=top;
                    const line=proseLineRects(next)[0];
                    if(line)revealUndoRect(pane,line,true)
                }
                return
            }
        }
        flush(edit,true)
    }
    // A block boundary is an editable prose position, not part of a figure,
    // formula or table. Mount only the needed host and leave existing cards
    // (including their selection and diff projection) in place.
    function focusBoundary(index,insert=false,scroll=true){
        if(!canEditControl(root))return false;
        root._finishChapterLoading?.();
        const next=parts[index],nextCard=next&&cards().find(c=>c._part===next);
        let area;
        if(next?.kind==='text'&&!nextCard?.hidden&&(!insert||!next.raw.trim()||next.raw.trim()==='<br>')){
            nextCard?._setFolded?.(false);area=nextCard?.querySelector('.richText')
        }
        if(!area){
            const p={kind:'text',raw:''};parts.splice(index,0,p);
            const card=drawCards([p],nextCard||null).next().value;
            area=card.querySelector('.richText');
            const discardEmpty=()=>{
                if(!card.isConnected||card.contains(document.activeElement)||p.raw.trim()||!parts.includes(p))return;
                // Enter after an object mounts a transient line. The note
                // dialog takes focus before its anchor is committed.
                if(dialog.open&&dialog.classList.contains('blankNoteDialog')){
                    dialog.addEventListener('close',discardEmpty,{once:true});return
                }
                parts.splice(parts.indexOf(p),1);card.remove();
                if(selectedPart===p)selectedPart=parts[Math.min(index,parts.length-1)];
                if(focused===area){focused=null;selection=null}
                refreshParagraphIndices();syncEmptyBody();scheduleViewportLines()
            };
            area.addEventListener('focusout',()=>queueMicrotask(discardEmpty));
            refreshParagraphIndices();syncEmptyBody()
        }
        clearMixed();clearObject();placeIn(area);remember();
        if(scroll)area.scrollIntoView({block:'nearest',inline:'nearest'});
        scheduleViewportLines();scheduleToolbarUpdate();return true
    }
    root._focusBoundary=focusBoundary;
    root._focusBodyStart=()=>focusBoundary(0,true);
    function neighboringPart(p,backwards){
        let i=parts.indexOf(p)+(backwards?-1:1);
        while(i>=0&&i<parts.length){
            const card=cards().find(c=>c._part===parts[i]);
            if(card&&!card.hidden)return {index:i,card};
            i+=backwards?-1:1
        }
        return {index:backwards?0:parts.length,card:null}
    }
    function leaveDisplayMath(p,backwards){
        root._finishChapterLoading?.();
        const {index,card}=neighboringPart(p,backwards);
        hideMathPalette();
        if(!card)return focusBoundary(index);
        if(card._part.kind==='text'){
            clearMixed();clearObject();const area=card.querySelector('.richText');
            card._setFolded?.(false);placeIn(area,backwards);remember();
            area.scrollIntoView({block:'nearest',inline:'nearest'});return true
        }
        if(card._part.kind==='equation'&&enterDisplayMath(card,backwards))return true;
        card._selectWhole();card.scrollIntoView({block:'nearest',inline:'nearest'});return true
    }
    function enterNeighboringDisplayMath(area,backwards){
        const p=area.closest('.visualCard')?._part,s=getSelection();
        if(p?.kind!=='text'||!s?.rangeCount||!s.isCollapsed||!area.contains(s.anchorNode))return false;
        const caret=s.getRangeAt(0),gap=document.createRange();gap.selectNodeContents(area);
        if(backwards)gap.setEnd(caret.startContainer,caret.startOffset);else gap.setStart(caret.startContainer,caret.startOffset);
        const content=gap.cloneContents();
        if(content.textContent.replace(/[\u200b\r\n]/g,'')||content.querySelector('math-field,[data-token],img')||
            content.querySelector('br')&&area.textContent.trim())return false;
        root._finishChapterLoading?.();
        const {card}=neighboringPart(p,backwards);
        return card?._part.kind==='equation'&&enterDisplayMath(card,backwards)
    }
    function removePart(p,keepCaret=false,localEdit=false){
        root._finishChapterLoading?.();
        const i=parts.indexOf(p);if(i<0)return;
        const card=[...body.children].find(c=>c._part===p);
        parts.splice(i,1);if(card){releaseReviewCardRanges([card]);card.remove()}clearObject();refreshParagraphIndices();
        if(!parts.length){parts=[{kind:'text',raw:''}];draw()}
        selectedPart=parts[Math.min(i,parts.length-1)];flush(null,localEdit);
        if(!keepCaret){
            const next=[...body.children].slice(i).find(c=>c._part.kind==='text')?.querySelector('.richText');
            const prev=[...body.children].slice(0,i).reverse().find(c=>c._part.kind==='text')?.querySelector('.richText');
            if(next||prev)placeIn(next||prev,!next);else root.focus({preventScroll:true})
        }
    }
    root._removeEmptyFormula=field=>{
        if(!canEditControl(root)||!root.contains(field))return false;
        const atom=field.closest('.inlineMathAtom'),area=field.closest('.richText'),card=field.closest('.visualCard'),p=card?._part;
        if(!(atom&&area)&&(!p||p.kind!=='equation'||area))return false;
        endTypingUndo();hideMathPalette();clearMixed();clearObject();
        if(atom&&area){
            const r=document.createRange();r.setStartBefore(atom);r.collapse(true);atom.remove();
            focusEditorControl(area,{preventScroll:true});const s=getSelection();s.removeAllRanges();s.addRange(r);
            area.dispatchEvent(new Event('input',{bubbles:true}));remember();return true
        }
        const i=parts.indexOf(p),prev=card.previousElementSibling,next=card.nextElementSibling;
        if(prev?._part.kind==='text'||next?._part.kind==='text'||parts.length===1){removePart(p);remember();return true}
        // Preserve an editable caret at the former formula position even
        // when surrounded by other non-text objects.
        parts.splice(i,1,{kind:'text',raw:'<br>'});selectedPart=parts[i];draw();flush();
        placeIn(cards().find(c=>c._part===selectedPart)?.querySelector('.richText'));remember();return true
    };
    function atomicAt(area,caret,forward){
        const atoms=[...area.querySelectorAll('math-field,[data-token]:not(.annotationEnd),img')].map(n=>n.closest('.inlineMathAtom')||n);
        if(!forward)atoms.reverse();
        for(const atom of atoms){
            const edge=document.createRange();edge.selectNode(atom);edge.collapse(forward);
            const cmp=edge.compareBoundaryPoints(Range.START_TO_START,caret);
            if(forward?cmp<0:cmp>0)continue;
            const between=document.createRange();
            if(forward){between.setStart(caret.startContainer,caret.startOffset);between.setEnd(edge.startContainer,edge.startOffset)}
            else{between.setStart(edge.startContainer,edge.startOffset);between.setEnd(caret.startContainer,caret.startOffset)}
            const frag=between.cloneContents();
            if(!frag.textContent.replace(/\u200b/g,'')&&!frag.querySelector('math-field,[data-token]:not(.annotationEnd),img,br'))return atom;
            break;
        }
        return null
    }
    // Join only adjacent prose cards, keeping the caret at the former break.
    // Rebuild the right inline nodes with callbacks owned by the surviving card.
    function joinProse(left,right){
        root._finishChapterLoading?.();
        const leftCard=cards().find(c=>c._part===left),rightCard=cards().find(c=>c._part===right);
        const area=leftCard?.querySelector('.richText'),rightArea=rightCard?.querySelector('.richText');
        if(!area||!rightArea)return false;
        const tail=area.lastElementChild,head=rightArea.firstElementChild;
        const paragraph=n=>n&&/^(P|DIV|H[1-6])$/.test(n.tagName);
        if(!paragraph(tail)||!paragraph(head))return false;
        const fresh=visualRich(richMarkdown(rightArea),()=>{left.raw=richMarkdown(area);flush()},false,internal);
        const start=fresh.firstElementChild;if(!paragraph(start))return false;
        // Marked inserts formatting newlines between block elements. Those are
        // not visible text and must not become a line break at the join.
        if(tail.lastChild?.nodeName==='BR'&&tail.childNodes.length===1)tail.lastChild.remove();
        const boundary=tail.childNodes.length;
        if(!(start.childNodes.length===1&&start.firstChild.nodeName==='BR'))tail.append(...start.childNodes);
        start.remove();area.append(...fresh.childNodes);
        parts.splice(parts.indexOf(right),1);rightCard.remove();selectedPart=left;clearObject();
        focusEditorControl(area,{preventScroll:true});const r=document.createRange();r.setStart(tail,boundary);r.collapse(true);
        const s=getSelection();s.removeAllRanges();s.addRange(r);remember();
        left.raw=richMarkdown(area);refreshParagraphIndices();flush();return true
    }
    function deleteInRich(area,forward){
        const card=area.closest('.visualCard'),p=card?._part;
        const s=getSelection();if(!s?.rangeCount||!s.isCollapsed||!area.contains(s.anchorNode))return false;
        // Native Backspace at the first empty block of a multiline host does nothing.
        const first=area.firstElementChild,nextBlock=first?.nextElementSibling;
        if(p?.kind==='text'&&nextBlock&&first.matches('p,div')&&
            !first.textContent.replace(/[\u200b\u00a0]/g,'').trim()&&!first.querySelector('math-field,[data-token],img')&&
            (first.contains(s.anchorNode)||s.anchorNode===area&&s.anchorOffset<=[...area.childNodes].indexOf(first))){
            first.remove();const r=document.createRange();r.selectNodeContents(nextBlock);r.collapse(true);
            s.removeAllRanges();s.addRange(r);area.dispatchEvent(new Event('input',{bubbles:true}));remember();return true
        }
        // A single empty paragraph is a real editable position. Delete only
        // that paragraph, not all empty blocks in the same editing host.
        if(p?.kind==='text'&&area.children.length<=1&&!area.textContent.replace(/[\u200b\u00a0]/g,'').trim()&&!area.querySelector('math-field,[data-token],img')){
            if(parts.length===1){if(p.raw){p.raw='';flush()}if(!internal)root.focus({preventScroll:true});scheduleViewportLines();return true}
            const i=parts.indexOf(p);
            const before=cards().slice(0,i).reverse().find(c=>c._part.kind==='text')?.querySelector('.richText');
            const after=cards().slice(i+1).find(c=>c._part.kind==='text')?.querySelector('.richText');
            removePart(p,true);
            const dest=forward?(after||before):(before||after);
            if(dest)placeIn(dest,dest===before);else root.focus({preventScroll:true});
            return true
        }
        const caret=s.getRangeAt(0).cloneRange(),atom=atomicAt(area,caret,forward);
        if(atom){
            const r=document.createRange();r.setStartBefore(atom);r.collapse(true);atom.remove();s.removeAllRanges();s.addRange(r);area.dispatchEvent(new Event('input',{bubbles:true}));return true
        }
        if(p?.kind!=='text')return false;
        const edge=document.createRange();edge.selectNodeContents(area);
        if(forward)edge.setStart(caret.startContainer,caret.startOffset);else edge.setEnd(caret.startContainer,caret.startOffset);
        const frag=edge.cloneContents();
        // Ignore only DOM formatting newlines; real spaces and inline objects
        // still count as content, and an internal BR is handled natively.
        if(frag.textContent.replace(/[\u200b\r\n]/g,'')||frag.querySelector('math-field,[data-token],img,br'))return false;
        const neighbor=parts[parts.indexOf(p)+(forward?1:-1)];
        if(!neighbor)return false;
        if(neighbor.kind!=='text'){removePart(neighbor,true);return true}
        return forward?joinProse(p,neighbor):joinProse(neighbor,p)
    }
    function objectKey(key,shift=false){
        if(!selectedObject||!['Backspace','Delete','Enter','ArrowLeft','ArrowRight','ArrowDown'].includes(key))return false;
        const target=objectTarget();if(!target)return false;
        if(key==='Backspace'||key==='Delete'){deleteObject(target);return true}
        if(target.closest('.visualCard')._imageKey?.(key))return true;
        if(['figure','equation','table'].includes(selectedObject.kind)&&(key==='Enter'||key==='ArrowDown'&&!shift)){
            return focusBoundary(parts.indexOf(selectedObject)+1,key==='Enter')
        }
        return false
    }
    root.addEventListener('keydown',e=>{
        if(!canEditControl(root)||e.defaultPrevented||e.isComposing||e.keyCode===229)return;
        const inMath=e.composedPath().some(x=>x.tagName==='MATH-FIELD');
        const area=e.target.closest?.('.richText'),inControl=e.target.closest?.('input,textarea,select,button');
        if(e.ctrlKey||e.metaKey||e.altKey||inMath||(inControl&&e.target!==rangeInput))return;
        if(area&&!e.shiftKey&&['ArrowLeft','ArrowRight'].includes(e.key)&&enterNeighboringDisplayMath(area,e.key==='ArrowLeft')){
            e.preventDefault();e.stopPropagation();return
        }
        if(!area){if(objectKey(e.key,e.shiftKey))e.preventDefault();return}
        if(['Backspace','Delete'].includes(e.key)&&deleteInRich(area,e.key==='Delete'))e.preventDefault()
    });
    // Software keyboards can send editing intentions without a usable keydown.
    root.addEventListener('beforeinput',e=>{
        if(!canEditControl(root)||e.defaultPrevented||e.isComposing||e.composedPath().some(x=>x.tagName==='MATH-FIELD'))return;
        const key={deleteContentBackward:'Backspace',deleteContentForward:'Delete',insertLineBreak:'Enter',insertParagraph:'Enter'}[e.inputType];
        if(!key)return;
        if(e.target===rangeInput||e.target===root){if(objectKey(key))e.preventDefault();return}
        const area=e.target.closest?.('.richText');
        if(area&&key!=='Enter'&&deleteInRich(area,key==='Delete'))e.preventDefault()
    });
    function remember(){const s=window.getSelection();if(focused&&s?.rangeCount&&focused.contains(s.getRangeAt(0).commonAncestorContainer))selection=s.getRangeAt(0).cloneRange()}
    function insertInline(node){
        if(!focused||!focused.isConnected){add({kind:'text',raw:node.dataset.token||''});return}
        focusEditorControl(focused);const s=window.getSelection();
        if(selection&&focused.contains(selection.commonAncestorContainer)){s.removeAllRanges();s.addRange(selection)}
        if(!s.rangeCount||!focused.contains(s.getRangeAt(0).commonAncestorContainer)){const range=document.createRange();range.selectNodeContents(focused);range.collapse(false);s.removeAllRanges();s.addRange(range)}
        const r=s.getRangeAt(0);r.deleteContents();r.insertNode(node);r.setStartAfter(node);r.collapse(true);s.removeAllRanges();s.addRange(r);focused.dispatchEvent(new Event('input',{bubbles:true}));if(node.tagName==='MATH-FIELD')focusEditorControl(node)
    }
    function format(command){if(!focused||!focused.isConnected)return;focusEditorControl(focused);if(selection&&focused.contains(selection.commonAncestorContainer)){const s=window.getSelection();s.removeAllRanges();s.addRange(selection)}document.execCommand(command,false,null);focused.dispatchEvent(new Event('input',{bubbles:true}))}
    function chooseImages(after=selectedPart){
        const f=$('file');f.value='';f.multiple=true;f.onchange=()=>{const files=[...f.files];f.multiple=false;uploadImages(files,after)};f.click()
    }
    function add(p,after=selectedPart,scroll=true){
        let i=parts.indexOf(after);
        if(chapterJob&&(i<0||chapterPendingParts?.has(after)))root._finishChapterLoading?.();
        i=i<0?parts.length:i+1;
        const next=parts[i],before=cards().find(c=>c._part===next)||null;
        clearMixed();clearObject();focused=null;selection=null;
        parts.splice(i,0,p);selectedPart=p;
        const card=drawCards([p],before).next().value;
        refreshParagraphIndices();chapterIndicesChanged=!!chapterJob;refreshObjectAnnotations(card,false);flush();
        if(scroll)card?.scrollIntoView({block:'nearest'});focusEditorControl(card?.querySelector('.richText,math-field,input'),scroll?undefined:{preventScroll:true})
    }
    // A pasted standalone formula ends at the start of the following prose.
    // Keep a transient empty paragraph if there is no text host there yet.
    function proseAfterEquation(p){
        const i=parts.indexOf(p),next=parts[i+1];
        if(next?.kind==='text'&&!next.folded&&!/^(?:\s*\[\[endembed:[^\]\n]+\]\]\s*)+$/.test(next.raw))return next;
        const prose={kind:'text',raw:''};parts.splice(i+1,0,prose);return prose
    }
    function insertPaste(text,after){
        return annotationEdit(()=>{
        const ids=new Set(parts.flatMap(p=>[p.id,...(p.kind==='figure'?[...p.raw.matchAll(figureImagePattern())].map((m,i)=>figureImageId(m[3],p.id,i)):[])].filter(Boolean)));
        const raw=rangeNoteClipboardValue(text)?.raw||text;
        const collision=[...raw.matchAll(objectPattern())].some(m=>ids.has(m[2])||(m[1]==='figure'&&[...m[4].matchAll(figureImagePattern())].some((img,i)=>ids.has(figureImageId(img[3],m[2],i)))));
        const p=parseParts(prepareRangePaste(text,owner,collision));if(!p.length)return;
        let i=parts.indexOf(after);if(after?.kind==='text'&&!after.raw.trim()){parts.splice(i,1,...p)}else parts.splice(i<0?parts.length:i+1,0,...p);const tail=p.at(-1),equationTail=tail.kind==='equation'?proseAfterEquation(tail):null;selectedPart=equationTail||tail;draw();flush();
        const card=cards().find(c=>c._part===selectedPart),area=card?.querySelector('.part-text .richText');
        if(area){placeIn(area,!equationTail);remember()}else if(card){root.focus({preventScroll:true})}})
    }
    const imageMarkup=({url,name})=>figureImageMarkup(name.replace(/[\[\]\r\n]/g,''),url,'','subfig-'+uid());
    function pasteSubfigure(text,after){
        const match=text.trim().match(/^:::subfigure\s*\n([\s\S]*?)\n:::\s*$/);
        if(!match)return false;
        const m=[...match[1].matchAll(figureImagePattern())][0];if(!m)return false;
        let id=figureImageId(m[3],'clipboard',0);
        if(occupiedObjectIds().has(id)||parts.some(p=>p.raw.includes('wb-id:'+id)))id='subfig-'+uid();
        const markup=figureImageMarkup(m[1],m[2],m[3],id),card=[...body.children].find(c=>c._part===after);
        if(after?.kind==='figure'&&card?._appendImageMarkup){card._appendImageMarkup([markup])}
        else{const fig='fig-'+uid(),data=m[1]+'\n\n'+markup;add({kind:'figure',id:fig,flags:'',body:data,raw:':::figure '+fig+'\n'+data+'\n:::'},after,false)}
        return true
    }
    function addImages(images,after=selectedPart,pasted=false){
        if(!canEditControl(root)||!images.length||!root.isConnected)return;
        if(pasted)preserveClipboardViewport(root);
        const card=[...body.children].find(c=>c._part===after);
        if(after?.kind==='figure'&&card?._appendImages){card._appendImages(images);return}
        const id='fig-'+uid(),data=images[0].name.replace(/[\r\n]/g,' ')+'\n\n'+images.map(imageMarkup).join(' ');
        add({kind:'figure',id,flags:'',body:data,raw:':::figure '+id+'\n'+data+'\n:::'},after,!pasted)
    }
    function insertAttachment(token,after){
        if(focused?.isConnected&&focused.closest('.part-text'))insertInline(noteFile(token.slice(7,-2),true));
        else add({kind:'text',raw:token},after);
    }
    async function attachFiles(files,after=selectedPart){
        const workspace=currentWorkspace?.id;
        if(!workspace||!internal||publicEditor||!canEditControl(root))return;
        const status=el('span','small');tools.append(status);
        try{
            for(const file of files){
                status.textContent='正在上传 '+file.name;
                const id=await uploadNoteFile(file,workspace);
                if(!root.isConnected||workspace!==currentWorkspace?.id||!canEditControl(root))throw Error('请重新打开批注并添加附件');
                const token=fileToken(id,file.size,file.name);
                insertAttachment(token,after);
                after=selectedPart
            }
        }catch(err){showToast('添加附件失败：'+err.message)}
        finally{status.remove()}
    }
    const tools=el('div','noteFileTools');
    if(internal&&!publicEditor){
        const picker=el('input');picker.type='file';picker.multiple=true;picker.hidden=true;
        picker.onchange=()=>{attachFiles([...picker.files]);picker.value=''};
        tools.append(picker,btn('添加附件',()=>{remember();picker.click()}));
        if(navigator.mediaDevices?.getUserMedia&&window.MediaRecorder){
            const record=btn('录音',async()=>{
                if(record._recorder){
                    record.disabled=true;record.textContent='正在插入…';
                    if(record._recorder.state==='recording')record._recorder.stop();
                    return
                }
                const workspace=currentWorkspace?.id,quick=record.dataset.quick;
                delete record.dataset.quick;
                record.disabled=true;record.textContent='正在准备麦克风…';
                const meter=voiceMeter(record);
                let stream,watcher,timer,closeAfterInsert=quick;
                function release(){
                    meter.close();clearInterval(timer);watcher?.disconnect();stream?.getTracks().forEach(t=>t.stop());
                    record._finishOnClose=null;record._recorder=null;record.disabled=false;record.textContent='录音';scheduleToolbarUpdate()
                }
                const available=()=>root.isConnected&&workspace===currentWorkspace?.id&&canEditControl(root)&&(!root.closest('dialog')||dialog.open);
                try{
                    stream=await openVoiceStream();
                    if(!available()){release();return}
                    const recorder=new MediaRecorder(stream),chunks=[];
                    watcher=new MutationObserver(()=>{if(!available()&&recorder.state==='recording')recorder.stop()});
                    recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data)};
                    recorder.onerror=()=>showToast('录音中断，请检查麦克风');
                    recorder.onstop=async()=>{
                        meter.close();clearInterval(timer);watcher.disconnect();stream.getTracks().forEach(t=>t.stop());
                        record.disabled=true;record.textContent='正在插入…';
                        const ext=recorder.mimeType.includes('mp4')?'m4a':recorder.mimeType.includes('ogg')?'ogg':'weba';
                        const file=new File(chunks,['录音-'+Date.now()+'.'+ext],{type:recorder.mimeType});
                        try{
                            if(!file.size)return showToast('没有录到声音，请重试');
                            const digest=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
                            const id=Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('');
                            if(!available())return downloadVoice(file);
                            persistVoice(file,workspace,id);
                            insertAttachment(fileToken(id,file.size,file.name),selectedPart);
                            record._finishOnClose=null;
                            if(closeAfterInsert&&dialog.contains(root))closeWorkbenchDialog()
                        }catch(err){downloadVoice(file);showToast('录音插入失败，已请求下载原音：'+err.message)}
                        finally{release()}
                    };
                    recorder.start();record._recorder=recorder;record.disabled=false;meter.start(stream);
                    record._finishOnClose=()=>{
                        closeAfterInsert=true;
                        if(recorder.state==='recording')record.click()
                    };
                    const start=performance.now(),tick=()=>{record.textContent='停止并插入 · '+Math.floor((performance.now()-start)/1000)+' 秒'};
                    tick();timer=setInterval(tick,1000);scheduleToolbarUpdate();
                    watcher.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['open']})
                }catch(err){release();showToast('录音失败：'+err.message)}
            });
            root._recordButton=record;
            tools.append(record)
        }
        root.append(tools)
    }
    function uploadImages(files,after=selectedPart,pasted=false){
        const workspace=currentWorkspace?.id;
        if(!workspace||!canEditControl(root)||!root.isConnected)return;
        if(internal&&!publicEditor){
            const attachments=files.filter(f=>!/^image\/(png|jpeg|gif|webp)$/.test(f.type));
            if(attachments.length)attachFiles(attachments,after);
            files=files.filter(f=>!attachments.includes(f))
        }
        const queue=files.filter(f=>f?.type?.startsWith('image/')),images=queue.map(pendingImage).filter(Boolean);
        if(images.length!==queue.length)showToast('不支持的图片格式');
        if(!images.length)return;
        // Insert the final resource references before starting any request.
        // A missing file is a valid document state and does not block saving.
        addImages(images,after,pasted);
        for(const image of images)void visualImageUpload(image,workspace)
    }
    function pasteImage(e,after){
        if(internal&&!publicEditor&&e.clipboardData?.files.length){
            e.preventDefault();e.stopImmediatePropagation();uploadImages([...e.clipboardData.files],after,true);return true
        }
        const items=[...(e.clipboardData?.items||[])].filter(x=>x.kind==='file'&&x.type.startsWith('image/')).map(x=>x.getAsFile()).filter(Boolean);
        const files=items.length?items:[...(e.clipboardData?.files||[])].filter(x=>x.type.startsWith('image/'));
        if(!files.length)return false;e.preventDefault();e.stopImmediatePropagation();uploadImages(files,after,true);return true
    }
    function pasteInline(area,text){
        return annotationEdit(()=>{
        text=prepareAnnotationPaste(text,owner);
        const s=window.getSelection();let r=s?.rangeCount&&area.contains(s.getRangeAt(0).commonAncestorContainer)?s.getRangeAt(0).cloneRange():null;
        if(!r){r=document.createRange();r.selectNodeContents(area);r.collapse(false)}
        const frag=document.createDocumentFragment();let at=0;
        for(const m of text.matchAll(inlineTokenPattern())){
            if(m.index>at)frag.append(document.createTextNode(text.slice(at,m.index)));
            const [,dm,im,bd,bi,kind,id]=m,tex=dm??im??bd??bi;
            if(tex!=null)frag.append(inlineMathAtom(visualMath(tex,false,()=>area.dispatchEvent(new Event('input',{bubbles:true})),internal)));
            else if(kind==='file')frag.append(noteFile(id,internal));
            else frag.append(visualRef(kind,id));
            at=m.index+m[0].length
        }
        if(at<text.length)frag.append(document.createTextNode(text.slice(at)));
        const last=frag.lastChild;if(!last)return;
        r.deleteContents();r.insertNode(frag);r.setStartAfter(last);r.collapse(true);s.removeAllRanges();s.addRange(r);area.dispatchEvent(new Event('input',{bubbles:true}));remember()})
    }
    function addFormula(area,caret,anchor,standalone=false){
        if(!requireEditAccess(root)||!root.isConnected)return;
        if(caret&&!caret.collapsed){
            convertFormulaSelection(area,caret);return
        }
        clearMixed();clearObject();
        if(!standalone&&area?.isConnected&&root.contains(area)){
            focused=area;selectedPart=area.closest('.visualCard')?._part;selection=caret;
            const field=visualMath('\\square',false,()=>area.dispatchEvent(new Event('input',{bubbles:true})),internal);
            field._newFormulaPlaceholder=true;
            insertInline(inlineMathAtom(field));activateFormulaEditor(field);focusEditorControl(field);field.executeCommand?.('selectAll');return
        }
        const id='eq-'+uid(),tex='\\square';
        add({kind:'equation',id,flags:'',body:tex,raw:':::equation '+id+'\n'+tex+'\n:::'},anchor);
        const field=cards().find(c=>c._part.id===id)?.querySelector('math-field');
        if(field){field._newFormulaPlaceholder=true;field.executeCommand?.('selectAll')}
    }
    function selectedFormulaTex(text){
        const wrapped=formulaClipboardLatex(null,text),tex=wrapped||text;
        // Consume escape pairs together. Alignment tabs belong to TeX environments.
        let depth=0;
        return tex.replace(/\\(?:begin|end)\{[^{}]+\}|\\.|[%#$&~～〜]/g,(token,index)=>{
            if(token==='~'&&wrapped)return token;
            if(token==='~'||token==='～'||token==='〜')return /[a-zA-Z]/.test(tex.charAt(index+1))?'\\sim ':'\\sim';
            if(token.startsWith('\\begin{'))depth++;
            if(token.startsWith('\\end{')&&depth)depth--;
            return token.length>1||token==='&'&&depth?token:'\\'+token
        })
    }
    function convertFormulaSelection(area,r){
        if(!area?.isConnected||!area.contains(r.commonAncestorContainer))return;
        const fragment=r.cloneContents();
        fragment.querySelectorAll('.reviewInlineGhost,.reviewNoteFallback').forEach(n=>n.remove());
        const text=fragment.textContent.replace(/\u200b/g,'').replace(/\u00a0/g,' ').trim();
        if(!text||/[\r\n]/.test(text)||fragment.querySelector('math-field,.inlineMathAtom,[data-token],img,br,[contenteditable=false]')||fragment.querySelectorAll('p,div,li,blockquote,h1,h2,h3,h4,h5,h6').length>1){
            showToast('请选择同一行的普通文字转换为公式');return
        }
        const tex=selectedFormulaTex(text);
        let field;
        endTypingUndo();
        if(formulaOnBlankLine(area,r)){
            const raw=formulaObjectSource(tex),id=formulaClipboardObject(raw)[2];
            replaceMixed(r,raw);
            field=cards().find(c=>c._part.id===id)?.querySelector('math-field')
        }else{
            clearMixed();clearObject();
            field=visualMath(tex,false,()=>area.dispatchEvent(new Event('input',{bubbles:true})),internal);
            const atom=inlineMathAtom(field),s=getSelection();
            focusEditorControl(area,{preventScroll:true});r.deleteContents();r.insertNode(atom);
            s.removeAllRanges();s.addRange(inlineMathEdge(atom,true));
            area.dispatchEvent(new Event('input',{bubbles:true}));
        }
        if(field?.isConnected){
            field._undoTextConversion=true;
            field.addEventListener('input',()=>{field._undoTextConversion=false},{once:true});
            field.addEventListener('focusout',()=>{field._undoTextConversion=false},{once:true});
            activateFormulaEditor(field);focusEditorControl(field,{preventScroll:true});field.position=field.lastOffset
        }
    }
    function formulaOnBlankLine(area,r){
        if(!area?.closest('.part-text'))return false;
        const block=node=>{const e=(node.nodeType===1?node:node.parentElement)?.closest('p,div,li,blockquote,h1,h2,h3,h4,h5,h6');return e&&area.contains(e)?e:area};
        const first=block(r.startContainer),last=block(r.endContainer);
        if(first===area&&last===area&&area.querySelector('p,div,li,blockquote,h1,h2,h3,h4,h5,h6')){
            // A caret on the host boundary belongs to the adjacent prose block,
            // unless the entire host is empty.
            return !area.textContent.trim()&&!area.querySelector('math-field,[data-token],img');
        }
        function lineText(fragment){
            function walk(n){if(n.nodeType===3)return n.data;if(n.nodeType===1){if(n.matches('math-field,.inlineMathAtom,[data-token],img'))return '\ufffc';if(n.matches('br'))return '\n'}return [...n.childNodes].map(walk).join('')}
            return walk(fragment).replace(/\u200b/g,'')
        }
        const before=document.createRange(),after=document.createRange();
        before.selectNodeContents(first);before.setEnd(r.startContainer,r.startOffset);
        after.selectNodeContents(last);after.setStart(r.endContainer,r.endOffset);
        return !lineText(before.cloneContents()).split('\n').at(-1).trim()&&!lineText(after.cloneContents()).split('\n')[0].trim()
    }
    function formulaPasteSource(r,tex,text){
        const area=localRangeArea(r),blank=area?formulaOnBlankLine(area,r):selectedPieces(r,true,true).every(p=>!p.before?.trim()&&!p.after?.trim());
        return blank?(formulaClipboardObject(text)?.[0]||formulaObjectSource(tex)):inlineFormulaSource(tex)
    }
    function convertMovedEquationReferences(text,tex){
        const object=formulaClipboardObject(text);
        // Copies have a fresh ID; a still-existing equation remains a valid target.
        if(!object||occupiedObjectIds().has(object[2])||dialog.contains(root))return;
        const id=object[2],inline=inlineFormulaSource(tex);
        const rewrite=raw=>raw.replace(refPattern(),(m,k,target)=>target===id&&['ref','eqref'].includes(k)?inline:m);
        const affected=new Set(all().filter(n=>rewrite(n.body)!==n.body).map(n=>n.id));
        if(!affected.size)return;
        checkpoint();
        // Keep the active editing host and caret; update its actual controls so
        // later edits cannot restore the obsolete reference from a stale part.
        const areas=new Set();
        for(const chip of root.querySelectorAll('.visualRef[data-token]')){
            const area=chip.closest('.richText');if(!area||rewrite(chip.dataset.token)===chip.dataset.token)continue;
            chip.replaceWith(inlineMathAtom(visualMath(tex.replace(/\r?\n/g,' '),false,()=>area.dispatchEvent(new Event('input',{bubbles:true})),internal)));
            areas.add(area)
        }
        for(const area of areas)area.dispatchEvent(new Event('input',{bubbles:true}));
        let reloadActive=false;
        for(const n of all()){
            const next=rewrite(n.body);if(next===n.body)continue;
            n.body=next;
            if(n.id===owner)reloadActive=true
        }
        // Refresh other open copies of affected chapters without replacing the
        // entire page or disturbing the history comparison.
        for(const doc of paneBox.querySelectorAll('.pane:not(.historicalPane) .visualDocument')){
            if(!affected.has(doc._owner)||doc===root&&!reloadActive)continue;
            doc._reloadBody?.(find(doc._owner).body)
        }
        change(false);renderNav()
    }
    function pasteFormulaRange(r,tex,text){
        if(!selectedPieces(r,true).length)return;
        annotationEdit(()=>{
            const source=formulaPasteSource(r,tex,text);
            replaceMixed(r,source);
            if(!formulaClipboardObject(source))convertMovedEquationReferences(text,tex)
        })
    }
    function pasteFormula(area,tex,anchor,text=''){
        if(!canEditControl(root)||!root.isConnected||!tex)return;
        if(!area){insertPaste(formulaClipboardObject(text)?.[0]||formulaObjectSource(tex),anchor);return}
        annotationEdit(()=>{
            const s=getSelection(),r=s?.rangeCount&&area.contains(s.getRangeAt(0).commonAncestorContainer)?s.getRangeAt(0).cloneRange():document.createRange();
            if(!area.contains(r.commonAncestorContainer)){r.selectNodeContents(area);r.collapse(false)}
            if(formulaOnBlankLine(area,r)){replaceMixed(r,formulaClipboardObject(text)?.[0]||formulaObjectSource(tex),false,true);return}
            const field=visualMath(tex.replace(/\r?\n/g,' '),false,()=>area.dispatchEvent(new Event('input',{bubbles:true})),internal);
            const atom=inlineMathAtom(field);
            focusEditorControl(area,{preventScroll:true});r.deleteContents();r.insertNode(atom);
            s.removeAllRanges();s.addRange(inlineMathEdge(atom,true));area.dispatchEvent(new Event('input',{bubbles:true}));
            convertMovedEquationReferences(text,tex);
            if(atom.isConnected){focusEditorControl(area,{preventScroll:true});s.removeAllRanges();s.addRange(inlineMathEdge(atom,true));remember()}
        })
    }
    function chooseTable(after=selectedPart){
        if(!canEditControl(root))return;
        const host=el('div','newTablePicker'),title=el('p','small','选择表格行列数'),grid=el('div','newTableGrid');host.append(title,grid);
        const options=[];
        for(let r=1;r<=8;r++)for(let c=1;c<=8;c++){
            const b=btn('',()=>{const id='table-'+uid(),body=tableSource('表题',newTableData(r,c));host.remove();add({kind:'table',id,flags:'',body,raw:':::table '+id+'\n'+body+'\n:::'},after)});b.setAttribute('aria-label',r+' 行 '+c+' 列');b.addEventListener('pointerenter',()=>{title.textContent=r+' 行 × '+c+' 列';options.forEach(o=>o.b.classList.toggle('active',o.r<=r&&o.c<=c))});grid.append(b);options.push({b,r,c});
        }
        host.append(btn('取消',()=>host.remove()));root.querySelector('.newTablePicker')?.remove();const parent=cards().find(c=>c._part===after)?.querySelector('.visualCardContent')||root;parent.append(host);host.scrollIntoView({block:'nearest'});
    }
    function insertMenu(){return [
        ['插入表格',()=>chooseTable(selectedPart)],
        ...(!internal?[['插入交叉引用',()=>visualPick(s=>{const m=[...s.matchAll(refPattern())][0];if(m)insertInline(visualRef(m[1],m[2]))})]]:[])
    ]}
    root._contentInsertMenu=e=>{
        const cards=[...body.children],clicked=e.target.closest('.visualCard'),area=e.target.closest('.richText');
        const card=clicked&&body.contains(clicked)?clicked:cards.filter(c=>c.getBoundingClientRect().top<=e.clientY).at(-1)||cards[0];
        const anchor=card?._part||parts.at(-1);
        const range=activeMixed()||(getSelection()?.rangeCount?getSelection().getRangeAt(0):null);
        const caret=area&&range&&area.contains(range.commonAncestorContainer)?range.cloneRange():null;
        const hit=!e.useCurrentSelection&&area&&document.caretRangeFromPoint?.(e.clientX,e.clientY);
        const position=caret&&!caret.collapsed?caret:hit&&area.contains(hit.startContainer)&&!hit.startContainer.parentElement?.closest('math-field')?hit:caret;
        const formulas=e.target.closest('math-field')?[]:[
            ['添加公式',()=>addFormula(area,position,anchor)],
            ...(area?[['添加独立公式',()=>addFormula(null,null,anchor,true)]]:[])
        ];
        return [...objectDeleteMenu(e),...(e.preview?[]:card?._tableMenu?.(e)||[]),...(card?._subfigureCaptionMenu?.(e)||[]),...formulas,
            ...(e.mobileToolbar&&['text','figure'].includes(anchor?.kind)&&!e.target.closest('math-field')?[['插入图片',()=>chooseImages(anchor)]]:[]),
            ...(card?._figureEmptyRowMenu?.(e)||[]),...insertMenu().map(([name,action])=>[name,()=>{
            clearMixed();
            selectedPart=anchor;focused=area&&root.contains(area)?area:null;selection=focused?caret:null;
            action()
        }])]
    };
    root._blankMenu=e=>{
        const cards=[...body.children];const before=cards.filter(c=>c.getBoundingClientRect().top<=e.clientY).at(-1);
        selectedPart=(before||cards[0])?._part||parts.at(-1);
        focused=null;selection=null;
        return [...insertMenu(),...(root._sectionMenu?root._sectionMenu():[]),['撤销',()=>toolbarUndo(false)],['重做',()=>toolbarUndo(true)]]
    };
    root._insertBoundAnnotation=(id,binding)=>{
        const {area,range,end,mode}=binding;
        if(!root.isConnected||!area.isConnected||!root.contains(area)||!area.contains(range.startContainer))return false;
        const endArea=end&&((end.startContainer.nodeType===1?end.startContainer:end.startContainer.parentElement).closest('.richText'));
        if(mode==='selection'&&(!endArea||!root.contains(endArea)))return false;
        const p=area.closest('.visualCard')?._part,q=endArea?.closest('.visualCard')?._part;
        if(p?.kind!=='text'||mode==='selection'&&q?.kind!=='text')return false;
        try{if(mode==='selection')end.cloneRange().insertNode(visualRef('endembed',id));
            range.cloneRange().insertNode(visualRef('embed',id));
            readProse(area);if(q&&q!==p)readProse(endArea);flush();return true
        }catch(err){console.warn(err);return false}
    };
    context(root,e=>root._blankMenu(e));
    function headingInput(e,area,p){
        const enter=e.inputType==='insertParagraph';
        if(!enter&&!(e.inputType==='insertText'&&e.data===' '))return;
        if(e.defaultPrevented||!e.cancelable||e.isComposing||e.target!==area||!canEditControl(area))return;
        const s=getSelection(),index=parts.indexOf(p);
        if(!s?.isCollapsed||!area.contains(s.anchorNode)||index<0)return;
        let line=s.anchorNode;
        while(line!==area&&line.parentNode!==area)line=line.parentNode;
        if(line===area||line.nodeType===Node.TEXT_NODE)line=area;
        const formatted=line.querySelector(':scope > :not(br)');
        if(formatted&&enter)return;
        const range=s.getRangeAt(0).cloneRange();range.setStart(line,0);
        const match=range.toString().match(enter?/^(#{1,6})[ \u00a0]+(.+)$/:/^(#{1,6})$/);
        if(!match||enter&&range.toString()!==line.textContent)return;
        const side=before=>{
            if(line===area)return '';
            const box=area.cloneNode(false),r=document.createRange();r.selectNodeContents(area);
            if(before)r.setEndBefore(line);else r.setStartAfter(line);
            box.append(r.cloneContents());return richMarkdown(box)
        };
        const join=items=>items.filter(x=>x.trim()).join('\n\n');
        const before=join([...parts.slice(0,index).map(x=>x.raw),side(true)]);
        // Rich content belongs in the body. A title input only holds plain text.
        const source=formatted?richMarkdown(line):'';
        if(formatted&&!source.startsWith(match[1]))return;
        const after=join([source.slice(match[1].length),side(false),...parts.slice(index+1).map(x=>x.raw)]);
        const title=formatted?'':line.textContent.slice(match[1].length).trim();
        const caret=s.getRangeAt(0).getBoundingClientRect();
        const rect=caret.height?caret:line.getBoundingClientRect();
        if(splitAtHeading(find(owner),pi,match[1].length,title,before,after,enter,rect.top+rect.height/2)){
            e.preventDefault();e.stopPropagation()
        }
    }
    function bindRich(area,p){
        if(!internal&&p.kind==='text')area.addEventListener('beforeinput',e=>headingInput(e,area,p));
        area.addEventListener('focusin',()=>{focused=area;selectedPart=p;clearObject()});
        area.addEventListener('keyup',remember);area.addEventListener('pointerup',remember);
        area.addEventListener('paste',e=>{if(!editorEventContext(e)||e.target.closest('math-field'))return;const text=clipboardText(e.clipboardData);
            const tex=formulaClipboardLatex(e.clipboardData,text);
            if(tex){e.preventDefault();e.stopImmediatePropagation();pasteFormula(area,tex,p,text);return}
            if(pasteSubfigure(text,p)){e.preventDefault();e.stopImmediatePropagation();return}
            if(pasteImage(e,p))return;
            if(internal&&/\[\[file:[^\]\n]+\]\]/.test(text)&&!text.includes('\n')&&!annotationClipboardValue(text)){
                e.preventDefault();e.stopImmediatePropagation();pasteInline(area,text);return
            }
            if(rangeNoteClipboardValue(text)){e.preventDefault();e.stopImmediatePropagation();insertPaste(text,p);return}
            if(annotationClipboardValue(text)||(!internal&&singleFileClipboard(text))){e.preventDefault();e.stopImmediatePropagation();if(internal)insertPaste(text,p);else pasteInline(area,text);return}
            const label=text.match(loneAnnotation);
            if(label&&find(label[1])&&label[1]!==owner){e.preventDefault();e.stopImmediatePropagation();pasteInline(area,text.trim());return}
            if(/^:::(equation|figure|table)\s/m.test(text)||(internal&&figureImagePattern().test(text))){e.preventDefault();e.stopImmediatePropagation();insertPaste(text,p);return}
            if(/\[\[(ref|eqref|cite):[^\]\n]+\]\]/.test(text)&&!/\[\[embed:/.test(text)){e.preventDefault();e.stopImmediatePropagation();pasteInline(area,text);return}
            if(/\[\[embed:/.test(text)){e.preventDefault();e.stopImmediatePropagation();insertPaste(text,p);return}
            if(/(?<!\\)\$\$[\s\S]+?\$\$|(?<!\\)\$[^\n$]+?\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)/.test(text)){
                e.preventDefault();e.stopImmediatePropagation();
                const s=getSelection(),r=s?.rangeCount&&area.contains(s.getRangeAt(0).commonAncestorContainer)?s.getRangeAt(0).cloneRange():document.createRange();
                if(!area.contains(r.commonAncestorContainer)){r.selectNodeContents(area);r.collapse(false)}
                replaceMixed(r,text,false,true)
            }
        },true)
        area.addEventListener('copy',e=>{if(e.target.closest('math-field'))return;const s=window.getSelection();if(!s?.rangeCount||s.isCollapsed||!area.contains(s.getRangeAt(0).commonAncestorContainer))return;const clone=s.getRangeAt(0).cloneContents();if(!clone.querySelector('[data-token],math-field'))return;const holder=el('div');holder.append(clone);e.clipboardData.setData('text/plain',objectTransferClipboard(richMarkdown(holder)));e.preventDefault()});
    }
    function objectRaw(p,edit=null){p.raw=':::'+p.kind+' '+p.id+(p.flags?' '+p.flags:'')+'\n'+p.body+'\n:::';flush(edit)}
    let chapterJob=null,chapterTail=null,chapterPendingParts=null,chapterIndicesChanged=false;
    function draw(initial=false){
        if(chapterJob)chapterJob.cancelled=true;chapterJob=null;chapterPendingParts=null;chapterIndicesChanged=false;
        chapterTail?.remove();chapterTail=null;delete root._finishChapterLoading;
        clearMixed();clearObject();body.replaceChildren();focused=null;selection=null;syncEmptyBody();
        // A mixed edit can splice already mounted parts while a chapter is
        // loading. Iterate a stable snapshot so the untouched tail is not skipped.
        const iterator=drawCards([...parts]);
        if(!initial||!progressivePane||parts.length<=12){for(const card of iterator){}refreshObjectAnnotations(root);return}
        chapterPendingParts=new Set(parts);
        const finish=()=>{
            if(chapterJob)chapterJob.cancelled=true;chapterJob=null;chapterPendingParts=null;chapterIndicesChanged=false;
            chapterTail?.remove();chapterTail=null;delete root._finishChapterLoading;
            refreshObjectAnnotations(root);projectLoadedChapter(root);scheduleViewportLines()
        };
        const batch=(all=false)=>{
            const start=performance.now(),mounted=[];let count=0;
            do{
                const next=iterator.next();
                if(next.done){if(chapterIndicesChanged)refreshParagraphIndices();if(chapterTail)projectChapterBatch(root,mounted);finish();return true}
                chapterPendingParts.delete(next.value._part);count++;mounted.push(next.value);refreshObjectAnnotations(next.value,false);
            }while(all||count<8&&performance.now()-start<7);
            if(chapterIndicesChanged)refreshParagraphIndices();
            if(chapterTail){chapterTail.style.minHeight=Math.max(38,Math.min(12000,chapterPendingParts.size*90))+'px';projectChapterBatch(root,mounted)}
            return false
        };
        if(batch())return;
        chapterTail=chapterPlaceholder(chapterPendingParts.size*90);root.append(chapterTail);
        root._finishChapterLoading=()=>batch(true);
        chapterJob=chapterWork(progressivePane,chapterTail,()=>batch())
    }
    function* drawCards(items=parts,before=null){
        let paragraphIndex=0;
            for(const p of items){
            const card=el('section','visualCard');card._part=p;if(p.kind==='text'&&/^(?:\s*\[\[endembed:[^\]\n]+\]\]\s*)+$/.test(p.raw))card.hidden=true;card.addEventListener('pointerdown',e=>{if(e.pointerType==='touch'&&e.target.closest('.academicTableFrame'))return;selectedPart=p;if(e.button===0&&!e.target.closest('.richText,math-field,button,input,textarea,select,.resizeHandle,.visualRef,.figureEmptyRow')){selectObject(p,card);if(p.kind!=='text'&&!e.target.closest('summary'))focusObject()}else if(e.button===0&&!e.target.closest('.resizeHandle'))clearObject()});
            card._selectImage=wrap=>{clearInlineObject();selectedPart=selectedObject=p;for(const c of body.children)c.classList.remove('selectedObject');document.querySelectorAll('.selectedImage').forEach(x=>{if(x!==wrap)x.classList.remove('selectedImage')});getSelection()?.removeAllRanges();wrap.classList.add('selectedImage');focusObject()};
            card._selectWhole=()=>{selectedPart=p;selectObject(p,card);focusObject()};
            if(p.kind==='figure')card.addEventListener('contextmenu',e=>{if(!e.target.closest('.resizeImage,.richText,.visualRef,button'))card._selectWhole()},true);
            const head=el('div','visualCardHead'),handle=el('span','visualHandle','⠿');handle.draggable=true;handle.title='拖动调整顺序';
            const title=p.kind==='text'?'正文':p.kind==='equation'?'公式':p.kind==='figure'?'图片':'表格';
            if(p.id)card.dataset.object=p.id;card.classList.add('part-'+p.kind);
            if(p.kind==='text')paragraphIndex=indexParagraphs(card,paragraphIndex);
            head.append(handle,el('span','small partLabel',p.kind==='text'?'':title),el('div','spacer'));
            if(p.id&&!internal){const t=resolve(p.id);head.append(el('span','visualNum small',t?.number||''))}
            const content=el('div','visualCardContent');
            const foldKey=p.id?'object:'+owner+':'+p.id:null;
            const fold=btn('▾',()=>card._setFolded(!content.hidden),'partFold');fold.title='折叠／展开';
            card._setFolded=(state,persist=true)=>{content.hidden=!!state;p.folded=!!state;fold.textContent=state?'▸':'▾';card.classList.toggle('folded',!!state);if(persist&&pi!=null&&foldKey)setPageFold(pi,foldKey,!!state)};
            let extra=[];
            function partMenu(){selectedPart=p;remember();const target=p.id&&resolve(p.id);
                return [...(target?refMenu(target):[]),...(p.kind==='text'?[['粗体',()=>format('bold')],['斜体',()=>format('italic')]]:[]),...extra,...insertMenu(),[content.hidden?'展开内容':'折叠内容',()=>fold.click()],['上移',()=>shift(p,-1)],['下移',()=>shift(p,1)],['删除内容块',()=>removePart(p)]]
            }
            head.append(fold);
            if(p.kind==='text'){head.classList.add('textPartTools');card.append(content,head)}else card.append(head,content);card._setFolded(pi!=null&&foldKey?pageFoldState(pi).has(foldKey):!!p.folded,false);
            card._menu=partMenu;context(card,partMenu);
            handle.addEventListener('dragstart',e=>{e.dataTransfer.setData('application/x-workbench-part',String(parts.indexOf(p)));e.dataTransfer.effectAllowed='move'});
            card.addEventListener('dragover',e=>{if(e.dataTransfer.types.includes('application/x-workbench-part'))e.preventDefault()});
            card.addEventListener('drop',e=>{if(!e.dataTransfer.types.includes('application/x-workbench-part'))return;e.preventDefault();const from=+e.dataTransfer.getData('application/x-workbench-part'),to=parts.indexOf(p);if(from!==to&&parts[from]){const a=parts.splice(from,1)[0];parts.splice(to,0,a);draw();flush()}});
            if(p.kind==='text'){
                const anchor=p.raw.match(loneAnnotation);
                if(anchor&&deletedAnnotationTargets.has(anchor[1]))card.hidden=true;
                const area=visualRich(p.raw,(edit,type)=>commitProse(area,edit,type),false,internal);bindRich(area,p);content.append(area)
            }else if(p.kind==='equation'){
                const field=visualMath(p.body.trim(),true,value=>{p.body=value;objectRaw(p)},internal);content.append(field);
                field.addEventListener('focusin',()=>{clearMixed();clearObject();selectedPart=p});
                card._leaveDisplayMath=backwards=>leaveDisplayMath(p,backwards);
                extra=[['公式输入工具',()=>{activateFormulaEditor(field);focusEditorControl(field);showMathPalette(field)}],...(!mobileMathQuery.matches?[['数学键盘',()=>{focusEditorControl(field);window.mathVirtualKeyboard?.show()}]]:[]),['复制公式',()=>copy(p.body)]]
            }else if(p.kind==='figure'){
                const lines=p.body.split('\n'),caption=lines.shift()||'',rest=lines.join('\n').trim();
                const cap=visualRich(caption,edit=>{p.body=richMarkdown(cap).replace(/\n+/g,' ')+'\n\n'+imageSource;objectRaw(p,edit)},true,internal);
                let imageSource=normalizeFigureImages(rest,p.id);
                const imgs=el('div','visualImages');
                const imageId=mark=>[...mark.matchAll(figureImagePattern())][0][3].match(/(?:^|\s)wb-id:([^\s"]+)/)[1];
                function saveImages(edit=null){p.body=richMarkdown(cap).replace(/\n+/g,' ')+'\n\n'+imageSource;objectRaw(p,edit)}
                function setCaption(id,value,edit=null){
                    let index=0;
                    imageSource=imageSource.replace(figureImagePattern(),(m,alt,url,title)=>{
                        const current=figureImageId(title,p.id,index++);
                        return current===id?subfigureCaptionMarkup(alt,url,title,id,value):m
                    });
                    saveImages(edit)
                }
                card._subfigureCaptionMenu=e=>{
                    const wrap=e.target.closest('.resizeImage[data-subfigure]')||imgs.querySelector('.selectedImage');
                    if(!wrap||!imgs.contains(wrap))return [];
                    const id=wrap.dataset.subfigure,mark=[...imageSource.matchAll(figureImagePattern())].find((m,i)=>figureImageId(m[3],p.id,i)===id);
                    if(!mark)return [];
                    const value=subfigureCaption(mark[3]);
                    const apply=(next,focus=false)=>{
                        if(!canEditControl(root))return;
                        setCaption(id,next);displayImages();clearObject();
                        const current=[...imgs.querySelectorAll('.resizeImage')].find(w=>w.dataset.subfigure===id);
                        if(focus)current?.querySelector('.subfigureCaptionInput')?.focus({preventScroll:true});
                        else if(current)card._selectImage(current)
                    };
                    return [[value===null?'添加子图题':'编辑子图题',()=>apply(value??'',true)],
                        ...(value!==null?[['仅显示子图编号',()=>apply('')],['删除子图题',()=>apply(null)]]:[])]
                };
                function updateRows(rows,selectId=null,focusSlot=null){
                    imageSource=rows.map(r=>r.length?r.join(' '):'<br>').join('\n\n');
                    saveImages();clearObject();displayImages();
                    if(selectId){const w=[...imgs.querySelectorAll('.resizeImage')].find(w=>w.dataset.subfigure===selectId);if(w)card._selectImage(w)}
                    if(focusSlot)(imgs.querySelector(focusSlot)||root).focus({preventScroll:true});
                    else if(!selectId)root.focus({preventScroll:true})
                }
                function splitRow(r,i){
                    const rows=figureImageRows(imageSource);if(!canEditControl(root)||!rows||i<=0||i>=rows[r]?.length)return;
                    rows.splice(r,1,rows[r].slice(0,i),rows[r].slice(i));updateRows(rows,null,'.figureRowBreak[data-row="'+r+'"]')
                }
                function joinRows(r){
                    const rows=figureImageRows(imageSource);if(!canEditControl(root)||!rows?.[r+1])return;
                    const i=rows[r].length;rows.splice(r,2,[...rows[r],...rows[r+1]]);updateRows(rows,null,'.figureImageGap[data-row="'+r+'"][data-slot="'+i+'"]')
                }
                function insertEmptyRow(r){
                    const rows=figureImageRows(imageSource);if(!canEditControl(root)||!rows)return;
                    rows.splice(r+1,0,[]);updateRows(rows,null,'.figureEmptyRow[data-row="'+(r+1)+'"]')
                }
                function removeEmptyRow(r){
                    const rows=figureImageRows(imageSource);if(!canEditControl(root)||!rows?.[r]||rows[r].length)return;
                    rows.splice(r,1);updateRows(rows,null,'.figureEmptyRow[data-row="'+Math.min(r,rows.length-1)+'"]')
                }
                card._figureEmptyRowMenu=e=>{
                    const rows=figureImageRows(imageSource);if(!rows)return [];
                    const slot=e.target.closest('[data-row]'),r=slot&&imgs.contains(slot)?Number(slot.dataset.row):rows.length-1;
                    return [['插入空行',()=>insertEmptyRow(r)],...(rows[r]&&!rows[r].length?[['删除空行',()=>removeEmptyRow(r)]]:[])]
                };
                function slotButton(cls,r,i,label,action){
                    const b=el('button',cls);b.type='button';b.dataset.row=r;b.dataset.slot=i;b.title=label;b.setAttribute('aria-label',label);
                    b.addEventListener('pointerdown',e=>{e.stopPropagation();clearObject();clearMixed()});
                    b.addEventListener('focus',()=>{clearObject();clearMixed()});
                    b.addEventListener('click',e=>{e.stopPropagation();if(!canEditControl(root))return;if(b._armed)action();else{b._armed=true;b.focus({preventScroll:true})}});
                    b.addEventListener('blur',()=>{b._armed=false});
                    b.addEventListener('keydown',e=>{
                        if(!canEditControl(root))return;
                        if(cls==='figureRowBreak'&&editorEnterAction(e)==='break'){e.preventDefault();e.stopPropagation();insertEmptyRow(r);return}
                        if(cls==='figureRowBreak'?['Backspace','Delete'].includes(e.key):editorEnterAction(e)==='break'){e.preventDefault();e.stopPropagation();action()}
                    });
                    return b
                }
                function dragImage(e,wrap,handle){
                    if(e.button!==0||!canEditControl(root)||(!handle&&e.pointerType==='touch'))return;
                    const id=wrap.dataset.subfigure,startX=e.clientX,startY=e.clientY;
                    let moved=false,target=null;
                    const dragTarget=e.currentTarget,marker=el('div','figureDropMarker');
                    function move(ev){
                        if(!moved&&Math.hypot(ev.clientX-startX,ev.clientY-startY)<6)return;
                        if(!moved){moved=true;card._selectImage(wrap);wrap.classList.add('figureDragging');imgs.append(marker);dragTarget.setPointerCapture?.(e.pointerId)}
                        ev.preventDefault();const rect=imgs.getBoundingClientRect(),rowEls=[...imgs.querySelectorAll(':scope > .figureImageRow')];
                        if(ev.clientX<rect.left-24||ev.clientX>rect.right+24||ev.clientY<rect.top-28||ev.clientY>rect.bottom+28){target=null;marker.hidden=true;return}
                        marker.hidden=false;
                        const rowIndex=rowEls.findIndex(row=>{const b=row.getBoundingClientRect();return ev.clientY>=b.top&&ev.clientY<=b.bottom});
                        if(rowIndex<0){
                            let i=rowEls.findIndex(row=>ev.clientY<row.getBoundingClientRect().top);if(i<0)i=rowEls.length;
                            const y=i===0?rowEls[0].getBoundingClientRect().top:i===rowEls.length?rowEls.at(-1).getBoundingClientRect().bottom:(rowEls[i-1].getBoundingClientRect().bottom+rowEls[i].getBoundingClientRect().top)/2;
                            target={newRow:i};Object.assign(marker.style,{left:'0px',top:(y-rect.top)+'px',width:'100%',height:'3px'});return
                        }
                        const row=rowEls[rowIndex],items=[...row.querySelectorAll(':scope > .resizeImage')],rb=row.getBoundingClientRect();
                        let i=items.findIndex(w=>{const b=w.getBoundingClientRect();return ev.clientX<b.left+b.width/2});if(i<0)i=items.length;
                        const x=!items.length?rb.left+rb.width/2:i===items.length?items.at(-1).getBoundingClientRect().right:items[i].getBoundingClientRect().left;
                        target={row:rowIndex,index:i};Object.assign(marker.style,{left:(x-rect.left)+'px',top:(rb.top-rect.top)+'px',width:'3px',height:rb.height+'px'})
                    }
                    function finish(ev){
                        document.removeEventListener('pointermove',move,true);document.removeEventListener('pointerup',finish,true);document.removeEventListener('pointercancel',finish,true);
                        marker.remove();wrap.classList.remove('figureDragging');
                        if(!moved||ev.type==='pointercancel'||!target||!canEditControl(root))return;
                        const rows=figureImageRows(imageSource),r=rows?.findIndex(row=>row.some(m=>imageId(m)===id));if(r==null||r<0)return;
                        const sourceRow=rows[r],i=sourceRow.findIndex(m=>imageId(m)===id),mark=sourceRow.splice(i,1)[0];
                        if(target.newRow!=null)rows.splice(target.newRow,0,[mark]);
                        else rows[target.row].splice(target.row===r&&target.index>i?target.index-1:target.index,0,mark);
                        if(!sourceRow.length)rows.splice(rows.indexOf(sourceRow),1);
                        updateRows(rows,id)
                    }
                    document.addEventListener('pointermove',move,{capture:true,passive:false});document.addEventListener('pointerup',finish,true);document.addEventListener('pointercancel',finish,true)
                }
                function displayImages(){
                    imgs.replaceChildren();
                    const rows=figureImageRows(imageSource),resize=(src,w,index,widths)=>{
                        const changed=new Map(widths||[[index,w]]);let i=-1;
                        imageSource=imageSource.replace(figureImagePattern(),(m,alt,url,title)=>{i++;return changed.has(i)?figureImageMarkup(alt,url,(title||'').replace(/(?:^|\s)wb-width:[^\s"]+/g,'')+' wb-width:'+changed.get(i),figureImageId(title,p.id,i)):m});
                        saveImages()
                    };
                    if(rows){
                        imgs.classList.add('figureImageRows');let offset=0;
                        rows.forEach((marks,r)=>{
                            const row=el('div','figureImageRow'+(!marks.length?' figureEmptyRow':'')),tmp=el('div'),base=offset;
                            row.dataset.row=r;
                            if(!marks.length){
                                row.tabIndex=0;row.setAttribute('role','button');row.setAttribute('aria-label','图片空行');
                                row.addEventListener('focus',()=>{selectedPart=p;clearMixed();clearObject();getSelection()?.removeAllRanges()});
                                row.addEventListener('pointerdown',()=>row.focus({preventScroll:true}));
                                row.addEventListener('keydown',e=>{
                                    if(!canEditControl(root)||!(editorEnterAction(e)==='break'||['Backspace','Delete'].includes(e.key)))return;
                                    e.preventDefault();e.stopPropagation();if(e.key==='Enter')insertEmptyRow(r);else removeEmptyRow(r)
                                });
                            }
                            markdown(marks.join(' '),tmp,(src,w,i,widths)=>resize(src,w,base+i,widths));
                            const wraps=[...tmp.querySelectorAll('.resizeImage')];
                            const widths=figureRowWidths(wraps.map(w=>w._getImageWidth()));
                            figureRowGapStyle(row,wraps.length);
                            wraps.forEach((wrap,i)=>{
                                row.append(wrap);wrap.dataset.row=r;wrap.dataset.slot=i;
                                wrap._figureSourceWidth=wrap._getImageWidth();wrap._setImageWidth(widths[i]);
                                if(i>0)wrap.append(slotButton('figureImageGap',r,i,'\u63d2\u5165\u6362\u884c',()=>splitRow(r,i)));
                                const handle=el('button','figureDragHandle','\u283f');handle.type='button';handle.title='\u62d6\u52a8\u56fe\u7247';handle.setAttribute('aria-label',handle.title);
                                handle.addEventListener('pointerdown',e=>{e.stopPropagation();e.preventDefault();dragImage(e,wrap,true)});
                                wrap.append(handle);wrap.querySelector('img').addEventListener('pointerdown',e=>dragImage(e,wrap,false))
                            });
                            imgs.append(row);offset+=marks.length;
                            if(r<rows.length-1){const b=slotButton('figureRowBreak',r,0,'\u5220\u9664\u6362\u884c (Backspace / Delete)',()=>joinRows(r));b.textContent='\u21b5';imgs.append(b)}
                        })
                    }else{imgs.classList.remove('figureImageRows');markdown(imageSource,imgs,resize)}
                    const records=[...imageSource.matchAll(figureImagePattern())];
                    [...imgs.querySelectorAll('.resizeImage')].forEach((wrap,i)=>{
                        const m=records[i];if(!m)return;
                        wrap.dataset.imageIndex=i;
                        const id=figureImageId(m[3],p.id,i);wrap.dataset.object=id;wrap.dataset.subfigure=id;wrap.title=internal?(m[1]||'图片'):'子图 '+(resolve(id)?.number||subfigureLetter(i));
                        if(!internal)wrap._replaceImage=url=>{
                            if(!imgs.contains(wrap)||!canEditControl(root))return false;
                            const img=wrap.querySelector('img'),previous=assetSource(img);
                            let index=0;
                            const next=imageSource.replace(figureImagePattern(),(mark,alt,src,title)=>{
                                const current=figureImageId(title,p.id,index++);
                                return current===id&&src===previous?figureImageMarkup(alt,url,title,id):mark
                            });
                            if(next===imageSource)return false;
                            imageSource=next;saveImages();
                            img.src=nativeImageURL(url);prepareLazyImage(img)
                            return true
                        };
                        const value=subfigureCaption(m[3]);
                        if(records.length>1||value!==null){
                            const line=subfigureCaptionLine(i,null);
                            {
                                const field=el('textarea','subfigureCaptionInput');field.rows=1;field.cols=1;
                                let savedValue=value;
                                field.value=value??'';field.placeholder='输入子图题';field.setAttribute('aria-label','子图题 ('+subfigureLetter(i)+')');field._noteEditor=internal;field.spellcheck=false;
                                setEditorControlMode(field);
                                line.addEventListener('pointerdown',e=>{if(e.button===0&&canEditControl(field)&&e.target!==field){e.stopPropagation();if(e.pointerType==='mouse'){e.preventDefault();line.setPointerCapture(e.pointerId)}}});
                                line.addEventListener('click',e=>{if(canEditControl(field)&&e.target!==field){e.stopPropagation();focusEditorControl(field,{preventScroll:true})}});
                                field.addEventListener('focusin',()=>{clearMixed();clearObject();selectedPart=p});
                                field.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();e.stopPropagation();field.blur()}});
                                bindCommittedTextInput(field,edit=>{
                                    const value=field.value.replace(/\r?\n/g,' ');
                                    if(value!==field.value){const a=field.selectionStart,b=field.selectionEnd;field.value=value;field.setSelectionRange(a,b)}
                                    if(value===(savedValue??''))return;
                                    savedValue=value;
                                    setCaption(id,value,edit)
                                });
                                const updatePreview=()=>{
                                    line.querySelector('.subfigureCaptionText')?.remove();
                                    if(field.value)field.before(subfigureCaptionText(field.value))
                                };
                                line.append(field);
                                field.addEventListener('blur',updatePreview);
                                updatePreview()
                            }
                            wrap.append(line)
                        }
                        wrap.addEventListener('contextmenu',e=>{if(!e.target.closest('.subfigureCaptionInput'))card._selectImage(wrap)},true)
                    });
                    if(!imgs.querySelector('img'))imgs.append(btn('添加图片',()=>chooseImages(p),'emptyFigureAdd'));
                    refreshObjectAnnotations(card)
                }
                card._appendImageMarkup=markups=>{
                    const rows=figureImageRows(imageSource);
                    if(rows){
                        const selected=imgs.querySelector('.selectedImage'),blank=imgs.querySelector('.figureEmptyRow:focus'),r=blank?Number(blank.dataset.row):selected?Number(selected.dataset.row):rows.length-1,i=selected?Number(selected.dataset.slot)+1:rows[r]?.length||0;
                        if(rows[r])rows[r].splice(i,0,...markups);else rows.push(markups);
                        updateRows(rows)
                    }else{imageSource=[imageSource,...markups].filter(Boolean).join('\n\n');saveImages();displayImages()}
                };
                card._imageKey=key=>{
                    const wrap=imgs.querySelector('.selectedImage'),rows=figureImageRows(imageSource);if(!wrap||!rows)return false;
                    const r=Number(wrap.dataset.row),i=Number(wrap.dataset.slot),before=key==='ArrowLeft',after=key==='ArrowRight';
                    if(key==='Enter'){if(i+1<rows[r].length)splitRow(r,i+1);else insertEmptyRow(r);return true}
                    if(before||after){
                        const slot=before?i:i+1,selector=slot>0&&slot<rows[r].length?'.figureImageGap[data-row="'+r+'"][data-slot="'+slot+'"]':'.figureRowBreak[data-row="'+(before?r-1:r)+'"]';
                        const b=imgs.querySelector(selector);if(b){b.focus({preventScroll:true});return true}
                    }
                    return false
                };
                card._appendImages=images=>card._appendImageMarkup(images.map(imageMarkup));
                card._clipboardRaw=()=>(':::figure '+p.id+(p.flags?' '+p.flags:'')+'\n'+richMarkdown(cap).replace(/\n+/g,' ')+'\n\n'+imageSource+'\n:::');
                card._selectedImageRaw=()=>{
                    const wrappers=[...imgs.querySelectorAll('.resizeImage')],index=wrappers.findIndex(w=>w.classList.contains('selectedImage'));
                    return index<0?null:[...imageSource.matchAll(figureImagePattern())][index]?.[0]||null
                };
                card._deleteImage=wrap=>{
                    const index=[...imgs.querySelectorAll('.resizeImage')].indexOf(wrap);
                    if(index<0)return false;
                    const rows=figureImageRows(imageSource);
                    if(rows){const r=Number(wrap.dataset.row);rows[r].splice(Number(wrap.dataset.slot),1);if(!rows[r].length)rows.splice(r,1);updateRows(rows);return true}
                    let i=-1;imageSource=imageSource.replace(figureImagePattern(),m=>++i===index?'':m).trim();
                    p.body=p.body.split('\n')[0]+'\n\n'+imageSource;objectRaw(p);displayImages();clearObject();root.focus({preventScroll:true});return true
                };
                bindRich(cap,p);content.append(imgs,cap);
                extra=[['添加图片',()=>chooseImages(p)]];
                displayImages()
            }else if(p.kind==='table'&&tableData(p.body)){
                extra=editAcademicTable(p,content,card,root,internal,bindRich,objectRaw);
            }else if(p.kind==='table'){
                const lines=p.body.split('\n'),caption=lines.shift()||'',rest=lines.join('\n').trim();
                const cap=visualRich(caption,edit=>commitTable(edit),true,internal);const wrap=el('div','tablescroll');const table=el('table','visualTable');wrap.append(table);
                let rows=rest.split('\n').filter(s=>s.trim().startsWith('|')).map(s=>s.trim().replace(/^\||\|$/g,'').split(/(?<!\\)\|/).map(x=>x.trim()));if(rows.length>1&&rows[1].every(x=>/^:?-+:?$/.test(x)))rows.splice(1,1);
                if(!rows.length){rows=[['项目','数值'],['','']];content.append(el('p','muted','原表格存在复杂内容，未修改时保持原始数据；如需改表请核对预览。'))}
                const cols=Math.max(1,...rows.map(x=>x.length));rows=rows.map(r=>Array.from({length:cols},(_,i)=>r[i]||''));
                function commitTable(edit=null){p.body=richMarkdown(cap).replace(/\n+/g,' ')+'\n\n'+[rows[0],rows[0].map(()=> '---'),...rows.slice(1)].map(r=>'| '+r.map(x=>x.replace(/\n+/g,' ').replace(/(?<!\\)\|/g,'\\|')).join(' | ')+' |').join('\n');objectRaw(p,edit)}
                function tableDraw(){table.replaceChildren();rows.forEach((row,i)=>{const tr=el('tr');row.forEach((value,j)=>{const td=el(i===0?'th':'td');const cell=visualRich(value,edit=>{rows[i][j]=richMarkdown(cell);commitTable(edit)},true,internal);bindRich(cell,p);td.append(cell);tr.append(td)});table.append(tr)})}
                bindRich(cap,p);content.append(cap,wrap);extra=[['添加行',()=>{rows.push(rows[0].map(()=>''));tableDraw();commitTable()}],['添加列',()=>{rows.forEach(r=>r.push(''));tableDraw();commitTable()}]];tableDraw()
            }
            body.insertBefore(card,before);yield card
        }
    }
    function shift(p,d){const i=parts.indexOf(p),j=i+d;if(j>=0&&j<parts.length){[parts[i],parts[j]]=[parts[j],parts[i]];draw();flush()}}
    root.addEventListener('dragover',e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault()});
    root.addEventListener('drop',e=>{if(e.dataTransfer.files.length){e.preventDefault();const dest=e.target.closest('.visualCard')?._part;uploadImages([...e.dataTransfer.files],dest||selectedPart)}});
    function objectClipboardData(p,card,cut){
        const image=card._selectedImageRaw?.(),target=image?card.querySelector('.selectedImage'):card;
        let text;
        if(image){
            const m=[...image.matchAll(figureImagePattern())][0];
            const markup=cut?image:figureImageMarkup(m[1],m[2],m[3],'subfig-'+uid());
            text=':::subfigure\n'+markup+'\n:::'
        }else{
            const raw=card._clipboardRaw?.()||p.raw;
            text=cut?raw:remapCopiedObjects(raw,owner,true)
        }
        return {text:objectTransferClipboard(text),remove:()=>deleteObject(target,true)};
    }
    function objectClipboard(e,cut){
        if(!editorEventContext(e))return;
        if(cut&&!canEditControl(root)){e.preventDefault();return}
        const inline=inlineObjectClipboard();if(inline&&e.clipboardData){e.clipboardData.setData('text/plain',inline);localClipboard=inline;localClipboardPreferred=false;e.preventDefault();e.stopPropagation();return}
        if(!selectedObject||(e.target!==rangeInput&&e.target.closest('.richText,math-field,input,textarea'))||!e.clipboardData)return;
        const p=selectedObject,card=[...body.children].find(c=>c._part===p);if(!card)return;
        const data=objectClipboardData(p,card,cut);
        e.clipboardData.setData('text/plain',data.text);localClipboard=data.text;localClipboardPreferred=false;e.preventDefault();e.stopPropagation();
        if(cut){data.remove();showToast('已剪切，粘贴将保留原引用')}
        else showToast('已复制，粘贴将生成新 ID')
    }
    root._clipboardMenu=e=>{
        const field=e.target.closest('.subfigureCaptionInput');
        if(field){
            const a=field.selectionStart,b=field.selectionEnd;
            const put=value=>{if(!canEditControl(field)||!field.isConnected)return;preserveClipboardViewport(field);focusEditorControl(field,{preventScroll:true});field.setRangeText(value.replace(/\r?\n/g,' '),a,b,'end');field.dispatchEvent(new Event('input',{bubbles:true}))};
            return [['剪切',async()=>{if(!canEditControl(field))return;await writeEditorClipboard(field.value.slice(a,b));put('')},a===b],
                ['复制',()=>writeEditorClipboard(field.value.slice(a,b)),a===b],
                ['粘贴',async()=>{const value=await readEditorClipboard();if(value!=null)put(value)}]]
        }
        const inline=inlineObjectClipboard();if(inline&&e.target.closest('.selectedInlineObject')===selectedInline){
            const field=selectedInline.querySelector('math-field'),items=[['复制',()=>writeEditorClipboard(inline)]];
            if(field)items.push(formulaImageMenuItem(field.dataset.tex??field.value));
            return items
        }
        if(!canEditControl(root)){
            const r=root._readSelectionRange();
            if(r){
                const items=[['剪切',()=>{},true],['复制',()=>writeEditorClipboard(root._readSelectionClipboard(r))],['粘贴',()=>{},true]];
                if(!localRangeArea(r)){const binding=root._rangeAnnotationBinding(r);if(binding)items.push(['新建批注',()=>newAnnotation(binding,e)])}
                return items
            }
        }
        const multi=clipboardRange();if(multi)return mixedMenu(multi,localRangeArea(multi)?null:e);
        const card=e.target.closest('.visualCard'),p=card?._part||(e.target===root&&Number.isFinite(e.clientY)?cards().filter(c=>c.getBoundingClientRect().top<=e.clientY).at(-1)?._part||parts[0]:selectedPart);
        const area=e.target.closest('.richText'),math=e.target.closest('math-field');
        const wrap=e.target.closest('.resizeImage');
        if(!e.preview){
            if(wrap&&card?._selectImage)card._selectImage(wrap);
            else if(card&&p.kind!=='text'&&!area&&!math&&!e.target.closest('.academicTableFrame'))card._selectWhole();
        }
        const s=getSelection(),prior=e.useCurrentSelection?null:previousContextSelection;
        let r=prior&&Date.now()-prior.time<2000&&Math.hypot(e.clientX-prior.x,e.clientY-prior.y)<32?prior.range:s?.rangeCount?s.getRangeAt(0).cloneRange():null;
        if(!area||!r||!area.contains(r.commonAncestorContainer))r=null;
        if(area&&!r){r=document.createRange();r.selectNodeContents(area);r.collapse(false)}
        const restore=()=>{if(!area?.isConnected||!r||!area.contains(r.commonAncestorContainer))return false;focusEditorControl(area,{preventScroll:true});s.removeAllRanges();s.addRange(r);return true};
        const selected=!!r&&!r.collapsed;
        const text=()=>{const holder=el('div');holder.append(r.cloneContents());return richMarkdown(holder)};
        const object=!!card&&p.kind!=='text'&&!area&&!math;
        const copyOrCut=async cut=>{
            if(cut&&!requireEditAccess(root))return;
            if(object){const data=objectClipboardData(p,card,cut);await writeEditorClipboard(data.text);if(cut){preserveClipboardViewport(root);data.remove()}return}
            if(math){const value=math.selectionIsCollapsed?math.value:math.getValue(math.selection,'latex');if(!value||cut&&math.selectionIsCollapsed)return;await writeEditorClipboard(formulaClipboardText(value));if(cut&&canEditControl(root)&&math.isConnected){preserveClipboardViewport(math);math.executeCommand?.('deleteBackward');math.dispatchEvent(new Event('input',{bubbles:true}))}return}
            if(!selected)return;await writeEditorClipboard(objectTransferClipboard(text()));if(cut&&canEditControl(root)){preserveClipboardViewport(root);if(restore()){document.execCommand('delete');area.dispatchEvent(new Event('input',{bubbles:true}))}}
        };
        const paste=async()=>{
            if(!requireEditAccess(root))return;
            const value=await readEditorClipboard();if(!canEditControl(root)||!root.isConnected)return;
            if(!value){
                if(!math&&!localClipboardPreferred)try{
                    const items=await navigator.clipboard.read(),files=[];
                    for(const item of items){const type=item.types.find(t=>['image/png','image/jpeg','image/webp','image/gif'].includes(t));if(type)files.push(new File([await item.getType(type)],'clipboard.'+type.split('/')[1],{type}))}
                    if(files.length){await uploadImages(files,p,true);return}
                }catch{}
                if(value==null)showToast('无法读取剪贴板，请使用系统粘贴');return
            }
            preserveClipboardViewport(root);
            const tex=formulaClipboardLatex(null,value);
            if(math?.isConnected){math.focus({preventScroll:true});math.insert(tex||objectTransferValue(value)?.raw||value,{insertionMode:'replaceSelection',...(tex?{format:'latex'}:{})});math.dispatchEvent(new Event('input',{bubbles:true}));return}
            if(area&&restore()){
                // Reuse the normal paste handlers, including object/ref parsing.
                const data=new DataTransfer();data.setData('text/plain',value);
                area.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));return
            }
            const apply=(raw,cross)=>{const formula=cross?null:formulaClipboardLatex(null,raw);if(formula){pasteFormula(null,formula,p,raw);return}if(!pasteSubfigure(raw,p))insertPaste(raw,p)};
            if(!pasteTransferred(value,apply))apply(value)
        };
        const items=[['剪切',()=>copyOrCut(true),!object&&!selected&&!(math&&!math.selectionIsCollapsed)],['复制',()=>copyOrCut(false),!object&&!selected&&!math],['粘贴',paste]];
        if(math)items.push(formulaImageMenuItem(math.selectionIsCollapsed?(math.dataset.tex??math.value):math.getValue(math.selection,'latex'),math.classList.contains('displayMath')));
        else if(object&&p.kind==='equation')items.push(formulaImageMenuItem(p.body.trim(),true));
        return items
    };
    root.addEventListener('copy',e=>objectClipboard(e,false));
    root.addEventListener('cut',e=>objectClipboard(e,true));
    root.addEventListener('paste',e=>{
        if(e.defaultPrevented||!editorEventContext(e)||e.target.closest('math-field,.subfigureCaptionInput'))return;
        if(pasteImage(e,selectedPart)||e.target.closest('[contenteditable=true],input,textarea'))return;
        const text=clipboardText(e.clipboardData),tex=formulaClipboardLatex(e.clipboardData,text);
        if(tex){e.preventDefault();pasteFormula(null,tex,selectedPart,text);return}
        if(text){e.preventDefault();if(!pasteSubfigure(text,selectedPart))insertPaste(text,selectedPart)}
    });
    let captionTapField=null;
    root.addEventListener('pointerdown',e=>{captionTapField=e.button===0&&e.pointerType==='touch'?e.target.closest('.subfigureCaption')?.querySelector('.subfigureCaptionInput:not([readonly])')||null:null},true);
    root.addEventListener('click',e=>{
        const field=captionTapField;captionTapField=null;
        // Mobile focus can shift the caption before the compatibility click.
        if(field?.isConnected&&!field.readOnly&&field.closest('.resizeImage')?.contains(e.target)){if(document.activeElement!==field)focusEditorControl(field,{preventScroll:true});return}
        if((e.target===root||e.target===body)&&root.classList.contains('trailingBlock')&&canEditControl(root)){
            const last=cards().find(c=>c._part===parts.at(-1));
            if(last&&e.clientY>=last.getBoundingClientRect().bottom&&focusBoundary(parts.length))return
        }
        if(!e.target.closest('.richText,math-field,input,textarea,button,summary,a,img,.resizeHandle,.visualRef,.academicTableFrame')){selectedPart=e.target.closest('.visualCard')?._part||selectedPart;root.focus({preventScroll:true})}
    });
    root.tabIndex=0;draw(true);
    return {root,getValue:value};
}
document.addEventListener('pointerdown',e=>{if(isActionSurface(e.target)||e.pointerType==='touch')return;for(const root of document.querySelectorAll('.visualDocument'))if(!root.contains(e.target)){root._clearObject?.();root._clearMixed?.()}},true);
document.addEventListener('click',e=>{if(e.pointerType!=='touch'||isActionSurface(e.target)||e.target.closest('.rangeHandle')||Date.now()-touchMenuAt<500)return;for(const root of document.querySelectorAll('.visualDocument'))if(!root.contains(e.target)){root._clearObject?.();root._clearMixed?.()}},true);
document.addEventListener('selectionchange',()=>{if(editorComposing)return;for(const root of document.querySelectorAll('.visualDocument'))root._syncNativeRange?.()});
document.addEventListener('compositionend',e=>e.target.closest?.('.visualDocument')?._syncNativeRange?.());
let editorScrollRangeFrame=0;
document.addEventListener('scroll',()=>{if(!editorScrollRangeFrame)editorScrollRangeFrame=requestAnimationFrame(()=>{editorScrollRangeFrame=0;for(const root of document.querySelectorAll('.visualDocument'))root._syncScrollRange?.()})},true);
function editor(n,host,pi,summary=null,progressivePane=null){
    const title=el('input','editableTitle');title.value=n.title||'';title.placeholder='标题';title.setAttribute('aria-label','章节标题');
    setEditorControlMode(title);
    const heading=el(summary?'span':'div','editableHeading');heading.dataset.bindObject=n.id;if(numbers.get(n.id))heading.append(el('span','headingNumber',numbers.get(n.id)));
    function sectionMenu(){return nodeMenu(n)}
    const isBlock=spaceOf(n.id)==='blocks';
    if(!isBlock)heading.append(title);else heading.append(el('div','spacer'));
    heading.append(btn('⋯',e=>menuAt(e,sectionMenu()),'sectionMore'));context(heading,sectionMenu,()=>resolve(n.id),true);
    const doc=visualDocument(n.body,(s,edit,localText)=>{if(s===n.body)return;checkpoint(edit,n.id);n.body=s;change(false,localText&&!isBlock?doc.root:null);if(isBlock)renderNav()},n.id,pi,progressivePane);
    if(!isBlock){
        const addBody=btn('+',e=>{e.preventDefault();e.stopPropagation();doc.root._focusEmptyBody()},'emptyBodyAdd');
        addBody.title='\u6dfb\u52a0\u6b63\u6587';addBody.setAttribute('aria-label',addBody.title);
        heading.insertBefore(addBody,heading.querySelector('.sectionMore'));
        doc.root._emptyBodyChanged=empty=>{addBody.hidden=!empty};
        doc.root._emptyBodyChanged(doc.root.classList.contains('emptySectionBody'));
        const backspaceAtTitleStart=e=>{
            if(e.isComposing||e.keyCode===229||!canEditControl(title)||title.selectionStart!==0||title.selectionEnd!==0)return;
            const numbered=!!numbers.get(n.id);
            if(!numbered&&title.value)return;
            e.preventDefault();e.stopPropagation();
            if(numbered)setSectionNumbered(n,false);
            else removeEmptyHeading(n,pi,title)
        };
        const enterBody=e=>{if(e.isComposing||!canEditControl(title)||e.ctrlKey||e.altKey||e.metaKey)return;e.preventDefault();e.stopPropagation();doc.root._focusBodyStart()};
        title.addEventListener('keydown',e=>{if(e.key==='Backspace'&&!e.ctrlKey&&!e.altKey&&!e.metaKey&&!e.shiftKey)return backspaceAtTitleStart(e);if(e.key==='Enter')enterBody(e)});
        title.addEventListener('beforeinput',e=>{if(!e.cancelable)return;if(e.inputType==='deleteContentBackward')backspaceAtTitleStart(e);else if(['insertParagraph','insertLineBreak'].includes(e.inputType))enterBody(e)})
    }
    bindCommittedTextInput(title,edit=>{if(guestEditor)return;const t=title.value.trim();if(t===n.title)return;checkpoint(edit,n.id);n.title=t;change(false);renderNav();if(summary)summary.querySelector('.childCollapsedTitle').textContent=label(n)});
    doc.root._sectionMenu=sectionMenu;
    if(summary){summary.append(heading);title.addEventListener('click',e=>e.stopPropagation());refreshObjectAnnotations(heading)}else host.append(heading);
    host.append(doc.root);refreshObjectAnnotations(host)
};
function blockLabel(body,limit=36){const t=body.replace(/\[\[file:[a-f0-9]{64}:\d+:([^\]\n]+)\]\]/g,(_,s)=>{try{return decodeURIComponent(s)}catch{return '附件'}}).replace(refPattern(),(m,k,id)=>k==='embed'||k==='endembed'||(k!=='cite'&&db.blocks.some(n=>n.id===id))?'':referenceLabel(k,id)).replace(/!\[[^\]]*\]\([^)]*\)/g,'').replace(/^:::[^\n]*$/gm,'').replace(/^<br>$/gm,'').replace(/\s+/g,' ').trim();return t.slice(0,limit)||'批注'}
function setupNoteResize(d,size,onResize){
    const clamp=(v,min,max)=>Math.round(Math.max(Math.min(min,max),Math.min(v,max)));
    const apply=(w,h)=>{dialog.style.width=clamp(w,220,innerWidth-16)+'px';dialog.style.height=clamp(h,145,innerHeight-16)+'px'};
    apply(size?.width||380,size?.height||210);
    const handle=el('span','noteResizeHandle');handle.setAttribute('role','button');handle.setAttribute('aria-label','拖动调整批注窗口长宽');handle.title='拖动调整长宽';d.append(handle);
    handle.addEventListener('pointerdown',e=>{
        if(e.button!==0)return;e.preventDefault();e.stopPropagation();handle.setPointerCapture(e.pointerId);
        const r=dialog.getBoundingClientRect(),x=e.clientX,y=e.clientY;
        const move=ev=>apply(r.width+ev.clientX-x,r.height+ev.clientY-y);
        const end=()=>{handle.removeEventListener('pointermove',move);handle.removeEventListener('pointerup',end);handle.removeEventListener('pointercancel',end);const box=dialog.getBoundingClientRect();dialog._noteSize={width:Math.round(box.width),height:Math.round(box.height)};onResize?.({...dialog._noteSize})};
        handle.addEventListener('pointermove',move);handle.addEventListener('pointerup',end);handle.addEventListener('pointercancel',end)
    });
}
let textHighlightFrame=0;
function refreshTextAnnotations(){
    if(textHighlightFrame)return;
    textHighlightFrame=requestAnimationFrame(()=>{
        textHighlightFrame=0;
        if(editorComposing)return;
        if(!globalThis.CSS?.highlights||typeof Highlight==='undefined')return;
        const ranges=[];textAnnotationRanges=[];
        for(const doc of paneBox.querySelectorAll('.visualDocument')){
            const cards=[...doc.querySelector(':scope > .visualBody').children];
            const ends=new Map([...doc.querySelectorAll('.annotationEnd')].filter(e=>e.closest('.visualDocument')===doc).map(e=>[e.dataset.token.slice(11,-2),e]));
            for(const chip of doc.querySelectorAll('.inlineAnnotation')){
                if(chip.closest('.visualDocument')!==doc)continue;
                const id=chip.dataset.noteId,end=ends.get(id);
                if(!end||!find(id)||!(chip.compareDocumentPosition(end)&Node.DOCUMENT_POSITION_FOLLOWING))continue;
                const first=cards.indexOf(chip.closest('.visualCard')),last=cards.indexOf(end.closest('.visualCard'));
                if(first<0||last<first)continue;
                for(let i=first;i<=last;i++){
                    const card=cards[i],area=card._part.kind==='text'?card.querySelector('.richText'):null;
                    const range=document.createRange();
                    if(area){range.selectNodeContents(area);if(i===first)range.setStartAfter(chip);if(i===last)range.setEndBefore(end)}
                    else{if(i===first||i===last)continue;range.selectNode(card)}
                    if(range.collapsed||area&&!range.toString().trim()&&!mathAtomsInRange(range,area).length)continue;
                    // Keep atomic objects in the logical range, but paint their card
                    // background instead of a text highlight over replaced elements.
                    if(area)ranges.push(range);
                    textAnnotationRanges.push({chip,range,card,math:area?mathAtomsInRange(range,area):[card]})
                }
            }
        }
        const highlight=new Highlight(...ranges);highlight.priority=-1;CSS.highlights.set('paper-annotation',highlight);syncNoteSelection();
    });
}
function refreshObjectAnnotations(scope=document,refreshText=true){
    if(!db)return;
    if(refreshText)refreshTextAnnotations();
    const selector='.visualCard[data-object],.resizeImage[data-subfigure],.editableHeading[data-bind-object]';
    const objects=[...(scope.matches?.(selector)?[scope]:[]),...scope.querySelectorAll(selector)];
    for(const object of objects){
        const id=object.dataset.object||object.dataset.bindObject;
        const parent=object.matches('.visualCard')?object.querySelector(':scope > .visualCardHead'):object;
        if(!parent)continue;
        const privateObject=!object.matches('.editableHeading')&&object.closest('.visualDocument')?._internalObjects;
        const notes=privateObject?[]:activeAnnotations().flatMap(n=>objectNoteBindings(n).filter(b=>b.targetId===id).map(binding=>({n,binding})));
        let group=parent.querySelector(':scope > .objectNoteMarkers');
        if(!notes.length){group?.remove();continue}
        if(!group){group=el('span','objectNoteMarkers');parent.append(group)}
        const key=notes.map(({n})=>n.id).join('|');
        if(group.dataset.key===key)continue;
        group.dataset.key=key;group.replaceChildren();
        for(const {n,binding} of notes){
            const chip=el('button','objectNoteMarker','※');chip.type='button';
            chip.title='打开批注';chip.setAttribute('aria-label','打开对象批注');chip.dataset.noteId=n.id;chip.dataset.targetId=id;
            setupNoteLabel(chip,n.id,e=>{const current=find(n.id),b=current&&objectNoteBindings(current).find(x=>x.targetId===id);if(current&&b)openAnnotationNote(current,chip,e,b)},()=>{const current=find(n.id);if(!current)return;checkpoint();current.objectBindings=objectNoteBindings(current).filter(x=>x.targetId!==id);change(false)});
            group.append(chip)
        }
    }
}
function refreshFreeNotes(){
    if(!db)return;
    for(const page of paneBox.querySelectorAll('.pane:not(.historicalPane) > .page')){
        const pageId=page.parentElement._readingPane?.id;
        const notes=activeAnnotations().flatMap(n=>freeNotePlacements(n).filter(p=>p.pageId===pageId).map(placement=>({n,placement})));
        let layer=page.querySelector(':scope > .freeNoteLayer');
        if(!notes.length){layer?.remove();continue}
        if(!layer){layer=el('div','freeNoteLayer');page.append(layer)}
        const key=JSON.stringify(notes.map(({n,placement:p})=>[n.id,p.id,p.x,p.y]));
        if(layer.dataset.key===key)continue;
        layer.dataset.key=key;layer.replaceChildren();
        for(const {n,placement:p} of notes){
            const marker=el('button','freeNoteMarker','※');marker.type='button';
            marker.style.left='clamp(0px,'+(p.x*100)+'%,calc(100% - 18px))';marker.style.top='clamp(0px,'+p.y+'px,calc(100% - 18px))';
            marker.dataset.noteId=n.id;marker.dataset.placementId=p.id;marker.title='打开独立批注';marker.setAttribute('aria-label','打开独立批注');
            setupNoteLabel(marker,n.id,e=>{const current=find(n.id),place=current&&freeNotePlacements(current).find(x=>x.id===p.id);if(current&&place)openAnnotationNote(current,marker,e,null,place)},()=>{const current=find(n.id);if(!current)return;checkpoint();current.freePlacements=freeNotePlacements(current).filter(x=>x.id!==p.id);change(false)});
            layer.append(marker)
        }
    }
}
function openAnnotationNote(n,chip,e,objectBinding=null,freePlacement=null){
    if(n?.deletedAt)return;
    if(dialog.open&&dialog._noteId===n.id)return;
    const diffContext=reviewNoteDiffFor(chip,n.id);if(diffContext)reviewSelect(reviewKey('note',n.id),panes.indexOf(diffContext.pane));
    const owner=chip.closest('.visualDocument')?._owner,pane=chip.closest('.pane');
    const anchorRect=()=>{
        if(freePlacement)return freeNoteAnchor(freePlacement,pane);
        if(objectBinding)return objectNoteAnchor(objectBinding.targetId,pane);
        let a=chip.isConnected?chip:null;
        if(!a){const matches=[...paneBox.querySelectorAll('.inlineAnnotation')].filter(x=>x.dataset.token==='[[embed:'+n.id+']]');a=matches.find(x=>x.closest('.pane')===pane)||matches.find(x=>x.closest('.visualDocument')?._owner===owner)||matches[0]}
        return a?.getBoundingClientRect()||null
    };
    const writable=guestOwnsNote(n.id);
    const d=showDialog('',{floating:true,x:e.clientX,y:e.clientY,anchorRect,relativeOffset:freePlacement?.floatOffset||objectBinding?.floatOffset||n.annotation?.floatOffset,onPositionChange:offset=>{if(!writable)return;if(freePlacement){freePlacement.floatOffset=offset;change(false)}else if(objectBinding){objectBinding.floatOffset=offset;change(false)}else if(n.annotation){n.annotation.floatOffset=offset;change(false)}}});
    dialog.classList.add('blankNoteDialog');
    dialog._noteId=n.id;
    const doc=visualDocument(n.body,reviewNoteDraftChanged,n.id),initial=doc.getValue();
    dialog._noteValue=()=>doc.getValue();
    dialog._commitNote=()=>{
        const value=doc.getValue();dialog.close();
        if(writable&&value!==initial){checkpoint(null,n.id);n.body=value;change(false);renderNav()}
        reviewReturnFromNote(pane,chip)
    };
    const attribution=annotationAttribution(n.id);if(attribution)d.append(el('p','annotationAttribution',attribution));d.append(doc.root);attachReviewNoteDiff(doc,diffContext);setupNoteResize(d,n.floatSize,size=>{if(writable){n.floatSize=size;change(false)}});if(!writable)for(const node of doc.root.querySelectorAll('.richText,.editableTitle,.subfigureCaptionInput,math-field'))setEditorControlMode(node);
    const handle=d.querySelector('h2');handle.classList.add('noteWindowHandle');handle.setAttribute('aria-label','选中批注浮窗');
    setupNoteLabel(handle,n.id,()=>{doc.root.querySelector('.richText,math-field')?.focus({preventScroll:true})},chip._detachNote?()=>{closeWorkbenchDialog();if(chip.isConnected)chip._detachNote()}:null,true);
    selectNoteLabel(handle);
}
function newNode(space,parent=null,body='',onCreated=null,options={}){
    if(space==='blocks'?!canEditAnnotation():!requireEditAccess())return;
    if(!dialog.open&&panes[active]?.history)return;
    if(space==='blocks'){
        const d=showDialog('',{...options,floating:true});dialog.classList.add('blankNoteDialog');
        const doc=visualDocument(remapCopiedObjects(body),()=>{},null);
        dialog._commitNote=()=>annotationEdit(()=>{
            const value=remapCopiedObjects(doc.getValue());if(!value.trim()){dialog.close();return}
            checkpoint(null,null,'annotation');const id='block-'+uid(),n={id,parent,level:parent?ancestors(find(parent)).length+2:1,number:'',file:'blocks/'+id+'.md',source:'',order:db.blocks.length,body:value};
            if(options.binding?.mode==='object')n.objectBindings=[{targetId:options.binding.targetId,floatOffset:{...(dialog._relativeOffset||{x:14,y:8})}}];
            else if(options.binding)n.annotation={owner:options.binding.owner.id,floatOffset:{...(dialog._relativeOffset||{x:14,y:8})}};
            else if(options.freePlacement)n.freePlacements=[{...options.freePlacement,floatOffset:{...(dialog._relativeOffset||{x:14,y:8})}}];
            if(dialog._noteSize)n.floatSize={...dialog._noteSize};
            db.blocks.push(n);normalizeOrder(space);dialog.close();change(false);if(onCreated){onCreated(id);renderNav()}else{select(id);renderPanes()}
        });
        d.append(doc.root);setupNoteResize(d);requestAnimationFrame(()=>doc.root.querySelector('.richText')?.focus());return
    }
    createEmptyThesis(parent)
};

