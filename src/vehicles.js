export const GARAGE_ORDER = ['wagon', 'camper', 'hatch', 'pickup', 'roadster', 'trail', 'retro', '930', 'hyper', 'gt3rs'];

export const VEHICLES = {
  wagon: {
    name: 'Wayfarer',
    description: 'Family wagon · Progressive throttle and a steady ride on gravel.',
    topSpeed: 28, pull: 5.3, turn: 1.52, roughGrip: 0.78, climb: 0.66, ford: 0.38,
    radius: 0.298, width: 1.88, wheelbase: 2.58, suspension: 0.49,
  },
  camper: {
    name: 'Driftwood',
    description: 'Camper van · Gentle acceleration and wide, easy turns.',
    topSpeed: 23, pull: 4.6, turn: 1.29, roughGrip: 0.76, climb: 0.65, ford: 0.42,
    radius: 0.342, width: 1.91, wheelbase: 2.56, suspension: 0.61,
  },
  hatch: {
    name: 'Mochi',
    description: 'Kei hatchback · Light, nimble and easy to place on tight bends.',
    topSpeed: 27, pull: 5.9, turn: 1.9, roughGrip: 0.68, climb: 0.60, ford: 0.3,
    radius: 0.278, width: 1.56, wheelbase: 2.24, suspension: 0.44,
  },
  roadster: {
    name: 'Bayside',
    description: 'Classic convertible · A low, responsive ride on winding pavement.',
    topSpeed: 36, pull: 7.1, turn: 1.82, roughGrip: 0.57, climb: 0.50, ford: 0.23,
    radius: 0.312, width: 1.705, wheelbase: 2.34, suspension: 0.34,
  },
  pickup: {
    name: 'Timber',
    description: 'Vintage pickup · Steady on dirt with a long wheelbase and strong pull uphill.',
    topSpeed: 29, pull: 6.1, turn: 1.34, roughGrip: 0.93, climb: 0.84, ford: 0.56,
    radius: 0.373, width: 1.94, wheelbase: 2.94, suspension: 0.64,
  },
  retro: {
    name: 'Redline 92',
    description: 'Retro sports coupe · Quick turn-in and lively acceleration on pavement.',
    topSpeed: 40, pull: 8.0, turn: 1.84, roughGrip: 0.60, climb: 0.51, ford: 0.25,
    radius: 0.327, width: 1.88, wheelbase: 2.62, suspension: 0.31,
  },
  hyper: {
    name: 'Solstice',
    description: 'Hypercar · Strongest pull on pavement and sensitive to rough ground.',
    topSpeed: 54, pull: 13.4, turn: 1.65, roughGrip: 0.43, climb: 0.39, ford: 0.16,
    radius: 0.338, width: 2.16, wheelbase: 2.76, suspension: 0.24,
  },
  '930': {
    name: 'Porsche 911 Turbo (930)', shortName: '911 Turbo',
    description: 'Whale-tail 911 · Short wheelbase and a lively rear on loose ground.',
    topSpeed: 46, pull: 8.7, turn: 1.88, roughGrip: 0.58, climb: 0.48, ford: 0.22,
    radius: 0.307, width: 1.79, wheelbase: 2.27, suspension: 0.33,
  },
  gt3rs: {
    name: 'Porsche 911 GT3 RS', shortName: '911 GT3 RS',
    description: 'Track-focused 911 · Quick acceleration, precise steering and low clearance.',
    topSpeed: 53, pull: 12.6, turn: 1.99, roughGrip: 0.47, climb: 0.41, ford: 0.17,
    radius: 0.347, width: 1.99, wheelbase: 2.46, suspension: 0.25,
  },
  trail: {
    name: 'Ridgeline 4×4',
    description: 'Off-roader · Keeps its grip on steep trails and can ford shallower water.',
    topSpeed: 25, pull: 6.4, turn: 1.33, roughGrip: 1.02, climb: 0.94, ford: 0.78,
    radius: 0.379, width: 1.86, wheelbase: 2.46, suspension: 0.72,
  },
};

export function vehicleId(value) {
  return Object.hasOwn(VEHICLES, value) ? value : 'wagon';
}
