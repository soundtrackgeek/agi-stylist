import type { RoomAction, RoomExit, RoomItem, RoomNpc } from '../engine/adventure.ts';
import type { AnimationKind, Hotspot, SceneAnimation } from '../engine/animate.ts';
import { MAX_TEXTURE, type PenShape } from '../engine/brush.ts';
import type { EgoDir } from '../engine/ego.ts';
import { PIC_HEIGHT, PIC_WIDTH } from '../engine/framebuffer.ts';
import type { Op, SourceRef } from '../engine/ops.ts';
import { COLOR_ALIASES, COLOR_NAMES, priorityForY } from '../engine/palette.ts';
import { parseMmlTrack, type SceneMusic } from '../engine/sound.ts';
import { createViewFromAscii, type SpriteView } from '../engine/view.ts';
import type { Arg, Expr, Program, Stmt } from './ast.ts';
import { PicError, type Diagnostic, type Loc } from './errors.ts';
import { parse } from './parser.ts';

// ---------------------------------------------------------------------------
// Values

export type Value = number | string | boolean | null | Value[] | FnValue;

export type FnValue =
  | { kind: 'fn'; name: string; params: Extract<Stmt, { type: 'fn' }>['params']; body: Stmt[]; closure: Env }
  | { kind: 'builtin'; name: string; call: (args: Value[], named: Record<string, Value>, at: Loc) => Value };

const isFn = (v: Value): v is FnValue => typeof v === 'object' && v !== null && !Array.isArray(v);

class Env {
  private readonly vars = new Map<string, Value>();
  /** Built-ins live in a read-only env: they can be shadowed with `let` but not reassigned. */
  constructor(
    readonly parent?: Env,
    readonly readonly = false,
  ) {}
  has(name: string): boolean {
    return this.vars.has(name) || !!this.parent?.has(name);
  }
  get(name: string): Value | undefined {
    if (this.vars.has(name)) return this.vars.get(name);
    return this.parent?.get(name);
  }
  declare(name: string, v: Value) {
    this.vars.set(name, v);
  }
  /** Returns 'ok', 'readonly' (found in the built-in env) or 'missing'. */
  assign(name: string, v: Value): 'ok' | 'readonly' | 'missing' {
    if (this.vars.has(name)) {
      if (this.readonly) return 'readonly';
      this.vars.set(name, v);
      return 'ok';
    }
    return this.parent?.assign(name, v) ?? 'missing';
  }
}

class ReturnSignal {
  constructor(readonly value: Value) {}
}

/** Thrown by `break` / `continue`; caught by the innermost loop (the parser checks one exists). */
class LoopSignal {
  constructor(readonly kind: 'break' | 'continue') {}
}

/** mulberry32 - small, fast, deterministic. */
function makeRng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Public API

export interface CompileOptions {
  file?: string;
  /** Which variant to render. Defaults to the first one the scene declares. */
  variant?: string;
  /** Library source (or parsed program) evaluated before the scene, e.g. the stdlib. */
  prelude?: string | Program | null;
  seed?: number;
  maxOps?: number;
  maxSteps?: number;
  /** Adventure flags currently set (readable in PicScript via `flag("...")`). */
  flags?: Iterable<string>;
  /** Adventure inventory item IDs currently carried (readable via `has("...")`). */
  inventory?: Iterable<string>;
}

export interface CompileResult {
  ops: Op[];
  title?: string;
  variants: string[];
  variant: string;
  warnings: Diagnostic[];
  logs: string[];
  hotspots: Hotspot[];
  animations: SceneAnimation[];
  exits: RoomExit[];
  items: RoomItem[];
  actions: RoomAction[];
  npcs: RoomNpc[];
  sprites: SpriteView[];
  egoView?: string;
  music?: SceneMusic;
  /** True when the scene queried adventure state (`flag()` or `has()`), so state changes can alter its visuals. */
  dynamic: boolean;
}

export const DEFAULT_VARIANT = 'default';

/** Compile PicScript source to paint ops. Throws PicError on syntax or runtime errors. */
export function compile(src: string, opts: CompileOptions = {}): CompileResult {
  const program = parse(src, opts.file ?? '<scene>');
  return compileProgram(program, opts);
}

export function compileProgram(program: Program, opts: CompileOptions = {}): CompileResult {
  const variants = declaredVariants(program);
  const variant = opts.variant ?? variants[0] ?? DEFAULT_VARIANT;
  if (variants.length && !variants.includes(variant)) {
    const decl = transparent(program.body).find((s) => s.type === 'variants')!;
    throw new PicError(`unknown variant '${variant}' (this scene declares: ${variants.join(', ')})`, decl.loc);
  }
  if (!variants.length && variant !== DEFAULT_VARIANT) {
    throw new PicError(`unknown variant '${variant}' (this scene declares no variants)`, { file: program.file, line: 1, col: 1 });
  }
  checkRemapVariants(program.body, variants);
  const interp = new Interpreter(program.file, variant, opts);
  if (opts.prelude) {
    const prelude = typeof opts.prelude === 'string' ? parse(opts.prelude, 'stdlib.pic') : opts.prelude;
    interp.runPrelude(prelude);
  }
  interp.run(program);
  return {
    ops: interp.ops,
    title: interp.title,
    variants: variants.length ? variants : [DEFAULT_VARIANT],
    variant,
    warnings: interp.warnings,
    logs: interp.logs,
    hotspots: interp.hotspots,
    animations: interp.animations,
    exits: interp.exits,
    items: interp.items,
    actions: interp.actions,
    npcs: interp.npcs,
    sprites: [...interp.sprites.values()],
    egoView: interp.egoView,
    music: interp.music,
    dynamic: interp.dynamic,
  };
}

function checkRemapVariants(body: Stmt[], variants: string[]) {
  for (const s of body) {
    if (s.type === 'remap' && s.variant && !variants.includes(s.variant)) {
      const known = variants.length ? `this scene declares: ${variants.join(', ')}` : "add 'variants …' first";
      throw new PicError(`remap for unknown variant '${s.variant}' (${known})`, s.loc);
    }
    if (s.type === 'fn' || s.type === 'repeat' || s.type === 'for' || s.type === 'while' || s.type === 'delay') checkRemapVariants(s.body, variants);
    if (s.type === 'if') {
      checkRemapVariants(s.then, variants);
      if (s.else) checkRemapVariants(s.else, variants);
    }
  }
}

/** Variant names declared by top-level `variants` statements, without running the scene. */
export function declaredVariants(program: Program): string[] {
  const names: string[] = [];
  for (const s of transparent(program.body)) if (s.type === 'variants') for (const n of s.names) if (!names.includes(n)) names.push(n);
  return names;
}

/**
 * A block's statements with every `delay` block opened up in place: a delay is see-through, so what
 * is declared in it (functions, variants) counts as declared in the block around it.
 */
function transparent(body: Stmt[]): Stmt[] {
  return body.some((s) => s.type === 'delay') ? body.flatMap((s) => (s.type === 'delay' ? transparent(s.body) : [s])) : body;
}

// ---------------------------------------------------------------------------
// Interpreter

interface Turtle {
  x: number;
  y: number;
  heading: number;
  down: boolean;
}

const MAX_DEPTH = 200;
const MAX_WARNINGS = 50;

class Interpreter {
  readonly ops: Op[] = [];
  readonly warnings: Diagnostic[] = [];
  readonly logs: string[] = [];
  readonly hotspots: Hotspot[] = [];
  readonly animations: SceneAnimation[] = [];
  readonly exits: RoomExit[] = [];
  readonly items: RoomItem[] = [];
  readonly actions: RoomAction[] = [];
  readonly npcs: RoomNpc[] = [];
  readonly sprites = new Map<string, SpriteView>();
  egoView?: string;
  music?: SceneMusic;
  dynamic = false;
  title?: string;

  private readonly activeFlags: ReadonlySet<string>;
  private readonly activeInventory: ReadonlySet<string>;
  private readonly globals: Env;
  private sceneEnv: Env;
  private rng: () => number;
  private steps = 0;
  private depth = 0;
  private userLoc: Loc;
  /** Counts the scene statements run so far (see SourceRef.instr). */
  private instr = 0;
  /** The level of the innermost `delay` block running, 0 outside one. */
  private delayLevel = 0;
  /** Library errors already given a "called from" note, so outer statements don't add another. */
  private readonly placed = new WeakSet<PicError>();
  private turtle: Turtle = { x: 80, y: 84, heading: 0, down: true };
  private turtleStack: Turtle[] = [];
  private turtleOp?: Op;
  private splatter = false;
  private warnedLines = new Set<string>();
  private readonly maxOps: number;
  private readonly maxSteps: number;

  constructor(
    private readonly mainFile: string,
    private readonly variant: string,
    opts: CompileOptions,
  ) {
    this.rng = makeRng(opts.seed ?? 1);
    this.maxOps = opts.maxOps ?? 200_000;
    this.maxSteps = opts.maxSteps ?? 5_000_000;
    this.activeFlags = new Set(opts.flags ?? []);
    this.activeInventory = new Set(opts.inventory ?? []);
    this.userLoc = { file: mainFile, line: 1, col: 1 };
    this.globals = new Env(undefined, true);
    this.installBuiltins();
    this.sceneEnv = new Env(this.globals);
  }

  runPrelude(p: Program) {
    const env = new Env(this.globals);
    this.execBlock(p.body, env);
    this.sceneEnv = new Env(env);
  }

  run(p: Program) {
    this.execBlock(p.body, this.sceneEnv);
  }

  // ---------- ops ----------
  private opBudget = 0;

  private charge() {
    if (++this.opBudget > this.maxOps)
      throw new PicError(`too many drawing operations (limit ${this.maxOps}) - is a loop running away?`, this.userLoc);
  }

  private emit(op: Op): Op {
    this.charge();
    if (this.ops.length >= this.maxOps) throw new PicError(`too many drawing operations (limit ${this.maxOps}) - is a loop running away?`, this.userLoc);
    const src: SourceRef = { ...this.userLoc, instr: this.instr };
    const out = { ...op, src } as Op;
    if (this.delayLevel) out.delay = this.delayLevel;
    this.ops.push(out);
    return out;
  }

  private warn(message: string, at: Loc) {
    // one warning per top-level statement and site (a loop or a library call warns once)
    const site = at.file === this.mainFile ? `${at.line}:${at.col}` : '';
    const key = `${this.userLoc.file}:${this.userLoc.line}:${site}:${message}`;
    if (this.warnedLines.has(key) || this.warnings.length >= MAX_WARNINGS) return;
    this.warnedLines.add(key);
    // inside one of the scene's own functions, also say which top-level line called it
    const caller = at.file === this.mainFile && this.depth > 0 ? ` (called from line ${this.userLoc.line})` : '';
    this.warnings.push({ message: message + caller, loc: at.file === this.mainFile ? at : this.userLoc });
  }

  // ---------- statements ----------
  private tick(at: Loc) {
    if (++this.steps > this.maxSteps) throw new PicError(`script ran too long (over ${this.maxSteps} steps) - is a loop running away?`, at);
  }

  /** Run one loop iteration; returns false when the body hit `break`. */
  private iterate(body: Stmt[], env: Env): boolean {
    try {
      this.execBlock(body, env);
    } catch (sig) {
      if (sig instanceof LoopSignal) return sig.kind === 'continue';
      throw sig;
    }
    return true;
  }

  private execBlock(body: Stmt[], env: Env) {
    // functions are hoisted, including those inside a delay block (it has no scope of its own)
    for (const s of transparent(body)) if (s.type === 'fn') env.declare(s.name, { kind: 'fn', name: s.name, params: s.params, body: s.body, closure: env });
    for (const s of body) this.exec(s, env);
  }

  private exec(s: Stmt, env: Env): void {
    if (s.loc.file !== this.mainFile) return this.execStmt(s, env);
    try {
      this.execStmt(s, env);
    } catch (e) {
      // An error raised inside a library function also names the innermost scene line that
      // was running when it happened (the call into the library).
      if (e instanceof PicError && e.loc.file !== this.mainFile && !this.placed.has(e)) {
        const placed = new PicError(`${e.detail} (called from ${s.loc.file}:${s.loc.line})`, e.loc);
        this.placed.add(placed);
        throw placed;
      }
      throw e;
    }
  }

  private execStmt(s: Stmt, env: Env): void {
    this.tick(s.loc);
    if (s.loc.file === this.mainFile && this.depth === 0) {
      this.userLoc = s.loc;
      this.instr++;
    }
    switch (s.type) {
      case 'let':
        if (s.name === 'variant') throw new PicError("'variant' is reserved - it holds the variant being rendered", s.loc);
        env.declare(s.name, this.eval(s.value, env));
        return;
      case 'assign':
        return this.assign(s, env);
      case 'expr':
        this.eval(s.expr, env);
        return;
      case 'fn':
        return; // hoisted in execBlock
      case 'repeat': {
        const n = this.num(this.eval(s.count, env), s.count.loc, 'repeat count');
        for (let i = 0; i < Math.floor(n); i++) {
          this.tick(s.loc);
          const inner = new Env(env);
          inner.declare('repcount', i + 1);
          if (!this.iterate(s.body, inner)) break;
        }
        return;
      }
      case 'for': {
        const from = this.eval(s.from, env);
        if (s.to) {
          const a = this.num(from, s.from.loc, 'range start');
          const b = this.num(this.eval(s.to, env), s.to.loc, 'range end');
          const step = a <= b ? 1 : -1;
          for (let i = a; s.inclusive ? (step > 0 ? i <= b : i >= b) : step > 0 ? i < b : i > b; i += step) {
            this.tick(s.loc);
            const inner = new Env(env);
            inner.declare(s.name, i);
            if (!this.iterate(s.body, inner)) break;
          }
        } else {
          if (!Array.isArray(from)) throw new PicError(`'for ${s.name} in …' needs a list or a range like 0..10`, s.from.loc);
          for (const item of [...from]) {
            this.tick(s.loc);
            const inner = new Env(env);
            inner.declare(s.name, item);
            if (!this.iterate(s.body, inner)) break;
          }
        }
        return;
      }
      case 'while':
        while (truthy(this.eval(s.cond, env))) {
          this.tick(s.loc);
          if (!this.iterate(s.body, new Env(env))) break;
        }
        return;
      case 'if':
        if (truthy(this.eval(s.cond, env))) this.execBlock(s.then, new Env(env));
        else if (s.else) this.execBlock(s.else, new Env(env));
        return;
      case 'break':
      case 'continue':
        throw new LoopSignal(s.type);
      case 'return':
        if (this.depth === 0) throw new PicError("'return' outside of a function", s.loc);
        throw new ReturnSignal(s.value ? this.eval(s.value, env) : null);
      case 'scene': {
        const t = this.eval(s.title, env);
        if (typeof t !== 'string') throw new PicError('scene title must be a string', s.title.loc);
        this.title = t;
        return;
      }
      case 'variants':
        return; // resolved before execution
      case 'remap': {
        if (s.variant && s.variant !== this.variant) return;
        const map = Array.from({ length: 16 }, (_, i) => i);
        for (const [from, to] of s.pairs) map[this.color(this.eval(from, env), from.loc)] = this.color(this.eval(to, env), to.loc);
        this.emit({ kind: 'remap', map });
        this.turtleOp = undefined;
        return;
      }
      case 'delay': {
        const level = s.level ? this.num(this.eval(s.level, env), s.level.loc, 'delay level') : 1;
        if (!Number.isInteger(level) || level < 1) throw new PicError(`delay level must be a whole number, 1 or more (got ${level})`, s.level!.loc);
        // No scope of its own, and its functions were hoisted with the block around it (execBlock), so
        // wrapping lines in a delay never changes what they do: only when the viewer shows them.
        const outer = this.delayLevel;
        this.delayLevel = level;
        try {
          for (const st of s.body) this.exec(st, env);
        } finally {
          this.delayLevel = outer;
        }
        return;
      }
    }
  }

  private assign(s: Extract<Stmt, { type: 'assign' }>, env: Env) {
    const rhs = this.eval(s.value, env);
    const combine = (old: Value): Value => (s.op === '=' ? rhs : this.binop(s.op[0], old, rhs, s.loc));
    if (s.target.type === 'ident') {
      const name = s.target.name;
      if (!env.has(name)) throw new PicError(`'${name}' is not defined - declare it first with 'let ${name} = …'`, s.target.loc);
      if (env.assign(name, combine(env.get(name)!)) === 'readonly') {
        throw new PicError(`'${name}' is built in and can't be reassigned${name === 'variant' ? ' - pick variants when rendering, not in the script' : ` (use 'let ${name} = …' to make your own)`}`, s.target.loc);
      }
      return;
    }
    if (s.target.type === 'index') {
      const list = this.eval(s.target.object, env);
      if (!Array.isArray(list)) throw new PicError('only lists can be indexed', s.target.loc);
      const i = this.index(list, this.eval(s.target.index, env), s.target.index.loc);
      const v = combine(list[i]);
      if (reaches(v, list)) throw new PicError('a list cannot contain itself', s.loc);
      list[i] = v;
    }
  }

  // ---------- expressions ----------
  private eval(e: Expr, env: Env): Value {
    switch (e.type) {
      case 'num':
      case 'str':
      case 'bool':
        return e.value;
      case 'ident': {
        const v = env.get(e.name);
        if (v === undefined) throw new PicError(`'${e.name}' is not defined${suggest(e.name)}`, e.loc);
        return v;
      }
      case 'list':
        return e.items.map((i) => this.eval(i, env));
      case 'unary': {
        const v = this.eval(e.arg, env);
        if (e.op === '!') return !truthy(v);
        return -this.num(v, e.loc, "operand of '-'");
      }
      case 'ternary':
        return truthy(this.eval(e.cond, env)) ? this.eval(e.then, env) : this.eval(e.else, env);
      case 'binary': {
        if (e.op === '&&') {
          const l = this.eval(e.left, env);
          return truthy(l) ? this.eval(e.right, env) : l;
        }
        if (e.op === '||') {
          const l = this.eval(e.left, env);
          return truthy(l) ? l : this.eval(e.right, env);
        }
        return this.binop(e.op, this.eval(e.left, env), this.eval(e.right, env), e.loc);
      }
      case 'index': {
        const obj = this.eval(e.object, env);
        if (typeof obj === 'string') return obj[this.index([...obj], this.eval(e.index, env), e.index.loc)];
        if (!Array.isArray(obj)) throw new PicError('only lists and strings can be indexed', e.loc);
        return obj[this.index(obj, this.eval(e.index, env), e.index.loc)];
      }
      case 'call':
        return this.call(e, env);
    }
  }

  private index(list: unknown[], v: Value, at: Loc): number {
    let i = Math.floor(this.num(v, at, 'list index'));
    if (i < 0) i += list.length;
    if (i < 0 || i >= list.length) throw new PicError(`index ${i} is out of range (length ${list.length})`, at);
    return i;
  }

  private binop(op: string, l: Value, r: Value, at: Loc): Value {
    switch (op) {
      case '==':
        return equal(l, r);
      case '!=':
        return !equal(l, r);
      case '+':
        if (typeof l === 'string' || typeof r === 'string') return show(l) + show(r);
        if (Array.isArray(l) && Array.isArray(r)) return [...l, ...r];
        break;
      case '<':
      case '<=':
      case '>':
      case '>=':
        if (typeof l === 'string' && typeof r === 'string') {
          return op === '<' ? l < r : op === '<=' ? l <= r : op === '>' ? l > r : l >= r;
        }
    }
    const a = this.num(l, at, `left side of '${op}'`);
    const b = this.num(r, at, `right side of '${op}'`);
    switch (op) {
      case '+':
        return a + b;
      case '-':
        return a - b;
      case '*':
        return a * b;
      case '/':
        if (b === 0) throw new PicError('division by zero', at);
        return a / b;
      case '%':
        if (b === 0) throw new PicError('division by zero', at);
        return ((a % b) + b) % b;
      case '<':
        return a < b;
      case '<=':
        return a <= b;
      case '>':
        return a > b;
      case '>=':
        return a >= b;
    }
    throw new PicError(`unknown operator '${op}'`, at);
  }

  private call(e: Extract<Expr, { type: 'call' }>, env: Env): Value {
    const callee = this.eval(e.callee, env);
    const name = e.callee.type === 'ident' ? e.callee.name : 'expression';
    if (!isFn(callee)) {
      throw new PicError(`'${name}' is a ${typeName(callee)}, not a command or function`, e.loc);
    }
    const positional: Value[] = [];
    const named: Record<string, Value> = Object.create(null);
    let sawNamed = false;
    for (const a of e.args) {
      const v = this.eval(a.value, env);
      if (a.name) {
        if (a.name in named) throw new PicError(`argument '${a.name}' given twice`, a.loc);
        named[a.name] = v;
        sawNamed = true;
      } else {
        if (sawNamed) throw new PicError('positional arguments must come before named ones', a.loc);
        positional.push(v);
      }
    }
    if (callee.kind === 'builtin') return callee.call(positional, named, e.loc);
    return this.callUser(callee, positional, named, e.args, e.loc);
  }

  private callUser(fn: Extract<FnValue, { kind: 'fn' }>, positional: Value[], named: Record<string, Value>, args: Arg[], at: Loc): Value {
    if (positional.length > fn.params.length) {
      throw new PicError(`${fn.name}() takes ${fn.params.length} argument${fn.params.length === 1 ? '' : 's'} but got ${positional.length}`, at);
    }
    for (const k of Object.keys(named)) {
      if (!fn.params.some((p) => p.name === k)) {
        const a = args.find((x) => x.name === k)!;
        throw new PicError(`${fn.name}() has no parameter named '${k}' (parameters: ${fn.params.map((p) => p.name).join(', ') || 'none'})`, a.loc);
      }
    }
    if (++this.depth > MAX_DEPTH) throw new PicError(`calls nested too deeply in ${fn.name}() - runaway recursion?`, at);
    try {
      const local = new Env(fn.closure);
      fn.params.forEach((p, i) => {
        if (i < positional.length) {
          if (p.name in named) throw new PicError(`${fn.name}(): '${p.name}' given twice`, at);
          local.declare(p.name, positional[i]);
        } else if (p.name in named) local.declare(p.name, named[p.name]);
        else if (p.default) local.declare(p.name, this.eval(p.default, local));
        else throw new PicError(`${fn.name}() is missing argument '${p.name}'`, at);
      });
      this.execBlock(fn.body, local);
      return null;
    } catch (sig) {
      if (sig instanceof ReturnSignal) return sig.value;
      throw sig;
    } finally {
      this.depth--;
    }
  }

  // ---------- coercions ----------
  private num(v: Value, at: Loc, what: string): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new PicError(`${what} must be a number, got ${typeName(v)}`, at);
    return v;
  }

  private color(v: Value, at: Loc): number {
    if (typeof v === 'string') {
      const idx = colorIndex(v);
      if (idx >= 0) return idx;
      throw new PicError(`unknown colour '${v}'`, at);
    }
    const n = Math.round(this.num(v, at, 'colour'));
    if (n < 0 || n > 15) throw new PicError(`colour must be 0-15 or a colour name, got ${n}`, at);
    return n;
  }

  /** Flatten numbers/lists into integer x,y pairs, clamped to the picture. */
  private points(args: Value[], at: Loc, what: string, minPairs = 1): number[] {
    const flat: number[] = [];
    const walk = (v: Value) => {
      if (Array.isArray(v)) v.forEach(walk);
      else flat.push(this.num(v, at, `${what} coordinate`));
    };
    args.forEach(walk);
    if (flat.length % 2) throw new PicError(`${what} needs x,y pairs but got an odd number of values (${flat.length})`, at);
    if (flat.length < minPairs * 2) throw new PicError(`${what} needs at least ${minPairs} point${minPairs > 1 ? 's' : ''}`, at);
    return this.clampPoints(flat, at, what);
  }

  private clampPoints(flat: number[], at: Loc, what: string): number[] {
    let clamped = false;
    const out = flat.map((v, i) => {
      const r = Math.round(v);
      const max = i % 2 === 0 ? PIC_WIDTH - 1 : PIC_HEIGHT - 1;
      const c = r < 0 ? 0 : r > max ? max : r;
      if (c !== r) clamped = true;
      return c;
    });
    if (clamped) this.warn(`${what}: point off the 160×168 picture was clamped to the edge`, at);
    return out;
  }

  // ---------- builtins ----------
  private installBuiltins() {
    const g = this.globals;
    const def = (names: string | string[], call: (args: Value[], named: Record<string, Value>, at: Loc) => Value) => {
      for (const name of ([] as string[]).concat(names)) g.declare(name, { kind: 'builtin', name, call });
    };
    const noNamed = (name: string, named: Record<string, Value>, at: Loc) => {
      const k = Object.keys(named)[0];
      if (k) throw new PicError(`${name} has no named argument '${k}'`, at);
    };
    const arity = (name: string, args: Value[], min: number, max: number, at: Loc) => {
      if (args.length < min || args.length > max) {
        throw new PicError(`${name} takes ${min === max ? min : `${min}-${max}`} argument${max === 1 ? '' : 's'} but got ${args.length}`, at);
      }
    };

    COLOR_NAMES.forEach((n, i) => g.declare(n, i));
    for (const [n, i] of Object.entries(COLOR_ALIASES)) g.declare(n, i);
    for (const s of ['circle', 'square', 'solid', 'splatter']) g.declare(s, s);
    g.declare('WIDTH', PIC_WIDTH);
    g.declare('HEIGHT', PIC_HEIGHT);
    g.declare('variant', this.variant);
    g.declare('null', null);

    // --- drawing commands (AGI-level) ---
    def('color', (a, n, at) => {
      noNamed('color', n, at);
      arity('color', a, 1, 1, at);
      this.emit({ kind: 'color', color: this.color(a[0], at) });
      this.turtleOp = undefined;
      return null;
    });
    def('nocolor', (a, n, at) => {
      noNamed('nocolor', n, at);
      arity('nocolor', a, 0, 0, at);
      this.emit({ kind: 'nocolor' });
      this.turtleOp = undefined;
      return null;
    });
    def('priority', (a, n, at) => {
      noNamed('priority', n, at);
      arity('priority', a, 1, 1, at);
      this.emit({ kind: 'priority', color: this.color(a[0], at) });
      this.turtleOp = undefined;
      return null;
    });
    def('nopriority', (a, n, at) => {
      noNamed('nopriority', n, at);
      arity('nopriority', a, 0, 0, at);
      this.emit({ kind: 'nopriority' });
      this.turtleOp = undefined;
      return null;
    });
    def('priority_at', (a, n, at) => {
      noNamed('priority_at', n, at);
      arity('priority_at', a, 1, 1, at);
      return priorityForY(Math.round(this.num(a[0], at, 'y')));
    });
    def('hotspot', (a, n, at) => {
      noNamed('hotspot', n, at);
      arity('hotspot', a, 6, 6, at);
      const rx1 = Math.round(this.num(a[0], at, 'hotspot x1'));
      const ry1 = Math.round(this.num(a[1], at, 'hotspot y1'));
      const rx2 = Math.round(this.num(a[2], at, 'hotspot x2'));
      const ry2 = Math.round(this.num(a[3], at, 'hotspot y2'));
      if (typeof a[4] !== 'string' || typeof a[5] !== 'string') {
        throw new PicError('hotspot name and description must be strings', at);
      }
      const x1 = Math.max(0, Math.min(PIC_WIDTH - 1, Math.min(rx1, rx2)));
      const y1 = Math.max(0, Math.min(PIC_HEIGHT - 1, Math.min(ry1, ry2)));
      const x2 = Math.max(0, Math.min(PIC_WIDTH - 1, Math.max(rx1, rx2)));
      const y2 = Math.max(0, Math.min(PIC_HEIGHT - 1, Math.max(ry1, ry2)));
      this.hotspots.push({ x1, y1, x2, y2, name: a[4], description: a[5] });
      return null;
    });
    def('animate', (a, n, at) => {
      arity('animate', a, 3, 5, at);
      const kind = a[0];
      if (kind !== 'torch' && kind !== 'water' && kind !== 'twinkle' && kind !== 'smoke') {
        throw new PicError(`animate kind must be "torch", "water", "twinkle" or "smoke" (got ${show(kind)})`, at);
      }
      for (const k of Object.keys(n)) {
        if (k !== 'c' && k !== 'color' && k !== 'w' && k !== 'h') {
          throw new PicError(`animate has no named argument '${k}'`, at);
        }
      }
      const x = Math.round(this.num(a[1], at, 'animate x'));
      const y = Math.round(this.num(a[2], at, 'animate y'));
      const wRaw = a[3] ?? n.w;
      const hRaw = a[4] ?? n.h;
      const w = wRaw !== undefined ? Math.round(this.num(wRaw, at, 'animate width')) : undefined;
      const h = hRaw !== undefined ? Math.round(this.num(hRaw, at, 'animate height')) : undefined;
      const cRaw = n.c ?? n.color;
      const color = cRaw !== undefined ? this.color(cRaw, at) : undefined;
      this.animations.push({ kind: kind as AnimationKind, x, y, w, h, color });
      return null;
    });
    def('exit', (a, n, at) => {
      arity('exit', a, 7, 8, at);
      for (const k of Object.keys(n)) {
        if (k !== 'requires' && k !== 'blocked') throw new PicError(`exit has no named argument '${k}'`, at);
      }
      const rx1 = Math.round(this.num(a[0], at, 'exit x1'));
      const ry1 = Math.round(this.num(a[1], at, 'exit y1'));
      const rx2 = Math.round(this.num(a[2], at, 'exit x2'));
      const ry2 = Math.round(this.num(a[3], at, 'exit y2'));
      if (typeof a[4] !== 'string') throw new PicError('exit target scene id must be a string', at);
      const spawnX = Math.round(this.num(a[5], at, 'exit spawnX'));
      const spawnY = Math.round(this.num(a[6], at, 'exit spawnY'));
      let dir: EgoDir | undefined;
      if (a[7] !== undefined) {
        if (a[7] !== 'up' && a[7] !== 'down' && a[7] !== 'left' && a[7] !== 'right') {
          throw new PicError(`exit direction must be "up", "down", "left" or "right" (got ${show(a[7])})`, at);
        }
        dir = a[7];
      }
      if (n.requires !== undefined && typeof n.requires !== 'string') throw new PicError('exit requires must be a string', at);
      if (n.blocked !== undefined && typeof n.blocked !== 'string') throw new PicError('exit blocked message must be a string', at);
      this.exits.push({
        x1: Math.max(0, Math.min(PIC_WIDTH - 1, Math.min(rx1, rx2))),
        y1: Math.max(0, Math.min(PIC_HEIGHT - 1, Math.min(ry1, ry2))),
        x2: Math.max(0, Math.min(PIC_WIDTH - 1, Math.max(rx1, rx2))),
        y2: Math.max(0, Math.min(PIC_HEIGHT - 1, Math.max(ry1, ry2))),
        target: a[4],
        spawnX,
        spawnY,
        dir,
        requires: n.requires as string | undefined,
        blocked: n.blocked as string | undefined,
      });
      return null;
    });
    def('item', (a, n, at) => {
      arity('item', a, 6, 6, at);
      for (const k of Object.keys(n)) {
        if (k !== 'c' && k !== 'color' && k !== 'points' && k !== 'requires') {
          throw new PicError(`item has no named argument '${k}'`, at);
        }
      }
      if (typeof a[0] !== 'string' || typeof a[3] !== 'string' || typeof a[4] !== 'string' || typeof a[5] !== 'string') {
        throw new PicError('item id, name, description and take message must be strings', at);
      }
      const x = Math.round(this.num(a[1], at, 'item x'));
      const y = Math.round(this.num(a[2], at, 'item y'));
      const cRaw = n.c ?? n.color;
      const color = cRaw !== undefined ? this.color(cRaw, at) : 14;
      const points = n.points !== undefined ? Math.round(this.num(n.points, at, 'item points')) : 0;
      if (n.requires !== undefined && typeof n.requires !== 'string') throw new PicError('item requires must be a string', at);
      this.items.push({
        id: a[0],
        x: Math.max(0, Math.min(PIC_WIDTH - 1, x)),
        y: Math.max(0, Math.min(PIC_HEIGHT - 1, y)),
        name: a[3],
        description: a[4],
        takeMessage: a[5],
        color,
        points,
        requires: n.requires as string | undefined,
      });
      return null;
    });
    def('action', (a, n, at) => {
      arity('action', a, 3, 3, at);
      for (const k of Object.keys(n)) {
        if (k !== 'requires' && k !== 'missing' && k !== 'gives' && k !== 'gives_name' && k !== 'sets' && k !== 'points') {
          throw new PicError(`action has no named argument '${k}'`, at);
        }
      }
      if (typeof a[0] !== 'string' || typeof a[1] !== 'string' || typeof a[2] !== 'string') {
        throw new PicError('action verb, target and message must be strings', at);
      }
      for (const k of ['requires', 'missing', 'gives', 'gives_name', 'sets'] as const) {
        if (n[k] !== undefined && typeof n[k] !== 'string') throw new PicError(`action ${k} must be a string`, at);
      }
      const points = n.points !== undefined ? Math.round(this.num(n.points, at, 'action points')) : 0;
      this.actions.push({
        verb: a[0],
        target: a[1],
        message: a[2],
        requires: n.requires as string | undefined,
        missing: n.missing as string | undefined,
        gives: n.gives as string | undefined,
        givesName: n.gives_name as string | undefined,
        sets: n.sets as string | undefined,
        points,
      });
      return null;
    });
    def('flag', (a, n, at) => {
      noNamed('flag', n, at);
      arity('flag', a, 1, 1, at);
      if (typeof a[0] !== 'string') throw new PicError('flag name must be a string', at);
      this.dynamic = true;
      return this.activeFlags.has(a[0]);
    });
    def('has', (a, n, at) => {
      noNamed('has', n, at);
      arity('has', a, 1, 1, at);
      if (typeof a[0] !== 'string') throw new PicError('has item id must be a string', at);
      this.dynamic = true;
      return this.activeInventory.has(a[0]);
    });
    def('ego', (a, n, at) => {
      noNamed('ego', n, at);
      arity('ego', a, 1, 1, at);
      if (typeof a[0] !== 'string' || !a[0].trim()) throw new PicError('ego costume name must be a non-empty string', at);
      this.egoView = a[0].trim();
      return null;
    });
    def('sprite', (a, n, at) => {
      arity('sprite', a, 2, 16, at);
      for (const k of Object.keys(n)) {
        if (k !== 'desc' && k !== 'description') throw new PicError(`sprite has no named argument '${k}'`, at);
      }
      if (typeof a[0] !== 'string' || !a[0].trim()) throw new PicError('sprite name must be a non-empty string', at);
      const frames: string[][] = [];
      const parseFrame = (v: Value): string[] => {
        if (!Array.isArray(v) || v.length === 0 || !v.every((r) => typeof r === 'string')) {
          throw new PicError('sprite frame must be a non-empty list of pixel-row strings', at);
        }
        return v as string[];
      };
      // Accept either sprite("name", [row1, row2], [row1, row2]) or sprite("name", [[row1, row2], ...])
      if (a.length === 2 && Array.isArray(a[1]) && a[1].length > 0 && Array.isArray(a[1][0])) {
        for (const f of a[1]) frames.push(parseFrame(f));
      } else {
        for (let i = 1; i < a.length; i++) frames.push(parseFrame(a[i]));
      }
      const descRaw = n.desc ?? n.description;
      if (descRaw !== undefined && typeof descRaw !== 'string') throw new PicError('sprite description must be a string', at);
      const id = a[0].trim();
      this.sprites.set(id, createViewFromAscii(id, { right: frames, description: descRaw as string | undefined }));
      return null;
    });
    def('npc', (a, n, at) => {
      arity('npc', a, 7, 7, at);
      const allowed = new Set(['patrol_x', 'patrol_y', 'dir', 'requires', 'after_flag', 'after_dialogue', 'sets', 'gives', 'gives_name', 'points']);
      for (const k of Object.keys(n)) {
        if (!allowed.has(k)) throw new PicError(`npc has no named argument '${k}'`, at);
      }
      if (
        typeof a[0] !== 'string' ||
        typeof a[1] !== 'string' ||
        typeof a[4] !== 'string' ||
        typeof a[5] !== 'string' ||
        typeof a[6] !== 'string'
      ) {
        throw new PicError('npc id, view, name, description and dialogue must be strings', at);
      }
      const x = Math.max(0, Math.min(PIC_WIDTH - 1, Math.round(this.num(a[2], at, 'npc x'))));
      const y = Math.max(0, Math.min(PIC_HEIGHT - 1, Math.round(this.num(a[3], at, 'npc y'))));
      const patrolX = n.patrol_x !== undefined ? Math.max(0, Math.min(PIC_WIDTH - 1, Math.round(this.num(n.patrol_x, at, 'npc patrol_x')))) : undefined;
      const patrolY = n.patrol_y !== undefined ? Math.max(0, Math.min(PIC_HEIGHT - 1, Math.round(this.num(n.patrol_y, at, 'npc patrol_y')))) : undefined;
      let dir: EgoDir | undefined;
      if (n.dir !== undefined) {
        if (n.dir !== 'up' && n.dir !== 'down' && n.dir !== 'left' && n.dir !== 'right') {
          throw new PicError(`npc dir must be "up", "down", "left" or "right" (got ${show(n.dir)})`, at);
        }
        dir = n.dir;
      }
      for (const k of ['requires', 'after_flag', 'after_dialogue', 'sets', 'gives', 'gives_name'] as const) {
        if (n[k] !== undefined && typeof n[k] !== 'string') throw new PicError(`npc ${k} must be a string`, at);
      }
      const points = n.points !== undefined ? Math.round(this.num(n.points, at, 'npc points')) : 0;
      this.npcs.push({
        id: a[0],
        view: a[1],
        x,
        y,
        name: a[4],
        description: a[5],
        dialogue: a[6],
        patrolX,
        patrolY,
        dir,
        requires: n.requires as string | undefined,
        afterFlag: n.after_flag as string | undefined,
        afterDialogue: n.after_dialogue as string | undefined,
        sets: n.sets as string | undefined,
        gives: n.gives as string | undefined,
        givesName: n.gives_name as string | undefined,
        points,
      });
      return null;
    });
    def('music', (a, n, at) => {
      arity('music', a, 1, 3, at);
      for (const k of Object.keys(n)) {
        if (k !== 'tempo' && k !== 'loop' && k !== 'title') {
          throw new PicError(`music has no named argument '${k}'`, at);
        }
      }
      const tempo = n.tempo !== undefined ? Math.round(this.num(n.tempo, at, 'music tempo')) : 120;
      if (tempo < 40 || tempo > 300) throw new PicError(`music tempo must be 40-300 BPM (got ${tempo})`, at);
      const loop = n.loop !== undefined ? truthy(n.loop) : true;
      if (n.title !== undefined && typeof n.title !== 'string') throw new PicError('music title must be a string', at);
      const voices: string[] = [];
      for (let i = 0; i < a.length; i++) {
        if (typeof a[i] !== 'string') throw new PicError(`music voice ${i + 1} must be an MML string`, at);
        const mml = a[i] as string;
        try {
          parseMmlTrack(mml, tempo);
        } catch (err) {
          throw new PicError(`music voice ${i + 1}: ${(err as Error).message}`, at);
        }
        voices.push(mml);
      }
      this.music = { voices, tempo, loop, title: n.title as string | undefined };
      return null;
    });
    def('line', (a, n, at) => {
      noNamed('line', n, at);
      this.emit({ kind: 'line', points: this.points(a, at, 'line') });
      this.turtleOp = undefined;
      return null;
    });
    def('rline', (a, n, at) => {
      noNamed('rline', n, at);
      const p = this.rawNumbers(a, at, 'rline');
      if (p.length < 2 || p.length % 2) throw new PicError('rline needs a start x,y followed by dx,dy steps', at);
      const abs = [p[0], p[1]];
      for (let i = 2; i < p.length; i += 2) abs.push(abs[i - 2] + p[i], abs[i - 1] + p[i + 1]);
      this.emit({ kind: 'line', points: this.clampPoints(abs, at, 'rline'), style: 'rel' });
      this.turtleOp = undefined;
      return null;
    });
    const corner = (name: string, xFirst: boolean) =>
      def(name, (a, n, at) => {
        noNamed(name, n, at);
        const p = this.rawNumbers(a, at, name);
        if (p.length < 2) throw new PicError(`${name} needs a start x,y followed by alternating ${xFirst ? 'x and y' : 'y and x'} values`, at);
        let [x, y] = p;
        const abs = [x, y];
        for (let i = 2; i < p.length; i++) {
          if ((i % 2 === 0) === xFirst) x = p[i];
          else y = p[i];
          abs.push(x, y);
        }
        this.emit({ kind: 'line', points: this.clampPoints(abs, at, name), style: xFirst ? 'xcorner' : 'ycorner' });
        this.turtleOp = undefined;
        return null;
      });
    corner('xcorner', true);
    corner('ycorner', false);
    def('fill', (a, n, at) => {
      noNamed('fill', n, at);
      const raw = this.rawNumbers(a, at, 'fill');
      if (raw.length < 2 || raw.length % 2) throw new PicError('fill needs one or more x,y seed points', at);
      const pts: number[] = [];
      for (let i = 0; i < raw.length; i += 2) {
        const x = Math.round(raw[i]);
        const y = Math.round(raw[i + 1]);
        if (x < 0 || y < 0 || x >= PIC_WIDTH || y >= PIC_HEIGHT) this.warn(`fill seed (${x}, ${y}) is off the picture and was skipped`, at);
        else pts.push(x, y);
      }
      if (pts.length) this.emit({ kind: 'fill', points: pts });
      this.turtleOp = undefined;
      return null;
    });
    def('pen', (a, n, at) => {
      noNamed('pen', n, at);
      arity('pen', a, 1, 3, at);
      const size = Math.round(this.num(a[0], at, 'pen size'));
      if (size < 0 || size > 7) throw new PicError(`pen size must be 0-7, got ${size}`, at);
      let shape: PenShape = 'circle';
      let splatter = false;
      for (const v of a.slice(1)) {
        if (v === 'circle') shape = 'circle';
        else if (v === 'rect' || v === 'square' || (isFn(v) && v.name === 'rect')) shape = 'rect';
        else if (v === 'solid') splatter = false;
        else if (v === 'splatter') splatter = true;
        else throw new PicError(`pen options are circle, square, solid, splatter - got ${show(v)}`, at);
      }
      this.splatter = splatter;
      this.emit({ kind: 'pen', size, shape, splatter });
      return null;
    });
    def('plot', (a, n, at) => {
      const pts = this.points(a, at, 'plot');
      let textures: number[] | undefined;
      if (this.splatter) {
        const fixed = n.texture;
        if (fixed !== undefined) {
          const t = Math.round(this.num(fixed, at, 'texture'));
          if (t < 0 || t > MAX_TEXTURE) throw new PicError(`texture must be 0-${MAX_TEXTURE}`, at);
          textures = Array(pts.length / 2).fill(t);
        } else textures = Array.from({ length: pts.length / 2 }, () => Math.floor(this.rng() * (MAX_TEXTURE + 1)));
      }
      for (const k of Object.keys(n)) if (k !== 'texture') throw new PicError(`plot has no named argument '${k}'`, at);
      this.emit(textures ? { kind: 'plot', points: pts, textures } : { kind: 'plot', points: pts });
      this.turtleOp = undefined;
      return null;
    });
    def('seed', (a, n, at) => {
      noNamed('seed', n, at);
      arity('seed', a, 1, 1, at);
      this.rng = makeRng(Math.round(this.num(a[0], at, 'seed')));
      return null;
    });

    // --- solid shapes: painted as horizontal AGI lines, so they cover anything underneath ---
    const spans = (rows: Array<[number, number, number]>) => {
      for (const [y, x1, x2] of rows) {
        if (y < 0 || y >= PIC_HEIGHT) continue;
        const a = Math.max(0, x1);
        const b = Math.min(PIC_WIDTH - 1, x2);
        if (a <= b) this.emit({ kind: 'line', points: [a, y, b, y] });
      }
      this.turtleOp = undefined;
    };
    def('polygon', (a, n, at) => {
      noNamed('polygon', n, at);
      const p = this.rawNumbers(a, at, 'polygon');
      if (p.length < 6 || p.length % 2) throw new PicError('polygon needs at least 3 x,y points', at);
      // Clip to the picture once, so the fill and the outline agree; shapes may run off-canvas.
      const clipped = clipToPicture(p);
      if (clipped.length < 6) return null;
      const pts = clipped.map(Math.round);
      const rows: Array<[number, number, number]> = [];
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 1; i < pts.length; i += 2) {
        minY = Math.min(minY, pts[i]);
        maxY = Math.max(maxY, pts[i]);
      }
      const n2 = pts.length / 2;
      for (let y = minY; y <= maxY; y++) {
        const xs: number[] = [];
        for (let i = 0; i < n2; i++) {
          const [x1, y1] = [pts[2 * i], pts[2 * i + 1]];
          const [x2, y2] = [pts[(2 * i + 2) % pts.length], pts[(2 * i + 3) % pts.length]];
          if ((y1 <= y && y < y2) || (y2 <= y && y < y1)) xs.push(x1 + ((y - y1) * (x2 - x1)) / (y2 - y1));
        }
        xs.sort((u, v) => u - v);
        for (let k = 0; k + 1 < xs.length; k += 2) rows.push([y, Math.ceil(xs[k]), Math.floor(xs[k + 1])]);
      }
      spans(rows);
      // the outline makes the edge pixels match AGI line rasterization exactly
      this.emit({ kind: 'line', points: [...pts, pts[0], pts[1]] });
      return null;
    });
    // Polylines clipped to the picture (not clamped), so they can run off-screen. Points are
    // rounded first like every other drawing command, so on-picture polylines emit exactly the
    // same op as `line`; absurdly far points are capped so the clipping arithmetic can't overflow.
    const clippedPolyline = (name: string, a: Value[], n: Record<string, Value>, at: Loc, closed: boolean) => {
      noNamed(name, n, at);
      const p = this.rawNumbers(a, at, name).map((v) => Math.round(Math.max(-1e6, Math.min(1e6, v))));
      // stroke also takes a single point (a dot), skipped when it is off the picture
      if (!closed && p.length === 2) {
        if (p[0] >= 0 && p[1] >= 0 && p[0] < PIC_WIDTH && p[1] < PIC_HEIGHT) this.emit({ kind: 'line', points: p });
        this.turtleOp = undefined;
        return null;
      }
      if (p.length < 4 || p.length % 2) throw new PicError(closed ? `${name} needs at least 2 x,y points` : `${name} needs at least one x,y point`, at);
      const pts = closed ? [...p, p[0], p[1]] : p;
      const runs: number[][] = [];
      let run: number[] = [];
      const flush = () => {
        if (run.length) runs.push(run);
        run = [];
      };
      for (let i = 0; i + 3 < pts.length; i += 2) {
        const seg = clipSegment(pts[i], pts[i + 1], pts[i + 2], pts[i + 3]);
        if (!seg) {
          flush();
          continue;
        }
        const [x1, x2] = [seg[0], seg[2]].map((v) => Math.max(0, Math.min(PIC_WIDTH - 1, Math.round(v))));
        const [y1, y2] = [seg[1], seg[3]].map((v) => Math.max(0, Math.min(PIC_HEIGHT - 1, Math.round(v))));
        if (run.length && (run[run.length - 2] !== x1 || run[run.length - 1] !== y1)) flush();
        if (!run.length) run.push(x1, y1);
        run.push(x2, y2);
      }
      flush();
      // a closed outline's last piece may run on into its first (it started off-screen mid-edge)
      if (closed && runs.length > 1) {
        const first = runs[0];
        const last = runs[runs.length - 1];
        if (last[last.length - 2] === first[0] && last[last.length - 1] === first[1]) {
          runs[0] = [...last, ...first.slice(2)];
          runs.pop();
        }
      }
      for (const r of runs) this.emit({ kind: 'line', points: r });
      this.turtleOp = undefined;
      return null;
    };
    def('outline', (a, n, at) => clippedPolyline('outline', a, n, at, true));
    def('stroke', (a, n, at) => clippedPolyline('stroke', a, n, at, false));
    def('rect', (a, n, at) => {
      noNamed('rect', n, at);
      const p = this.rawNumbers(a, at, 'rect').map(Math.round);
      if (p.length !== 4) throw new PicError('rect takes x1, y1, x2, y2 (opposite corners)', at);
      const [x1, x2] = p[0] <= p[2] ? [p[0], p[2]] : [p[2], p[0]];
      const [y1, y2] = p[1] <= p[3] ? [p[1], p[3]] : [p[3], p[1]];
      const rows: Array<[number, number, number]> = [];
      for (let y = Math.max(0, y1); y <= Math.min(PIC_HEIGHT - 1, y2); y++) rows.push([y, x1, x2]);
      spans(rows);
      return null;
    });
    def('ellipse', (a, n, at) => {
      noNamed('ellipse', n, at);
      const p = this.rawNumbers(a, at, 'ellipse');
      if (p.length !== 4) throw new PicError('ellipse takes cx, cy, rx, ry', at);
      const [cx, cy, rx, ry] = p;
      if (rx < 0 || ry < 0) throw new PicError('ellipse radii must not be negative', at);
      const rows: Array<[number, number, number]> = [];
      const top = Math.max(0, Math.round(cy - ry));
      const bottom = Math.min(PIC_HEIGHT - 1, Math.round(cy + ry));
      for (let y = top; y <= bottom; y++) {
        const t = ry === 0 ? 0 : (y - cy) / ry;
        if (Math.abs(t) > 1) continue;
        const dx = rx * Math.sqrt(1 - t * t);
        rows.push([y, Math.round(cx - dx), Math.round(cx + dx)]);
      }
      spans(rows);
      return null;
    });

    // --- turtle graphics ---
    const move = (d: number, at: Loc) => {
      const t = this.turtle;
      const rad = (t.heading * Math.PI) / 180;
      const nx = t.x + d * Math.sin(rad);
      const ny = t.y - d * Math.cos(rad);
      if (t.down) this.turtleLine(t.x, t.y, nx, ny, at);
      t.x = nx;
      t.y = ny;
    };
    def(['forward', 'fd'], (a, n, at) => {
      noNamed('forward', n, at);
      arity('forward', a, 1, 1, at);
      move(this.num(a[0], at, 'distance'), at);
      return null;
    });
    def(['back', 'bk'], (a, n, at) => {
      noNamed('back', n, at);
      arity('back', a, 1, 1, at);
      move(-this.num(a[0], at, 'distance'), at);
      return null;
    });
    def(['right', 'rt'], (a, n, at) => {
      noNamed('right', n, at);
      arity('right', a, 1, 1, at);
      this.turtle.heading = (this.turtle.heading + this.num(a[0], at, 'angle')) % 360;
      return null;
    });
    def(['left', 'lt'], (a, n, at) => {
      noNamed('left', n, at);
      arity('left', a, 1, 1, at);
      this.turtle.heading = (this.turtle.heading - this.num(a[0], at, 'angle')) % 360;
      return null;
    });
    def(['heading', 'seth'], (a, n, at) => {
      noNamed('heading', n, at);
      arity('heading', a, 1, 1, at);
      this.turtle.heading = this.num(a[0], at, 'heading') % 360;
      return null;
    });
    def(['penup', 'pu'], (a, n, at) => {
      noNamed('penup', n, at);
      arity('penup', a, 0, 0, at);
      this.turtle.down = false;
      return null;
    });
    def(['pendown', 'pd'], (a, n, at) => {
      noNamed('pendown', n, at);
      arity('pendown', a, 0, 0, at);
      this.turtle.down = true;
      return null;
    });
    def('moveto', (a, n, at) => {
      noNamed('moveto', n, at);
      const p = this.rawNumbers(a, at, 'moveto');
      if (p.length !== 2) throw new PicError('moveto takes x, y', at);
      [this.turtle.x, this.turtle.y] = p;
      this.turtleOp = undefined;
      return null;
    });
    def('lineto', (a, n, at) => {
      noNamed('lineto', n, at);
      const p = this.rawNumbers(a, at, 'lineto');
      if (p.length !== 2) throw new PicError('lineto takes x, y', at);
      this.turtleLine(this.turtle.x, this.turtle.y, p[0], p[1], at);
      [this.turtle.x, this.turtle.y] = p;
      return null;
    });
    def('save_turtle', (a, n, at) => {
      noNamed('save_turtle', n, at);
      arity('save_turtle', a, 0, 0, at);
      this.turtleStack.push({ ...this.turtle });
      return null;
    });
    def('restore_turtle', (a, n, at) => {
      noNamed('restore_turtle', n, at);
      arity('restore_turtle', a, 0, 0, at);
      const t = this.turtleStack.pop();
      if (!t) throw new PicError('restore_turtle without a matching save_turtle', at);
      this.turtle = t;
      this.turtleOp = undefined;
      return null;
    });
    def('turtle_x', () => this.turtle.x);
    def('turtle_y', () => this.turtle.y);
    def('turtle_heading', () => this.turtle.heading);

    // --- functions ---
    const math1 = (name: string, f: (x: number) => number) =>
      def(name, (a, n, at) => {
        noNamed(name, n, at);
        arity(name, a, 1, 1, at);
        return f(this.num(a[0], at, `${name}() argument`));
      });
    const DEG = Math.PI / 180;
    math1('abs', Math.abs);
    math1('floor', Math.floor);
    math1('ceil', Math.ceil);
    math1('round', Math.round);
    math1('sqrt', (x) => Math.sqrt(Math.max(0, x)));
    math1('sin', (d) => Math.sin(d * DEG));
    math1('cos', (d) => Math.cos(d * DEG));
    def('atan2', (a, n, at) => {
      noNamed('atan2', n, at);
      arity('atan2', a, 2, 2, at);
      return Math.atan2(this.num(a[0], at, 'y'), this.num(a[1], at, 'x')) / DEG;
    });
    const minmax = (name: string, f: (...x: number[]) => number) =>
      def(name, (a, n, at) => {
        noNamed(name, n, at);
        const nums = this.rawNumbers(a, at, name);
        if (!nums.length) throw new PicError(`${name}() needs at least one number`, at);
        return f(...nums);
      });
    minmax('min', Math.min);
    minmax('max', Math.max);
    def('clamp', (a, n, at) => {
      noNamed('clamp', n, at);
      arity('clamp', a, 3, 3, at);
      const [v, lo, hi] = a.map((x) => this.num(x, at, 'clamp() argument'));
      return Math.min(hi, Math.max(lo, v));
    });
    def('random', (a, n, at) => {
      noNamed('random', n, at);
      arity('random', a, 0, 2, at);
      if (a.length === 0) return this.rng();
      const lo = Math.ceil(this.num(a[0], at, 'random() low'));
      const hi = a.length > 1 ? Math.floor(this.num(a[1], at, 'random() high')) : lo;
      const [l, h] = a.length === 1 ? [0, lo] : [lo, hi];
      if (h < l) throw new PicError(`random(${l}, ${h}): high is below low`, at);
      return l + Math.floor(this.rng() * (h - l + 1));
    });
    def('noise', (a, n, at) => {
      noNamed('noise', n, at);
      arity('noise', a, 1, 2, at);
      return hashNoise(Math.round(this.num(a[0], at, 'noise() seed')), a.length > 1 ? Math.round(this.num(a[1], at, 'noise() index')) : 0);
    });
    def('randf', (a, n, at) => {
      noNamed('randf', n, at);
      arity('randf', a, 2, 2, at);
      const lo = this.num(a[0], at, 'randf() low');
      const hi = this.num(a[1], at, 'randf() high');
      return lo + this.rng() * (hi - lo);
    });
    def('type', (a, n, at) => {
      noNamed('type', n, at);
      arity('type', a, 1, 1, at);
      const t = typeName(a[0]);
      return t === 'boolean' ? 'bool' : t;
    });
    def('len', (a, n, at) => {
      noNamed('len', n, at);
      arity('len', a, 1, 1, at);
      const v = a[0];
      if (Array.isArray(v) || typeof v === 'string') return v.length;
      throw new PicError(`len() needs a list or string, got ${typeName(v)}`, at);
    });
    def('range', (a, n, at) => {
      noNamed('range', n, at);
      arity('range', a, 1, 3, at);
      const nums = a.map((x) => this.num(x, at, 'range() argument'));
      const [lo, hi, step] = nums.length === 1 ? [0, nums[0], 1] : [nums[0], nums[1], nums[2] ?? 1];
      if (step === 0) throw new PicError('range() step cannot be 0', at);
      const out: number[] = [];
      for (let i = lo; step > 0 ? i < hi : i > hi; i += step) {
        out.push(i);
        if (out.length > 100_000) throw new PicError('range() is too long', at);
      }
      return out;
    });
    def('push', (a, n, at) => {
      noNamed('push', n, at);
      arity('push', a, 2, 2, at);
      if (!Array.isArray(a[0])) throw new PicError('push() needs a list first', at);
      if (reaches(a[1], a[0])) throw new PicError('a list cannot contain itself', at);
      a[0].push(a[1]);
      return a[0];
    });
    def('pop', (a, n, at) => {
      noNamed('pop', n, at);
      arity('pop', a, 1, 1, at);
      if (!Array.isArray(a[0])) throw new PicError('pop() needs a list', at);
      if (!a[0].length) throw new PicError('pop() on an empty list', at);
      return a[0].pop()!;
    });
    def('str', (a, n, at) => {
      noNamed('str', n, at);
      arity('str', a, 1, 1, at);
      return show(a[0]);
    });
    def(['log', 'print'], (a) => {
      this.logs.push(`${this.userLoc.file}:${this.userLoc.line}: ${a.map(show).join(' ')}`);
      return null;
    });
    def('error', (a, n, at) => {
      noNamed('error', n, at);
      throw new PicError(a.map(show).join(' ') || 'error()', at);
    });
  }

  private rawNumbers(args: Value[], at: Loc, what: string): number[] {
    const flat: number[] = [];
    const walk = (v: Value) => {
      if (Array.isArray(v)) v.forEach(walk);
      else flat.push(this.num(v, at, `${what} argument`));
    };
    args.forEach(walk);
    return flat;
  }

  /** Turtle segments extend the previous turtle polyline when nothing else was drawn in between. */
  private turtleLine(x1: number, y1: number, x2: number, y2: number, at: Loc) {
    const [ax, ay, bx, by] = this.clampPoints([x1, y1, x2, y2], at, 'turtle');
    const last = this.ops[this.ops.length - 1];
    if (this.turtleOp && last === this.turtleOp && last.kind === 'line') {
      const p = last.points;
      if (p[p.length - 2] === ax && p[p.length - 1] === ay && last.src?.line === this.userLoc.line && (last.delay ?? 0) === this.delayLevel) {
        this.charge();
        p.push(bx, by);
        return;
      }
    }
    this.turtleOp = this.emit({ kind: 'line', points: [ax, ay, bx, by] });
  }
}

// ---------------------------------------------------------------------------
// helpers

export function colorIndex(name: string): number {
  const n = name.toLowerCase();
  const i = (COLOR_NAMES as readonly string[]).indexOf(n);
  return i >= 0 ? i : (COLOR_ALIASES[n] ?? -1);
}

/** Sutherland-Hodgman clip of a closed polygon (flat x,y list) to the picture rectangle. */
function clipToPicture(flat: number[]): number[] {
  let pts: Array<[number, number]> = [];
  for (let i = 0; i < flat.length; i += 2) pts.push([flat[i], flat[i + 1]]);
  const edges: Array<[(p: [number, number]) => boolean, (a: [number, number], b: [number, number]) => [number, number]]> = [
    [(p) => p[0] >= 0, (a, b) => [0, a[1] + ((b[1] - a[1]) * (0 - a[0])) / (b[0] - a[0])]],
    [(p) => p[0] <= PIC_WIDTH - 1, (a, b) => [PIC_WIDTH - 1, a[1] + ((b[1] - a[1]) * (PIC_WIDTH - 1 - a[0])) / (b[0] - a[0])]],
    [(p) => p[1] >= 0, (a, b) => [a[0] + ((b[0] - a[0]) * (0 - a[1])) / (b[1] - a[1]), 0]],
    [(p) => p[1] <= PIC_HEIGHT - 1, (a, b) => [a[0] + ((b[0] - a[0]) * (PIC_HEIGHT - 1 - a[1])) / (b[1] - a[1]), PIC_HEIGHT - 1]],
  ];
  for (const [inside, cross] of edges) {
    const input = pts;
    pts = [];
    for (let i = 0; i < input.length; i++) {
      const cur = input[i];
      const prev = input[(i + input.length - 1) % input.length];
      if (inside(cur)) {
        if (!inside(prev)) pts.push(cross(prev, cur));
        pts.push(cur);
      } else if (inside(prev)) pts.push(cross(prev, cur));
    }
    if (!pts.length) return [];
  }
  return pts.flat();
}

/** Liang-Barsky clip of the segment (x1,y1)-(x2,y2) to the picture; null if it is entirely off it. */
function clipSegment(x1: number, y1: number, x2: number, y2: number): [number, number, number, number] | null {
  const dx = x2 - x1;
  const dy = y2 - y1;
  let t0 = 0;
  let t1 = 1;
  const checks: Array<[number, number]> = [
    [-dx, x1],
    [dx, PIC_WIDTH - 1 - x1],
    [-dy, y1],
    [dy, PIC_HEIGHT - 1 - y1],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return null;
    } else {
      const r = q / p;
      if (p < 0) t0 = Math.max(t0, r);
      else t1 = Math.min(t1, r);
      if (t0 > t1) return null;
    }
  }
  return [x1 + t0 * dx, y1 + t0 * dy, x1 + t1 * dx, y1 + t1 * dy];
}

/** Stateless hash noise in [0, 1) - the same (seed, i) always gives the same value. */
function hashNoise(seed: number, i: number): number {
  let h = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(i + 0x632be5ab, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Does `v` (or any list nested in it) refer to `target`? Used to keep lists acyclic. */
function reaches(v: Value, target: Value[]): boolean {
  if (!Array.isArray(v)) return false;
  return v === target || v.some((x) => reaches(x, target));
}

function truthy(v: Value): boolean {
  return !(v === false || v === null || v === 0 || v === '');
}

function equal(a: Value, b: Value): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => equal(x, b[i]));
  return a === b;
}

function typeName(v: Value): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'list';
  if (isFn(v)) return 'function';
  return typeof v;
}

function show(v: Value): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return `[${v.map(show).join(', ')}]`;
  if (isFn(v)) return `<fn ${v.name}>`;
  if (typeof v === 'number') return String(Math.round(v * 1000) / 1000);
  return String(v);
}

const KNOWN_HINTS: Record<string, string> = {
  goto: "use 'moveto x, y' (no drawing) or 'lineto x, y'",
  setxy: "use 'moveto x, y'",
  setheading: "use 'heading angle'",
  gray: 'colour names: black blue green cyan red magenta brown lightgrey darkgrey lightblue lightgreen lightcyan lightred lightmagenta yellow white',
  def: "define functions with 'fn name(a, b) { … }'",
  to: "define functions with 'fn name(a, b) { … }'",
  var: "declare variables with 'let name = …'",
  const: "declare variables with 'let name = …'",
  elif: "use 'else if'",
};

function suggest(name: string): string {
  const hint = KNOWN_HINTS[name];
  return hint ? ` - ${hint}` : '';
}
