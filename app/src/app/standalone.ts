import type { RoomAction, RoomExit, RoomItem, RoomNpc } from '../engine/adventure.ts';
import type { Hotspot } from '../engine/animate.ts';
import { Framebuffer, PIC_HEIGHT, PIC_WIDTH } from '../engine/framebuffer.ts';
import { EGA_PALETTE } from '../engine/palette.ts';
import { resolveView, type SpriteView } from '../engine/view.ts';

export interface StandaloneRoomInput {
  id: string;
  title: string;
  visual: Framebuffer;
  priority: Framebuffer;
  hotspots: readonly Hotspot[];
  exits: readonly RoomExit[];
  items: readonly RoomItem[];
  actions: readonly RoomAction[];
  npcs: readonly RoomNpc[];
  egoView: string;
  customViews?: ReadonlyMap<string, SpriteView>;
}

function rleEncodePixels(pixels: Uint8Array): number[] {
  const out: number[] = [];
  let i = 0;
  while (i < pixels.length) {
    const v = pixels[i];
    let run = 1;
    while (i + run < pixels.length && pixels[i + run] === v) run++;
    out.push(v, run);
    i += run;
  }
  return out;
}

function serializeViewForHtml(view: SpriteView) {
  return {
    id: view.id,
    loops: view.loops.map((loop) =>
      loop.cels.map((c) => ({
        w: c.width,
        h: c.height,
        t: c.transparent,
        p: rleEncodePixels(c.pixels),
      })),
    ),
  };
}

function escapeJsonForScript(obj: unknown): string {
  return JSON.stringify(obj).replace(/</g, '\\u003c');
}

function escapeHtmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Bundle one or more compiled Paint Quest rooms into a completely self-contained,
 * zero-dependency playable Sierra AGI HTML adventure file.
 */
export function buildStandaloneHtml(rooms: readonly StandaloneRoomInput[], startRoomId: string): string {
  const usedViews = new Map<string, SpriteView>();
  for (const r of rooms) {
    const egoV = resolveView(r.egoView, r.customViews);
    usedViews.set(egoV.id, egoV);
    for (const n of r.npcs) {
      const nv = resolveView(n.view, r.customViews);
      usedViews.set(nv.id, nv);
    }
  }
  const start = rooms.find((r) => r.id === startRoomId) ?? rooms[0];
  const title = start?.title ?? 'Paint Quest Adventure';

  const payload = {
    startId: start?.id ?? '',
    palette: EGA_PALETTE,
    views: Object.fromEntries([...usedViews.entries()].map(([k, v]) => [k, serializeViewForHtml(v)])),
    rooms: Object.fromEntries(
      rooms.map((r) => [
        r.id,
        {
          id: r.id,
          title: r.title,
          v: rleEncodePixels(r.visual.pixels),
          p: rleEncodePixels(r.priority.pixels),
          hotspots: r.hotspots,
          exits: r.exits,
          items: r.items,
          actions: r.actions,
          npcs: r.npcs,
          egoView: r.egoView,
        },
      ]),
    ),
  };

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtmlText(title)} — Paint Quest Standalone</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #000; color: #aaa; font: 15px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; display: flex; flex-direction: column; align-items: center; padding: 14px; gap: 10px; }
  h1 { margin: 0; font-size: 16px; color: #ff5; letter-spacing: 0.04em; }
  .wrap { width: min(960px, 100%); display: flex; flex-direction: column; gap: 8px; }
  .bar { display: flex; justify-content: space-between; align-items: center; background: #00a; color: #fff; padding: 4px 10px; border: 2px solid #55f; font-weight: bold; }
  .stage { position: relative; width: 100%; aspect-ratio: 320 / 168; background: #000; border: 2px solid #555; cursor: crosshair; }
  canvas { width: 100%; height: 100%; image-rendering: pixelated; display: block; }
  .dlg { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); min-width: 260px; max-width: 82%; background: #fff; color: #000; border: 4px double #a00; padding: 10px 14px; box-shadow: 6px 6px 0 #000; cursor: pointer; }
  .dlg h2 { margin: 0 0 6px; font-size: 14px; color: #a00; text-align: center; }
  .dlg p { margin: 0; font-size: 14px; }
  .dlg[hidden] { display: none; }
  form { display: flex; gap: 6px; background: #000; border: 2px solid #555; padding: 5px 8px; align-items: center; }
  form input { flex: 1; background: transparent; border: 0; color: #fff; font: inherit; outline: none; }
  button { background: #222; color: #ff5; border: 1px solid #777; font: inherit; padding: 2px 8px; cursor: pointer; }
  button:hover { background: #00a; color: #fff; }
  .hint { font-size: 12px; color: #888; text-align: center; }
</style>
</head>
<body>
<div class="wrap">
  <div class="bar"><span id="room-title">${escapeHtmlText(title)}</span><span id="score">Score: 0</span></div>
  <div class="stage" id="stage">
    <canvas id="cv" width="${PIC_WIDTH * 2}" height="${PIC_HEIGHT}"></canvas>
    <div class="dlg" id="dlg" hidden><h2 id="dlg-t"></h2><p id="dlg-b"></p></div>
  </div>
  <form id="cmd" autocomplete="off">
    <span style="color:#ff5">&gt;</span>
    <input id="inp" placeholder="look, talk, take key, open chest, use item on target, inv, help..." />
    <button type="button" id="inv-btn">inv</button>
    <button type="button" id="help-btn">help</button>
  </form>
  <div class="hint">Arrows / WASD or click to walk · Click NPCs to talk · Exported from Paint Quest</div>
</div>
<script>
const GAME_DATA = ${escapeJsonForScript(payload)};
const W = ${PIC_WIDTH}, H = ${PIC_HEIGHT}, EW = 8, EH = 19;
const PAL = GAME_DATA.palette;
const DIR_LOOP = { right: 0, left: 1, down: 2, up: 3 };

function decodeRle(arr, len) {
  const out = new Uint8Array(len);
  let p = 0;
  for (let i = 0; i < arr.length; i += 2) {
    const v = arr[i], n = arr[i + 1];
    out.fill(v, p, p + n);
    p += n;
  }
  return out;
}

const VIEWS = {};
for (const [id, v] of Object.entries(GAME_DATA.views)) {
  VIEWS[id] = {
    id,
    loops: v.loops.map(l => l.map(c => ({ w: c.w, h: c.h, t: c.t, p: decodeRle(c.p, c.w * c.h) })))
  };
}
const ROOMS = {};
for (const [id, r] of Object.entries(GAME_DATA.rooms)) {
  ROOMS[id] = { ...r, visual: decodeRle(r.v, W * H), priority: decodeRle(r.p, W * H) };
}

const state = { roomId: GAME_DATA.startId, inv: new Map(), flags: new Set(), scored: new Set(), score: 0, ego: null, target: null, tick: 0 };
const keys = new Set();
const cv = document.getElementById('cv'), ctx = cv.getContext('2d');
const off = document.createElement('canvas'); off.width = W; off.height = H;
const octx = off.getContext('2d'), img = octx.createImageData(W, H);
const dlg = document.getElementById('dlg'), dlgT = document.getElementById('dlg-t'), dlgB = document.getElementById('dlg-b');

function showDlg(t, b) { dlgT.textContent = t; dlgB.textContent = b; dlg.hidden = false; }
function hideDlg() { dlg.hidden = true; }
dlg.onclick = hideDlg;

function beep(notes) {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ac = beep.ac || (beep.ac = new Ctx());
    if (ac.state === 'suspended') ac.resume();
    const t0 = ac.currentTime;
    notes.forEach((f, i) => {
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = 'square'; o.frequency.setValueAtTime(f, t0 + i * 0.08);
      g.gain.setValueAtTime(0.05, t0 + i * 0.08);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + i * 0.08 + 0.14);
      o.connect(g); g.connect(ac.destination); o.start(t0 + i * 0.08); o.stop(t0 + i * 0.08 + 0.15);
    });
  } catch {}
}

function priForY(y) { return y < 48 ? 4 : Math.min(14, Math.floor((y - 48) / 12) + 5); }
function effPri(pri, x, y) {
  let p = pri[y * W + x];
  if (p >= 4) return p;
  for (let yy = y + 1; yy < H; yy++) { p = pri[yy * W + x]; if (p >= 4) return p; }
  return 4;
}
function scanBase(pri, x, y) {
  let barrier = false, water = false;
  for (let dx = 0; dx < EW; dx++) {
    const px = x + dx;
    if (px < 0 || px >= W || y < 0 || y >= H) continue;
    const p = pri[y * W + px];
    if (p === 0 || p === 1) barrier = true;
    if (p === 3) water = true;
  }
  return { barrier, water };
}
function hasReq(r) { return !r || state.inv.has(r) || state.flags.has(r); }
function visItems(r) { return r.items.filter(it => !state.inv.has(it.id) && !state.flags.has('taken:' + it.id) && hasReq(it.requires)); }
function visNpcs(r) { return r.npcs.filter(n => hasReq(n.requires)); }
function npcPose(n, tick) {
  const x2 = n.patrolX ?? n.x, y2 = n.patrolY ?? n.y, dx = x2 - n.x, dy = y2 - n.y, dist = Math.round(Math.hypot(dx, dy));
  if (dist < 2) return { x: n.x, y: n.y, dir: n.dir || 'down', frame: Math.floor(tick / 4) };
  const pause = 8, cyc = 2 * (dist + pause), ph = ((tick + n.x * 3 + n.y * 5) % cyc + cyc) % cyc;
  let t = 0, fwd = true, mv = false;
  if (ph < dist) { t = ph / dist; mv = true; }
  else if (ph < dist + pause) { t = 1; }
  else if (ph < 2 * dist + pause) { t = 1 - (ph - dist - pause) / dist; fwd = false; mv = true; }
  else { t = 0; fwd = false; }
  const sx = fwd ? dx : -dx, sy = fwd ? dy : -dy;
  const dir = Math.abs(sx) >= Math.abs(sy) && sx !== 0 ? (sx > 0 ? 'right' : 'left') : sy !== 0 ? (sy > 0 ? 'down' : 'up') : (n.dir || 'down');
  return { x: Math.round(n.x + dx * t), y: Math.round(n.y + dy * t), dir, frame: mv ? Math.floor(ph / 2) : 0 };
}

function enterRoom(id, sx = 76, sy = 154, dir = 'down') {
  const r = ROOMS[id]; if (!r) return;
  state.roomId = id;
  let x = Math.max(0, Math.min(W - EW, sx)), y = Math.max(EH - 1, Math.min(H - 1, sy));
  if (scanBase(r.priority, x, y).barrier) {
    outer: for (let rad = 2; rad < 56; rad += 2) {
      for (const [ox, oy] of [[0,rad],[0,-rad],[rad,0],[-rad,0]]) {
        const cx = Math.max(0, Math.min(W - EW, x + ox)), cy = Math.max(EH - 1, Math.min(H - 1, y + oy));
        if (!scanBase(r.priority, cx, cy).barrier) { x = cx; y = cy; break outer; }
      }
    }
  }
  state.ego = { x, y, dir, step: 0, water: scanBase(r.priority, x, y).water };
  state.target = null;
  document.getElementById('room-title').textContent = r.title;
}

function drawCel(rgba, pri, cel, lx, fy, spri, wade) {
  const topY = fy - cel.h + 1, cut = Math.max(0, cel.h - 4);
  for (let row = 0; row < cel.h; row++) {
    const py = topY + row;
    if (py < 0 || py >= H || (wade && row >= cut)) continue;
    for (let col = 0; col < cel.w; col++) {
      const c = cel.p[row * cel.w + col];
      if (c === cel.t) continue;
      const px = lx + col;
      if (px < 0 || px >= W || effPri(pri, px, py) > spri) continue;
      const rgb = PAL[c & 15], o = (py * W + px) * 4;
      rgba[o] = rgb[0]; rgba[o + 1] = rgb[1]; rgba[o + 2] = rgb[2]; rgba[o + 3] = 255;
    }
  }
}

function render() {
  const r = ROOMS[state.roomId], d = img.data;
  for (let i = 0; i < W * H; i++) {
    const rgb = PAL[r.visual[i] & 15], o = i * 4;
    d[o] = rgb[0]; d[o + 1] = rgb[1]; d[o + 2] = rgb[2]; d[o + 3] = 255;
  }
  // Sparkling items
  visItems(r).forEach((it, idx) => {
    const pri = priForY(it.y), gl = (state.tick + idx * 3) % 6 === 0;
    for (const [px, py, c] of [[it.x,it.y,it.color],[it.x+1,it.y,it.color],[it.x,it.y-1,gl?15:it.color],[it.x+1,it.y-1,it.color]]) {
      if (px < 0 || py < 0 || px >= W || py >= H || effPri(r.priority, px, py) > pri) continue;
      const rgb = PAL[c & 15], o = (py * W + px) * 4;
      d[o] = rgb[0]; d[o + 1] = rgb[1]; d[o + 2] = rgb[2]; d[o + 3] = 255;
    }
  });
  // Depth-sorted actors (NPCs + Ego)
  const actors = visNpcs(r).map(n => ({ k: 'n', n, p: npcPose(n, state.tick), y: npcPose(n, state.tick).y }));
  if (state.ego) actors.push({ k: 'e', e: state.ego, y: state.ego.y });
  actors.sort((a, b) => a.y - b.y);
  for (const a of actors) {
    if (a.k === 'e') {
      const v = VIEWS[r.egoView] || Object.values(VIEWS)[0];
      const loop = v.loops[DIR_LOOP[a.e.dir]] || v.loops[0];
      const cel = loop[Math.floor(a.e.step / 2) % loop.length];
      drawCel(d, r.priority, cel, a.e.x + Math.floor((EW - cel.w) / 2), a.e.y, priForY(a.e.y), a.e.water);
    } else {
      const v = VIEWS[a.n.view] || Object.values(VIEWS)[0];
      const loop = v.loops[DIR_LOOP[a.p.dir]] || v.loops[0];
      const cel = loop[a.p.frame % loop.length];
      drawCel(d, r.priority, cel, a.p.x - Math.floor(cel.w / 2), a.p.y, priForY(a.p.y), false);
    }
  }
  octx.putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, 0, 0, cv.width, cv.height);
}

function award(key, pts) {
  if (!pts || state.scored.has(key)) return 0;
  state.scored.add(key); state.score += pts;
  document.getElementById('score').textContent = 'Score: ' + state.score;
  beep([523.25, 659.25, 783.99, 1046.5]);
  return pts;
}
function match(a, b) {
  a = (a || '').toLowerCase(); b = (b || '').toLowerCase();
  return a && b && (a.includes(b) || b.includes(a) || a.split(/\\s+/).some(w => w.length >= 3 && b.includes(w)));
}
function talkNpc(n) {
  const after = n.afterDialogue && n.afterFlag && hasReq(n.afterFlag);
  if (n.sets) state.flags.add(n.sets);
  if (n.gives) state.inv.set(n.gives, n.givesName || n.gives);
  const pts = award('npc:' + n.id, n.points);
  showDlg(n.name, (after ? n.afterDialogue : n.dialogue) + (pts ? ' (+' + pts + ' pts!)' : ''));
}

function runCmd(raw) {
  const r = ROOMS[state.roomId];
  const clean = raw.trim().toLowerCase().replace(/[^\\w\\s?]/g, ' ').replace(/\\s+/g, ' ');
  const toks = clean.split(' '), v = toks[0], rest = toks.slice(1).join(' ').replace(/^(up|at|to|the|a|an)\\s+/g, '');
  if (v === 'help' || v === '?') return showDlg('Commands', 'LOOK [object], TALK [npc], TAKE <item>, OPEN/UNLOCK/USE <object>, INV, RESET.');
  if (v === 'reset') { state.inv.clear(); state.flags.clear(); state.scored.clear(); state.score = 0; document.getElementById('score').textContent = 'Score: 0'; return showDlg('Reset', 'Progress reset to zero.'); }
  if (v === 'inv' || v === 'inventory' || v === 'i') return showDlg('Inventory · Score ' + state.score, 'Carrying: ' + ([...state.inv.values()].join(', ') || 'nothing') + '.');
  if (v === 'look' || v === 'l' || v === 'examine') {
    if (!rest || rest === 'around') return showDlg(r.title, 'You notice: ' + [...r.hotspots.map(h=>h.name), ...visNpcs(r).map(n=>n.name), ...visItems(r).map(i=>i.name)].join(', ') + '.');
    const n = visNpcs(r).find(x => match(rest, x.name) || match(rest, x.id)); if (n) return showDlg(n.name, n.description);
    const it = visItems(r).find(x => match(rest, x.name) || match(rest, x.id)); if (it) return showDlg(it.name, it.description);
    const h = r.hotspots.find(x => match(rest, x.name)); if (h) return showDlg(h.name, h.description);
    return showDlg('Look', 'You see no "' + rest + '" here.');
  }
  if (v === 'talk' || v === 'ask' || v === 'speak') {
    const list = visNpcs(r);
    const n = !rest && list.length === 1 ? list[0] : list.find(x => match(rest, x.name) || match(rest, x.id) || match(rest, x.view));
    return n ? talkNpc(n) : showDlg('Talk', 'No one here answers.');
  }
  if (v === 'take' || v === 'get' || v === 'grab' || v === 'pick') {
    const it = visItems(r).find(x => match(rest, x.name) || match(rest, x.id));
    if (!it) return showDlg('Take', 'You cannot take "' + rest + '" here.');
    if (Math.hypot(state.ego.x + 4 - it.x, state.ego.y - it.y) > 48) return showDlg(it.name, 'Walk a little closer first.');
    state.inv.set(it.id, it.name); state.flags.add('taken:' + it.id);
    const pts = award('item:' + it.id, it.points);
    return showDlg(it.name, it.takeMessage + (pts ? ' (+' + pts + ' pts!)' : ''));
  }
  for (const act of r.actions) {
    if (!match(rest, act.target)) continue;
    if (act.sets && state.flags.has(act.sets)) return showDlg(r.title, 'You already did that.');
    if (act.requires && !hasReq(act.requires)) return showDlg(r.title, act.missing || 'You need something else.');
    if (act.sets) state.flags.add(act.sets);
    if (act.gives) state.inv.set(act.gives, act.givesName || act.gives);
    const pts = award('act:' + act.verb + ':' + act.target, act.points);
    return showDlg(r.title, act.message + (pts ? ' (+' + pts + ' pts!)' : ''));
  }
  showDlg('Parser', 'Nothing happens. Type "help" for commands.');
}

document.getElementById('cmd').onsubmit = (e) => { e.preventDefault(); const i = document.getElementById('inp'); if (i.value.trim()) runCmd(i.value); i.value = ''; i.blur(); };
document.getElementById('inv-btn').onclick = () => runCmd('inv');
document.getElementById('help-btn').onclick = () => runCmd('help');

document.getElementById('stage').onclick = (e) => {
  if (!dlg.hidden) return hideDlg();
  const rect = cv.getBoundingClientRect();
  const px = Math.floor(((e.clientX - rect.left) / rect.width) * W), py = Math.floor(((e.clientY - rect.top) / rect.height) * H);
  const r = ROOMS[state.roomId];
  const n = visNpcs(r).find(x => { const p = npcPose(x, state.tick); return Math.abs(px - p.x) <= 6 && py >= p.y - 19 && py <= p.y + 1; });
  if (n) return talkNpc(n);
  state.target = { x: px, y: py };
};

window.addEventListener('keydown', (e) => {
  if (document.activeElement.tagName === 'INPUT') return;
  if (!dlg.hidden && (e.key === 'Enter' || e.key === 'Escape' || e.key === ' ')) { e.preventDefault(); return hideDlg(); }
  if (e.key === '/' || e.key === 'Enter') { e.preventDefault(); return document.getElementById('inp').focus(); }
  keys.add(e.key.length === 1 ? e.key.toLowerCase() : e.key);
});
window.addEventListener('keyup', (e) => keys.delete(e.key.length === 1 ? e.key.toLowerCase() : e.key));

enterRoom(GAME_DATA.startId);
setInterval(() => {
  const r = ROOMS[state.roomId], e = state.ego;
  let dx = 0, dy = 0;
  if (keys.has('ArrowLeft') || keys.has('a')) dx -= 1;
  if (keys.has('ArrowRight') || keys.has('d')) dx += 1;
  if (keys.has('ArrowUp') || keys.has('w')) dy -= 1;
  if (keys.has('ArrowDown') || keys.has('s')) dy += 1;
  if (dx || dy) state.target = null;
  else if (state.target) { dx = Math.sign(state.target.x - 4 - e.x); dy = Math.sign(state.target.y - e.y); if (!dx && !dy) state.target = null; }
  if (dx || dy) {
    const dir = Math.abs(dx) >= Math.abs(dy) && dx ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up';
    const nx = e.x + dx, ny = e.y + dy;
    if (nx >= 0 && nx <= W - EW && ny >= EH - 1 && ny < H && !scanBase(r.priority, nx, ny).barrier) {
      e.x = nx; e.y = ny; e.dir = dir; e.step++; e.water = scanBase(r.priority, nx, ny).water;
      for (const ex of r.exits) {
        if (e.x + 4 >= ex.x1 && e.x + 4 <= ex.x2 && e.y >= ex.y1 && e.y <= ex.y2) {
          if (!hasReq(ex.requires)) { e.x -= dx; e.y -= dy; state.target = null; keys.clear(); showDlg(r.title, ex.blocked || 'Blocked.'); }
          else if (ROOMS[ex.target]) { keys.clear(); enterRoom(ex.target, ex.spawnX, ex.spawnY, ex.dir || 'down'); }
          break;
        }
      }
    } else { e.dir = dir; state.target = null; }
  }
  render();
}, 55);
setInterval(() => { state.tick++; render(); }, 130);
render();
</script>
</body>
</html>
`;
}
