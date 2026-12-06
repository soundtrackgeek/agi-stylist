import { Framebuffer, PIC_HEIGHT, PIC_WIDTH } from './framebuffer.ts';
import { EGA_PALETTE, type RgbPalette } from './palette.ts';

export type ViewDir = 'right' | 'left' | 'down' | 'up';

/** Standard Sierra AGI v2 4-loop order: 0 = right, 1 = left, 2 = down, 3 = up. */
export const DIR_TO_LOOP: Record<ViewDir, number> = {
  right: 0,
  left: 1,
  down: 2,
  up: 3,
};

export interface SpriteCel {
  width: number;
  height: number;
  /** EGA palette index (0..15) treated as transparent when compositing or RLE-encoding. */
  transparent: number;
  /** Row-major EGA colour indices (0..15), length = width * height. */
  pixels: Uint8Array;
}

export interface SpriteLoop {
  cels: SpriteCel[];
}

export interface SpriteView {
  id: string;
  loops: SpriteLoop[];
  description?: string;
}

/**
 * ASCII art pixel legend for EGA sprites (`.` or space = transparent):
 * - Dark / standard EGA 0-7: K black, B blue, G green, C cyan, R red, M magenta, O brown, L lightgrey
 * - Bright EGA 8-15:         D darkgrey, b lightblue, g lightgreen, c lightcyan, r lightred, m lightmagenta, Y yellow, W white
 */
export const SPRITE_CHAR_COLOR: Record<string, number> = {
  K: 0,
  B: 1,
  G: 2,
  C: 3,
  R: 4,
  M: 5,
  O: 6,
  L: 7,
  D: 8,
  b: 9,
  g: 10,
  c: 11,
  r: 12,
  m: 13,
  Y: 14,
  W: 15,
};

/** Pick an unused EGA index (preferring 13/lightmagenta, then 15/white, etc.) as transparent key. */
function pickTransparentColor(used: ReadonlySet<number>, preferred?: number): number {
  if (preferred !== undefined && !used.has(preferred & 15)) return preferred & 15;
  for (const cand of [13, 5, 11, 3, 15, 0, 1, 2, 4, 6, 7, 8, 9, 10, 12, 14]) {
    if (!used.has(cand)) return cand;
  }
  return preferred !== undefined ? preferred & 15 : 13;
}

/** Parse an ASCII pixel-art grid into a `SpriteCel` with an automatically chosen safe transparent key. */
export function parseAsciiCel(rows: readonly string[], preferredTransparent?: number): SpriteCel {
  const height = rows.length;
  const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
  if (width === 0 || height === 0) {
    return { width: 1, height: 1, transparent: 0, pixels: new Uint8Array([0]) };
  }
  const used = new Set<number>();
  const raw = new Int16Array(width * height);
  raw.fill(-1);
  for (let y = 0; y < height; y++) {
    const line = rows[y];
    for (let x = 0; x < line.length; x++) {
      const ch = line[x];
      if (ch === '.' || ch === ' ') continue;
      const idx = SPRITE_CHAR_COLOR[ch];
      if (idx === undefined) continue;
      raw[y * width + x] = idx;
      used.add(idx);
    }
  }
  const transparent = pickTransparentColor(used, preferredTransparent);
  const pixels = new Uint8Array(width * height);
  for (let i = 0; i < raw.length; i++) {
    pixels[i] = raw[i] < 0 ? transparent : raw[i];
  }
  return { width, height, transparent, pixels };
}

/** Horizontally flip a `SpriteCel` (useful for deriving left/right loops). */
export function mirrorCelHorizontal(cel: SpriteCel): SpriteCel {
  const pixels = new Uint8Array(cel.width * cel.height);
  for (let y = 0; y < cel.height; y++) {
    for (let x = 0; x < cel.width; x++) {
      pixels[y * cel.width + (cel.width - 1 - x)] = cel.pixels[y * cel.width + x];
    }
  }
  return { width: cel.width, height: cel.height, transparent: cel.transparent, pixels };
}

/** Build a 4-loop `SpriteView` from directional ASCII frame sets (left mirrors right if omitted). */
export function createViewFromAscii(
  id: string,
  spec: {
    right: readonly (readonly string[])[];
    left?: readonly (readonly string[])[];
    down?: readonly (readonly string[])[];
    up?: readonly (readonly string[])[];
    description?: string;
  },
): SpriteView {
  const rightCels = spec.right.map((f) => parseAsciiCel(f));
  const leftCels = spec.left ? spec.left.map((f) => parseAsciiCel(f)) : rightCels.map(mirrorCelHorizontal);
  const downCels = spec.down ? spec.down.map((f) => parseAsciiCel(f)) : rightCels;
  const upCels = spec.up ? spec.up.map((f) => parseAsciiCel(f)) : downCels;
  return {
    id,
    description: spec.description,
    loops: [{ cels: rightCels }, { cels: leftCels }, { cels: downCels }, { cels: upCels }],
  };
}

/** Retrieve the active cel for a given direction and animation frame index. */
export function getViewCel(view: SpriteView, dir: ViewDir, frameIndex: number): SpriteCel {
  const loopIdx = DIR_TO_LOOP[dir];
  const loop = view.loops[loopIdx] ?? view.loops[0];
  if (!loop || loop.cels.length === 0) {
    return { width: 1, height: 1, transparent: 0, pixels: new Uint8Array([0]) };
  }
  const idx = ((frameIndex % loop.cels.length) + loop.cels.length) % loop.cels.length;
  return loop.cels[idx];
}

// ---------------------------------------------------------------------------
// Built-in Sierra AGI-inspired sprite archetypes (Ego costumes & NPCs)

const KNIGHT_VIEW = createViewFromAscii('knight', {
  description: 'Sir Graham-style adventurer in feathered cap and royal tunic',
  down: [
    [
      '....W...',
      '..KRRWK.',
      '.KRRRRK.',
      '.KrrrrK.',
      '.KrKrKK.',
      '..KrrK..',
      '.KBBBBK.',
      'KrBBBBK.',
      'KrBYYBK.',
      'K.BBBB.K',
      '..BBBB..',
      '..KBBK..',
      '..KbbK..',
      '..KbKb..',
      '..KbKb..',
      '..KbKb..',
      '..KOKO..',
      '..KOKO..',
      '..K.K...',
    ],
    [
      '....W...',
      '..KRRWK.',
      '.KRRRRK.',
      '.KrrrrK.',
      '.KrKrKK.',
      '..KrrK..',
      '.KBBBBK.',
      '.KBBBBrK',
      '.KBYYBrK',
      '.KBBBB.K',
      '..BBBB..',
      '..KBBK..',
      '..KbbK..',
      '.Kb..bK.',
      '.Kb..bK.',
      '.Kb..bK.',
      '.KO..OK.',
      '.KO..OK.',
      '.KK..KK.',
    ],
  ],
  up: [
    [
      '...W....',
      '..KWRRK.',
      '.KRRRRK.',
      '.KOOOOOK',
      '.KOOOOOK',
      '..KOOK..',
      '.KBBBBK.',
      'KrBBBBK.',
      'K.BBBBK.',
      '..BBBB..',
      '..BBBB..',
      '..KBBK..',
      '..KbbK..',
      '..KbKb..',
      '..KbKb..',
      '..KbKb..',
      '..KOKO..',
      '..KOKO..',
      '..K.K...',
    ],
    [
      '...W....',
      '..KWRRK.',
      '.KRRRRK.',
      '.KOOOOOK',
      '.KOOOOOK',
      '..KOOK..',
      '.KBBBBK.',
      '.KBBBBrK',
      '.KBBBB.K',
      '..BBBB..',
      '..BBBB..',
      '..KBBK..',
      '..KbbK..',
      '.Kb..bK.',
      '.Kb..bK.',
      '.Kb..bK.',
      '.KO..OK.',
      '.KO..OK.',
      '.KK..KK.',
    ],
  ],
  right: [
    [
      '..W.....',
      '.KWRRK..',
      '..KRRRK.',
      '..KrrrK.',
      '..KrKrK.',
      '..KrrK..',
      '..KBBK..',
      '..KBBBK.',
      '..KBYBK.',
      '..KBBBK.',
      '..KBBK..',
      '..KBBK..',
      '..KbbK..',
      '..KbbK..',
      '..KbKb..',
      '..Kb.bK.',
      '..KO.OK.',
      '..KO.OK.',
      '..KK.KK.',
    ],
    [
      '..W.....',
      '.KWRRK..',
      '..KRRRK.',
      '..KrrrK.',
      '..KrKrK.',
      '..KrrK..',
      '..KBBK..',
      '.KrBBBK.',
      '.K.BYBK.',
      '..KBBBK.',
      '..KBBK..',
      '..KBBK..',
      '..KbbK..',
      '.Kb..bK.',
      '.Kb..bK.',
      '.Kb...bK',
      '.KO...OK',
      '.KO...OK',
      '.KK...KK',
    ],
  ],
});

const ASTRONAUT_VIEW = createViewFromAscii('astronaut', {
  description: 'StarCon spacefarer in visor helmet and jumpsuit',
  down: [
    [
      '..KKKK..',
      '.KWWWWK.',
      'KWccccWK',
      'KWcWWcWK',
      'KWccccWK',
      '.KWWWWK.',
      '.KLLLLK.',
      'KLRRRRLK',
      'KYLLLLYK',
      'K.LccL.K',
      '..LLLL..',
      '..KLLK..',
      '..KDDK..',
      '..KDKD..',
      '..KDKD..',
      '..KDKD..',
      '..KRKR..',
      '..KDKD..',
      '..K.K...',
    ],
    [
      '..KKKK..',
      '.KWWWWK.',
      'KWccccWK',
      'KWcWWcWK',
      'KWccccWK',
      '.KWWWWK.',
      '.KLLLLK.',
      '.KLRRRLK',
      '.KLLLLYK',
      '.KLccL.K',
      '..LLLL..',
      '..KLLK..',
      '..KDDK..',
      '.KD..DK.',
      '.KD..DK.',
      '.KD..DK.',
      '.KR..RK.',
      '.KD..DK.',
      '.KK..KK.',
    ],
  ],
  up: [
    [
      '..KKKK..',
      '.KWWWWK.',
      'KWWWWWWK',
      'KWLLLLWK',
      'KWWWWWWK',
      '.KWWWWK.',
      '.KLLLLK.',
      'KLDccDLK',
      'KYDccDYK',
      'K.DDDD.K',
      '..LLLL..',
      '..KLLK..',
      '..KDDK..',
      '..KDKD..',
      '..KDKD..',
      '..KDKD..',
      '..KRKR..',
      '..KDKD..',
      '..K.K...',
    ],
    [
      '..KKKK..',
      '.KWWWWK.',
      'KWWWWWWK',
      'KWLLLLWK',
      'KWWWWWWK',
      '.KWWWWK.',
      '.KLLLLK.',
      '.KLDcDLK',
      '.KDccDYK',
      '.KDDDD.K',
      '..LLLL..',
      '..KLLK..',
      '..KDDK..',
      '.KD..DK.',
      '.KD..DK.',
      '.KD..DK.',
      '.KR..RK.',
      '.KD..DK.',
      '.KK..KK.',
    ],
  ],
  right: [
    [
      '..KKKK..',
      '.KWWWWK.',
      '.KWWcccK',
      '.KWWcWcK',
      '.KWWcccK',
      '..KWWWK.',
      '.KDDLLK.',
      '.KDRRLLK',
      '.KDLLLYK',
      '.KDLLLK.',
      '..KLLK..',
      '..KLLK..',
      '..KDDK..',
      '..KDDK..',
      '..KDKD..',
      '..KD.DK.',
      '..KR.RK.',
      '..KD.DK.',
      '..KK.KK.',
    ],
    [
      '..KKKK..',
      '.KWWWWK.',
      '.KWWcccK',
      '.KWWcWcK',
      '.KWWcccK',
      '..KWWWK.',
      '.KDDLLK.',
      'KYDRRLLK',
      'K.DLLLK.',
      '.KDLLLK.',
      '..KLLK..',
      '..KLLK..',
      '..KDDK..',
      '.KD..DK.',
      '.KD..DK.',
      '.KD...DK',
      '.KR...RK',
      '.KD...DK',
      '.KK...KK',
    ],
  ],
});

const WIZARD_VIEW = createViewFromAscii('wizard', {
  description: 'Bearded sage in starry hat and mystic robes',
  down: [
    [
      '...KK...',
      '..KBBK..',
      '..KBYK..',
      '.KBBBBK.',
      'KBBYBBBK',
      '.KrrrrK.',
      '.KrKrKK.',
      '.KWWWWK.',
      'KWMWWMWK',
      'KOMWWMYK',
      'KO.WW.OK',
      'KO.MM.OK',
      'KO.MM.OK',
      'KOMMMMOK',
      'KOMMMMOK',
      'KOmmmmOK',
      'KOMMMMOK',
      '.KMMMMK.',
      '.KK..KK.',
    ],
    [
      '...KK...',
      '..KBBK..',
      '..KBYK..',
      '.KBBBBK.',
      'KBBYBBBK',
      '.KrrrrK.',
      '.KrKrKK.',
      '.KWWWWK.',
      'KWMWWMWK',
      'KOMWWMYK',
      'KY.WW.OK',
      'KO.MM.OK',
      'KO.MM.OK',
      'KOMMMMOK',
      'KOMMMMOK',
      'KOmmmmOK',
      'KOMMMMOK',
      '.KMMMMK.',
      '..KK.KK.',
    ],
  ],
  up: [
    [
      '...KK...',
      '..KBBK..',
      '..KBYK..',
      '.KBBBBK.',
      'KBBBBBBK',
      '.KWWWWK.',
      '.KMMMMK.',
      'KMMMMMMK',
      'KMMMMMMK',
      'KMMMMMMK',
      '.KMMMMK.',
      '.KMMMMK.',
      '.KMMMMK.',
      '.KMMMMK.',
      '.KMMMMK.',
      '.KmmmmK.',
      '.KMMMMK.',
      '.KMMMMK.',
      '.KK..KK.',
    ],
    [
      '...KK...',
      '..KBBK..',
      '..KBYK..',
      '.KBBBBK.',
      'KBBBBBBK',
      '.KWWWWK.',
      '.KMMMMK.',
      'KMMMMMMK',
      'KMMMMMMK',
      'KMMMMMMK',
      '.KMMMMK.',
      '.KMMMMK.',
      '.KMMMMK.',
      '.KMMMMK.',
      '.KMMMMK.',
      '.KmmmmK.',
      '.KMMMMK.',
      '.KMMMMK.',
      '..KK.KK.',
    ],
  ],
  right: [
    [
      '..KK....',
      '..KBBK..',
      '..KBYK..',
      '.KBBBBK.',
      'KBBYBBBK',
      '..KrrrK.',
      '..KrKrK.',
      '..KWWWK.',
      '..KMMWK.',
      '..KMMWOK',
      '..KMM.YK',
      '..KMM.OK',
      '..KMM.OK',
      '.KMMMMOK',
      '.KMMMMOK',
      '.KmmmmOK',
      '.KMMMMOK',
      '.KMMMMK.',
      '..KK.KK.',
    ],
    [
      '..KK....',
      '..KBBK..',
      '..KBYK..',
      '.KBBBBK.',
      'KBBYBBBK',
      '..KrrrK.',
      '..KrKrK.',
      '..KWWWK.',
      '..KMMWK.',
      '..KMMWYK',
      '..KMM.OK',
      '..KMM.OK',
      '..KMM.OK',
      '.KMMMMOK',
      '.KMMMMOK',
      '.KmmmmOK',
      '.KMMMMOK',
      '.KMMMMK.',
      '.KK..KK.',
    ],
  ],
});

const GUARD_VIEW = createViewFromAscii('guard', {
  description: 'Armored castle sentry with spear and red crest',
  down: [
    [
      '...RR..L',
      '..KLLK.L',
      '.KLLLLKL',
      '.KLKKLKO',
      '.KLrrLKO',
      '..KLLK.O',
      '.KLLLLKO',
      'KLDRRDLK',
      'KLDRRDLK',
      'K.DRRD.O',
      '..LLLL.O',
      '..KLLK.O',
      '..KDDK.O',
      '..KDKD.O',
      '..KDKD.O',
      '..KDKD.O',
      '..KDKD.O',
      '..KDKD.O',
      '..K.K..O',
    ],
    [
      '...RR..L',
      '..KLLK.L',
      '.KLLLLKL',
      '.KLKKLKO',
      '.KLrrLKO',
      '..KLLK.O',
      '.KLLLLKO',
      'KLDRRDLK',
      'KLDRRDLK',
      'K.DRRD.O',
      '..LLLL.O',
      '..KLLK.O',
      '..KDDK.O',
      '.KD..DKO',
      '.KD..DKO',
      '.KD..DKO',
      '.KD..DKO',
      '.KD..DKO',
      '.KK..KKO',
    ],
  ],
  up: [
    [
      '...RR..L',
      '..KLLK.L',
      '.KLLLLKL',
      '.KLLLLKO',
      '.KDDDDKO',
      '..KLLK.O',
      '.KLLLLKO',
      'KLLLLLLK',
      'KLDRRDLK',
      'K.DDDD.O',
      '..LLLL.O',
      '..KLLK.O',
      '..KDDK.O',
      '..KDKD.O',
      '..KDKD.O',
      '..KDKD.O',
      '..KDKD.O',
      '..KDKD.O',
      '..K.K..O',
    ],
    [
      '...RR..L',
      '..KLLK.L',
      '.KLLLLKL',
      '.KLLLLKO',
      '.KDDDDKO',
      '..KLLK.O',
      '.KLLLLKO',
      'KLLLLLLK',
      'KLDRRDLK',
      'K.DDDD.O',
      '..LLLL.O',
      '..KLLK.O',
      '..KDDK.O',
      '.KD..DKO',
      '.KD..DKO',
      '.KD..DKO',
      '.KD..DKO',
      '.KD..DKO',
      '.KK..KKO',
    ],
  ],
  right: [
    [
      '..RR...L',
      '..KLLK.L',
      '.KLLLLKL',
      '.KLLKLKO',
      '.KLLrLKO',
      '..KLLK.O',
      '..KLLK.O',
      '..KLRK.O',
      '..KLRKKO',
      '..KLRK.O',
      '..KLLK.O',
      '..KDDK.O',
      '..KDDK.O',
      '..KDKD.O',
      '..KD.DKO',
      '..KD.DKO',
      '..KD.DKO',
      '..KD.DKO',
      '..KK.KKO',
    ],
    [
      '..RR...L',
      '..KLLK.L',
      '.KLLLLKL',
      '.KLLKLKO',
      '.KLLrLKO',
      '..KLLK.O',
      '..KLLK.O',
      '..KLRK.O',
      '..KLRKKO',
      '..KLRK.O',
      '..KLLK.O',
      '..KDDK.O',
      '.KD..DKO',
      '.KD..DKO',
      '.KD..DKO',
      '.KD..DKO',
      '.KD..DKO',
      '.KD..DKO',
      '.KK..KKO',
    ],
  ],
});

const DROID_VIEW = createViewFromAscii('droid', {
  description: 'StarCon astromech maintenance droid',
  down: [
    [
      '..KKKK..',
      '.KLLLLK.',
      'KLLccLLK',
      'KLLrLLLK',
      'KBBBBBBK',
      'KWWWWWWK',
      'KWBBBBWK',
      'KWBYBBWK',
      'KWWccWWK',
      'KWWWWWWK',
      'KDDKKDDK',
      'KDK..KDK',
      'KK....KK',
    ],
    [
      '..KKKK..',
      '.KLLLLK.',
      'KLLYYLLK',
      'KLLcLLLK',
      'KBBBBBBK',
      'KWWWWWWK',
      'KWBBBBWK',
      'KWBcBBWK',
      'KWWYYWWK',
      'KWWWWWWK',
      'KDDKKDDK',
      'KDK..KDK',
      '.KK..KK.',
    ],
  ],
  up: [
    [
      '..KKKK..',
      '.KLLLLK.',
      'KLLLLLLK',
      'KLDDDDLK',
      'KBBBBBBK',
      'KWWWWWWK',
      'KWDDDDWK',
      'KWBBBBWK',
      'KWWWWWWK',
      'KWWWWWWK',
      'KDDKKDDK',
      'KDK..KDK',
      'KK....KK',
    ],
    [
      '..KKKK..',
      '.KLLLLK.',
      'KLLLLLLK',
      'KLDDDDLK',
      'KBBBBBBK',
      'KWWWWWWK',
      'KWDDDDWK',
      'KWBBBBWK',
      'KWWWWWWK',
      'KWWWWWWK',
      'KDDKKDDK',
      'KDK..KDK',
      '.KK..KK.',
    ],
  ],
  right: [
    [
      '..KKKK..',
      '.KLLLLK.',
      'KLLLccLK',
      'KLLLrLLK',
      'KBBBBBBK',
      'KWWWWWWK',
      'KWBBBBWK',
      'KWWBYYWK',
      'KWWWWWWK',
      'KWWWWWWK',
      '.KDDDDK.',
      '.KD..DK.',
      '.KK..KK.',
    ],
    [
      '..KKKK..',
      '.KLLLLK.',
      'KLLLYYLK',
      'KLLLcLLK',
      'KBBBBBBK',
      'KWWWWWWK',
      'KWBBBBWK',
      'KWWBccWK',
      'KWWWWWWK',
      'KWWWWWWK',
      '.KDDDDK.',
      'KD....DK',
      'KK....KK',
    ],
  ],
});

const CAT_VIEW = createViewFromAscii('cat', {
  description: 'Small black-and-white castle cat',
  right: [
    [
      'K....K.K',
      'K...KKKK',
      '.K..KYKY',
      '.KKKKKKK',
      '..KWWKK.',
      '..KKKKK.',
      '..K.K.K.',
    ],
    [
      '.K...K.K',
      '.K..KKKK',
      '.K..KYKY',
      '.KKKKKKK',
      '..KWWKK.',
      '..KKKKK.',
      '.K..K..K',
    ],
  ],
  down: [
    [
      '.K...K..',
      '.KKKKK..',
      '.KYKYK..',
      '.KKWKK..',
      '.KWWWK..',
      '.KKKKK..',
      '.K...K..',
    ],
    [
      '.K...K..',
      '.KKKKK..',
      '.KYKYK..',
      '.KKWKK..',
      '.KWWWK..',
      '.KKKKK..',
      '..K.K...',
    ],
  ],
});

export const BUILTIN_VIEWS: Readonly<Record<string, SpriteView>> = {
  knight: KNIGHT_VIEW,
  astronaut: ASTRONAUT_VIEW,
  wizard: WIZARD_VIEW,
  guard: GUARD_VIEW,
  droid: DROID_VIEW,
  cat: CAT_VIEW,
};

export const BUILTIN_VIEW_IDS = Object.keys(BUILTIN_VIEWS) as readonly string[];

export function resolveView(id: string | undefined, customViews?: ReadonlyMap<string, SpriteView>): SpriteView {
  if (id) {
    const custom = customViews?.get(id);
    if (custom) return custom;
    const builtin = BUILTIN_VIEWS[id];
    if (builtin) return builtin;
  }
  return BUILTIN_VIEWS.knight;
}

// ---------------------------------------------------------------------------
// Sprite compositing with authentic Sierra AGI priority occlusion

export function compositeSpriteCel(
  rgba: { [index: number]: number },
  priorityFb: Framebuffer,
  cel: SpriteCel,
  leftX: number,
  footY: number,
  spritePriority: number,
  opts: {
    priorityView?: boolean;
    wading?: boolean;
    palette?: RgbPalette;
    effectivePriorityFn: (fb: Framebuffer, px: number, py: number) => number;
  },
): void {
  const palette = opts.priorityView ? EGA_PALETTE : (opts.palette ?? EGA_PALETTE);
  const topY = footY - cel.height + 1;
  const wadeCut = Math.max(0, cel.height - 4);

  for (let row = 0; row < cel.height; row++) {
    const py = topY + row;
    if (py < 0 || py >= PIC_HEIGHT) continue;
    if (!opts.priorityView && opts.wading && row >= wadeCut) continue;

    for (let col = 0; col < cel.width; col++) {
      const cIdx = cel.pixels[row * cel.width + col];
      if (cIdx === cel.transparent) continue;
      const px = leftX + col;
      if (px < 0 || px >= PIC_WIDTH) continue;

      if (opts.effectivePriorityFn(priorityFb, px, py) > spritePriority) continue;

      const drawIdx = opts.priorityView ? (row >= cel.height - 2 ? 15 : spritePriority) : cIdx;
      const [r, g, b] = palette[drawIdx & 15];
      const off = (py * PIC_WIDTH + px) * 4;
      rgba[off] = r;
      rgba[off + 1] = g;
      rgba[off + 2] = b;
      rgba[off + 3] = 255;
    }
  }
}

// ---------------------------------------------------------------------------
// Sierra AGI v2 VIEW binary encoder & decoder (loadable in AGI Studio / WinAGI / ScummVM)

function encodeCelRle(cel: SpriteCel): Uint8Array {
  const out: number[] = [cel.width & 0xff, cel.height & 0xff, cel.transparent & 0x0f];
  for (let y = 0; y < cel.height; y++) {
    let x = 0;
    const rowOff = y * cel.width;
    // Trim trailing transparent pixels for authentic AGI cel compactness
    let rowEnd = cel.width;
    while (rowEnd > 0 && cel.pixels[rowOff + rowEnd - 1] === cel.transparent) rowEnd--;
    while (x < rowEnd) {
      const color = cel.pixels[rowOff + x] & 0x0f;
      let run = 1;
      while (x + run < rowEnd && run < 15 && (cel.pixels[rowOff + x + run] & 0x0f) === color) {
        run++;
      }
      out.push((color << 4) | run);
      x += run;
    }
    out.push(0x00); // end of row
  }
  return Uint8Array.from(out);
}

/**
 * Encode a `SpriteView` into a genuine Sierra AGI v2 VIEW binary resource.
 * Format: 5-byte header + loop offset table + per-loop cel offset tables + RLE cel data + optional description.
 */
export function encodeAgiView(view: SpriteView): Uint8Array {
  const numLoops = Math.min(255, view.loops.length);
  const loopBlobs: Uint8Array[] = [];

  for (let l = 0; l < numLoops; l++) {
    const cels = view.loops[l].cels;
    const numCels = Math.min(255, cels.length);
    const celBlobs = cels.slice(0, numCels).map(encodeCelRle);
    const headerLen = 1 + numCels * 2;
    let total = headerLen;
    for (const b of celBlobs) total += b.length;

    const loopBuf = new Uint8Array(total);
    loopBuf[0] = numCels;
    let cursor = headerLen;
    for (let c = 0; c < numCels; c++) {
      loopBuf[1 + c * 2] = cursor & 0xff;
      loopBuf[2 + c * 2] = (cursor >> 8) & 0xff;
      loopBuf.set(celBlobs[c], cursor);
      cursor += celBlobs[c].length;
    }
    loopBlobs.push(loopBuf);
  }

  const descBytes = view.description
    ? Uint8Array.from([...new TextEncoder().encode(view.description), 0])
    : new Uint8Array(0);

  const viewHeaderLen = 5 + numLoops * 2;
  let totalSize = viewHeaderLen;
  for (const b of loopBlobs) totalSize += b.length;
  const descOffset = descBytes.length > 0 ? totalSize : 0;
  totalSize += descBytes.length;

  const out = new Uint8Array(totalSize);
  out[0] = 0x00; // AGI v2 header bytes (reserved/flags)
  out[1] = 0x01;
  out[2] = numLoops;
  out[3] = descOffset & 0xff;
  out[4] = (descOffset >> 8) & 0xff;

  let cursor = viewHeaderLen;
  for (let l = 0; l < numLoops; l++) {
    out[5 + l * 2] = cursor & 0xff;
    out[6 + l * 2] = (cursor >> 8) & 0xff;
    out.set(loopBlobs[l], cursor);
    cursor += loopBlobs[l].length;
  }
  if (descBytes.length > 0) out.set(descBytes, descOffset);
  return out;
}

/** Decode a Sierra AGI v2 VIEW binary resource back into a `SpriteView`. */
export function decodeAgiView(bytes: Uint8Array, id = 'imported'): SpriteView {
  if (bytes.length < 5) throw new Error('AGI VIEW binary too short');
  const numLoops = bytes[2];
  const descOffset = bytes[3] | (bytes[4] << 8);
  let description: string | undefined;
  if (descOffset > 0 && descOffset < bytes.length) {
    let end = descOffset;
    while (end < bytes.length && bytes[end] !== 0) end++;
    description = new TextDecoder().decode(bytes.subarray(descOffset, end));
  }

  const loops: SpriteLoop[] = [];
  for (let l = 0; l < numLoops; l++) {
    const loopOff = bytes[5 + l * 2] | (bytes[6 + l * 2] << 8);
    if (loopOff >= bytes.length) throw new Error(`AGI VIEW loop ${l} offset out of bounds`);
    const numCels = bytes[loopOff];
    const cels: SpriteCel[] = [];
    for (let c = 0; c < numCels; c++) {
      const relCelOff = bytes[loopOff + 1 + c * 2] | (bytes[loopOff + 2 + c * 2] << 8);
      const celOff = loopOff + relCelOff;
      if (celOff + 3 > bytes.length) throw new Error(`AGI VIEW cel (${l},${c}) offset out of bounds`);
      const width = bytes[celOff];
      const height = bytes[celOff + 1];
      const transMirror = bytes[celOff + 2];
      const transparent = transMirror & 0x0f;
      const mirrorFlag = (transMirror & 0x80) !== 0;
      const mirrorLoop = (transMirror >> 4) & 0x07;
      const shouldMirror = mirrorFlag && mirrorLoop !== l;

      const pixels = new Uint8Array(width * height);
      pixels.fill(transparent);
      let pos = celOff + 3;
      for (let y = 0; y < height && pos < bytes.length; y++) {
        let x = 0;
        while (pos < bytes.length) {
          const b = bytes[pos++];
          if (b === 0) break;
          const color = (b >> 4) & 0x0f;
          const run = b & 0x0f;
          for (let r = 0; r < run && x < width; r++, x++) {
            pixels[y * width + x] = color;
          }
        }
      }
      const cel: SpriteCel = { width, height, transparent, pixels };
      cels.push(shouldMirror ? mirrorCelHorizontal(cel) : cel);
    }
    loops.push({ cels });
  }
  return { id, loops, description };
}
