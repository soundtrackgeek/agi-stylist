import { decompileAgiPicture, isAgiPictureBinary } from '../engine/agi-binary.ts';
import { blamePixel, buildBlameMap, type BlameMap } from '../engine/blame.ts';
import {
  checkExit,
  createGameState,
  deserializeGameState,
  findNpcAt,
  findNpcNearEgo,
  runParserCommand,
  serializeGameState,
  talkToNpc,
  type GameState,
  type ParserResult,
  type RoomAction,
  type RoomExit,
  type RoomItem,
  type RoomNpc,
} from '../engine/adventure.ts';
import { findHotspot, type Hotspot, type SceneAnimation } from '../engine/animate.ts';
import { createEgo, EGO_WIDTH, egoPriority, moveEgo, type EgoDir, type EgoState } from '../engine/ego.ts';
import { estimateAgiBytes, execute, executeScreens } from '../engine/execute.ts';
import { Framebuffer, PIC_HEIGHT, PIC_WIDTH } from '../engine/framebuffer.ts';
import type { Op } from '../engine/ops.ts';
import { DISPLAY_PALETTES, PALETTE_IDS, rgbToIndex, type PaletteId } from '../engine/palette.ts';
import { TandySynth, type AudioHardwareMode, type SceneMusic } from '../engine/sound.ts';
import { BUILTIN_VIEW_IDS, decodeAgiView, resolveView, type SpriteView } from '../engine/view.ts';
import { compileProgram, declaredVariants, formatDiagnostic, parse, PicError, type CompileResult } from '../lang/index.ts';
import { SHOW_AGI_BYTES } from './config.ts';
import { downloadAgiBinary, downloadAgiSound, downloadAgiView, downloadPicScript, downloadPng, downloadStandaloneHtml, recordReplayWebm } from './export.ts';
import { clientToPicCoord, drawPickerOverlay, formatHoverReadout, formatSnippet, type PicPoint, type SnippetKind } from './picker.ts';
import { LISTED, SCENES, stdlibProgram, type SceneEntry } from './scenes.ts';
import { decodeShareSource, deserializeDrafts, DRAFTS_STORAGE_KEY, encodeShareSource, NEW_SCENE_TEMPLATE, serializeDrafts } from './share.ts';
import { Stage } from './sketch.ts';
import type { StandaloneRoomInput } from './standalone.ts';
import { openWelcome, welcomeSeen } from './welcome/welcome.ts';
import { buildWorldGraph, renderWorldMap, type WorldGraph, type WorldRoomInput } from './worldmap.ts';

type Speed = 'paint' | 'fast' | 'instant';
const SPEEDS: Record<Speed, number> = { paint: 1, fast: 8, instant: Infinity };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const GAME_STORAGE_KEY = 'paint-quest-adventure-v1';

function loadSavedGame(): GameState {
  try {
    return deserializeGameState(localStorage.getItem(GAME_STORAGE_KEY));
  } catch {
    return createGameState();
  }
}

function saveGame(game: GameState) {
  try {
    if (game.inventory.size === 0 && game.flags.size === 0 && game.score === 0) {
      localStorage.removeItem(GAME_STORAGE_KEY);
    } else {
      localStorage.setItem(GAME_STORAGE_KEY, serializeGameState(game));
    }
  } catch {
    // ignore storage quota/privacy-mode errors
  }
}

function loadDrafts(): Map<string, string> {
  try {
    return deserializeDrafts(localStorage.getItem(DRAFTS_STORAGE_KEY));
  } catch {
    return new Map();
  }
}

function saveDrafts(drafts: ReadonlyMap<string, string>) {
  try {
    if (drafts.size === 0) localStorage.removeItem(DRAFTS_STORAGE_KEY);
    else localStorage.setItem(DRAFTS_STORAGE_KEY, serializeDrafts(drafts));
  } catch {
    // ignore storage quota/privacy-mode errors
  }
}

const state = {
  index: 0,
  variant: undefined as string | undefined,
  /** The variant last picked for the session; carried to every scene that declares it. */
  preferredVariant: undefined as string | undefined,
  speed: 'paint' as Speed,
  compare: false,
  showPriority: false,
  crt: false,
  palette: 'ega' as PaletteId,
  picker: false,
  blame: false,
  blamedLine: -1,
  blameMap: null as BlameMap | null,
  hoverPoint: null as PicPoint | null,
  pickedPoints: [] as PicPoint[],
  dragStart: null as PicPoint | null,
  dragBox: null as { start: PicPoint; end: PicPoint } | null,
  suppressClick: false,
  showHotspots: false,
  animateEnabled: true,
  hotspots: [] as Hotspot[],
  animations: [] as SceneAnimation[],
  exits: [] as RoomExit[],
  items: [] as RoomItem[],
  actions: [] as RoomAction[],
  npcs: [] as RoomNpc[],
  sprites: new Map<string, SpriteView>(),
  sceneEgoView: undefined as string | undefined,
  costumeOverride: 'auto',
  music: undefined as SceneMusic | undefined,
  game: loadSavedGame() as GameState,
  visitedRooms: new Set<string>(),
  worldMapOpen: false,
  worldGraph: null as WorldGraph | null,
  pendingSpawn: null as { sceneId: string; x: number; y: number; dir?: EgoDir } | null,
  pendingLog: null as string | null,
  hoveredHotspot: undefined as Hotspot | undefined,
  hoveredNpc: undefined as RoomNpc | undefined,
  walking: false,
  ego: null as EgoState | null,
  walkTarget: null as { x: number; y: number } | null,
  /** Playback paused by the user (or by stepping). Cleared when a scene loads. */
  paused: false,
  /** A scene with an original picture waits, showing it, until the user rasterizes it. */
  awaitingRasterize: false,
  /** Whether the original has loaded (or failed to), so rasterizing can start. */
  originalReady: false,
  editing: false,
  result: undefined as CompileResult | undefined,
  ops: [] as Op[],
  finalHash: '',
  overrides: loadDrafts(),
};

// drawn at the screen's own 320×168 and scaled up by CSS to whatever size the stage is
const stage = new Stage($('stage'), {
  scale: 1,
  onProgress: (i, n, last) => {
    document.body.dataset.ready = String(i >= n);
    $('progress').textContent = n ? `${i}/${n} ops` : '';
    highlight(last);
    renderTransport();
  },
});

// ---------------------------------------------------------------------------
// helpers

/** Declared variants per scene id, filled as scenes are parsed (thumbnails parse them all). */
const variantCache = new Map<string, string[]>();

function parseScene(scene: SceneEntry) {
  const program = parse(state.overrides.get(scene.id) ?? scene.source, scene.path);
  variantCache.set(scene.id, declaredVariants(program));
  return program;
}

function compileScene(scene: SceneEntry, variant?: string, withGameState = false): CompileResult {
  return compileProgram(parseScene(scene), {
    variant,
    prelude: stdlibProgram(),
    ...(withGameState ? { flags: state.game.flags, inventory: state.game.inventory.keys() } : {}),
  });
}

/** The session's preferred variant, if `scene` declares it; otherwise the scene's default. */
function variantFor(scene: SceneEntry): string | undefined {
  const pref = state.preferredVariant;
  if (!pref) return undefined;
  if (!variantCache.has(scene.id)) {
    try {
      parseScene(scene);
    } catch {
      variantCache.set(scene.id, []);
    }
  }
  return variantCache.get(scene.id)!.includes(pref) ? pref : undefined;
}

function drawFramebuffer(canvas: HTMLCanvasElement, fb: Framebuffer, mask?: Uint8Array) {
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(framebufferCanvas(fb, mask), 0, 0, canvas.width, canvas.height);
}

/** The framebuffer as a 160×168 canvas, `mask`ed pixels in magenta. */
function framebufferCanvas(fb: Framebuffer, mask?: Uint8Array): HTMLCanvasElement {
  const off = document.createElement('canvas');
  off.width = PIC_WIDTH;
  off.height = PIC_HEIGHT;
  const octx = off.getContext('2d')!;
  const img = octx.createImageData(PIC_WIDTH, PIC_HEIGHT);
  fb.toRGBA(img.data);
  if (mask) {
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      img.data.set([255, 0, 255, 255], i * 4);
    }
  }
  octx.putImageData(img, 0, 0);
  return off;
}

const imageCache = new Map<string, Promise<HTMLImageElement>>();
function loadImage(url: string): Promise<HTMLImageElement> {
  let p = imageCache.get(url);
  if (!p) {
    const img = new Image();
    img.src = url;
    p = img.decode().then(() => img);
    p.catch(() => imageCache.delete(url)); // let a later try fetch it again
    imageCache.set(url, p);
  }
  return p;
}

const referenceCache = new Map<string, Promise<Framebuffer>>();
function loadReference(url: string): Promise<Framebuffer> {
  let p = referenceCache.get(url);
  if (!p) {
    p = new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = PIC_WIDTH;
        c.height = PIC_HEIGHT;
        const ctx = c.getContext('2d', { willReadFrequently: true })!;
        ctx.drawImage(img, 0, 0);
        const data = ctx.getImageData(0, 0, PIC_WIDTH, PIC_HEIGHT).data;
        const fb = new Framebuffer();
        for (let i = 0; i < fb.pixels.length; i++) {
          const idx = rgbToIndex(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
          fb.pixels[i] = idx < 0 ? 0 : idx;
        }
        resolve(fb);
      };
      img.onerror = () => reject(new Error(`could not load ${url}`));
      img.src = url;
    });
    referenceCache.set(url, p);
  }
  return p;
}

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ---------------------------------------------------------------------------
// rendering the current scene

let currentLine = -1;
function highlight(op: Op | undefined) {
  const scene = SCENES[state.index];
  const line = op?.src && op.src.file === scene.path ? op.src.line : -1;
  if (line === currentLine) return;
  $('source').querySelector('.ln.current')?.classList.remove('current');
  currentLine = line;
  if (line < 0) return;
  const el = $('source').querySelector<HTMLElement>(`.ln[data-n="${line}"]`);
  if (!el) return;
  el.classList.add('current');
  const pre = $('source');
  if (el.offsetTop < pre.scrollTop || el.offsetTop > pre.scrollTop + pre.clientHeight - 20) {
    pre.scrollTop = el.offsetTop - pre.clientHeight / 3;
  }
}

function highlightSourceLine(line: number, focusEditor = false) {
  if (line < 1) return;
  $('source').querySelector('.ln.current')?.classList.remove('current');
  currentLine = line;
  const el = $('source').querySelector<HTMLElement>(`.ln[data-n="${line}"]`);
  if (el) {
    el.classList.add('current');
    const pre = $('source');
    if (el.offsetTop < pre.scrollTop || el.offsetTop > pre.scrollTop + pre.clientHeight - 20) {
      pre.scrollTop = Math.max(0, el.offsetTop - pre.clientHeight / 3);
    }
  }
  if (focusEditor && state.editing) {
    const ed = $<HTMLTextAreaElement>('editor');
    const lines = ed.value.split('\n');
    let pos = 0;
    for (let i = 0; i < Math.min(line - 1, lines.length); i++) pos += lines[i].length + 1;
    const end = pos + (lines[line - 1]?.length ?? 0);
    ed.focus();
    ed.setSelectionRange(pos, end);
  }
}

function getBlameMap(): BlameMap {
  return (state.blameMap ??= buildBlameMap(state.ops));
}

function inspectBlameAt(pt: PicPoint) {
  const screen = state.showPriority ? 'priority' : 'visual';
  const info = blamePixel(getBlameMap(), state.ops, pt.x, pt.y, screen);
  if (!info) {
    state.blamedLine = -1;
    appendLog(`Blame (${pt.x},${pt.y}) [${screen}]: untouched background canvas`);
    return;
  }
  state.blamedLine = info.line;
  if (info.line > 0) highlightSourceLine(info.line, true);
  const remapTag = info.remappedLine ? `, remapped at line ${info.remappedLine}` : '';
  const where = info.line > 0 ? `line ${info.line}` : info.file || 'prelude';
  appendLog(`Blame (${pt.x},${pt.y}) [${screen}] → ${where} (${info.op.kind}, op #${info.opIndex + 1}${remapTag})`);
}

function setBlame(on: boolean) {
  if (on && state.walking) setWalking(false);
  if (on && state.picker) setPicker(false);
  state.blame = on;
  $('blame-toggle').setAttribute('aria-pressed', String(on));
  $('stage').classList.toggle('picking', on || state.picker);
  if (!on && !state.walking && !state.picker) {
    const r = state.result;
    $('stats').textContent = r && SHOW_AGI_BYTES ? `~${estimateAgiBytes(r.ops)} AGI bytes` : '';
  }
}

function renderSource(source: string) {
  $('source').innerHTML = source
    .split('\n')
    .map((l, i) => `<span class="ln" data-n="${i + 1}">${escapeHtml(l) || ' '}</span>`)
    .join('');
  currentLine = -1;
}

function showMessages(errors: string[], warnings: string[], logs: string[]) {
  const box = $('messages');
  // it scrolls when long, so keyboard users need to be able to reach it
  if (errors.length + warnings.length + logs.length) box.tabIndex = 0;
  else box.removeAttribute('tabindex');
  box.innerHTML = [
    ...errors.map((e) => `<div class="error">✖ ${escapeHtml(e)}</div>`),
    ...warnings.map((w) => `<div class="warning">⚠ ${escapeHtml(w)}</div>`),
    ...logs.map((l) => `<div>› ${escapeHtml(l)}</div>`),
  ].join('');
}

function renderVariants(variants: string[]) {
  const box = $('variants');
  box.innerHTML = '';
  if (variants.length < 2) return;
  for (const v of variants) {
    const b = document.createElement('button');
    b.textContent = v;
    b.dataset.variant = v;
    b.setAttribute('aria-pressed', String(v === state.result?.variant));
    b.onclick = () => {
      state.preferredVariant = v;
      navigate(state.index, v);
    };
    box.append(b);
  }
}

/** The diff caption is kept to one line (so it can't re-wrap); a tooltip has the whole of it. */
function setScore(text: string) {
  $('cmp-score').textContent = $('cmp-score').title = text;
}

async function renderCompare() {
  const scene = SCENES[state.index];
  $('compare').hidden = !state.compare;
  delete $('cmp-score').dataset.match;
  if (!state.compare) return;
  const rendered = execute(state.ops);
  drawFramebuffer($<HTMLCanvasElement>('cmp-rendered'), rendered);
  const origCanvas = $<HTMLCanvasElement>('cmp-original');
  const diffCanvas = $<HTMLCanvasElement>('cmp-diff');
  if (!scene.referenceUrl) {
    origCanvas.getContext('2d')!.clearRect(0, 0, origCanvas.width, origCanvas.height);
    diffCanvas.getContext('2d')!.clearRect(0, 0, diffCanvas.width, diffCanvas.height);
    $('cmp-score').dataset.match = 'none';
    if (!scene.originalUrl) return setScore('no reference picture');
    // Translated by eye from a full-colour picture or composed from a sketch, so a pixel score means
    // nothing: show the original, and the painting laid over it at half strength.
    setScore('overlay');
    const img = await loadImage(scene.originalUrl).catch(() => undefined);
    if (SCENES[state.index] !== scene || !state.compare) return;
    if (!img) return setScore("couldn't load the original");
    for (const c of [origCanvas, diffCanvas]) {
      const ctx = c.getContext('2d')!;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(img, 0, 0, c.width, c.height);
    }
    const ctx = diffCanvas.getContext('2d')!;
    ctx.imageSmoothingEnabled = false;
    ctx.globalAlpha = 0.5;
    ctx.drawImage(framebufferCanvas(rendered), 0, 0, diffCanvas.width, diffCanvas.height);
    ctx.globalAlpha = 1;
    setScore('overlay: the painting on its original');
    return;
  }
  const ref = await loadReference(scene.referenceUrl);
  if (SCENES[state.index] !== scene) return;
  drawFramebuffer(origCanvas, ref);
  const mask = new Uint8Array(ref.pixels.length);
  let diff = 0;
  for (let i = 0; i < mask.length; i++) if (ref.pixels[i] !== rendered.pixels[i]) (mask[i] = 1), diff++;
  drawFramebuffer(diffCanvas, rendered, mask);
  const match = (100 * (mask.length - diff)) / mask.length;
  setScore(`${match.toFixed(2)}% match · ${diff} px differ`);
  $('cmp-score').dataset.match = match.toFixed(2);
}

function loadScene() {
  const scene = SCENES[state.index];
  const edited = state.overrides.has(scene.id);
  const source = state.overrides.get(scene.id) ?? scene.source;
  $<HTMLSelectElement>('scene-select').value = scene.id;
  $('source-path').textContent = scene.path + (edited ? ' (edited)' : '');
  $('revert-edit').hidden = !edited;
  state.blameMap = null;
  state.blamedLine = -1;
  state.visitedRooms.add(scene.id);
  renderSource(source);
  if (state.editing) $<HTMLTextAreaElement>('editor').value = source;

  let errors: string[] = [];
  try {
    state.result = compileScene(scene, state.variant, true);
    state.ops = state.result.ops;
    state.hotspots = state.result.hotspots;
    state.animations = state.result.animations;
    state.exits = state.result.exits;
    state.items = state.result.items;
    state.actions = state.result.actions;
    state.npcs = state.result.npcs;
    state.sprites = new Map(state.result.sprites.map((s) => [s.id, s]));
    state.sceneEgoView = state.result.egoView;
    state.music = state.result.music;
  } catch (e) {
    if (!(e instanceof PicError)) throw e;
    errors = [e.message];
    state.result = undefined;
    state.ops = [];
    state.hotspots = [];
    state.animations = [];
    state.exits = [];
    state.items = [];
    state.actions = [];
    state.npcs = [];
    state.sprites = new Map();
    state.sceneEgoView = undefined;
    state.music = undefined;
    const el = $('source').querySelector<HTMLElement>(`.ln[data-n="${e.loc.line}"]`);
    el?.classList.add('current');
  }
  const r = state.result;
  $('title').textContent = r?.title ?? scene.name;
  const listed = LISTED.indexOf(state.index);
  $('where').textContent = listed >= 0 ? `Scene ${listed + 1} of ${LISTED.length}` : 'Unlisted scene';
  // (the op count is in #progress already)
  $('stats').textContent = r && SHOW_AGI_BYTES ? `~${estimateAgiBytes(r.ops)} AGI bytes` : '';
  const logs = [...(r?.logs ?? [])];
  if (state.pendingLog) {
    logs.push(state.pendingLog);
    state.pendingLog = null;
  }
  showMessages(errors, r?.warnings.map(formatDiagnostic) ?? [], logs);
  renderVariants(r?.variants ?? []);
  state.finalHash = execute(state.ops).hash();
  document.body.dataset.scene = scene.id;
  document.body.dataset.variant = r?.variant ?? '';
  document.body.dataset.error = String(errors.length > 0);

  stage.opsPerFrame = SPEEDS[state.speed];
  state.paused = false;
  state.awaitingRasterize = !!scene.originalUrl && state.ops.length > 0;
  stage.overlay = !!scene.originalUrl;
  // a layout sketch is a drawing, so it's scaled smoothly; Myst's and KQ6's screens stay pixelated
  $('original').classList.toggle('smooth', scene.group === 'sketches');
  showOriginal(scene.originalUrl);
  $('rasterize').hidden = !state.awaitingRasterize;
  setPaused(false);
  stage.load(state.ops);
  stage.animations = state.animations;
  stage.animateEnabled = state.animateEnabled;
  stage.setItems(state.items, state.game);
  stage.setActors(state.npcs, state.sprites, state.game);
  syncCostumeSelect();
  syncSoundUi();
  synth.setMusic(state.music ?? null);
  hideAgiDialog();
  state.hoveredHotspot = undefined;
  state.hoveredNpc = undefined;
  $('stage').classList.remove('inspectable');
  renderHotspotLayer();
  if (state.pendingSpawn && state.pendingSpawn.sceneId === scene.id) {
    const sp = state.pendingSpawn;
    state.pendingSpawn = null;
    setWalking(true, sp);
  } else if (state.walking) {
    setWalking(false);
  }
  if (state.picker) clearPickedPoints();
  if (stage.delaysIgnored) {
    $('messages').insertAdjacentHTML('beforeend', `<div class="warning">⚠ too much to hold back for delay blocks: this scene plays in script order</div>`);
    $('messages').tabIndex = 0;
  }
  document.querySelectorAll('#gallery a').forEach((a) => a.classList.toggle('active', (a as HTMLElement).dataset.id === scene.id));
  void renderCompare();
}

// ---------------------------------------------------------------------------
// navigation (hash routes: #/scene/<id>?variant=night&speed=instant)

function routeFor(index: number, variant?: string) {
  const params = new URLSearchParams();
  if (variant) params.set('variant', variant);
  if (state.speed !== 'paint') params.set('speed', state.speed);
  if (state.compare) params.set('compare', '1');
  if (state.showPriority) params.set('priority', '1');
  if (state.crt) params.set('crt', '1');
  if (state.palette !== 'ega') params.set('palette', state.palette);
  if (state.picker) params.set('grid', '1');
  const q = params.toString();
  return `#/scene/${SCENES[index].id}${q ? `?${q}` : ''}`;
}

function navigate(i: number, variant?: string) {
  const target = routeFor(i, variant ?? variantFor(SCENES[i]));
  if (location.hash === target) applyRoute();
  else location.hash = target;
}

/** Go `delta` listed scenes along (wrapping); from an unlisted scene, to its listed neighbours. */
function moveBy(delta: 1 | -1) {
  let pos = LISTED.indexOf(state.index);
  if (pos < 0) {
    const after = LISTED.findIndex((i) => i > state.index);
    pos = (after < 0 ? LISTED.length : after) - (delta > 0 ? 1 : 0);
  }
  navigate(LISTED[(pos + delta + LISTED.length) % LISTED.length]);
}

let shareDecodeNonce = 0;

function applyRoute() {
  const shareMatch = /^#\/share\?(.+)$/.exec(location.hash);
  if (shareMatch) {
    const params = new URLSearchParams(shareMatch[1]);
    const code = params.get('code');
    if (code) {
      const nonce = ++shareDecodeNonce;
      void decodeShareSource(code).then(
        (src) => {
          if (nonce !== shareDecodeNonce) return;
          const titleMatch = /^\s*scene\s+"([^"]+)"/m.exec(src);
          const name = titleMatch ? `${titleMatch[1]} (shared)` : 'Shared Scene';
          const idx = registerImportedScene('shared', name, src, 'shared/scene.pic');
          state.index = idx;
          state.variant = params.get('variant') ?? undefined;
          const speed = params.get('speed');
          state.speed = speed && speed in SPEEDS ? (speed as Speed) : 'paint';
          state.pendingLog = `Loaded shared PicScript link (${src.length} chars)`;
          renderSpeeds();
          loadScene();
        },
        (err) => {
          if (nonce !== shareDecodeNonce) return;
          appendLog(`Could not decode share link: ${(err as Error).message}`, true);
        },
      );
      return;
    }
  }
  shareDecodeNonce++;
  const m = /^#\/scene\/([^?]+)(?:\?(.*))?$/.exec(location.hash);
  const params = new URLSearchParams(m?.[2] ?? '');
  const idx = m ? SCENES.findIndex((s) => s.id === decodeURIComponent(m[1])) : -1;
  state.index = idx >= 0 ? idx : LISTED[0];
  // The URL fully determines the view: absent or invalid parameters mean defaults.
  state.variant = params.get('variant') ?? undefined;
  if (state.variant) state.preferredVariant = state.variant;
  const speed = params.get('speed');
  state.speed = speed && speed in SPEEDS ? (speed as Speed) : 'paint';
  state.compare = params.get('compare') === '1';
  $<HTMLInputElement>('compare-toggle').checked = $<HTMLInputElement>('compare-toggle-status').checked = state.compare;
  state.showPriority = params.get('priority') === '1';
  stage.showPriority = state.showPriority;
  $('priority-toggle').setAttribute('aria-pressed', String(state.showPriority));
  const pal = params.get('palette');
  state.palette = pal && (PALETTE_IDS as readonly string[]).includes(pal) ? (pal as PaletteId) : 'ega';
  state.crt = params.get('crt') === '1';
  applyDisplayEffects();
  setPicker(params.get('grid') === '1', false);
  renderSpeeds();
  loadScene();
  // there used to be a "step" speed: such a link opens paused at the start, ready for +1
  if (speed === 'step') {
    setPaused(true);
    history.replaceState(null, '', routeFor(state.index, state.variant));
  }
}

/** The speed buttons are in the page from the start (so the toolbar never re-wraps); this marks the current one. */
function renderSpeeds() {
  for (const b of $('speeds').querySelectorAll<HTMLButtonElement>('button[data-speed]')) {
    b.setAttribute('aria-pressed', String(b.dataset.speed === state.speed));
  }
  $<HTMLSelectElement>('speed-select').value = state.speed;
}

function setSpeed(s: Speed) {
  state.speed = s;
  history.replaceState(null, '', routeFor(state.index, state.variant));
  renderSpeeds();
  // only how fast it plays: where it is, and whether it's paused, stay as they are
  stage.opsPerFrame = SPEEDS[s];
}

function setPaused(paused: boolean) {
  state.paused = paused;
  stage.paused = paused || state.awaitingRasterize;
  renderTransport();
}

/** Show `url` under the stage; rasterizing is held back until it has loaded (or failed to). */
function showOriginal(url: string | undefined) {
  const img = $<HTMLImageElement>('original');
  const button = $<HTMLButtonElement>('rasterize');
  img.hidden = !url;
  state.originalReady = !url;
  if (!url) return;
  img.classList.add('loading'); // don't show the previous scene's original meanwhile
  button.disabled = true;
  img.src = url;
  const settle = (loaded: boolean) => {
    if (img.src !== new URL(url, location.href).href) return; // superseded by another scene
    img.classList.remove('loading');
    state.originalReady = true;
    button.disabled = false;
    if (!loaded) {
      $('messages').insertAdjacentHTML('beforeend', `<div class="warning">⚠ couldn't load the original picture</div>`);
      $('messages').tabIndex = 0;
    }
  };
  img.decode().then(() => settle(true), () => settle(false));
}

/** Leave the original on show and start painting over it: playing, or `paused` one op at a time. */
function rasterize(paused: boolean): boolean {
  if (!state.originalReady) return false;
  const hadFocus = document.activeElement === $('rasterize');
  state.awaitingRasterize = false;
  $('rasterize').hidden = true;
  if (hadFocus) $('stage').focus({ preventScroll: true });
  setPaused(paused);
  return true;
}

/**
 * The transport: the play button shows ▌▐ while painting and ► when paused or finished, and the
 * buttons that would do nothing just now (back at the start, forward at the end) are greyed out.
 * They stay focusable (aria-disabled, not disabled), so the keyboard focus isn't lost.
 */
function renderTransport() {
  const b = $('pause');
  const label = stage.done ? 'Replay' : stage.paused ? 'Play' : 'Pause';
  if (b.dataset.state !== label) {
    b.dataset.state = label;
    b.textContent = label === 'Pause' ? '▌▐' : '►'; // (both in the PC's own character set)
    b.title = `${label} (p / space)`;
    b.setAttribute('aria-label', label);
  }
  const atStart = state.awaitingRasterize || stage.position === 0;
  const empty = state.ops.length === 0;
  const off: Record<string, boolean> = { start: atStart, back: atStart, step: empty, end: empty || (stage.done && !state.awaitingRasterize) };
  for (const [id, disabled] of Object.entries(off)) {
    const el = $(id);
    if (el.getAttribute('aria-disabled') !== String(disabled)) el.setAttribute('aria-disabled', String(disabled));
  }
}

function togglePause() {
  if (state.awaitingRasterize) rasterize(false);
  else if (!stage.paused && !stage.done) setPaused(true);
  else {
    setPaused(false);
    if (stage.done) stage.restart();
  }
}

/** Paint the scene again from the start (r); on an original still waiting, start painting over it. */
function restart() {
  if (state.awaitingRasterize) return void rasterize(false);
  setPaused(false);
  stage.restart();
}

// The transport buttons below do nothing while greyed out (see renderTransport). Waiting on an
// original, +1 and skip-to-the-end start painting over it, paused, as Play does playing.

/** Back to the start, paused, with nothing painted (an original shows whole again): ready for +1 or Play. */
function toStart() {
  if (state.awaitingRasterize || stage.position === 0) return;
  setPaused(true);
  stage.restart();
}

/** One instruction back, paused (partway through one, back to its start). */
function back() {
  if (state.awaitingRasterize || stage.position === 0) return;
  setPaused(true);
  stage.backInstruction();
}

/**
 * One more instruction (a whole statement: a rect, a tree…, or the rest of the one under way),
 * paused; a finished scene starts again.
 */
function step() {
  if (state.ops.length === 0) return;
  if (state.awaitingRasterize && !rasterize(true)) return;
  setPaused(true);
  if (stage.done) stage.restart();
  stage.stepInstruction();
}

/** Show the finished picture now, whatever the speed. */
function toEnd() {
  if (state.ops.length === 0 || (stage.done && !state.awaitingRasterize)) return;
  if (state.awaitingRasterize && !rasterize(true)) return;
  setPaused(true);
  stage.finish();
}

// ---------------------------------------------------------------------------
// gallery

function buildGallery() {
  const gallery = $('gallery');
  const select = $<HTMLSelectElement>('scene-select');
  const labels: Record<string, string> = {
    custom: 'Custom scenes',
    examples: 'Examples',
    handmade: 'Recreations - hand-authored (some tracer-assisted)',
    sketches: 'Layout sketches: each opens on its sketch',
    myst: 'Myst: each opens on its original render',
    kq6: "King's Quest VI: each opens on its VGA original",
    kq1: "King's Quest I - auto-traced",
  };
  let group = '';
  let optgroup: HTMLOptGroupElement | undefined;
  const pending: Array<[SceneEntry, HTMLCanvasElement]> = [];
  for (const i of LISTED) {
    const scene = SCENES[i];
    if (scene.group !== group) {
      group = scene.group;
      const h = document.createElement('h2');
      h.textContent = labels[group] ?? group;
      gallery.append(h);
      optgroup = document.createElement('optgroup');
      optgroup.label = labels[group] ?? group;
      select.append(optgroup);
    }
    const opt = document.createElement('option');
    opt.value = scene.id;
    opt.textContent = scene.name;
    optgroup!.append(opt);

    const a = document.createElement('a');
    a.href = routeFor(i);
    a.dataset.id = scene.id;
    a.dataset.index = String(i);
    if (scene.originalThumbnail) {
      // scenes translated from a full-colour original show that original
      const img = document.createElement('img');
      img.src = scene.originalUrl!;
      img.alt = '';
      img.loading = 'lazy';
      a.append(img, scene.name);
    } else {
      const c = document.createElement('canvas');
      c.width = 160;
      c.height = 84;
      a.append(c, scene.name);
      pending.push([scene, c]);
    }
    gallery.append(a);
  }
  // paint thumbnails in small batches so the page stays responsive
  const batch = () => {
    for (const [scene, canvas] of pending.splice(0, 8)) {
      try {
        drawFramebuffer(canvas, execute(compileScene(scene).ops));
      } catch {
        canvas.getContext('2d')!.fillRect(0, 0, canvas.width, canvas.height);
      }
    }
    if (pending.length) setTimeout(batch, 0);
    else document.body.dataset.thumbnails = 'true';
  };
  setTimeout(batch, 0);
  // Links carry the session's speed, compare and variant settings. They're refreshed just before
  // use (hover, focus, press) so they also hold for middle-click and "open in new tab".
  const refresh = (e: Event) => {
    const a = (e.target as Element).closest<HTMLAnchorElement>('a[data-index]');
    if (a) a.href = routeFor(Number(a.dataset.index), variantFor(SCENES[Number(a.dataset.index)]));
  };
  for (const type of ['pointerover', 'pointerdown', 'focusin', 'click']) gallery.addEventListener(type, refresh);
  // picking a scene in this tab scrolls back up to the stage so it's in view
  gallery.addEventListener('click', (e) => {
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (!(e.target as Element).closest('a[data-index]')) return;
    scrollToStage();
    // keyboard activation (detail 0): move focus along so the next Tab doesn't jump back down
    if (e.detail === 0) $('stage').focus({ preventScroll: true });
  });
}

/** Scroll to the top of the page, or as far as the toolbar if the whole stage wouldn't fit. */
function scrollToStage() {
  const viewerTop = document.querySelector('.viewer')!.getBoundingClientRect().top + scrollY;
  const stageBottom = $('stage').getBoundingClientRect().bottom + scrollY;
  const top = stageBottom <= innerHeight ? 0 : viewerTop - 8;
  const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  window.scrollTo({ top, behavior: smooth ? 'smooth' : 'instant' });
}

// ---------------------------------------------------------------------------
// wiring

function setEditing(on: boolean) {
  state.editing = on;
  $('source').hidden = on;
  $('editor').hidden = !on;
  $('run').hidden = !on;
  $('edit').textContent = on ? 'view' : 'edit';
  if (on) {
    const scene = SCENES[state.index];
    $<HTMLTextAreaElement>('editor').value = state.overrides.get(scene.id) ?? scene.source;
    $('editor').focus();
  }
}

function runEditor() {
  const scene = SCENES[state.index];
  const text = $<HTMLTextAreaElement>('editor').value;
  if (text === scene.source) state.overrides.delete(scene.id);
  else state.overrides.set(scene.id, text);
  saveDrafts(state.overrides);
  variantCache.delete(scene.id);
  loadScene();
}

$('revert-edit').onclick = () => {
  const scene = SCENES[state.index];
  if (!state.overrides.has(scene.id)) return;
  state.overrides.delete(scene.id);
  saveDrafts(state.overrides);
  variantCache.delete(scene.id);
  state.pendingLog = `Reverted local edits on ${scene.id}`;
  loadScene();
};

let scratchCounter = 0;
$('new-scene-btn').onclick = () => {
  openPopover(null);
  const n = ++scratchCounter;
  const slug = n === 1 ? 'scratchpad' : `scratchpad-${n}`;
  const label = n === 1 ? 'Scratchpad' : `Scratchpad ${n}`;
  const idx = registerImportedScene(slug, label, NEW_SCENE_TEMPLATE, `scratchpad/${slug}.pic`);
  state.pendingLog = 'Created new PicScript scratchpad — edit and press Ctrl/Cmd-Enter to run!';
  navigate(idx);
  setEditing(true);
};

$('prev').onclick = () => moveBy(-1);
$('next').onclick = () => moveBy(1);
$<HTMLSelectElement>('scene-select').onchange = (e) => navigate(SCENES.findIndex((s) => s.id === (e.target as HTMLSelectElement).value));
for (const b of $('speeds').querySelectorAll<HTMLButtonElement>('button[data-speed]')) b.onclick = () => setSpeed(b.dataset.speed as Speed);
$<HTMLSelectElement>('speed-select').onchange = (e) => setSpeed((e.target as HTMLSelectElement).value as Speed);
$('pause').onclick = togglePause;
$('start').onclick = toStart;
$('back').onclick = back;
$('step').onclick = step;
$('end').onclick = toEnd;
$('rasterize').onclick = () => rasterize(false);
// the toolbar's compare box, and the one beside the title that phones show instead
for (const id of ['compare-toggle', 'compare-toggle-status']) {
  $<HTMLInputElement>(id).onchange = (e) => {
    state.compare = (e.target as HTMLInputElement).checked;
    $<HTMLInputElement>('compare-toggle').checked = $<HTMLInputElement>('compare-toggle-status').checked = state.compare;
    history.replaceState(null, '', routeFor(state.index, state.variant));
    void renderCompare();
  };
}
function appendLog(msg: string, isError = false) {
  const box = $('messages');
  box.insertAdjacentHTML('beforeend', isError ? `<div class="error">✖ ${escapeHtml(msg)}</div>` : `<div>› ${escapeHtml(msg)}</div>`);
  box.tabIndex = 0;
  box.scrollTop = box.scrollHeight;
}

function sceneExportStem(): string {
  const scene = SCENES[state.index];
  const slug = scene.id.replace(/\//g, '-');
  const v = state.result?.variant;
  const suffix = state.result && state.result.variants.length > 1 && v ? `-${v}` : '';
  return `${slug}${suffix}`;
}

function applyDisplayEffects() {
  stage.palette = DISPLAY_PALETTES[state.palette].colors;
  $<HTMLSelectElement>('palette-select').value = state.palette;
  $('crt-toggle').setAttribute('aria-pressed', String(state.crt));
  const stageEl = $('stage');
  stageEl.classList.toggle('crt', state.crt);
  stageEl.classList.toggle('crt-green', state.crt && state.palette === 'green');
  stageEl.classList.toggle('crt-amber', state.crt && state.palette === 'amber');
}

function openPopover(which: 'tools' | 'export' | null) {
  $('tools-menu').hidden = which !== 'tools';
  $('export-menu').hidden = which !== 'export';
  $('tools-toggle').setAttribute('aria-expanded', String(which === 'tools'));
  $('export-toggle').setAttribute('aria-expanded', String(which === 'export'));
}

function showAgiDialog(title: string, body: string) {
  $('agi-dialog-title').textContent = title;
  $('agi-dialog-body').textContent = body;
  $('agi-dialog').hidden = false;
}

function hideAgiDialog() {
  $('agi-dialog').hidden = true;
}

function renderHotspotLayer() {
  const layer = $('hotspot-layer');
  layer.hidden = !state.showHotspots || (state.hotspots.length === 0 && state.exits.length === 0);
  layer.innerHTML = '';
  if (layer.hidden) return;
  for (const h of state.hotspots) {
    const div = document.createElement('div');
    div.className = 'hotspot-box';
    div.style.left = `${(h.x1 / PIC_WIDTH) * 100}%`;
    div.style.top = `${(h.y1 / PIC_HEIGHT) * 100}%`;
    div.style.width = `${((h.x2 - h.x1 + 1) / PIC_WIDTH) * 100}%`;
    div.style.height = `${((h.y2 - h.y1 + 1) / PIC_HEIGHT) * 100}%`;
    const label = document.createElement('span');
    label.textContent = h.name;
    div.append(label);
    layer.append(div);
  }
  for (const ex of state.exits) {
    const div = document.createElement('div');
    div.className = 'hotspot-box exit-box';
    div.style.left = `${(ex.x1 / PIC_WIDTH) * 100}%`;
    div.style.top = `${(ex.y1 / PIC_HEIGHT) * 100}%`;
    div.style.width = `${((ex.x2 - ex.x1 + 1) / PIC_WIDTH) * 100}%`;
    div.style.height = `${((ex.y2 - ex.y1 + 1) / PIC_HEIGHT) * 100}%`;
    const label = document.createElement('span');
    label.textContent = `Exit → ${ex.target}`;
    div.append(label);
    layer.append(div);
  }
}

const synth = new TandySynth();

function syncSoundUi() {
  const btn = $('sound-toggle');
  btn.setAttribute('aria-pressed', String(synth.enabled));
  btn.textContent = synth.enabled ? '♪ on' : '♪ off';
  $<HTMLButtonElement>('export-sound').disabled = !state.music;
}

function updateParserScore() {
  $('parser-score').textContent = `Score: ${state.game.score}`;
}

function activeEgoView(): string {
  if (state.costumeOverride !== 'auto') return state.costumeOverride;
  return state.sceneEgoView ?? 'knight';
}

function syncCostumeSelect() {
  const sel = $<HTMLSelectElement>('costume-select');
  // Remove any previously injected custom sprite options
  for (const opt of [...sel.querySelectorAll('option[data-custom]')]) opt.remove();
  for (const s of state.sprites.values()) {
    if ((BUILTIN_VIEW_IDS as readonly string[]).includes(s.id)) continue;
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.dataset.custom = '1';
    opt.textContent = `${s.id} (custom)`;
    sel.append(opt);
  }
  const autoOpt = sel.querySelector<HTMLOptionElement>('option[value="auto"]');
  if (autoOpt) {
    autoOpt.textContent = state.sceneEgoView ? `Auto (${state.sceneEgoView})` : 'Auto (knight)';
  }
  if (state.costumeOverride !== 'auto' && !sel.querySelector(`option[value="${CSS.escape(state.costumeOverride)}"]`)) {
    state.costumeOverride = 'auto';
  }
  sel.value = state.costumeOverride;
}

function currentRoomData() {
  const scene = SCENES[state.index];
  return {
    title: state.result?.title ?? scene.name,
    hotspots: state.hotspots,
    exits: state.exits,
    items: state.items,
    actions: state.actions,
    npcs: state.npcs,
  };
}

function refreshDynamicRoom() {
  const scene = SCENES[state.index];
  try {
    const r = compileScene(scene, state.variant, true);
    state.result = r;
    state.ops = r.ops;
    state.hotspots = r.hotspots;
    state.animations = r.animations;
    state.exits = r.exits;
    state.items = r.items;
    state.actions = r.actions;
    state.npcs = r.npcs;
    state.sprites = new Map(r.sprites.map((s) => [s.id, s]));
    state.sceneEgoView = r.egoView;
    state.music = r.music;
    state.blameMap = null;
    state.finalHash = execute(state.ops).hash();
    stage.replaceFinished(state.ops);
    stage.animations = state.animations;
    stage.setItems(state.items, state.game);
    stage.setActors(state.npcs, state.sprites, state.game);
    if (state.ego) {
      state.ego.viewId = activeEgoView();
      stage.ego = state.ego;
    }
    syncCostumeSelect();
    syncSoundUi();
    synth.setMusic(state.music ?? null);
    renderHotspotLayer();
    renderEgoStatus();
    if (state.compare) void renderCompare();
  } catch {
    // Keep previous frame if an edited script currently has a compile error
  }
}

function applyParserResult(res: ParserResult, isTalk = false) {
  const hadWarp = state.game.flags.has('warp-ready');
  if (res.reset) {
    state.game = createGameState();
    stage.setItems(state.items, state.game);
    stage.setActors(state.npcs, state.sprites, state.game);
  }
  if (res.stateChanged) {
    saveGame(state.game);
    if (state.result?.dynamic) refreshDynamicRoom();
  }
  if (!hadWarp && state.game.flags.has('warp-ready')) synth.playSfx('warp');
  else if (res.scored && res.scored > 0) synth.playSfx('score');
  else if (isTalk) synth.playSfx('talk');
  else if (res.stateChanged && !res.reset) synth.playSfx('unlock');
  updateParserScore();
  stage.invalidate();
  showAgiDialog(res.title, res.message);
}

function submitParserCommand(raw: string) {
  applyParserResult(runParserCommand(raw, currentRoomData(), state.game, state.ego ?? undefined));
}

/** Find a hotspot at Ego's position or within a short reach around Ego (for pressing 'l' while walking). */
function hotspotNearEgo(): Hotspot | undefined {
  if (!state.ego || !state.hotspots.length) return undefined;
  const cx = state.ego.x + Math.floor(EGO_WIDTH / 2);
  const cy = state.ego.y - 6;
  const direct = findHotspot(state.hotspots, cx, state.ego.y) ?? findHotspot(state.hotspots, cx, cy);
  if (direct) return direct;
  let best: Hotspot | undefined;
  let bestDist = 18;
  for (const h of state.hotspots) {
    const dx = cx < h.x1 ? h.x1 - cx : cx > h.x2 ? cx - h.x2 : 0;
    const dy = state.ego.y < h.y1 ? h.y1 - state.ego.y : state.ego.y > h.y2 ? state.ego.y - h.y2 : 0;
    const d = Math.hypot(dx, dy);
    if (d < bestDist) {
      bestDist = d;
      best = h;
    }
  }
  return best;
}

let pickerCanvas: HTMLCanvasElement | null = null;

function renderPickerOverlay() {
  if (!state.picker || !pickerCanvas) return;
  drawPickerOverlay(pickerCanvas, { hover: state.hoverPoint, points: state.pickedPoints, dragBox: state.dragBox });
}

function renderPickerStatus() {
  const n = state.pickedPoints.length;
  const last = n ? state.pickedPoints[n - 1] : undefined;
  $('picker-count').textContent = n ? `${n} pt${n === 1 ? '' : 's'} · last (${last!.x},${last!.y})` : 'Click or drag on picture';
  for (const btn of $('picker-bar').querySelectorAll<HTMLButtonElement>('button[data-snippet]')) {
    const kind = btn.dataset.snippet as SnippetKind;
    const min = kind === 'polygon' ? 3 : kind === 'rect' || kind === 'hotspot' || kind === 'exit' || kind === 'barrier' || kind === 'water' ? 2 : 1;
    btn.disabled = n < min;
  }
  $<HTMLButtonElement>('picker-undo').disabled = n === 0;
  $<HTMLButtonElement>('picker-clear').disabled = n === 0;
  if (state.picker && state.hoverPoint) {
    const { x, y } = state.hoverPoint;
    const cIdx = stage.framebuffer.get(x, y);
    const pIdx = stage.priorityFramebuffer.get(x, y);
    const anchor = state.dragBox ? state.dragBox.start : last;
    $('stats').textContent = formatHoverReadout(state.hoverPoint, cIdx, pIdx, anchor);
  } else if (!state.walking && !state.blame) {
    const r = state.result;
    $('stats').textContent = r && SHOW_AGI_BYTES ? `~${estimateAgiBytes(r.ops)} AGI bytes` : '';
  }
}

function clearPickedPoints() {
  state.pickedPoints = [];
  state.dragStart = null;
  state.dragBox = null;
  renderPickerOverlay();
  renderPickerStatus();
}

function setPicker(on: boolean, syncUrl = true) {
  if (on && state.walking) setWalking(false);
  if (on && state.blame) setBlame(false);
  state.picker = on;
  state.hoverPoint = null;
  state.dragStart = null;
  state.dragBox = null;
  $('picker-toggle').setAttribute('aria-pressed', String(on));
  $('picker-bar').hidden = !on;
  $('stage').classList.toggle('picking', on || state.blame);
  if (on) {
    if (!pickerCanvas) {
      pickerCanvas = document.createElement('canvas');
      pickerCanvas.id = 'picker-overlay';
      pickerCanvas.width = PIC_WIDTH * 4;
      pickerCanvas.height = PIC_HEIGHT * 2;
      $('stage').append(pickerCanvas);
    }
    renderPickerOverlay();
  } else {
    state.pickedPoints = [];
    pickerCanvas?.remove();
    pickerCanvas = null;
  }
  renderPickerStatus();
  if (syncUrl) history.replaceState(null, '', routeFor(state.index, state.variant));
}

function emitSnippet(kind: SnippetKind) {
  const snippet = formatSnippet(kind, state.pickedPoints);
  if (!snippet) return;
  void navigator.clipboard?.writeText(snippet).catch(() => {});
  if (state.editing) {
    const ed = $<HTMLTextAreaElement>('editor');
    const start = ed.selectionStart ?? ed.value.length;
    const end = ed.selectionEnd ?? start;
    const prefix = start > 0 && ed.value[start - 1] !== '\n' ? '\n' : '';
    const insert = `${prefix}${snippet}\n`;
    ed.value = ed.value.slice(0, start) + insert + ed.value.slice(end);
    ed.selectionStart = ed.selectionEnd = start + insert.length;
    ed.focus();
    appendLog(`Inserted into editor (and copied): ${snippet}`);
  } else {
    appendLog(`Copied: ${snippet}`);
  }
}

$('welcome-open').onclick = () => openWelcome(() => $('welcome-open').focus());
$('tools-toggle').onclick = () => openPopover($('tools-menu').hidden ? 'tools' : null);
$('export-toggle').onclick = () => openPopover($('export-menu').hidden ? 'export' : null);
document.addEventListener('pointerdown', (e) => {
  const target = e.target as Element;
  if (!target.closest('.source-head')) openPopover(null);
});
const heldKeys = new Set<string>();
let walkTimer: number | undefined;

function renderEgoStatus() {
  if (!state.walking || !state.ego) {
    const r = state.result;
    $('stats').textContent = r && SHOW_AGI_BYTES ? `~${estimateAgiBytes(r.ops)} AGI bytes` : '';
    return;
  }
  const e = state.ego;
  const flags: string[] = [];
  if (e.blocked === 'barrier') flags.push('barrier!');
  else if (e.blocked === 'conditional') flags.push('blocked!');
  if (e.onTrigger) flags.push('trigger!');
  if (e.inWater) flags.push('water');
  const extra = flags.length ? ` · ${flags.join(' ')}` : '';
  $('stats').textContent = `Ego (${e.x},${e.y}) pri ${egoPriority(e)}${extra}`;
}

function stepWalkLoop() {
  if (!state.walking || !state.ego) return;
  let dx = 0;
  let dy = 0;
  if (heldKeys.has('ArrowLeft') || heldKeys.has('a')) dx -= 1;
  if (heldKeys.has('ArrowRight') || heldKeys.has('d')) dx += 1;
  if (heldKeys.has('ArrowUp') || heldKeys.has('w')) dy -= 1;
  if (heldKeys.has('ArrowDown') || heldKeys.has('s')) dy += 1;

  if (dx !== 0 || dy !== 0) {
    state.walkTarget = null;
  } else if (state.walkTarget) {
    const tx = state.walkTarget.x - Math.floor(EGO_WIDTH / 2);
    const ty = state.walkTarget.y;
    dx = Math.sign(tx - state.ego.x);
    dy = Math.sign(ty - state.ego.y);
    if (dx === 0 && dy === 0) state.walkTarget = null;
  }

  if (dx !== 0 || dy !== 0) {
    const prev = state.ego;
    const next = moveEgo(prev, stage.priorityFramebuffer, dx, dy);
    if (next.blocked && state.walkTarget) {
      // Try sliding along one axis when click-walking around an obstacle
      const tryX = dx !== 0 ? moveEgo(prev, stage.priorityFramebuffer, dx, 0) : next;
      const tryY = dy !== 0 ? moveEgo(prev, stage.priorityFramebuffer, 0, dy) : next;
      state.ego = !tryX.blocked ? tryX : !tryY.blocked ? tryY : next;
      if (state.ego.blocked) state.walkTarget = null;
    } else {
      state.ego = next;
    }
    // Check room exits when Ego actually moved
    if (state.ego.x !== prev.x || state.ego.y !== prev.y) {
      if (state.ego.step % 4 === 0) synth.playSfx('step');
      const ex = checkExit(state.exits, state.ego, state.game);
      if (ex?.kind === 'blocked') {
        state.ego = { ...prev, dir: state.ego.dir, blocked: 'barrier' };
        state.walkTarget = null;
        heldKeys.clear();
        synth.playSfx('bump');
        showAgiDialog(currentRoomData().title, ex.message);
      } else if (ex?.kind === 'transition') {
        const idx = SCENES.findIndex((s) => s.id === ex.exit.target);
        if (idx >= 0) {
          state.walkTarget = null;
          heldKeys.clear();
          synth.playSfx('transition');
          state.pendingSpawn = { sceneId: ex.exit.target, x: ex.exit.spawnX, y: ex.exit.spawnY, dir: ex.exit.dir };
          navigate(idx);
          return;
        }
      }
    } else if (state.ego.blocked) {
      synth.playSfx('bump');
    }
    stage.ego = state.ego;
    renderEgoStatus();
  }
}

function setWalking(on: boolean, spawn?: { x: number; y: number; dir?: EgoDir }) {
  if (on && state.picker) setPicker(false);
  if (on && state.blame) setBlame(false);
  state.walking = on;
  heldKeys.clear();
  state.walkTarget = null;
  $('ego-toggle').setAttribute('aria-pressed', String(on));
  $('parser-bar').hidden = !on;
  if (walkTimer !== undefined) {
    clearInterval(walkTimer);
    walkTimer = undefined;
  }
  if (!on) {
    state.ego = null;
    stage.ego = null;
    renderEgoStatus();
    return;
  }
  if (state.awaitingRasterize) rasterize(false);
  if (!stage.done) stage.finish();
  state.ego = createEgo(stage.priorityFramebuffer, spawn?.x, spawn?.y, activeEgoView());
  if (spawn?.dir) state.ego.dir = spawn.dir;
  stage.ego = state.ego;
  updateParserScore();
  renderEgoStatus();
  walkTimer = window.setInterval(stepWalkLoop, 55);
}

const parserHistory: string[] = [];
let parserHistIdx = -1;
$<HTMLFormElement>('parser-bar').onsubmit = (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>('parser-input');
  const cmd = input.value.trim();
  if (!cmd) return;
  parserHistory.push(cmd);
  parserHistIdx = parserHistory.length;
  input.value = '';
  submitParserCommand(cmd);
  input.blur();
};
$('parser-input').addEventListener('keydown', (e) => {
  const input = e.target as HTMLInputElement;
  if (e.key === 'Escape') {
    e.preventDefault();
    input.blur();
    $('stage').focus({ preventScroll: true });
  } else if (e.key === 'ArrowUp' && parserHistory.length) {
    e.preventDefault();
    parserHistIdx = Math.max(0, parserHistIdx - 1);
    input.value = parserHistory[parserHistIdx] ?? '';
  } else if (e.key === 'ArrowDown' && parserHistory.length) {
    e.preventDefault();
    parserHistIdx = Math.min(parserHistory.length, parserHistIdx + 1);
    input.value = parserHistory[parserHistIdx] ?? '';
  }
});
$('parser-inv').onclick = () => submitParserCommand('inventory');

function computeWorldGraph(): WorldGraph {
  // Fast pre-scan: only compile scenes that mention `exit` (or are targeted by one)
  const rooms: WorldRoomInput[] = [];
  const compiledIds = new Set<string>();
  const neededTargets = new Set<string>();

  const scanEntry = (s: SceneEntry) => {
    if (compiledIds.has(s.id)) return;
    compiledIds.add(s.id);
    try {
      const r = compileScene(s, undefined, false);
      rooms.push({
        id: s.id,
        title: r.title ?? s.name,
        exits: r.exits,
        itemsCount: r.items.length,
        npcsCount: r.npcs.length,
      });
      for (const ex of r.exits) neededTargets.add(ex.target);
    } catch {
      // skip scenes with edits that currently fail compilation
    }
  };

  for (const s of SCENES) {
    const src = state.overrides.get(s.id) ?? s.source;
    if (/\bexit\b/.test(src)) scanEntry(s);
  }
  for (const targetId of neededTargets) {
    if (compiledIds.has(targetId)) continue;
    const found = SCENES.find((s) => s.id === targetId);
    if (found) scanEntry(found);
  }
  return buildWorldGraph(rooms);
}

function setWorldMap(open: boolean) {
  state.worldMapOpen = open;
  $('map-toggle').setAttribute('aria-pressed', String(open));
  $('worldmap-modal').hidden = !open;
  if (!open) return;
  openPopover(null);
  const graph = computeWorldGraph();
  state.worldGraph = graph;
  const visitedCount = graph.clusters.reduce(
    (sum, c) => sum + c.nodes.filter((n) => state.visitedRooms.has(n.id)).length,
    0,
  );
  $('wm-summary').textContent = `${visitedCount}/${graph.totalRooms} rooms visited · Score ${state.game.score}`;
  renderWorldMap(
    $('wm-body'),
    graph,
    { currentId: SCENES[state.index].id, visited: state.visitedRooms, game: state.game },
    (roomId) => {
      const idx = SCENES.findIndex((s) => s.id === roomId);
      setWorldMap(false);
      if (idx >= 0) navigate(idx);
    },
  );
}

$('ego-toggle').onclick = () => {
  openPopover(null);
  setWalking(!state.walking);
};
$('map-toggle').onclick = () => setWorldMap(!state.worldMapOpen);
$('wm-close').onclick = () => setWorldMap(false);
$('worldmap-modal').onclick = (e) => {
  if (e.target === $('worldmap-modal')) setWorldMap(false);
};
$('sound-toggle').onclick = () => {
  const next = !synth.enabled;
  synth.setEnabled(next);
  syncSoundUi();
  if (next && !state.music) synth.playSfx('pickup');
};
$('agi-dialog').onclick = (e) => {
  e.stopPropagation();
  hideAgiDialog();
};
$('hotspots-toggle').onclick = () => {
  state.showHotspots = !state.showHotspots;
  $('hotspots-toggle').setAttribute('aria-pressed', String(state.showHotspots));
  renderHotspotLayer();
};
$('anim-toggle').onclick = () => {
  state.animateEnabled = !state.animateEnabled;
  stage.animateEnabled = state.animateEnabled;
  $('anim-toggle').setAttribute('aria-pressed', String(state.animateEnabled));
};
$('stage').addEventListener('pointerdown', (e) => {
  if (!state.picker || e.button !== 0) return;
  const canvas = stage.canvas;
  if (!canvas) return;
  const pt = clientToPicCoord(e.clientX, e.clientY, canvas.getBoundingClientRect());
  if (!pt) return;
  state.dragStart = pt;
  state.dragBox = null;
});
window.addEventListener('pointerup', () => {
  if (!state.picker || !state.dragStart) return;
  if (state.dragBox) {
    state.pickedPoints = [state.dragBox.start, state.dragBox.end];
    state.suppressClick = true;
  }
  state.dragStart = null;
  state.dragBox = null;
  renderPickerOverlay();
  renderPickerStatus();
});
$('stage').addEventListener('pointermove', (e) => {
  const canvas = stage.canvas;
  if (!canvas) return;
  const pt = clientToPicCoord(e.clientX, e.clientY, canvas.getBoundingClientRect());
  if (state.picker) {
    if (state.dragStart && pt) {
      if (Math.abs(pt.x - state.dragStart.x) >= 2 || Math.abs(pt.y - state.dragStart.y) >= 2) {
        state.dragBox = { start: state.dragStart, end: pt };
      }
    }
    if (pt?.x === state.hoverPoint?.x && pt?.y === state.hoverPoint?.y) return;
    state.hoverPoint = pt;
    renderPickerOverlay();
    renderPickerStatus();
    return;
  }
  if (state.blame && pt) {
    const screen = state.showPriority ? 'priority' : 'visual';
    const info = blamePixel(getBlameMap(), state.ops, pt.x, pt.y, screen);
    const where = info ? (info.line > 0 ? `line ${info.line} (${info.op.kind})` : `${info.op.kind}`) : 'untouched';
    $('stats').textContent = `Blame (${pt.x},${pt.y}) · ${where}`;
    return;
  }
  if (!state.awaitingRasterize && (state.hotspots.length || state.npcs.length)) {
    const npcHit = pt && stage.done && state.npcs.length ? findNpcAt(state.npcs, state.game, stage.animTick, pt.x, pt.y, state.sprites) : undefined;
    const hit = !npcHit && pt ? findHotspot(state.hotspots, pt.x, pt.y) : undefined;
    if (npcHit !== state.hoveredNpc || hit !== state.hoveredHotspot) {
      state.hoveredNpc = npcHit;
      state.hoveredHotspot = hit;
      $('stage').classList.toggle('inspectable', !!(npcHit || hit));
      if (!state.walking) {
        $('stats').textContent = npcHit
          ? `Talk: ${npcHit.name}`
          : hit
            ? `Look: ${hit.name}`
            : state.result && SHOW_AGI_BYTES
              ? `~${estimateAgiBytes(state.result.ops)} AGI bytes`
              : '';
      }
    }
  }
});
$('stage').addEventListener('pointerleave', () => {
  if (state.hoveredHotspot || state.hoveredNpc) {
    state.hoveredHotspot = undefined;
    state.hoveredNpc = undefined;
    $('stage').classList.remove('inspectable');
    if (!state.walking && !state.picker) {
      $('stats').textContent = state.result && SHOW_AGI_BYTES ? `~${estimateAgiBytes(state.result.ops)} AGI bytes` : '';
    }
  }
  if (!state.picker || !state.hoverPoint) return;
  state.hoverPoint = null;
  renderPickerOverlay();
  renderPickerStatus();
});
$('stage').addEventListener('contextmenu', (e) => {
  if (!state.hotspots.length && !state.npcs.length) return;
  const canvas = stage.canvas;
  if (!canvas) return;
  const pt = clientToPicCoord(e.clientX, e.clientY, canvas.getBoundingClientRect());
  const npcHit = pt && stage.done && state.npcs.length ? findNpcAt(state.npcs, state.game, stage.animTick, pt.x, pt.y, state.sprites) : undefined;
  if (npcHit) {
    e.preventDefault();
    showAgiDialog(npcHit.name, npcHit.description);
    return;
  }
  const hit = pt ? findHotspot(state.hotspots, pt.x, pt.y) : undefined;
  if (hit) {
    e.preventDefault();
    showAgiDialog(hit.name, hit.description);
  }
});
$('stage').addEventListener('click', (e) => {
  if (state.suppressClick) {
    state.suppressClick = false;
    return;
  }
  if (!$('agi-dialog').hidden) {
    hideAgiDialog();
    return;
  }
  const canvas = stage.canvas;
  if (!canvas) return;
  const pt = clientToPicCoord(e.clientX, e.clientY, canvas.getBoundingClientRect());
  if (!pt) return;
  if (state.blame || e.altKey) {
    inspectBlameAt(pt);
    return;
  }
  if (state.picker) {
    state.pickedPoints.push(pt);
    renderPickerOverlay();
    renderPickerStatus();
    return;
  }
  const npcHit = !state.awaitingRasterize && stage.done && state.npcs.length ? findNpcAt(state.npcs, state.game, stage.animTick, pt.x, pt.y, state.sprites) : undefined;
  if (npcHit) {
    state.walkTarget = null;
    applyParserResult(talkToNpc(npcHit, state.game), true);
    return;
  }
  if (state.walking && state.ego) {
    state.walkTarget = pt;
    return;
  }
  if (!state.awaitingRasterize && state.hotspots.length) {
    const hit = findHotspot(state.hotspots, pt.x, pt.y);
    if (hit) showAgiDialog(hit.name, hit.description);
  }
});
$('picker-toggle').onclick = () => setPicker(!state.picker);
$('blame-toggle').onclick = () => {
  openPopover(null);
  setBlame(!state.blame);
};
for (const btn of $('picker-bar').querySelectorAll<HTMLButtonElement>('button[data-snippet]')) {
  btn.onclick = () => emitSnippet(btn.dataset.snippet as SnippetKind);
}
$('picker-undo').onclick = () => {
  state.pickedPoints.pop();
  renderPickerOverlay();
  renderPickerStatus();
};
$('picker-clear').onclick = clearPickedPoints;
$('crt-toggle').onclick = () => {
  state.crt = !state.crt;
  applyDisplayEffects();
  history.replaceState(null, '', routeFor(state.index, state.variant));
};
$<HTMLSelectElement>('palette-select').onchange = (e) => {
  state.palette = (e.target as HTMLSelectElement).value as PaletteId;
  applyDisplayEffects();
  history.replaceState(null, '', routeFor(state.index, state.variant));
};
$<HTMLSelectElement>('costume-select').onchange = (e) => {
  state.costumeOverride = (e.target as HTMLSelectElement).value;
  if (state.ego) {
    state.ego.viewId = activeEgoView();
    stage.ego = state.ego;
  }
};
$<HTMLSelectElement>('audio-mode-select').onchange = (e) => {
  synth.mode = (e.target as HTMLSelectElement).value as AudioHardwareMode;
};
$('priority-toggle').onclick = () => {
  state.showPriority = !state.showPriority;
  stage.showPriority = state.showPriority;
  $('priority-toggle').setAttribute('aria-pressed', String(state.showPriority));
  history.replaceState(null, '', routeFor(state.index, state.variant));
};
$('export-png').onclick = async () => {
  openPopover(null);
  if (!state.ops.length) return;
  const fb = state.showPriority ? stage.priorityFramebuffer : stage.framebuffer;
  const filename = `${sceneExportStem()}${state.showPriority ? '-priority' : ''}.png`;
  try {
    const { width, height } = await downloadPng(fb, filename, {
      scale: 3,
      palette: state.showPriority ? DISPLAY_PALETTES.ega.colors : DISPLAY_PALETTES[state.palette].colors,
      crt: state.crt,
    });
    appendLog(`Exported ${filename} (${width}×${height})`);
  } catch (err) {
    appendLog((err as Error).message, true);
  }
};
$('export-webm').onclick = async () => {
  const btn = $<HTMLButtonElement>('export-webm');
  if (btn.disabled || !state.ops.length) return;
  const origLabel = btn.textContent ?? 'WebM replay';
  btn.disabled = true;
  btn.textContent = 'recording… 0%';
  const filename = `${sceneExportStem()}${state.showPriority ? '-priority' : ''}.webm`;
  try {
    const res = await recordReplayWebm(state.ops, filename, {
      scale: 2,
      palette: DISPLAY_PALETTES[state.palette].colors,
      showPriority: state.showPriority,
      crt: state.crt,
      onProgress: (pct) => {
        btn.textContent = `recording… ${pct}%`;
      },
    });
    appendLog(`Exported ${filename} (${Math.round(res.byteLength / 1024)} KB, ${(res.durationMs / 1000).toFixed(1)}s)`);
  } catch (err) {
    appendLog((err as Error).message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = origLabel;
    openPopover(null);
  }
};
$('export-pic').onclick = () => {
  openPopover(null);
  const scene = SCENES[state.index];
  const source = state.overrides.get(scene.id) ?? scene.source;
  const filename = `${scene.id.replace(/\//g, '-')}.pic`;
  const bytes = downloadPicScript(source, filename);
  appendLog(`Exported ${filename} (${bytes} bytes)`);
};
$('export-agi').onclick = () => {
  openPopover(null);
  if (!state.ops.length) return;
  const filename = `${sceneExportStem()}.agi`;
  const encoded = downloadAgiBinary(state.ops, filename);
  const tags = [encoded.bakedMode, ...(encoded.hasPriority ? ['priority'] : [])].join(', ');
  appendLog(`Exported ${filename} (${encoded.bytes.length} bytes, ${tags})`);
};
$('export-view').onclick = () => {
  openPopover(null);
  const viewId = activeEgoView();
  const view = resolveView(viewId, state.sprites);
  const filename = `${view.id}.agv`;
  const bytes = downloadAgiView(view, filename);
  appendLog(`Exported Sierra AGI VIEW ${filename} (${bytes} bytes, ${view.loops.length} loops)`);
};
$('export-sound').onclick = () => {
  openPopover(null);
  if (!state.music) return;
  const filename = `${sceneExportStem()}.ags`;
  const bytes = downloadAgiSound(state.music, filename);
  appendLog(`Exported Sierra AGI SOUND ${filename} (${bytes} bytes, ${state.music.voices.length} voices, ${state.music.tempo} BPM)`);
};
$('export-html').onclick = () => {
  openPopover(null);
  const startScene = SCENES[state.index];
  const rooms: StandaloneRoomInput[] = [];
  const visited = new Set<string>();
  const queue: SceneEntry[] = [startScene];
  while (queue.length > 0 && rooms.length < 24) {
    const entry = queue.shift()!;
    if (visited.has(entry.id)) continue;
    visited.add(entry.id);
    try {
      const compiled = compileScene(entry, entry.id === startScene.id ? state.variant : undefined, false);
      const { visual, priority } = executeScreens(compiled.ops);
      rooms.push({
        id: entry.id,
        title: compiled.title ?? entry.name,
        visual,
        priority,
        hotspots: compiled.hotspots,
        exits: compiled.exits,
        items: compiled.items,
        actions: compiled.actions,
        npcs: compiled.npcs,
        egoView: compiled.egoView ?? activeEgoView(),
        customViews: new Map(compiled.sprites.map((s) => [s.id, s])),
      });
      for (const ex of compiled.exits) {
        if (visited.has(ex.target)) continue;
        const target = SCENES.find((s) => s.id === ex.target);
        if (target) queue.push(target);
      }
    } catch {
      // skip uncompilable target rooms
    }
  }
  if (!rooms.length) return;
  const filename = `${sceneExportStem()}-playable.html`;
  const size = downloadStandaloneHtml(rooms, startScene.id, filename);
  appendLog(`Exported standalone ${filename} (${Math.round(size / 1024)} KB, ${rooms.length} room${rooms.length === 1 ? '' : 's'})`);
};
$('export-share').onclick = async () => {
  openPopover(null);
  const scene = SCENES[state.index];
  const source = state.overrides.get(scene.id) ?? scene.source;
  try {
    const token = await encodeShareSource(source);
    const params = new URLSearchParams({ code: token });
    if (state.variant) params.set('variant', state.variant);
    if (state.speed !== 'paint') params.set('speed', state.speed);
    const hash = `#/share?${params.toString()}`;
    const url = `${location.origin}${location.pathname}${hash}`;
    history.replaceState(null, '', hash);
    await navigator.clipboard?.writeText(url).catch(() => {});
    appendLog(`Copied shareable link (${url.length} chars) — anyone opening it loads this exact PicScript!`);
  } catch (err) {
    appendLog(`Share link failed: ${(err as Error).message}`, true);
  }
};

function registerImportedScene(slug: string, name: string, source: string, pathLabel: string): number {
  const id = `imported/${slug}`;
  const existingIdx = SCENES.findIndex((s) => s.id === id);
  const entry: SceneEntry = {
    id,
    group: 'imported',
    name,
    path: pathLabel,
    source,
    originalThumbnail: false,
  };
  let idx: number;
  if (existingIdx >= 0) {
    SCENES[existingIdx] = entry;
    state.overrides.delete(id);
    variantCache.delete(id);
    idx = existingIdx;
  } else {
    SCENES.push(entry);
    idx = SCENES.length - 1;
  }
  const select = $<HTMLSelectElement>('scene-select');
  let group = select.querySelector<HTMLOptGroupElement>('optgroup[data-imported]');
  if (!group) {
    group = document.createElement('optgroup');
    group.label = 'Imported';
    group.dataset.imported = '1';
    select.prepend(group);
  }
  let opt = group.querySelector<HTMLOptionElement>(`option[value="${CSS.escape(id)}"]`);
  if (!opt) {
    opt = document.createElement('option');
    opt.value = id;
    group.append(opt);
  }
  opt.textContent = name;
  return idx;
}

async function importFile(file: File) {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const stem = file.name.replace(/\.[^.]+$/, '') || 'imported';
    const slug = stem.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'imported';
    const lower = file.name.toLowerCase();

    if (lower.endsWith('.agv')) {
      const view = decodeAgiView(bytes, slug);
      state.sprites.set(view.id, view);
      state.costumeOverride = view.id;
      syncCostumeSelect();
      if (state.ego) {
        state.ego.viewId = view.id;
        stage.ego = state.ego;
      } else {
        setWalking(true);
      }
      stage.setActors(state.npcs, state.sprites, state.game);
      appendLog(`Imported Sierra AGI VIEW ${file.name} (${bytes.length} bytes, ${view.loops.length} loops) → equipped on Ego`);
      return;
    }

    if (lower.endsWith('.agi') || isAgiPictureBinary(bytes)) {
      const res = decompileAgiPicture(bytes, { title: stem, sourceName: file.name });
      const idx = registerImportedScene(slug, `${stem} (AGI)`, res.source, `imported/${file.name}`);
      const priTag = res.hasPriority ? ', visual + priority' : '';
      state.pendingLog = `Decompiled ${file.name} (${bytes.length} bytes → ${res.ops.length} ops${priTag})`;
      navigate(idx);
      return;
    }

    const text = new TextDecoder().decode(bytes);
    const idx = registerImportedScene(slug, stem, text, `imported/${file.name}`);
    state.pendingLog = `Imported PicScript ${file.name} (${bytes.length} bytes)`;
    navigate(idx);
  } catch (err) {
    appendLog(`Import failed for ${file.name}: ${(err as Error).message}`, true);
  }
}

$('import-btn').onclick = () => {
  openPopover(null);
  $<HTMLInputElement>('import-file').click();
};
$<HTMLInputElement>('import-file').onchange = (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) void importFile(file);
};

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  dragDepth++;
  $('drop-overlay').hidden = false;
});
window.addEventListener('dragover', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
});
window.addEventListener('dragleave', () => {
  if (dragDepth > 0 && --dragDepth === 0) $('drop-overlay').hidden = true;
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop-overlay').hidden = true;
  const file = e.dataTransfer?.files?.[0];
  if (file) void importFile(file);
});
$('edit').onclick = () => setEditing(!state.editing);
$('run').onclick = runEditor;
$('editor').addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') runEditor();
});
window.addEventListener('keyup', (e) => {
  heldKeys.delete(e.key);
  heldKeys.delete(e.key.toLowerCase());
});
window.addEventListener('blur', () => heldKeys.clear());
window.addEventListener('keydown', (e) => {
  const t = e.target as HTMLElement;
  if (t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.tagName === 'INPUT' || e.metaKey || e.ctrlKey) return;
  if (state.worldMapOpen) {
    if (e.key === 'Escape' || e.key.toLowerCase() === 'w') {
      e.preventDefault();
      setWorldMap(false);
    }
    return;
  }
  if (!$('agi-dialog').hidden) {
    if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      hideAgiDialog();
    }
    return;
  }
  // In walk mode, Arrow keys and WASD drive Ego; Escape/e exits walk mode, v toggles priority, l looks nearby!
  if (state.walking) {
    const low = e.key.toLowerCase();
    if (e.key === 'Escape' || low === 'e') {
      e.preventDefault();
      setWalking(false);
      return;
    }
    if (low === 'v') {
      e.preventDefault();
      $('priority-toggle').click();
      return;
    }
    if (low === 'l') {
      e.preventDefault();
      const nearNpc = state.ego ? findNpcNearEgo(state.npcs, state.game, stage.animTick, state.ego) : undefined;
      if (nearNpc) {
        showAgiDialog(nearNpc.name, nearNpc.description);
        return;
      }
      const near = hotspotNearEgo();
      if (near) showAgiDialog(near.name, near.description);
      else showAgiDialog('Look', 'You see nothing unusual right here.');
      return;
    }
    if (low === 't') {
      e.preventDefault();
      const nearNpc = state.ego ? findNpcNearEgo(state.npcs, state.game, stage.animTick, state.ego, 44) : undefined;
      if (nearNpc) applyParserResult(talkToNpc(nearNpc, state.game), true);
      else showAgiDialog('Talk', 'There is no one close enough to talk to.');
      return;
    }
    if (e.key === '/' || e.key === 'Enter') {
      e.preventDefault();
      heldKeys.clear();
      $('parser-input').focus();
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown' || low === 'w' || low === 'a' || low === 's' || low === 'd') {
      e.preventDefault();
      heldKeys.add(e.key.startsWith('Arrow') ? e.key : low);
      stepWalkLoop();
      return;
    }
  }
  // Home and End scroll the page, unless the keyboard is on the picture or its controls
  const inViewer = !!t.closest?.('.viewer');
  if (e.key === 'ArrowLeft') moveBy(-1);
  else if (e.key === 'ArrowRight') moveBy(1);
  else if (e.key === 'r') restart();
  else if (e.key === 'p' || (e.key === ' ' && t.tagName !== 'BUTTON' && t.tagName !== 'A')) {
    e.preventDefault();
    togglePause();
  }
  else if (e.key === 's' || e.key === '.') step();
  else if (e.key === ',') back();
  else if (e.key === 'Home' && inViewer) {
    e.preventDefault();
    toStart();
  } else if (e.key === 'End' && inViewer) {
    e.preventDefault();
    toEnd();
  }
  else if (e.key === 'b') $('blame-toggle').click();
  else if (e.key === 'c') $('compare-toggle').click();
  else if (e.key === 'd') $('priority-toggle').click();
  else if (e.key === 'e') $('ego-toggle').click();
  else if (e.key === 'g') $('picker-toggle').click();
  else if (e.key === 'h') $('hotspots-toggle').click();
  else if (e.key === 'm') $('sound-toggle').click();
  else if (e.key === 'w') $('map-toggle').click();
  else if (e.key === 't') $('crt-toggle').click();
  else if (e.key === 'Escape') openPopover(null);
});
window.addEventListener('hashchange', applyRoute);

/** Test/debug hook used by the Playwright suite. */
declare global {
  interface Window {
    __kq: {
      scenes: string[];
      current(): {
        id: string;
        variant: string;
        done: boolean;
        paused: boolean;
        awaitingRasterize: boolean;
        position: number;
        opCount: number;
        hash: string;
        priorityHash: string;
        showingPriority: boolean;
        finalHash: string;
        dynamic: boolean;
        score: number;
        flags: string[];
        inventory: string[];
        egoView: string;
        npcs: string[];
        hasMusic: boolean;
        soundEnabled: boolean;
        audioMode: AudioHardwareMode;
        blameMode: boolean;
        blamedLine: number;
        worldMapOpen: boolean;
        worldGraphRooms: number;
      };
    };
  }
}
window.__kq = {
  scenes: LISTED.map((i) => SCENES[i].id),
  current: () => ({
    id: SCENES[state.index].id,
    variant: state.result?.variant ?? '',
    done: stage.done,
    paused: stage.paused,
    awaitingRasterize: state.awaitingRasterize,
    position: stage.position,
    opCount: state.ops.length,
    hash: stage.framebuffer.hash(),
    priorityHash: stage.priorityFramebuffer.hash(),
    showingPriority: stage.showPriority,
    finalHash: state.finalHash,
    dynamic: state.result?.dynamic ?? false,
    score: state.game.score,
    flags: [...state.game.flags],
    inventory: [...state.game.inventory.keys()],
    egoView: activeEgoView(),
    npcs: state.npcs.map((n) => n.id),
    hasMusic: !!state.music,
    soundEnabled: synth.enabled,
    audioMode: synth.mode,
    blameMode: state.blame,
    blamedLine: state.blamedLine,
    worldMapOpen: state.worldMapOpen,
    worldGraphRooms: state.worldGraph?.totalRooms ?? 0,
  }),
};

buildGallery();
applyRoute();
$('boot-status').remove();
$('app').removeAttribute('aria-busy');
document.body.classList.remove('booting');
// first visit: the title screen, then on to the stage, painting its scene afresh now it's in view
if (!welcomeSeen()) {
  openWelcome(() => {
    $('stage').focus({ preventScroll: true });
    restart();
  });
}
