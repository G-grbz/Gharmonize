"""Refresh the bundled subset manually. Normal Android builds are offline."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import re
import subprocess

REV = '7ae0f56d53074872b028649617a22bbb4232feb7'
ROOT = f'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/{REV}/'
ASSETS = Path(__file__).resolve().parents[1] / 'app/src/main/assets'
MODELS = """
AKG K371
AKG K702
Apple AirPods Max
Apple Airpods Pro 2
Apple AirPods Pro
Audio-Technica ATH-M50x
Audio-Technica ATH-M40x
Beyerdynamic DT 770 Pro (80 Ohm)
Beyerdynamic DT 990 Pro
Bose QuietComfort 35 II
Bose QuietComfort 45
Focal Clear
HIFIMAN Sundara
HIFIMAN Edition XS
Koss KSC75
Koss Porta Pro
KZ ZSN Pro X
KZ ZS10 Pro
Moondrop Aria
Moondrop Chu
Moondrop Blessing 2
Samsung Galaxy Buds2 Pro
Samsung Galaxy Buds Pro
Samsung Galaxy Buds2
Sennheiser HD 560S
Sennheiser HD 600
Sennheiser HD 650
Sennheiser HD 6XX
Sennheiser HD 800 S
Sennheiser IE 600
Sony WH-1000XM3
Sony WH-1000XM4
Sony WH-1000XM5
Sony WF-1000XM4
Sony WF-1000XM5
Sony MDR-7506
Truthear Hexa
Truthear x Crinacle Zero
7Hz Salnotes Zero
""".strip().splitlines()


def get(path):
    return subprocess.check_output(['curl', '-fsSL', '--retry', '2', '--max-time', '40', ROOT + path],
                                   encoding='utf-8').strip()


def profile(entry):
    model, path, source = entry
    filename = path.split('/')[-1] + '%20ParametricEQ.txt'
    data = get('results/' + path + '/' + filename)
    if not data.startswith('Preamp: ') or not 2 <= len(data.splitlines()) <= 17:
        raise ValueError(path)
    return f'{model}\t{source}\n{data}'


if __name__ == '__main__':
    index = re.findall(r'^- \[(.+?)\]\(\./(.+)\) by (.+)$', get('results/INDEX.md'), re.M)
    selected = []
    for name in sorted(MODELS, key=str.casefold):
        matches = [row for row in index if row[0].casefold() == name.casefold()]
        if not matches:
            raise ValueError(name)
        selected.extend(matches[:2])
    license_text = get('LICENSE')
    with ThreadPoolExecutor(max_workers=5) as pool:
        profiles = list(pool.map(profile, selected))
    (ASSETS / 'autoeq.txt').write_text('\n\n'.join(profiles) + '\n', encoding='utf-8')
    (ASSETS / 'licenses/AutoEq.txt').write_text(
        f'https://github.com/jaakkopasanen/AutoEq/tree/{REV}/results\n\n{license_text}\n', encoding='utf-8')
    print(f'{len(profiles)} profiles for {len(MODELS)} models')
