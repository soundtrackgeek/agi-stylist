/** The 16-colour EGA palette used by AGI, as 8-bit RGB triples. */
export const EGA_PALETTE: ReadonlyArray<readonly [number, number, number]> = [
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
