// Standalone stdio Model Context Protocol (MCP) server for Paint Quest / PicScript.
// Exposes picscript_render, picscript_lint, picscript_export_agi, picscript_stdlib, and
// picscript_save_scene so any MCP-capable agent can author, visually inspect, lint, and
// export Sierra AGI scenes without shelling out manually.
//
// Run: pnpm mcp   (or: node --import tsx app/scripts/mcp-server.ts)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { decompileAgiPicture, decodeAgiPicture, encodeAgiPicture, type RemapStrategy } from '../src/engine/agi-binary.ts';
import { executeScreens, Painter } from '../src/engine/execute.ts';
import { Framebuffer, PIC_HEIGHT, PIC_WIDTH } from '../src/engine/framebuffer.ts';
import { DISPLAY_PALETTES, PALETTE_IDS, type PaletteId } from '../src/engine/palette.ts';
import { compileProgram, declaredVariants, DEFAULT_VARIANT, formatDiagnostic, parse, PicError } from '../src/lang/index.ts';
import { STDLIB_PATH, stdlib } from './lib/stdlib.ts';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

interface RpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: 'picscript_render',
    description: 'Compile a PicScript scene and render it to a 2:1 display-aspect PNG (returned inline as an image for visual inspection, plus optional file output).',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'PicScript source code (provide either source or file).' },
        file: { type: 'string', description: 'Path to an existing .pic scene file relative to the repo root.' },
        variant: { type: 'string', description: 'Variant name to render (defaults to the scene default).' },
        scale: { type: 'integer', minimum: 1, maximum: 8, description: 'Integer scale factor (default 2 = 640×336).' },
        priority: { type: 'boolean', description: 'When true, render the AGI priority (depth) screen instead of the visual screen.' },
        palette: { type: 'string', enum: [...PALETTE_IDS], description: 'Retro display palette (default ega).' },
        flags: { type: 'array', items: { type: 'string' }, description: 'Adventure flags to set when rendering (readable via flag("...")).' },
        inventory: { type: 'array', items: { type: 'string' }, description: 'Inventory item IDs carried when rendering (readable via has("...")).' },
        outPath: { type: 'string', description: 'Optional output PNG file path to write on disk.' },
      },
    },
  },
  {
    name: 'picscript_lint',
    description: 'Compile every variant of a PicScript scene and check for AGI painting mistakes (errors, clamped points, no-op/leaked fills, unpainted canvas, identical variants).',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'PicScript source code (provide either source or file).' },
        file: { type: 'string', description: 'Path to an existing .pic scene file.' },
      },
    },
  },
  {
    name: 'picscript_export_agi',
    description: 'Compile a PicScript scene and export a verified Sierra AGI v2 PICTURE binary resource (.agi/.pic, loadable in AGI Studio, WinAGI, and ScummVM).',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'PicScript source code (provide either source or file).' },
        file: { type: 'string', description: 'Path to an existing .pic scene file.' },
        variant: { type: 'string', description: 'Variant name to export (defaults to first declared).' },
        remap: { type: 'string', enum: ['auto', 'trace', 'drop'], description: 'How to bake PicScript remap blocks (default auto).' },
        flags: { type: 'array', items: { type: 'string' }, description: 'Adventure flags to set when exporting (readable via flag("...")).' },
        inventory: { type: 'array', items: { type: 'string' }, description: 'Inventory item IDs carried when exporting (readable via has("...")).' },
        outPath: { type: 'string', description: 'Optional output file path to write the binary.' },
      },
    },
  },
  {
    name: 'picscript_stdlib',
    description: 'List or search PicScript standard library functions, signatures, and descriptions.',
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Optional case-insensitive filter across function name, section, or doc text.' },
      },
    },
  },
  {
    name: 'picscript_save_scene',
    description: 'Validate (compile all variants) and save a PicScript scene to scenes/custom/<slug>.pic so it appears in the Paint Quest viewer.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Kebab-case filename slug (e.g. "moonlit-harbor").' },
        source: { type: 'string', description: 'Full PicScript scene source.' },
        overwrite: { type: 'boolean', description: 'Allow overwriting an existing custom scene (default false).' },
      },
      required: ['slug', 'source'],
    },
  },
  {
    name: 'picscript_import_agi',
    description: 'Decode a Sierra AGI v2 PICTURE binary (.agi/.pic file or base64) and decompile it to verified, pixel-exact PicScript source + inline PNG preview.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Path to an AGI v2 PICTURE binary file (relative to repo root or absolute).' },
        base64: { type: 'string', description: 'Base64-encoded AGI v2 PICTURE binary bytes (alternative to file).' },
        title: { type: 'string', description: 'Optional scene title for the decompiled PicScript header.' },
        saveSlug: { type: 'string', description: 'Optional kebab-case slug to save the decompiled scene into scenes/custom/<slug>.pic.' },
        overwrite: { type: 'boolean', description: 'Allow overwriting an existing custom scene when saveSlug is set (default false).' },
        scale: { type: 'integer', minimum: 1, maximum: 8, description: 'Integer scale factor for the preview PNG (default 2).' },
      },
    },
  },
];

function resolveSource(args: Record<string, unknown>): { source: string; file: string } {
  const src = typeof args.source === 'string' ? args.source : undefined;
  const file = typeof args.file === 'string' ? args.file : undefined;
  if (src !== undefined) return { source: src, file: file ?? '<mcp>' };
  if (file) {
    const candidate = existsSync(file) ? file : !isAbsolute(file) ? resolve(REPO_ROOT, file) : file;
    if (!existsSync(candidate)) throw new Error(`No such scene file: ${file}`);
    return { source: readFileSync(candidate, 'utf8'), file };
  }
  throw new Error('Provide either "source" or "file"');
}

function framebufferToPngBuffer(fb: Framebuffer, scale: number, paletteId: PaletteId): Buffer {
  const pal = DISPLAY_PALETTES[paletteId].colors;
  const sx = 2 * scale;
  const sy = scale;
  const png = new PNG({ width: PIC_WIDTH * sx, height: PIC_HEIGHT * sy });
  for (let y = 0; y < PIC_HEIGHT; y++) {
    for (let x = 0; x < PIC_WIDTH; x++) {
      const [r, g, b] = pal[fb.get(x, y)];
      for (let dy = 0; dy < sy; dy++) {
        for (let dx = 0; dx < sx; dx++) {
          const off = ((y * sy + dy) * png.width + (x * sx + dx)) * 4;
          png.data[off] = r;
          png.data[off + 1] = g;
          png.data[off + 2] = b;
          png.data[off + 3] = 255;
        }
      }
    }
  }
  return PNG.sync.write(png);
}

function lintSource(source: string, file: string) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  const sourceLines = source.split('\n');
  const total = PIC_WIDTH * PIC_HEIGHT;
  let program;
  try {
    program = parse(source, file);
  } catch (e) {
    if (e instanceof PicError) return { ok: false, errors: [e.message], warnings, notes, variants: [] as string[] };
    throw e;
  }
  const declared = declaredVariants(program);
  const variants = declared.length ? declared : [DEFAULT_VARIANT];
  const hashes = new Map<string, string>();

  for (const variant of variants) {
    let r;
    try {
      r = compileProgram(program, { prelude: stdlib(), variant });
    } catch (e) {
      if (e instanceof PicError) {
        errors.push(`[${variant}] ${e.message}`);
        continue;
      }
      throw e;
    }
    for (const w of r.warnings) warnings.push(`[${variant}] ${formatDiagnostic(w)}`);
    const painter = new Painter();
    painter.touched = new Uint8Array(total);
    const before = new Uint8Array(total);
    for (const op of r.ops) {
      if (op.kind !== 'fill') {
        painter.apply(op);
        continue;
      }
      const priOnly = !painter.enabled && painter.priorityEnabled;
      const buf = priOnly ? painter.priorityFb.pixels : painter.fb.pixels;
      before.set(buf);
      painter.apply(op);
      let painted = 0;
      for (let i = 0; i < total; i++) if (before[i] !== buf[i]) painted++;
      if (op.src && /#\s*lint:\s*ok/.test(sourceLines[op.src.line - 1] ?? '')) continue;
      const where = op.src ? `${op.src.file}:${op.src.line}` : file;
      if (painted === 0) warnings.push(`[${variant}] ${where}: fill painted nothing`);
      else if (painted > total * 0.4) warnings.push(`[${variant}] ${where}: fill flooded ${Math.round((100 * painted) / total)}% of the screen`);
    }
    let unpainted = 0;
    for (let i = 0; i < total; i++) if (!painter.touched[i]) unpainted++;
    if (unpainted > 0) notes.push(`[${variant}] ${unpainted} px of canvas were never painted`);
    hashes.set(variant, painter.fb.hash());
  }

  const seen = new Map<string, string>();
  for (const [v, h] of hashes) {
    if (seen.has(h)) warnings.push(`variants '${seen.get(h)}' and '${v}' render identically`);
    else seen.set(h, v);
  }
  return { ok: errors.length === 0, errors, warnings, notes, variants };
}

function readStdlibCatalogue(search?: string) {
  const lines = readFileSync(STDLIB_PATH, 'utf8').split(/\r?\n/);
  const entries: Array<{ section: string; name: string; signature: string; doc: string }> = [];
  let section = '';
  for (let i = 0; i < lines.length; i++) {
    const sec = /^# (\S[\w -]+)$/.exec(lines[i]);
    if (sec && /^# -{5,}/.test(lines[i - 1] ?? '')) section = sec[1];
    const m = /^fn (\w+)\((.*)\) \{/.exec(lines[i]);
    if (!m) continue;
    const docLines: string[] = [];
    for (let j = i - 1; j >= 0 && lines[j].startsWith('#'); j--) docLines.unshift(lines[j].replace(/^#\s?/, ''));
    entries.push({ section, name: m[1], signature: `${m[1]}(${m[2]})`, doc: docLines.join(' ') });
  }
  if (!search) return entries;
  const q = search.toLowerCase();
  return entries.filter((e) => e.name.toLowerCase().includes(q) || e.section.toLowerCase().includes(q) || e.doc.toLowerCase().includes(q));
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function handleToolCall(name: string, args: Record<string, unknown>) {
  switch (name) {
    case 'picscript_render': {
      const { source, file } = resolveSource(args);
      const scale = Math.max(1, Math.min(8, Math.round(Number(args.scale ?? 2))));
      const priority = Boolean(args.priority);
      const pal = typeof args.palette === 'string' && (PALETTE_IDS as readonly string[]).includes(args.palette) ? (args.palette as PaletteId) : 'ega';
      const program = parse(source, file);
      const variant = typeof args.variant === 'string' ? args.variant : undefined;
      const flags = stringList(args.flags);
      const inventory = stringList(args.inventory);
      const r = compileProgram(program, { prelude: stdlib(), variant, flags, inventory });
      const screens = executeScreens(r.ops);
      const fb = priority ? screens.priority : screens.visual;
      const pngBuf = framebufferToPngBuffer(fb, scale, priority ? 'ega' : pal);
      if (typeof args.outPath === 'string' && args.outPath) {
        mkdirSync(dirname(args.outPath), { recursive: true });
        writeFileSync(args.outPath, pngBuf);
      }
      const meta = {
        title: r.title ?? null,
        variant: r.variant,
        variants: r.variants,
        screen: priority ? 'priority' : 'visual',
        palette: priority ? 'ega' : pal,
        opCount: r.ops.length,
        hash: fb.hash(),
        dynamic: r.dynamic,
        hotspots: r.hotspots.length,
        animations: r.animations.length,
        exits: r.exits.length,
        items: r.items.length,
        warnings: r.warnings.map(formatDiagnostic),
        outPath: typeof args.outPath === 'string' ? args.outPath : null,
      };
      return {
        content: [
          { type: 'text', text: JSON.stringify(meta, null, 2) },
          { type: 'image', data: pngBuf.toString('base64'), mimeType: 'image/png' },
        ],
      };
    }

    case 'picscript_lint': {
      const { source, file } = resolveSource(args);
      const result = lintSource(source, file);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'picscript_export_agi': {
      const { source, file } = resolveSource(args);
      const program = parse(source, file);
      const variant = typeof args.variant === 'string' ? args.variant : undefined;
      const remap = (args.remap === 'trace' || args.remap === 'drop' ? args.remap : 'auto') as RemapStrategy;
      const r = compileProgram(program, { prelude: stdlib(), variant, flags: stringList(args.flags), inventory: stringList(args.inventory) });
      const enc = encodeAgiPicture(r.ops, { remap });
      let verified = false;
      if (enc.bakedMode !== 'dropped') {
        const expected = executeScreens(r.ops);
        const decoded = executeScreens(decodeAgiPicture(enc.bytes));
        verified = expected.visual.diffCount(decoded.visual) === 0 && expected.priority.diffCount(decoded.priority) === 0;
      }
      if (typeof args.outPath === 'string' && args.outPath) {
        mkdirSync(dirname(args.outPath), { recursive: true });
        writeFileSync(args.outPath, enc.bytes);
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                variant: r.variant,
                byteLength: enc.bytes.length,
                opCount: enc.opCount,
                bakedMode: enc.bakedMode,
                hasPriority: enc.hasPriority,
                verified,
                outPath: typeof args.outPath === 'string' ? args.outPath : null,
                base64: Buffer.from(enc.bytes).toString('base64'),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'picscript_stdlib': {
      const search = typeof args.search === 'string' ? args.search : undefined;
      const list = readStdlibCatalogue(search);
      return { content: [{ type: 'text', text: JSON.stringify({ count: list.length, functions: list }, null, 2) }] };
    }

    case 'picscript_save_scene': {
      const slug = typeof args.slug === 'string' ? args.slug : '';
      const source = typeof args.source === 'string' ? args.source : '';
      const overwrite = Boolean(args.overwrite);
      if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error('slug must be kebab-case (lowercase letters, digits, hyphens)');
      const relPath = join('scenes', 'custom', `${slug}.pic`);
      const outPath = join(REPO_ROOT, relPath);
      if (existsSync(outPath) && !overwrite) throw new Error(`${relPath} already exists (pass overwrite: true to replace)`);
      const lint = lintSource(source, relPath);
      if (!lint.ok) throw new Error(`Scene failed compilation:\n${lint.errors.join('\n')}`);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, source.endsWith('\n') ? source : `${source}\n`, 'utf8');
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                saved: outPath,
                viewerUrl: `http://localhost:5250/#/scene/custom/${slug}`,
                variants: lint.variants,
                warnings: lint.warnings,
                notes: lint.notes,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'picscript_import_agi': {
      let bytes: Uint8Array;
      let sourceName: string | undefined;
      if (typeof args.base64 === 'string' && args.base64.length > 0) {
        bytes = new Uint8Array(Buffer.from(args.base64, 'base64'));
        sourceName = 'base64';
      } else if (typeof args.file === 'string' && args.file.length > 0) {
        const candidate = existsSync(args.file) ? args.file : !isAbsolute(args.file) ? resolve(REPO_ROOT, args.file) : args.file;
        if (!existsSync(candidate)) throw new Error(`No such AGI binary file: ${args.file}`);
        bytes = new Uint8Array(readFileSync(candidate));
        sourceName = args.file;
      } else {
        throw new Error('Provide either "file" or "base64"');
      }
      const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
      const decompiled = decompileAgiPicture(bytes, { title, sourceName });
      const expected = executeScreens(decompiled.ops);
      const compiled = compileProgram(parse(decompiled.source, sourceName ?? '<imported>'), { prelude: stdlib() });
      const actual = executeScreens(compiled.ops);
      const visualDiff = expected.visual.diffCount(actual.visual);
      const priorityDiff = expected.priority.diffCount(actual.priority);
      const verified = visualDiff === 0 && priorityDiff === 0;

      let saved: string | null = null;
      if (typeof args.saveSlug === 'string' && args.saveSlug.trim()) {
        const slug = args.saveSlug.trim();
        if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error('saveSlug must be kebab-case (lowercase letters, digits, hyphens)');
        const target = join(REPO_ROOT, 'scenes', 'custom', `${slug}.pic`);
        if (existsSync(target) && !args.overwrite) throw new Error(`Scene already exists: ${target} (pass overwrite: true to replace)`);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, decompiled.source, 'utf8');
        saved = target;
      }

      const scale = Math.max(1, Math.min(8, Math.round(Number(args.scale ?? 2))));
      const pngBuf = framebufferToPngBuffer(expected.visual, scale, 'ega');
      const meta = {
        verified,
        visualDiff,
        priorityDiff,
        byteLength: decompiled.byteLength,
        hasPriority: decompiled.hasPriority,
        stats: decompiled.stats,
        saved,
        source: decompiled.source,
      };
      return {
        content: [
          { type: 'text', text: JSON.stringify(meta, null, 2) },
          { type: 'image', data: pngBuf.toString('base64'), mimeType: 'image/png' },
        ],
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function send(msg: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: RpcRequest;
  try {
    req = JSON.parse(trimmed) as RpcRequest;
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (req.id === undefined) return; // JSON-RPC notification (e.g. notifications/initialized)
  try {
    if (req.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'agi-stylist-picscript', version: '0.1.0' },
        },
      });
    } else if (req.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } });
    } else if (req.method === 'tools/call') {
      const p = req.params ?? {};
      const toolName = String(p.name ?? '');
      const toolArgs = (typeof p.arguments === 'object' && p.arguments !== null ? p.arguments : {}) as Record<string, unknown>;
      try {
        const result = handleToolCall(toolName, toolArgs);
        send({ jsonrpc: '2.0', id: req.id, result });
      } catch (err) {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: { isError: true, content: [{ type: 'text', text: (err as Error).message }] },
        });
      }
    } else if (req.method === 'ping') {
      send({ jsonrpc: '2.0', id: req.id, result: {} });
    } else {
      send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `Method not found: ${req.method}` } });
    }
  } catch (err) {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: (err as Error).message } });
  }
});
