import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { executeScreens } from '../../src/engine/execute.ts';
import { compile, parse } from '../../src/lang/index.ts';

const stdlib = parse(readFileSync('app/src/lang/stdlib.pic', 'utf8'), 'stdlib.pic');

function runMcpSession(requests: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const input = requests.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'app/scripts/mcp-server.ts'], {
    input,
    encoding: 'utf8',
    timeout: 20_000,
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('sci-fi and interior stdlib motifs', () => {
  it('compiles and draws every new sci-fi and interior stdlib function cleanly', () => {
    const src = `
      scene "Sci-Fi & Interior Tour"
      bulkhead 0, 0, 159, 167
      viewport 10, 10, 80, 60
      planet 45, 35, 12, lightred, red, true
      starfield 90, 10, 150, 60, 30
      airlock 28, 70, 24, 140
      console 54, 80, 106, 130
      table 128, 104, 28, 18
      crates 128, 156, 16, 16
    `;
    const r = compile(src, { file: 'tour.pic', prelude: stdlib });
    expect(r.warnings).toEqual([]);
    const { visual } = executeScreens(r.ops);
    // Draws a rich variety of EGA colours across the screen
    const distinct = new Set(visual.pixels);
    expect(distinct.size).toBeGreaterThanOrEqual(8);
  });
});

describe('PicScript stdio MCP server', () => {
  it('handles initialize, tools/list, picscript_stdlib, picscript_lint, picscript_render, and picscript_export_agi', () => {
    const replies = runMcpSession([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'picscript_stdlib', arguments: { search: 'airlock' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'picscript_lint', arguments: { file: 'scenes/custom/starship-bridge.pic' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'picscript_render', arguments: { file: 'scenes/custom/starship-bridge.pic', variant: 'normal', scale: 1 } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'picscript_export_agi', arguments: { file: 'scenes/custom/starship-bridge.pic', variant: 'alert' } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'picscript_render', arguments: { file: 'scenes/custom/starship-bridge.pic', variant: 'normal', scale: 1, flags: ['warp-ready'] } } },
    ]);

    expect(replies).toHaveLength(7);

    // 1. initialize
    expect((replies[0].result as { serverInfo: { name: string } }).serverInfo.name).toBe('agi-stylist-picscript');

    // 2. tools/list
    const tools = (replies[1].result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(tools).toEqual([
      'picscript_render',
      'picscript_lint',
      'picscript_export_agi',
      'picscript_stdlib',
      'picscript_save_scene',
      'picscript_import_agi',
    ]);

    // 3. picscript_stdlib search
    const stdlibJson = JSON.parse((replies[2].result as { content: Array<{ text: string }> }).content[0].text);
    expect(stdlibJson.functions.some((f: { name: string }) => f.name === 'airlock')).toBe(true);

    // 4. picscript_lint
    const lintJson = JSON.parse((replies[3].result as { content: Array<{ text: string }> }).content[0].text);
    expect(lintJson.ok).toBe(true);
    expect(lintJson.errors).toEqual([]);
    expect(lintJson.warnings).toEqual([]);
    expect(lintJson.variants).toEqual(['normal', 'alert']);

    // 5. picscript_render returns metadata + inline PNG image
    const renderContent = (replies[4].result as { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> }).content;
    expect(renderContent).toHaveLength(2);
    const renderMeta = JSON.parse(renderContent[0].text!);
    expect(renderMeta.dynamic).toBe(true);
    expect(renderContent[1].type).toBe('image');
    expect(renderContent[1].mimeType).toBe('image/png');
    const pngBytes = Buffer.from(renderContent[1].data!, 'base64');
    // Valid PNG magic header
    expect([...pngBytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);

    // 6. picscript_export_agi returns verified Sierra AGI v2 binary
    const expJson = JSON.parse((replies[5].result as { content: Array<{ text: string }> }).content[0].text);
    expect(expJson.verified).toBe(true);
    expect(expJson.hasPriority).toBe(true);
    expect(expJson.bakedMode).toBe('remapped-vector');
    expect(expJson.byteLength).toBeGreaterThan(1000);
    const agiBytes = Buffer.from(expJson.base64, 'base64');
    expect(agiBytes.at(-1)).toBe(0xff);

    // 7. picscript_render with adventure flags alters rendered framebuffer hash
    const warpContent = (replies[6].result as { content: Array<{ type: string; text?: string }> }).content;
    const warpMeta = JSON.parse(warpContent[0].text!);
    expect(warpMeta.dynamic).toBe(true);
    expect(warpMeta.hash).not.toBe(renderMeta.hash);

    // 8. picscript_import_agi round-trips exported AGI binary back into verified PicScript + PNG
    const importReplies = runMcpSession([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'picscript_import_agi', arguments: { base64: expJson.base64, title: 'Bridge Alert Imported', scale: 1 } } },
    ]);
    const impContent = (importReplies[1].result as { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> }).content;
    expect(impContent).toHaveLength(2);
    const impMeta = JSON.parse(impContent[0].text!);
    expect(impMeta.verified).toBe(true);
    expect(impMeta.visualDiff).toBe(0);
    expect(impMeta.priorityDiff).toBe(0);
    expect(impMeta.hasPriority).toBe(true);
    expect(impMeta.source).toContain('scene "Bridge Alert Imported"');
    expect(impContent[1].type).toBe('image');
    expect(impContent[1].mimeType).toBe('image/png');
  });
});
