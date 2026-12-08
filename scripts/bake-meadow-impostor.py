"""Bake the shipped grass and flowers into upper-hemisphere views. Run from the repo root with NumPy and Pillow."""
import json
import subprocess

import numpy as np
from PIL import Image, ImageDraw

AA = 8
layout, raw = json.loads(subprocess.check_output(['node', '--input-type=module', '-e', """
import { readFile } from 'node:fs/promises';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { meadowAtlasLayout } from './src/meadow-impostor.js';
import { wildflower } from './src/wildflowers.js';
const bytes = await readFile('assets/meadow-leaves.glb');
const {scene} = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength),'');
const meshes = [scene.getObjectByName('Meadow').geometry, ...['lupine','arnica','everlasting'].map(k=>wildflower(k))];
console.log(JSON.stringify([meadowAtlasLayout, meshes.map(g=>[[...g.attributes.position.array],[...g.attributes.color.array],[...g.index.array]])]));
"""]))
WIDTH, HEIGHT, GRID, TILE = (layout[k] for k in ('width', 'height', 'grid', 'tile'))
meshes = [(np.reshape(p, (-1, 3)), np.reshape(c, (-1, 3)), np.reshape(i, (-1, 3))) for p, c, i in raw]
rng = np.random.default_rng(83472)


def plant(kind, x, z, width, height):
    pos, colors, faces = meshes[kind]
    angle = rng.uniform(0, 2*np.pi)
    c, s = np.cos(angle), np.sin(angle)
    points = pos @ np.array([[c*width, 0, s*width], [0, height, 0], [-s*width, 0, c*width]])
    return (points + [x, -HEIGHT/2, z])[faces], colors[faces].mean(axis=1)


grass = []
flowers = []
for i in range(8):
    angle = i * 2.4 + rng.uniform(-.22, .22)
    distance = .44 * np.sqrt(i) * rng.uniform(.85, 1.1)
    px, pz = distance * np.cos(angle), distance * np.sin(angle)
    grass.append(plant(0, px, pz, rng.uniform(.85, 1.32), rng.uniform(1.1, 1.65)))
    for _ in range(5):
        ox, oz = rng.uniform(-.31, .31, 2)
        flowers.append(plant(rng.choice([1, 1, 2, 2, 3]), px+ox, pz+oz, 1, rng.uniform(1.1, 1.6)))

atlas = Image.new('RGBA', (GRID*TILE, 2*GRID*TILE))
for variant, plants in enumerate([grass, grass+flowers]):
    triangles, linear = map(np.concatenate, zip(*plants))
    rgb = np.rint(255*np.clip(1.055*np.maximum(linear, 0)**(1/2.4)-.055, 0, 1)).astype('uint8')
    fills = [tuple(map(int, c))+(255,) for c in rgb]
    for j in range(GRID):
        for i in range(GRID):
            u, v = np.array([i, j])*2/(GRID-1)-1
            x, z = (u-v)/2, (u+v)/2
            eye = np.array([x, 1-abs(x)-abs(z), z])
            eye /= np.linalg.norm(eye)
            side = np.array([eye[2], 0, -eye[0]])
            horizontal = np.linalg.norm(side)
            side = side/horizontal if horizontal > 1e-6 else np.array([1, 0, 0])
            up = np.cross(eye, side)
            frame_height = HEIGHT*horizontal + WIDTH*eye[1]
            xy = np.stack([triangles@side/WIDTH + .5, .5 - triangles@up/frame_height], axis=-1)
            polys = np.rint(xy*TILE*AA).astype(int).reshape(-1, 6).tolist()
            tile = Image.new('RGBA', (TILE*AA, TILE*AA))
            draw = ImageDraw.Draw(tile)
            for t in np.argsort((triangles@eye).mean(axis=1)):
                draw.polygon(polys[t], fill=fills[t])
            tile = tile.resize((TILE, TILE), Image.Resampling.LANCZOS)
            atlas.paste(tile, (i*TILE, (2*GRID-1-j-variant*GRID)*TILE))
atlas.save('assets/meadow-impostor.webp', lossless=True, exact=True)
