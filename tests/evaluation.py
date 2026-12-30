"""Stage public engines or freeze a local corpus, without sending any recordings."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import zipfile

AEGIS = 'b6277ff985b201552a379ee0e3d31df610fd4b4e'
ZIP = 'murmur-offline-v0.2.0.zip'
PINS = {
    ZIP: 'd8b34f7d618b14ee30354265e3ab15aeb0da3d2eb9f65e618e9349216a08413f',
    'needle.js': 'f3f7366dcad9555b792ee519d2518f3c506038bcb2ffd179e76e850000749359',
    'needle.wasm': 'c19b9ddf9c7de4eb4f37e5f1811c5bbea9f099041d2a27284daf89789ee8523d',
    'whistle.cact': 'b6e02f048568ac5d01a2042556c658061e699acbc0aa2a1439f52f3d461dffeb',
}
# The short smoke case is the only one available during development.
CASES = [
    ('smoke', ['Open the blue folder.'], 'en', [], 0),
    ('spanish', ['La biblioteca abre mañana por la tarde.'], 'es', [], 0),
    ('english', ['Please move the green notebook to the desk.'], 'en', [], 0),
    ('technical', ['El servicio de Docker guarda los datos en Python.'], 'es', ['Docker', 'Python'], 0),
    ('switch1', ['La pantalla ya funciona.', 'Send the report before lunch.'], 'es en', [], 800),
    ('switch2', ['We can try again.', 'Vamos a revisar los archivos.'], 'en es', [], 800),
    ('switch3', ['El equipo está listo.', 'Check the logs now.', 'Después cerramos la sesión.'], 'es en es', ['logs'], 0),
    ('quiet', [], '', [], 2000),
]


def sha(data):
    return hashlib.sha256(data).hexdigest()


def stage(root, repo):
    whistle = root / 'whistle'
    whistle.mkdir(exist_ok=True)
    for name, digest in PINS.items():
        dest = root / name if name == ZIP else whistle / name
        if not dest.exists():
            if name == ZIP:
                subprocess.run(['gh', 'release', 'download', 'v0.2.0', '-R', 'syalia-srl/murmur',
                                '-p', ZIP, '-D', root], check=True)
            else:
                part = ('whistle/resolve/b358ddadd89b7a713b5aa131f23032d3cca1b251' if name == 'whistle.cact'
                        else 'needle3/resolve/c7c415a3d1b3d929014bc6e866d51ebb971f7089/wasm')
                subprocess.run(['curl', '-fsSL', 'https://huggingface.co/Cactus-Compute/' + part + '/' + name,
                                '-o', dest], check=True)
        if sha(dest.read_bytes()) != digest:
            raise ValueError('Asset digest mismatch: ' + name)
    with zipfile.ZipFile(root / ZIP) as archive:
        archive.extractall(root / 'release')
    for name in ['dictation.js', 'dictation.worker.js', 'labels.js', 'labels/en.js', 'labels/es.js']:
        dest = whistle / name
        dest.parent.mkdir(exist_ok=True)
        dest.write_bytes(subprocess.check_output(['git', '-C', repo, 'show',
                                                  AEGIS + ':src/aegis/client/js/' + name]))


def decode(args, data=None):
    return subprocess.check_output(['ffmpeg', '-v', 'error', *args, '-ac', '1', '-ar', '16000',
                                    '-f', 'f32le', '-'], input=data, stderr=subprocess.DEVNULL)


def speak(lang, phrase):
    if lang == 'es':
        wav = subprocess.check_output(['espeak-ng', '-s', '165', '-v', 'es-la', '--stdout', phrase])
        return decode(['-i', '-'], wav)
    return decode(['-f', 'lavfi', '-i', "flite=text='" + phrase + "':voice=rms"])


def freeze(root, human):
    folder = root / ('human' if human else 'synthetic')
    folder.mkdir(mode=0o700)
    manifest = []
    for name, spans, langs, terms, pause in CASES:
        if human:
            pcm = decode(['-i', str(human / (name + '.wav'))])
        else:
            gap = bytes(pause * 64)
            pcm = gap.join(speak(lang, phrase) for lang, phrase in zip(langs.split(), spans, strict=True)) if spans else gap
        if not pcm or len(pcm) % 4:
            raise ValueError('Invalid PCM for ' + name)
        (folder / (name + '.raw')).write_bytes(pcm)
        manifest.append(dict(name=name, spans=spans, langs=langs, terms=terms, sha256=sha(pcm)))
    data = json.dumps(manifest, ensure_ascii=False, indent=2).encode()
    (folder / 'cases.json').write_bytes(data)
    print(sha(data), len(manifest), 'frozen cases')


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('root', type=Path)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--assets', type=Path, metavar='AEGIS_REPO')
    action.add_argument('--synthetic', action='store_true')
    action.add_argument('--consented-recordings', type=Path)
    args = parser.parse_args()
    root = args.root.resolve()
    if root.is_relative_to(Path(__file__).resolve().parents[1]):
        parser.error('The evaluation directory must be outside this repository.')
    root.mkdir(exist_ok=True, parents=True, mode=0o700)
    if args.assets:
        stage(root, args.assets)
        print(len(PINS), 'verified assets')
    else:
        freeze(root, args.consented_recordings)
