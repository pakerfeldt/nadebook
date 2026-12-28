#!/usr/bin/env python3
"""Turn the entity lists of CS2's maps into the spawn points the Windows app offers.

Usage: tools/import_spawns.py <dir>
  dir: searched for maps/<map>/entities/default_ents.vents, extracted per map with
       Source2Viewer-CLI -i <map>.vpk --vpk_filepath maps/<map>/entities/default_ents -d -o <dir>/<map>

Writes tools/capture/spawns.json: { map: { T: [[x, y, z, yaw], ...], CT: ... } }. Only the spawns a
competitive match uses: enabled, with priority 0. In order from left to right on the radar.
"""
import json, re, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# The site's maps, and the other maps in CS2's competitive list (gamemodes.txt).
MAPS = [f"de_{m['id']}" for m in json.loads((ROOT / 'src/maps.json').read_text())] + ['de_cbble', 'cs_italy', 'cs_office']
SIDES = {'info_player_terrorist': 'T', 'info_player_counterterrorist': 'CT'}
BUTTONS = 16  # as many as the app has room for


def short(n):
    n = round(float(n), 2)
    return int(n) if n == int(n) else n


def numbers(s):
    return [short(n) for n in re.findall(r'-?\d+(?:\.\d+)?', s)]


def spawns(text):
    out = {'T': [], 'CT': []}
    for block in re.split(r'^====\d+====$', text, flags=re.M):
        e = dict(re.findall(r'^(\w+)[ \t]+(.+?)[ \t]*$', block, re.M))
        side = SIDES.get(e.get('classname', '').strip('"'))
        if not side or e.get('enabled') != 'true' or e.get('priority') != '0':
            continue
        x, y, z = numbers(e['origin'])
        yaw = numbers(e['angles'])[1]
        out[side].append([x, y, z, yaw])
    for s in out.values():
        s.sort(key=lambda p: (p[0], -p[1]))
    return out


def main(folder):
    found = {p.parent.parent.name: p for p in Path(folder).rglob('default_ents.vents')}
    lines = []
    for m in MAPS:
        s = spawns(found[m].read_text())
        for side, points in s.items():
            if not 5 <= len(points) <= BUTTONS:
                sys.exit(f'{m}: {len(points)} {side} spawns')
        print(f'{m}: {len(s["T"])} T, {len(s["CT"])} CT')
        lines.append(f'  "{m}": {json.dumps(s)}')
    (ROOT / 'tools/capture/spawns.json').write_text('{\n' + ',\n'.join(lines) + '\n}\n')


if __name__ == '__main__':
    main(sys.argv[1])
