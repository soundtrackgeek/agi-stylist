import type { Hotspot } from './animate.ts';
import { compositeEgo, effectiveScenePriority, EGO_WIDTH, type EgoDir, type EgoState } from './ego.ts';
import { Framebuffer, PIC_HEIGHT, PIC_WIDTH } from './framebuffer.ts';
import { EGA_PALETTE, priorityForY, type RgbPalette } from './palette.ts';
import { compositeSpriteCel, getViewCel, resolveView, type SpriteView } from './view.ts';

export interface RoomExit {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  target: string;
  spawnX: number;
  spawnY: number;
  dir?: EgoDir;
  requires?: string;
  blocked?: string;
}

export interface RoomItem {
  id: string;
  x: number;
  y: number;
  name: string;
  description: string;
  takeMessage: string;
  color: number;
  points: number;
  requires?: string;
}

export interface RoomAction {
  verb: string;
  target: string;
  message: string;
  requires?: string;
  missing?: string;
  gives?: string;
  givesName?: string;
  sets?: string;
  points: number;
}

export interface RoomNpc {
  id: string;
  view: string;
  x: number;
  y: number;
  name: string;
  description: string;
  dialogue: string;
  afterDialogue?: string;
  afterFlag?: string;
  patrolX?: number;
  patrolY?: number;
  dir?: EgoDir;
  requires?: string;
  sets?: string;
  gives?: string;
  givesName?: string;
  points: number;
}

export interface RoomData {
  title: string;
  hotspots: readonly Hotspot[];
  exits: readonly RoomExit[];
  items: readonly RoomItem[];
  actions: readonly RoomAction[];
  npcs?: readonly RoomNpc[];
}

export interface GameState {
  /** item id → display name */
  inventory: Map<string, string>;
  flags: Set<string>;
  scored: Set<string>;
  score: number;
}

export function createGameState(): GameState {
  return {
    inventory: new Map(),
    flags: new Set(),
    scored: new Set(),
    score: 0,
  };
}

export function serializeGameState(game: GameState): string {
  return JSON.stringify({
    inventory: [...game.inventory.entries()],
    flags: [...game.flags],
    scored: [...game.scored],
    score: game.score,
  });
}

export function deserializeGameState(raw: string | null | undefined): GameState {
  const game = createGameState();
  if (!raw) return game;
  try {
    const data = JSON.parse(raw) as unknown;
    if (!data || typeof data !== 'object') return game;
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj.inventory)) {
      for (const entry of obj.inventory) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
          game.inventory.set(entry[0], entry[1]);
        }
      }
    }
    if (Array.isArray(obj.flags)) {
      for (const f of obj.flags) if (typeof f === 'string') game.flags.add(f);
    }
    if (Array.isArray(obj.scored)) {
      for (const s of obj.scored) if (typeof s === 'string') game.scored.add(s);
    }
    if (typeof obj.score === 'number' && Number.isFinite(obj.score)) {
      game.score = Math.max(0, Math.round(obj.score));
    }
  } catch {
    return createGameState();
  }
  return game;
}

export function hasRequirement(game: GameState, req: string): boolean {
  return game.inventory.has(req) || game.flags.has(req);
}

export function visibleItems(items: readonly RoomItem[], game: GameState): RoomItem[] {
  return items.filter((it) => {
    if (game.inventory.has(it.id) || game.flags.has(`taken:${it.id}`)) return false;
    if (it.requires && !hasRequirement(game, it.requires)) return false;
    return true;
  });
}

export function visibleNpcs(npcs: readonly RoomNpc[], game: GameState): RoomNpc[] {
  return npcs.filter((n) => !n.requires || hasRequirement(game, n.requires));
}

export interface NpcPose {
  x: number;
  y: number;
  dir: EgoDir;
  frame: number;
}

/** Compute an NPC's deterministic position, facing direction, and animation frame at `tick`. */
export function npcPoseAt(npc: RoomNpc, tick: number): NpcPose {
  const x2 = npc.patrolX ?? npc.x;
  const y2 = npc.patrolY ?? npc.y;
  const dx = x2 - npc.x;
  const dy = y2 - npc.y;
  const dist = Math.round(Math.hypot(dx, dy));
  if (dist < 2) {
    return {
      x: npc.x,
      y: npc.y,
      dir: npc.dir ?? 'down',
      frame: Math.floor(tick / 4),
    };
  }
  const pause = 8;
  const leg = dist;
  const cycle = 2 * (leg + pause);
  const phase = ((tick + (npc.x * 3 + npc.y * 5)) % cycle + cycle) % cycle;
  let t: number;
  let moving = false;
  let forward = true;
  if (phase < leg) {
    t = phase / leg;
    moving = true;
    forward = true;
  } else if (phase < leg + pause) {
    t = 1;
    forward = true;
  } else if (phase < 2 * leg + pause) {
    t = 1 - (phase - leg - pause) / leg;
    moving = true;
    forward = false;
  } else {
    t = 0;
    forward = false;
  }
  const sx = forward ? dx : -dx;
  const sy = forward ? dy : -dy;
  let dir: EgoDir = npc.dir ?? 'down';
  if (Math.abs(sx) >= Math.abs(sy) && sx !== 0) dir = sx > 0 ? 'right' : 'left';
  else if (sy !== 0) dir = sy > 0 ? 'down' : 'up';
  return {
    x: Math.round(npc.x + dx * t),
    y: Math.round(npc.y + dy * t),
    dir,
    frame: moving ? Math.floor(phase / 2) : 0,
  };
}

/** Hit-test an AGI pixel `(px, py)` against visible NPCs at `tick`. */
export function findNpcAt(
  npcs: readonly RoomNpc[],
  game: GameState,
  tick: number,
  px: number,
  py: number,
  customViews?: ReadonlyMap<string, SpriteView>,
): RoomNpc | undefined {
  const active = visibleNpcs(npcs, game);
  // Check front-most (highest foot y) first
  const sorted = active
    .map((npc) => ({ npc, pose: npcPoseAt(npc, tick) }))
    .sort((a, b) => b.pose.y - a.pose.y);
  for (const { npc, pose } of sorted) {
    const view = resolveView(npc.view, customViews);
    const cel = getViewCel(view, pose.dir, pose.frame);
    const leftX = pose.x - Math.floor(cel.width / 2);
    const topY = pose.y - cel.height + 1;
    if (px >= leftX - 1 && px <= leftX + cel.width && py >= topY - 1 && py <= pose.y + 1) {
      return npc;
    }
  }
  return undefined;
}

/** Find the closest visible NPC within `maxDist` pixels of Ego. */
export function findNpcNearEgo(
  npcs: readonly RoomNpc[],
  game: GameState,
  tick: number,
  ego: Pick<EgoState, 'x' | 'y'>,
  maxDist = 34,
): RoomNpc | undefined {
  const cx = ego.x + Math.floor(EGO_WIDTH / 2);
  let best: RoomNpc | undefined;
  let bestDist = maxDist;
  for (const npc of visibleNpcs(npcs, game)) {
    const pose = npcPoseAt(npc, tick);
    const d = Math.hypot(cx - pose.x, ego.y - pose.y);
    if (d <= bestDist) {
      bestDist = d;
      best = npc;
    }
  }
  return best;
}

/** Trigger dialogue and optional quest rewards (`sets`, `gives`, `points`) for an NPC. */
export function talkToNpc(npc: RoomNpc, game: GameState): ParserResult {
  const useAfter = !!(npc.afterDialogue && npc.afterFlag && hasRequirement(game, npc.afterFlag));
  let stateChanged = false;
  if (npc.sets && !game.flags.has(npc.sets)) {
    game.flags.add(npc.sets);
    stateChanged = true;
  }
  if (npc.gives && !game.inventory.has(npc.gives)) {
    game.inventory.set(npc.gives, npc.givesName ?? titleCaseId(npc.gives));
    stateChanged = true;
  }
  const scored = awardPoints(game, `npc:${npc.id}`, npc.points);
  if (scored > 0) stateChanged = true;
  const ptsText = scored ? ` (+${scored} pts!)` : '';
  const body = useAfter ? npc.afterDialogue! : npc.dialogue;
  return {
    title: npc.name,
    message: `${body}${ptsText}`,
    scored: scored || undefined,
    stateChanged: stateChanged || undefined,
  };
}

/**
 * Depth-sort and composite all visible NPCs together with Ego (when active), obeying authentic
 * Sierra AGI priority occlusion against `priorityFb` and actor-to-actor foot-Y sorting.
 */
export function compositeActors(
  rgba: { [index: number]: number },
  priorityFb: Framebuffer,
  opts: {
    ego: EgoState | null;
    npcs: readonly RoomNpc[];
    game: GameState;
    tick: number;
    priorityView?: boolean;
    palette?: RgbPalette;
    customViews?: ReadonlyMap<string, SpriteView>;
  },
): void {
  type DrawEntry =
    | { kind: 'ego'; y: number; ego: EgoState }
    | { kind: 'npc'; y: number; npc: RoomNpc; pose: NpcPose };
  const list: DrawEntry[] = [];
  for (const npc of visibleNpcs(opts.npcs, opts.game)) {
    const pose = npcPoseAt(npc, opts.tick);
    list.push({ kind: 'npc', y: pose.y, npc, pose });
  }
  if (opts.ego) {
    list.push({ kind: 'ego', y: opts.ego.y, ego: opts.ego });
  }
  // Draw back-to-front so actors further down the screen naturally overlap actors behind them
  list.sort((a, b) => a.y - b.y);
  for (const entry of list) {
    if (entry.kind === 'ego') {
      compositeEgo(rgba, priorityFb, entry.ego, opts.priorityView ?? false, opts.palette ?? EGA_PALETTE, opts.customViews);
    } else {
      const view = resolveView(entry.npc.view, opts.customViews);
      const cel = getViewCel(view, entry.pose.dir, entry.pose.frame);
      const leftX = entry.pose.x - Math.floor(cel.width / 2);
      compositeSpriteCel(rgba, priorityFb, cel, leftX, entry.pose.y, priorityForY(entry.pose.y), {
        priorityView: opts.priorityView ?? false,
        palette: opts.palette ?? EGA_PALETTE,
        effectivePriorityFn: effectiveScenePriority,
      });
    }
  }
}

export type ExitCheck =
  | { kind: 'transition'; exit: RoomExit }
  | { kind: 'blocked'; message: string }
  | null;

/** Check whether Ego's foot baseline centre has stepped onto a room exit zone. */
export function checkExit(exits: readonly RoomExit[], ego: Pick<EgoState, 'x' | 'y'>, game: GameState): ExitCheck {
  const cx = ego.x + Math.floor(EGO_WIDTH / 2);
  const cy = ego.y;
  for (const ex of exits) {
    if (cx >= ex.x1 && cx <= ex.x2 && cy >= ex.y1 && cy <= ex.y2) {
      if (ex.requires && !hasRequirement(game, ex.requires)) {
        return { kind: 'blocked', message: ex.blocked ?? 'The way ahead is blocked.' };
      }
      return { kind: 'transition', exit: ex };
    }
  }
  return null;
}

/** Composite uncollected room items as sparkling EGA pickups, obeying AGI priority occlusion. */
export function compositeItems(
  rgba: { [index: number]: number },
  priorityFb: Framebuffer,
  items: readonly RoomItem[],
  game: GameState,
  tick: number,
  palette: RgbPalette = EGA_PALETTE,
): void {
  const active = visibleItems(items, game);
  for (let idx = 0; idx < active.length; idx++) {
    const it = active[idx];
    const pri = priorityForY(it.y);
    const glint = ((tick + idx * 3) % 6) === 0;
    const pts: Array<[number, number, number]> = [
      [it.x - 1, it.y, 0],
      [it.x + 2, it.y, 0],
      [it.x, it.y - 2, 0],
      [it.x + 1, it.y - 2, 0],
      [it.x, it.y + 1, 0],
      [it.x + 1, it.y + 1, 0],
      [it.x, it.y, it.color],
      [it.x + 1, it.y, it.color],
      [it.x, it.y - 1, glint ? 15 : it.color],
      [it.x + 1, it.y - 1, it.color],
    ];
    if (glint) {
      pts.push([it.x, it.y - 3, 15], [it.x - 1, it.y - 1, 15], [it.x + 2, it.y - 1, 15]);
    }
    for (const [px, py, cIdx] of pts) {
      if (px < 0 || py < 0 || px >= PIC_WIDTH || py >= PIC_HEIGHT) continue;
      if (effectiveScenePriority(priorityFb, px, py) > pri) continue;
      const [r, g, b] = palette[cIdx & 15];
      const off = (py * PIC_WIDTH + px) * 4;
      rgba[off] = r;
      rgba[off + 1] = g;
      rgba[off + 2] = b;
      rgba[off + 3] = 255;
    }
  }
}

export interface ParserResult {
  title: string;
  message: string;
  scored?: number;
  reset?: boolean;
  /** True when the command modified flags, inventory, or reset the game state. */
  stateChanged?: boolean;
}

const VERB_GROUPS: Record<string, string[]> = {
  look: ['look', 'l', 'examine', 'inspect', 'x', 'check', 'view'],
  take: ['take', 'get', 'grab', 'pick', 'pickup', 'collect'],
  open: ['open', 'unlock', 'use', 'turn', 'lift', 'raise', 'insert', 'swipe', 'put', 'activate'],
  push: ['push', 'press', 'pull', 'flip', 'toggle'],
  talk: ['talk', 'speak', 'ask', 'greet'],
  read: ['read'],
  inventory: ['inventory', 'inv', 'i', 'items', 'bag'],
  help: ['help', '?', 'verbs', 'commands'],
  reset: ['reset', 'restart'],
};

function canonicalVerb(word: string): string {
  for (const [canon, list] of Object.entries(VERB_GROUPS)) {
    if (list.includes(word)) return canon;
  }
  return word;
}

function matchesName(nounPhrase: string, target: string): boolean {
  const n = nounPhrase.toLowerCase();
  const t = target.toLowerCase();
  if (!n || !t) return false;
  if (n.includes(t) || t.includes(n)) return true;
  const words = n.split(/\s+/).filter((w) => w.length >= 3 && !['the', 'at', 'on', 'in', 'to', 'with', 'from'].includes(w));
  return words.some((w) => t.includes(w));
}

function awardPoints(game: GameState, key: string, points: number): number {
  if (points <= 0 || game.scored.has(key)) return 0;
  game.scored.add(key);
  game.score += points;
  return points;
}

function titleCaseId(id: string): string {
  return id
    .split(/[-_]+/)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
    .join(' ');
}

/**
 * Evaluate a classic Sierra AGI text-parser command (e.g. "look oak", "take key",
 * "open chest", "unlock gate", "inv") against the current room and game state.
 */
export function runParserCommand(rawInput: string, room: RoomData, game: GameState, ego?: Pick<EgoState, 'x' | 'y'>): ParserResult {
  const clean = rawInput.trim().toLowerCase().replace(/[^\w\s?]/g, ' ').replace(/\s+/g, ' ');
  if (!clean) return { title: room.title, message: 'Type a command such as "look", "take key", "open chest", or "help".' };

  const tokens = clean.split(' ');
  const rawVerb = tokens[0];
  const verb = canonicalVerb(rawVerb);
  let rest = tokens.slice(1).join(' ');
  // Handle two-word idioms like "pick up key" or "look at oak"
  rest = rest.replace(/^(up|at|the|a|an)\s+/g, '').trim();

  if (verb === 'help') {
    return {
      title: 'Sierra Parser Commands',
      message: 'Try: LOOK [object], TALK [npc], TAKE <item>, OPEN/UNLOCK <object>, USE <item> ON <object>, INV, or RESET. Walk with Arrows/WASD or click.',
    };
  }

  if (verb === 'reset') {
    return {
      title: 'Adventure Reset',
      message: 'Your inventory, flags, and score have been reset to zero.',
      reset: true,
      stateChanged: true,
    };
  }

  if (verb === 'inventory') {
    const names = [...game.inventory.values()];
    const list = names.length ? names.join(', ') : 'nothing at all';
    return {
      title: `Inventory · Score ${game.score}`,
      message: `You are carrying: ${list}.`,
    };
  }

  const visItems = visibleItems(room.items, game);
  const visNpcs = visibleNpcs(room.npcs ?? [], game);

  if (verb === 'look') {
    if (!rest || rest === 'around' || rest === 'room') {
      const things = [...new Set([...room.hotspots.map((h) => h.name), ...visNpcs.map((n) => n.name), ...visItems.map((i) => i.name)])];
      const suffix = things.length ? ` You notice: ${things.join(', ')}.` : '';
      return { title: room.title, message: `You are in ${room.title}.${suffix}` };
    }
    const npc = visNpcs.find((n) => matchesName(rest, n.name) || matchesName(rest, n.id) || matchesName(rest, n.view));
    if (npc) return { title: npc.name, message: npc.description };
    const item = visItems.find((i) => matchesName(rest, i.name) || matchesName(rest, i.id));
    if (item) return { title: item.name, message: item.description };
    for (const [id, name] of game.inventory) {
      if (matchesName(rest, name) || matchesName(rest, id)) {
        return { title: name, message: `You are carrying the ${name}.` };
      }
    }
    const hs = room.hotspots.find((h) => matchesName(rest, h.name));
    if (hs) return { title: hs.name, message: hs.description };
    return { title: 'Look', message: `You see no "${rest}" here.` };
  }

  if (verb === 'talk') {
    const target = rest.replace(/^(?:to|with|at|the|a|an)\s+/g, '').trim();
    if (!target) {
      if (visNpcs.length === 1) return talkToNpc(visNpcs[0], game);
      if (ego) {
        const near = findNpcNearEgo(visNpcs, game, 0, ego, 48);
        if (near) return talkToNpc(near, game);
      }
      if (visNpcs.length === 0) return { title: 'Talk', message: 'There is no one here to talk to.' };
      return { title: 'Talk', message: `Talk to whom? (${visNpcs.map((n) => n.name).join(', ')})` };
    }
    const npc = visNpcs.find((n) => matchesName(target, n.name) || matchesName(target, n.id) || matchesName(target, n.view));
    if (!npc) return { title: 'Talk', message: `You see no "${target}" here to talk to.` };
    return talkToNpc(npc, game);
  }

  if (verb === 'take') {
    if (!rest) return { title: 'Take', message: 'Take what?' };
    const item = visItems.find((i) => matchesName(rest, i.name) || matchesName(rest, i.id));
    if (!item) {
      if ([...game.inventory.values()].some((n) => matchesName(rest, n))) {
        return { title: 'Take', message: 'You already have that!' };
      }
      return { title: 'Take', message: `You can't take "${rest}" here.` };
    }
    if (ego) {
      const cx = ego.x + Math.floor(EGO_WIDTH / 2);
      const dist = Math.hypot(cx - item.x, ego.y - item.y);
      if (dist > 44) {
        return { title: item.name, message: `Move a little closer to the ${item.name} first.` };
      }
    }
    game.inventory.set(item.id, item.name);
    game.flags.add(`taken:${item.id}`);
    const scored = awardPoints(game, `item:${item.id}`, item.points);
    const ptsText = scored ? ` (+${scored} pts!)` : '';
    return { title: item.name, message: `${item.takeMessage}${ptsText}`, scored, stateChanged: true };
  }

  // Parse two-object idioms like "use brass key on chest" or "insert keycard in console"
  const twoObj = /^(.+?)\s+(?:on|with|in|into)\s+(.+)$/.exec(rest);
  const stripArticles = (s: string) => s.replace(/^(?:the|a|an)\s+/g, '').trim();
  const explicitItem = twoObj ? stripArticles(twoObj[1]) : undefined;
  const targetPhrase = twoObj ? stripArticles(twoObj[2]) : rest;

  if (explicitItem) {
    const carriedMatches = [...game.inventory.entries()].filter(
      ([id, name]) => matchesName(explicitItem, name) || matchesName(explicitItem, id),
    );
    if (carriedMatches.length === 0) {
      return { title: room.title, message: `You aren't carrying any "${explicitItem}".` };
    }
    for (const act of room.actions) {
      const actCanon = canonicalVerb(act.verb.toLowerCase());
      const verbMatch = verb === actCanon || rawVerb === act.verb.toLowerCase() || verb === 'open';
      if (!verbMatch) continue;
      if (!targetPhrase || !matchesName(targetPhrase, act.target)) continue;
      if (act.sets && game.flags.has(act.sets)) {
        return { title: room.title, message: 'You already did that.' };
      }
      if (act.requires && !carriedMatches.some(([id]) => id === act.requires)) {
        return { title: room.title, message: `Using the ${carriedMatches[0][1]} on the ${act.target} doesn't seem to work.` };
      }
      if (act.sets) game.flags.add(act.sets);
      if (act.gives) game.inventory.set(act.gives, act.givesName ?? titleCaseId(act.gives));
      const scored = awardPoints(game, `action:${act.verb}:${act.target}`, act.points);
      const ptsText = scored ? ` (+${scored} pts!)` : '';
      return { title: room.title, message: `${act.message}${ptsText}`, scored, stateChanged: true };
    }
    return { title: room.title, message: `Using the ${carriedMatches[0][1]} on "${targetPhrase}" has no effect.` };
  }

  // Match scene-declared puzzle actions
  for (const act of room.actions) {
    const actCanon = canonicalVerb(act.verb.toLowerCase());
    const verbMatch = verb === actCanon || rawVerb === act.verb.toLowerCase();
    if (!verbMatch) continue;
    if (!targetPhrase || !matchesName(targetPhrase, act.target)) continue;
    if (act.sets && game.flags.has(act.sets)) {
      return { title: room.title, message: 'You already did that.' };
    }
    if (act.requires && !hasRequirement(game, act.requires)) {
      return { title: room.title, message: act.missing ?? `You don't have what you need for that.` };
    }
    if (act.sets) game.flags.add(act.sets);
    if (act.gives) game.inventory.set(act.gives, act.givesName ?? titleCaseId(act.gives));
    const scored = awardPoints(game, `action:${act.verb}:${act.target}`, act.points);
    const ptsText = scored ? ` (+${scored} pts!)` : '';
    return { title: room.title, message: `${act.message}${ptsText}`, scored, stateChanged: true };
  }

  return { title: 'Parser', message: `You try to "${rawInput.trim()}", but nothing happens. (Type "help" for commands.)` };
}
