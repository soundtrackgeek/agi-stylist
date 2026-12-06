import { hasRequirement, type GameState, type RoomExit } from '../engine/adventure.ts';
import type { EgoDir } from '../engine/ego.ts';

export interface WorldRoomInput {
  id: string;
  title: string;
  exits: readonly RoomExit[];
  itemsCount: number;
  npcsCount: number;
}

export interface WorldNode {
  id: string;
  title: string;
  gx: number;
  gy: number;
  itemsCount: number;
  npcsCount: number;
}

export interface WorldEdge {
  from: string;
  to: string;
  dir?: EgoDir;
  requires?: string;
  bidirectional: boolean;
}

export interface WorldCluster {
  label: string;
  nodes: WorldNode[];
  edges: WorldEdge[];
  cols: number;
  rows: number;
}

export interface WorldGraph {
  clusters: WorldCluster[];
  totalRooms: number;
}

const DIR_DELTA: Record<EgoDir, [number, number]> = {
  up: [0, -1],
  down: [0, 1],
  left: [-1, 0],
  right: [1, 0],
};

/**
 * Automatically build an interconnected World Map graph from all scenes that declare `exit` links.
 * Groups rooms into connected quest clusters and lays each cluster out on a 2D compass grid.
 */
export function buildWorldGraph(rooms: readonly WorldRoomInput[]): WorldGraph {
  const byId = new Map<string, WorldRoomInput>();
  for (const r of rooms) byId.set(r.id, r);

  // Include every room that has exits OR is targeted by an exit
  const connectedIds = new Set<string>();
  const adj = new Map<string, Array<{ target: string; dir?: EgoDir; requires?: string }>>();
  const addAdj = (a: string, b: string, dir?: EgoDir, requires?: string) => {
    let list = adj.get(a);
    if (!list) adj.set(a, (list = []));
    if (!list.some((e) => e.target === b)) list.push({ target: b, dir, requires });
  };

  for (const r of rooms) {
    for (const ex of r.exits) {
      if (!byId.has(ex.target)) continue;
      connectedIds.add(r.id);
      connectedIds.add(ex.target);
      addAdj(r.id, ex.target, ex.dir, ex.requires);
      // Reverse undirected edge for clustering (flip direction)
      const revDir: EgoDir | undefined =
        ex.dir === 'up' ? 'down' : ex.dir === 'down' ? 'up' : ex.dir === 'left' ? 'right' : ex.dir === 'right' ? 'left' : undefined;
      addAdj(ex.target, r.id, revDir);
    }
  }

  const visited = new Set<string>();
  const clusters: WorldCluster[] = [];

  for (const r of rooms) {
    if (!connectedIds.has(r.id) || visited.has(r.id)) continue;
    // BFS to place every room in this connected component on a 2D grid
    const coords = new Map<string, [number, number]>();
    const occupied = new Set<string>();
    const queue: string[] = [r.id];
    visited.add(r.id);
    coords.set(r.id, [0, 0]);
    occupied.add('0,0');

    while (queue.length > 0) {
      const cur = queue.shift()!;
      const [cx, cy] = coords.get(cur)!;
      for (const edge of adj.get(cur) ?? []) {
        if (visited.has(edge.target)) continue;
        visited.add(edge.target);
        const [dx, dy] = edge.dir ? DIR_DELTA[edge.dir] : [1, 0];
        let nx = cx + dx;
        let ny = cy + dy;
        let tries = 0;
        while (occupied.has(`${nx},${ny}`) && tries < 12) {
          nx += dx !== 0 ? dx : 1;
          ny += dy;
          tries++;
        }
        coords.set(edge.target, [nx, ny]);
        occupied.add(`${nx},${ny}`);
        queue.push(edge.target);
      }
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [x, y] of coords.values()) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }

    const nodes: WorldNode[] = [];
    for (const [id, [x, y]] of coords.entries()) {
      const info = byId.get(id)!;
      nodes.push({
        id,
        title: info.title,
        gx: x - minX,
        gy: y - minY,
        itemsCount: info.itemsCount,
        npcsCount: info.npcsCount,
      });
    }

    // Collect deduplicated edges from real declared room exits
    const edges: WorldEdge[] = [];
    const seenPairs = new Set<string>();
    for (const node of nodes) {
      const info = byId.get(node.id)!;
      for (const ex of info.exits) {
        if (!coords.has(ex.target)) continue;
        const pairKey = [node.id, ex.target].sort().join('<>');
        if (seenPairs.has(pairKey)) {
          // If the reverse edge had a lock, preserve it on the existing edge
          const existing = edges.find((e) => [e.from, e.to].sort().join('<>') === pairKey);
          if (existing) {
            existing.bidirectional = true;
            if (!existing.requires && ex.requires) existing.requires = ex.requires;
          }
          continue;
        }
        seenPairs.add(pairKey);
        const targetRoom = byId.get(ex.target)!;
        const back = targetRoom.exits.some((b) => b.target === node.id);
        edges.push({
          from: node.id,
          to: ex.target,
          dir: ex.dir,
          requires: ex.requires,
          bidirectional: back,
        });
      }
    }

    const label = nodes.some((n) => n.id.includes('starship') || n.id.includes('xenon') || n.id.includes('airlock'))
      ? 'Sci-Fi Quest (Starship Arcada)'
      : nodes.some((n) => n.id.includes('forest') || n.id.includes('torchlit') || n.id.includes('crystal'))
        ? 'Fantasy Quest (Daventry)'
        : `Connected Quest (${nodes.length} rooms)`;

    clusters.push({
      label,
      nodes,
      edges,
      cols: maxX - minX + 1,
      rows: maxY - minY + 1,
    });
  }

  return {
    clusters,
    totalRooms: clusters.reduce((s, c) => s + c.nodes.length, 0),
  };
}

const CELL_W = 196;
const CELL_H = 104;
const PAD = 24;

/** Render the interactive retro EGA World Map into `container`. */
export function renderWorldMap(
  container: HTMLElement,
  graph: WorldGraph,
  opts: {
    currentId: string;
    visited: ReadonlySet<string>;
    game: GameState;
  },
  onSelectRoom: (roomId: string) => void,
): void {
  container.innerHTML = '';
  if (graph.clusters.length === 0) {
    const empty = document.createElement('p');
    empty.textContent = 'No connected rooms with exits found.';
    container.append(empty);
    return;
  }

  for (const cluster of graph.clusters) {
    const section = document.createElement('div');
    section.className = 'wm-cluster';
    const h = document.createElement('h3');
    h.textContent = `${cluster.label} · ${cluster.nodes.length} rooms`;
    section.append(h);

    const width = cluster.cols * CELL_W + PAD * 2;
    const height = cluster.rows * CELL_H + PAD * 2;
    const board = document.createElement('div');
    board.className = 'wm-board';
    board.style.width = `${width}px`;
    board.style.height = `${height}px`;

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'wm-lines');
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);

    const nodeCenter = new Map<string, [number, number]>();
    for (const n of cluster.nodes) {
      nodeCenter.set(n.id, [PAD + n.gx * CELL_W + CELL_W / 2, PAD + n.gy * CELL_H + CELL_H / 2]);
    }

    for (const edge of cluster.edges) {
      const a = nodeCenter.get(edge.from);
      const b = nodeCenter.get(edge.to);
      if (!a || !b) continue;
      const locked = !!edge.requires && !hasRequirement(opts.game, edge.requires);
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('x1', String(a[0]));
      line.setAttribute('y1', String(a[1]));
      line.setAttribute('x2', String(b[0]));
      line.setAttribute('y2', String(b[1]));
      line.setAttribute('stroke', locked ? '#ff5555' : '#55ff55');
      line.setAttribute('stroke-width', '3');
      if (locked) line.setAttribute('stroke-dasharray', '6 4');
      svg.append(line);

      if (edge.requires) {
        const mx = (a[0] + b[0]) / 2;
        const my = (a[1] + b[1]) / 2;
        const badge = document.createElement('div');
        badge.className = `wm-lock ${locked ? 'locked' : 'open'}`;
        badge.style.left = `${mx}px`;
        badge.style.top = `${my}px`;
        badge.textContent = locked ? `🔒 ${edge.requires}` : `🔓 ${edge.requires}`;
        board.append(badge);
      }
    }
    board.append(svg);

    for (const node of cluster.nodes) {
      const [cx, cy] = nodeCenter.get(node.id)!;
      const isCurrent = node.id === opts.currentId;
      const isVisited = opts.visited.has(node.id);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `wm-node${isCurrent ? ' current' : ''}${isVisited ? ' visited' : ''}`;
      btn.dataset.room = node.id;
      btn.style.left = `${cx}px`;
      btn.style.top = `${cy}px`;
      btn.onclick = () => onSelectRoom(node.id);

      const title = document.createElement('div');
      title.className = 'wm-node-title';
      title.textContent = node.title;

      const meta = document.createElement('div');
      meta.className = 'wm-node-meta';
      const tags: string[] = [];
      if (isCurrent) tags.push('★ HERE');
      else if (isVisited) tags.push('✓ visited');
      if (node.npcsCount > 0) tags.push(`${node.npcsCount} NPC`);
      if (node.itemsCount > 0) tags.push(`${node.itemsCount} item`);
      meta.textContent = tags.join(' · ') || 'unexplored';

      btn.append(title, meta);
      board.append(btn);
    }

    section.append(board);
    container.append(section);
  }
}
