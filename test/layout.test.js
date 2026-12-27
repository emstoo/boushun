import test from "node:test";
import assert from "node:assert/strict";
import { computeTopologyLayout } from "../src/web/layout.js";

const nodes = [
  { id: "gateway", role: "gateway", label: "Gateway" },
  { id: "switch", role: "switch", label: "Switch" },
  { id: "host", role: "host", label: "Host" },
];
const links = [
  { source: "gateway", target: "switch" },
  { source: "switch", target: "host" },
];

test("[TOP-12] physical layout follows evidenced link depth", () => {
  const positions = computeTopologyLayout(nodes, links, "physical");
  assert.ok(positions.gateway.y < positions.switch.y);
  assert.ok(positions.switch.y < positions.host.y);
});

test("[TOP-12] every view places nodes whose ids match inherited object members", () => {
  const members = ["__proto__", "constructor"].map((id) => ({ id, role: "host", label: id }));
  for (const view of ["physical", "logical", "services"]) {
    const positions = computeTopologyLayout(members, [], view, {});
    for (const { id } of members) assert.ok(Object.hasOwn(positions, id) && Number.isFinite(positions[id].x) && Number.isFinite(positions[id].y), `${view} ${id}`);
  }
});

test("[TOP-13] saved positions are scoped by topology view", () => {
  const positions = computeTopologyLayout(nodes, links, "services", {
    "logical:gateway": { x: 1, y: 2 },
    "services:gateway": { x: 30, y: 40 },
  });
  assert.deepEqual(positions.gateway, { x: 30, y: 40 });
});

const CARD = { width: 216, height: 72 };

function overlaps(positions) {
  const entries = Object.entries(positions);
  return entries.flatMap(([id, a], index) => entries.slice(index + 1)
    .filter(([, b]) => Math.abs(a.x - b.x) < CARD.width && Math.abs(a.y - b.y) < CARD.height)
    .map(([other]) => `${id}/${other}`));
}

test("[TOP-17] automatic cards keep clear of pinned cards in every view", () => {
  const roles = ["gateway", "network", "switch", "scanner", "service", ...Array(12).fill("host")];
  const crowd = roles.map((role, index) => ({ id: `node-${index}`, role, label: `Node ${String(index).padStart(2, "0")}` }));
  for (const view of ["physical", "logical", "services"]) {
    const automatic = computeTopologyLayout(crowd, [], view);
    assert.deepEqual(overlaps(automatic), []);
    // Pin the first card halfway over each other card in turn.
    for (const { id } of crowd.slice(1)) {
      const pin = { x: automatic[id].x + 90, y: automatic[id].y + 30 };
      const positions = computeTopologyLayout(crowd, [], view, { [`${view}:node-0`]: pin });
      assert.deepEqual(positions["node-0"], pin);
      assert.deepEqual(overlaps(positions), [], `${view} ${id}`);
    }
  }
});

test("[TOP-17] automatic cards avoid several pins in linked groups, and pins of other views do not matter", () => {
  const crowd = Array.from({ length: 24 }, (_, index) => ({
    id: `node-${index}`, role: ["gateway", "switch", "vip", "service"][index] ?? (index % 5 ? "host" : "service"), label: `Node ${String(index).padStart(2, "0")}`,
  }));
  const connections = crowd.slice(1).map(({ id }, index) => ({
    source: `node-${Math.floor(index / 4)}`, target: id, relation: ["serves", "address-membership", "advertises"][index % 3],
  }));
  for (const view of ["physical", "logical", "services"]) {
    const automatic = computeTopologyLayout(crowd, connections, view);
    const other = view === "logical" ? "services" : "logical";
    assert.deepEqual(computeTopologyLayout(crowd, connections, view, { [`${other}:node-5`]: automatic["node-6"] }), automatic);
    // Two of the pins overlap, and "node-4" is pinned with a key without a view.
    const pins = {
      [`${view}:node-1`]: { x: automatic["node-9"].x + 100, y: automatic["node-9"].y },
      [`${view}:node-2`]: { x: automatic["node-9"].x + 120, y: automatic["node-9"].y + 20 },
      [`${view}:node-3`]: { x: automatic["node-14"].x + 60, y: automatic["node-14"].y + 60 },
      "node-4": automatic["node-20"],
    };
    const positions = computeTopologyLayout(crowd, connections, view, pins);
    assert.deepEqual(overlaps(positions), ["node-1/node-2"], view);
    assert.deepEqual(positions["node-4"], automatic["node-20"]);
  }
});

test("[TOP-17] a card that a pin covers takes the place the pinned card left, and the other cards stay", () => {
  const hosts = ["a", "b", "c", "d"].map((id) => ({ id, role: "host", label: id }));
  const automatic = computeTopologyLayout(hosts, [], "logical");
  const positions = computeTopologyLayout(hosts, [], "logical", { "logical:a": automatic.c });
  assert.deepEqual({ ...positions }, { a: automatic.c, b: automatic.b, c: automatic.a, d: automatic.d });
});

test("[TOP-17] a card that moved away from a pin stays when another card is pinned elsewhere", () => {
  const hosts = ["a", "b", "c", "d"].map((id) => ({ id, role: "host", label: id }));
  const automatic = computeTopologyLayout(hosts, [], "logical");
  const pins = { "logical:b": automatic.d };
  const first = computeTopologyLayout(hosts, [], "logical", pins);
  const second = computeTopologyLayout(hosts, [], "logical", { ...pins, "logical:a": { x: 40, y: 900 } });
  assert.notDeepEqual(first.d, automatic.d);
  assert.deepEqual([second.c, second.d], [first.c, first.d]);
});

test("[TOP-17] a covered card moves sideways in its row if there is space, and later ranks stay", () => {
  const ranked = [{ id: "gateway", role: "gateway", label: "Gateway" }, { id: "a", role: "host", label: "a" }, { id: "b", role: "host", label: "b" }];
  const automatic = computeTopologyLayout(ranked, [], "logical");
  const positions = computeTopologyLayout(ranked, [], "logical", { "logical:a": automatic.gateway });
  assert.deepEqual(overlaps(positions), []);
  assert.equal(positions.gateway.y, automatic.gateway.y);
  assert.deepEqual(positions.b, automatic.b);
});

test("[TOP-17] two cards under one pin move below it if only one of them has a free cell in the row", () => {
  const hosts = Array.from({ length: 5 }, (_, index) => ({ id: `h${index}`, role: "host", label: `h${index}` }));
  const automatic = computeTopologyLayout(hosts, [], "logical");
  const positions = computeTopologyLayout(hosts, [], "logical", { "logical:h4": { x: automatic.h0.x + 124, y: automatic.h0.y } });
  assert.deepEqual([positions.h0, positions.h1], [automatic.h0, automatic.h1].map(({ x, y }) => ({ x, y: y + 120 })));
});

test("[TOP-17] a centered card uses the free cell on its left before a farther one or a new row", () => {
  const ranked = [{ id: "gateway", role: "gateway", label: "Gateway" }, ...["a", "b", "c"].map((id) => ({ id, role: "host", label: id }))];
  const automatic = computeTopologyLayout(ranked, [], "logical");
  const near = { x: automatic.gateway.x + 124, y: automatic.gateway.y };
  const pins = { "logical:a": near };
  for (const more of [{}, { "logical:b": { x: near.x + 372, y: near.y } }]) {
    const positions = computeTopologyLayout(ranked, [], "logical", { ...pins, ...more });
    assert.deepEqual(positions.gateway, { x: automatic.gateway.x - 248, y: automatic.gateway.y });
    assert.deepEqual(positions.c, automatic.c);
  }
});

test("[TOP-12] five cards stay in one row with a fractional card width", () => {
  const hosts = Array.from({ length: 5 }, (_, index) => ({ id: `h${index}`, role: "host", label: `h${index}` }));
  const positions = computeTopologyLayout(hosts, [], "logical", {}, { nodeWidth: 216.015 });
  assert.deepEqual(new Set(Object.values(positions).map(({ y }) => y)), new Set([42]));
});

test("[TOP-17] a group of four uses the fifth cell of its row, also with a fractional card width", () => {
  const ranked = [{ id: "gateway", role: "gateway", label: "Gateway" }, ...["a", "b", "c", "d"].map((id) => ({ id, role: "host", label: id }))];
  for (const nodeWidth of [216, 216.015]) {
    const automatic = computeTopologyLayout(ranked, [], "logical", {}, { nodeWidth });
    const { d } = computeTopologyLayout(ranked, [], "logical", { "logical:gateway": automatic.d }, { nodeWidth });
    assert.deepEqual([Math.round(d.x), d.y], [1032, automatic.d.y]);
  }
});

test("[TOP-17] a covered card moves below its row if the pins fill it, and later ranks move down", () => {
  const pinned = Array.from({ length: 6 }, (_, index) => ({ id: `pin-${index}`, role: "host", label: `Pin ${index}` }));
  const ranked = [{ id: "gateway", role: "gateway", label: "Gateway" }, ...pinned, { id: "host", role: "host", label: "Zebra" }];
  const automatic = computeTopologyLayout(ranked, [], "logical");
  const pins = Object.fromEntries(pinned.map(({ id }, index) => [`logical:${id}`, { x: 5 + index * 218, y: automatic.gateway.y }]));
  const positions = computeTopologyLayout(ranked, [], "logical", pins);
  assert.deepEqual(overlaps(positions), []);
  assert.ok(positions.gateway.y > automatic.gateway.y);
  assert.ok(positions.host.y > positions.gateway.y);
});

test("[TOP-17] automatic cards leave a small space around a pinned card", () => {
  const pair = [{ id: "a", role: "host", label: "a" }, { id: "b", role: "host", label: "b" }];
  const { b } = computeTopologyLayout(pair, [], "logical");
  const place = (gap) => computeTopologyLayout(pair, [], "logical", { "logical:a": { x: b.x - CARD.width - gap, y: b.y } }).b;
  assert.deepEqual(place(8), b);
  assert.notDeepEqual(place(7), b);
  const placeBelow = (gap) => computeTopologyLayout(pair, [], "logical", { "logical:a": { x: b.x, y: b.y + CARD.height + gap } }).b;
  assert.deepEqual(placeBelow(8), b);
  assert.notDeepEqual(placeBelow(7), b);
});

test("[TOP-12] cards without pins are placed in centered rows of at most five", () => {
  const hosts = Array.from({ length: 6 }, (_, index) => ({ id: `h${index}`, role: "host", label: `h${index}` }));
  const positions = computeTopologyLayout([{ id: "gateway", role: "gateway", label: "Gateway" }, ...hosts], [], "logical");
  assert.deepEqual({ ...positions }, {
    gateway: { x: 382, y: 42 },
    h0: { x: 40, y: 178 }, h1: { x: 288, y: 178 }, h2: { x: 536, y: 178 }, h3: { x: 784, y: 178 }, h4: { x: 1032, y: 178 },
    h5: { x: 40, y: 298 },
  });
});

test("[TOP-13] overlapping pins stay where the user put them", () => {
  const pin = { x: 200, y: 200 };
  const positions = computeTopologyLayout(nodes, links, "logical", { "logical:gateway": pin, "logical:host": pin });
  assert.deepEqual([positions.gateway, positions.host], [pin, pin]);
});
