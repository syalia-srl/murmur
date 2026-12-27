import tempfile
from pathlib import Path
import unittest

from scripts.check import select, SUITES
from scripts.package import archive, manifest, verify, RUNTIME, ZIP


class Checks(unittest.TestCase):
    def test_map(self):
        self.assertEqual(select(['sdk/api.js']), {'sdk', 'site'})
        self.assertEqual(select(['engine/worker.js']), {'engine', 'sdk'})
        self.assertEqual(select(['site/stage.mjs', 'index.html']), {'site'})
        self.assertEqual(select(['site/README.md', 'new']), SUITES)
        self.assertEqual(select([]), SUITES)
        self.assertEqual({p.parts[0] for p in Path().glob('*/tests/*.test.mjs')}, SUITES)

    def test_book(self):
        example = Path('docs/chapters/01-quick-start.md').read_text().split('```html\n')[1].split('```')[0]
        self.assertEqual(example, Path('tests/host.html').read_text())
        for page in ['index', 'quick-start', 'user-guide', 'developer-guide']:
            html = Path('docs/site', page + '.html').read_text()
            self.assertNotIn('Traceback (most recent call last)', html)
            self.assertIn('Murmur', html)

    def test_archive(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stage = root / 'murmur'
            for name in RUNTIME:
                path = stage / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(name)
            sums = stage / 'SHA256SUMS'
            sums.write_text(manifest(stage, RUNTIME))
            archive(root / ZIP, stage, RUNTIME | {'SHA256SUMS'}, 'murmur')
            verify(root)
            (stage / 'workers/worker.js').write_text('broken')
            with self.assertRaisesRegex(ValueError, 'digest'):
                verify(root)
            sums.write_text(manifest(stage, RUNTIME))
            with self.assertRaisesRegex(ValueError, 'ZIP'):
                verify(root)
            (stage / 'unknown').touch()
            with self.assertRaisesRegex(ValueError, 'inventory'):
                verify(root)
