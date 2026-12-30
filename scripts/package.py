"""The private build stages a single runtime for all delivery paths."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import zipfile

TAG = 'v0.3.0-experimental'
ZIP = f'murmur-offline-{TAG}.zip'
SOURCE = f'murmur-source-{TAG}.zip'
FONTS = ['inter-OFL.txt', 'spacegrotesk-OFL.txt', 'material-icons.txt']
RUNTIME = {
    'LICENSE', 'murmur.js', 'help.html', 'workers/worker.js', 'workers/capture.js',
    'models/en-es-it-pt.tzf.gz', 'models/silero_vad.onnx.gz',
    'wasm/base3.wasm', 'wasm/fast3.wasm',
    *(f'licenses/{font}' for font in FONTS),
    *(f'licenses/engine/{name}' for name in
      ['Rust.html', 'LICENSE', 'NOTICE.txt', 'Silero-MIT.txt', 'models.sha256', 'wasm.sha256'])
}


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def manifest(root, names):
    return ''.join(f'{digest(root / name)}  {name}\n' for name in sorted(names))


def archive(destination, root, names, prefix):
    with zipfile.ZipFile(destination, 'w') as bundle:
        for name in sorted(names):
            path = root / name
            if path.is_symlink() or not path.is_file() or not path.stat().st_size:
                raise ValueError(f'The build cannot package {name}.')
            entry = zipfile.ZipInfo(prefix + '/' + name)
            entry.external_attr = (0o100755 if path.stat().st_mode & 0o111 else 0o100644) << 16
            with path.open('rb') as src, bundle.open(entry, 'w') as dst:
                shutil.copyfileobj(src, dst)


def verify(root):
    runtime = root / 'murmur'
    files = {str(p.relative_to(runtime)) for p in runtime.rglob('*') if p.is_file()}
    if files != RUNTIME | {'SHA256SUMS'}:
        raise ValueError(f'The runtime inventory differs by {files ^ (RUNTIME | {"SHA256SUMS"})}.')
    if (runtime / 'SHA256SUMS').read_text() != manifest(runtime, RUNTIME):
        raise ValueError('The runtime digest list differs from the files.')
    with zipfile.ZipFile(root / ZIP) as bundle:
        if sorted(bundle.namelist()) != sorted('murmur/' + name for name in files):
            raise ValueError('The ZIP inventory differs from the runtime.')
        for name in bundle.namelist():
            with bundle.open(name) as stream:
                if hashlib.file_digest(stream, 'sha256').hexdigest() != digest(root / name):
                    raise ValueError(f'The ZIP differs at {name}.')


def build(root):
    runtime = root / 'murmur'
    subprocess.run(['engine/build.sh', runtime], check=True)
    subprocess.run(['node', 'sdk/build.mjs', runtime], check=True)
    for name in FONTS:
        shutil.copyfile(Path('licenses') / name, runtime / 'licenses' / name)
    shutil.copyfile('LICENSE', runtime / 'LICENSE')
    shutil.copyfile('help.html', runtime / 'help.html')
    shutil.copyfile('help.html', root / 'help.html')
    (runtime / 'SHA256SUMS').write_text(manifest(runtime, RUNTIME))
    archive(root / ZIP, runtime, RUNTIME | {'SHA256SUMS'}, 'murmur')
    verify(root)
    sources = [
        'LICENSE', 'index.html', 'help.html', 'README.md', 'CHANGELOG.md', 'Makefile', 'DESIGN.md',
        'package.json', 'package-lock.json', 'docs/scriptorium.yaml',
        '.rift.yaml', 'AGENTS.md', 'engine/tinyasr/LICENSE', 'engine/tinyasr/Cargo.lock'
    ]
    for pattern in [
        'engine/*.sh', 'engine/*.md', 'engine/*.js', 'engine/*.sha256',
        'engine/tests/*.sh', 'engine/tests/*.mjs', 'engine/licenses/*.txt',
        'engine/tinyasr/*.toml', 'engine/tinyasr/src/*.rs', 'engine/tinyasr/src/lid/*.rs',
        'engine/tinyasr/include/*.h', 'engine/tinyasr/README.md',
        'engine/tinyasr/web/wasm/*.toml', 'engine/tinyasr/web/wasm/src/*.rs',
        'sdk/*.js', 'sdk/*.mjs', 'sdk/tests/*.mjs', 'site/*.md', 'site/*.mjs', 'site/landing.html',
        'site/tests/*.mjs', 'scripts/*.py', 'scripts/*.sh', 'tests/*.mjs',
        'tests/*.py', 'tests/*.js', 'tests/*.html', 'licenses/*.txt', 'docs/chapters/*.md'
    ]:
        sources.extend(str(p) for p in Path('.').glob(pattern))
    with tempfile.TemporaryDirectory(dir=root) as folder:
        source = Path(folder)
        for name in sources:
            (source / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(name, source / name)
            shutil.copymode(name, source / name)
        for model in sorted((runtime / 'models').iterdir()):
            name = 'models/' + model.name
            (source / 'models').mkdir(exist_ok=True)
            os.link(model, source / name)
            sources.append(name)
        archive(root / SOURCE, source, sources, f'murmur-source-{TAG}')
    (root / 'SHA256SUMS').write_text(manifest(root, [ZIP, SOURCE]))
    shutil.copytree(runtime, root / TAG, copy_function=os.link)
    for page, mode in [('index.html', 'private'), ('release.html', 'release')]:
        subprocess.run(['node', 'site/stage.mjs', root / ZIP, root / page, mode], check=True)
    for name in ['device.html', 'score.js', 'host.html']:
        shutil.copyfile(Path('tests') / name, root / name)
    print((root / 'SHA256SUMS').read_text(), end='')


if __name__ == '__main__':
    out = Path('dist')
    with tempfile.TemporaryDirectory(dir='.') as tmp:
        stage = Path(tmp) / 'dist'
        build(stage)
        if out.exists():
            if not (out / '.murmur-build').is_file():
                raise SystemExit('The output directory belongs to another build.')
            out.rename(Path(tmp) / 'old')
        (stage / '.murmur-build').touch()
        stage.rename(out)
