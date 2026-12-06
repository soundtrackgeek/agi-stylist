import type { Hotspot } from './animate.ts';
import { effectiveScenePriority, EGO_WIDTH, type EgoDir, type EgoState } from './ego.ts';
import { Framebuffer, PIC_HEIGHT, PIC_WIDTH } from './framebuffer.ts';
import { EGA_PALETTE, priorityForY, type RgbPalette } from './palette.ts';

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

export interface RoomData {
  title: string;
  hotspots: readonly Hotspot[];
  exits: readonly RoomExit[];
  items: readonly RoomItem[];
  actions: readonly RoomAction[];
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
      message: 'Try: LOOK [object], TAKE <item>, OPEN/UNLOCK <object>, USE <item> ON <object>, INV, or RESET. Walk with Arrows/WASD or click the scene.',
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

  if (verb === 'look') {
    if (!rest || rest === 'around' || rest === 'room') {
      const things = [...new Set([...room.hotspots.map((h) => h.name), ...visItems.map((i) => i.name)])];
      const suffix = things.length ? ` You notice: ${things.join(', ')}.` : '';
      return { title: room.title, message: `You are in ${room.title}.${suffix}` };
    }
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
