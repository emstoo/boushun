import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { collectDemo } from "../src/collectors/demo.js";
import { createBoushunServer } from "../src/server.js";

const DAMAGED_ID = "snapshot:damaged";
const SNAPSHOTS_PER_IMPORT = 10;

test("[DB-08] damaged records are rejected with their location and without changing state", async (t) => {
  const { baseUrl, directory, store } = await startServer(t);
  const before = await store.read();
  const valid = completeSnapshot("snapshot:valid", 1);
  const [device] = valid.devices;
  const damagedSnapshots = {
    "devices[0]": { devices: [null] },
    "devices[0].addresses[0]": { devices: [{ ...device, interface: "docker0", addresses: [5] }] },
    "devices[0].name": { devices: [{ ...device, name: 1 }] },
    "interfaces[0].addresses[0].address": { interfaces: [{ name: "eth0", state: "UP", addresses: [{}] }] },
    "evidence[0]": { evidence: [null], devices: [] },
    "evidence[0].type": { evidence: [{ id: "evidence:untyped" }] },
    "evidence[0].observedAt": { evidence: [{ id: "evidence:undated", type: "route", observedAt: "yesterday" }] },
    "sources[0]": { sources: [null], devices: [] },
    "discovery.mdns[0].evidenceIds": { discovery: { mdns: [{ responderAddress: "192.168.50.9", evidenceIds: 5 }] } },
    "kubernetes.services[0].addresses": { kubernetes: { services: [{ name: "web", namespace: "default", addresses: 5 }] } },
  };
  for (const [location, patch] of Object.entries(damagedSnapshots)) {
    // An older snapshot is not part of the newest view, but history still reads it.
    const snapshots = [{ ...valid, ...patch, id: DAMAGED_ID }, valid, completeSnapshot("snapshot:newest", 2)];
    await assertRejected({ version: 2, snapshots }, `Snapshot ${DAMAGED_ID} ${location} must be`);
  }

  const damagedOverrides = {
    "merges[0].sourceIds": { merges: [{ sourceIds: 5 }] },
    "splits[0].addresses": { splits: [{ sourceId: "device:a", targetId: "device:b", addresses: 5 }] },
    "audit[0]": { audit: [null] },
    "audit[0].details.splits": { audit: [{ at: valid.observedAt, action: "device.recommended-split", details: { splits: {} } }] },
  };
  for (const [location, overrides] of Object.entries(damagedOverrides)) {
    // The healthy snapshot must not be blamed, and an empty history must not hide the damage.
    await assertRejected({ version: 2, snapshots: [], overrides }, `Database overrides ${location} must be`);
    await assertRejected({ version: 2, snapshots: [valid], overrides }, `Database overrides ${location} must be`);
  }

  await assertRejected({ version: 2, snapshots: [{ ...valid, id: "line\nbreak" }] }, "Every snapshot must have a valid id");
  assert.deepEqual(await store.read(), before);
  assert.deepEqual((await readdir(directory)).filter((name) => name.startsWith("state.backup.")), []);

  async function assertRejected(database, message) {
    for (const [pathname, body] of [
      ["/api/database/import/preview", { database }],
      ["/api/database/import", { database, confirmation: "IMPORT" }],
    ]) {
      const response = await post(`${baseUrl}${pathname}`, body);
      const { error } = await response.json();
      assert.equal(response.status, 400, `${message} (${pathname}): ${error}`);
      assert.ok(error.startsWith(message), `${error} should start with ${message}`);
    }
  }
});

test("[DB-06, DB-08] an accepted import never breaks an endpoint that reads it", async (t) => {
  const { baseUrl } = await startServer(t);
  const newest = completeSnapshot("snapshot:newest", 59);
  const databaseWith = (snapshots, overrides) => ({
    version: 2,
    snapshots: [...snapshots, newest],
    overrides,
    settings: { interfaces: { docker0: { map: true, identity: true, scan: true } }, serviceSchedules: [] },
  });
  const accepts = async (database, label) => {
    const response = await post(`${baseUrl}/api/database/import/preview`, { database });
    const { error } = await response.json();
    assert.ok([200, 400].includes(response.status), `${label}: preview returned ${response.status} ${error}`);
    return response.status === 200;
  };
  const importAndRead = async (database, label) => {
    const imported = await post(`${baseUrl}/api/database/import`, { database, confirmation: "IMPORT" });
    assert.equal(imported.status, 200, `${label}: ${await imported.text()}`);
    const readPaths = [
      "/api/state",
      "/api/mac-timelines",
      "/api/mac-timelines/02:00:00:00:00:01",
      "/api/export",
      "/api/export/inventory.csv",
      "/api/export/ports.csv",
      // Every snapshot is the newest one in its own history view.
      ...database.snapshots.map(({ id }) => `/api/history/${id}`),
      `/api/compare?from=${database.snapshots[0].id}&to=${newest.id}`,
    ];
    for (const pathname of readPaths) {
      const response = await fetch(`${baseUrl}${pathname}`);
      const body = await response.text();
      assert.equal(response.status, 200, `${pathname} after ${label}: ${body.slice(0, 200)}`);
    }
  };

  const snapshot = completeSnapshot(DAMAGED_ID, 0);
  const overrides = completeOverrides();
  await importAndRead(databaseWith([snapshot], overrides), "an undamaged import");

  const accepted = [];
  let rejectedCount = 0;
  for (const { label, damaged } of damagedCopies(snapshot)) {
    if (await accepts(databaseWith([damaged], overrides), label)) accepted.push({ label, damaged });
    else rejectedCount += 1;
  }
  assert.ok(accepted.length > 100 && rejectedCount > 100, `${accepted.length} accepted, ${rejectedCount} rejected`);
  for (let start = 0; start < accepted.length; start += SNAPSHOTS_PER_IMPORT) {
    const batch = accepted.slice(start, start + SNAPSHOTS_PER_IMPORT);
    const snapshots = batch.map(({ damaged }, index) => ({ ...damaged, id: `${DAMAGED_ID}:${index}` }));
    await importAndRead(databaseWith(snapshots, overrides), batch.map(({ label }, index) => `${index}: ${label}`).join(", "));
  }

  for (const { label, damaged } of damagedCopies(overrides)) {
    const database = databaseWith([snapshot], damaged);
    if (await accepts(database, label)) await importAndRead(database, label);
  }
});

test("[DB-08] an identifier named after an object prototype cannot alter shared objects", async (t) => {
  const { baseUrl } = await startServer(t);
  const inherited = Object.getOwnPropertyDescriptors(Object.prototype);
  t.after(() => {
    for (const key of Object.keys(Object.prototype)) delete Object.prototype[key];
  });
  const snapshot = { ...completeSnapshot("snapshot:prototype", 1), devices: [{ id: "__proto__", addresses: ["192.168.50.9"] }] };
  const database = { version: 2, snapshots: [snapshot] };
  for (const pathname of ["/api/database/import/preview", "/api/database/import"]) {
    const response = await post(`${baseUrl}${pathname}`, { database, confirmation: "IMPORT" });
    assert.equal(response.status, 200, await response.text());
  }
  const state = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), inherited);
  assert.equal(Object.hasOwn(state.presence, "__proto__"), true);
});

function completeSnapshot(id, minute) {
  const observedAt = new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  const demo = collectDemo(() => new Date(observedAt), { includeServices: true });
  const [self, router] = demo.devices;
  const evidenceIds = ["evidence:demo:router"];
  const service = {
    name: "web",
    namespace: "default",
    kind: "kubernetes-loadbalancer",
    addresses: ["192.168.50.200"],
    clusterAddresses: ["10.96.0.10"],
    ports: [{ name: "http", protocol: "TCP", port: 80, nodePort: 30_080 }],
    evidenceIds,
  };
  const announcement = { address: router.addresses[0], responderAddress: router.addresses[0], observedAt, source: "mdns", evidenceIds };
  return {
    ...demo,
    id,
    profile: "deep",
    // Two identities share one MAC so that the timeline has labels to compare.
    devices: [
      { ...router, sourceKinds: ["neighbor-cache"], tags: ["core"], manufacturer: "Example", model: "R1", os: "Linux" },
      self,
      { ...router, id: "device:hidden", name: "second", addresses: ["192.168.50.7"], interface: "docker0" },
    ],
    evidence: demo.evidence.filter((item) => item.id === evidenceIds[0]),
    explicitLinks: [{ ...demo.explicitLinks[0], target: self.id }],
    scan: { ...demo.scan, method: "icmp-echo", probes: demo.scan.probes.slice(0, 1) },
    tcpServices: { ...demo.tcpServices, endpoints: demo.tcpServices.endpoints.slice(0, 1) },
    udpServices: { ...demo.udpServices, endpoints: demo.udpServices.endpoints.slice(0, 1) },
    discovery: {
      dhcp: [{ address: "192.168.50.101", hostname: "laptop.demo.test", mac: "02:00:00:00:01:01", source: "dhcp", evidenceIds }],
      mdns: [{ ...announcement, hostname: "camera.local" }],
      ssdp: [{ ...announcement, name: "camera", manufacturer: "Example", model: "C1", source: "ssdp" }],
    },
    kubernetes: {
      available: true,
      nodeStatus: "connected",
      serviceStatus: "connected",
      retrievedAt: observedAt,
      nodes: [{
        name: "node-1",
        addresses: router.addresses,
        roles: ["worker"],
        osImage: "Linux",
        architecture: "amd64",
        conditions: [{ type: "Ready", status: "True", lastHeartbeatTime: observedAt }],
        evidenceIds,
      }],
      services: [service],
    },
    snmp: { targetCount: 1, observations: [{ target: router.addresses[0], name: "gateway", observedAt, evidenceIds }] },
    controller: { services: [{ ...service, id: "service:controller", kind: "controller-service", addresses: self.addresses }] },
    warnings: ["synthetic warning"],
  };
}

function completeOverrides() {
  const at = "2026-01-01T00:00:00.000Z";
  const merge = { id: "merge:1", sourceIds: ["device:router", "device:hidden"], targetId: "device:router", name: "gateway", role: "gateway" };
  const split = { id: "split:1", sourceId: "device:router", targetId: "device:manual:second", addresses: ["192.168.50.7"], name: "second", role: "host" };
  return {
    devices: { "device:self": { name: "probe", role: "scanner", tags: ["local"] } },
    merges: [merge],
    splits: [split],
    audit: [
      { id: "audit:1", at, actor: "local-user", action: "device.recommended-split", details: { splits: [split] } },
      { id: "audit:2", at, actor: "local-user", action: "device.merge", details: merge },
    ],
  };
}

// Yields one copy per field and unexpected value. The unpaired surrogate also stands
// for text that is neither a date nor a number.
function* damagedCopies(original) {
  for (const keys of pathsIn(original)) {
    for (const value of [undefined, null, 5, "\ud800", {}, [null]]) {
      const damaged = structuredClone(original);
      const owner = keys.slice(0, -1).reduce((current, key) => current[key], damaged);
      if (value === undefined && Array.isArray(owner)) continue;
      owner[keys.at(-1)] = value;
      yield { label: `${keys.join(".")} = ${JSON.stringify(value)}`, damaged };
    }
  }
}

// The first element stands for its array; the elements share one shape.
function pathsIn(value, prefix = []) {
  if (value === null || typeof value !== "object") return [];
  const keys = Array.isArray(value) ? (value.length ? [0] : []) : Object.keys(value);
  return keys.flatMap((key) => [[...prefix, key], ...pathsIn(value[key], [...prefix, key])]);
}

function post(url, body) {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

async function startServer(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boushun-database-import-"));
  const { server, store } = await createBoushunServer({
    host: "127.0.0.1",
    port: 0,
    dataDirectory: directory,
    startScheduler: false,
    collector: async () => collectDemo(),
    demo: true,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    // A request that failed after its headers were sent would otherwise block the close.
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, directory, store };
}
