import json
import tempfile
from pathlib import Path
import unittest

from scripts.check import select, SUITES
from scripts.package import archive, manifest, verify, RUNTIME, ZIP, TAG


class Checks(unittest.TestCase):
    def test_distribution_license(self):
        package = json.loads(Path('package.json').read_text())
        locked = json.loads(Path('package-lock.json').read_text())['packages']['']
        for manifest in (package, locked):
            self.assertEqual('v' + manifest['version'], TAG)
            self.assertEqual(manifest['license'], 'Apache-2.0')
        license_text = Path('LICENSE').read_bytes()
        self.assertIn(b'Apache License', license_text)
        self.assertEqual(license_text, Path('engine/tinyasr/LICENSE').read_bytes())
        for file in ('engine/build.sh', 'engine/worker.js'):
            self.assertIn('SPDX-License-Identifier: Apache-2.0', Path(file).read_text())
        guide = Path('help.html').read_text()
        self.assertIn('Apache-2.0', guide)
        self.assertIn(f'murmur-source-{TAG}.zip', guide)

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
