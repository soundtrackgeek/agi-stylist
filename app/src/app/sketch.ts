import p5 from 'p5';
import { compositeActors, compositeItems, visibleItems, visibleNpcs, type GameState, type RoomItem, type RoomNpc } from '../engine/adventure.ts';
import { compositeAnimations, type SceneAnimation } from '../engine/animate.ts';
import type { EgoState } from '../engine/ego.ts';
import { Framebuffer, PIC_HEIGHT, PIC_WIDTH } from '../engine/framebuffer.ts';
import type { Op } from '../engine/ops.ts';
import { EGA_PALETTE, type RgbPalette } from '../engine/palette.ts';
import { Playback } from '../engine/playback.ts';
import type { SpriteView } from '../engine/view.ts';

// p5's "friendly errors" are a beginner's aid that, in development builds, scans every script on the
// page for functions named like p5's own and warns about them (PicScript's `line` among them). This
// app drives p5 in instance mode, so nothing is shadowed; turn the scan off (it also costs time).
p5.disableFriendlyErrors = true;

export interface StageOptions {
  /** Integer zoom; each logical pixel becomes (2·scale)×scale screen pixels. */
  scale?: number;
  /** After every change: ops played so far, the op count, and the op played last. */
  onProgress?: (position: number, total: number, last: Op | undefined) => void;
}

/**
 * A p5 canvas that plays an op list (see engine/playback.ts: `delay`ed ops come last). Playback
 * speed is ops per frame; Infinity paints instantly. The stage keeps the AGI 2:1 pixel aspect.
 */
export class Stage {
  private p!: p5;
  private img!: p5.Image;
  private play = new Playback([]);
  private dirty = true;
  private _showPriority = false;
  private _palette: RgbPalette = EGA_PALETTE;
  private _ego: EgoState | null = null;
  private _animations: readonly SceneAnimation[] = [];
  private _items: readonly RoomItem[] = [];
  private _npcs: readonly RoomNpc[] = [];
  private _customViews: ReadonlyMap<string, SpriteView> = new Map();
  private _game: GameState | null = null;
  private _animateEnabled = true;
  private lastAnimTick = -1;
  private p5Canvas: HTMLCanvasElement | null = null;
  opsPerFrame = Infinity;
  paused = false;
  /**
   * Paint over whatever is behind the canvas: pixels no op has drawn yet stay transparent until
   * the last op, when the finished picture is shown whole.
   */
  overlay = false;
  readonly scale: number;

  constructor(private readonly parent: HTMLElement, private readonly opts: StageOptions = {}) {
    this.scale = opts.scale ?? 3;
    new p5((p: p5) => {
      this.p = p;
      p.setup = () => {
        p.pixelDensity(1);
        const renderer = p.createCanvas(PIC_WIDTH * 2 * this.scale, PIC_HEIGHT * this.scale).parent(parent);
        this.p5Canvas = renderer.elt as HTMLCanvasElement;
        p.noSmooth();
        this.img = p.createImage(PIC_WIDTH, PIC_HEIGHT);
        // once, to create img.pixels: each frame rewrites every pixel of it, so reading the image
        // back from its canvas per frame (what loadPixels does) would be wasted work
        this.img.loadPixels();
      };
      p.draw = () => this.frame();
    }, parent);
  }

  get canvas(): HTMLCanvasElement | null {
    return this.p5Canvas ?? this.parent.querySelector('canvas');
  }

  get framebuffer(): Framebuffer {
    return this.play.fb;
  }

  get priorityFramebuffer(): Framebuffer {
    return this.play.priorityFb;
  }

  get showPriority(): boolean {
    return this._showPriority;
  }

  set showPriority(v: boolean) {
    if (this._showPriority === v) return;
    this._showPriority = v;
    this.dirty = true;
  }

  get palette(): RgbPalette {
    return this._palette;
  }

  set palette(v: RgbPalette) {
    if (this._palette === v) return;
    this._palette = v;
    this.dirty = true;
  }

  get ego(): EgoState | null {
    return this._ego;
  }

  set ego(v: EgoState | null) {
    this._ego = v;
    this.dirty = true;
  }

  get animations(): readonly SceneAnimation[] {
    return this._animations;
  }

  set animations(v: readonly SceneAnimation[]) {
    this._animations = v;
    this.lastAnimTick = -1;
    this.dirty = true;
  }

  get animateEnabled(): boolean {
    return this._animateEnabled;
  }

  set animateEnabled(v: boolean) {
    if (this._animateEnabled === v) return;
    this._animateEnabled = v;
    this.dirty = true;
  }

  setItems(items: readonly RoomItem[], game: GameState): void {
    this._items = items;
    this._game = game;
    this.dirty = true;
  }

  setActors(npcs: readonly RoomNpc[], customViews: ReadonlyMap<string, SpriteView>, game: GameState): void {
    this._npcs = npcs;
    this._customViews = customViews;
    this._game = game;
    this.dirty = true;
  }

  get animTick(): number {
    return Math.max(0, this.lastAnimTick);
  }

  invalidate(): void {
    this.dirty = true;
  }

  get position(): number {
    return this.play.position;
  }

  get done(): boolean {
    return this.play.done;
  }

  /** The scene has `delay` blocks but too much to record for them, so it plays in script order. */
  get delaysIgnored(): boolean {
    return this.play.delaysIgnored;
  }

  load(ops: readonly Op[]): void {
    this.play = new Playback(ops);
    this.restart();
  }

  /** Swap in updated ops and jump straight to the finished frame (for live flag-driven room updates). */
  replaceFinished(ops: readonly Op[]): void {
    this.play = new Playback(ops);
    this.play.finish();
    this.changed();
  }

  /** Back to the start: nothing painted. */
  restart(): void {
    this.seek(0);
  }

  /** Play exactly one op. */
  step(): void {
    this.play.step();
    this.changed();
  }

  /** Play to the end of the next instruction (all the ops of one run of a scene statement). */
  stepInstruction(): void {
    this.play.stepInstruction();
    this.changed();
  }

  /** Go back to the start of the instruction played last. */
  backInstruction(): void {
    this.play.backInstruction();
    this.changed();
  }

  /** Show the first `n` ops played. */
  seek(n: number): void {
    this.play.seek(n);
    this.changed();
  }

  finish(): void {
    this.play.finish();
    this.changed();
  }

  private changed(): void {
    this.dirty = true;
    this.opts.onProgress?.(this.play.position, this.play.length, this.play.last);
  }

  private frame(): void {
    if (!this.img) return;
    if (!this.paused && !this.done) {
      if (this.opsPerFrame === Infinity) this.play.finish();
      else for (let i = 0; i < this.opsPerFrame && !this.done; i++) this.play.step();
      this.changed();
    }
    const hasVisibleItems = !!this._game && visibleItems(this._items, this._game).length > 0;
    const hasVisibleNpcs = !!this._game && visibleNpcs(this._npcs, this._game).length > 0;
    const animActive = this.done && this._animateEnabled && (this._animations.length > 0 || hasVisibleItems || hasVisibleNpcs);
    if (animActive) {
      const tick = Math.floor(performance.now() / 130);
      if (tick !== this.lastAnimTick) {
        this.lastAnimTick = tick;
        this.dirty = true;
      }
    }
    if (!this.dirty) return;
    this.dirty = false;
    const activeFb = this._showPriority ? this.play.priorityFb : this.play.fb;
    const activePalette = this._showPriority ? EGA_PALETTE : this._palette;
    activeFb.toRGBA(this.img.pixels, activePalette);
    const touched = this.play.touched;
    if (!this._showPriority && this.overlay && !this.done) for (let i = 0; i < touched.length; i++) if (!touched[i]) this.img.pixels[i * 4 + 3] = 0;
    const tick = Math.max(0, this.lastAnimTick);
    if (!this._showPriority && animActive && this._animations.length > 0) {
      compositeAnimations(this.img.pixels, this.play.fb, this._animations, tick, this._palette);
    }
    if (!this._showPriority && this.done && this._game && this._items.length > 0) {
      compositeItems(this.img.pixels, this.play.priorityFb, this._items, this._game, tick, this._palette);
    }
    if (this._game && (this._ego || (this.done && this._npcs.length > 0))) {
      compositeActors(this.img.pixels, this.play.priorityFb, {
        ego: this._ego,
        npcs: this.done ? this._npcs : [],
        game: this._game,
        tick,
        priorityView: this._showPriority,
        palette: this._palette,
        customViews: this._customViews,
      });
    }
    this.img.updatePixels();
    this.p.clear();
    this.p.image(this.img, 0, 0, this.p.width, this.p.height);
  }
}
