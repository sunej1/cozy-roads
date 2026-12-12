"""Bake HYG v4.0 stars into the fixed northern night preset.

Run python3 scripts/bake-stars.py path/to/hygdata_v40.csv.gz
Source and license are recorded in public/art-credits.txt.
"""
import csv
import gzip
import math
import struct
import sys
from pathlib import Path

WIDTH = 128
LATITUDE = math.radians(49)
SIDEREAL = 6 * math.pi / 12


def project(ra, dec):
    hour = SIDEREAL - ra
    east = -math.cos(dec) * math.sin(hour)
    south = math.cos(dec) * math.cos(hour) * math.sin(LATITUDE) - math.sin(dec) * math.cos(LATITUDE)
    up = math.sin(dec) * math.sin(LATITUDE) + math.cos(dec) * math.cos(hour) * math.cos(LATITUDE)
    if up <= 0:
        return None
    # Lambert azimuthal equal-area projection, zenith at the centre.
    scale = (WIDTH / 2) / math.sqrt(1 + up)
    return WIDTH / 2 + east * scale, WIDTH / 2 + south * scale


def bake(source):
    buckets = [[] for _ in range(WIDTH**2)]
    with gzip.open(source, 'rt', encoding='utf-8-sig') as catalog:
        for star in csv.DictReader(catalog):
            if star['id'] == '0' or not star['mag'] or float(star['mag']) > 6:
                continue
            position = project(float(star['rarad']), float(star['decrad']))
            if position is None:
                continue
            x, y = position
            flux = 10 ** (-0.4 * float(star['mag']))
            bv = float(star['ci'] or 0.65)
            buckets[int(y) * WIDTH + int(x)].append((x, y, flux, bv))

    offset = WIDTH**2
    header = bytearray()
    data = bytearray()
    for stars in buckets:
        header.extend(struct.pack('<4f', offset, len(stars), 0, 0))
        for star in stars:
            data.extend(struct.pack('<4f', *star))
        offset += len(stars)
    data.extend(bytes((-offset % WIDTH) * 16))
    output = Path(__file__).resolve().parents[1] / 'assets' / 'hyg-stars.bin'
    output.write_bytes(gzip.compress(header + data, mtime=0))
    print(f'{offset - WIDTH**2} stars above the horizon, {output.stat().st_size} bytes')


if __name__ == '__main__':
    bake(sys.argv[1])
