import contextlib
import io
from pathlib import Path
import tempfile
import unittest

import petex
import tex_document as tex
import tex_snapshot as snapshot
from tex_storage import TexStorage


class PeTeXCommandTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.entry = self.root / 'main.tex'
        self.section = dict(id='sec:method', title='Method', level=1, parent=None, order=0, file='thesis/sec-method.md',
                            body='Text [[embed:note]]here[[endembed:note]].\n')
        doc = dict(format='paperediter', version=3, id='a'*32, title='Example',
                   thesis=[self.section], blocks=[dict(id='note', parent=None, order=0, level=1,
                   body='Check 4.81%.\n', file='blocks/note.md', annotation=dict(owner='sec:method'))], trash=[],
                   originalLabels={}, importReport={}, assets={}, sources={}, uploadDirectory=str(self.root/'uploads'))
        for name, raw in TexStorage(self.entry, template='article').encode(doc).items():
            path = self.root/name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(raw)

    def files(self):
        return {p.relative_to(self.root):p.read_bytes() for p in self.root.rglob('*') if p.is_file()}

    def test_rules_exact_authoring_file(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(petex.main(['rules']), 0)
        self.assertEqual(out.getvalue(), petex.RULES.read_text(encoding='utf-8'))
        self.assertNotIn('PAPEREDITER_NATIVE_LOCAL_ONLY', out.getvalue())

    def test_check_is_read_only_and_discovers_resources(self):
        (self.root/'metadata/resources.tex').unlink()
        before = self.files()
        self.assertEqual(petex.check(self.entry), [])
        self.assertEqual(self.files(), before)
        self.assertFalse((self.root/'.git').exists())

    def test_three_independent_errors_and_exit_status(self):
        section = self.root/tex.section_paths([self.section])['sec:method']
        section.write_bytes(section.read_bytes().replace(b'\n', b'\r\n'))
        meta = snapshot.section_meta_path('sec:method')
        (self.root/meta).unlink()
        note = self.root/'annotations/note-note.tex'
        note.write_bytes(note.read_bytes().replace(b'\\%', b'%'))
        before = self.files()
        errors = petex.check(self.entry)
        self.assertEqual(len(errors), 3, errors)
        self.assertTrue(any(n == meta and 'Missing' in msg for n, _, msg in errors))
        self.assertTrue(any(n == section.relative_to(self.root).as_posix() and line == 1 and 'LF' in msg for n, line, msg in errors))
        self.assertTrue(any(n == 'annotations/note-note.tex' and line is not None for n, line, _ in errors))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(petex.main(['check', str(self.entry)]), 1)
        self.assertIn('FAIL: 3 error(s)', out.getvalue())
        self.assertEqual(self.files(), before)

    def test_missing_source(self):
        (self.root/tex.section_paths([self.section])['sec:method']).unlink()
        self.assertTrue(petex.check(self.entry))


if __name__ == '__main__':
    unittest.main()
