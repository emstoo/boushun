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

test("[TOP-17] a card that a pin covers takes the place the pinned card left, and the other cards stay", () => {
  const hosts = ["a", "b", "c", "d"].map((id) => ({ id, role: "host", label: id }));
  const automatic = computeTopologyLayout(hosts, [], "logical");
  const positions = computeTopologyLayout(hosts, [], "logical", { "logical:a": automatic.c });
  assert.deepEqual({ ...positions }, { a: automatic.c, b: automatic.b, c: automatic.a, d: automatic.d });
});

test("[TOP-17] cards of a rank that pins cover completely move below the pins and push later ranks down", () => {
  const ranked = [{ id: "gateway", role: "gateway", label: "Gateway" }, { id: "a", role: "host", label: "a" }, { id: "b", role: "host", label: "b" }];
  const automatic = computeTopologyLayout(ranked, [], "logical");
  const positions = computeTopologyLayout(ranked, [], "logical", { "logical:a": automatic.gateway });
  assert.deepEqual(overlaps(positions), []);
  assert.ok(positions.gateway.y > automatic.gateway.y);
  assert.ok(positions.b.y > positions.gateway.y);
});

test("[TOP-13] overlapping pins stay where the user put them", () => {
  const pin = { x: 200, y: 200 };
  const positions = computeTopologyLayout(nodes, links, "logical", { "logical:gateway": pin, "logical:host": pin });
  assert.deepEqual([positions.gateway, positions.host], [pin, pin]);
});
