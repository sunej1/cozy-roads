import { GARAGE_ORDER as vehicles, VEHICLES } from './vehicles.js';

const byId = id => document.getElementById(id);
const intro = byId('intro');
const sheet = intro.querySelector('.sheet');
const nav = byId('stops');
const stops = [...nav.querySelectorAll('button')];
const pages = ['world','garage','settings','controls','performance'];
const title = name => name[0].toUpperCase() + name.slice(1);
const flags = ['haze','rain','fog','lighting','hud','show-fps'];
const instructions = {
  driving: [
    ['W / ↑','Accelerate'],['S / ↓','Brake · Hold from a stop to reverse'],['A D / ← →','Steer'],
    ['Space','Hold to brake. Tap at rest to park or release.'],['Touch','Hold the steering and pedal buttons.'],
    ['Auto-drive','Steer or use a pedal to take over.'],['Esc','Pause or resume'],
  ],
  camera: [
    ['Mouse','Move to orbit the car. Click the scenery to lock the pointer.'],
    ['Touch','Drag the scenery to look around.'],['Cruising','The camera returns after three seconds.'],
    ['Esc','Release the pointer and pause.'],
  ],
  freecam: [
    ['W A S D','Fly forward, left, backward or right'],['Mouse / arrows','Look around'],
    ['Space / E','Rise'],['Ctrl / Q','Descend'],['Shift','Fly faster'],
    ['Touch','Drag to look. Use the flight buttons to move.'],['Esc','Pause and choose Return to car.'],
  ],
};

// The opening camera cycles through scenic shots until the next input.
export const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let idleTimer;
function shot(name) {
  if (intro.dataset.shot === name) return;
  intro.dataset.shot = name;
  intro.dispatchEvent(new Event('pagechange'));
}

function wake() {
  clearTimeout(idleTimer);
  if (intro.dataset.shot) shot('');
  if (intro.dataset.mode !== 'ready' ||
      intro.dataset.page !== 'home' || reducedMotion.matches || document.hidden) return;
  let index = 0;
  function next() {
    shot(['valley', 'window', 'wheel', 'road'][index++ % 4]);
    idleTimer = setTimeout(next, 8500);
  }
  idleTimer = setTimeout(next, 11000);
}

for (const event of ['pointermove','pointerdown','keydown','visibilitychange']) document.addEventListener(event, wake);
reducedMotion.addEventListener('change', wake);

export function loading(label, detail, step) {
  if (intro.classList.contains('failed')) return;
  byId('stage').textContent = label;
  byId('progress').textContent = detail;
  intro.querySelectorAll('.track i').forEach((bar, index) => {
    bar.classList.toggle('done', index < step - 1);
    bar.classList.toggle('current', index === step - 1);
  });
}
export function failed(reason) {
  const stage = byId('stage');
  byId('progress').textContent = reason || 'Stopped while ' + stage.textContent.toLowerCase();
  stage.textContent = 'The road couldn’t load';
  byId('retry').hidden = false;
  byId('retry').onclick = () => location.reload();
  intro.classList.add('failed');
}

// Count settled loads, never treat asset count as percent of total startup time.
let total = 0, loaded = 0;
export function trackAsset(promise) {
  total++;
  return promise.then(value => {
    if (intro.classList.contains('failed')) return value;
    byId('progress').textContent = ++loaded + ' / ' + total + ' assets ready';
    return value;
  });
}

function select(group, value) {
  group.value = value;
  for (const button of group.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', button.value === value);
  }
}
function change(group, value) {
  if (group.value === value) return;
  select(group, value);
  group.dispatchEvent(new Event('change', { bubbles: true }));
}
function choices(id, options, current, label = title) {
  const group = byId(id);
  for (const value of options) {
    const button = document.createElement('button');
    button.value = value;
    button.textContent = label(value);
    button.addEventListener('click', () => change(group, value));
    group.append(button);
  }
  select(group, current);
  return group;
}
function flag(id) {
  const button = byId(id);
  const on = !['current','off'].includes(button.value);
  button.setAttribute('role', 'switch');
  button.setAttribute('aria-checked', on);
  if (!['rain','fog','haze'].includes(id)) button.textContent = on ? 'On' : 'Off';
}
function preferences() {
  document.body.classList.toggle('clean', byId('hud').value === 'off');
  byId('unit').textContent = byId('units').value;
  for (const id of ['units','show-fps','hud']) {
    try { localStorage.setItem('roads-'+id, byId(id).value); } catch {}
  }
}
function stored(id, fallback) {
  try { return localStorage.getItem('roads-'+id) || fallback; } catch { return fallback; }
}
function point(index) {
  stops.forEach((stop, i) => stop.classList.toggle('active', index === i));
}
export function openPage(page) {
  const previous = intro.dataset.page;
  intro.dataset.page = page;
  wake();
  sheet.hidden = page === 'home';
  nav.hidden = intro.querySelector('.extras').hidden = !sheet.hidden;
  for (const id of pages) byId(id).hidden = page !== id;
  if (page !== previous) intro.dispatchEvent(new Event('pagechange'));
  if (sheet.hidden) {
    const focus = stops.find(stop => stop.dataset.open === previous) || stops[0];
    point(stops.indexOf(focus));
    focus.focus({ preventScroll:true });
  } else {
    byId('page-name').textContent = page === 'performance' ? 'Advanced' : title(page);
    sheet.scrollTop = 0;
    byId('back').focus({ preventScroll:true });
    if (page === 'garage') byId('models').querySelector('[aria-pressed=true]').scrollIntoView({ block:'nearest' });
  }
}
export function back() {
  if (intro.dataset.page === 'home') return false;
  const advanced = intro.dataset.page === 'performance';
  openPage(advanced ? 'settings' : 'home');
  if (advanced) byId('performance-toggle').focus();
  return true;
}
export function menuMode(mode, place) {
  const moving = mode === 'driving' || mode === 'benchmark';
  intro.dataset.mode = mode;
  intro.inert = moving;
  intro.classList.toggle('away', moving);
  document.querySelector('.bottom').hidden = !moving || byId('hud').value === 'off';
  byId('counter').hidden = !moving || byId('show-fps').value !== 'on';
  if (moving) { wake(); return; }
  byId('loading').hidden = true;
  intro.querySelector('.caption').hidden = false;
  intro.querySelector('.signature').hidden = false;
  byId('place').textContent = place;
  openPage('home');
}
function identifyCar(id) {
  byId('model-name').textContent = byId('vehicle').textContent = VEHICLES[id].name;
}
function manual() {
  const page = byId('manual').value;
  byId('instructions').innerHTML = instructions[page].map(([key, action]) =>
    '<div class="row"><b>'+key+'</b><span>'+action+'</span></div>').join('');
}
export function bindMenu(ui, station) {
  choices('quality', ui.quality.value === 'cinematic' ? ['low','standard','cinematic'] : ['low','standard'], ui.quality.value);
  choices('look',['cozy','classic'],ui.look.value);
  choices('units',['km/h','mph'],stored('units','km/h'), value => value);
  choices('season', ['spring','summer','autumn','winter'], ui.season.value);
  choices('time', ['dawn','day','dusk','night'], ui.time.value);
  choices('manual', Object.keys(instructions), 'driving', v => v === 'freecam' ? 'Freecam' : title(v)).onchange = manual;
  manual();
  const models = choices('models', vehicles, ui.vehicle.value, id => VEHICLES[id].name);
  for (const button of models.children) {
    const id = button.value;
    const car = VEHICLES[id];
    const image = new Image();
    image.alt = '';
    image.src = new URL(`../assets/vehicles/previews/${id}.webp`, import.meta.url).href;
    const label = document.createElement('span');
    label.textContent = car.shortName ?? car.name;
    const type = document.createElement('small');
    type.textContent = car.description.split(' · ')[0];
    label.append(type);
    button.replaceChildren(image, label);
    button.setAttribute('aria-label', car.name);
  }
  models.onchange = () => {
    change(ui.vehicle, models.value);
    identifyCar(models.value);
    models.querySelector('[aria-pressed=true]').scrollIntoView({ block:'nearest' });
  };
  function browse(step) {
    change(models, vehicles[(vehicles.indexOf(models.value)+step+vehicles.length)%vehicles.length]);
  }
  byId('next').onclick = () => browse(1);
  byId('prev').onclick = () => browse(-1);
  for (const id of ['hud','show-fps']) {
    byId(id).value = stored(id, id === 'hud' ? 'on' : 'off');
    byId(id).onchange = preferences;
  }
  byId('units').onchange = preferences;
  preferences();
  for (const id of flags) {
    const button = byId(id);
    flag(id);
    button.onclick = () => {
      const [off,on] = id === 'lighting' ? ['current','hybrid'] : ['off','on'];
      change(button, button.value === off ? on : off);
      flag(id);
    };
  }
  function conditions() {
    const values = [ui.season.value, ui.time.value];
    for (const key of ['rain','fog']) if (ui[key].value === 'on') values.push(key);
    byId('conditions').textContent = values.map(title).join('  /  ');
  }
  byId('world').onchange = conditions;
  conditions();
  identifyCar(ui.vehicle.value);
  const time = byId('time');
  function drag(event) {
    const box = time.getBoundingClientRect();
    const index = Math.min(3, Math.max(0, Math.floor(4*(event.clientX-box.left)/box.width)));
    change(time, time.children[index].value);
  }
  time.onpointerdown = event => { time.setPointerCapture(event.pointerId); drag(event); };
  time.onpointermove = event => { if (time.hasPointerCapture(event.pointerId)) drag(event); };
  byId('copy').onclick = async () => {
    const url = new URL(location.href);
    const start = Math.round(station());
    if (Math.abs(start) > 99999) {
      window.alert('This spot is beyond the shareable range of the road.');
      return;
    }
    url.searchParams.set('start', start);
    try {
      await navigator.clipboard.writeText(url.href);
      byId('copy').textContent = 'Copied!';
      setTimeout(() => { byId('copy').textContent = 'Copy link'; }, 1800);
    } catch { window.prompt('Copy this road link', url.href); }
  };
  byId('back').onclick = back;
  for (const button of intro.querySelectorAll('[data-open]')) button.onclick = () => openPage(button.dataset.open);
  stops.forEach((stop, index) => {
    stop.onpointerenter = event => {
      if (event.pointerType === 'mouse') stop.focus({ preventScroll:true });
    };
    stop.onfocus = () => point(index);
  });
  nav.onkeydown = event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const step = event.key === 'ArrowLeft' ? -1 : 1;
    stops[(stops.indexOf(document.activeElement) + step + stops.length) % stops.length].focus();
  };
  intro.addEventListener('keydown', event => {
    if (intro.dataset.page !== 'garage' || event.altKey || event.metaKey || event.ctrlKey) return;
    const step = { ArrowLeft:-1, ArrowRight:1, ArrowUp:-2, ArrowDown:2 }[event.key];
    if (!step) return;
    event.preventDefault();
    browse(step);
    models.querySelector('[aria-pressed=true]').focus({ preventScroll:true });
  });
}
