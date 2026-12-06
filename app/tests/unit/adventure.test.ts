import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checkExit,
  compositeItems,
  createGameState,
  deserializeGameState,
  runParserCommand,
  serializeGameState,
  visibleItems,
} from '../../src/engine/adventure.ts';
import { execute, executeScreens } from '../../src/engine/execute.ts';
import { compile, parse, PicError } from '../../src/lang/index.ts';

const stdlib = parse(readFileSync('app/src/lang/stdlib.pic', 'utf8'), 'stdlib.pic');

function loadRoom(id: string, opts?: { flags?: Iterable<string>; inventory?: Iterable<string> }) {
  const path = `scenes/${id}.pic`;
  const r = compile(readFileSync(path, 'utf8'), { file: path, prelude: stdlib, ...opts });
  return {
    result: r,
    room: {
      title: r.title ?? id,
      hotspots: r.hotspots,
      exits: r.exits,
      items: r.items,
      actions: r.actions,
    },
  };
}

describe('playable 3-room Sierra AGI mini-quest', () => {
  it('completes the full Forest Clearing → Torchlit Keep → Crystal Vault puzzle loop for 20 points', () => {
    const clearing = loadRoom('custom/forest-clearing');
    const keep = loadRoom('custom/torchlit-keep');
    const vault = loadRoom('custom/crystal-vault');
    const game = createGameState();

    // 1. In Forest Clearing: brass key is visible; taking from far away asks to move closer
    expect(visibleItems(clearing.room.items, game).map((i) => i.id)).toEqual(['brass-key']);
    const tooFar = runParserCommand('take key', clearing.room, game, { x: 80, y: 160 });
    expect(tooFar.message).toContain('closer');
    expect(game.score).toBe(0);

    // Move next to the boulder and pick up the brass key (+5 pts)
    const takeKey = runParserCommand('get brass key', clearing.room, game, { x: 58, y: 80 });
    expect(takeKey.scored).toBe(5);
    expect(game.score).toBe(5);
    expect(game.inventory.has('brass-key')).toBe(true);
    expect(visibleItems(clearing.room.items, game)).toEqual([]);

    // Step onto north trail exit → transitions to Torchlit Keep
    const toKeep = checkExit(clearing.room.exits, { x: 78, y: 41 }, game);
    expect(toKeep).toMatchObject({ kind: 'transition', exit: { target: 'custom/torchlit-keep' } });

    // 2. In Torchlit Keep: north portcullis is initially locked
    const blockedGate = checkExit(keep.room.exits, { x: 76, y: 109 }, game);
    expect(blockedGate?.kind).toBe('blocked');
    const tryUnlockEarly = runParserCommand('unlock gate', keep.room, game);
    expect(tryUnlockEarly.message).toContain('gate key');

    // Open chest with brass key → gets Iron Gate Key (+5 pts)
    const openChest = runParserCommand('open chest', keep.room, game);
    expect(openChest.scored).toBe(5);
    expect(game.score).toBe(10);
    expect(game.inventory.has('gate-key')).toBe(true);

    // Unlock portcullis with gate key (+5 pts), now north exit transitions to Crystal Vault
    const unlockGate = runParserCommand('use key on gate', keep.room, game);
    expect(unlockGate.scored).toBe(5);
    expect(game.score).toBe(15);
    const toVault = checkExit(keep.room.exits, { x: 76, y: 109 }, game);
    expect(toVault).toMatchObject({ kind: 'transition', exit: { target: 'custom/crystal-vault' } });

    // 3. In Crystal Vault: Golden Crown renders on pedestal until taken (+5 pts → 20 total!)
    const { visual, priority } = executeScreens(vault.result.ops);
    const base = visual.toRGBA(new Uint8ClampedArray(160 * 168 * 4));
    const withCrown = visual.toRGBA(new Uint8ClampedArray(160 * 168 * 4));
    compositeItems(withCrown, priority, vault.room.items, game, 0);
    expect(Buffer.from(withCrown).equals(Buffer.from(base))).toBe(false);

    const takeCrown = runParserCommand('take crown', vault.room, game, { x: 76, y: 120 });
    expect(takeCrown.scored).toBe(5);
    expect(game.score).toBe(20);
    expect(takeCrown.message).toContain('Victory');

    // Inventory lists all 3 items and score
    const inv = runParserCommand('inv', vault.room, game);
    expect(inv.title).toContain('20');
    expect(inv.message).toContain('Brass Key');
    expect(inv.message).toContain('Iron Gate Key');
    expect(inv.message).toContain('Golden Crown');

    // Reset command signals reset
    expect(runParserCommand('reset', vault.room, game).reset).toBe(true);
  });
});

describe('dynamic room visuals driven by adventure flags', () => {
  it('evaluates flag() and has() builtins and tracks dynamic compilation', () => {
    const src = `
      scene "Flag Test"
      color flag("lit") ? yellow : black
      rect 0, 0, 159, 167
      if has("ruby") {
        color red
        rect 70, 70, 90, 90
      }
    `;
    const base = compile(src, { file: 'flag-test.pic' });
    expect(base.dynamic).toBe(true);
    const lit = compile(src, { file: 'flag-test.pic', flags: ['lit'] });
    const withRuby = compile(src, { file: 'flag-test.pic', flags: ['lit'], inventory: ['ruby'] });

    const baseFb = execute(base.ops);
    const litFb = execute(lit.ops);
    const rubyFb = execute(withRuby.ops);
    expect(baseFb.get(10, 10)).toBe(0); // black
    expect(litFb.get(10, 10)).toBe(14); // yellow
    expect(litFb.get(80, 80)).toBe(14); // yellow
    expect(rubyFb.get(80, 80)).toBe(4); // red

    const staticScene = compile('color blue\nrect 0, 0, 10, 10', { file: 'static.pic' });
    expect(staticScene.dynamic).toBe(false);

    expect(() => compile('flag(123)', { file: 'bad.pic' })).toThrow(PicError);
    expect(() => compile('has(true)', { file: 'bad.pic' })).toThrow(PicError);
  });

  it('visually updates Torchlit Keep, Crystal Vault, Forest Clearing, and Starship Bridge on puzzle flags', () => {
    // Torchlit Keep: chest opens & portcullis raises
    const keepClosed = loadRoom('custom/torchlit-keep');
    const keepChestOpen = loadRoom('custom/torchlit-keep', { flags: ['chest-open'] });
    const keepAllOpen = loadRoom('custom/torchlit-keep', { flags: ['chest-open', 'gate-open'] });
    expect(keepClosed.result.dynamic).toBe(true);
    const hClosed = execute(keepClosed.result.ops).hash();
    const hChest = execute(keepChestOpen.result.ops).hash();
    const hAll = execute(keepAllOpen.result.ops).hash();
    expect(hChest).not.toBe(hClosed);
    expect(hAll).not.toBe(hChest);
    expect(keepAllOpen.room.hotspots.some((h) => h.name === 'Open Archway')).toBe(true);
    expect(keepAllOpen.room.hotspots.some((h) => h.name === 'Open Chest')).toBe(true);

    // Crystal Vault: light beam appears once crown is taken
    const vaultBefore = loadRoom('custom/crystal-vault');
    const vaultAfter = loadRoom('custom/crystal-vault', { flags: ['taken:golden-crown'] });
    expect(execute(vaultAfter.result.ops).hash()).not.toBe(execute(vaultBefore.result.ops).hash());

    // Forest Clearing: boulder and trail hotspot descriptions update dynamically
    const clearingBefore = loadRoom('custom/forest-clearing');
    const clearingAfter = loadRoom('custom/forest-clearing', { flags: ['taken:brass-key', 'gate-open'] });
    expect(clearingBefore.room.hotspots.find((h) => h.name === 'Grey Boulder')?.description).toContain('glints');
    expect(clearingAfter.room.hotspots.find((h) => h.name === 'Grey Boulder')?.description).toContain('damp moss');
    expect(clearingAfter.room.hotspots.find((h) => h.name === 'North Trail')?.description).toContain('stands open');

    // Starship Bridge: warp streaks & green console appear when warp-ready is set
    const bridgeBefore = loadRoom('custom/starship-bridge');
    const bridgeAfter = loadRoom('custom/starship-bridge', { flags: ['warp-ready'] });
    expect(execute(bridgeAfter.result.ops).hash()).not.toBe(execute(bridgeBefore.result.ops).hash());
    expect(bridgeAfter.room.hotspots.find((h) => h.name === 'Command Console')?.description).toContain('COURSE LOCKED');
  });

  it('handles "use <item> on <target>" validation and GameState persistence round-trip', () => {
    const keep = loadRoom('custom/torchlit-keep');
    const game = createGameState();

    // Trying to use an item not carried
    const notCarried = runParserCommand('use banana on chest', keep.room, game);
    expect(notCarried.message).toContain("aren't carrying");
    expect(notCarried.stateChanged).toBeFalsy();

    // Carrying the wrong key for the gate
    game.inventory.set('brass-key', 'Brass Key');
    const wrongItem = runParserCommand('use brass key on gate', keep.room, game);
    expect(wrongItem.message).toContain("doesn't seem to work");
    expect(wrongItem.stateChanged).toBeFalsy();

    // Carrying the right key opens the chest and marks stateChanged
    const ok = runParserCommand('use brass key on chest', keep.room, game);
    expect(ok.scored).toBe(5);
    expect(ok.stateChanged).toBe(true);
    expect(game.flags.has('chest-open')).toBe(true);

    // Serialize & deserialize round-trip
    const saved = serializeGameState(game);
    const restored = deserializeGameState(saved);
    expect(restored.score).toBe(5);
    expect(restored.flags.has('chest-open')).toBe(true);
    expect(restored.inventory.get('gate-key')).toBe('Iron Gate Key');

    // Corrupted JSON falls back cleanly to empty state
    expect(deserializeGameState('{bad json').score).toBe(0);
  });
});
