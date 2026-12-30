"""Built-in JSON-to-TeX provider. No document-specific identities or paths."""
import argparse
import contextvars
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor

from PIL import Image
import tables
from document import section_numbered
from document_core import SAFE_ID, safe_id

ROOT = Path(__file__).resolve().parent / 'latex_templates'
IDS = ('article', 'sjtu-doctor')
HEADINGS = ('chapter', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph')
OBJECT = re.compile(r'^:::(equation|figure|table)[ \t]+(\S+)(?:[ \t]+([^\n]*))?\n(.*?)^:::[ \t]*$', re.M | re.S)
IMAGE = re.compile(r'!\[[^\]]*\]\(/assets/([^\s)]+)(?:\s+"([^"]*)")?\)')
REFERENCE = re.compile(r'\[\[(ref|eqref|cite):([^\]\n]+)\]\]')
EMBED = re.compile(r'\[\[(?:embed|endembed):[^\]\n]+\]\]|<!--.*?-->', re.S)
MATH = r'(?<!\\)\$\$.*?(?<!\\)\$\$|(?<!\\)\$[^\n$]*?(?<!\\)\$|\\\[.*?\\\]|\\\(.*?\\\)'
INLINE = re.compile(MATH + r'|\[\[(?:ref|eqref|cite):[^\]\n]+\]\]|\*\*[^*\n]+\*\*|(?<!\*)\*[^*\n]+\*(?!\*)', re.S)
BIB_KEY = re.compile(r'(?im)^[ \t]*@\w+\s*[{(]\s*([^,\s]+)\s*,')
ESC = {'\\':r'\textbackslash{}','{':r'\{','}':r'\}','$':r'\$','%':r'\%','&':r'\&','#':r'\#','_':r'\_','~':r'\textasciitilde{}','^':r'\textasciicircum{}'}

SHARED_MATH=contextvars.ContextVar('shared_math',default=False)
# Only standard, non-programming mathematical commands in shared content.
MATH_COMMANDS=set('''alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa varkappa lambda mu nu xi omicron pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega
frac dfrac tfrac cfrac sqrt root binom dbinom tbinom overline underline overbrace underbrace widehat widetilde hat tilde bar vec dot ddot dddot breve check acute grave mathring overset underset stackrel boxed cancel bcancel xcancel
mathrm mathit mathbf mathsf mathtt mathcal mathbb mathfrak boldsymbol bm text textrm textit textbf textsf texttt operatorname mathop mathord mathrel mathbin mathinner mathopen mathclose mathpunct
sum prod coprod int iint iiint oint oiint lim liminf limsup inf sup min max argmin argmax sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth exp log ln lg det dim ker hom gcd mod bmod pmod Pr deg
left right middle big Big bigg Bigg bigl bigr Bigl Bigr biggl biggr Biggl Biggr Biggl Biggr langle rangle lbrace rbrace lvert rvert lVert rVert vert Vert floor ceil lfloor rfloor lceil rceil
le leq leqslant ge geq geqslant ne neq approx sim simeq equiv cong propto asymp ll gg lesssim gtrsim lessapprox gtrapprox prec succ preceq succeq parallel nparallel perp mid nmid models vdash dashv subset supset subseteq supseteq subsetneq supsetneq in ni notin not owns
times cdot cdotp ast star circ bullet div pm mp otimes oplus odot oslash ominus wedge vee land lor cap cup setminus smallsetminus bigcap bigcup bigvee bigwedge bigoplus bigotimes bigodot uplus biguplus wr amalg
to gets mapsto rightarrow leftarrow leftrightarrow Rightarrow Leftarrow Leftrightarrow longrightarrow longleftarrow longleftrightarrow Longrightarrow Longleftarrow Longleftrightarrow uparrow downarrow updownarrow Uparrow Downarrow Updownarrow nearrow searrow swarrow nwarrow hookrightarrow hookleftarrow xrightarrow xleftarrow iff implies impliedby
infty partial nabla ell hbar hslash imath jmath Re Im aleph beth emptyset varnothing forall exists nexists neg lnot top bot angle measuredangle triangle square Box Diamond prime backprime flat natural sharp surd checkmark
dots ldots cdots vdots ddots dotsb dotsc dotsm dotsi dotso quad qquad enspace thinspace medspace thickspace negthinspace limits nolimits displaylimits displaystyle textstyle scriptstyle scriptscriptstyle phantom hphantom vphantom smash substack strut mathstrut not tag notag nonumber
begin end array matrix pmatrix bmatrix Bmatrix vmatrix Vmatrix smallmatrix cases aligned alignedat gathered split shortstack hline hdashline multicolumn'''.split())
MATH_ENVS={'array','matrix','pmatrix','bmatrix','Bmatrix','vmatrix','Vmatrix','smallmatrix','cases','aligned','alignedat','gathered','split'}
MATH_SYMBOLS=set('\\{}%$#&_ ,;:!|/()[].')

def validate_shared_math(value):
    require('^^' not in value and not any(ord(c)<32 and c not in '\r\n\t' for c in value),'Unsupported control character in shared formula')
    depth=0;envs=[];i=0
    while i<len(value):
        c=value[i]
        if c=='\\':
            match=re.match(r'\\([A-Za-z]+|[^A-Za-z])',value[i:])
            require(match is not None,'Incomplete shared formula command')
            command=match[1];i+=len(match[0])
            require(command in MATH_COMMANDS or (len(command)==1 and command in MATH_SYMBOLS),'Unsupported shared formula command: \\'+command)
            if command in ('begin','end'):
                env=re.match(r'\s*\{([A-Za-z]+)\}',value[i:])
                require(env is not None and env[1] in MATH_ENVS,'Unsupported shared formula environment')
                if command=='begin':envs.append((env[1],depth))
                else:
                    require(bool(envs) and envs.pop()==(env[1],depth),'Unbalanced shared formula environment')
                i+=len(env[0])
            continue
        require(c not in '%#','Unescaped special character in shared formula')
        if c=='{':depth+=1
        elif c=='}':
            depth-=1;require(depth>=0,'Unbalanced shared formula braces')
        i+=1
    require(depth==0 and not envs,'Unbalanced shared formula')


def require(ok, message):
    if not ok:
        raise ValueError(message)


def load_template(ident):
    require(ident in IDS, 'Unknown LaTeX template')
    return json.loads((ROOT / ident / 'mapping.json').read_text(encoding='utf-8'))


def catalog():
    return [load_template(ident) for ident in IDS]


def validate_mapping(ident, mapping, nodes):
    template = load_template(ident)
    require(isinstance(mapping, dict) and not set(mapping)-{'metadata','placements','headings','references'}, 'Invalid template mapping')
    metadata = mapping.get('metadata', {})
    require(isinstance(metadata, dict) and not set(metadata)-set(template['metadata']) and all(isinstance(v,str) and len(v)<=10000 for v in metadata.values()), 'Invalid metadata fields')
    missing = [key for key in template['required'] if not metadata.get(key,'').strip()]
    require(not missing, 'Missing metadata: '+', '.join(missing))
    placements = mapping.get('placements', {})
    require(isinstance(placements,dict) and not set(placements)-set(template['slots'])-{'body'}, 'Invalid placement slot')
    ids = {n['id'] for n in nodes}
    assigned = set()
    for slot, members in placements.items():
        require(isinstance(members,list) and all(isinstance(m,str) and m in ids for m in members), 'Unknown section in '+slot)
        require(len(set(members))==len(members) and not assigned.intersection(members), 'Section assigned more than once')
        assigned.update(members)
    headings = mapping.get('headings',template['headings'])
    require(isinstance(headings,list) and len(headings)==len(template['headings']) and all(h in HEADINGS for h in headings), 'Invalid heading mapping')
    require('chapter' not in headings or ident!='article','Article does not support chapter')
    references=mapping.get('references',{})
    require(isinstance(references,dict) and all(isinstance(k,str) and isinstance(v,str) and SAFE_ID.fullmatch(k) and SAFE_ID.fullmatch(v) for k,v in references.items()),'Invalid reference mapping')
    return template,metadata,placements,headings


def escape(text):
    return ''.join(ESC.get(c,c) for c in text)


def citation_key(value):
    require(re.fullmatch(r'[\w:.-]+',value),'Invalid citation key: '+value)
    return value

def math_tex(value):
    # TeX expressions are trusted document content; reject common file and
    # command execution primitives before invoking the restricted compiler.
    require(not re.search(r'\\(?:input|include|openin|openout|read|write|catcode|csname|usepackage|documentclass|special|directlua|everyjob|scantokens|endinput|loop|def|newcommand)\b',value,re.I), 'Unsupported command in formula')
    if SHARED_MATH.get():validate_shared_math(value)
    return value


SUBCAPTION_MATH = re.compile(r'(?<!\\)\$[^\n$]+?(?<!\\)\$|(?<!\\)\\\([^\n]+?\\\)')


def subcaption_tex(encoded):
    from urllib.parse import unquote
    text = unquote(encoded)
    parts = []
    start = 0
    for match in SUBCAPTION_MATH.finditer(text):
        parts.extend((escape(text[start:match.start()]), math_tex(match[0])))
        start = match.end()
    return ''.join(parts) + escape(text[start:])


def prose(text):
    text = EMBED.sub('',text)
    parts=[]; start=0
    for m in INLINE.finditer(text):
        parts.append(escape(text[start:m.start()]))
        value=m[0]
        ref=REFERENCE.fullmatch(value)
        if ref:
            keys=ref[2].split(',') if ref[1]=='cite' else [ref[2]]
            parts.append('\\'+ref[1]+'{'+','.join((citation_key if ref[1]=='cite' else safe_id)(k.strip()) for k in keys)+'}')
        elif value.startswith('**'):
            parts.append(r'\textbf{'+prose(value[2:-2])+'}')
        elif value.startswith('*'):
            parts.append(r'\emph{'+prose(value[1:-1])+'}')
        else:
            parts.append(math_tex(value))
        start=m.end()
    parts.append(escape(text[start:]))
    return ''.join(parts)


SYMBOL_SEPARATOR = "\u2003"
SYMBOL_ANCHOR = r"\[\[(?:embed|endembed):[A-Za-z0-9_.:-]+\]\]"
SYMBOL_ROW = re.compile(r"((?:"+SYMBOL_ANCHOR+r")*(?:\$(?!\$)[^$\n]+\$|\\\([^\n]+?\\\))(?:"+SYMBOL_ANCHOR+r")*)"+SYMBOL_SEPARATOR+r"([^\n]+)(\n?)\Z")
SYMBOL_BOX = r"\noindent\makebox[.25\linewidth][l]"
SYMBOL_MEANING = r"\parbox[t]{.75\linewidth}"


def encode_symbol_row(source, render=prose):
    """Aligned definition: one ordinary inline formula and prose paragraph."""
    m = SYMBOL_ROW.fullmatch(source)
    if m is None or not m[2].strip():
        return None
    return SYMBOL_BOX+"{"+render(m[1])+"}"+SYMBOL_MEANING+"{"+render(m[2])+"}"+m[3]


def body_prose(source, render=prose):
    if SYMBOL_SEPARATOR not in source:
        return render(source)
    return "".join(encode_symbol_row(p, render) or render(p) for p in re.split(r"(\n\n+)", source))


class Converter:
    def __init__(self, output, snapshot):
        self.output=output
        self.snapshot=snapshot
        self.assets=output/'figures'
        self.assets.mkdir(exist_ok=True)
        self.images={}

    def image(self,key):
        if key not in self.images:self.images[key]=self.convert_image(key)
        return self.images[key]

    def convert_image(self,key):
        require(key in self.snapshot['assets'],'Unregistered image: '+key)
        source=Path(self.snapshot['assets'][key])
        require(source.suffix.lower() in ('.png','.jpg','.jpeg','.webp','.gif','.bmp','.tif','.tiff'),'Unsupported image format: '+key)
        data=source.read_bytes()
        digest=hashlib.sha256(data).hexdigest()
        expected=self.snapshot.get('assetHashes',{}).get(key)
        require(not expected or expected==digest,'Image changed after save: '+key)
        from io import BytesIO
        target=self.assets/(digest+'.png')
        if not target.exists():
            with tempfile.NamedTemporaryFile(dir=self.assets,suffix='.png',delete=False) as f:
                pending=Path(f.name)
            try:
                with Image.open(BytesIO(data)) as im:
                    im.convert('RGBA').save(pending)
                os.replace(pending,target)
            finally:pending.unlink(missing_ok=True)
        return 'figures/'+target.name

    def prepare_images(self,nodes):
        keys=list(dict.fromkeys(mark[1] for node in nodes
            for obj in OBJECT.finditer(node['body'].replace('\r\n','\n').replace('\r','\n'))
            if obj[1]=='figure' for mark in IMAGE.finditer(EMBED.sub('',obj[4]).strip().partition('\n')[2])))
        if keys:
            with ThreadPoolExecutor(max_workers=min(4,len(keys))) as pool:
                self.images=dict(zip(keys,pool.map(self.convert_image,keys)))

    def figure(self, ident, caption, content, *, codec=None):
        rows=[]; notes=[]
        for line in content.splitlines():
            marks=list(IMAGE.finditer(line))
            if marks:
                require(not IMAGE.sub('',line).strip(),'Mixed image/text row: '+ident)
                rows.append(marks)
            elif line.strip():
                notes.append(line)
        count=sum(len(row) for row in rows)
        result=[]; aliases=[]; image_index=0
        if not rows and notes:
            result.append(r'\PEfigurerow{\par\small '+(codec.note('\n'.join(notes)) if codec is not None else prose('\n'.join(notes)))+'}')
        for ri,row in enumerate(rows):
            widths=[]
            for mark in row:
                m=re.search(r'(?:^|\s)wb-width:(\d+(?:\.\d+)?)(?:\s|$)',mark[2] or '')
                widths.append(max(.001,min(100,float(m[1]))) if m and float(m[1]) else 100)
            total=max(100,sum(widths))
            items=[]
            for mark,width in zip(row,widths):
                frac=width/total
                dim=r'\dimexpr '+f'{frac:.8f}'+r'\linewidth-'+f'{frac*(len(row)-1)*7.5:.8f}'+r'bp\relax'
                meta=mark[2] or ''
                sub=re.search(r'(?:^|\s)wb-id:(\S+)',meta)
                cap=re.search(r'(?:^|\s)wb-caption:([^\s"]*)',meta)
                image_index+=1
                subid=sub[1] if sub else f'subfig-{ident}-{image_index}'
                label=r'\label{'+safe_id(subid)+'}'
                graphic=r'\includegraphics[width=\linewidth,height=.78\textheight,keepaspectratio]{'+self.image(mark[1])+'}'
                if codec is not None:graphic=codec.image(mark,graphic)
                if count>1 or cap:
                    items.append(r'\begin{subfigure}[c]{'+dim+r'}\centering'+graphic+r'\caption{'+(codec.subcaption(cap[1]) if codec is not None and cap else subcaption_tex(cap[1]) if cap else '')+'}'+label+r'\end{subfigure}')
                else:
                    items.append(r'\begin{minipage}{'+dim+r'}\centering'+graphic+r'\end{minipage}')
                    aliases.append(label)
            row_tex=r'\noindent\makebox[\linewidth][c]{'+r'\hspace{7.5bp}'.join(items)+'}'
            if ri==len(rows)-1 and notes:row_tex+=r'\par\small '+(codec.note('\n'.join(notes)) if codec is not None else prose('\n'.join(notes)))
            result.append(r'\PEfigurerow{'+row_tex+'}')
        return r'\PEfigure{'+(codec.caption(caption) if codec is not None else prose(caption))+'}{'+r'\label{'+ident+'}'+''.join(aliases)+'}{'+'\n'+'\n'.join(result)+'\n}'

    def body(self, source):
        source=source.replace('\r\n','\n').replace('\r','\n')
        out=[]; start=0
        for m in OBJECT.finditer(source):
            out.append(body_prose(source[start:m.start()]))
            kind,ident,options,body=m.groups();safe_id(ident)
            if kind=='equation':
                env='equation*' if 'unnumbered' in (options or '') else 'equation'
                expression=re.sub(r'\n[ \t]*\n','\n',EMBED.sub('',body).strip())
                out.append(r'\begin{'+env+'}\n'+math_tex(expression)+'\n'+(r'\label{'+ident+'}' if env=='equation' else '')+'\n'+r'\end{'+env+'}')
            elif kind=='table':
                parsed=tables.parse(body)
                if parsed is None:parsed=tables.parse(tables.from_markdown(body))
                cap,model=parsed
                out.append(tables.latex(model,cap,ident,prose))
            else:
                cap,_,content=EMBED.sub('',body).strip().partition('\n')
                out.append(self.figure(ident,cap,content))
            start=m.end()
        out.append(body_prose(source[start:]))
        rendered='\n'.join(out)
        require(not re.search(r'^:::',rendered,re.M),'Unparsed object directive')
        require(not IMAGE.search(OBJECT.sub('',source)),'Image outside figure')
        return rendered


def bibliography(snapshot):
    entries={}
    for name,path in sorted(snapshot['sources'].items()):
        if not name.lower().endswith('.bib'):continue
        text=Path(path).read_text(encoding='utf-8-sig')
        for entry in re.split(r'(?im)(?=^[ \t]*@\w+\s*[{(])',text):
            key=BIB_KEY.search(entry)
            if key:
                k=key[1]
                require(k not in entries or entries[k]==entry.strip(),'Conflicting citation key: '+k)
                entries[k]=entry.strip()
    return '\n\n'.join(entries.values())+'\n'


def generate(snapshot, ident, mapping, out):
    token=SHARED_MATH.set(bool(snapshot.get('sharedContent')))
    try:return generate_document(snapshot,ident,mapping,out)
    finally:SHARED_MATH.reset(token)

def write_changed(path,data):
    if not path.is_file() or path.read_bytes()!=data:path.write_bytes(data)


KEYWORD_LINE = re.compile(r'^(?:\*\*)?(?P<label>\u5173\u952e\u8bcd|keywords)(?:\*\*)?\s*[:\uff1a](?:\*\*)?[ \t]*(?P<value>.*)$', re.I)

def split_keywords(source):
    # A final plain-text paragraph in a mapped abstract is the source of truth.
    lines=source.rstrip().splitlines()
    if not lines:return source,None
    match=KEYWORD_LINE.fullmatch(EMBED.sub('',lines[-1]).strip())
    if not match:return source,None
    return '\n'.join(lines[:-1]),(match['label'],match['value'].strip())


def generate_document(snapshot, ident, mapping, out):
    nodes=sorted(snapshot['thesis'],key=lambda n:n['order'])
    template,metadata,placements,headings=validate_mapping(ident,mapping,nodes)
    generated={'main.tex':(ROOT/ident/'main.tex').read_text(encoding='utf-8'),
               'figure-layout.tex':(ROOT/'figure-layout.tex').read_text(encoding='utf-8')}
    assigned={member:slot for slot,members in placements.items() for member in members}
    metadata=dict(metadata)
    abstract_sources={}
    keyword_values={}
    for node in nodes:
        slot=assigned.get(node['id'])
        if slot not in ('abstract','abstract_zh','abstract_en'):continue
        source,keywords=split_keywords(node['body'])
        if keywords is None:continue
        require(slot not in keyword_values,'Duplicate keywords in '+slot)
        abstract_sources[node['id']]=source
        keyword_values[slot]=keywords
    if ident=='article':
        meta='\n'.join('\\'+target+'{'+escape(metadata.get(key,''))+'}' for key,target in template['metadata'].items())
    else:
        info=dict(template['metadata'])
        for slot,key,target in [('abstract_zh','keywords','zh / keywords'),('abstract_en','keywords_en','en / keywords')]:
            if slot in keyword_values:
                metadata[key]=re.sub(r'[\u3001\uff0c\uff1b;]\s*',', ',keyword_values[slot][1])
                info[key]=target
        meta=r'\sjtusetup{info={'+',\n'.join(target+'={'+escape(metadata[key])+'}' for key,target in info.items() if key in metadata)+'}}\n'
    generated['metadata.tex']=meta
    contents={slot:[] for slot in template['slots']}
    c=Converter(out,snapshot)
    c.prepare_images(nodes)
    effective={}
    roots={}
    unnamed=set()
    group=None
    kinds=('figure','table','equation')
    def counter_scope(start):
        if start:
            return '\n'.join([r'\clearpage',r'\begingroup',*(line for k in kinds for line in (
                rf'\setcounter{{PEsaved{k}}}{{\value{{{k}}}}}',
                rf'\setcounter{{{k}}}{{\value{{PEunnumbered{k}}}}}',
                rf'\renewcommand{{\the{k}}}{{\arabic{{{k}}}}}',
                rf'\renewcommand{{\theH{k}}}{{pe-unnum.\arabic{{{k}}}}}'
            ))])
        return '\n'.join([r'\clearpage',*(line for k in kinds for line in (
            rf'\setcounter{{PEunnumbered{k}}}{{\value{{{k}}}}}',
            rf'\setcounter{{{k}}}{{\value{{PEsaved{k}}}}}'
        )),r'\endgroup'])
    counter_scope_used=False
    for node in nodes:
        parent=node.get('parent')
        effective[node['id']]=section_numbered(node) and effective.get(parent,True)
        roots[node['id']]=roots.get(parent,node['id'])
        slot=assigned.get(node['id'],'body')
        level=node['level']
        require(type(level)==int and 1<=level<=len(headings),'Unsupported heading level: '+node['id'])
        label=r'\label{'+safe_id(node['id'])+'}'
        body=c.body(abstract_sources.get(node['id'],node['body']))
        if slot=='body':
            root=roots[node['id']]
            next_group=root if headings[0]=='chapter' and not effective[root] else None
            if group!=next_group:
                if group is not None:contents['body'].append(counter_scope(False))
                if next_group is not None:
                    if not counter_scope_used:
                        contents['body'].insert(0,'\n'.join(r'\newcounter{'+prefix+k+'}' for k in kinds for prefix in ('PEsaved','PEunnumbered')))
                        counter_scope_used=True
                    contents['body'].append(counter_scope(True))
                group=next_group
            command=headings[level-1]
            title=prose(node['title'])
            if effective[node['id']]:
                body='\\'+command+'{'+title+'}'+label+'\n'+body
            else:
                unnamed.add(safe_id(node['id']))
                body='\\'+command+'*{'+title+'}'+label+'\n'+r'\addcontentsline{toc}{'+command+'}{'+title+'}\n'+body
        else:
            body=(r'\phantomsection' if not effective[node['id']] else '')+label+'\n'+body
        contents[slot].append(body)
    if group is not None:contents['body'].append(counter_scope(False))
    for slot,parts in contents.items():
        value='\n\n'.join(parts)
        if ident=='article' and slot=='abstract' and slot in keyword_values:
            label,keywords=keyword_values[slot]
            if keywords:value+='\n'+r'\par\noindent\textbf{'+escape(label)+':} '+escape(keywords)
        if value and slot!='body':
            if slot.startswith('abstract'):
                begin=r'\begin{abstract}'+('[en]' if slot=='abstract_en' else '[zh]' if slot=='abstract_zh' else '')
                value=begin+'\n'+value+'\n'+r'\end{abstract}'
            elif ident=='sjtu-doctor':
                value=r'\begin{'+slot+'}\n'+value+'\n'+r'\end{'+slot+'}'
            else:
                value=r'\section*{Acknowledgements}'+'\n'+value
        generated[slot+'.tex']=value
    bib=bibliography(snapshot)
    text='\n'.join(generated.values())
    labels=re.findall(r'\\label\{([^}]+)\}',text)
    require(len(labels)==len(set(labels)),'Duplicate LaTeX labels')
    references=mapping.get('references',{})
    require(all(target in labels for target in references.values()),'Reference mapping targets must exist')
    require(not set(references).intersection(labels),'Reference mapping cannot override a live label')
    if references:
        generated={name:re.sub(r'\\(ref|eqref)\{([^}]+)\}',lambda m:'\\'+m[1]+'{'+references.get(m[2],m[2])+'}',source) for name,source in generated.items()}
        text='\n'.join(generated.values())
    refs=set(re.findall(r'\\(?:ref|eqref)\{([^}]+)\}',text))
    mapped_titles={safe_id(n['id']):prose(n['title']) for n in nodes if assigned.get(n['id'],'body')!='body' and not effective[n['id']]}
    def title_reference(m):
        target=m[1]
        if target in unnamed:return r'\nameref{'+target+'}'
        if target in mapped_titles:return r'\hyperref['+target+']{'+mapped_titles[target]+'}'
        return m[0]
    generated={name:re.sub(r'\\ref\{([^}]+)\}',title_reference,source) for name,source in generated.items()}
    cites={k.strip() for v in re.findall(r'\\cite\{([^}]+)\}',text) for k in v.split(',')}
    require(not cites-set(BIB_KEY.findall(bib)),'Missing citations: '+', '.join(sorted(cites-set(BIB_KEY.findall(bib)))))
    for name,source in generated.items():write_changed(out/name,source.encode('utf-8'))
    write_changed(out/'refs.bib',bib.encode('utf-8'))
    used=set(c.images.values())
    for image in c.assets.glob('*.png'):
        if 'figures/'+image.name not in used:image.unlink()
    return sorted(refs-set(labels))


def progress(n,stage,**extra):
    print(json.dumps(dict(progress=n,stage=stage,**extra),ensure_ascii=True),flush=True)


def report_compile(lines):
    # latexmk decides how many passes are needed. Reserve the final 10% for PDF output.
    passes=0
    stage=''
    percent=12
    for line in lines:
        rule=re.match(rb"Run number \d+ of rule '([^ ']+)",line)
        if rule:
            stage=rule[1]
            if stage==b'xelatex':
                passes+=1
                percent=max(percent,88-68//passes)
                progress(percent,f'XeLaTeX · 第 {passes} 轮')
            elif stage==b'biber':
                percent=max(percent,45)
                progress(percent,'bibliography')
            elif stage==b'xdvipdfmx':
                percent=90
                progress(percent,'rendering')
        elif stage==b'xelatex':
            pages=re.findall(rb'\[(\d{1,5})(?=[\] {\r\n])',line)
            if pages:
                page=int(pages[-1])
                percent=max(percent,88-6800//(100*passes+min(page,100)))
                progress(percent,f'XeLaTeX · 第 {passes} 轮 · 页码 {page}')


def compiler_lines(proc,log):
    deadline=time.monotonic()+1200
    pending=b''
    while True:
        done=proc.poll() is not None
        lines=(pending+log.read()).split(b'\n')
        pending=lines.pop()
        yield from lines
        if done:
            if pending:yield pending
            return
        if time.monotonic()>=deadline:raise subprocess.TimeoutExpired(proc.args,1200)
        time.sleep(.35)


def compile_pdf(out):
    latexmk=shutil.which('latexmk')
    xelatex=shutil.which('xelatex')
    biber=shutil.which('biber')
    require(latexmk and xelatex and biber and shutil.which('xdvipdfmx'),'Install Latexmk, XeLaTeX, Biber and xdvipdfmx (TeX Live)')
    env={**os.environ,'openin_any':'p','openout_any':'p'}
    cmd=[latexmk,'-norc','-xelatex','-latexoption=-no-shell-escape','-interaction=nonstopmode','-halt-on-error','main.tex']
    progress(12,'compiling')
    transcript=out/'latexmk.log'
    with transcript.open('wb') as output,transcript.open('rb') as log:
        with subprocess.Popen(cmd,cwd=out,env=env,stdout=output,stderr=subprocess.STDOUT,
                              creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0)) as proc:
            try:report_compile(compiler_lines(proc,log))
            finally:
                if proc.poll() is None:proc.kill()
    if proc.returncode:
        output=transcript.read_text(encoding='utf-8',errors='replace')
        error=re.search(r'^! ',output,re.M)
        if error:
            start=error.start()
            sections=re.findall(r'\(\./(sections/[^()\r\n]+?\.tex)',output[:start])
            context='Last section opened: '+sections[-1]+'\n' if sections else ''
            raise RuntimeError(context+output[start:start+1600])
        raise RuntimeError(output[-1800:])
    require((out/'main.pdf').is_file(),'Compiler did not create PDF')


def export_pdf(snapshot,ident,mapping,out,result):
    # Invalidate before touching a build. Only a fully successful run is reusable.
    marker=out/'.complete'
    signature=json.dumps([1,[(name,str(path),Path(path).stat().st_mtime_ns) for name in ('latexmk','xelatex','biber','xdvipdfmx') if (path:=shutil.which(name))]],separators=(',',':'))
    if out.exists() and (not marker.is_file() or marker.read_text(encoding='utf-8')!=signature):
        shutil.rmtree(out)
    out.mkdir(parents=True,exist_ok=True)
    marker.unlink(missing_ok=True)
    progress(10,'converting')
    warnings=generate(snapshot,ident,mapping,out)
    compile_pdf(out)
    shutil.copyfile(out/'main.pdf',result)
    marker.write_text(signature,encoding='utf-8')
    return warnings


def main(argv=None):
    p=argparse.ArgumentParser()
    p.add_argument('--snapshot',type=Path,required=True)
    p.add_argument('--format',choices=['pdf'],required=True)
    p.add_argument('--result',type=Path,required=True)
    args=p.parse_args(argv)
    try:
        snapshot=json.loads(args.snapshot.read_text(encoding='utf-8'))
        source=Path(snapshot['nativeSource']).resolve()
        require(source==args.snapshot.resolve().parent/'native-source','Invalid native compile input')
        compile_pdf(source)
        progress(98,'copying')
        shutil.copyfile(source/'main.pdf',args.result)
        progress(100,'complete',warnings=[])
        return 0
    except Exception as e:
        progress(0,'failed',error=str(e))
        return 1


if __name__=='__main__':
    raise SystemExit(main())
