"""Source-span scanner for PE-native TeX, NOT a general TeX interpreter.

No macro expansion, catcode handling or formula AST. Only PE semantic
commands have arguments; known layout commands are scanned for their
nested groups. Math is an opaque balanced span. Unsupported source must
be imported/normalized, not silently accepted by a generic parser.
"""
from dataclasses import dataclass
import re


class ParseError(ValueError):
    pass


@dataclass(slots=True)
class Text:
    pos: int
    len: int


@dataclass(slots=True)
class Math:
    pos: int
    len: int


@dataclass(slots=True)
class Group:
    pos: int
    len: int
    nodelist: list


@dataclass(slots=True)
class Args:
    argnlist: list


@dataclass(slots=True)
class Macro:
    pos: int
    len: int
    macroname: str
    nodeargd: Args


@dataclass(slots=True)
class Environment:
    pos: int
    len: int
    environmentname: str
    nodelist: list


# Canonical writer vocabulary. Layout groups are traversed only to find
# semantic markers. Math commands are intentionally NOT in this table.
SPECS = {
    **{name:"*{" for name in ("chapter","section","subsection","subsubsection","paragraph","subparagraph")},
    **{name:"{" for name in (
        "label","textbf","emph","ref","eqref","cite","PEid","PEanchor","PEendanchor",
        "PEhidden","title","textbackslash","textasciitilde","textasciicircum",
        "PEfigurerow","PEfigshape","PEsubcaption","PEfignote","caption",
        "PElegacygrid","PEtablenote","PEcellbreak","PEcellhtmlbreak","PEcellpipe","PEbody",
        "PEemptyplacement","hspace",
    )},
    "PEfigure":"{{{","PEimage":"{{{{","includegraphics":"[{",
    "newcommand":"{{",
    "PEtablemeta":"{{{{","PErow":"{{","PEcol":"{{","PEcell":"{{{{{{{{{",
    "PEannotation":"{{{{","PEauthor":"{{{","PElegacyfield":"{{",
    "PEtextplacement":"{{{","PEobjectplacement":"{{{","PEfreeplacement":"{{{{{{",
    "PEdeleted":"{","PEfloatsize":"{{",
    "makebox":"[[{","parbox":"[{{","setlength":"{{","specialrule":"{{{",
    "toprule":"[","midrule":"[","bottomrule":"[","cmidrule":"[{",
    "multicolumn":"{{{","multirow":"[{{{","rule":"{{",
    **{name:"" for name in (
        "centering","noindent","par","small","dimexpr","linewidth","textheight","relax",
        "raggedright","raggedleft","arraybackslash","tabcolsep","LTleft","LTright","fill",
        "PEtablehead","endfirsthead","thetable","dimen","baselineskip","ifdim","vskip","penalty","fi",
        "begingroup","endgroup","endhead","vrule","footnotesize",
        "\\","{","}","$","%","&","#","_",
    )},
}
ENVIRONMENTS = {"PEtable":"", "longtable":"{", "subfigure":"[{", "minipage":"[{"}
CONTROL = re.compile(r"\\([A-Za-z]+|[^\r\n])")
SPECIAL = re.compile(r"[\\{}$%]")
GROUP_SPECIAL = re.compile(r"[\\{}$%\]]")
ENV_NAME = re.compile(r"\{([A-Za-z]+\*?)\}")
MATH_TOKEN = re.compile(r"\\(?:begin|end)\{[A-Za-z]+\*?\}|\\[^\r\n]|[{}$%]")
MAX_DEPTH = 256


class Scanner:
    def __init__(self, source):
        self.s=source
        self.n=len(source)
        self.i=0

    def fail(self, message):
        raise ParseError(f"{message} at source offset {self.i}")

    def group(self, opening, depth):
        start=self.i
        if self.s[start:start+1]!=opening:self.fail("Expected "+opening)
        self.i+=1
        items=self.sequence(close="}" if opening=="{" else "]",depth=depth+1)
        return Group(start,self.i-start,items)

    def arguments(self,spec,depth):
        result=[]
        for kind in spec:
            if kind=="*":
                if self.s.startswith("*",self.i):
                    result.append(Text(self.i,1));self.i+=1
                else:result.append(None)
            elif kind=="[" and not self.s.startswith("[",self.i):
                result.append(None)
            else:
                if not self.s.startswith(kind,self.i):self.fail("Missing canonical argument")
                result.append(self.group(kind,depth))
        return Args(result)

    def math(self, opening, ending, *, env=None):
        """Scan delimiters and nesting, without parsing mathematical commands."""
        start=self.i
        self.i+=len(opening)
        braces=0
        nested=[]
        while self.i<self.n:
            token=MATH_TOKEN.search(self.s,self.i)
            if token is None:break
            self.i=token.start()
            text=token[0]
            if not braces and not nested and self.s.startswith(ending,self.i):
                self.i+=len(ending)
                return Environment(start,self.i-start,env,[]) if env else Math(start,self.i-start)
            self.i=token.end()
            if text=="%":
                nl=self.s.find("\n",self.i)
                self.i=self.n if nl<0 else nl+1
            elif text=="{":braces+=1
            elif text=="}":
                braces-=1
                if braces<0:self.fail("Unbalanced math group")
            elif text.startswith(r"\begin{"):nested.append(text[7:-1])
            elif text.startswith(r"\end{"):
                if not nested or nested.pop()!=text[5:-1]:self.fail("Mismatched math environment")
        self.fail("Unclosed math span")

    def sequence(self, *, close=None, environment=None, first_only=False, depth=0):
        if depth>MAX_DEPTH:self.fail("Excessive PE source nesting")
        result=[]
        pattern=GROUP_SPECIAL if close=="]" else SPECIAL
        ending=r"\end{"+environment+"}" if environment else None
        while self.i<self.n:
            start=self.i
            if close and self.s.startswith(close,start):
                self.i+=1
                return result
            if ending and self.s.startswith(ending,start):
                self.i+=len(ending)
                return result
            match=pattern.search(self.s,start)
            if not match:
                self.i=self.n;result.append(Text(start,self.i-start))
            elif match.start()>start:
                self.i=match.start();result.append(Text(start,self.i-start))
            else:
                ch=self.s[start]
                if ch=="{":result.append(self.group("{",depth))
                elif ch=="}":self.fail("Unexpected closing brace")
                elif ch=="%":self.fail("Comments outside math require PE import")
                elif ch=="$":
                    delim="$$" if self.s.startswith("$$",start) else "$"
                    result.append(self.math(delim,delim))
                elif ch=="]":self.fail("Unexpected closing bracket")
                else:
                    command=CONTROL.match(self.s,start)
                    if not command:self.fail("Incomplete control sequence")
                    name=command[1]
                    if name in ("(","["):
                        result.append(self.math("\\"+name,"\\"+(")" if name=="(" else "]")))
                    elif name=="begin":
                        name_match=ENV_NAME.match(self.s,command.end())
                        if not name_match:self.fail("Invalid environment name")
                        env=name_match[1]
                        if env in ("equation","equation*"):
                            result.append(self.math(self.s[start:name_match.end()],r"\end{"+env+"}",env=env))
                        else:
                            if env not in ENVIRONMENTS:self.fail("Unsupported PE environment "+env)
                            self.i=name_match.end()
                            a=self.arguments(ENVIRONMENTS[env],depth)
                            children=[x for x in a.argnlist if x is not None]
                            children.extend(self.sequence(environment=env,depth=depth+1))
                            result.append(Environment(start,self.i-start,env,children))
                    else:
                        if name not in SPECS:self.fail("Unsupported PE command "+name)
                        self.i=command.end()
                        a=self.arguments(SPECS[name],depth)
                        result.append(Macro(start,self.i-start,name,a))
            if first_only:return result
        if close or environment:self.fail("Unclosed group or environment")
        return result


def parse(source, *, first_only=False):
    return Scanner(source).sequence(first_only=first_only)
