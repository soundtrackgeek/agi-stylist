import { Framebuffer, PIC_HEIGHT, PIC_WIDTH } from './framebuffer.ts';
import { EGA_PALETTE, priorityForY, type RgbPalette } from './palette.ts';
import { compositeSpriteCel, getViewCel, resolveView, type SpriteView, type ViewDir } from './view.ts';

export type EgoDir = ViewDir;

export interface EgoState {
  /** Left edge of the 8-pixel-wide collision footprint (0 .. PIC_WIDTH - EGO_WIDTH). */
  x: number;
  /** Bottom row (feet baseline) of the sprite (EGO_HEIGHT - 1 .. PIC_HEIGHT - 1). */
  y: number;
  dir: EgoDir;
  /** Animation step counter (advances as Ego walks). */
  step: number;
  /** Active sprite view ID (built-in archetype or scene-defined custom sprite; defaults to `'knight'`). */
  viewId?: string;
  /** Last control-line event touched on the baseline. */
  blocked: 'barrier' | 'conditional' | 'edge' | null;
  onTrigger: boolean;
  inWater: boolean;
}

export const EGO_WIDTH = 8;
export const EGO_HEIGHT = 19;

/** Inspect Ego's foot baseline on the priority screen. */
function scanBaseline(priorityFb: Framebuffer, x: number, y: number): { barrier: boolean; conditional: boolean; trigger: boolean; water: boolean } {
  let barrier = false;
  let conditional = false;
  let trigger = false;
  let water = false;
  for (let dx = 0; dx < EGO_WIDTH; dx++) {
    const px = x + dx;
    if (px < 0 || px >= PIC_WIDTH || y < 0 || y >= PIC_HEIGHT) continue;
    const p = priorityFb.get(px, y);
    if (p === 0) barrier = true;
    else if (p === 1) conditional = true;
    else if (p === 2) trigger = true;
    else if (p === 3) water = true;
  }
  return { barrier, conditional, trigger, water };
}

/** Find a clean starting spot near the bottom-centre that isn't on a barrier. */
export function createEgo(priorityFb: Framebuffer, startX = 76, startY = 154, viewId = 'knight'): EgoState {
  let x = Math.max(0, Math.min(PIC_WIDTH - EGO_WIDTH, startX));
  let y = Math.max(EGO_HEIGHT - 1, Math.min(PIC_HEIGHT - 1, startY));
  // If the default spot sits on a barrier, search downward/inward for open ground.
  const initial = scanBaseline(priorityFb, x, y);
  if (initial.barrier || initial.conditional) {
    outer: for (let r = 2; r < 60; r += 2) {
      for (const [ox, oy] of [[0, r], [0, -r], [r, 0], [-r, 0], [r, r], [-r, r], [r, -r], [-r, -r]]) {
        const cx = Math.max(0, Math.min(PIC_WIDTH - EGO_WIDTH, x + ox));
        const cy = Math.max(EGO_HEIGHT - 1, Math.min(PIC_HEIGHT - 1, y + oy));
        const s = scanBaseline(priorityFb, cx, cy);
        if (!s.barrier && !s.conditional) {
          x = cx;
          y = cy;
          break outer;
        }
      }
    }
  }
  const s = scanBaseline(priorityFb, x, y);
  return { x, y, dir: 'down', step: 0, viewId, blocked: null, onTrigger: s.trigger, inWater: s.water };
}

/** Current AGI v2 priority band of Ego based on foot baseline row y. */
export function egoPriority(ego: Pick<EgoState, 'y'>): number {
  return priorityForY(ego.y);
}

/**
 * Attempt to move Ego by (dx, dy) logical pixels, obeying AGI priority control lines:
 * - Priority 0 (black): unconditional barrier (blocks)
 * - Priority 1 (blue): conditional barrier (blocks)
 * - Priority 2 (green): trigger line (walkable, sets `onTrigger = true`)
 * - Priority 3 (cyan): water (walkable/wading, sets `inWater = true`)
 */
export function moveEgo(ego: EgoState, priorityFb: Framebuffer, dx: number, dy: number): EgoState {
  let dir = ego.dir;
  if (Math.abs(dx) >= Math.abs(dy) && dx !== 0) dir = dx > 0 ? 'right' : 'left';
  else if (dy !== 0) dir = dy > 0 ? 'down' : 'up';

  const nx = ego.x + dx;
  const ny = ego.y + dy;
  if (nx < 0 || nx > PIC_WIDTH - EGO_WIDTH || ny < EGO_HEIGHT - 1 || ny >= PIC_HEIGHT) {
    return { ...ego, dir, blocked: 'edge' };
  }
  const hit = scanBaseline(priorityFb, nx, ny);
  if (hit.barrier) return { ...ego, dir, blocked: 'barrier' };
  if (hit.conditional) return { ...ego, dir, blocked: 'conditional' };

  return {
    x: nx,
    y: ny,
    dir,
    step: (ego.step + 1) & 0xffff,
    viewId: ego.viewId,
    blocked: null,
    onTrigger: hit.trigger,
    inWater: hit.water,
  };
}

/**
 * Authentic Sierra AGI effective occlusion priority at `(px, py)`:
 * Control pixels (0 = barrier, 1 = conditional, 2 = trigger, 3 = water) carry no depth of their own,
 * so AGI scans downward along the column until it hits the first depth pixel (>= 4). That prevents
 * control lines drawn across pillars, trees, or walls from letting sprites bleed through them.
 */
export function effectiveScenePriority(priorityFb: Framebuffer, px: number, py: number): number {
  let p = priorityFb.get(px, py);
  if (p >= 4) return p;
  for (let y = py + 1; y < PIC_HEIGHT; y++) {
    p = priorityFb.get(px, y);
    if (p >= 4) return p;
  }
  return 4;
}

/**
 * Composite Ego onto a 160x168 RGBA buffer with authentic Sierra AGI priority occlusion:
 * pixels where `effectiveScenePriority(px, py) > egoPriority(ego)` stay in front of Ego.
 */
export function compositeEgo(
  rgba: { [index: number]: number },
  priorityFb: Framebuffer,
  ego: EgoState,
  priorityView = false,
  palette: RgbPalette = EGA_PALETTE,
  customViews?: ReadonlyMap<string, SpriteView>,
): void {
  const view = resolveView(ego.viewId, customViews);
  const cel = getViewCel(view, ego.dir, Math.floor(ego.step / 2));
  const leftX = ego.x + Math.floor((EGO_WIDTH - cel.width) / 2);
  compositeSpriteCel(rgba, priorityFb, cel, leftX, ego.y, egoPriority(ego), {
    priorityView,
    wading: ego.inWater,
    palette,
    effectivePriorityFn: effectiveScenePriority,
  });
}
