import { SUN_DIRECTION } from './cloud-field.js';

export const seasons = {
  spring: { meadow: '#edffe8', foliage: '#b6f699', grass: '#edffe8', winter: 0 },
  summer: { meadow: '#faf8e0', foliage: '#83bc75', grass: '#faf8e0', winter: 0 },
  autumn: { meadow: '#f7dbb1', foliage: '#ffffff', grass: '#f7dbb1', winter: 0 },
  winter: { meadow: '#c9d4dd', foliage: '#adc2c4', grass: '#adb5a8', winter: 1 },
};

export const daylight = {
  dawn: { direction: [0.18, 0.20, 0.98], sun: '#ffa67f', sky: '#efb2ad', air: '#e5c0c6', power: 2.65, ambient: 0.78 },
  day: { direction: SUN_DIRECTION, sun: '#ffdfb0', sky: '#ffffff', air: '#ffffff', power: 5.9, ambient: 0.88 },
  dusk: {
    direction: [-0.24, 0.205, -0.95],
    sun: '#ff875b',
    sky: '#ed9b89',
    air: '#d5a1b3',
    power: 2.15,
    ambient: 0.64,
  },
  night: {
    direction: [0.76, 0.48, -0.25],
    sun: '#a5c9ff',
    sky: '#2c3b58',
    air: '#283852',
    power: 0.32,
    ambient: 0.29,
  },
};
