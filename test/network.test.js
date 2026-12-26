import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { collectNetwork } from "../src/collectors/network.js";
import { composeCurrentSnapshot } from "../src/domain/current-state.js";

const INTERFACES = [{
  ifindex: 2,
  ifname: "eth0",
  flags: ["BROADCAST", "UP"],
  mtu: 1500,
  operstate: "UP",
  address: "00:11:22:33:44:01",
  addr_info: [{ family: "inet", local: "192.168.44.1", prefixlen: 30, scope: "global" }],
}];
const ROUTES = [
  { dst: "default", gateway: "192.168.44.2", dev: "eth0", prefsrc: "192.168.44.1" },
  { dst: "192.168.44.0/30", dev: "eth0", scope: "link", prefsrc: "192.168.44.1" },
];
const NEIGHBORS = [{ dst: "192.168.44.2", dev: "eth0", lladdr: "00:11:22:33:44:02", state: ["REACHABLE"] }];
const PASSIVE = {
  profile: "passive",
  runner: fixtureRunner,
  textReader: async () => "nameserver 192.168.44.2\n",
  kubernetesCollector: emptyKubernetes,
  ouiPath: "/nonexistent/boushun-oui.csv",
};

test("[COL-01, COL-12] network orchestration keeps active-only sources not-run for Passive collection", async () => {
  let discoveryCalls = 0;
  let snmpCalls = 0;
  const snapshot = await collectNetwork({
    profile: "passive",
    runner: fixtureRunner,
    textReader: async () => "nameserver 192.168.44.2\n",
    kubernetesCollector: emptyKubernetes,
    controllerCollector: async () => ({ devices: [], links: [], services: [], evidence: [], warnings: [] }),
    discoveryCollector: async () => { discoveryCalls += 1; return { mdns: [], ssdp: [], evidence: [], warnings: [] }; },
    snmpCollector: async () => { snmpCalls += 1; return { observations: [], evidence: [], warnings: [] }; },
    ouiPath: "/nonexistent/boushun-oui.csv",
  });

  assert.equal(discoveryCalls, 0);
  assert.equal(snmpCalls, 0);
  assert.equal(snapshot.sources.find((source) => source.id === "mdns").status, "not-run");
  assert.equal(snapshot.sources.find((source) => source.id === "snmpv3").status, "not-run");
});

test("[COL-11, EXT-06, EXT-14] Deep orchestration composes independent discovery, SNMP, and controller results", async () => {
  const snapshot = await collectNetwork({
    profile: "deep",
    cidr: "192.168.44.0/30",
    allowedCIDRs: ["192.168.44.0/30"],
    runner: fixtureRunner,
    textReader: async () => "nameserver 192.168.44.2\n",
    reverseLookup: async () => [],
    kubernetesCollector: emptyKubernetes,
    controllerCollector: async () => ({
      devices: [{ id: "device:controller", name: "Controller device", addresses: ["192.168.44.2"], evidenceIds: ["evidence:controller"] }],
      links: [
        { id: "link:controller", source: "device:self", target: "device:mac:00:11:22:33:44:02", confidence: "strong", evidenceIds: ["evidence:controller"] },
        { id: "link:missing", source: "device:self", target: "device:missing", confidence: "strong", evidenceIds: ["evidence:controller"] },
      ],
      services: [{ id: "service:controller", name: "Controller service", addresses: ["192.168.44.2"], ports: [{ protocol: "TCP", port: 443 }] }],
      evidence: [{ id: "evidence:controller", type: "controller-export", source: "fixture", observedAt: "2026-08-31T00:00:00.000Z", summary: "fixture", raw: null }],
      warnings: [],
    }),
    discoveryCollector: async () => ({
      mdns: [{ address: "192.168.44.2", hostname: "gateway.local", evidenceIds: ["evidence:mdns"] }],
      ssdp: [],
      evidence: [{ id: "evidence:mdns", type: "mdns-announcement", source: "mdns", observedAt: "2026-08-31T00:00:00.000Z", summary: "fixture", raw: null }],
      warnings: [],
    }),
    snmpTargets: [{ host: "192.168.44.2", user: "fixture", level: "noAuthNoPriv" }],
    snmpCollector: async () => ({
      observations: [{ target: "192.168.44.2", name: "switch", description: "test switch", interfaces: [], fdb: [], lldp: [], evidenceIds: ["evidence:snmp"] }],
      evidence: [{ id: "evidence:snmp", type: "snmp-topology", source: "snmpv3", observedAt: "2026-08-31T00:00:00.000Z", summary: "fixture", raw: null }],
      warnings: [],
    }),
    ouiPath: "/nonexistent/boushun-oui.csv",
  });

  assert.equal(snapshot.profile, "deep");
  assert.equal(snapshot.discovery.mdns.length, 1);
  assert.equal(snapshot.snmp.observations.length, 1);
  assert.equal(snapshot.controller.services.length, 1);
  assert.ok(snapshot.explicitLinks.some((link) => link.id === "link:controller"));
  assert.equal(snapshot.explicitLinks.some((link) => link.id === "link:missing"), false);
  assert.equal(snapshot.sources.find((source) => source.id === "snmpv3").status, "connected");
});

test("[EXT-06, EXT-14] controller links follow a device that local collection already found", async () => {
  const known = "device:mac:00:11:22:33:44:02";
  const link = (id, source, target) => ({ id, source, target, evidenceIds: ["evidence:controller"] });
  const snapshot = await collectNetwork({
    ...PASSIVE,
    controllerCollector: async () => ({
      devices: [
        { id: "device:switch", mac: "02:00:00:00:00:10" },
        { id: "device:by-mac", mac: "00:11:22:33:44:02" },
        { id: "device:by-address", addresses: ["192.168.44.2"] },
        { id: "device:other-mac", mac: "02:00:00:00:00:99", addresses: ["192.168.44.2"] },
        { id: "device:ambiguous", mac: "00:11:22:33:44:02" },
        { id: "device:ambiguous", addresses: ["192.168.44.1"] },
        { id: "device:ambiguous", mac: "00:11:22:33:44:02" },
        { name: "no id", mac: "00:11:22:33:44:02" },
      ],
      links: [
        link("link:mac", "device:switch", "device:by-mac"),
        link("link:address", "device:by-address", "device:self"),
        link("link:local-id", "device:switch", known),
        link("link:other-mac", "device:switch", "device:other-mac"),
        link("link:ambiguous", "device:switch", "device:ambiguous"),
        link("link:same-device", "device:by-mac", "device:by-address"),
        link("link:missing", "device:switch", "device:missing"),
        link("link:no-target", "device:switch", undefined),
      ],
      services: [], evidence: [], warnings: [],
    }),
  });

  assert.deepEqual(snapshot.explicitLinks.map(({ id, source, target }) => [id, source, target]), [
    ["link:mac", "device:switch", known],
    ["link:address", known, "device:self"],
    ["link:local-id", "device:switch", known],
  ]);
});

test("[EXT-06, INV-04] a controller link is shown once whichever scan found its device in the neighbor cache", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boushun-network-links-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const exportPath = path.join(directory, "controller.json");
  const scan = async (profile, minute, neighbors, id) => {
    await writeFile(exportPath, JSON.stringify({
      observedAt: `2026-08-30T00:0${minute}:00.000Z`,
      devices: [
        { id: "device:switch-1", mac: "02:00:00:00:00:10", addresses: ["192.168.44.10"] },
        { id: "device:ap-1", mac: "00:11:22:33:44:02", addresses: ["192.168.44.2"] },
      ],
      links: [{ id, source: "device:switch-1", target: "device:ap-1", layer: "l2", relation: "controller-uplink", label: `scan ${minute}` }],
    }));
    return collectNetwork({
      ...PASSIVE,
      profile,
      cidr: profile === "deep" ? "192.168.44.0/30" : undefined,
      allowedCIDRs: ["192.168.44.0/30"],
      runner: (command, args) => args.includes("neigh") ? { stdout: JSON.stringify(neighbors), stderr: "" } : fixtureRunner(command, args),
      reverseLookup: async () => [],
      controllerSnapshotPaths: [exportPath],
      discoveryCollector: async () => ({ mdns: [], ssdp: [], evidence: [], warnings: [] }),
      snmpCollector: async () => ({ observations: [], evidence: [], warnings: [] }),
    });
  };

  for (const id of [undefined, "link:named"]) {
    for (const [first, second] of [[NEIGHBORS, []], [[], NEIGHBORS], [NEIGHBORS, NEIGHBORS], [[], []]]) {
      const current = composeCurrentSnapshot([await scan("deep", 1, first, id), await scan("passive", 2, second, id)]);
      const deviceIds = new Set(current.devices.map((device) => device.id));
      assert.deepEqual(current.explicitLinks.map((link) => link.label), ["scan 2"]);
      assert.ok(current.explicitLinks.every((link) => deviceIds.has(link.source) && deviceIds.has(link.target)));
    }
  }
});

async function fixtureRunner(command, args) {
  const signature = `${command} ${args.join(" ")}`;
  if (signature === "ip -json address show") return { stdout: JSON.stringify(INTERFACES), stderr: "" };
  if (signature === "ip -json route show table main") return { stdout: JSON.stringify(ROUTES), stderr: "" };
  if (signature === "ip -json neigh show") return { stdout: JSON.stringify(NEIGHBORS), stderr: "" };
  if (command === "ping") return { stdout: "ok", stderr: "" };
  throw Object.assign(new Error(`Unexpected command: ${signature}`), { code: "ENOENT" });
}

async function emptyKubernetes() {
  return {
    available: false,
    nodes: [],
    services: [],
    evidence: [],
    warnings: [],
    source: { id: "kubernetes", label: "Kubernetes API", configured: false, status: "not-configured", recordCount: 0, message: "not configured" },
  };
}
