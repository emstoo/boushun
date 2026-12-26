import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { collectDemo } from "../src/collectors/demo.js";
import { collectNetwork } from "../src/collectors/network.js";
import { collectTcpServices } from "../src/collectors/tcp-services.js";
import { collectUdpServices } from "../src/collectors/udp-services.js";
import { createBoushunServer } from "../src/server.js";
import { applyDamage, completeDatabase, completeOverrides, completeSnapshot, damageTo, post } from "./helpers/database-fixture.js";

const DAMAGED_ID = "snapshot:damaged";
const SNAPSHOTS_PER_IMPORT = 10;

test("[DB-08] damaged records are rejected with their location and without changing state", async (t) => {
  const { baseUrl, directory, store } = await startServer(t);
  const before = await store.read();
  const valid = completeSnapshot("snapshot:valid", 1);
  const [device] = valid.devices;
  const damagedSnapshots = {
    "devices[0]": { devices: [null] },
    "devices[0].addresses[0]": { devices: [{ ...device, interface: "docker0", addresses: [{}] }] },
    "devices[0].name": { devices: [{ ...device, name: {} }] },
    "interfaces[0].addresses[0].address": { interfaces: [{ name: "eth0", state: "UP", addresses: [{}] }] },
    "evidence[0]": { evidence: [null], devices: [] },
    "evidence[0].type": { evidence: [{ id: "evidence:untyped" }] },
    "evidence[0].observedAt": { evidence: [{ id: "evidence:undated", type: "route", observedAt: "yesterday" }] },
    "sources[0]": { sources: [null], devices: [] },
    "discovery.mdns[0].evidenceIds": { discovery: { mdns: [{ responderAddress: "192.168.50.9", evidenceIds: 5 }] } },
    "kubernetes.services[0].addresses": { kubernetes: { services: [{ name: "web", namespace: "default", addresses: 5 }] } },
    "interfaces[0].mac": { interfaces: [{ ...valid.interfaces[0], mac: "\ud800" }] },
    "unresolvedLinks[0]": { unresolvedLinks: [null] },
    "exportedIds[0].file": { exportedIds: [{ file: 7, ids: [] }] },
    "exportedIds[0].ids": { exportedIds: [{ file: "/exports/a.json", ids: {} }] },
    "exportedIds[0].ids[0].id": { exportedIds: [{ file: "/exports/a.json", ids: [{ id: null }] }] },
    "exportedIds[0].ids[0].deviceId": { exportedIds: [{ file: "/exports/a.json", ids: [{ id: "1", deviceId: 7 }] }] },
    "unresolvedLinks[0].source": { unresolvedLinks: [{ ...valid.explicitLinks[0], source: { toString: null } }] },
    "explicitLinks[0].addresses": { explicitLinks: [{ ...valid.explicitLinks[0], addresses: 5 }] },
    "tcpServices.endpoints[0].latencyMs": { tcpServices: { ...valid.tcpServices, endpoints: [{ ...valid.tcpServices.endpoints[0], latencyMs: { toString: null } }] } },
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

  const { settings, notifications } = completeDatabase([]);
  const [schedule] = settings.serviceSchedules;
  for (const [location, patch] of [["id", { id: "\ud800" }], ["intervalMinutes", { intervalMinutes: { toString: null } }]]) {
    const damaged = { ...settings, serviceSchedules: [{ ...schedule, ...patch }] };
    await assertRejected({ version: 2, snapshots: [], settings: damaged }, `Database settings serviceSchedules[0].${location} must be`);
  }
  for (const location of ["address", "port"]) {
    const damaged = [{ ...notifications[0], [location]: { toString: null } }];
    await assertRejected({ version: 2, snapshots: [], notifications: damaged }, `Database notifications[0].${location} must be`);
  }

  // Snapshot ids become a URL path segment, which cannot be a dot segment.
  for (const id of ["\ud800", "", "..", 5]) {
    await assertRejected({ version: 2, snapshots: [{ ...valid, id }] }, "Every snapshot must have a valid id");
  }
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
  const databaseWith = (snapshots, overrides = completeOverrides()) => ({ ...completeDatabase([...snapshots, newest]), overrides });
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
  await importAndRead(databaseWith([snapshot]), "an undamaged import");

  const accepted = [];
  let rejectedCount = 0;
  for (const change of damageTo(snapshot)) {
    const damaged = applyDamage(snapshot, [change]);
    if (await accepts(databaseWith([damaged]), change.label)) accepted.push({ label: change.label, damaged });
    else rejectedCount += 1;
  }
  assert.ok(accepted.length > 100 && rejectedCount > 100, `${accepted.length} accepted, ${rejectedCount} rejected`);
  for (let start = 0; start < accepted.length; start += SNAPSHOTS_PER_IMPORT) {
    const batch = accepted.slice(start, start + SNAPSHOTS_PER_IMPORT);
    const snapshots = batch.map(({ damaged }, index) => ({ ...damaged, id: `${DAMAGED_ID}:${index}` }));
    await importAndRead(databaseWith(snapshots), batch.map(({ label }, index) => `${index}: ${label}`).join(", "));
  }
});

test("[DB-06, EXT-06] numeric controller names and ids stay importable and are stored as text", async (t) => {
  const { baseUrl, store } = await startServer(t);
  const base = completeSnapshot("snapshot:controller", 1);
  const snapshot = {
    ...base,
    devices: [...base.devices, { id: 7, name: 123, interface: 3, mac: "02:00:00:00:00:77", addresses: ["192.168.50.77"], evidenceIds: [9] }],
    unresolvedLinks: [{ id: 5, source: 7, target: 8 }],
    explicitLinks: [{ id: 4, source: 7, target: "device:self", layer: 2, relation: "controller-uplink", confidence: "strong", evidenceIds: [9] }],
    scan: { ...base.scan, probes: [{ address: "192.168.50.77", result: "response", observedAt: base.observedAt }] },
    controller: { services: [{ id: 12, name: 53, namespace: 10, kind: 1, addresses: ["192.168.50.77"], ports: [{ protocol: "TCP", port: "80", nodePort: "30080" }] }] },
  };
  const database = { version: 2, snapshots: [snapshot] };
  for (const pathname of ["/api/database/import/preview", "/api/database/import"]) {
    const response = await post(`${baseUrl}${pathname}`, { database, confirmation: "IMPORT" });
    assert.equal(response.status, 200, await response.text());
  }
  const [stored] = (await store.read()).snapshots;
  const { id, name, interface: networkInterface, evidenceIds } = stored.devices.at(-1);
  assert.deepEqual({ id, name, networkInterface, evidenceIds }, { id: "7", name: "123", networkInterface: "3", evidenceIds: ["9"] });
  assert.equal(stored.explicitLinks[0].source, "7");
  assert.deepEqual(stored.unresolvedLinks, [{ id: "5", source: "7", target: "8" }]);
  const state = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.ok(state.topologies.physical.nodes.some((node) => node.id === "7" && node.label === "123"));
  assert.ok(state.inventory.services.some((service) => service.id === "12" && service.name === "53"));
});

test("[DB-06] snapshot ids outside ASCII stay usable and never reach the export file name", async (t) => {
  const { baseUrl } = await startServer(t);
  for (const id of ["caf\u00e9", "\u7aef\u672b", 'quote"; filename="other.html', "line\nbreak"]) {
    const database = { version: 2, snapshots: [completeSnapshot(id, 1)] };
    const imported = await post(`${baseUrl}/api/database/import`, { database, confirmation: "IMPORT" });
    assert.equal(imported.status, 200, `${id}: ${await imported.text()}`);
    const exported = await fetch(`${baseUrl}/api/export`);
    assert.equal(exported.status, 200, id);
    assert.match(exported.headers.get("content-disposition"), /^attachment; filename="boushun-[\w.:-]+\.json"$/);
    assert.equal((await exported.json()).snapshot.id, id);
    assert.equal((await fetch(`${baseUrl}/api/history/${encodeURIComponent(id)}`)).status, 200, id);
  }
});

test("[DB-06] an import removes unusable controller ports and keeps other values unchanged", async (t) => {
  const { baseUrl, store } = await startServer(t);
  const base = completeSnapshot("snapshot:ports", 1);
  const snapshot = {
    ...base,
    devices: [{ ...base.devices[0], kind: 7 }],
    controller: { services: [{ id: "service:a", name: "a", ports: [443, null, { port: 80, vendor: 1 }] }] },
  };
  const imported = await post(`${baseUrl}/api/database/import`, { database: { version: 2, snapshots: [snapshot] }, confirmation: "IMPORT" });
  assert.equal(imported.status, 200, await imported.text());
  const [stored] = (await store.read()).snapshots;
  assert.equal(stored.devices[0].kind, 7);
  assert.deepEqual(stored.controller.services[0].ports, [{ port: 80, vendor: 1 }]);
});

test("[DB-05, DB-06] values that earlier releases stored and displayed stay readable and importable", async (t) => {
  const { baseUrl, directory, store } = await startServer(t);
  const base = completeSnapshot("snapshot:earlier", 1);
  const [router, self] = base.devices;
  const snapshot = {
    ...base,
    devices: [
      { ...router, name: false, addresses: ["192.168.50.101"], evidenceIds: ["evidence:demo:router", null, false] },
      self,
      { id: false, name: "AP", addresses: ["192.168.50.77"], evidenceIds: [] },
      { id: "device:true", name: true, mac: "02:00:00:00:00:78", addresses: ["192.168.50.78"], interface: "lan\ud83d", evidenceIds: [] },
      { id: "device:hidden", name: "hidden", addresses: ["192.168.50.79"], interface: false, evidenceIds: [] },
    ],
    explicitLinks: [
      { id: false, source: self.id, target: false, layer: "l2", relation: "uplink", evidenceIds: [null, false] },
      { id: null, source: false, target: "device:true", layer: false, relation: "uplink", evidenceIds: [] },
    ],
    kubernetes: null,
    discovery: { dhcp: [{ address: "192.168.50.101", hostname: "laptop", evidenceIds: [] }, { address: "192.168.50.9", hostname: false, evidenceIds: [] }] },
    controller: { services: [
      { id: "cut\ud83d", name: "cut\ud83d", namespace: "n\ud83d", addresses: ["192.168.50.50", null, false, "x\ud83d"], clusterAddresses: [null, false], ports: false },
      { id: "service:true", name: true, namespace: true, kind: "kubernetes-loadbalancer", addresses: "192.168.50.51", clusterAddresses: "" },
      { name: "cam", namespace: false, ports: 5 },
      { name: "cam", namespace: "default" },
      { name: false },
      { name: "service" },
    ] },
  };
  // An interface setting refers to a device interface by name.
  const database = { version: 2, snapshots: [snapshot], settings: { interfaces: { false: { identity: false } } } };
  const imported = await post(`${baseUrl}/api/database/import`, { database, confirmation: "IMPORT" });
  assert.equal(imported.status, 200, await imported.text());
  const statePath = path.join(directory, "state.json");
  const afterImport = JSON.parse(await readFile(statePath, "utf8")).snapshots;
  await writeFile(statePath, JSON.stringify(database));
  const [stored] = (await store.read()).snapshots;
  assert.deepEqual([stored], afterImport);

  const [cut, single] = stored.controller.services;
  assert.deepEqual([cut.id, cut.name, cut.namespace], ["cut\ufffd", "cut\ufffd", "n\ufffd"]);
  assert.deepEqual([cut.addresses, cut.clusterAddresses, cut.ports], [["192.168.50.50", "x\ufffd"], [], null]);
  assert.deepEqual([single.addresses, single.clusterAddresses], [["192.168.50.51"], null]);
  assert.equal(stored.discovery.dhcp[1].hostname, null);
  assert.deepEqual(stored.explicitLinks.map(({ layer, evidenceIds }) => [layer, evidenceIds]), [["l2", []], ["false", []]]);
  assert.equal(stored.controller.services[2].ports, null);

  const response = await fetch(`${baseUrl}/api/state`);
  assert.equal(response.status, 200);
  const { inventory } = await response.json();
  const deviceName = (id) => inventory.devices.find((device) => device.id === id)?.name;
  // A stored false means that the name is unknown, so the lease still supplies it.
  assert.deepEqual([router.id, "false", "device:true", "device:hidden"].map(deviceName), ["laptop", "AP", "true", undefined]);
  assert.deepEqual(inventory.links.map(({ source, target }) => [source, target]), [[self.id, "false"], ["false", "device:true"]]);
  const names = inventory.services.filter(({ namespace }) => ["n\ufffd", "true", "false", "default", "controller"].includes(namespace)).map(({ name }) => name);
  assert.deepEqual(names.sort(), ["cam", "cam", "cut\ufffd", "false", "service", "true"]);
});

test("[DB-05] a device with a stored numeric id stays the same device after the next collection", async (t) => {
  const { baseUrl, store } = await startServer(t);
  const base = completeSnapshot("snapshot:numeric", 1);
  const device = { name: "AP", mac: "02:00:00:00:00:77", addresses: ["192.168.50.77"] };
  await store.saveSnapshot({ ...base, devices: [...base.devices, { ...device, id: 7 }] });
  await store.saveSnapshot({ ...base, id: "snapshot:text", devices: [...base.devices, { ...device, id: "7" }] });
  const { diff } = await (await fetch(`${baseUrl}/api/compare?from=snapshot:numeric&to=snapshot:text`)).json();
  assert.deepEqual([diff.added, diff.removed], [[], []]);
  const timeline = await (await fetch(`${baseUrl}/api/mac-timelines/${device.mac}`)).json();
  assert.equal(timeline.summary.branchCount, 1);
});

test("[DB-06] snapshots from the real collectors can be exported and imported again", async (t) => {
  const { baseUrl, directory, store } = await startServer(t);
  const collected = await collectWithSparseSources(directory);
  const hostnames = collected[1].discovery.dhcp.map(({ hostname }) => hostname);
  assert.deepEqual(hostnames, [null, "7", null]);
  for (const snapshot of collected) await store.saveSnapshot(snapshot);
  const exported = await (await fetch(`${baseUrl}/api/database/export`)).json();
  const response = await post(`${baseUrl}/api/database/import/preview`, { database: exported });
  const body = await response.json();
  assert.equal(response.status, 200, body.error);
  assert.equal(body.summary.snapshots, exported.state.snapshots.length);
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

// Leaves out or nulls every value that a source may not know.
async function collectWithSparseSources(directory) {
  const controllerPath = path.join(directory, "controller.json");
  await writeFile(controllerPath, JSON.stringify({
    devices: [{ id: 7, name: 9, mac: "02:00:00:00:00:09", addresses: ["192.168.50.9"], role: {} }, { mac: "02:00:00:00:00:10" }, { name: "unplaced" }],
    links: [{ source: 7, target: "device:self" }],
    services: [{ name: "web", ports: [{ port: 443 }] }, { id: null }, {}],
  }));
  const interfaces = [
    { ifname: "lo", addr_info: [{ family: "inet", local: "127.0.0.1", prefixlen: 8 }] },
    { ifindex: 2, ifname: "eth0", address: "02:00:00:00:00:50", operstate: "UP", mtu: 1500, addr_info: [{ family: "inet", local: "192.168.50.50", prefixlen: 24, scope: "global" }] },
    { ifindex: 3, ifname: "tun0", operstate: "DOWN", addr_info: [] },
  ];
  const routes = [
    { dst: "default", gateway: "192.168.50.1", dev: "eth0" },
    { dst: "192.168.50.0/24", dev: "eth0", prefsrc: "192.168.50.50" },
    { dst: "10.0.0.0/8", type: "blackhole" },
  ];
  const neighbors = [
    { dst: "192.168.50.1", dev: "eth0", lladdr: "02:00:00:00:00:01", state: ["REACHABLE"] },
    { dst: "192.168.50.7", dev: "eth0" },
  ];
  const options = {
    dataDirectory: directory,
    dhcpLeasePaths: ["dnsmasq.leases", "kea.json"],
    ouiPath: path.join(directory, "missing-oui.csv"),
    controllerSnapshotPaths: [controllerPath, path.join(directory, "missing-controller.json")],
    allowedCIDRs: ["192.168.50.0/24"],
    cidr: "192.168.50.0/30",
    runner: async (command, args) => {
      if (command === "ip") return { stdout: JSON.stringify({ address: interfaces, route: routes, neigh: neighbors }[args[1]]) };
      if (args.at(-1) === "192.168.50.1") return { stdout: "" };
      throw Object.assign(new Error("timeout"), { code: 1 });
    },
    textReader: async (file) => ({
      "/etc/resolv.conf": "nameserver 192.168.50.1\n",
      "kea.json": '{"leases":[{"ip-address":"192.168.50.7","hostname":7},{"ip-address":"192.168.50.11","hostname":{}}]}',
    })[file] ?? "1 02:00:00:00:00:08 192.168.50.8 * *\n",
    reverseLookup: async () => [],
    kubernetesApi: {
      listNode: async () => ({ items: [{}, { metadata: { name: "node-1" }, status: { addresses: [{ type: "InternalIP", address: "192.168.50.1" }], conditions: [{ type: "Ready", status: "True" }] } }] }),
      listServiceForAllNamespaces: async () => ({ items: [{ metadata: { name: "web", namespace: "default" }, spec: { type: "LoadBalancer", ports: [{ port: 80 }] } }, { spec: { clusterIP: "None" } }] }),
    },
    discoveryCollector: async () => ({
      mdns: [{ address: "192.168.50.9", hostname: null, source: "mdns", responderAddress: "192.168.50.9", evidenceIds: [] }],
      ssdp: [{ address: "192.168.50.9", name: null, model: null, location: null, source: "ssdp", evidenceIds: [] }],
      evidence: [],
      warnings: [],
    }),
    snmpCollector: async () => ({ observations: [{ target: "192.168.50.1", name: null, description: null, interfaces: [], fdb: [], lldp: [], evidenceIds: [] }], evidence: [], warnings: [] }),
    snmpTargets: [],
  };
  const snapshots = [];
  for (const profile of ["local", "passive", "standard", "deep"]) snapshots.push(await collectNetwork({ ...options, profile }));
  const probe = async (address, port) => ({ state: port === 443 ? "open" : "open-or-filtered", latencyMs: null });
  for (const [key, collect] of [["tcpServices", collectTcpServices], ["udpServices", collectUdpServices]]) {
    const { evidence, source, ...result } = await collect({ cidr: options.cidr, ports: [53, 443], allowedCIDRs: options.allowedCIDRs, connector: probe, prober: probe });
    const base = snapshots[1];
    snapshots.push({ ...base, id: `${base.id}:${key}`, [key]: result, evidence: [...base.evidence, ...evidence], sources: [...base.sources, source] });
  }
  return snapshots;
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
