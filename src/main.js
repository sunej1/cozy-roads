import * as THREE from 'three/webgpu';
import { back, bindMenu, failed, loading, openPage, menuMode, reducedMotion, trackAsset } from './travel-menu.js';
import { loadLandscapeAssets } from './assets.js';
import { loadVehicles } from './car.js';
import { daylight, seasons } from './climate.js';
import { ChaseMotion } from './chase-camera.js';
import { moveFreecam } from './freecam.js';
import { driverEye } from './forest.js';
import { woodsDensity } from './aspen-woods.js';
import { WorldView } from './world-view.js';
import { createWorld, parseSeed } from './world.js';
import { makeTraceLighting } from './trace-lighting.js';
import { makeCinematic, makeStandardPowder } from './cinematic.js';
import { LANE_CENTER, BENCHMARK_SECONDS, clamp, drive, groundPose, joinRoad, mix, newCarState, spawnStation, surfaceAt, approachingDeepWater, TOUR_SPEED } from './route.js';
import { VEHICLES, vehicleId } from './vehicles.js';
import { RecentFrames, ResolutionBudget, summarize, pacingTrial } from './timing.js';

const element = id => document.getElementById(id);
const canvas = element('view');
let world;
const ui = Object.fromEntries([
  'intro', 'start', 'auto', 'restart', 'new-world', 'pause', 'vehicle', 'vehicle-description',
  'performance', 'quality', 'lighting', 'upscaling', 'framegen', 'generation-status', 'look', 'season', 'time', 'haze', 'fog', 'rain', 'resolution', 'fps', 'median', 'p95',
  'freecam', 'flight-touch', 'graph', 'benchmark-status', 'benchmark', 'export', 'distance', 'biome', 'surface', 'seed', 'reverse', 'parking', 'speed', 'touch',
].map(id => [id, element(id)]));
const graph = ui.graph.getContext('2d');
const keyMap = new Map(Object.entries({
  KeyW: 'throttle', ArrowUp: 'throttle', KeyS: 'brake', ArrowDown: 'brake',
  KeyA: 'left', ArrowLeft: 'left', KeyD: 'right', ArrowRight: 'right',
  Space: 'handbrake',
}));
const flightKeys = new Map([...keyMap, ...Object.entries({
  ArrowUp: 'lookUp', ArrowDown: 'lookDown', ArrowLeft: 'lookLeft', ArrowRight: 'lookRight',
  Space: 'up', ControlLeft: 'down', ControlRight: 'down', ShiftLeft: 'fast', ShiftRight: 'fast',
  KeyE: 'up', KeyQ: 'down',
})]);
const keyboard = new Set();
const pointers = new Map();
const input = { throttle: false, brake: false, left: false, right: false, up: false, down: false,
  handbrake: false, fast: false, lookUp: false, lookDown: false, lookLeft: false, lookRight: false };
let touchLookPointer = null;
let lookX = null, lookY = 0;
let lookYaw = 0, lookPitch = 0, lastLookTime = 0;
const recent = new RecentFrames();
const resolutionBudget = new ResolutionBudget();
const cameraTarget = new THREE.Vector3();
const chaseMotion = new ChaseMotion();
const chasePosition = new THREE.Vector3();
const orbitPivot = new THREE.Vector3();
const orbit = new THREE.Spherical();
const lastAnchor = new THREE.Vector2();
const previousPose = {};
const desiredCamera = new THREE.Vector3();
const desiredTarget = new THREE.Vector3();
const drawingBuffer = new THREE.Vector2();
const inputKeys = Object.keys(input);
const STEP = 1 / 120;
let car;
let selectedVehicle = vehicleId(new URLSearchParams(location.search).get('car') ?? '930');
let models;
let mode = 'loading';
let automatic = false;
let freecam = null;
let low = false;
let benchmark = null;
let result = null;
let previousTime = null;
let nextUi = 0;
let recoveryMessageUntil = 0;
let accumulator = 0;
let wheelTurn = 0;
let needsRender = true;
let refinementFrames = 0;
let traceRestarts = 0;
let renderer;
let rendererName;
let cinematic = null;
let standardPowder, traceLighting;
let useCinematic = false;
let scene;
let landscape;
let model;
let camera;
const height = (s, x) => {
  const base = landscape.surfaceHeight(s, x);
  return landscape.winter.value ? landscape.snow.ground(s,x,base) : base;
};

function isMoving() {
  return mode === 'driving' || mode === 'benchmark';
}

function inLiveGarage() {
  return !isMoving() && ui.intro.dataset.page === 'garage';
}

function menuFocus() {
  return inLiveGarage() ? car : freecam ?? car;
}

function resetTime() {
  previousTime = null;
  accumulator = 0;
  Object.assign(previousPose, car, { wheelTurn });
  recent.clear();
  // A benchmark or camera cut must start with its own frame timings.
  traceLighting?.resetHistory();
  nextUi = 0;
}

function clearInput() {
  keyboard.clear();
  pointers.clear();
  touchLookPointer = null;
  lookX = null;
  readInput();
}

function setMode(next) {
  recoveryMessageUntil = 0;
  mode = next;
  if (next !== 'driving' && document.pointerLockElement === canvas) document.exitPointerLock();
  needsRender = true;
  resetTime();
  clearInput();
  if (mode === 'driving') canvas.focus({ preventScroll: true });
  if (mode === 'ready' || mode === 'benchmark') lookYaw = lookPitch = 0;
  if (mode === 'driving') lastLookTime = performance.now();
  cameraMove = null;
  ui.pause.hidden = !isMoving();
  ui.pause.textContent = mode === 'benchmark' ? 'Cancel run' : 'Pause';
  ui.freecam.hidden = mode === 'benchmark';
  ui.freecam.textContent = freecam ? 'Return to car' : 'Freecam';
  ui.touch.hidden = mode !== 'driving' || !!freecam;
  ui['flight-touch'].hidden = mode !== 'driving' || !freecam;
  document.body.classList.toggle('flying', !!freecam);
  ui['benchmark'].disabled = mode === 'benchmark';
  showLightingMode();
  ui.start.disabled = false;
  ui.auto.disabled = false;
  ui.auto.hidden = !!freecam;
  ui.restart.hidden = mode !== 'paused';
  ui['new-world'].disabled = false;

  if (mode === 'ready') {
    ui.start.textContent = 'Drive';
    ui.auto.textContent = 'Auto-drive';
  } else if (mode === 'paused') {
    ui.start.textContent = freecam ? 'Resume flight' : 'Resume';
    ui.auto.textContent = automatic ? 'Drive manually' : 'Auto-drive';
  }
  menuMode(mode, locationName());
  updateHud();
}

function startDrive(useAuto, restart = false) {
  const departing = mode === 'ready' && !restart;
  freecam = null;
  if (restart) {
    lookYaw = lookPitch = 0;
    car = newCarState(world, spawnStation(location.search));
    landscape.tracks.reset();
    landscape.snow.clear();
    landscape.seasonalGround.clear();
    wheelTurn = 0;
  }
  if (restart || useAuto !== automatic) chaseMotion.reset();
  if (useAuto) { car.parkedBrake = false; joinRoad(car, world); }
  landscape.update(car, low, true);
  automatic = useAuto;
  setMode('driving');
  if (departing) startCameraMove();
  poseScene(1);
}

function toggleFreecam() {
  chaseMotion.reset();
  if (freecam) {
    freecam = null;
    landscape.update(car, low, true);
  } else {
    freecam = { x: camera.position.x, s: -camera.position.z, y: camera.position.y,
      heading: -camera.rotation.y, pitch: camera.rotation.x, speed: 0 };
    car.speed = 0;
  }
  setMode('driving');
  poseScene(1);
}

function resume() {
  if (freecam) setMode('driving');
  else startDrive(mode === 'paused' && automatic);
}

function pauseDrive() {
  if (mode === 'benchmark') {
    finishBenchmark('Benchmark cancelled.');
  } else if (mode === 'driving') {
    setMode('paused');
    ui.start.focus();
  }
}

function readInput() {
  for (const key of inputKeys) input[key] = false;
  const keys = freecam ? flightKeys : keyMap;
  for (const key of keyboard) input[keys.get(key)] = true;
  for (const key of pointers.values()) input[key] = true;
}

function chooseVehicle(value, persist = true) {
  const id = vehicleId(value);
  chaseMotion.reset();
  selectedVehicle = id;
  ui.vehicle.value = id;
  ui['vehicle-description'].textContent = VEHICLES[id].description;
  if (model) {
    scene.remove(model.root, model.contactShadow);
    landscape.tracks.wheels.length = 0;
    landscape.tracks.previousBody = null;
  }
  model = models.get(id);
  scene.add(model.root, model.contactShadow);
  if (persist) {
    const url = new URL(location.href);
    url.searchParams.set('car', id);
    history.replaceState(history.state, '', url);
    resetGeneration();
    car.speed = 0;
    if (freecam) freecam.parkedGround = null;
    wheelTurn = 0;
    poseScene(1);
    updateHud();
    needsRender = true;
  }
}

// Capture the actual view so reversing a menu change never jumps to a preset.
// Store position relative to the car so it can pull away during the handoff.
let cameraMove = null;
const shotTarget = new THREE.Vector3();
const shotOrigin = new THREE.Vector3();
// Azimuth, camera distance, height and aim height in metres.
const filmShots = {
  valley: [.27, 13, 3.4, 1.5],
  window: [.92, 3.35, 1.52, 1.03],
  wheel: [1.24, 2.12, .41, .49],
  road: [.52, 8.4, 1.38, .95],
};

function startCameraMove() {
  cameraMove = reducedMotion.matches ? null : {
    duration: ui.intro.dataset.shot ? 3300 : 950,
    offset: camera.position.clone().sub(model.root.position),
    rotation: camera.quaternion.clone(),
    zoom: camera.zoom,
    started: performance.now(),
  };
  needsRender = true;
}

function chaseZoom() {
  return camera.aspect < 1 ? 1.06 : 1.10;
}

function composeCamera() {
  const page = ui.intro.dataset.page;
  const garage = inLiveGarage();
  const wide = page === 'world';
  // Narrow only the chase lens. Garage shots and free flight keep their own framing.
  const chase = !freecam && (mode === 'driving' || mode === 'paused');
  let zoom = chase ? chaseZoom() : 1;
  if (mode === 'ready' || garage) {
    const portrait = camera.aspect <= .95;
    const shot = page === 'home' && filmShots[ui.intro.dataset.shot || 'road'];
    const angle = car.heading + (shot ? shot[0] : garage ? 1.04 : wide ? .40 : .70);
    // Keep the camera on the road side of the guardrail. Widen the lens
    // instead of backing through the rail on narrow screens and longer cars.
    const length = model.bounds.max.z - model.bounds.min.z;
    const radius = shot ? shot[1] : garage ? 6.05 : wide ? 8.6 : 5.85;
    const frameAspect = portrait ? .7 : 1.55;
    const fit = wide ? 1 : clamp(4.3 / length, .83, 1);
    // Hold the lens still while stepping between short and long bodies.
    zoom = (garage ? .83 : fit) * Math.min(1, camera.aspect / frameAspect);
    const x = car.x - Math.sin(angle)*radius;
    const s = car.s - Math.cos(angle)*radius;
    const lift = shot ? shot[2] : wide ? 2.7 : garage ? 1.62 : 1.18;
    const y = Math.max(model.root.position.y + lift, height(s,x) + lift, world.waterLevel(s,x) + .55);
    camera.position.set(x, y, -s);
    shotTarget.copy(model.root.position);
    shotTarget.y += shot ? shot[3] : garage ? model.bounds.max.y * .48 : .82;
    if (shot === filmShots.wheel) {
      shotTarget.x -= Math.sin(car.heading) * length * .29;
      shotTarget.z += Math.cos(car.heading) * length * .29;
    }
    camera.lookAt(shotTarget);
    // Compose against the empty side of the frame, keeping the road on the left.
    if (portrait) camera.rotateX(Math.atan((page === 'home' ? -.08 : -.31) / zoom));
    else {
      if (!shot) camera.rotateY(Math.atan(Math.min(camera.aspect / zoom, 2) * .175));
      camera.rotateX(garage ? .015 : shot ? .035 : .10);
    }
  }
  if (cameraMove) {
    const t = clamp((performance.now() - cameraMove.started) / cameraMove.duration, 0, 1);
    const remaining = 1 - t*t*(3-2*t);
    shotOrigin.copy(model.root.position).add(cameraMove.offset);
    camera.position.lerp(shotOrigin, remaining);
    camera.quaternion.slerp(cameraMove.rotation, remaining);
    zoom = mix(zoom, cameraMove.zoom, remaining);
    if (t >= 1) cameraMove = null;
  }
  if (zoom !== camera.zoom) {
    camera.zoom = zoom;
    camera.updateProjectionMatrix();
  }
}

function poseScene(blend) {
  const alpha = blend === 1 || !isMoving() ? 1 : clamp(accumulator / STEP, 0, 1);
  const x = mix(previousPose.x ?? car.x, car.x, alpha);
  const s = mix(previousPose.s ?? car.s, car.s, alpha);
  const angle = car.heading - (previousPose.heading ?? car.heading);
  const heading = car.heading - Math.atan2(Math.sin(angle), Math.cos(angle)) * (1 - alpha);
  const vehicle = VEHICLES[selectedVehicle];
  const forwardX = Math.sin(heading);
  const forwardS = Math.cos(heading);
  // Keep the parked chassis on its original surface after its terrain tile unloads.
  const ground = freecam?.parkedGround ?? groundPose(s, x, heading, height, vehicle, world.waterLevel(s, x));
  if (freecam) freecam.parkedGround = ground;
  const lift = mix(previousPose.clearance ?? 0, car.clearance, alpha);
  const extension = mix(previousPose.extension ?? 0, car.extension, alpha);
  const pitch = mix(previousPose.pitch ?? ground.pitch, car.pitch ?? ground.pitch, alpha);
  const roll = mix(previousPose.roll ?? ground.roll, car.roll ?? ground.roll, alpha);
  const bodyLean = (1 - clamp(lift / 0.2, 0, 1)) * car.steering * clamp(Math.abs(car.speed) / 26, 0, 1) * (0.14 - vehicle.suspension * 0.09);
  model.root.position.set(x, ground.y + extension + lift, -s);
  model.contactShadow.position.set(x, ground.y + 0.045, -s);
  model.contactShadow.rotation.set(ground.pitch, -heading, ground.roll, 'YXZ');
  model.shadowStrength.value = 0.53 / (1 + lift * 3);
  driverEye.value.copy(model.root.position);
  driverEye.value.y += 0.88;
  const braking = !freecam && mode === 'driving' && (car.parkedBrake || input.handbrake || (input.brake && car.speed >= 0));
  model.brake(braking, ui.lighting.value !== 'current', landscape.weather.beam.value > 0);
  model.root.rotation.set(pitch, -heading, roll + bodyLean);
  for (const { pivot, wheel, front, restY } of model.tires) {
    pivot.position.y = restY - extension;
    pivot.rotation.y = front ? -car.steering * 0.38 : 0;
    wheel.rotation.x = -mix(previousPose.wheelTurn ?? wheelTurn, wheelTurn, alpha);
  }

  if (freecam) {
    camera.position.set(freecam.x, freecam.y, -freecam.s);
    camera.rotation.set(freecam.pitch, -freecam.heading, 0, 'YXZ');
    driverEye.value.copy(camera.position);
    composeCamera();
    return;
  }

  const y = model.root.position.y;
  if (mode === 'ready') {
    composeCamera();
    return;
  }
  const benchmarkView = mode === 'benchmark';
  const surge = benchmarkView ? 0 : chaseMotion.surge;
  const turn = benchmarkView ? 0 : chaseMotion.turn;
  // Give long rear overhangs and narrow screens enough room even under braking.
  const rear = model.bounds.max.z;
  const tall = Math.max(0, model.bounds.max.y - 1.55);
  const portraitFit = model.bounds.max.x / (.64 * camera.aspect);
  const distance = Math.max(5.98 + .34 * tall, rear + portraitFit + .23);
  const chaseBack = benchmarkView ? 6.15 : distance + .29 * surge;
  const chaseHeight = benchmarkView ? 2.10 : 1.81 + tall * 1.24 - .065 * surge;
  const shoulder = benchmarkView ? .40 : (.40 - .42 * turn) * Math.min(1, camera.aspect);
  if (automatic) {
    const lookAhead = 17;
    desiredCamera.set(world.centerX(s - chaseBack) + LANE_CENTER + shoulder, y + chaseHeight, -s + chaseBack);
    desiredTarget.set(world.centerX(s + lookAhead) + LANE_CENTER,
      world.roadHeight(s + lookAhead) + (benchmarkView ? 1.55 : .09), -s - lookAhead);
  } else {
    const cameraX = x - forwardX * chaseBack + forwardS * shoulder;
    const cameraS = s - forwardS * chaseBack - forwardX * shoulder;
    let cameraY = Math.max(y + chaseHeight, height(cameraS, cameraX) + 1.7);
    const roof = model.root.position.y + 1.35;
    for (const t of [.25, .5, .75]) {
      const ground = height(mix(s, cameraS, t), mix(x, cameraX, t));
      cameraY = Math.max(cameraY, roof + (ground + .55 - roof) / t);
    }
    const ahead = 15;
    const targetX = x + forwardX * ahead;
    const targetS = s + forwardS * ahead;
    const groundAhead = height(targetS, targetX);
    desiredCamera.set(cameraX, cameraY, -cameraS);
    const aim = y + .15 + clamp(groundAhead - y, -3, 5) * .38;
    const roofAngle = Math.atan2(roof - cameraY, chaseBack);
    const framed = cameraY + (chaseBack + ahead) * Math.tan(roofAngle + .17);
    desiredTarget.set(targetX, Math.min(aim, framed), -targetS);
  }
  if (!benchmarkView) {
    // Keep the rear bumper inside the lower edge over crests and under braking.
    // Limit the desired aim before smoothing, so bumps cannot snap the view.
    const bumperY = y + .16 - Math.sin(pitch) * rear;
    const down = Math.atan2(desiredCamera.y - bumperY, chaseBack - rear);
    const halfFov = Math.atan(Math.tan(camera.fov * Math.PI / 360) / chaseZoom());
    const reach = Math.hypot(desiredCamera.x - desiredTarget.x, desiredCamera.z - desiredTarget.z);
    const limit = desiredCamera.y + reach * Math.tan(halfFov - .045 - down);
    desiredTarget.y = Math.min(desiredTarget.y, limit);
  }
  // Carry the chase rig with the car so uneven frame intervals cannot pump its following distance.
  if (blend < 1) {
    chasePosition.x += x - lastAnchor.x;
    chasePosition.z -= s - lastAnchor.y;
    cameraTarget.x += x - lastAnchor.x;
    cameraTarget.z -= s - lastAnchor.y;
  }
  lastAnchor.set(x, s);
  chasePosition.lerp(desiredCamera, blend);
  if (!automatic) {
    chasePosition.y = Math.max(chasePosition.y, height(-chasePosition.z, chasePosition.x) + 1.2,
      world.waterLevel(-chasePosition.z, chasePosition.x) + 0.7);
  }
  cameraTarget.lerp(desiredTarget, blend);
  camera.position.copy(chasePosition);
  camera.lookAt(cameraTarget);
  if (mode === 'driving' || mode === 'paused') {
    orbitPivot.set(x, y + 0.95, -s);
    orbit.setFromVector3(camera.position.sub(orbitPivot));
    // Keep the car at its usual height in the frame as the camera circles it.
    const framingPitch = camera.rotation.x + Math.PI / 2 - orbit.phi;
    orbit.theta += lookYaw;
    orbit.phi = clamp(orbit.phi - lookPitch, 0.15, Math.PI * 0.55);
    camera.position.setFromSpherical(orbit).add(orbitPivot);
    if (lookYaw || lookPitch) {
      const cx = camera.position.x, cs = -camera.position.z;
      camera.position.y = Math.max(camera.position.y, height(cs, cx) + 0.65, world.waterLevel(cs, cx) + 0.7);
      for (const t of [.25, .5, .75]) {
        const ridge = height(mix(s, cs, t), mix(x, cx, t)) + 0.35;
        camera.position.y = Math.max(camera.position.y, orbitPivot.y + (ridge - orbitPivot.y) / t);
      }
    }
    camera.lookAt(orbitPivot);
    camera.rotateX(framingPitch);
    // Look through the bend with less than a degree of bank. Yield to manual orbit.
    const follow = clamp(1 - Math.hypot(lookYaw, lookPitch), 0, 1);
    camera.rotateY(-.037 * turn * follow);
    camera.rotateZ(-.014 * turn * follow);
  }
  composeCamera();
}

function applyLook() {
  traceLighting?.resetHistory();
  document.body.dataset.look = ui.look.value;
  landscape.setLook(ui.look.value === 'cozy');
  needsRender = true;
}

function applyClimate(persist) {
  traceLighting?.resetHistory();
  landscape.haze.value = Number(ui.haze.value !== 'off');
  landscape.weather.set(ui.fog.value === 'on', ui.rain.value === 'on');
  if (freecam && landscape.season !== ui.season.value) freecam.parkedGround = null;
  landscape.setClimate(ui.season.value, ui.time.value);
  if (persist) {
    const url = new URL(location.href);
    for (const key of ['fog', 'rain']) {
      if (ui[key].value === 'on') url.searchParams.set(key, 'on');
      else url.searchParams.delete(key);
    }
    if (ui.haze.value === 'off') url.searchParams.set('haze', 'off');
    else url.searchParams.delete('haze');
    url.searchParams.set('season', ui.season.value);
    url.searchParams.set('time', ui.time.value);
    history.replaceState(history.state, '', url);
    landscape.update(menuFocus(), low, true);
    poseScene(1);
    const traced = ui.lighting.value !== 'current';
    landscape.animate(traced ? landscape.clouds.clock.value : performance.now() / 1000, camera, freecam ?? car, model, traced);
  }
  needsRender = true;
}

function applyQuality() {
  low = ui.quality.value === 'low';
  useCinematic = ui.quality.value === 'cinematic' && ui.lighting.value === 'current';
  if (useCinematic) {
    cinematic ??= makeCinematic(renderer, scene, camera, landscape);
    resolutionBudget.reset();
    applyRenderScale();
  }
  showLightingMode();
  landscape.setQuality(low);
  resize();
  landscape.update(menuFocus(), low, !isMoving());
  resetTime();
}

function generationEnabled() {
  return !ui.framegen.disabled && ui.framegen.value === 'on';
}

function resetGeneration() {
  traceLighting?.resetGeneration();
}

function showLightingMode() {
  ui.upscaling.disabled = ui.framegen.disabled = mode === 'benchmark' || rendererName !== 'WebGPU' ||
    ui.quality.value !== 'cinematic' || ui.lighting.value === 'current';
  ui['generation-status'].textContent = mode === 'benchmark' ? 'Benchmark uses real frames only.'
    : ui.framegen.disabled ? 'Requires WebGPU, Cinematic quality and traced lighting.'
    : generationEnabled() ? 'Active while driving. May add input delay or distort edges.'
    : 'Press G while driving to compare.';
}

function switchUpscaling() {
  const url = new URL(location.href);
  url.searchParams.set('upscale', ui.upscaling.value);
  history.replaceState(history.state, '', url);
  resetGeneration();
  recent.clear();
  if (mode === 'driving') canvas.focus({ preventScroll: true });
}

function switchGeneration() {
  const url = new URL(location.href);
  if (ui.framegen.value === 'on') url.searchParams.set('framegen', '1');
  else url.searchParams.delete('framegen');
  history.replaceState(history.state, '', url);
  resetGeneration();
  recent.clear();
  showLightingMode();
  if (mode === 'driving') canvas.focus({ preventScroll: true });
}

function switchLighting() {
  const url = new URL(location.href);
  url.searchParams.set('lighting', ui.lighting.value === 'current' ? 'off' : ui.lighting.value);
  history.replaceState(history.state, '', url);
  if (ui.lighting.value === 'current') {
    landscape.traceEnabled.value = 0;
    traceLighting?.resetHistory();
  }
  showLightingMode();
  // Keep the camera and simulation intact when changing only the secondary lighting.
  useCinematic = ui.quality.value === 'cinematic' && ui.lighting.value === 'current';
  if (useCinematic) {
    cinematic ??= makeCinematic(renderer, scene, camera, landscape);
    cinematic.resetHistory();
    applyRenderScale();
  } else showResolution();
  recent.clear();
  resetGeneration();
  needsRender = true;
}

function resize() {
  const { clientWidth: width, clientHeight: height } = canvas;
  if (!width || !height) return;
  resetGeneration();
  camera.aspect = width / height;
  camera.fov = width < height ? 70 : 59;
  camera.updateProjectionMatrix();
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5) * (low ? 0.68 : 1);
  renderer.setPixelRatio(pixelRatio);
  renderer.setSize(width, height, false);
  if (canvas.width !== drawingBuffer.x || canvas.height !== drawingBuffer.y) traceLighting?.resetHistory();
  renderer.getDrawingBufferSize(drawingBuffer);
  landscape.horizon.focal = drawingBuffer.y / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
  showResolution();
  needsRender = true;
}

function renderScale() {
  if (useCinematic) {
    return isMoving() ? resolutionBudget.scale : 1;
  }
  return ui.lighting.value !== 'current' && ui.quality.value === 'cinematic' ? traceLighting?.scale ?? 1 : 1;
}

function showResolution() {
  const scale = renderScale();
  const source = scale < 1
    ? Math.floor(drawingBuffer.x * scale) + ' × ' + Math.floor(drawingBuffer.y * scale) + ' → '
    : '';
  const rays = traceLighting?.rayScale;
  const grid = ui.lighting.value !== 'current' && ui.quality.value === 'cinematic' && rays < 1
    ? ' · Rays ' + Math.floor(drawingBuffer.x * rays) + ' × ' + Math.floor(drawingBuffer.y * rays) : '';
  ui.resolution.textContent = source + drawingBuffer.x + ' × ' + drawingBuffer.y + ' · ' + rendererName + grid;
}

function applyRenderScale() {
  cinematic.setScale(renderScale());
  showResolution();
}

function drawGraph(values) {
  ui.graph.toggleAttribute('data-samples', values.length > 0);
  const width = ui.graph.width;
  const height = ui.graph.height;
  graph.clearRect(0, 0, width, height);
  if (!values.length) return;
  const top = Math.max(40, Math.min(105, Math.max(...values)));
  const y = ms => height - 5 - clamp(ms / top, 0, 1) * (height - 10);
  graph.lineWidth = 1;
  graph.strokeStyle = '#53695f';
  graph.setLineDash([4, 5]);
  for (const guide of [1000 / 60, 1000 / 30]) {
    graph.beginPath();
    graph.moveTo(0, y(guide));
    graph.lineTo(width, y(guide));
    graph.stroke();
  }
  graph.setLineDash([]);
  graph.lineWidth = 2.3;
  graph.strokeStyle = '#ddeb9f';
  graph.beginPath();
  values.forEach((ms, index) => {
    const x = width * index / Math.max(1, values.length - 1);
    if (index === 0) graph.moveTo(x, y(ms));
    else graph.lineTo(x, y(ms));
  });
  graph.stroke();
}

function locationName() {
  const row = world.section(car.s);
  return woodsDensity(car.s, world.aspenWoodsCenter(car.s)) > 0.5 ? 'Mixed deciduous woods'
    : row.pass?.weight > 0.82 ? 'Mountain pass'
    : row.fjord && Math.abs(row.fjord.t) < 1 ? 'Fjords' : world.biomeAt(car.s).name;
}

function updateHud() {
  showResolution();
  const miles = element('unit').textContent === 'mph';
  const distance = car.distance / (miles ? 1609.344 : 1000);
  ui.distance.textContent = distance.toFixed(2) + (miles ? ' mi' : ' km');
  const place = locationName();
  if (place !== ui.biome.textContent && mode === 'driving' && !reducedMotion.matches) {
    ui.biome.animate([{ transform:'translateY(-1em) scale(1.45)', opacity:0 },
      { opacity:1, offset:0.2 }, { transform:'none' }], 1700);
  }
  ui.biome.textContent = place;
  const surface = surfaceAt(car, world, height);
  const depth = landscape.winter.value ? height(car.s,car.x) - landscape.surfaceHeight(car.s,car.x) : 0;
  ui.surface.textContent = performance.now() < recoveryMessageUntil ? 'Deep water · Back on road'
    : depth > 0.025 ? (depth < 0.16 ? 'Packed snow' : 'Fresh snow') : surface;
  ui.reverse.hidden = car.speed >= -0.15;
  ui.parking.hidden = !car.parkedBrake || !!freecam;
  ui.speed.textContent = String(Math.round(Math.abs(car.speed) * (miles ? 2.236936 : 3.6))).padStart(2, '0');
  if (ui.performance.hidden && element('counter').hidden) return;

  const history = recent.values();
  const statistics = history.length ? summarize(history) : result?.summary;
  ui.fps.textContent = statistics ? statistics.fps.toFixed(0) : '—';
  element('counter').textContent = ui.fps.textContent + ' FPS';
  if (ui.performance.hidden) return;
  if (generationEnabled() && mode === 'driving') {
    const count = traceLighting?.generatedLastSecond ?? 0;
    ui['generation-status'].textContent = 'Generated frames submitted in the last second · ' +
      count + '. May add input delay or distort edges.';
  }
  ui.median.textContent = statistics ? statistics.medianMs.toFixed(1) + ' ms' : '—';
  ui.p95.textContent = statistics ? statistics.p95Ms.toFixed(1) + ' ms' : '—';
  drawGraph(history.length ? history : result?.frameTimesMs.slice(-180) ?? []);
  if (benchmark && benchmark.started !== null) {
    ui['benchmark-status'].textContent = 'Recording ' + Math.min(BENCHMARK_SECONDS, Math.floor(benchmark.elapsed)) + ' / ' + BENCHMARK_SECONDS + ' seconds…';
  }
}

function startBenchmark() {
  if (benchmark || !renderer) return;
  benchmark = {
    saved: { car, freecam, mode, automatic, wheelTurn, lookYaw, lookPitch, snowpack: landscape.snow.pack,
      grassTracks: landscape.tracks.tiles, level: resolutionBudget.level },
    quality: ui.quality.value,
    upscaling: ui.upscaling.disabled ? null : ui.upscaling.value,
    width: drawingBuffer.x,
    height: drawingBuffer.y,
    started: null,
    warmFrames: 0,
    elapsed: 0,
    frames: [],
    minScale: 1,
    maxScale: 0,
  };
  if (useCinematic) {
    resolutionBudget.reset();
    applyRenderScale();
  }
  landscape.tracks.reset();
  landscape.snow.clear();
  landscape.seasonalGround.clear();
  freecam = null;
  car = { ...newCarState(world), speed: TOUR_SPEED };
  wheelTurn = 0;
  automatic = true;
  landscape.update(car, low, true);
  setMode('benchmark');
  poseScene(1);
  ui['benchmark-status'].textContent = 'Warming up the renderer…';
}

function finishBenchmark(cancelMessage) {
  const run = benchmark;
  if (!run) return;
  benchmark = null;
  if (!cancelMessage) {
    result = {
      route: 'The Open Road',
      worldSeed: world.seed,
      vehicle: selectedVehicle,
      quality: run.quality,
      upscaling: run.upscaling,
      lighting: ui.lighting.value,
      timeOfDay: ui.time.value,
      season: ui.season.value,
      fog: ui.fog.value,
      rain: ui.rain.value,
      resolution: [run.width, run.height],
      renderScaleRange: [run.minScale, run.maxScale],
      backend: rendererName,
      browser: navigator.userAgent,
      capturedAt: new Date().toISOString(),
      measurement: 'Consecutive requestAnimationFrame intervals, in milliseconds',
      routeEndMeters: Number(car.distance.toFixed(2)),
      summary: summarize(run.frames),
      frameTimesMs: run.frames.map(ms => Number(ms.toFixed(3))),
    };
    const stats = result.summary;
    const preset = ui.quality.value + ' · ' + ui.lighting.value;
    ui['benchmark-status'].textContent = preset + ' · p95 '
      + stats.p95Ms.toFixed(1) + ' ms · p99 ' + stats.p99Ms.toFixed(1) + ' ms · '
      + stats.framesOver33Ms + ' frames over 33.3 ms';
    ui.export.hidden = false;
  } else {
    ui['benchmark-status'].textContent = cancelMessage;
  }
  ({ car, freecam, automatic, wheelTurn, lookYaw, lookPitch } = run.saved);
  landscape.tracks.reset(run.saved.grassTracks);
  landscape.snow.clear();
  landscape.seasonalGround.clear();
  landscape.snow.pack = run.saved.snowpack;
  if (useCinematic) {
    resolutionBudget.reset(run.saved.level);
    applyRenderScale();
  }
  setMode(run.saved.mode);
  landscape.update(menuFocus(), low, true);
  poseScene(1);
  openPage('performance');
  ui.benchmark.focus();
}

function exportResult() {
  if (!result) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'cozy-roads-' + result.quality + '-' + result.lighting + '-benchmark.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function advance(seconds) {
  accumulator += seconds;
  readInput();
  if (input.throttle || input.brake || input.handbrake || input.left || input.right) automatic = false;
  while (accumulator + 1e-9 >= STEP) {
    Object.assign(previousPose, car);
    previousPose.wheelTurn = wheelTurn;
    const powder = landscape.winter.value ? height(car.s,car.x) - landscape.surfaceHeight(car.s,car.x) : 0;
    if (drive(car, STEP, input, automatic, world, height, VEHICLES[selectedVehicle], powder) === 'deep-water') {
      // A rescue is a camera cut. Never interpolate the shoreline into the road.
      // Keep the current FSR input size across the cut. Growing it on
      // the rescue frame can force a second resize moments later.
      traceLighting?.resetHistory({ keepInputScale: true, waterReturn: true });
      if (useCinematic) cinematic.resetHistory();
      chaseMotion.reset();
      Object.assign(previousPose, car, { wheelTurn });
      poseScene(1);
      recoveryMessageUntil = performance.now() + 3000;
      nextUi = 0;
    } else if (mode === 'driving' && !reducedMotion.matches) {
      chaseMotion.step(previousPose, car, STEP);
    }
    wheelTurn += car.speed * STEP / VEHICLES[selectedVehicle].radius;
    accumulator -= STEP;
  }
  landscape.update(car, low);
}

// The initial preview and standard renderer allocate a full-size MSAA
// framebuffer. Cinematic and traced pipelines have their own attachments.
let standardTarget;
function renderDirect() {
  renderer.render(scene, camera);
  if (rendererName === 'WebGPU') standardTarget = renderer.getCanvasTarget();
}

function releaseStandardTarget() {
  if (!standardTarget) return;
  // Reattach the canvas so resize and disposal still work if the player
  // switches back to standard rendering.
  standardTarget.dispose();
  renderer.setCanvasTarget(standardTarget);
  standardTarget = null;
}

function renderStandard() {
  if (landscape.seasonalGround.puffs.count) {
    standardPowder ??= makeStandardPowder(renderer, scene, camera, landscape);
    standardPowder.render();
  } else renderDirect();
}

async function renderTraced(animated = isMoving()) {
  const cinematicTrace = ui.quality.value === 'cinematic';
  const presented = await traceLighting.render(ui.lighting.value, model, cinematicTrace, animated,
    mode === 'driving' && generationEnabled(), ui.upscaling.value);
  if (animated || needsRender) return;

  // A rejected frame clears the history. Restart the still sequence from
  // the same pose, even when the last sample failed. Bound restarts across
  // the whole sequence in case a particular sample fails every time.
  if (!presented) {
    refinementFrames = 0;
    if (++traceRestarts > 2) {
      traceRestarts = 0;
      console.warn('Incomplete trace after two restarts. Keeping the last displayed frame.');
    }
    return;
  }
  if (refinementFrames) {
    refinementFrames--;
  } else if (cinematicTrace && landscape.traceEnabled.value) {
    refinementFrames = 15;
  }
  if (!refinementFrames) traceRestarts = 0;
}

function nearWaterReturn() {
  return !freecam && !automatic && approachingDeepWater(car, world, height, VEHICLES[selectedVehicle]);
}

async function frame(now) {
  if (pacingTrial?.skip(now, mode === 'driving' && !document.hidden, nearWaterReturn)) {
    requestAnimationFrame(frame);
    return;
  }
  const browsing = inLiveGarage();
  const liveMenu = mode === 'ready' && !browsing && !reducedMotion.matches;
  if (!isMoving() && (document.hidden || (liveMenu && !needsRender && !cameraMove && now - previousTime < 1000/24))) {
    requestAnimationFrame(frame);
    return;
  }
  if (needsRender || document.hidden) resetGeneration();
  // Sample steering after backpressure from the GPU, before advancing
  // physics. Keep the animation clock shared by the camera and effects.
  const slot = !browsing && (mode === 'driving' || liveMenu || cameraMove) && ui.lighting.value !== 'current' && ui.quality.value === 'cinematic'
    ? traceLighting?.takeFrameSlot() : null;
  if (slot) {
    // A shoreline crossing may still be in progress. Prepare one more
    // detached patch while the GPU finishes the previous frame.
    if (!freecam && landscape.winter.value) landscape.snow.prepareTiles(car);
    if (!freecam && landscape.season === 'autumn') {
      landscape.seasonalGround.continueReturn(car, landscape.chunks);
    }
    if (!freecam && surfaceAt(car, world, height) === 'Shallows') {
      landscape.canopy.prepareReturn(world.centerX(car.s) + LANE_CENTER);
    }
    await slot;
  }

  const delta = previousTime === null ? 0 : now - previousTime;
  previousTime = now;

  if (mode === 'benchmark') {
    benchmark.readyAt ??= now + 2000;
    if (benchmark.started === null) {
      benchmark.warmFrames++;
      if (now >= benchmark.readyAt && benchmark.warmFrames >= 30) {
        benchmark.started = now;
        nextUi = 0;
      }
    } else if (benchmark.started !== null && delta > 0) {
      const elapsed = (now - benchmark.started) / 1000;
      advance(Math.min(elapsed, BENCHMARK_SECONDS) - benchmark.elapsed);
      benchmark.elapsed = Math.min(elapsed, BENCHMARK_SECONDS);
      benchmark.frames.push(delta);
      recent.add(delta);
      const scale = renderScale();
      benchmark.minScale = Math.min(benchmark.minScale, scale);
      benchmark.maxScale = Math.max(benchmark.maxScale, scale);
      if (elapsed >= BENCHMARK_SECONDS) finishBenchmark();
    }
  } else if (freecam && mode === 'driving') {
    if (delta > 0) recent.add(delta);
    readInput();
    moveFreecam(freecam, input, Math.min(delta / 1000, 0.13), height, world.waterLevel);
    landscape.update(freecam, low);
  } else if (mode === 'driving' && delta > 0) {
    recent.add(delta);
    advance(Math.min(delta / 1000, 0.13));
    if (Math.abs(car.speed) < 0.1 || touchLookPointer !== null) {
      lastLookTime = now;
    } else if (now > lastLookTime + 3000) {
      const elapsed = Math.min(delta, now - lastLookTime - 3000);
      const retain = Math.exp(-elapsed / 250);
      lookYaw = Math.abs(lookYaw) < 0.001 ? 0 : lookYaw * retain;
      lookPitch = Math.abs(lookPitch) < 0.001 ? 0 : lookPitch * retain;
    }
  }

  if (isMoving() || needsRender || liveMenu || cameraMove) {
    needsRender = false;
    refinementFrames = 0;
    traceRestarts = 0;
    poseScene(1 - Math.exp(-11 * Math.min(delta / 1000, 0.13)));
    const groundEffects = landscape.seasonalGround;
    const grounded = !freecam && isMoving() && car.clearance < 0.025;
    const dt = isMoving() || liveMenu ? Math.min(delta / 1000, 0.13) : 0;
    const focus = menuFocus();
    if (landscape.season === 'autumn') {
      groundEffects.woodsGust(focus, dt);
      groundEffects.leaves(model.root, model.tires, grounded, Math.abs(car.speed), dt);
    }
    if (landscape.winter.value) {
      landscape.snow.contact(model.root, model.tires, grounded, (point, tx, tz, amount, side) =>
        groundEffects.powder(point, tx, tz, amount, side, Math.abs(car.speed)));
      groundEffects.updatePowder(dt);
      landscape.snow.update(focus.x, -focus.s);
    }
    landscape.tracks.update(model.root, model.tires, grounded && !landscape.winter.value, focus);
    landscape.tracks.pressBody(model.root, model.grassFootprint, car.clearance < 0.025 && !landscape.winter.value, dt);
    // Advance traced weather by the same step as the car. Loading and
    // refinement can take seconds. Jumping to wall time on resume moves
    // every shadow and invalidates the stationary bake just as driving starts.
    const time = ui.lighting.value === 'current' ? now / 1000 : landscape.clouds.clock.value + dt;
    const animated = isMoving() || liveMenu || !!cameraMove;
    // Preview the loaded meshes directly while browsing. Rebuilding the vehicle
    // trace volume on every keystroke stalls the main thread. The next page
    // renders the final choice with the player's original lighting settings.
    const preview = inLiveGarage() && ui.lighting.value !== 'current';
    const movingCinematic = !preview && animated && ui.quality.value === 'cinematic';
    landscape.clouds.setMotion(movingCinematic);
    if (preview) landscape.traceEnabled.value = 0;
    landscape.animate(time, camera, focus, model, !preview && ui.lighting.value !== 'current', movingCinematic);
    if (!preview && (useCinematic || ui.lighting.value !== 'current')) releaseStandardTarget();
    if (preview) renderStandard();
    else if (useCinematic) {
      if (isMoving() && resolutionBudget.observe(delta)) applyRenderScale();
      cinematic.setScale(renderScale());
      cinematic.render(animated);
    } else if (ui.lighting.value !== 'current') {
      traceLighting ??= makeTraceLighting(renderer, scene, camera, landscape,
        () => { if (!isMoving()) needsRender = true; }, () => needsRender, mode === 'ready');
      await renderTraced(animated);
    } else renderStandard();
  } else if ((refinementFrames || traceRestarts) && !document.hidden) {
    // Finish one sequence on the start and pause screens. Keep the simulation,
    // wind, camera and weather fixed while the light paths and lens jitter vary.
    await renderTraced();
  }

  if (now >= nextUi) {
    nextUi = now + 225;
    updateHud();
  }
  requestAnimationFrame(frame);
}

function bindControls() {
  ui.start.addEventListener('click', resume);
  ui.auto.addEventListener('click', () => startDrive(!(mode === 'paused' && automatic)));
  ui.restart.addEventListener('click', () => startDrive(false, true));
  ui.vehicle.addEventListener('change', () => chooseVehicle(ui.vehicle.value));
  ui['new-world'].addEventListener('click', () => {
    const next = new URL(location.href);
    const [seed] = crypto.getRandomValues(new Uint32Array(1));
    next.searchParams.set('seed', String(seed));
    next.searchParams.delete('start');
    location.assign(next);
  });
  ui.freecam.addEventListener('click', toggleFreecam);
  for (const target of [ui.start, ui.auto, ui.restart, ui.freecam, canvas]) {
    target.addEventListener('click', captureMouse);
  }
  ui.pause.addEventListener('click', pauseDrive);
  ui.quality.addEventListener('change', applyQuality);
  ui.lighting.addEventListener('change', switchLighting);
  ui.upscaling.addEventListener('change', switchUpscaling);
  ui.framegen.addEventListener('change', switchGeneration);
  for (const control of [ui.season, ui.time, ui.haze, ui.fog, ui.rain]) control.addEventListener('change', () => applyClimate(true));
  ui.look.addEventListener('change', () => {
    applyLook();
    try { localStorage.setItem('cozy-roads-look', ui.look.value); } catch {}
  });
  ui.benchmark.addEventListener('click', startBenchmark);
  ui.export.addEventListener('click', exportResult);
  bindMenu(ui, () => car.s);
  ui.intro.addEventListener('pagechange', () => {
    if (freecam) {
      // A distant parked vehicle can be outside the free camera's terrain window.
      landscape.update(menuFocus(), low, true);
      needsRender = true;
    } else startCameraMove();
  });
  reducedMotion.addEventListener('change', () => {
    chaseMotion.reset();
    cameraMove = null;
    needsRender = true;
  });
  window.addEventListener('resize', () => {
    resize();
    if (benchmark && (drawingBuffer.x !== benchmark.width || drawingBuffer.y !== benchmark.height)) {
      finishBenchmark('Benchmark cancelled because the viewport resized.');
    }
  });
  document.addEventListener('keydown', event => {
    if (event.code === 'KeyG' && !event.repeat && !ui.framegen.disabled && !event.metaKey && !event.ctrlKey &&
        !event.altKey && !(event.target instanceof HTMLSelectElement)) {
      ui.framegen.value = generationEnabled() ? 'off' : 'on';
      switchGeneration();
      return;
    }
    if (event.code === 'KeyL' && !event.repeat && !ui.lighting.disabled && !event.metaKey && !event.ctrlKey &&
        !event.altKey && !(event.target instanceof HTMLSelectElement)) {
      if (mode !== 'benchmark') ui.lighting.click();
      return;
    }
    if (event.code === 'Escape' && !event.repeat) {
      if (isMoving()) pauseDrive();
      else if (!back() && mode === 'paused') resume();
      return;
    }
    if (mode !== 'driving' || event.altKey || event.metaKey || (event.ctrlKey && !freecam)) return;
    if (event.code === 'Space' && event.target.closest?.('button, a')) return;
    if (event.target instanceof HTMLSelectElement || !(freecam ? flightKeys : keyMap).has(event.code)) return;
    event.preventDefault();
    if (!freecam && event.code === 'Space' && !event.repeat && Math.abs(car.speed) < 0.15 && !car.clearance) {
      car.parkedBrake = !car.parkedBrake;
      automatic = false;
    }
    keyboard.add(event.code);
  });
  document.addEventListener('keyup', event => keyboard.delete(event.code));
  window.addEventListener('blur', clearInput);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    if (benchmark) finishBenchmark('Benchmark cancelled because the tab was hidden.');
    else if (mode === 'driving') pauseDrive();
    resetTime();
  });
  function trackPointer(event) {
    lookX = event.clientX;
    lookY = event.clientY;
  }
  const mouseHints = document.querySelectorAll('.mouse-hint');
  function mouseHint(message) {
    for (const hint of mouseHints) hint.textContent = message;
  }
  function captureFailed() {
    mouseHint('Mouse capture unavailable · Click scenery to retry');
  }
  async function captureMouse(event) {
    const mouse = event.pointerType ? event.pointerType === 'mouse'
      : event.detail > 0 && matchMedia('(pointer: fine)').matches;
    if (!mouse || mode !== 'driving' || document.pointerLockElement === canvas) return;
    try {
      await canvas.requestPointerLock();
    } catch {
      captureFailed();
    }
  }
  document.addEventListener('pointerlockerror', captureFailed);
  let wasLocked = false;
  document.addEventListener('pointerlockchange', () => {
    lookX = null;
    const locked = document.pointerLockElement === canvas;
    if (locked && mode !== 'driving') document.exitPointerLock();
    if (wasLocked && !locked && mode === 'driving') pauseDrive();
    wasLocked = locked;
    mouseHint(locked ? 'Esc to pause' : 'Click scenery to capture mouse');
  });
  canvas.addEventListener('pointerenter', event => {
    if (event.pointerType === 'mouse' && touchLookPointer === null) trackPointer(event);
  });
  canvas.addEventListener('pointerleave', event => {
    if (event.pointerType === 'mouse' && touchLookPointer === null) lookX = null;
  });
  canvas.addEventListener('pointerdown', event => {
    if (mode !== 'driving' || touchLookPointer !== null || event.button !== 0 || event.pointerType === 'mouse') return;
    touchLookPointer = event.pointerId;
    trackPointer(event);
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove', event => {
    const mouse = event.pointerType === 'mouse' && touchLookPointer === null;
    if (mode !== 'driving' || (!mouse && event.pointerId !== touchLookPointer)) return;
    const locked = document.pointerLockElement === canvas;
    const dx = locked ? event.movementX : lookX === null ? 0 : event.clientX - lookX;
    const dy = locked ? event.movementY : lookX === null ? 0 : event.clientY - lookY;
    if (freecam) {
      const sensitivity = Math.PI / canvas.clientWidth * 1.5;
      freecam.heading += dx * sensitivity;
      freecam.pitch = clamp(freecam.pitch - dy * sensitivity, -1.54, 1.54);
    } else if (dx || dy) {
      const sensitivity = (mouse ? -1 : 1) * Math.PI / canvas.clientWidth;
      const yaw = lookYaw + dx * sensitivity * (locked ? 1 : 2.5);
      lookYaw = Math.atan2(Math.sin(yaw), Math.cos(yaw));
      lookPitch = clamp(lookPitch - dy * sensitivity, -0.35, 1.15);
      lastLookTime = performance.now();
    }
    trackPointer(event);
  });
  canvas.addEventListener('lostpointercapture', event => {
    if (event.pointerId !== touchLookPointer) return;
    touchLookPointer = null;
    lookX = null;
    lastLookTime = performance.now();
  });
  for (const button of document.querySelectorAll('.touch button')) {
    button.addEventListener('pointerdown', event => {
      event.preventDefault();
      button.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, button.dataset.key);
    });
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      button.addEventListener(name, event => pointers.delete(event.pointerId));
    }
  }
}

// Leave a paint between synchronous setup steps so the label matches the work.
async function stage(label, detail, step) {
  loading(label, detail, step);
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

async function initialize() {
  loading('Gathering the scenery', 'Preparing graphics and vehicles…', 1);
  const forceWebGL = new URLSearchParams(location.search).get('renderer') === 'webgl';
  renderer = new THREE.WebGPURenderer({ canvas, antialias: true, alpha: false, forceWebGL });
  let graphicsReady = false;
  const [, [assets, vehicles]] = await Promise.all([
    renderer.init().then(() => { graphicsReady = true; }, error => {
      failed('Graphics unavailable. Check browser hardware acceleration.');
      throw error;
    }),
    Promise.all([loadLandscapeAssets(trackAsset), loadVehicles(trackAsset)]).then(files => {
      if (!graphicsReady) loading('Preparing graphics', 'Starting the renderer…', 1);
      return files;
    }, error => {
      failed('A scenery or vehicle file failed to load.');
      throw error;
    }),
  ]);
  await stage('Mapping the landscape', 'Finding a starting point…', 2);
  models = vehicles;
  world = createWorld(parseSeed(location.search), assets.elevations);
  car = newCarState(world, spawnStation(location.search));
  rendererName = renderer.backend.isWebGPUBackend ? 'WebGPU' : 'WebGL 2';
  ui.quality.value = rendererName === 'WebGPU' ? 'cinematic' : 'standard';
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 0.96;
  scene = new THREE.Scene();
  // The root stays at the origin. Rebuilding its identity matrix on each
  // pass forces even stationary children to recompute their world matrices.
  scene.matrixAutoUpdate = false;
  scene.background = new THREE.Color('#aec5c6');
  camera = new THREE.PerspectiveCamera(59, 1, 0.25, 16800);
  camera.rotation.order = 'YXZ';
  renderer.shadowMap.enabled = true;
  await stage('Building the road', locationName(), 3);
  landscape = new WorldView(scene, assets, world, camera, renderer);
  ui.seed.textContent = 'World ' + world.seed;
  ui.look.value = 'cozy';
  try { if (localStorage.getItem('cozy-roads-look') === 'classic') ui.look.value = 'classic'; } catch {}
  const query = new URLSearchParams(location.search);
  const canTrace = rendererName === 'WebGPU' || !!renderer.getContext().getExtension('EXT_color_buffer_float');
  ui.lighting.disabled = !canTrace;
  ui.lighting.value = rendererName === 'WebGPU' && !['off','current'].includes(query.get('lighting')) ? 'hybrid' : 'current';
  if (!canTrace) element('trace-note').textContent = 'Unavailable on this device';
  if (canTrace && ['software', 'voxel', 'hybrid'].includes(query.get('lighting'))) ui.lighting.value = query.get('lighting');
  const upscale = query.get('upscale') ?? (rendererName === 'WebGPU' ? 'fsr1-aa' : 'native');
  if (Array.from(ui.upscaling.options).some(option => option.value === upscale)) ui.upscaling.value = upscale;
  if (query.get('framegen') === '1') ui.framegen.value = 'on';
  showLightingMode();
  ui.haze.value = query.get('haze') === 'off' ? 'off' : 'on';
  ui.season.value = Object.hasOwn(seasons, query.get('season')) ? query.get('season') : 'autumn';
  ui.time.value = Object.hasOwn(daylight, query.get('time')) ? query.get('time') : 'dusk';
  for (const key of ['fog', 'rain']) ui[key].value = query.get(key) === 'on' ? 'on' : 'off';
  applyLook();
  applyClimate(false);
  chooseVehicle(selectedVehicle, false);
  applyQuality();
  mode = 'ready';
  poseScene(1);
  await stage('Preparing the lighting', 'Compiling shaders…', 4);
  // Include every Garage material in the same warm-up pass. Keep the
  // alternatives inside the frustum only for compilation, never for drawing.
  const previews = [...models.values()].filter(other => other !== model);
  for (const other of previews) {
    other.root.position.copy(model.root.position);
    other.contactShadow.position.copy(model.contactShadow.position);
    scene.add(other.root, other.contactShadow);
  }
  await renderer.compileAsync(scene, camera);
  for (const other of previews) scene.remove(other.root, other.contactShadow);
  await stage('First view', ui.lighting.value === 'current' ? 'Drawing the scene…' : 'Preparing ray tracing…', 5);
  landscape.animate(performance.now() / 1000, camera, car, model, ui.lighting.value !== 'current');
  // Initialize the shadow map and PBR lookups before the depth-dependent effects.
  renderDirect();
  if (useCinematic) {
    releaseStandardTarget();
    cinematic.render();
  } else if (ui.lighting.value !== 'current') {
    releaseStandardTarget();
    needsRender = false;
    traceLighting = makeTraceLighting(renderer, scene, camera, landscape,
      () => { if (!isMoving()) needsRender = true; }, () => needsRender, true);
    await renderTraced(!reducedMotion.matches);
  }
  bindControls();
  setMode('ready');
  requestAnimationFrame(frame);
}

initialize().catch(error => {
  console.error(error);
  if (!ui.intro.classList.contains('failed')) failed();
});
