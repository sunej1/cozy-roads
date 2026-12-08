import * as THREE from 'three/webgpu';

// Field characters follow the Burke Herbarium accounts for lupine, arnica, and pearly everlasting.
export function wildflower(kind, distant = false) {
  const positions = [], colors = [], indices = [];
  const green = '#4b793d', leaf = '#69944f';
  const tint = new THREE.Color();
  function vertex(x, y, z, color) {
    positions.push(x, y, z);
    tint.set(color).toArray(colors, colors.length);
  }

  function stalk(x, y, z, tipX, tipY, tipZ, radius) {
    const first = positions.length / 3;
    for (let j = 0; j < 3; j++) {
      const a = j * Math.PI * 2 / 3;
      const dx = radius * Math.cos(a), dz = radius * Math.sin(a);
      vertex(x + dx, y, z + dz, green);
      vertex(tipX + dx * 0.65, tipY, tipZ + dz * 0.65, leaf);
      const k = first + j * 2, next = first + (j + 1) % 3 * 2;
      indices.push(k, k + 1, next, next, k + 1, next + 1);
    }
  }

  function blade(x, y, z, angle, length, rise, width, baseColor, endColor) {
    const c = Math.cos(angle), s = Math.sin(angle), first = positions.length / 3;
    if (distant) {
      vertex(x - s * width, y, z + c * width, baseColor);
      vertex(x + s * width, y, z - c * width, baseColor);
      vertex(x + length * c, y + rise, z + length * s, endColor);
      indices.push(first, first + 2, first + 1);
      return;
    }
    vertex(x, y, z, baseColor);
    for (const [reach, spread] of [[0.45, 1], [0.81, 0.65]]) {
      for (const side of [-1, 1]) {
        vertex(x + length * reach * c - side * width * spread * s, y + rise * reach + width * spread * 0.33,
          z + length * reach * s + side * width * spread * c, endColor);
      }
    }
    vertex(x + length * c, y + rise, z + length * s, endColor);
    indices.push(first, first + 2, first + 1, first + 1, first + 2, first + 3,
      first + 3, first + 2, first + 4, first + 3, first + 4, first + 5);
  }

  // The pale throat sits inside an upright banner. Two darker wings cup the protruding keel.
  function pea(y, angle, size) {
    const first = positions.length / 3, c = Math.cos(angle), s = Math.sin(angle);
    if (distant) {
      vertex(0, y, 0, '#584799');
      vertex(size * (c - 0.55 * s), y + size, size * (s + 0.55 * c), '#aea7db');
      vertex(size * (c + 0.55 * s), y + size, size * (s - 0.55 * c), '#8981c3');
      indices.push(first, first + 1, first + 2);
      return;
    }
    for (const [reach, rise, side, color] of [
      [0, 0, 0, '#544886'], [0.46, 0.45, 0, '#e2dbdc'],
      [0.58, 0.69, -0.49, '#8981c3'], [0.80, 1.12, -0.29, '#aea7db'],
      [0.82, 1.14, 0.27, '#aba3d8'], [0.57, 0.66, 0.48, '#8679c0'],
      [0.81, 0.28, -0.33, '#7769b1'], [1.14, 0.12, 0, '#584799'], [0.82, 0.30, 0.30, '#8273bd'],
    ]) vertex(size * (reach * c - side * s), y + size * rise, size * (reach * s + side * c), color);
    for (const i of [1, 2, 3, 1, 3, 4, 1, 4, 5, 0, 2, 1, 0, 1, 5, 0, 7, 6, 0, 8, 7, 6, 7, 1, 1, 7, 8]) {
      indices.push(first + i);
    }
  }

  if (kind === 'lupine') {
    stalk(0, 0, 0, 0, 0.82, 0, 0.009);
    for (let row = 0; row < 4; row += distant ? 2 : 1) {
      const a = row * 2.4, y = 0.12 + row * 0.074;
      const x = 0.095 * Math.cos(a), z = 0.095 * Math.sin(a);
      stalk(0, y, 0, x, y + 0.06, z, 0.004);
      for (let j = 0; j < 7; j++) blade(x, y + 0.06, z, a + j * Math.PI * 2 / 7,
        0.086, 0.024, 0.013, green, leaf);
    }
    for (let row = 0; row < 8; row++) {
      const y = 0.52 + row * 0.040, r = 0.044 - row * 0.0028;
      for (let j = 0; j < 5; j++) {
        const a = j * Math.PI * 2 / 5 + row * 0.53;
        pea(y + 0.008 * Math.sin(a + row), a, r);
      }
    }
  } else if (kind === 'everlasting') {
    // Pearly everlasting has narrow silvery leaves and a cluster of papery white heads.
    stalk(0, 0, 0, 0, 0.64, 0, 0.006);
    for (let j = 0; j < 8; j++) {
      blade(0, 0.09 + j * 0.049, 0, j * 2.4, 0.10 - j * 0.004, 0.033, 0.012, '#7e9179', '#b7c3a9');
    }
    for (let head = 0; head < 11; head += distant ? 2 : 1) {
      const a = head * 2.4, spread = 0.023 * Math.sqrt(head);
      const x = spread * Math.cos(a), z = spread * Math.sin(a), y = 0.66 - spread * 0.32;
      stalk(0, 0.53, 0, x, y, z, 0.0028);
      const first = positions.length / 3;
      vertex(x, y + 0.011, z, '#edc77e');
      vertex(x, y - 0.010, z, '#ada48a');
      const sides = distant ? 4 : 7;
      for (let j = 0; j < sides; j++) {
        const angle = j * Math.PI * 2 / sides;
        vertex(x + 0.015 * Math.cos(angle), y + 0.007, z + 0.015 * Math.sin(angle), '#fff9e8');
        const k = first + 2 + j, next = first + 2 + (j + 1) % sides;
        indices.push(first, next, k, first + 1, k, next);
      }
    }
  } else {
    stalk(0, 0, 0, 0, 0.55, 0, 0.006);
    for (let row = 0; row < 3; row++) {
      for (const a of [row * 1.6, row * 1.6 + Math.PI]) {
        blade(0, 0.09 + row * 0.092, 0, a, 0.12 - row * 0.018, 0.045, 0.031 - row * 0.004, green, leaf);
      }
    }
    for (const [x, y, z] of [[0, 0.55, 0], [-0.083, 0.48, 0.045], [0.069, 0.51, -0.032]]) {
      if (x) stalk(0, 0.32, 0, x, y, z, 0.004);
      const first = positions.length / 3;
      vertex(x, y + 0.013, z, '#eaa525');
      for (let j = 0; j < 10; j++) {
        const a = j * Math.PI / 5;
        vertex(x + 0.016 * Math.cos(a), y, z + 0.016 * Math.sin(a), '#e79d18');
        indices.push(first, first + 1 + (j + 1) % 10, first + 1 + j);
      }
      for (let j = 0; j < 10; j++) {
        const a = j * Math.PI / 5;
        blade(x + 0.012 * Math.cos(a), y, z + 0.012 * Math.sin(a), a, 0.032,
          0.006 * Math.cos(a) - 0.009, 0.0085, '#ffbc21', '#ffdc4f');
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.name = kind === 'lupine' ? 'Lupinus latifolius' : kind === 'arnica' ? 'Arnica latifolia' : 'Anaphalis margaritacea';
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}
