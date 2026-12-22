#!/usr/bin/env python3
"""Turn files extracted from CS2's pak01 into site assets.

Usage: tools/import_maps.py <overviews_dir> <png_dir>
  overviews_dir: folder holding de_<map>.txt (resource/overviews)
  png_dir:       folder holding images/overheadmaps/*.png and
                 images/map_icons/screenshots/720p/*.png (Source2Viewer-CLI output)

Writes public/maps/<map>/{radar,radar_lower,cover}.webp and src/maps.json.
"""
import json, re, subprocess, sys
from pathlib import Path

MAPS = {
    'ancient': 'Ancient', 'anubis': 'Anubis', 'cache': 'Cache', 'dust2': 'Dust II',
    'inferno': 'Inferno', 'mirage': 'Mirage', 'nuke': 'Nuke', 'overpass': 'Overpass',
    'train': 'Train', 'vertigo': 'Vertigo',
}
ROOT = Path(__file__).resolve().parent.parent


def parse_kv(text):
    """Minimal Valve KeyValues parser (quoted keys/values, nested braces, // comments)."""
    tokens = re.findall(r'"([^"]*)"|([{}])', re.sub(r'//[^\n]*', '', text))
    tokens = [a if b == '' else b for a, b in tokens]
    pos = 0

    def block():
        nonlocal pos
        out = {}
        while pos < len(tokens):
            t = tokens[pos]; pos += 1
            if t == '}':
                return out
            nxt = tokens[pos]; pos += 1
            out[t] = block() if nxt == '{' else nxt
        return out

    return block()


def webp(src, dst, width=None):
    dst.parent.mkdir(parents=True, exist_ok=True)
    args = ['vips', 'thumbnail', str(src), f'{dst}[Q=85,alpha_q=100]', str(width or 4096)]
    subprocess.run(args, check=True)


def content_box(png, pad=24, size=1024):
    """Bounding box of the radar's non-transparent pixels, padded: [x, y, w, h]."""
    tmp = Path('/tmp') / f'nadebook_alpha_{png.stem}.v'
    subprocess.run(['vips', 'extract_band', str(png), str(tmp), '3'], check=True, stderr=subprocess.DEVNULL)
    out = subprocess.run(['vips', 'find_trim', str(tmp), '--background', '0', '--threshold', '20'],
                         check=True, capture_output=True, text=True).stdout.split()
    tmp.unlink(missing_ok=True)
    x, y, w, h = map(int, out)
    x0, y0 = max(0, x - pad), max(0, y - pad)
    x1, y1 = min(size, x + w + pad), min(size, y + h + pad)
    return [x0, y0, x1 - x0, y1 - y0]


def union(a, b):
    x0, y0 = min(a[0], b[0]), min(a[1], b[1])
    x1, y1 = max(a[0] + a[2], b[0] + b[2]), max(a[1] + a[3], b[1] + b[3])
    return [x0, y0, x1 - x0, y1 - y0]


def main(ov_dir, png_dir):
    ov_dir, png_dir = Path(ov_dir), Path(png_dir)
    out = []
    for key, name in MAPS.items():
        kv = parse_kv((ov_dir / f'de_{key}.txt').read_text(errors='replace'))
        d = next(iter(kv.values()))
        entry = {
            'id': key, 'name': name,
            'posX': float(d['pos_x']), 'posY': float(d['pos_y']), 'scale': float(d['scale']),
            'radarSize': 1024,
        }
        pt = lambda k: [float(d[f'{k}_x']), float(d[f'{k}_y'])] if f'{k}_x' in d and f'{k}_y' in d else None
        spawns = {s: pt(k) for s, k in (('T', 'TSpawn'), ('CT', 'CTSpawn')) if pt(k)}
        sites = {s: pt(k) for s, k in (('A', 'bombA'), ('B', 'bombB')) if pt(k)}
        if spawns: entry['spawns'] = spawns
        if sites: entry['sites'] = sites
        vs = d.get('verticalsections')
        if isinstance(vs, dict) and 'lower' in vs:
            entry['lowerBelowZ'] = float(vs['lower']['AltitudeMax'])
        base = ROOT / 'public' / 'maps' / key
        upper = png_dir / f'images/overheadmaps/de_{key}_radar_psd.png'
        webp(upper, base / 'radar.webp')
        entry['view'] = content_box(upper)
        lower = png_dir / f'images/overheadmaps/de_{key}_lower_radar_psd.png'
        if lower.exists() and 'lowerBelowZ' in entry:
            webp(lower, base / 'radar_lower.webp')
            entry['hasLower'] = True
            entry['view'] = union(entry['view'], content_box(lower))
        webp(png_dir / f'images/map_icons/screenshots/720p/de_{key}_png.png', base / 'cover.webp', 640)
        out.append(entry)
        print(f'{key}: pos=({entry["posX"]},{entry["posY"]}) scale={entry["scale"]} lower={entry.get("lowerBelowZ")}')
    (ROOT / 'src' / 'maps.json').write_text(json.dumps(out, indent=2) + '\n')


if __name__ == '__main__':
    main(*sys.argv[1:3])
