"""Bake one tree atlas from the project root, e.g. python scripts/bake-tree-impostors.py oak-bare.

Requires NumPy, Pillow and the installed Node dependencies. Variants are aspen, oak,
maple, their -bare winter forms, and fir.
"""
import json
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image

# Full octahedron, including cameras looking up from the road or down from freecam.
AA = 3
species = sys.argv[1] if len(sys.argv) > 1 else 'aspen'
bare = species.endswith('-bare')
tree = species.removesuffix('-bare')
layout, GRID, TILE, mesh = json.loads(subprocess.check_output(['node', '--input-type=module', '-e', """
import { readFile } from 'node:fs/promises';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { deciduousTree } from './src/forest.js';
import { treeLayouts, GRID, TILE } from './src/tree-impostor.js';
const species = process.argv[1];
if (!Object.hasOwn(treeLayouts, species)) throw Error('Unknown species ' + species);
let g;
if (species === 'fir') {
  const data = await readFile('assets/fir-canopy.glb');
  const model = await new GLTFLoader().parseAsync(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength), '');
  g = model.scene.getObjectByName('Canopy').geometry;
} else g = deciduousTree(species);
console.log(JSON.stringify([treeLayouts[species], GRID, TILE, ['position','normal','uv'].map(a => [...g.attributes[a].array]).concat([[...g.index.array]])]));
""", tree]))
SPAN, CENTER = layout['span'], np.array(layout['center'])
pos, normals, uv, tris = [np.array(a).reshape(-1, n) for a, n in zip(mesh, (3,3,2,3))]
assert np.linalg.norm(pos-CENTER, axis=1).max() < SPAN/2
if bare:
    assert tree != 'fir'
    tris = tris[uv[tris[:,0],0] > .73]
assets = Path('assets')
spray = np.array(Image.open(assets/('fir-canopy.webp' if tree == 'fir' else 'aspen-spray.webp')).convert('RGBA')) / 255
bark = np.array(Image.open(assets/('oak-bark.webp' if tree == 'oak' else 'maple-bark.webp')).convert('RGB')) / 255


def unit(v):
    return v / np.maximum(1e-9, np.linalg.norm(v, axis=-1, keepdims=True))


def sample(image, u, v):
    h, w = image.shape[:2]
    return image[((1-v) * h).astype(int) % h, (u*w).astype(int) % w]


def bake(ix, iy):
    x, z = 2*np.array([ix, iy])/(GRID-1)-1
    y = 1-abs(x)-abs(z)
    if y < 0:
        x, z = np.copysign(1-abs(z), x), np.copysign(1-abs(x), z)
    view = unit(np.array([x,y,z]))
    right = unit(np.array([view[2], 0, -view[0]])) if abs(y) < 0.999 else np.array([1,0,0])
    up = np.cross(view, right)
    size = TILE * AA
    projected = ((pos-CENTER) @ np.stack([right,up,view]).T) / SPAN + 0.5
    xy = projected[:,:2] * size - 0.5
    depth = np.full((size,size), -1.)
    color = np.zeros((size,size,3))
    normal = np.zeros_like(color)
    leaves = np.zeros_like(depth)
    for tri in tris:
        a,b,c = xy[tri]
        lo = np.maximum(0, np.ceil(xy[tri].min(axis=0)).astype(int))
        hi = np.minimum(size-1, np.floor(xy[tri].max(axis=0)).astype(int))
        if np.any(lo > hi):
            continue
        region = np.s_[lo[1]:hi[1]+1, lo[0]:hi[0]+1]
        py, px = np.mgrid[region]
        ab, ac = b-a, c-a
        det = ab[0]*ac[1]-ab[1]*ac[0]
        if abs(det) < 1e-6:
            continue
        v = ((px-a[0])*ac[1]-(py-a[1])*ac[0])/det
        w = (ab[0]*(py-a[1])-ab[1]*(px-a[0]))/det
        weights = np.stack([1-v-w,v,w],axis=-1)
        d = weights @ projected[tri,2]
        u,t = (weights @ uv[tri]).transpose(2,0,1)
        texel = sample(spray,u,t)
        mask = (weights.min(axis=-1)>=0) & (d>depth[region]) & (texel[:,:,3]>=(0.23 if tree == 'fir' else 0.36))
        if not mask.any():
            continue
        rgb = texel[:,:,:3]
        foliage = tree == 'fir' or uv[tri[0],0] < 0.73
        if not foliage:
            detail = sample(bark,(u-.77)*5,t*.86)**2.2
            rgb = detail**(1/2.2) if tree != 'aspen' else rgb * (0.83 + 0.45*(detail @ [.213,.715,.072]))[:,:,None]**(1/2.2)
        color[region][mask] = rgb[mask]**2.2
        normal[region][mask] = (weights @ normals[tri])[mask]
        leaves[region][mask] = foliage
        depth[region][mask] = d[mask]
    def mean(a):
        return a.reshape(TILE,AA,TILE,AA,-1).mean(axis=(1,3))
    coverage = mean(depth>=0)
    divisor = np.maximum(coverage,1e-9)
    rgb = (mean(color)/divisor)**(1/2.2)
    n = unit(mean(normal))
    # Oct-encode normals in RG, leaving B for depth and A for the foliage fraction.
    p = n[:,:,:2] / np.maximum(1e-9,abs(n).sum(axis=-1,keepdims=True))
    p = np.where(n[:,:,2:] < 0, np.copysign(1-abs(p[:,:,::-1]),p),p)
    data = np.concatenate([p*.5+.5,mean(depth.clip(0))/divisor, .5+.5*mean(leaves)/divisor],axis=-1)
    # Dilate hidden RGB and surface samples so filtering at cutout edges retains their color.
    filled = coverage[:,:,0]>0
    for _ in range(4):
        nxt = filled.copy()
        for axis,step in [(0,1),(1,1),(0,-1),(1,-1)]:
            edge = ~nxt & np.roll(filled,step,axis)
            rgb[edge] = np.roll(rgb,step,axis)[edge]
            data[edge] = np.roll(data,step,axis)[edge]
            nxt |= edge
        filled = nxt
    return np.concatenate([rgb,coverage],axis=-1),data


if __name__ == '__main__':
    atlases = [np.zeros((TILE*GRID,TILE*GRID,4),dtype=np.uint8) for _ in range(2)]
    for y in range(GRID):
        for x in range(GRID):
            for atlas,tile in zip(atlases,bake(x,y)):
                atlas[y*TILE:(y+1)*TILE,x*TILE:(x+1)*TILE] = np.rint(tile.clip(0,1)*255)
    for atlas,name in zip(atlases,['color','surface']):
        Image.fromarray(atlas[::-1]).save(assets/f'{species}-impostor-{name}.webp',lossless=True,exact=True)
