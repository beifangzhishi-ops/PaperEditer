import json
from pathlib import Path
import shutil
import tempfile
import time
import unittest
import zipfile
from unittest.mock import patch

from PIL import Image
import latex_provider as lp
import export_jobs
import tables


class LatexProviderTests(unittest.TestCase):
    @unittest.skipUnless(all(shutil.which(x) for x in ('latexmk','xelatex','biber','xdvipdfmx')),'TeX Live not installed')
    def test_native_equation_export_and_first_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            source=root/'native-source'
            (source/'sections').mkdir(parents=True)
            (source/'main.tex').write_text(
                r'\documentclass{article}\begin{document}\input{sections/demo.tex}\end{document}')
            section=source/'sections'/'demo.tex'
            section.write_text('\\begin{equation}\n\\label{eq:demo}\nx=1\n\\end{equation}\n')
            snapshot=root/'snapshot.json'
            snapshot.write_text(json.dumps({'nativeSource':str(source)}))
            result=root/'result.pdf'
            self.assertEqual(lp.main(['--snapshot',str(snapshot),'--format','pdf','--result',str(result)]),0)
            self.assertTrue(result.read_bytes().startswith(b'%PDF'))
            invalid=b'\\begin{equation}\r\nx=1\r\n\r\n\\end{equation}\r\n'
            section.write_bytes(invalid)
            result.unlink()
            self.assertEqual(lp.main(['--snapshot',str(snapshot),'--format','pdf','--result',str(result)]),1)
            self.assertEqual(section.read_bytes(),invalid)
            self.assertFalse(result.exists())
            section.write_text('\\UnknownDemoCommand\n')
            with self.assertRaisesRegex(RuntimeError,r'(?s)sections/demo.tex.*! Undefined control sequence.*l\.1'):
                lp.compile_pdf(source)

    def test_compile_progress(self):
        with patch.object(lp,'progress') as emit:
            lp.report_compile([b"Run number 1 of rule 'xelatex'",b"[1] [2]",
                               b"Run number 1 of rule 'biber main'",
                               b"Run number 2 of rule 'xelatex'",b"[1]",
                               b"Run number 1 of rule 'xdvipdfmx'"])
        values,stages=zip(*(call.args for call in emit.call_args_list))
        self.assertEqual(list(values),sorted(values))
        self.assertEqual(stages[1:3],('XeLaTeX · 第 1 轮 · 页码 2','bibliography'))
        self.assertEqual(stages[-1],'rendering')
        self.assertLess(values[-1],100)

    def fixture(self, root):
        pic=root/'demo.png'
        Image.new('RGB',(100,60),'white').save(pic)
        bib=root/'demo.bib'
        bib.write_text('@article{demo,author={Example, Alex},title={Example Study},journal={Demo Journal},year={2026}}\n',encoding='utf-8')
        table=tables.from_markdown('Demo table\n| A | B |\n| --- | --- |\n| 1 | $x^2$ |')
        body='Example [[ref:fig-demo]], [[eqref:eq-demo]], [[ref:table-demo]], [[cite:demo]].\n\n'+r'Inline $x^2$ and **bold**.'+'\n\n'
        body+=':::equation eq-demo\nx^2=1\n:::\n\n'
        body+=':::figure fig-demo\nDemo figure\n![](/assets/demo.png "wb-id:sub-a wb-width:45 wb-caption:%24x_1%24") ![](/assets/demo.png "wb-id:sub-b wb-width:45 wb-caption:Second")\n:::\n\n'
        body+=':::table table-demo\n'+table+'\n:::\n'
        return dict(revision='demo',thesis=[
            dict(id='abstract',title='Abstract',level=1,order=0,body='A fictional summary.'),
            dict(id='intro',title='Introduction',level=1,order=1,body=body),
            dict(id='method',title='Method',level=2,order=2,body='Fictional content. [[embed:private]]'),
        ],assets={'demo.png':str(pic)},sources={'demo.bib':str(bib)})

    def mapping(self, ident):
        template=lp.load_template(ident)
        metadata={key:'Example' for key in template['required']}
        metadata.update(title='Fictional test',author='Example Author')
        if ident=='sjtu-doctor':
            metadata.update(student_id='0000000000',degree='Doctor',degree_en='Doctor of Engineering')
        return dict(metadata=metadata,placements={('abstract' if ident=='article' else 'abstract_en'):['abstract']})

    def test_both_templates_and_mapping(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
            root=Path(tmp); snapshot=self.fixture(root)
            for ident,heading in [('article','section'),('sjtu-doctor','chapter')]:
                out=root/ident;out.mkdir()
                warnings=lp.generate(snapshot,ident,self.mapping(ident),out)
                self.assertEqual(warnings,[])
                body=(out/'body.tex').read_text(encoding='utf-8')
                for token in ('\\'+heading+'{Introduction}',r'\begin{equation}',r'\begin{subfigure}',r'\caption{$x_1$}',r'\begin{longtable}',r'\cite{demo}','Fictional content.'):
                    self.assertIn(token,body)
                self.assertNotIn('private',body)
                self.assertNotIn('A fictional summary',body)
                self.assertIn('A fictional summary',(out/('abstract.tex' if ident=='article' else 'abstract_en.tex')).read_text(encoding='utf-8'))
                self.assertEqual(len(list((out/'figures').glob('*.png'))),1)
                self.assertIn('@article{demo',(out/'refs.bib').read_text(encoding='utf-8'))

    def test_keywords_from_abstract_body(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
            root=Path(tmp); s=self.fixture(root)
            zh='\u6c14\u6ce1\uff0c\u4f20\u8d28'
            en='bubble, mass transfer'
            s['thesis'][0]['body']+='\n\nKeywords: '+en
            s['thesis'].append(dict(id='abstract-zh',title='Chinese abstract',level=1,order=3,body='Summary.\n\n**\u5173\u952e\u8bcd\uff1a**'+zh))
            s['thesis'][1]['body']+='\n\nKeywords: ordinary section text.'
            for ident in lp.IDS:
                out=root/ident; out.mkdir()
                mapping=self.mapping(ident)
                if ident=='sjtu-doctor':mapping['placements']['abstract_zh']=['abstract-zh']
                lp.generate(s,ident,mapping,out)
                meta=(out/'metadata.tex').read_text(encoding='utf-8')
                abstract=(out/('abstract.tex' if ident=='article' else 'abstract_en.tex')).read_text(encoding='utf-8')
                self.assertIn('Keywords: ordinary section text.',(out/'body.tex').read_text(encoding='utf-8'))
                if ident=='article':
                    self.assertEqual(abstract.count(en),1)
                    self.assertIn(r'\textbf{Keywords:}',abstract)
                else:
                    self.assertIn('en / keywords={'+en+'}',meta)
                    self.assertIn('zh / keywords={'+zh.replace('\uff0c',', ')+'}',meta)
                    self.assertNotIn(en,abstract)
                    self.assertNotIn(zh,(out/'abstract_zh.tex').read_text(encoding='utf-8'))
            self.assertEqual(lp.split_keywords('Keywords: not last\nSummary.'),('Keywords: not last\nSummary.',None))
            self.assertEqual(lp.split_keywords('Summary.\nKeywords: '),('Summary.',('Keywords','')))

    def test_unnumbered_sections_and_inherited_numbering(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
            root=Path(tmp); snapshot=self.fixture(root)
            snapshot['thesis'][1]['numbered']=False
            snapshot['thesis'][2].update(parent='intro',numbered=True)
            snapshot['thesis'].append(dict(id='results',title='Results',level=1,order=3,body='[[ref:intro]] and [[ref:method]]'))
            for ident,heading,sub in [('article','section','subsection'),('sjtu-doctor','chapter','section')]:
                out=root/ident;out.mkdir()
                self.assertEqual(lp.generate(snapshot,ident,self.mapping(ident),out),[])
                body=(out/'body.tex').read_text(encoding='utf-8')
                self.assertIn('\\'+heading+'*{Introduction}\\label{intro}',body)
                self.assertIn('\\'+sub+'*{Method}\\label{method}',body)
                self.assertIn(r'\addcontentsline{toc}{'+heading+'}{Introduction}',body)
                self.assertIn('\\'+heading+'{Results}',body)
                self.assertIn(r'\nameref{intro} and \nameref{method}',body)

    @unittest.skipUnless(all(shutil.which(x) for x in ('latexmk','xelatex','biber','xdvipdfmx','kpsewhich')),'TeX Live not installed')
    def test_real_pdf_unnumbered_chapters(self):
        import subprocess
        if subprocess.run(['kpsewhich','sjtuthesis.cls'],capture_output=True).returncode:
            self.skipTest('SJTUTeX not installed')
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
            root=Path(tmp); s=self.fixture(root)
            s['thesis'][1]['numbered']=False
            s['thesis'][2].update(parent='intro')
            s['thesis'] += [
                dict(id='results',title='Results',level=1,order=3,body='[[ref:intro]], [[ref:method]].\n\n:::equation eq-result\ny=1\n:::'),
                dict(id='end',title='End',level=1,order=4,numbered=False,body=':::equation eq-end\nz=1\n:::'),
                dict(id='last',title='Last',level=1,order=5,body=':::equation eq-last\nu=1\n:::')]
            out=root/'cache'; result=root/'result.pdf'
            try:
                lp.export_pdf(s,'sjtu-doctor',self.mapping('sjtu-doctor'),out,result)
            except RuntimeError:
                log=(out/'main.log').read_text(encoding='utf-8',errors='replace')
                self.fail('\n'.join(log.splitlines()[-75:]))
            aux=(out/'main.aux').read_text(encoding='utf-8',errors='replace')
            for ident,number in [('eq-demo','1'),('eq-result','1.1'),('eq-end','2'),('eq-last','2.1')]:
                self.assertIn(r'\newlabel{'+ident+'}{{'+number+'}',aux)
            self.assertNotIn('There were undefined references',(out/'main.log').read_text(encoding='utf-8',errors='replace'))

    def test_rejects_unmapped_metadata_duplicate_or_unknown_section_and_bad_heading(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
            s=self.fixture(Path(tmp))
            for mapping in ({}, {**self.mapping('article'),'placements':{'abstract':['missing']}}, {**self.mapping('article'),'placements':{'abstract':['intro'],'body':['intro']}}, {**self.mapping('article'),'headings':['chapter']*5}):
                with self.assertRaises(ValueError):lp.validate_mapping('article',mapping,s['thesis'])

    def test_explicit_reference_mapping_and_symbol_section(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
            root=Path(tmp);s=self.fixture(root)
            s['thesis'][1]['body']=s['thesis'][1]['body'].replace('[[ref:fig-demo]]','[[ref:example-alias]]').replace('wb-id:sub-a ','')
            key='reference-'+chr(0x6587)
            s['thesis'][1]['body']=s['thesis'][1]['body'].replace('[[cite:demo]]','[[cite:'+key+']]')
            bib=Path(s['sources']['demo.bib'])
            bib.write_text(bib.read_text(encoding='utf-8').replace('{demo,','{'+key+','),encoding='utf-8')
            mapping=self.mapping('sjtu-doctor')
            mapping.update(references={'example-alias':'subfig-fig-demo-1'})
            s['thesis'].append(dict(id='symbols-demo',title='Symbols',parent=None,level=1,order=len(s['thesis']),numbered=False,body='$x$\u2003Example variable.\n\n$y$\u2003Second variable.\n'))
            mapping.setdefault('placements',{})['nomenclature']=['symbols-demo']
            out=root/'generated';out.mkdir()
            self.assertEqual(lp.generate(s,'sjtu-doctor',mapping,out),[])
            self.assertIn(r'\ref{subfig-fig-demo-1}',(out/'body.tex').read_text(encoding='utf-8'))
            self.assertIn(r'\begin{nomenclature}',(out/'nomenclature.tex').read_text(encoding='utf-8'))
            symbols=(out/'nomenclature.tex').read_text(encoding='utf-8')
            self.assertIn(r'\makebox[.25\linewidth][l]{$x$}\parbox[t]{.75\linewidth}{Example variable.}',symbols)
            self.assertNotIn(r'\begin{longtable}',symbols)
            with self.assertRaises(ValueError):
                lp.validate_mapping('sjtu-doctor',{**mapping,'symbols':{}},s['thesis'])

    def test_multiline_figure_source(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
            root=Path(tmp);s=self.fixture(root)
            s['thesis'][1]['body']+=':::figure multi\nMulti row\n'+ '\n'.join(
                ' '.join(f'![](/assets/demo.png "wb-id:multi-{i} wb-width:45 wb-caption:Subfigure")' for i in row)
                for row in ((1,2),(3,4)))+'\n:::\n'
            out=root/'generated';out.mkdir()
            self.assertEqual(lp.generate(s,'article',self.mapping('article'),out),[])
            body=(out/'body.tex').read_text(encoding='utf-8')
            self.assertIn(r'\PEfigure{Multi row}{\label{multi}}{',body)
            self.assertEqual(body.count(r'\PEfigurerow{'),3)
            self.assertNotIn('continued',body)
            self.assertTrue((out/'figure-layout.tex').is_file())

    @unittest.skipUnless(all(shutil.which(x) for x in ('latexmk','xelatex','biber','xdvipdfmx','kpsewhich')),'TeX Live not installed')
    def test_real_multiline_figure_layout(self):
        import re
        import subprocess
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
            root=Path(tmp);s=self.fixture(root)
            tall=root/'tall.png'
            Image.new('RGB',(100,300),'white').save(tall)
            s['assets']['tall.png']=str(tall)
            def group(ident,key,rows,width):
                return ':::figure '+ident+'\n'+ident+' caption\n'+'\n'.join(
                    ' '.join(f'![](/assets/{key} "wb-id:{ident}-{i} wb-width:{width} wb-caption:Subfigure%20with%20a%20caption")' for i in row)
                    for row in rows)+'\n:::\n\n'
            s['thesis'][1]['body']=('Text before. [[ref:compact-4]] [[ref:tall-3]].\n\n'
                +group('compact','demo.png',((1,2),(3,4)),45)
                +'Paragraph after the compact figure. '*20+'\n\n'
                +group('tall','tall.png',((1,),(2,),(3,)),90)
                +group('next','demo.png',((1,),),45))
            for ident in lp.IDS:
                if ident=='sjtu-doctor' and subprocess.run(['kpsewhich','sjtuthesis.cls'],capture_output=True).returncode:
                    continue
                with self.subTest(template=ident):
                    out=root/ident;out.mkdir()
                    self.assertEqual(lp.generate(s,ident,self.mapping(ident),out),[])
                    lp.compile_pdf(out)
                    aux=(out/'main.aux').read_text(encoding='utf-8',errors='replace')
                    labels={m[1]:(m[2],m[3]) for m in re.finditer(r'\\newlabel\{([^}]+)\}\{\{([^}]*)\}\{([^}]*)\}',aux)}
                    self.assertEqual(len({labels[f'compact-{i}'][1] for i in range(1,5)}),1,labels)
                    self.assertEqual(labels['compact'][1],labels['compact-4'][1])
                    self.assertEqual(len({labels[f'tall-{i}'][1] for i in range(1,4)}),3,labels)
                    for prefix,count in (('compact',4),('tall',3),('next',1)):
                        for i in range(1,count+1):
                            self.assertEqual(labels[f'{prefix}-{i}'][0],labels[prefix][0]+chr(96+i),labels)
                    log=(out/'main.log').read_text(encoding='utf-8',errors='replace')
                    self.assertNotIn('Float too large',log)
                    self.assertNotIn('multiply defined',log)
                    self.assertNotIn('There were undefined references',log)
                    self.assertNotIn('destination with the same identifier',log)
                    self.assertNotIn('Ambiguous sub-caption',log)
                    entries=[line for line in aux.splitlines() if r'\@writefile{lof}' in line]
                    self.assertEqual(sum('compact caption' in line for line in entries),1,entries)
                    self.assertEqual(sum('tall caption' in line for line in entries),1,entries)

    @unittest.skipUnless(all(shutil.which(x) for x in ('latexmk','xelatex','biber','xdvipdfmx','kpsewhich')),'TeX Live not installed')
    def test_real_figures_prefer_text_pages(self):
        import re
        import subprocess
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
            root=Path(tmp);s=self.fixture(root)
            for ident in lp.IDS:
                if ident=='sjtu-doctor' and subprocess.run(['kpsewhich','sjtuthesis.cls'],capture_output=True).returncode:
                    continue
                with self.subTest(template=ident):
                    out=root/ident;out.mkdir()
                    lp.generate(s,ident,self.mapping(ident),out)
                    if ident=='sjtu-doctor':
                        main=out/'main.tex'
                        probe=(r'\edef\PEfloats{\topfraction,\bottomfraction,\textfraction,\floatpagefraction,'
                               r'\the\@fptop,\the\@fpsep,\the\@fpbot}')
                        main.write_text(main.read_text(encoding='utf-8').replace(
                            r'\input{figure-layout}',
                            r'\makeatletter'+probe+r'\let\PEdefaults\PEfloats\makeatother'+'\n'
                            r'\input{figure-layout}'+'\n'+r'\makeatletter'+probe+
                            r'\ifx\PEdefaults\PEfloats\else\errmessage{Changed SJTU float defaults}\fi\makeatother'),
                            encoding='utf-8')
                    # Defer two medium figures from a partly occupied page. Together
                    # they fill a float page, but individually leave room for prose.
                    def figure(name,height):
                        return (r'\PEfigure{'+name+r' caption}{\label{'+name+r'}}{'
                                r'\PEfigurerow{\rule{.6\linewidth}{'+height+r'\textheight}}}')
                    paragraphs=[r'\noindent\label{prose-'+str(i)+'}'+
                                'The experiment is described in this paragraph. '*12+r'\par'
                                for i in range(48)]
                    body='\n'.join([
                        r'\chapter{Layout test}' if ident=='sjtu-doctor' else r'\section{Layout test}',
                        r'\vspace*{.65\textheight}\noindent Lead-in text.\par',
                        figure('medium-one','.37'),figure('medium-two','.37'),
                        *paragraphs[:24],figure('large','.86'),*paragraphs[24:]])
                    (out/'body.tex').write_text(body,encoding='utf-8')
                    lp.compile_pdf(out)
                    aux=(out/'main.aux').read_text(encoding='utf-8',errors='replace')
                    pages={m[1]:m[2] for m in re.finditer(r'\\newlabel\{([^}]+)\}\{\{[^}]*\}\{([^}]*)\}',aux)}
                    prose_pages={page for name,page in pages.items() if name.startswith('prose-')}
                    if ident=='sjtu-doctor':
                        self.assertTrue({'medium-one','medium-two','large'} <= pages.keys())
                        continue
                    self.assertNotEqual(pages['medium-one'],pages['medium-two'],pages)
                    self.assertIn(pages['medium-one'],prose_pages,pages)
                    self.assertIn(pages['medium-two'],prose_pages,pages)
                    self.assertNotIn(pages['large'],prose_pages,pages)
                    self.assertLess(int(pages['large']),int(pages['prose-47']),pages)

    def test_cache_failure_and_asset_validation(self):
        import hashlib
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
            root=Path(tmp);s=self.fixture(root);out=root/'cache';result=root/'result.pdf'
            s['assetHashes']={'demo.png':hashlib.sha256(Path(s['assets']['demo.png']).read_bytes()).hexdigest()}
            def fake_compile(directory):
                (directory/'main.pdf').write_bytes(b'%PDF-test')
            with patch.object(lp,'compile_pdf',side_effect=fake_compile):
                lp.export_pdf(s,'article',self.mapping('article'),out,result)
                self.assertTrue((out/'.complete').is_file())
                image=next((out/'figures').glob('*.png'));stamp=image.stat().st_mtime_ns
                lp.export_pdf(s,'article',self.mapping('article'),out,result)
                self.assertEqual(image.stat().st_mtime_ns,stamp)
                (out/'stale.aux').write_text('partial')
                Path(s['assets']['demo.png']).write_bytes(b'changed')
                with self.assertRaisesRegex(ValueError,'Image changed after save'):
                    lp.export_pdf(s,'article',self.mapping('article'),out,result)
                self.assertFalse((out/'.complete').exists())
                self.assertEqual(result.read_bytes(),b'%PDF-test')
                Image.new('RGB',(100,60),'black').save(s['assets']['demo.png'])
                s['assetHashes']={}
                lp.export_pdf(s,'article',self.mapping('article'),out,result)
                self.assertFalse((out/'stale.aux').exists())
                self.assertEqual(len(list((out/'figures').glob('*.png'))),1)

    @unittest.skipUnless(all(shutil.which(x) for x in ('latexmk','xelatex','biber','xdvipdfmx','kpsewhich')),'TeX Live not installed')
    def test_real_pdf(self):
        import subprocess
        if subprocess.run(['kpsewhich','sjtuthesis.cls'],capture_output=True).returncode:
            self.skipTest('SJTUTeX not installed')
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
            root=Path(tmp);s=self.fixture(root)
            for ident in lp.IDS:
                with self.subTest(template=ident):
                    out=root/ident;result=root/(ident+'.pdf');mapping=self.mapping(ident)
                    started=time.monotonic();lp.export_pdf(s,ident,mapping,out,result)
                    cold=time.monotonic()-started
                    self.assertTrue((out/'main.pdf').read_bytes().startswith(b'%PDF-'))
                    log=(out/'main.log').read_text(encoding='utf-8',errors='replace')
                    self.assertNotIn('There were undefined references',log)
                    self.assertNotIn('There were undefined citations',log)
                    pdf=result.read_bytes();bbl=(out/'main.bbl').stat().st_mtime_ns
                    image=next((out/'figures').glob('*.png'));image_stamp=image.stat().st_mtime_ns
                    started=time.monotonic();lp.export_pdf(s,ident,mapping,out,result)
                    repeat=time.monotonic()-started
                    self.assertEqual(result.read_bytes(),pdf)
                    s['thesis'][2]['body']+=' Revised.'
                    started=time.monotonic();lp.export_pdf(s,ident,mapping,out,result)
                    edited=time.monotonic()-started
                    self.assertNotEqual(result.read_bytes(),pdf)
                    self.assertEqual((out/'main.bbl').stat().st_mtime_ns,bbl)
                    self.assertEqual(image.stat().st_mtime_ns,image_stamp)
                    print(f'{ident}: cold={cold:.2f}s unchanged={repeat:.2f}s edited={edited:.2f}s',flush=True)

    @unittest.skipUnless(all(shutil.which(x) for x in ('latexmk','xelatex','biber','xdvipdfmx')),'TeX Live not installed')
    def test_real_pdf_bibliography_changes_and_missing_reference(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
            root=Path(tmp);s=self.fixture(root);out=root/'cache';result=root/'result.pdf'
            mapping=self.mapping('article')
            lp.export_pdf(s,'article',mapping,out,result)
            bib=Path(s['sources']['demo.bib'])
            bib.write_text(bib.read_text(encoding='utf-8').replace('Example Study','Changed Study'),encoding='utf-8')
            lp.export_pdf(s,'article',mapping,out,result)
            self.assertIn('Changed Study',(out/'main.bbl').read_text(encoding='utf-8'))
            s['thesis'][1]['body']=s['thesis'][1]['body'].replace('[[cite:demo]]','[[ref:missing-label]]')
            s['sources']={}
            self.assertEqual(lp.export_pdf(s,'article',mapping,out,result),['missing-label'])
            self.assertNotIn('Changed Study',(out/'main.bbl').read_text(encoding='utf-8'))
            self.assertTrue(result.read_bytes().startswith(b'%PDF-'))


if __name__=='__main__':
    unittest.main()
