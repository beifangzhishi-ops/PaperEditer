import copy
import unittest

import tables


class TableTests(unittest.TestCase):
    def test_migration_preserves_content_and_alignment(self):
        source = 'Title\n\n| Method | Value | Other |\n| :--- | ---: | :---: |\n| **A** | $x^2$ | a\\|b |\n'
        cap, model = tables.parse(tables.from_markdown(source))
        self.assertEqual(cap, 'Title')
        self.assertEqual([c['text'] for c in model['cells']], ['Method','Value','Other','**A**','$x^2$',r'a\|b'])
        self.assertEqual([c['align'] for c in model['cells'][:3]], ['left','right','center'])
        self.assertEqual(model['style'], 'three')
        self.assertEqual(model['header'], 1)

    def test_unsafe_migration_stops(self):
        for source in ['Title\n~~~latex\nraw\n~~~', 'Title\n| A | B |\n| --- | --- |\n| 1 |', 'Title\n| A |\n| X |']:
            with self.subTest(source=source), self.assertRaises(ValueError):tables.from_markdown(source)

    def test_merge_rectangles_validation(self):
        _, model = tables.parse(tables.from_markdown('T\n| A | B |\n| --- | --- |\n| C | D |'))
        model['cells'][0]['cs'] = 2
        model['cells'].pop(1)
        tables.validate(model)
        overlapping=copy.deepcopy(model)
        overlapping['cells'][1]['r']=0
        with self.assertRaises(ValueError):tables.validate(overlapping)
        missing=copy.deepcopy(model)
        missing['cells'].pop()
        with self.assertRaises(ValueError):tables.validate(missing)

    def test_vertical_rule_reserve(self):
        cap, model = tables.parse(tables.from_markdown('T\n| A | B |\n| --- | --- |\n| C | D |'))
        for style in tables.STYLES:
            model['style']=style
            result=tables.latex(model,cap,'tab:test',str)
            self.assertEqual(r'\tabcolsep-2pt' in result,style=='grid')
        model['style']='three'
        model['cells'][0]['edges']={'right':.5}
        self.assertIn(r'\tabcolsep-2pt',tables.latex(model,cap,'tab:test',str))

    def test_pagination_without_repeatable_header(self):
        cap, model = tables.parse(tables.from_markdown('T\n| A |\n| --- |\n| C |'))
        for header in (0,2,1):
            model['header']=header
            if header==1:
                model['cells'][0]['rs']=2
                model['cells'].pop()
            result=tables.latex(model,cap,'tab:test',str)
            self.assertIn(r'\pagegoal-\pagetotal',result)
            self.assertIn(r'续表~\thetable',result)
            self.assertNotIn('A',result.split(r'\endhead')[0])
            self.assertIn('A',result.split(r'\endhead')[1])

    def test_latex_real_table(self):
        cap, model = tables.parse(tables.from_markdown('T\n| A | B |\n| --- | --- |\n| C | D |'))
        model['cells'][0]['cs']=2
        model['cells'].pop(1)
        model['note']='Notes'
        result=tables.latex(model,cap,'tab:test',lambda s:s)
        for token in (r'\begin{longtable}',r'\caption{T}\label{tab:test}',r'\multicolumn{2}',r'\toprule',r'\midrule',r'\bottomrule',r'\endfirsthead',r'\endhead','Notes'):
            self.assertIn(token,result)


if __name__ == '__main__': unittest.main()
