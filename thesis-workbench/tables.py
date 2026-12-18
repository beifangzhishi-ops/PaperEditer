"""Structured table body and explicit one-time Markdown table migration."""
import json
import re
import uuid

PREFIX = 'wb-table:'
STYLES = ('three', 'grid', 'horizontal', 'none')


def ident():
    return uuid.uuid4().hex


def from_markdown(body):
    """Reject ambiguous or non-grid content rather than dropping it."""
    cap, _, rest = body.partition('\n')
    lines = [line.strip() for line in rest.splitlines() if line.strip()]
    if len(lines) < 2 or any(not (s.startswith('|') and s.endswith('|')) for s in lines):
        raise ValueError('Not a rectangular Markdown table')
    rows = [[v.strip() for v in re.split(r'(?<!\\)\|', s[1:-1])] for s in lines]
    n = len(rows[0])
    if not n or any(len(row) != n for row in rows) or not all(re.fullmatch(r':?-+:?', v) for v in rows[1]):
        raise ValueError('Invalid Markdown table header or column count')
    align = ['center' if v.startswith(':') and v.endswith(':') else 'right' if v.endswith(':') else 'left' if v.startswith(':') else 'center' for v in rows.pop(1)]
    model = dict(v=1, rows=[dict(id=ident(), height=0) for _ in rows],
                 cols=[dict(id=ident(), width=1) for _ in range(n)], header=1,
                 width=100, style='three', note='', cells=[])
    for r, row in enumerate(rows):
        for c, value in enumerate(row):
            model['cells'].append(dict(id=ident(), r=r, c=c, rs=1, cs=1,
                                       text=value, align=align[c], valign='middle'))
    return cap + '\n\n' + PREFIX + json.dumps(model, ensure_ascii=False, separators=(',', ':')) + '\n'


def parse(body):
    cap, _, rest = body.partition('\n')
    rest = rest.strip()
    if not rest.startswith(PREFIX):
        return None
    model = json.loads(rest[len(PREFIX):])
    validate(model)
    return cap, model


def validate(model):
    if not isinstance(model, dict) or model.get('v') != 1:
        raise ValueError('Invalid table version')
    rows, cols, cells = model['rows'], model['cols'], model['cells']
    nr, nc = len(rows), len(cols)
    if not 1 <= nr <= 500 or not 1 <= nc <= 100 or nr * nc > 10000:
        raise ValueError('Invalid table dimensions')
    if not isinstance(model['header'], int) or not 0 <= model['header'] <= nr or model['style'] not in STYLES or not 10 <= model['width'] <= 100 or not isinstance(model['note'], str):
        raise ValueError('Invalid table properties')
    ids = set()
    for item in rows + cols + cells:
        i = item['id']
        if not isinstance(i, str) or not i or i in ids:
            raise ValueError('Invalid table identity')
        ids.add(i)
    if any(not 0 <= r['height'] <= 1000 for r in rows) or any(not 0 < c['width'] <= 10000 for c in cols):
        raise ValueError('Invalid table dimensions')
    occupied = set()
    for cell in cells:
        r, c, rs, cs = (cell[k] for k in ('r','c','rs','cs'))
        if any(type(x) is not int for x in (r,c,rs,cs)) or not (0 <= r < r+rs <= nr and 0 <= c < c+cs <= nc):
            raise ValueError('Invalid cell span')
        if not isinstance(cell['text'], str) or cell['align'] not in ('left','center','right') or cell['valign'] not in ('top','middle','bottom'):
            raise ValueError('Invalid cell properties')
        edges = cell.get('edges', {})
        if not isinstance(edges, dict) or any(k not in ('top','right','bottom','left') or v not in (0,.5,1,1.5,2) for k,v in edges.items()):
            raise ValueError('Invalid cell border')
        for y in range(r,r+rs):
            for x in range(c,c+cs):
                if (y,x) in occupied:
                    raise ValueError('Overlapping cells')
                occupied.add((y,x))
    if len(occupied) != nr * nc:
        raise ValueError('Missing cells')
    return model


def edge(model, cell, side):
    if side in cell.get('edges', {}):
        return cell['edges'][side]
    if model['style'] == 'grid':
        return .5
    if model['style'] == 'none' or side in ('left','right'):
        return 0
    at = cell['r'] if side == 'top' else cell['r'] + cell['rs']
    if at in (0,len(model['rows'])):
        return 1.5
    return .5 if model['style'] == 'horizontal' or at == model['header'] else 0


def _reserve(lines, extra, note):
    estimate=3+1.5*lines+(2 if note else 0)
    if estimate>40:return []
    space=rf'\dimexpr{estimate}\baselineskip+{extra:.2f}pt\relax'
    # Let TeX weigh the break together with the preceding paragraph. Its
    # final lines can still be pending when \pagetotal is read.
    return [r'\par\begingroup\dimen0='+space+r'\ifdim\dimen0<.85\textheight'
            r'\vskip0pt plus\dimen0\penalty-100\vskip0pt plus-\dimen0'
            r'\vskip\dimen0\penalty9999\vskip-\dimen0\fi\endgroup']


def _heads(start,title,head,nc):
    return [r'\newcommand{\PEtablehead}{'+head+'}',start,title,
            r'\PEtablehead',r'\endfirsthead',
            r'\multicolumn{'+str(nc)+r'}{c}{续表~\thetable}\\',
            r'\PEtablehead',r'\endhead']


def paginate_source(data):
    """Decorate the existing longtable in the compile copy without rebuilding its cells."""
    if rb'\begin{PEtable}' not in data:return data
    def decorate(match):
        block=match[0].decode('utf-8',errors='surrogateescape')
        start=re.search(r'(?m)^\\begin\{longtable\}[^\n]*\n',block)
        columns=block.count(r'\PEcol{')
        if not start or not columns or r'\endfirsthead' in block:return match[0]
        title=re.match(r'\\caption\{.*?\\label\{[^{}\n]+\}\\\\\r?\n',block[start.end():],re.S)
        if not title:return match[0]
        body=block[start.end()+title.end():]
        head,sep,rest=body.partition('\\endhead')
        if not sep:
            # No repeatable header (e.g. a cell crosses the header boundary).
            rules=re.match(r'(?:\\(?:toprule|specialrule|cmidrule)[^\n]*\n)*',body)[0]
            head,rest=rules,body[len(rules):]
        heights=re.findall(r'\\PErow\{[^{}]*\}\{(\d{1,4}(?:\.\d+)?)\}',block)
        prefix=[]
        if 0<len(heights)<=20:
            lines=len(heights)+block.count(r'\PEcellbreak{}')+block.count(r'\PEcellhtmlbreak{}')
            prefix=_reserve(lines,sum(map(float,heights))*.75,r'\PEtablenote{' in block)
        header=_heads(start[0].rstrip('\r\n'),title[0].rstrip('\r\n'),head.rstrip('\r\n'),columns)
        source=block[:start.start()]+'\n'.join(prefix+header)+'\n'+rest.lstrip('\r\n')
        return source.encode('utf-8',errors='surrogateescape')
    return re.sub(rb'\\begin\{PEtable\}.*?\\end\{PEtable\}',decorate,data,flags=re.S)


def latex(model, caption, label, prose, *, codec=None, paginate=True):
    """Editable cells -> real LaTeX longtable; widths are relative to text width.

    Uses array, booktabs, multirow and longtable. The caller supplies the
    document's own prose/inline-math/reference conversion function.
    """
    validate(model)
    nr, nc = len(model['rows']), len(model['cols'])
    grid = [[None] * nc for _ in range(nr)]
    for cell in model['cells']:
        for r in range(cell['r'],cell['r']+cell['rs']):
            for c in range(cell['c'],cell['c']+cell['cs']):
                grid[r][c] = cell
    total = sum(c['width'] for c in model['cols'])
    fractions = [model['width']/100*c['width']/total for c in model['cols']]
    # Only tables with vertical rules need a per-column safety margin.
    reserve = any(edge(model, cell, side) for cell in model['cells'] for side in ('left','right'))
    def width(c, count):
        margin = f'-{2*count}pt' if reserve else ''
        return r'\dimexpr' + format(sum(fractions[c:c+count]),'.8f') + r'\linewidth-2\tabcolsep' + margin + r'\relax'
    def vertical(cell, side):
        w = edge(model,cell,side)
        return r'!{\vrule width ' + str(w) + 'pt}' if w else ''
    def line(at):
        weights=[]
        for c in range(nc):
            above=grid[at-1][c] if at else None
            below=grid[at][c] if at<nr else None
            weights.append(0 if above is below else max(edge(model,above,'bottom') if above else 0,edge(model,below,'top') if below else 0))
        if weights[0] and len(set(weights))==1:
            cmd='toprule' if at==0 else 'bottomrule' if at==nr else 'midrule'
            if model['style']=='grid' or model['style']=='horizontal':
                return [r'\specialrule{' + str(weights[0]) + 'pt}{0pt}{0pt}']
            return ['\\'+cmd+'['+str(weights[0])+'pt]']
        result=[];i=0
        while i<nc:
            j=i+1
            while j<nc and weights[j]==weights[i]:j+=1
            if weights[i]:result.append(r'\cmidrule['+str(weights[i])+'pt]{'+str(i+1)+'-'+str(j)+'}')
            i=j
        return result
    def cell_prose(text):
        if codec is not None:
            return codec.text(text)
        return r'\newline{} '.join(prose(s.replace(r'\|','|')) or r'\strut' for s in re.split(r'\n+',text.replace('<br>','\n')))
    def row(r):
        values=[];c=0
        while c<nc:
            cell=grid[r][c];span=cell['cs'];w=width(c,span)
            align={'left':r'\raggedright','center':r'\centering','right':r'\raggedleft'}[cell['align']]
            box={'top':'p','middle':'m','bottom':'b'}[cell['valign']]
            spec=(vertical(cell,'left') if c==0 else '')+r'>{'+align+r'\arraybackslash}'+box+'{'+w+'}'+vertical(cell,'right')
            text=cell_prose(cell['text']) if r==cell['r'] else ''
            if codec is not None and r==cell['r']:
                text=codec.cell(cell,text)
            if r==cell['r'] and cell['rs']>1:
                pos={'top':'t','middle':'c','bottom':'b'}[cell['valign']]
                text=r'\multirow['+pos+']{'+str(cell['rs'])+'}{=}{'+text+'}'
            if c==0 and model['rows'][r]['height']:
                text=r'\rule{0pt}{'+str(round(model['rows'][r]['height']*.75,2))+'pt}'+text
            values.append(r'\multicolumn{'+str(span)+'}{'+spec+'}{'+text+'}');c+=span
        # Never split a row-spanning cell across a page break.
        crossing=any(cell['r']<=r<cell['r']+cell['rs']-1 for cell in model['cells'])
        return ' & '.join(values)+(r' \\*' if crossing else r' \\')
    specs=''.join('p{'+width(c,1)+'}' for c in range(nc))
    out=[r'\begingroup',r'\setlength{\LTleft}{\fill}',r'\setlength{\LTright}{\fill}']
    # Reserve space for compact tables, but leave wrapping and oversized
    # rows breakable. Never force a fresh page for a large estimate.
    if paginate and nr <= 20:
        lines = [1] * nr
        for cell in model['cells']:
            r = cell['r']
            lines[r] = max(lines[r], 1 + cell['text'].count('\n') + cell['text'].count('<br>'))
        out.extend(_reserve(sum(lines),sum(row['height']*.75 for row in model['rows']),model['note'].strip()))
    header=model['header']
    # Header merges into body cannot be repeated independently.
    if any(c['r']<header<c['r']+c['rs'] for c in model['cells']):header=0
    if header==nr:header=0
    # A group-local macro keeps one editable copy of each header cell.
    head=line(0)
    for r in range(header):head.extend([row(r),*line(r+1)])
    start=r'\begin{longtable}{'+specs+'}'
    title=r'\caption{'+prose(caption)+'}'+r'\label{'+label+r'}\\'
    if paginate:
        out.extend(_heads(start,title,'\n'.join(head),nc))
    else:
        # Native PE source stores the header boundary and each row once.
        out.extend([start,title,*head])
        if header:out.append(r'\endhead')
    for r in range(header,nr):out.extend([row(r),*line(r+1)])
    if model['note'].strip() or (codec is not None and model['note']):out.append(r'\multicolumn{'+str(nc)+r'}{@{}p{'+width(0,nc)+r'}@{}}{\footnotesize '+(codec.note(cell_prose(model['note'])) if codec is not None else cell_prose(model['note']))+r'}\\')
    out.extend([r'\end{longtable}',r'\endgroup'])
    return '\n'.join(out)
