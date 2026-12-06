// Export PicScript scenes to real Sierra AGI v2 PICTURE binary files (loadable in AGI Studio,
// WinAGI, and ScummVM), or decode an existing AGI v2 PICTURE binary.
//
//   pnpm export:agi <scene.pic>... [--variant <name>|all] [--out <dir>] [--name <slug>]
//                                  [--ext <agi|pic>] [--remap auto|trace|drop] [--no-optimize]
//   pnpm export:agi --decode <file.agi> [--pic] [--out <dir>] [--name <slug>] [--scale <n>]
//   pnpm import:agi <file.agi> [--out <dir>] [--name <slug>]
//
// Writes <out>/<name>[-<variant>].<ext> (default extension: .agi, to avoid colliding with
// PicScript .pic sources; use --ext pic if your AGI editor expects .pic).
// Every export is round-trip decoded and verified against the engine (0 differing pixels on both
// visual and priority screens, except under --remap drop).
//
// Exit codes: 0 ok, 1 compile/verify failure, 2 bad arguments.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { decompileAgiPicture, decodeAgiPicture, encodeAgiPicture, type RemapStrategy } from '../src/engine/agi-binary.ts';
import { executeScreens, hasPriorityOps } from '../src/engine/execute.ts';
import { compileProgram, declaredVariants, DEFAULT_VARIANT, formatDiagnostic, parse, PicError } from '../src/lang/index.ts';
import { writePanelsPng } from './lib/png.ts';
import { stdlib } from './lib/stdlib.ts';

interface Args {
  files: string[];
  variant?: string;
  out: string;
  name?: string;
  ext: string;
  remap: RemapStrategy;
  optimize: boolean;
  decode?: string;
  pic: boolean;
  scale: number;
}

class UsageError extends Error {}

function parseArgs(argv: string[]): Args {
  const a: Args = { files: [], out: 'out', ext: 'agi', remap: 'auto', optimize: true, pic: false, scale: 2 };
  const value = (i: number, name: string) => {
    const v = argv[i];
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${name} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--') continue;
    if (v === '--variant') a.variant = value(++i, '--variant');
    else if (v === '--out') a.out = value(++i, '--out');
    else if (v === '--name') {
      a.name = value(++i, '--name');
      if (!/^[\w.-]+$/.test(a.name) || /^\.+$/.test(a.name)) throw new UsageError('--name may only use letters, digits, - _ and .');
    } else if (v === '--ext') {
      a.ext = value(++i, '--ext').replace(/^\./, '');
      if (!/^[\w-]+$/.test(a.ext)) throw new UsageError('--ext must be letters, digits, - or _');
    } else if (v === '--remap') {
      const r = value(++i, '--remap');
      if (r !== 'auto' && r !== 'trace' && r !== 'drop') throw new UsageError("--remap must be 'auto', 'trace' or 'drop'");
      a.remap = r;
    } else if (v === '--no-optimize') a.optimize = false;
    else if (v === '--pic') a.pic = true;
    else if (v === '--decode') a.decode = value(++i, '--decode');
    else if (v === '--scale') {
      const raw = value(++i, '--scale');
      if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 16) throw new UsageError('--scale must be 1-16');
      a.scale = Number(raw);
    } else if (v === '--help' || v === '-h') {
      console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
      process.exit(0);
    } else if (v.startsWith('-')) throw new UsageError(`unknown option '${v}' (try --help)`);
    else a.files.push(v);
  }
  if (a.decode) {
    if (a.files.length) throw new UsageError('--decode takes one binary file, not scene files');
    return a;
  }
  if (!a.files.length) throw new UsageError('no scene files given (try --help)');
  if (a.name && a.files.length > 1) throw new UsageError('--name only works with a single scene');
  return a;
}

let args: Args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (e) {
  if (!(e instanceof UsageError)) throw e;
  console.error(`export-agi: ${e.message}`);
  process.exit(2);
}

if (args.decode) {
  if (!existsSync(args.decode)) {
    console.error(`error: ${args.decode}: no such file`);
    process.exit(1);
  }
  const bytes = new Uint8Array(readFileSync(args.decode));
  const stem = args.name ?? basename(args.decode, extname(args.decode));
  const decompiled = decompileAgiPicture(bytes, { title: stem, sourceName: basename(args.decode) });
  const { visual, priority } = executeScreens(decompiled.ops);
  mkdirSync(args.out, { recursive: true });
  const visPath = join(args.out, `${stem}-decoded.png`);
  writePanelsPng(visPath, [{ fb: visual }], args.scale);
  let line = `${visPath}  decoded ${bytes.length} bytes → ${decompiled.ops.length} ops`;
  if (hasPriorityOps(decompiled.ops)) {
    const priPath = join(args.out, `${stem}-decoded-priority.png`);
    writePanelsPng(priPath, [{ fb: priority }], args.scale);
    line += `  (priority: ${priPath})`;
  }
  if (args.pic) {
    const check = compileProgram(parse(decompiled.source, `${stem}.pic`), { prelude: stdlib() });
    const reExec = executeScreens(check.ops);
    const vDiff = visual.diffCount(reExec.visual);
    const pDiff = priority.diffCount(reExec.priority);
    if (vDiff > 0 || pDiff > 0) {
      console.error(`error: decompiled PicScript round-trip mismatch (${vDiff} visual px, ${pDiff} priority px)`);
      process.exit(1);
    }
    const picPath = join(args.out, `${stem}.pic`);
    writeFileSync(picPath, decompiled.source, 'utf8');
    line += `\n    decompiled PicScript: ${picPath} (verified 0 px diff)`;
  }
  console.log(line);
  process.exit(0);
}

mkdirSync(args.out, { recursive: true });
let failed = false;

for (const file of args.files) {
  if (!existsSync(file)) {
    console.error(`error: ${file}: no such file`);
    failed = true;
    continue;
  }
  const source = readFileSync(file, 'utf8');
  const name = args.name ?? basename(file, '.pic');
  let program;
  try {
    program = parse(source, file);
  } catch (e) {
    if (!(e instanceof PicError)) throw e;
    console.error(`error: ${e.message}`);
    failed = true;
    continue;
  }
  const declared = declaredVariants(program);
  const all = declared.length ? declared : [DEFAULT_VARIANT];
  const variants = args.variant === 'all' ? all : [args.variant ?? all[0]];

  for (const variant of variants) {
    let r;
    try {
      r = compileProgram(program, { variant, prelude: stdlib() });
    } catch (e) {
      if (!(e instanceof PicError)) throw e;
      console.error(`error: [${variant}] ${e.message}`);
      failed = true;
      continue;
    }
    for (const w of r.warnings) console.log(`warning: ${formatDiagnostic(w)}`);

    const encoded = encodeAgiPicture(r.ops, { remap: args.remap, optimize: args.optimize });
    const suffix = variants.length > 1 || args.variant ? `-${variant}` : '';
    const outPath = join(args.out, `${name}${suffix}.${args.ext}`);
    writeFileSync(outPath, encoded.bytes);

    let verifyText = 'remap dropped';
    if (encoded.bakedMode !== 'dropped') {
      const expected = executeScreens(r.ops);
      const decoded = executeScreens(decodeAgiPicture(encoded.bytes));
      const vDiff = expected.visual.diffCount(decoded.visual);
      const pDiff = expected.priority.diffCount(decoded.priority);
      if (vDiff > 0 || pDiff > 0) {
        console.error(`error: ${outPath} round-trip mismatch (${vDiff} visual px, ${pDiff} priority px)`);
        failed = true;
        continue;
      }
      verifyText = 'verified 0 px diff';
    }

    const tags = [encoded.bakedMode, ...(encoded.hasPriority ? ['priority'] : []), verifyText].join(', ');
    console.log(`${outPath}  ${r.title ? `"${r.title}" ` : ''}[${variant}]  ${encoded.bytes.length} bytes  (${tags})`);
  }
}

process.exit(failed ? 1 : 0);
