import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formatSnippet } from '../../src/app/picker.ts';
import { decodeShareSource, deserializeDrafts, encodeShareSource, NEW_SCENE_TEMPLATE, serializeDrafts } from '../../src/app/share.ts';
import { buildStandaloneHtml } from '../../src/app/standalone.ts';
import { blamePixel, buildBlameMap } from '../../src/engine/blame.ts';
import { executeScreens } from '../../src/engine/execute.ts';
import { compile, parse } from '../../src/lang/index.ts';

const stdlib = parse(readFileSync('app/src/lang/stdlib.pic', 'utf8'), 'stdlib.pic');

describe('authoring upgrades: Blame Pixel, region snippets, shareable URLs, standalone HTML', () => {
  it('blames the exact PicScript line for visual pixels, remaps, and invisible priority barriers', () => {
    const src = [
      'scene "Blame Test"', // line 1
      'color blue', // line 2
      'rect 0, 0, 159, 167', // line 3
      'color red', // line 4
      'rect 20, 20, 40, 40', // line 5
      'nocolor', // line 6
      'priority 0', // line 7
      'line 0, 100, 159, 100', // line 8
      'nopriority', // line 9
      'remap { red: yellow }', // line 10
    ].join('\n');
    const r = compile(src, { file: 'blame.pic' });
    const map = buildBlameMap(r.ops);

    const skyHit = blamePixel(map, r.ops, 5, 5, 'visual');
    expect(skyHit?.line).toBe(3);
    expect(skyHit?.remappedLine).toBeUndefined();

    const boxHit = blamePixel(map, r.ops, 30, 30, 'visual');
    expect(boxHit?.line).toBe(5);
    expect(boxHit?.remappedLine).toBe(10);

    const priHit = blamePixel(map, r.ops, 80, 100, 'priority');
    expect(priHit?.line).toBe(8);
    expect(blamePixel(map, r.ops, 80, 50, 'priority')).toBeNull();
  });

  it('generates adventure region snippets (hotspot, exit, item, barrier, water)', () => {
    const box = [
      { x: 50, y: 80 },
      { x: 20, y: 40 },
    ];
    expect(formatSnippet('hotspot', box)).toBe('hotspot 20, 40, 50, 80, "Object", "You inspect it closely."');
    expect(formatSnippet('exit', box)).toBe('exit 20, 40, 50, 80, "custom/target-room", 35, 84, "up"');
    expect(formatSnippet('item', box)).toContain('item "new-item", 20, 40,');
    expect(formatSnippet('barrier', box)).toBe('nocolor\npriority 0\nline 50,80  20,40\nnopriority');
    expect(formatSnippet('water', box)).toBe('nocolor\npriority 3\nrect 20, 40, 50, 80\nnopriority');
  });

  it('round-trips PicScript source through shareable URL tokens and draft serialization', async () => {
    const sample = `${NEW_SCENE_TEMPLATE}\n# Unicode test: ★ — é\n`;
    const token = await encodeShareSource(sample);
    expect(token).toMatch(/^[zu]:[A-Za-z0-9_-]+$/);
    const decoded = await decodeShareSource(token);
    expect(decoded).toBe(sample);

    // Also verifies NEW_SCENE_TEMPLATE compiles cleanly with stdlib!
    const compiled = compile(NEW_SCENE_TEMPLATE, { file: 'scratchpad.pic', prelude: stdlib });
    expect(compiled.warnings).toEqual([]);
    expect(compiled.ops.length).toBeGreaterThan(20);

    const drafts = new Map<string, string>([
      ['custom/forest-clearing', 'scene "Edited"\ncolor blue\nrect 0,0,159,167'],
    ]);
    const restored = deserializeDrafts(serializeDrafts(drafts));
    expect(restored.get('custom/forest-clearing')).toBe(drafts.get('custom/forest-clearing'));
    expect(deserializeDrafts('invalid-json').size).toBe(0);
  });

  it('builds a self-contained playable HTML bundle for connected quest rooms', () => {
    const ids = ['custom/forest-clearing', 'custom/torchlit-keep', 'custom/crystal-vault'];
    const rooms = ids.map((id) => {
      const path = `scenes/${id}.pic`;
      const r = compile(readFileSync(path, 'utf8'), { file: path, prelude: stdlib });
      const { visual, priority } = executeScreens(r.ops);
      return {
        id,
        title: r.title ?? id,
        visual,
        priority,
        hotspots: r.hotspots,
        exits: r.exits,
        items: r.items,
        actions: r.actions,
        npcs: r.npcs,
        egoView: r.egoView ?? 'knight',
        customViews: new Map(r.sprites.map((s) => [s.id, s])),
      };
    });
    const html = buildStandaloneHtml(rooms, 'custom/forest-clearing');
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('custom/forest-clearing');
    expect(html).toContain('custom/torchlit-keep');
    expect(html).toContain('custom/crystal-vault');
    expect(html).toContain('"wisp"'); // custom inline sprite from Crystal Vault bundled too!
    expect(html).not.toContain('</script><script>');
  });
});
