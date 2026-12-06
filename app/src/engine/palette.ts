export type RgbPalette = ReadonlyArray<readonly [number, number, number]>;

/** The 16-colour EGA palette used by AGI, as 8-bit RGB triples. */
export const EGA_PALETTE: RgbPalette = [
  [0x00, 0x00, 0x00], // 0  black
  [0x00, 0x00, 0xaa], // 1  blue
  [0x00, 0xaa, 0x00], // 2  green
  [0x00, 0xaa, 0xaa], // 3  cyan
  [0xaa, 0x00, 0x00], // 4  red
  [0xaa, 0x00, 0xaa], // 5  magenta
  [0xaa, 0x55, 0x00], // 6  brown
  [0xaa, 0xaa, 0xaa], // 7  lightgrey
  [0x55, 0x55, 0x55], // 8  darkgrey
  [0x55, 0x55, 0xff], // 9  lightblue
  [0x55, 0xff, 0x55], // 10 lightgreen
  [0x55, 0xff, 0xff], // 11 lightcyan
  [0xff, 0x55, 0x55], // 12 lightred
  [0xff, 0x55, 0xff], // 13 lightmagenta
  [0xff, 0xff, 0x55], // 14 yellow
  [0xff, 0xff, 0xff], // 15 white
];

export type PaletteId = 'ega' | 'cga' | 'c64' | 'apple2' | 'green' | 'amber';

export interface DisplayPalette {
  id: PaletteId;
  label: string;
  colors: RgbPalette;
}

function monoPalette(rMax: number, gMax: number, bMax: number): RgbPalette {
  return EGA_PALETTE.map(([r, g, b]) => {
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    // Slight gamma lift so dark EGA blues/reds stay legible on monochrome phosphor
    const v = lum === 0 ? 0 : Math.pow(lum, 0.85);
    return [Math.round(rMax * v), Math.round(gMax * v), Math.round(bMax * v)] as const;
  });
}

const CGA_BLACK = [0x00, 0x00, 0x00] as const;
const CGA_CYAN = [0x55, 0xff, 0xff] as const;
const CGA_MAGENTA = [0xff, 0x55, 0xff] as const;
const CGA_WHITE = [0xff, 0xff, 0xff] as const;

export const DISPLAY_PALETTES: Record<PaletteId, DisplayPalette> = {
  ega: { id: 'ega', label: 'IBM EGA (16)', colors: EGA_PALETTE },
  cga: {
    id: 'cga',
    label: 'IBM CGA (4)',
    colors: [
      CGA_BLACK,   // 0 black
      CGA_CYAN,    // 1 blue
      CGA_MAGENTA, // 2 green
      CGA_CYAN,    // 3 cyan
      CGA_MAGENTA, // 4 red
      CGA_MAGENTA, // 5 magenta
      CGA_MAGENTA, // 6 brown
      CGA_WHITE,   // 7 lightgrey
      CGA_BLACK,   // 8 darkgrey
      CGA_WHITE,   // 9 lightblue
      CGA_CYAN,    // 10 lightgreen
      CGA_CYAN,    // 11 lightcyan
      CGA_MAGENTA, // 12 lightred
      CGA_MAGENTA, // 13 lightmagenta
      CGA_WHITE,   // 14 yellow
      CGA_WHITE,   // 15 white
    ],
  },
  c64: {
    id: 'c64',
    label: 'C64 Pepto',
    colors: [
      [0x00, 0x00, 0x00], // 0 black
      [0x35, 0x28, 0x79], // 1 blue
      [0x58, 0x8d, 0x43], // 2 green
      [0x50, 0x8e, 0x99], // 3 cyan
      [0x68, 0x37, 0x2b], // 4 red
      [0x6f, 0x3d, 0x86], // 5 magenta
      [0x6f, 0x4f, 0x25], // 6 brown
      [0x95, 0x95, 0x95], // 7 lightgrey
      [0x44, 0x44, 0x44], // 8 darkgrey
      [0x6c, 0x5e, 0xb5], // 9 lightblue
      [0x9a, 0xd2, 0x84], // 10 lightgreen
      [0x70, 0xa4, 0xb2], // 11 lightcyan
      [0x9a, 0x67, 0x59], // 12 lightred
      [0xb8, 0x69, 0x62], // 13 lightmagenta
      [0xb8, 0xc7, 0x6f], // 14 yellow
      [0xff, 0xff, 0xff], // 15 white
    ],
  },
  apple2: {
    id: 'apple2',
    label: 'Apple IIgs',
    colors: [
      [0x00, 0x00, 0x00], // 0 black
      [0x19, 0x4b, 0xca], // 1 blue
      [0x1e, 0x7d, 0x24], // 2 green
      [0x26, 0x9f, 0x99], // 3 cyan
      [0xc7, 0x1f, 0x3b], // 4 red
      [0x9d, 0x2b, 0xb8], // 5 magenta
      [0xb8, 0x5c, 0x14], // 6 brown
      [0xb2, 0xb2, 0xb2], // 7 lightgrey
      [0x59, 0x59, 0x59], // 8 darkgrey
      [0x5c, 0x98, 0xff], // 9 lightblue
      [0x44, 0xd9, 0x3e], // 10 lightgreen
      [0x66, 0xe8, 0xdc], // 11 lightcyan
      [0xff, 0x6b, 0x42], // 12 lightred
      [0xdf, 0x66, 0xff], // 13 lightmagenta
      [0xff, 0xee, 0x44], // 14 yellow
      [0xff, 0xff, 0xff], // 15 white
    ],
  },
  green: { id: 'green', label: 'Green CRT (P31)', colors: monoPalette(0x3a, 0xff, 0x6e) },
  amber: { id: 'amber', label: 'Amber CRT (P3)', colors: monoPalette(0xff, 0xb4, 0x28) },
};

export const PALETTE_IDS: readonly PaletteId[] = ['ega', 'cga', 'c64', 'apple2', 'green', 'amber'];

/** Canonical colour names, indexed by palette number. */
export const COLOR_NAMES = [
  'black', 'blue', 'green', 'cyan', 'red', 'magenta', 'brown', 'lightgrey',
  'darkgrey', 'lightblue', 'lightgreen', 'lightcyan', 'lightred', 'lightmagenta', 'yellow', 'white',
] as const;

/** Extra spellings accepted by PicScript. */
export const COLOR_ALIASES: Record<string, number> = {
  grey: 7, gray: 7, lightgray: 7, darkgray: 8, pink: 12, orange: 6,
};

export const WHITE = 15;

/** Default blank AGI priority screen value (4 = red, the furthest background band). */
export const PRIORITY_EMPTY = 4;

/**
 * Sierra AGI v2 priority band for a given screen row y (0-167):
 * rows 0-47 map to priority 4, then each 12-row band steps up through 14 (rows 156-167).
 * Priority 15 is reserved for foreground objects always drawn in front; 0-3 are control lines
 * (0 unconditional barrier, 1 conditional barrier, 2 trigger, 3 water).
 */
export function priorityForY(y: number): number {
  if (y < 48) return PRIORITY_EMPTY;
  return Math.min(14, Math.floor(y / 12) + 1);
}

/** Map an RGB triple to its EGA palette index, or -1 if it is not an exact palette colour. */
export function rgbToIndex(r: number, g: number, b: number): number {
  return EGA_PALETTE.findIndex(([pr, pg, pb]) => pr === r && pg === g && pb === b);
}
