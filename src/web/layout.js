const DEFAULT_NODE_WIDTH = 216;
const DEFAULT_NODE_HEIGHT = 72;
// Free space around a pinned card, so that automatic cards do not touch it.
const PIN_CLEARANCE = 8;

export function computeTopologyLayout(nodes, links, view, savedPositions = {}, options = {}) {
  const width = options.nodeWidth ?? DEFAULT_NODE_WIDTH;
  const height = options.nodeHeight ?? DEFAULT_NODE_HEIGHT;
  const saved = (key) => (Object.hasOwn(savedPositions, key) ? savedPositions[key] : undefined);
  const pins = new Map();
  for (const node of nodes) {
    const pin = saved(`${view}:${node.id}`) ?? saved(node.id);
    if (pin) pins.set(node.id, pin);
  }
  const automatic = view === "physical"
    ? physicalLayout(nodes, links, width, height, pins)
    : view === "services"
      ? servicesLayout(nodes, links, width, height, pins)
      : logicalLayout(nodes, links, width, height, pins);
  const result = positionMap();
  for (const node of nodes) result[node.id] = pins.get(node.id) ?? automatic[node.id];
  return result;
}

// Node ids come from observations, so they can match names that ordinary objects inherit.
function positionMap() {
  return Object.create(null);
}

function physicalLayout(nodes, links, width, height, pins) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const adjacency = new Map(nodes.map((node) => [node.id, new Set()]));
  for (const link of links) {
    if (!byId.has(link.source) || !byId.has(link.target)) continue;
    adjacency.get(link.source).add(link.target);
    adjacency.get(link.target).add(link.source);
  }
  const levels = new Map();
  const roots = [...nodes].sort((a, b) => physicalPriority(a) - physicalPriority(b) || a.label.localeCompare(b.label));
  for (const root of roots) {
    if (levels.has(root.id)) continue;
    const componentOffset = levels.size ? Math.max(...levels.values()) + 2 : 0;
    levels.set(root.id, componentOffset);
    const queue = [root.id];
    while (queue.length) {
      const id = queue.shift();
      for (const neighbor of adjacency.get(id) ?? []) {
        if (levels.has(neighbor)) continue;
        levels.set(neighbor, levels.get(id) + 1);
        queue.push(neighbor);
      }
    }
  }
  return rowsFromLevels(nodes, levels, width, height, 5, pins);
}

function logicalLayout(nodes, links, width, height, pins) {
  const rank = new Map(nodes.map((node) => [node.id, logicalRank(node)]));
  const networkParent = new Map();
  for (const link of links) {
    if (link.relation === "address-membership") networkParent.set(link.target, link.source);
  }
  const sorted = [...nodes].sort((a, b) => {
    const rankDifference = rank.get(a.id) - rank.get(b.id);
    if (rankDifference) return rankDifference;
    return String(networkParent.get(a.id) ?? a.label).localeCompare(String(networkParent.get(b.id) ?? b.label));
  });
  return placeRanked(sorted, rank, width, height, 5, pins);
}

function servicesLayout(nodes, links, width, height, pins) {
  const rank = new Map(nodes.map((node) => [node.id, node.role === "service" ? 2 : node.role === "vip" ? 1 : 0]));
  const parent = new Map();
  for (const link of links) {
    if (link.relation === "serves") parent.set(link.target, link.source);
    if (link.relation === "advertises") parent.set(link.target, link.source);
  }
  const sorted = [...nodes].sort((a, b) => {
    const rankDifference = rank.get(a.id) - rank.get(b.id);
    if (rankDifference) return rankDifference;
    return String(parent.get(a.id) ?? a.label).localeCompare(String(parent.get(b.id) ?? b.label));
  });
  return placeRanked(sorted, rank, width, height, 5, pins);
}

function rowsFromLevels(nodes, levels, width, height, columns, pins) {
  const ranked = [...nodes].sort((a, b) => (levels.get(a.id) ?? 0) - (levels.get(b.id) ?? 0) || a.label.localeCompare(b.label));
  return placeRanked(ranked, levels, width, height, columns, pins);
}

function placeRanked(nodes, ranks, width, height, maxColumns, pins) {
  const groups = new Map();
  for (const node of nodes) {
    const rank = ranks.get(node.id) ?? 0;
    if (!groups.has(rank)) groups.set(rank, []);
    groups.get(rank).push(node);
  }
  const positions = positionMap();
  let y = 42;
  const xGap = width + 32;
  const yGap = height + 48;
  const pinned = [...pins.values()];
  const isFree = (cell) => !pinned.some((pin) =>
    Math.abs(pin.x - cell.x) < width + PIN_CLEARANCE && Math.abs(pin.y - cell.y) < height + PIN_CLEARANCE);
  const rowStart = (columns) => Math.max(40, (Math.max(980, columns * xGap) - columns * xGap) / 2 + 16);
  const rowEnd = rowStart(maxColumns) + maxColumns * xGap;
  for (const [, group] of [...groups.entries()].sort(([a], [b]) => a - b)) {
    // A short group is centered, so its only row has more cells on both sides.
    const columns = Math.min(maxColumns, group.length);
    const cellsBefore = Math.floor((rowStart(columns) - rowStart(maxColumns)) / xGap);
    const startX = rowStart(columns) - cellsBefore * xGap;
    const cellsPerRow = Math.max(cellsBefore + columns, Math.floor((rowEnd - startX) / xGap));
    const cellAt = (index) => ({ x: startX + (index % cellsPerRow) * xGap, y: y + Math.floor(index / cellsPerRow) * yGap });
    const displaced = [];
    const freeCells = [];
    let rows = 0;
    const addRow = () => {
      for (let index = rows * cellsPerRow; index < (rows + 1) * cellsPerRow; index += 1) {
        const cell = cellAt(index);
        const node = group[index - cellsBefore];
        if (node && !pins.has(node.id)) {
          if (isFree(cell)) positions[node.id] = cell;
          else displaced.push({ node, cell });
        } else if (isFree(cell)) freeCells.push(cell);
      }
      rows += 1;
    };
    while (rows * cellsPerRow < cellsBefore + group.length) addRow();
    // A new row moves later groups, so add one only if the group has too few free cells.
    while (freeCells.length < displaced.length) addRow();
    // Only the cards under a pin move, each to the nearest free cell.
    for (const { node, cell } of displaced) {
      const distance = (other) => Math.hypot(other.x - cell.x, other.y - cell.y);
      const nearest = freeCells.reduce((best, other) => (distance(other) < distance(best) ? other : best));
      freeCells.splice(freeCells.indexOf(nearest), 1);
      positions[node.id] = nearest;
    }
    y += rows * yGap + 16;
  }
  return positions;
}

function physicalPriority(node) {
  return ({ gateway: 0, switch: 1, "access-point": 2, scanner: 3 })[node.role] ?? 4;
}

function logicalRank(node) {
  return ({ internet: 0, gateway: 1, network: 2, vip: 3, switch: 3, "access-point": 4, scanner: 4, "kubernetes-node": 4, service: 5 })[node.role] ?? 4;
}
