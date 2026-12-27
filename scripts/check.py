import os
from pathlib import Path
import subprocess
import sys

SUITES = {'sdk', 'engine', 'site'}


def select(names):
    suites = set()
    for name in names:
        area = name.partition('/')[0]
        if area == 'engine':
            suites.update(['engine', 'sdk'])
        elif area == 'sdk':
            suites.update(['sdk', 'site'])
        elif area in {'site', 'help.html', 'index.html'}:
            suites.add('site')
        else:
            return SUITES
    return suites or SUITES


def changed():
    base = os.getenv('BASE', 'origin/main')
    fork = subprocess.check_output(['git', 'merge-base', base, 'HEAD'], text=True).strip()
    return [path for args in (['diff', '--name-only', '--no-renames', fork],
                              ['ls-files', '--others', '--exclude-standard'])
            for path in subprocess.check_output(['git', *args, '-z']).decode().split('\0') if path]


if __name__ == '__main__':
    suites = select(changed()) if sys.argv[1] == 'affected' else SUITES
    subprocess.run([sys.executable, '-m', 'unittest', 'discover', '-s', 'tests'], check=True)
    tests = [str(p) for suite in sorted(suites) for p in Path(suite, 'tests').glob('*.test.mjs')]
    subprocess.run(['node', '--test', '--test-reporter=spec', 'tests/score.test.mjs', *tests], check=True)
    if 'engine' in suites:
        subprocess.run(['cargo', 'test', '--manifest-path', 'engine/tinyasr/Cargo.toml',
                        '--locked', '--offline', '--lib', '--features', 'c-api'], check=True)
