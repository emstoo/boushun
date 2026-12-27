import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isOtherDevice } from "../src/domain/device-match.js";
import { collectNetwork } from "../src/collectors/network.js";
import { earlierIds } from "../src/domain/controller-exports.js";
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

const FILE = "evidence:controller";
const record = (id, last, addresses, extra) => ({ id, mac: last ? `02:00:00:00:00:${last}` : undefined, addresses: addresses?.map((address) => `192.168.44.${address}`), evidenceIds: [FILE], ...extra });
const link = (id, source, target, file = FILE) => ({ id, source, target, evidenceIds: [file] });
const neighbor = (last, address) => ({ dst: `192.168.44.${address}`, dev: "eth0", lladdr: `02:00:00:00:00:${last}`, state: ["REACHABLE"] });

async function collectWithController(neighbors, devices, links) {
  const snapshot = await collectNetwork({
    ...PASSIVE,
    runner: (command, args) => args.includes("neigh") ? { stdout: JSON.stringify(neighbors), stderr: "" } : fixtureRunner(command, args),
    controllerCollector: async () => ({
      devices, links, services: [], warnings: [],
      evidence: [FILE, "evidence:second", "evidence:third"].map((id) => ({ id, type: "controller-export", source: id })),
    }),
  });
  const deviceIds = new Set(snapshot.devices.map((device) => device.id));
  assert.ok(snapshot.explicitLinks.every((item) => deviceIds.has(item.source) && deviceIds.has(item.target)));
  const current = composeCurrentSnapshot([{ ...snapshot, id: "snapshot:0" }]).explicitLinks.map((item) => [item.id, item.source, item.target]);
  return { devices: snapshot.devices, current, links: snapshot.explicitLinks.map((item) => [item.id, item.source, item.target]), unresolved: snapshot.unresolvedLinks.map((item) => [item.id, item.source, item.target]) };
}

test("[EXT-06, EXT-14] controller links follow a device that local collection already found", async () => {
  const known = "device:mac:02:00:00:00:00:20";
  const result = await collectWithController([neighbor(20, 2)], [
    record("device:switch", 10),
    record("device:by-mac", 20),
    record("device:by-address", null, [2]),
    record("device:ambiguous", 20),
    record("device:ambiguous", null, [1]),
    record("device:ambiguous", 20),
    record(undefined, 20),
  ], [
    link("link:mac", "device:switch", "device:by-mac"),
    link("link:address", "device:by-address", "device:self"),
    link("link:local-id", "device:switch", known),
    link("link:ambiguous", "device:switch", "device:ambiguous"),
    link("link:same-device", "device:by-mac", "device:by-address"),
    link("link:missing", "device:switch", "device:missing"),
    link("link:no-target", "device:switch", undefined),
  ]);

  assert.deepEqual(result.links, [
    ["link:mac", "device:switch", known],
    ["link:address", known, "device:self"],
    ["link:local-id", "device:switch", known],
  ]);
  // Only an unknown device can still be found in an earlier scan.
  assert.deepEqual(result.unresolved, [["link:missing", "device:switch", "device:missing"]]);
});

test("[EXT-06, EXT-14] a controller link does not follow an IP address that does not identify one device", async () => {
  // MAC 20 has two addresses, so .3 can belong to another device behind it.
  const neighbors = [neighbor(20, 2), neighbor(20, 3), neighbor(21, 4), neighbor(22, 5), { ...neighbor(22, 5), dst: "fe80::5" }];
  const result = await collectWithController(neighbors, [
    record("device:switch", 10),
    record("device:behind", null, [3]),
    record("device:two-devices", null, [4, 5]),
    record("device:both-addresses", null, [2, 3]),
    record("device:with-ipv6", null, [5]),
    record("device:mac:02:00:00:00:00:20", null, [3]),
  ], ["behind", "two-devices", "both-addresses", "with-ipv6", "mac:02:00:00:00:00:20"].map((name) => link(name, "device:switch", `device:${name}`)));

  assert.deepEqual(result.unresolved, []);
  // A record without an id does not change what the id of the local device means.
  const known = "device:mac:02:00:00:00:00:20";
  assert.deepEqual((await collectWithController(neighbors, [record("sw", 10), record(undefined, null, [3])], [link("x", "sw", known)])).links, [["x", "sw", known]]);
  assert.deepEqual(result.links, [
    ["both-addresses", "device:switch", "device:mac:02:00:00:00:00:20"],
    ["with-ipv6", "device:switch", "device:mac:02:00:00:00:00:22"],
    ["mac:02:00:00:00:00:20", "device:switch", "device:mac:02:00:00:00:00:20"],
  ]);
});

test("[EXT-06] a controller device with another MAC address stays separate from the device that has its IP address", async () => {
  const known = "device:mac:02:00:00:00:00:20";
  const { devices, links } = await collectWithController([neighbor(20, 2)], [
    record("device:switch", 10),
    record("device:other", 30, [2], { name: "Other", role: "camera" }),
    record(known, 31, [2], { name: "Reused local id" }),
  ], [link("link:other", "device:switch", "device:other"), link("link:reused", "device:switch", known)]);

  const names = Object.fromEntries(devices.map((device) => [device.id, device.name]));
  assert.deepEqual([names[known], names["device:other"], names["device:mac:02:00:00:00:00:31"]], [null, "Other", "Reused local id"]);
  assert.equal(devices.filter((device) => device.id === known).length, 1);
  assert.deepEqual(links, [["link:other", "device:switch", "device:other"], ["link:reused", "device:switch", "device:mac:02:00:00:00:00:31"]]);
  const alone = await collectWithController([neighbor(20, 2)], [record("device:other", 30, [2], { name: "Other" })], []);
  assert.deepEqual(alone.devices.filter((device) => device.id !== "device:self").map((device) => [device.id, device.name]), [[known, null], ["device:other", "Other"]]);
});

test("[EXT-06] an exported device does not take over the id or the missing MAC address of a local device", async () => {
  const known = "device:mac:02:00:00:00:00:20";
  const reused = await collectWithController([neighbor(20, 2)], [record(known, null, [40], { name: "Other" }), record("device:self", null, [41])], []);
  assert.deepEqual(reused.devices.map((device) => [device.id, device.addresses.length]), [[known, 1], ["device:self", 1], ["device:ip:192.168.44.40", 1], ["device:ip:192.168.44.41", 1]]);

  const withoutMac = { ...neighbor(20, 2), lladdr: undefined };
  const local = "device:ip:192.168.44.2";
  const one = await collectWithController([withoutMac], [record("a", 30, [2]), record("b", 10)], [link("x", "a", "b")]);
  assert.deepEqual(one.links, [["x", local, "b"]]);
  // Later scans need the MAC address to tell the device from others that get its IP address.
  assert.equal(one.devices.find((device) => device.id === local).mac, "02:00:00:00:00:30");
  // Two MAC addresses at one address: nothing shows which one the local device has.
  const two = await collectWithController([withoutMac], [record("a", 30, [2]), record("c", 31, [2]), record("b", 10)], [link("x", "a", "b"), link("y", "c", "b")]);
  assert.deepEqual(two.links, [["x", "a", "b"], ["y", "c", "b"]]);
  // One exported device at two local ones: its MAC address shows that both are this device, also for the next record.
  const split = await collectWithController([withoutMac, { ...withoutMac, dst: "192.168.44.3" }], [record("a", 30, [2, 3]), record("same", 30, [2, 3]), record("b", 10)], [link("x", "a", "b"), link("y", "same", "b")]);
  assert.deepEqual([split.links, split.unresolved], [[["x", local, "b"], ["y", local, "b"]], []]);
  assert.deepEqual(split.devices.map((device) => device.mac), ["02:00:00:00:00:30", undefined, "00:11:22:33:44:01", "02:00:00:00:00:10"].map((mac) => mac ?? null));
});

test("[EXT-06] two exports that report one MAC address describe one device", async () => {
  const second = { evidenceIds: ["evidence:second"] };
  const { devices, links } = await collectWithController([], [record("sw", 10), record("a", 20, [20], { name: "first" }), record("b", 20, [20, 21], { ...second, name: "second" })],
    [link("x", "sw", "a"), link("y", "sw", "b", "evidence:second"), link("self", "a", "b", "evidence:third")]);
  assert.deepEqual(devices.slice(-1).map((device) => [device.id, device.name, device.addresses, device.evidenceIds]), [["a", "second", ["192.168.44.20", "192.168.44.21"], [FILE, "evidence:second"]]]);
  assert.deepEqual(links, [["x", "sw", "a"], ["y", "sw", "a"]]);
});

test("[EXT-06] an exported id that is generated for another device does not combine the two", async () => {
  const mac = (last) => `device:mac:02:00:00:00:00:${last}`;
  const second = { evidenceIds: ["evidence:second"] }, third = { evidenceIds: ["evidence:third"] };
  const { devices, links } = await collectWithController([], [
    record("ap", 12, [12]), record("ap", 13, [13], second), record(mac(12), 14, [14], third), record(undefined, 15, [15]), record("sw", 16, [16]),
  ], [link("first", "ap", "sw"), link("third", mac(12), "sw", "evidence:third"), link("without-id", mac(15), "sw")]);
  assert.deepEqual(devices.slice(-5).map((device) => [device.id, device.mac.slice(-2)]), [[`${mac(12)}-2`, "12"], [mac(13), "13"], [mac(14), "14"], [mac(15), "15"], ["sw", "16"]]);
  assert.deepEqual(links, [["first", `${mac(12)}-2`, "sw"], ["third", mac(14), "sw"], ["without-id", mac(15), "sw"]]);
  // The file that has the device without an id means this one, and another file could mean both.
  const reused = await collectWithController([], [record(undefined, 15, [15]), record("sw", 16, [16]), record(mac(15), 17, [17], second)],
    [link("own", "sw", mac(15)), link("other", "sw", mac(15), "evidence:third")]);
  assert.deepEqual([reused.links, reused.unresolved], [[["own", "sw", `${mac(15)}-2`]], []]);
  const found = await collectWithController([neighbor(15, 15)], [record(undefined, 15, [15]), record("sw", 16, [16]), record(mac(15), 17, [17], second)], [link("own", "sw", mac(15))]);
  assert.deepEqual(found.links, [["own", "sw", mac(15)]]);
  const sameAddress = await collectWithController([], [record("1", null, [40]), record("1", null, [40, 41], second), record("1", 50, [50], third), record("sw", 10)],
    [link("x", "1", "sw"), link("y", "1", "sw", "evidence:second")]);
  assert.deepEqual(sameAddress.links, [["x", "device:ip:192.168.44.40", "sw"], ["y", "device:ip:192.168.44.40", "sw"]]);
  const addressesOnly = await collectWithController([], [
    record("ap", null, [40]), record("ap", null, [41], second), record("device:ip:192.168.44.40", null, [42], third),
  ], []);
  assert.deepEqual(addressesOnly.devices.slice(-3).map((device) => device.id), ["40-2", "41", "42"].map((last) => `device:ip:192.168.44.${last}`));
});

test("[EXT-06, INV-04] a MAC address that only means unknown does not identify a device", async () => {
  for (const mac of ["00:00:00:00:00:00", "ff-ff-ff-ff-ff-ff"]) {
    const cameras = [record("cam1", null, [2], { mac, name: "Camera" }), record("cam2", null, [31], { mac })];
    const result = await collectWithController([neighbor(20, 2)], [record("sw", 10), ...cameras], [link("x", "sw", "cam1"), link("y", "sw", "cam2")]);
    const known = "device:mac:02:00:00:00:00:20";
    assert.equal(result.devices.find((device) => device.id === known).name, "Camera");
    assert.deepEqual(result.links, [["x", "sw", known], ["y", "sw", "cam2"]]);
    // Without an IP address, only the id is left.
    const byId = (neighbors) => collectWithController(neighbors, [record("sw", 10), record(known, null, undefined, { mac })], [link("x", "sw", known)]);
    assert.deepEqual((await byId([neighbor(20, 2)])).links, [["x", "sw", known]]);
    assert.deepEqual((await byId([])).unresolved, [["x", "sw", known]]);
  }
});

test("[EXT-06] a device with an address that is not a MAC address is stored under its id", async () => {
  const sensor = record("sensor", null, undefined, { mac: "00:11:22:33:44:55:66:77" });
  const result = await collectWithController([neighbor(20, 2)], [record("sw", 10), sensor], [link("x", "sw", "sensor")]);
  assert.deepEqual(result.devices.slice(2).map((device) => [device.id, device.mac]), [["sw", "02:00:00:00:00:10"], ["sensor", null]]);
  assert.deepEqual(result.links, [["x", "sw", "sensor"]]);
  // Without an id, the address identifies the device in its file.
  const withoutId = [77, 88].map((last) => record(undefined, null, undefined, { name: `s${last}`, mac: `00:11:22:33:44:55:66:${last}` }));
  const ids = async (devices) => new Map((await collectWithController([], devices, [])).devices.slice(1).map((device) => [device.name, device.id]));
  const generated = await ids(withoutId);
  assert.equal(new Set(generated.values()).size, 2);
  for (const id of generated.values()) assert.match(id, /^device:controller:[0-9a-f]{16}$/);
  assert.deepEqual(new Map([...await ids(withoutId.toReversed())].reverse()), generated);
  // Other text can be the same for several devices, so it does not identify one.
  const texts = ["unknown", "N/A", "0x12", "00:00:00:00:00:00:00:00", "ff:ff:ff:ff:ff:ff:ff:ff"];
  assert.equal((await ids(texts.map((mac) => record(undefined, null, undefined, { name: mac, mac })))).size, 0);
  assert.equal((await ids([record(undefined, null)])).size, 0);
  // The id can also be the one of a local device.
  const known = "device:mac:02:00:00:00:00:20";
  const local = await collectWithController([neighbor(20, 2)], [record("sw", 10), { ...sensor, id: known }], [link("x", "sw", known)]);
  assert.deepEqual([local.devices.length, local.links], [3, [["x", "sw", known]]]);
});

test("[EXT-06] the order of devices without a MAC and IP address does not change which ids they get", async () => {
  const [second, third] = ["second", "third"].map((name) => ({ evidenceIds: [`evidence:${name}`] }));
  const eui = (id, last, extra) => record(id, null, undefined, { name: id, mac: `00:11:22:33:44:55:66:${last}`, ...extra });
  // The ids mean several devices, because the other files use them for devices with different MAC addresses.
  const others = [record("door", 20, [20], second), record("motion", 21, [21], second), record("door", 30, [30], third), record("motion", 31, [31], third)];
  const ids = async (...sensors) => Object.fromEntries((await collectWithController([], [...sensors, ...others], [])).devices.filter((device) => device.name && device.id !== "device:self").map((device) => [device.name, device.id]));
  const expected = await ids(eui("door", 77), eui("motion", 88));
  assert.deepEqual(await ids(eui("motion", 88), eui("door", 77)), expected);
  assert.match(expected.door, /^device:controller:[0-9a-f]{16}$/);
  assert.notEqual(expected.door, expected.motion);
  // The text can be the same for devices whose address is unknown.
  const unknown = ["door", "motion"].map((id) => eui(id, 77, { mac: "unknown" }));
  const unknownIds = await ids(...unknown);
  assert.equal(new Set(Object.values(unknownIds).filter((id) => id.startsWith("device:controller:"))).size, 2);
  assert.deepEqual(await ids(...unknown.toReversed()), unknownIds);
  // The notation of the address does not matter.
  assert.equal((await ids(eui("door", "AB"))).door, (await ids(eui("door", "ab"))).door);
  for (const mac of ["00-11-22-33-44-55-66-77", " 0x0011223344556677"]) assert.equal((await ids(eui("door", 77, { mac }))).door, expected.door);
  // A file can repeat an id. The address still tells the devices apart, whatever their order is.
  const [front, back] = [eui("door", 77, { name: "front" }), eui("door", 88, { name: "back" })];
  const repeated = await ids(front, back);
  assert.deepEqual([repeated.front, await ids(back, front)], [expected.door, repeated]);
  // Records with the same id and address are one device, and no two devices get the same id.
  const same = await collectWithController([], [record("sw", 10), front, { ...front, name: "copy" }, ...others, record(expected.door, 40, [40], second)], [link("x", "sw", "door")]);
  assert.equal(new Set(same.devices.map((device) => device.id)).size, same.devices.length);
  assert.deepEqual([same.links, same.unresolved], [[["x", "sw", `${expected.door}-2`]], []]);
  // The same id in another file is another device.
  assert.notEqual((await ids(eui("door", 77, third))).door, expected.door);
  const { links } = await collectWithController([], [record("sw", 10), eui("door", 77), ...others], [link("x", "sw", "door")]);
  assert.deepEqual(links, [["x", "sw", expected.door]]);
});

test("[EXT-06] no device keeps an id that another export uses for a local device", async () => {
  const second = { evidenceIds: ["evidence:second"] };
  for (const [first, other, id] of [
    [record("ap", null, [2]), record("ap", 30, [2], second), "device:mac:02:00:00:00:00:30"],
    [record("ap", 20), record("ap", null, [40], second), "device:ip:192.168.44.40"],
  ]) {
    const { devices } = await collectWithController([neighbor(20, 2)], [first, other], []);
    assert.deepEqual(devices.map((device) => device.id), ["device:mac:02:00:00:00:00:20", "device:self", id]);
  }
});

test("[EXT-06] the order of exports does not change which local device they mean", async () => {
  const second = { evidenceIds: ["evidence:second"] };
  const withoutMac = (address) => ({ ...neighbor(0, address), lladdr: undefined });
  const exports = [record("a", 30), record("b", 30, [2], second), record("sw", 10)];
  for (const devices of [exports, exports.toReversed()]) {
    const result = await collectWithController([withoutMac(2)], devices, [link("x", "sw", "a"), link("y", "sw", "b", "evidence:second")]);
    assert.deepEqual(result.devices.map((device) => [device.id, device.mac]).filter(([id]) => id !== "device:self"), [["device:ip:192.168.44.2", "02:00:00:00:00:30"], ["sw", "02:00:00:00:00:10"]]);
    assert.deepEqual(result.links, [["x", "sw", "device:ip:192.168.44.2"], ["y", "sw", "device:ip:192.168.44.2"]]);
  }
  // Only one of the records names the local device that both mean.
  const naming = [record("ap", 20, [2]), record("device:ip:192.168.44.3", 20, [3], second), record("sw", 10)];
  for (const devices of [naming, naming.toReversed()]) {
    const { links } = await collectWithController([withoutMac(2), withoutMac(3)], devices, [link("x", "sw", "ap"), link("y", "sw", "device:ip:192.168.44.3", "evidence:second")]);
    assert.deepEqual(links, [["x", "sw", "device:ip:192.168.44.3"], ["y", "sw", "device:ip:192.168.44.3"]]);
  }
  // The address can also be in the other record.
  const split = [record("ap", 20, [2, 3]), record("device:ip:192.168.44.3", 20, undefined, second), record("sw", 10)];
  assert.deepEqual((await collectWithController([withoutMac(2), withoutMac(3)], split, [link("x", "sw", "ap")])).links, [["x", "sw", "device:ip:192.168.44.3"]]);
  // A name does not give a local device the MAC address of another one, and a record without one shows nothing about others.
  const taken = await collectWithController([neighbor(20, 2), withoutMac(3)], [record("device:ip:192.168.44.3", 20, [3])], []);
  assert.equal(taken.devices.find((device) => device.id === "device:ip:192.168.44.3").mac, null);
  const camera = await collectWithController([withoutMac(3)], [record("device:ip:192.168.44.3", null, [3]), record("camera", null, [9])], []);
  assert.ok(camera.devices.some((device) => device.id === "camera"));
  // One of the records could mean two local devices, so it shows nothing about the other one.
  const several = await collectWithController([withoutMac(2), withoutMac(3)], [record("ap", null, [2]), record("ap", null, [3, 2], second), record("sw", 10)], [link("x", "sw", "ap"), link("y", "sw", "ap", "evidence:second")]);
  assert.deepEqual(several.links, [["x", "sw", "device:ip:192.168.44.2"]]);
  // The addresses that both files list belong to one local device.
  const parts = await collectWithController([neighbor(20, 2), neighbor(20, 3)].map((item) => ({ ...item, lladdr: undefined })), [record("a", 30, [2]), record("b", 30, [3], second), record("sw", 10)], [link("x", "sw", "a")]);
  assert.deepEqual(parts.links, [["x", "sw", "device:ip:192.168.44.2"]]);
});

test("[EXT-06] an exported MAC address identifies local devices without one that have its IP addresses", async () => {
  const withoutMac = (address) => ({ ...neighbor(0, address), lladdr: undefined });
  const second = { evidenceIds: ["evidence:second"] };
  const exports = [record("a", 30, [3, 2]), record("host", 30, undefined, second), record("sw", 10)];
  for (const devices of [exports, exports.toReversed()]) {
    const result = await collectWithController([withoutMac(2), withoutMac(3)], devices, [link("x", "sw", "a"), link("y", "sw", "host", "evidence:second")]);
    assert.deepEqual(result.links, [["x", "sw", "device:ip:192.168.44.2"], ["y", "sw", "device:ip:192.168.44.2"]]);
    assert.deepEqual(result.devices.map((device) => device.mac?.slice(-2) ?? null).slice(0, 2), ["30", null]);
  }
  // Without a MAC address, the export does not show that the two are one device.
  assert.deepEqual((await collectWithController([withoutMac(2), withoutMac(3)], [record("a", null, [2, 3]), record("sw", 10)], [link("x", "sw", "a")])).links, []);
});

test("[EXT-06] the id from a MAC address means the device whatever id the exports give it", async () => {
  const [second, third] = ["second", "third"].map((name) => ({ evidenceIds: [`evidence:${name}`] }));
  const mac = "device:mac:02:00:00:00:00:30";
  const exports = [record("2", 30), record("2", 40, undefined, second), record("3", 30, undefined, third)];
  for (const devices of [exports, exports.toReversed()]) {
    const result = await collectWithController([], devices, [link("x", "2", mac, "evidence:second")]);
    assert.deepEqual(result.links, [["x", "device:mac:02:00:00:00:00:40", "3"]]);
  }
  // A record without an id does not take away the one that another export gives.
  const withoutId = [record(undefined, 30), record("7", 30, undefined, second)];
  for (const devices of [withoutId, withoutId.toReversed()]) assert.equal((await collectWithController([], devices, [])).devices.at(-1).id, "7");
});

test("[EXT-06] exports that give one id and EUI-64 address describe one device", async () => {
  const second = { evidenceIds: ["evidence:second"] };
  const eui = (last, extra) => record("z", null, undefined, { mac: `00:11:22:33:44:55:66:${last}`, ...extra });
  const count = async (...devices) => (await collectWithController([], devices, [])).devices.length - 1;
  assert.equal(await count(eui("aa"), eui("AA", second)), 1);
  assert.equal(await count(eui("aa"), eui("bb", second)), 2);
});

test("[EXT-06] an id that means several devices is not used for any of them", async () => {
  const second = { evidenceIds: ["evidence:second"] };
  const third = { evidenceIds: ["evidence:third"] };
  const ip = (last) => `device:ip:192.168.44.${last}`;
  const mac = (last) => `device:mac:02:00:00:00:00:${last}`;
  for (const [records, ids] of [
    // Another record of the same device has the address that shows the difference.
    [[record("ap", 20), record("ap-alias", 20, [20]), record("ap", null, [21], second)], ["ap-alias", ip(21)]],
    [[record("ap", null, [21], second), record("ap", 20), record("ap-alias", 20, [20])], [ip(21), "ap-alias"]],
    // The last record can be either of the others.
    [[record("ap", 20, [20]), record("ap", 21, [20], second), record("ap", null, [20], third)], [mac(20), mac(21), ip(20)]],
    // The id that a device would get instead is the one that means several devices.
    [[record(ip(20), null, [20]), record(ip(20), null, [21], second)], [`${ip(20)}-2`, ip(21)]],
    [[record(undefined, null, [20]), record(ip(20), null, [21], second)], [`${ip(20)}-2`, ip(21)]],
    // A later record already uses the first free id.
    [[record(ip(20), null, [20]), record(ip(20), null, [21], second), record(`${ip(20)}-2`, 30)], [`${ip(20)}-3`, ip(21), `${ip(20)}-2`]],
  ]) {
    const { devices } = await collectWithController([], records, []);
    assert.deepEqual(devices.map((device) => device.id).filter((id) => id !== "device:self"), ids);
  }
  // Another record shows the MAC address of the local device that the first one means.
  const learned = await collectWithController([{ ...neighbor(20, 2), lladdr: undefined }], [record("ap", null, [2]), record("wifi", 30, [2], second), record("ap", 40, undefined, second)], []);
  assert.deepEqual(learned.devices.map((device) => device.id), [ip(2), "device:self", mac(40)]);
  // The addresses of the first record belong to two local devices, but its MAC address still shows the difference.
  const unclear = await collectWithController([2, 3].map((last) => ({ ...neighbor(20, last), lladdr: undefined })), [record("ap", 30, [2, 3, 4]), record("ap", 40, [4], second)], []);
  assert.deepEqual(unclear.devices.map((device) => device.id), [ip(2), ip(3), "device:self", mac(40)]);
  // The shared address shows that the second file means the local device, which the first file knows by a further address.
  const known = await collectWithController([neighbor(20, 2)], [record("ap", 20, [9]), record("ap-alias", 20, [8]), record("ap", null, [9], second)], []);
  assert.deepEqual(known.devices.map((device) => device.id), [mac(20), "device:self"]);
  assert.equal(isOtherDevice({ mac: "02:00:00:00:00:20", addresses: ["192.168.44.1"] }, { mac: "02:00:00:00:00:20", addresses: ["192.168.44.2"] }, true), false);
  const { links } = await collectWithController([], [record("ap", 20), record("ap-alias", 20, [20]), record("sw", 10), record("ap", null, [21], second)], [link("x", "sw", "ap"), link("y", "sw", "ap", "evidence:second")]);
  assert.deepEqual(links, [["x", "sw", "ap-alias"], ["y", "sw", ip(21)]]);
});

test("[EXT-06] a file that declares two devices shows that an id of another file means only one of them", async () => {
  const second = { evidenceIds: ["evidence:second"] };
  // The second file calls the switch "1" and uses "4" for a printer. Only the addresses of the printer are known, and only the MAC address of the switch.
  // A third file that also knows the switch changes nothing.
  const devices = [record("4", 20), record("5", 21), record("1", 20, undefined, second), record("switch", 20, undefined, { evidenceIds: ["evidence:third"] }), record("4", null, [50], second)];
  const links = [link("camera", "4", "5"), link("printer", "1", "4", "evidence:second")];
  for (const records of [devices, devices.toReversed(), devices.filter(({ id }) => id !== "switch")]) {
    const result = await collectWithController([], records, links);
    const ids = result.devices.map((device) => device.id);
    assert.equal(new Set(ids).size, ids.length);
    const labels = new Map(result.devices.map((device) => [device.id, device.mac ?? device.addresses[0]]));
    assert.deepEqual(result.links.map(([id, ...ends]) => [id, ...ends.map((end) => labels.get(end))]), [["camera", "02:00:00:00:00:20", "02:00:00:00:00:21"], ["printer", "02:00:00:00:00:20", "192.168.44.50"]]);
  }
});

test("[EXT-06] a link id that two exports use for different connections keeps both links", async () => {
  const second = { evidenceIds: ["evidence:second"] };
  const devices = [record("a", 10), record("b", 11), record("c", 12, undefined, second), record("d", 13, undefined, second)];
  const collect = (...links) => collectWithController([], devices, links);
  const both = await collect(link("1", "a", "b"), link("1", "c", "d", "evidence:second"));
  assert.deepEqual(both.current.map(([, source, target]) => [source, target]), [["a", "b"], ["c", "d"]]);
  assert.equal(new Set(both.current.map(([id]) => id)).size, 2);
  const layers = await collect({ ...link("1", "a", "b"), layer: "l2" }, { ...link("1", "a", "b", "evidence:second"), layer: "l3" });
  assert.equal(new Set(layers.current.map(([id]) => id)).size, 2);
  const relations = await collect({ ...link("1", "a", "b"), relation: "uplink" }, { ...link("1", "a", "b", "evidence:second"), relation: "wireless" });
  assert.equal(new Set(relations.current.map(([id]) => id)).size, 2);
  // Two files can report the same connection, also if a third one uses the id for another one.
  const reports = [link("1", "a", "b"), link("1", "b", "a", "evidence:second"), link("1", "c", "d", "evidence:third")];
  const [three, reversed] = [(await collect(...reports)).current, (await collect(...reports.toReversed())).current];
  assert.deepEqual(three.map(([, ...ends]) => ends), [["a", "b"], ["c", "d"]]);
  assert.deepEqual(three.map(([id]) => id), reversed.map(([id]) => id).toReversed());
  // Two files can report the same connection, also in the other direction.
  assert.deepEqual((await collect(link("1", "a", "b"), link("1", "b", "a", "evidence:second"))).current, [["1", "a", "b"]]);
});

test("[EXT-14] SNMP links start at the local device when an exported device claims the same IP address", async () => {
  const snapshot = await collectNetwork({
    ...PASSIVE,
    profile: "deep",
    cidr: "192.168.44.0/30",
    allowedCIDRs: ["192.168.44.0/30"],
    reverseLookup: async () => [],
    controllerCollector: async () => ({ devices: [record("device:other", 30, [2]), record("device:ap", 11, [11]), record("device:neighbor", 13, [13]), record("device:twice", 12, [12], { model: "first" }), record("device:twice", 12, [12], { model: "last" })], links: [], services: [], evidence: [], warnings: [] }),
    discoveryCollector: async () => ({ mdns: [], ssdp: [], evidence: [], warnings: [] }),
    snmpTargets: [{ host: "192.168.44.2", user: "fixture", level: "noAuthNoPriv" }],
    snmpCollector: async () => ({ observations: [{ target: "192.168.44.2", fdb: [{ mac: "02:00:00:00:00:11", interfaceIndex: 1 }], lldp: [{ chassisId: "02:00:00:00:00:13", portId: "1" }], evidenceIds: [] }, { target: "192.168.44.12", name: "switch", evidenceIds: [] }], evidence: [], warnings: [] }),
  });
  assert.deepEqual(snapshot.devices.filter((device) => device.id === "device:twice").map((device) => device.name), ["switch"]);
  assert.deepEqual(snapshot.explicitLinks.map((item) => [item.relation, item.source, item.target]), [["lldp-neighbor", "device:mac:00:11:22:33:44:02", "device:neighbor"], ["forwarding-table", "device:mac:00:11:22:33:44:02", "device:ap"]]);
});

test("[EXT-14] SNMP links start at the local device whatever id the exported one has", async () => {
  const { last } = await currentState({ profile: "deep", files: { a: { devices: [["ap", 30, [2]], ["sw", 20, [20]]] } }, neighbors: [neighbor(40, 2)], snmp: { target: 2, fdb: [20] } });
  const source = last.explicitLinks.find(({ relation }) => relation === "forwarding-table")?.source;
  assert.equal(last.devices.find(({ id }) => id === source).mac, "02:00:00:00:00:40");
});

test("[EXT-14] SNMP confirms no exported device if several have the IP address", async () => {
  const collect = async (neighbors, devices) => {
    const snapshot = await collectNetwork({
      ...PASSIVE,
      profile: "deep",
      cidr: "192.168.44.0/30",
      allowedCIDRs: ["192.168.44.0/30"],
      reverseLookup: async () => [],
      runner: (command, args) => args.includes("neigh") ? { stdout: JSON.stringify(neighbors), stderr: "" } : fixtureRunner(command, args),
      controllerCollector: async () => ({ devices, links: [], services: [], evidence: [], warnings: [] }),
      discoveryCollector: async () => ({ mdns: [], ssdp: [], evidence: [], warnings: [] }),
      snmpTargets: [{ host: "192.168.44.12", user: "fixture", level: "noAuthNoPriv" }],
      snmpCollector: async () => ({ observations: [{ target: "192.168.44.12", name: "switch", fdb: [{ mac: "02:00:00:00:00:11", interfaceIndex: 1 }], evidenceIds: [] }], evidence: [], warnings: [] }),
    });
    return [snapshot.devices.filter((device) => device.sourceKinds?.includes("snmpv3")).map((device) => device.id), snapshot.explicitLinks.map((item) => [item.source, item.target])];
  };
  const ap = record("ap", 11, [11]);
  const [first, second, unknown] = [record("first", 30, [12]), record("second", 31, [12]), record("unknown", null, [12])];
  for (const devices of [[first, second, ap], [first, second, unknown, ap]]) assert.deepEqual(await collect([], devices), [[], []]);
  // Without two MAC addresses, the records can describe one device.
  assert.deepEqual(await collect([], [first, unknown, ap]), [["first"], [["first", "ap"]]]);
  const local = "device:mac:02:00:00:00:00:40";
  assert.deepEqual(await collect([neighbor(40, 12)], [first, second, ap]), [[local], [[local, "ap"]]]);
});

test("[EXT-06, EXT-14] controller exports can use the same id for different devices", async () => {
  const second = { evidenceIds: ["evidence:second"] };
  const devices = [
    record("1", 20), record("2", 40, [40]), record("3", 41, [41]),
    record("1", 50, [50], second), record("2", 51, [51], second), record("only-second", 52, [52], second),
  ];
  const links = [
    link("first", "1", "2"), link("second", "1", "2", "evidence:second"),
    link("other-file", "3", "only-second"), link("unknown-file", "3", "1", "evidence:third"),
  ];
  const mac = (last) => `device:mac:02:00:00:00:00:${last}`;
  const result = await collectWithController([neighbor(20, 2)], devices, links);
  assert.deepEqual(result.links, [["first", mac(20), mac(40)], ["second", mac(50), mac(51)], ["other-file", "3", "only-second"]]);
  assert.deepEqual(result.unresolved, []);
  assert.equal(new Set(result.devices.map((device) => device.id)).size, result.devices.length);
  const addressesOnly = await collectWithController([], [
    record("1", null, [40]), record("2", null, [41]), record("3", 42), record("4", 43, [43]), record("5", null, [44]), record("5", null, [45]),
    record("1", null, [50], second), record("2", null, [41, 51], second), record("3", null, [52], second), record("4", 43, [53], second),
  ], [link("first", "1", "2"), link("second", "1", "2", "evidence:second")]);
  assert.deepEqual(addressesOnly.links, [["first", "device:ip:192.168.44.40", "2"], ["second", "device:ip:192.168.44.50", "2"]]);
  // An address shows that the records are one device, or one file repeats the id. Nothing shows it for "3".
  assert.deepEqual(addressesOnly.devices.map((device) => device.id).filter((id) => /^\d$/.test(id)), ["2", "4", "5"]);
  // An id that its file declares does not mean a device of another file, and evidence can name another file.
  const declared = await collectWithController([neighbor(20, 2)], [
    record("1", null), record("2", 40, [40]), record(mac(20), null), record("1", 50, [50], second), record("device:self", 60, [60], second),
  ], [
    link("no-address", "1", "2"), link("local-id", "2", mac(20)), link("self", "2", "device:self"),
    { ...link("evidence", "1", "2", "evidence:second"), evidenceIds: [FILE, "evidence:second"] },
  ]);
  assert.deepEqual(declared.links, [["local-id", "2", mac(20)], ["evidence", "1", "2"]]);
  // An earlier scan can show which device it is.
  assert.deepEqual(declared.unresolved, [["no-address", "1", "2"]]);
  // Without an address, the id can be the one of a local device that only an earlier scan found.
  const expired = await collectWithController([], [record(mac(20), null), record("2", 40, [40])], [link("local-id", "2", mac(20))]);
  assert.deepEqual([expired.links, expired.unresolved], [[], [["local-id", "2", mac(20)]]]);
  // It does not mean the device for which another export uses the id.
  const reused = await collectWithController([neighbor(50, 50)], [record("1", null), record("2", 40, [40]), record("1", 50, [50], second)], [link("x", "1", "2")]);
  assert.deepEqual([reused.links, reused.unresolved], [[], [["x", "1", "2"]]]);
  const files = { a: { devices: [["1"], ["2", 40, [40]]], links: [["1", "2"]] }, b: { devices: [["1", 50, [50]]] } };
  assert.deepEqual((await currentState({ files, neighbors: [neighbor(50, 50)] })).links, []);
  // Two unknown devices are not the same device.
  const bothExpired = await collectWithController([], [], [link("both", mac(20), mac(21))]);
  assert.deepEqual(bothExpired.unresolved, [["both", mac(20), mac(21)]]);
  // The ids do not depend on whether the neighbor cache contains a device.
  assert.deepEqual((await collectWithController([], devices, links)).links, result.links);
});

test("[EXT-06, EXT-07] a scan that cannot read an export keeps its devices and links from an earlier scan", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boushun-network-previous-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const exportPath = path.join(directory, "missing.json");
  const raw = { devices: [{ id: "a", mac: "02:00:00:00:00:10" }, { id: "b", mac: "02:00:00:00:00:11" }], links: [{ source: "a", target: "b" }], services: [] };
  const previousExports = new Map([[exportPath, { id: "evidence:previous", type: "controller-export", source: exportPath, raw }]]);
  const snapshot = await collectNetwork({ ...PASSIVE, controllerSnapshotPaths: [exportPath], previousExports });
  assert.deepEqual(snapshot.explicitLinks.map((item) => [item.source, item.target, item.evidenceIds]), [["a", "b", ["evidence:previous"]]]);
  assert.ok(snapshot.evidence.some((item) => item.id === "evidence:previous"));
  assert.equal(snapshot.sources.find((source) => source.id === "controller-exports").status, "degraded");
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

  for (const [id, legacy] of [[undefined, false], [undefined, true], ["link:named", false]]) {
    for (const [first, second] of [[NEIGHBORS, []], [[], NEIGHBORS], [NEIGHBORS, NEIGHBORS], [[], []]]) {
      const deep = await scan("deep", 1, first, id);
      const passive = await scan("passive", 2, second, id);
      // v0.2.1 and earlier derived the id from the whole export.
      if (legacy) deep.explicitLinks[0].id = `link:controller:${deep.evidence.find((item) => item.type === "controller-export").id.slice("evidence:".length)}:0`;
      const current = composeCurrentSnapshot([deep, passive]);
      const macs = new Map(current.devices.map((device) => [device.id, device.mac]));
      assert.deepEqual(current.explicitLinks.map((link) => [link.label, macs.get(link.source), macs.get(link.target)]), [["scan 2", "02:00:00:00:00:10", "00:11:22:33:44:02"]]);
    }
  }
});

// Runs scans with exports of several files and returns the current state. Devices are given as [id, last part of the MAC address, addresses].
async function currentState(...scans) {
  const history = [];
  for (const [index, { profile = "passive", neighbors = [], files, snmp, answers = [], cidr = "192.168.44.0/30", interfaces = INTERFACES, change = (item) => item }] of scans.entries()) {
    const evidence = Object.entries(files).map(([source]) => ({ id: `evidence:${source}:${index}`, type: "controller-export", source }));
    const from = (source) => ({ evidenceIds: [`evidence:${source}:${index}`] });
    const snapshot = await collectNetwork({
      ...PASSIVE,
      profile,
      earlierIds: earlierIds(history),
      cidr: ["standard", "deep"].includes(profile) ? cidr : undefined,
      allowedCIDRs: ["192.168.44.0/28"],
      reverseLookup: async () => [],
      runner: async (command, args) => {
        if (command === "ping") {
          if (answers.some((last) => args.includes(`192.168.44.${last}`))) return { stdout: "", stderr: "" };
          throw Object.assign(new Error("no answer"), { code: 1 });
        }
        if (args.includes("address")) return { stdout: JSON.stringify(interfaces), stderr: "" };
        return args.includes("neigh") ? { stdout: JSON.stringify(neighbors), stderr: "" } : fixtureRunner(command, args);
      },
      controllerCollector: async () => ({
        devices: Object.entries(files).flatMap(([source, { devices }]) => devices.map(([id, last, addresses, extra]) => record(id, last, addresses, { ...from(source), ...extra }))),
        links: Object.entries(files).flatMap(([source, { links = [] }]) => links.map(([start, end]) => change({ id: `${source}:${start}-${end}`, source: start, target: end, ...from(source) }))),
        services: [], evidence, warnings: [],
      }),
      discoveryCollector: async () => ({ mdns: [], ssdp: [], evidence: [], warnings: [] }),
      snmpTargets: snmp ? [{ host: `192.168.44.${snmp.target}`, user: "fixture", level: "noAuthNoPriv" }] : [],
      snmpCollector: async () => ({ observations: snmp ? [{ target: `192.168.44.${snmp.target}`, fdb: snmp.fdb.map((last) => ({ mac: `02:00:00:00:00:${last}`, interfaceIndex: last })), evidenceIds: ["evidence:snmp"] }] : [], evidence: [], warnings: [] }),
    });
    history.push({ ...snapshot, id: `snapshot:${index}`, observedAt: `2026-08-30T00:0${index}:00.000Z` });
  }
  const current = composeCurrentSnapshot(history);
  const labels = new Map(current.devices.map((device) => [device.id, device.mac?.slice(-2) ?? device.addresses[0]?.slice(10) ?? device.id]));
  return { current, last: history.at(-1), links: current.explicitLinks.map((item) => [item.id.replace(/^link:fdb:.*:/, "fdb:"), labels.get(item.source), labels.get(item.target)]) };
}

test("[EXT-06, INV-04] a link follows the device that the id meant in the same file", async () => {
  const known = [neighbor(20, 20), neighbor(30, 30)];
  // Both files describe one device, but only the first one calls it "5".
  const files = { a: { devices: [["5", 20, [20]]] }, b: { devices: [["1", 20, [20]], ["3", 30, [30]]] } };
  const other = await currentState({ files, neighbors: known }, { files: { a: { devices: [] }, b: { devices: [["5"], ["3", 30, [30]]], links: [["3", "5"]] } }, neighbors: known });
  assert.deepEqual(other.links, []);
  // The device has a local id, and the export does not report its address any more.
  const same = await currentState({ files, neighbors: known }, { files: { b: { devices: [["1"], ["3", 30, [30]]], links: [["3", "1"]] } }, neighbors: known });
  assert.deepEqual(same.links, [["b:3-1", "30", "20"]]);
  // The file used the id for another device in between, which only the export showed.
  const reused = await currentState({ files, neighbors: known }, { files: { b: { devices: [["1", 40, [40]]] } }, neighbors: known }, { files: { b: { devices: [["1"], ["3", 30, [30]]], links: [["3", "1"]] } }, neighbors: known });
  assert.deepEqual(reused.links, []);
  // Another file uses the id for a device that has an address now.
  const shared = await currentState({ files: { a: { devices: [["5", 20, [20]]] }, b: { devices: [["5", 40, [40]]] } }, neighbors: [neighbor(40, 40)] },
    { files: { a: { devices: [["5", 20, [20]]] }, b: { devices: [["5"], ["3", 30, [30]]], links: [["3", "5"]] } }, neighbors: [neighbor(40, 40)] });
  assert.deepEqual(shared.links, [["b:3-5", "30", "40"]]);
  // The other end is a device whose id in the scan is the same as the one that the file could not resolve.
  const sameText = await currentState({ files: { b: { devices: [["5", 40, [40]]] } }, neighbors: [neighbor(40, 40)] },
    { files: { a: { devices: [["5", 20, [20]]] }, b: { devices: [["5"], ["3", 20]], links: [["3", "5"]] } }, neighbors: [neighbor(40, 40)] });
  assert.deepEqual(sameText.links, [["b:3-5", "20", "40"]]);
  // The export uses the id that a scan gave to a local device, which only an earlier scan found.
  const local = "device:mac:02:00:00:00:00:40";
  const files2 = { b: { devices: [[local], ["3", 30, [30]]], links: [["3", local]] } };
  const deep = { profile: "deep", files: {}, neighbors: [neighbor(40, 40)] };
  assert.deepEqual((await currentState(deep, { files: files2 })).links, [[`b:3-${local}`, "30", "40"]]);
});

test("[EXT-06, INV-04] an export that lists a new IP address for an id does not hide the device that had it earlier", async () => {
  const { current } = await currentState({ profile: "deep", files: { a: { devices: [["1", null, [20]]] } }, neighbors: [neighbor(20, 20)] }, { files: { a: { devices: [["1", null, [21]]] } } });
  assert.deepEqual(current.devices.map((device) => [device.mac?.slice(-2) ?? null, device.addresses]).filter(([, addresses]) => /4[.]2/.test(addresses[0])), [[null, ["192.168.44.21"]], ["20", ["192.168.44.20"]]]);
});

test("[EXT-06, INV-04] the order of the exports of an earlier scan does not change which of their devices are combined", async () => {
  const files = [["a", { devices: [["1", null, [20]]] }], ["b", { devices: [["2", 30, [20]]] }]];
  for (const order of [files, files.toReversed()]) {
    const { current } = await currentState({ profile: "deep", files: Object.fromEntries(order), snmp: { target: 20, fdb: [] } }, { files: { a: { devices: [["1", null, [31]]] } }, neighbors: [neighbor(30, 31)] });
    assert.deepEqual(current.devices.map(({ id, mac, addresses }) => [id, mac?.slice(-2), addresses]).filter(([id]) => id !== "device:self"), [["device:mac:02:00:00:00:00:30", "30", ["192.168.44.31", "192.168.44.20"]]]);
  }
});

test("[EXT-06, INV-04] a link to a responding device does not lead to another device with its id", async () => {
  const answered = "device:ip:192.168.44.2";
  const files = { a: { devices: [["3", 30, [30]], [answered]], links: [["3", answered]] }, b: { devices: [[answered, 40, [40]]] } };
  const { links } = await currentState({ profile: "deep", files: {}, answers: [2] }, { files });
  assert.deepEqual(links, []);
});

test("[EXT-06, INV-04] an id that only another file used earlier means the device of that file", async () => {
  const known = [neighbor(20, 20)];
  const files = { a: { devices: [["3", 30, [30]]], links: [["3", "x"]] } };
  const state = async (...earlier) => (await currentState({ files: Object.fromEntries(earlier), neighbors: known }, { files, neighbors: known })).links;
  assert.deepEqual(await state(["b", { devices: [["x", 20, [20]]] }]), [["a:3-x", "30", "20"]]);
  // Two files used it for different devices.
  assert.deepEqual(await state(["b", { devices: [["x", 20, [20]]] }], ["c", { devices: [["x", 40, [40]]] }]), []);
  assert.deepEqual(await state(["b", { devices: [["x", 20, [20]]] }], ["c", { devices: [["x", null, [40]]] }]), []);
});

test("[EXT-06, INV-04] two exports keep their links with one link id if an earlier scan shows different devices", async () => {
  const connect = (devices) => ({ devices: [["sw", 10, [10]], ...devices], links: [["sw", "x"]] });
  const known = [neighbor(20, 20)];
  const sameLinkId = (item) => ({ ...item, id: "L" });
  const { links } = await currentState({ files: { a: connect([["x", 20, [20]]]) }, neighbors: known }, { files: { a: connect([["x"]]), b: connect([["x", 40, [40]]]) }, neighbors: known, change: sameLinkId });
  assert.deepEqual(links.map(([, ...ends]) => ends).sort(), [["10", "20"], ["10", "40"]]);
  // Links between the same devices can still differ in their layer.
  const layers = await currentState({ files: { a: connect([["x", 20, [20]]]) }, neighbors: known }, { files: { a: connect([["x"]]), b: connect([["x", 20, [20]]]) }, neighbors: known, change: (item) => ({ ...item, id: "L", layer: item.evidenceIds[0].includes(":a:") ? "l3" : "l2" }) });
  assert.deepEqual(layers.links.map(([, ...ends]) => ends), [["10", "20"], ["10", "20"]]);
  // Files that report the same connection still share the link.
  const same = await currentState({ files: { a: connect([["x", 20, [20]]]) }, neighbors: known }, { files: { a: connect([["x"]]), b: connect([["x", 20, [20]]]) }, neighbors: known, change: sameLinkId });
  assert.deepEqual(same.links.map(([, ...ends]) => ends), [["10", "20"]]);
});

test("[EXT-06, INV-04] an id that its file does not list any more keeps its meaning if another file uses it", async () => {
  const known = [neighbor(20, 20)];
  const before = { a: { devices: [["x", 20, [20]], ["3", 30, [30]]], links: [["3", "x"]] } };
  const state = async (first, other, neighbors) => (await currentState({ files: first, neighbors }, { files: { a: { devices: [["3", 30, [30]]], links: [["3", "x"]] }, b: { devices: [other] } }, neighbors })).links;
  assert.deepEqual(await state(before, ["x", 40, [40]], known), [["a:3-x", "30", "20"]]);
  // The scans do not find the device any more.
  assert.deepEqual(await state(before, ["x", 40, [40]], []), []);
  // The device moved to the other file.
  assert.deepEqual(await state(before, ["x", 20, [21]], []), [["a:3-x", "30", "20"]]);
  assert.deepEqual(await state({ a: { devices: [["x", null, [20]], ["3", 30, [30]]] } }, ["x", null, [20]], []), [["a:3-x", "30", ".20"]]);
  assert.deepEqual(await state({ a: { devices: [["x", null, [20]], ["3", 30, [30]]] } }, ["x", null, [40]], []), []);
  const own = [["x", null, [20]], ["3", 30, [30]]];
  const listed = await currentState({ files: { a: { devices: own } } }, { files: { a: { devices: [["x"], own[1]], links: [["3", "x"]] }, b: { devices: [own[0]] } } });
  assert.deepEqual(listed.links, [["a:3-x", "30", ".20"]]);
  // The file never said which device it means.
  assert.deepEqual(await state({ a: { devices: [["x"], ["3", 30, [30]]] } }, ["x", 40, [40]], []), [["a:3-x", "30", "40"]]);
});

test("[EXT-06, INV-04] an id without an address keeps its earlier meaning if another local device has that id now", async () => {
  const id = "device:ip:192.168.44.20";
  const earlier = { files: { a: { devices: [[id, 20, [20]], ["3", 30, [30]]] } }, neighbors: [neighbor(20, 20)] };
  const later = { files: { a: { devices: [[id], ["3", 30, [30]]], links: [["3", id]] } } };
  const unknown = { ...neighbor(20, 20), lladdr: undefined };
  const { links, last } = await currentState(earlier, { ...later, neighbors: [neighbor(20, 21), unknown] });
  assert.deepEqual(links, [[`a:3-${id}`, "30", "20"]]);
  assert.equal(last.exportedIds[0].ids[0].deviceId, undefined);
  // Without an earlier meaning, it is the local device.
  const local = await currentState({ ...later, neighbors: [neighbor(20, 21), unknown] });
  assert.deepEqual(local.last.explicitLinks.map(({ target }) => target), [id]);
});

test("[EXT-06, INV-04] a device with an EUI-64 address stays the same if another export lists it", async () => {
  const [first, second] = ["00:12:4b:00:01:23:45:67", "00:12:4b:00:01:23:45:68"];
  const state = async (mac) => currentState({ files: { a: { devices: [["x", null, null, { mac: first }], ["3", 30, [30]]] } } }, { files: { a: { devices: [["3", 30, [30]]], links: [["3", "x"]] }, b: { devices: [["x", null, null, { mac }]] } } });
  assert.deepEqual((await state(first)).links, [["a:3-x", "30", "x"]]);
  assert.deepEqual((await state(second)).links, []);
  // One address alone shows nothing.
  const [known, unknown] = [{ id: "x", eui64: "00124b0001234567" }, { id: "x" }];
  for (const pair of [[known, unknown], [unknown, known]]) assert.deepEqual([isOtherDevice(...pair, false), isOtherDevice(...pair, true)], [false, true]);
});

test("[EXT-06] an EUI-64 address does not separate the records of a device that also has a MAC address", async () => {
  const mac = "00:12:4b:00:01:23:45:67";
  const { devices } = await collectWithController([neighbor(20, 2)], [record("hub", null, [2], { mac }), record("hub", null, undefined, { mac, evidenceIds: ["evidence:second"] })], []);
  assert.deepEqual(devices.filter(({ id }) => id !== "device:self").map((device) => [device.id, device.mac.slice(-2)]), [["device:mac:02:00:00:00:00:20", "20"]]);
});

test("[EXT-06, INV-04] an id means one device if all files that list it mean the same one", async () => {
  const state = async (other) => (await currentState({ files: { b: { devices: [["x", 20, [20]]] } } }, { files: { a: { devices: [["3", 30, [30]]], links: [["3", "x"]] }, b: { devices: [["x"]] }, c: { devices: [["x", ...other]] } }, neighbors: [neighbor(20, 20)] })).links;
  assert.deepEqual(await state([20, [20]]), [["a:3-x", "30", "20"]]);
  assert.deepEqual(await state([40, [40]]), []);
  // Only the last meaning in a file that still lists the id counts.
  const x = (...device) => ({ devices: [["x", ...device]] });
  const { links } = await currentState({ files: { b: x(50, [50]) } }, { files: { b: x(20, [20]) } }, { files: { b: x(), c: x(40, [40]) } }, { files: { a: { devices: [["3", 30, [30]]], links: [["3", "x"]] }, b: x() }, neighbors: [neighbor(20, 20), neighbor(40, 40), neighbor(50, 50)] });
  assert.deepEqual(links, [["a:3-x", "30", "20"]]);
});

test("[EXT-06, INV-04] a file that listed an id without an address only earlier can refer to the device of another file", async () => {
  const links = { links: [["3", "x"]] };
  const state = async (...now) => (await currentState({ files: { a: { devices: [["x"]] } } }, { files: { a: { devices: [["3", 30, [30]], ...now], ...links }, b: { devices: [["x"]] }, c: { devices: [["x", 40, [40]]] } } })).links;
  assert.deepEqual(await state(), [["a:3-x", "30", "40"]]);
  assert.deepEqual(await state(["x"]), []);
});

test("[EXT-06, INV-04] an id keeps the MAC address that an earlier scan showed for its IP address", async () => {
  const b = { devices: [["2", null, [18]], ["sw", 10, [10]]], links: [["sw", "2"]] };
  const later = { a: { devices: [["2", 13, [18]]] }, b: { ...b, devices: [b.devices[1]] } };
  const state = async (address) => (await currentState({ files: { b }, neighbors: [neighbor(12, 18)] }, { files: { b } }, { files: later, neighbors: [neighbor(13, 18), ...(address ? [neighbor(12, address)] : [])] })).links;
  assert.deepEqual(await state(), []);
  assert.deepEqual(await state(19), [["b:sw-2", "10", "12"]]);
});

test("[EXT-06, INV-04] a scan that did not confirm a device does not hide the one that did", async () => {
  const sw = ["sw", 10, [10]], links = [["sw", "web"]], web = { a: { devices: [sw, ["web", null, [2]]] } };
  const elsewhere = { profile: "deep", cidr: "192.168.44.4/30" };
  const { current, links: shown } = await currentState({ profile: "standard", files: web, answers: [2] }, { ...elsewhere, files: web }, { files: { a: { devices: [sw], links } } });
  assert.ok(current.devices.some(({ id }) => id === "web"));
  assert.deepEqual(shown, [["a:sw-web", "10", ".2"]]);
  // The export showed another address since then, which nothing confirmed.
  for (const between of [elsewhere, {}]) {
    const changed = await currentState({ profile: "standard", files: web, answers: [2] }, { ...between, files: { a: { devices: [sw, ["web", null, [3]]] } } }, { files: { a: { devices: [sw], links } } });
    assert.deepEqual(changed.links, []);
  }
  // The device was only an address of a response.
  const address = "device:ip:192.168.44.2";
  const later = { files: { a: { devices: [sw], links: [["sw", address]] } } };
  for (const addresses of [[2], [2, 3]]) {
    const only = await currentState({ profile: "standard", files: {}, answers: [2] }, { ...elsewhere, files: { a: { devices: [sw, [address, null, addresses]] } } }, later);
    assert.deepEqual(only.links.map(([id]) => id), [`a:sw-${address}`]);
  }
  // The export used the id for another address since then.
  const moved = await currentState({ profile: "standard", files: {}, answers: [2] }, { ...elsewhere, files: { a: { devices: [sw, [address, null, [3]]] } } }, later);
  assert.deepEqual(moved.links, []);
});

test("[EXT-06, INV-04] a device without a MAC address keeps its links when another export lists it after a deep scan", async () => {
  const sw = ["sw", 10, [10]];
  const files = { a: { devices: [sw, ["x", null, [20]]] }, c: { devices: [["x", null, [29]]] } };
  for (const profile of ["passive", "deep"]) {
    const { links } = await currentState({ profile, files }, { files: { a: { devices: [sw], links: [["sw", "x"]] }, b: { devices: [["x", null, [20]]] } } });
    assert.deepEqual(links, [["a:sw-x", "10", ".20"]]);
  }
});

test("[EXT-06] an exported device with the MAC address of one local entry and the IP address of another one is one device", async () => {
  const known = [neighbor(30, 4), { ...neighbor(20, 2), lladdr: undefined }];
  const devices = [record("ap", 30, [2]), record("ap", null, [2], { evidenceIds: ["evidence:second"] }), record("sw", 10)];
  const { links } = await collectWithController(known, devices, [link("a", "sw", "ap"), link("b", "sw", "ap", "evidence:second"), link("c", "sw", "ap", "evidence:third")]);
  assert.deepEqual(links.map(([id, , target]) => [id, target]), ["a", "b", "c"].map((id) => [id, "device:mac:02:00:00:00:00:30"]));
});

test("[EXT-06] an id that connects several devices only through a chain does not separate the records of another id", async () => {
  const from = (file) => ({ evidenceIds: [file] });
  const devices = [record("1", 10, [10]), record("2", 10, [10]), record("1", null, [10, 20], from("evidence:second")), record("1", 20, [20], from("evidence:third")), record("2", null, [10], from("evidence:third")), record("sw", 99)];
  for (const order of [devices, devices.toReversed()]) {
    const { links } = await collectWithController([], order, [link("l", "sw", "2", "evidence:third")]);
    assert.deepEqual(links, [["l", "sw", "2"]]);
  }
});

test("[EXT-06, EXT-14, INV-04] a controller link with the id of an SNMP link hides none of them", async () => {
  const files = { a: { devices: [["sw", 10, [10]], ["ap", 20, [20]], ["other", 40, [40]]], links: [["sw", "other"]] } };
  const deep = { profile: "deep", files, neighbors: [neighbor(30, 2)], snmp: { target: 2, fdb: [20] } };
  const found = (await currentState(deep)).last.explicitLinks.find(({ id }) => id.startsWith("link:fdb:"));
  const change = (item) => ({ ...item, id: found.id });
  for (const scans of [[{ ...deep, change }], [deep, { files, change }]]) {
    const { current, links } = await currentState(...scans);
    assert.deepEqual(links.map(([, ...ends]) => ends).sort(), [["10", "40"], ["30", "20"]]);
    assert.equal(new Set(current.explicitLinks.map(({ id }) => id)).size, 2);
    // The id of the SNMP link stays.
    assert.equal(current.explicitLinks.find(({ id }) => id === found.id).source, "device:mac:02:00:00:00:00:30");
  }
  // The new id of a link can be the one of another link.
  const [first] = (await currentState(deep, { files, change })).current.explicitLinks.filter(({ id }) => id !== found.id);
  const third = { a: { ...files.a, links: [...files.a.links, ["other", "ap"]] } };
  const taken = await currentState(deep, { files: third, change: (item) => ({ ...item, id: item.source === "sw" ? found.id : first.id }) });
  assert.deepEqual(taken.links.map(([, ...ends]) => ends).sort(), [["10", "40"], ["30", "20"], ["40", "20"]]);
  // They can also be the same connection.
  const same = { a: { devices: [...files.a.devices, ["hub", 30, [2]]], links: [["ap", "hub"]] } };
  const alike = (item) => ({ ...item, ...found, evidenceIds: item.evidenceIds });
  assert.equal((await currentState(deep, { files: same, change: alike })).links.length, 1);
  // Another file uses the id for another connection.
  const other = { b: { devices: files.a.devices, links: [["sw", "other"]] } };
  const both = await currentState(deep, { files: { ...same, ...other }, change: (item) => item.source === "sw" ? { ...item, id: found.id } : alike(item) });
  assert.deepEqual(both.links.map(([, ...ends]) => ends).sort(), [["10", "40"], ["30", "20"]]);
});

test("[EXT-06, INV-04] two exports that report one connection share its link also if a third one uses the link id", async () => {
  const local = "device:mac:02:00:00:00:00:20", sw = ["sw", 10, [10]];
  const change = (item) => ({ ...item, id: "L" });
  const c = { devices: [["other", 40, [40]]], links: [["sw", "other"]] };
  const files = { a: { devices: [sw], links: [["sw", local]] }, b: { devices: [], links: [["sw", local]] }, c };
  const ends = async (...scans) => (await currentState(...scans)).links.map(([, ...item]) => item).sort();
  assert.deepEqual(await ends({ profile: "deep", files: {}, neighbors: [neighbor(20, 20)] }, { files, change }), [["10", "20"], ["10", "40"]]);
  // Only one of them needs the earlier scan.
  const named = { ...files, a: { devices: [sw, ["x", 20, [20]]], links: [["sw", "x"]] }, b: { devices: [["y"]], links: [["sw", "y"]] } };
  assert.deepEqual(await ends({ profile: "deep", files: { b: { devices: [["y", 20, [20]]] } }, neighbors: [neighbor(20, 20)] }, { files: named, change }), [["10", "20"], ["10", "40"]]);
});

test("[EXT-06] the order of the records does not change the id of a device with an EUI-64 address", async () => {
  const records = [record("z", null, undefined, { name: "Sensor" }), record("z", null, undefined, { mac: "00:11:22:33:44:55:66:77" })];
  const idOf = async (order) => (await collectWithController([], [...order, record("z", 20, [20], { evidenceIds: ["evidence:second"] })], [])).devices.find(({ name }) => name === "Sensor").id;
  assert.equal(await idOf(records), await idOf(records.toReversed()));
});

test("[EXT-06] an EUI-64 address of only zeros or ff counts as missing", async () => {
  const devices = ["00:00:00:00:00:00:00:00", "ff:ff:ff:ff:ff:ff:ff:ff", "0x0000000000000000", " 0xffffffffffffffff"].map((mac, index) => record(`z${index}`, null, undefined, { mac }));
  assert.deepEqual((await collectWithController([], devices, [])).devices.map(({ id }) => id), ["device:self"]);
});

test("[EXT-14] SNMP is degraded if an answer is not assigned to any device", async () => {
  const scan = async (...devices) => (await currentState({ profile: "deep", files: { a: { devices } }, snmp: { target: 20, fdb: [] } })).last;
  const conflict = await scan(["x", 20, [20]], ["y", 30, [20]]);
  assert.equal(conflict.warnings.filter((warning) => warning.startsWith("SNMP 192.168.44.20:")).length, 1);
  assert.equal(conflict.sources.find(({ id }) => id === "snmpv3").status, "degraded");
  assert.equal((await scan(["x", 20, [20]])).sources.find(({ id }) => id === "snmpv3").status, "connected");
});

test("[EXT-06, EXT-14] an exported EUI-64 address identifies local devices without a MAC address that have its IP addresses", async () => {
  const mac = "00:12:4b:00:01:23:45:67", bare = (address) => ({ ...neighbor(0, address), lladdr: undefined }), sensor = (...addresses) => ["sensor", null, addresses, { mac }];
  const sw = ["sw", 10, [10]], neighbors = [bare(2), bare(3)];
  const third = { devices: [sw], links: [["sw", "sensor"]] };
  const split = { a: { devices: [sw, sensor(2)], links: [["sw", "sensor"]] }, b: { devices: [sw, sensor(3)], links: [["sw", "sensor"]] }, c: third };
  for (const files of [split, { a: { devices: [sw, sensor(2, 3)], links: [["sw", "sensor"]] }, c: third }]) {
    const { current } = await currentState({ files, neighbors });
    assert.equal(current.explicitLinks.length, Object.keys(files).length);
    assert.equal(new Set(current.explicitLinks.map(({ target }) => target)).size, 1);
  }
  // So can one that another export gives a MAC address, whatever the order of the exports is.
  const both = { a: { devices: [sw, sensor(2, 3)], links: [["sw", "sensor"]] }, b: { devices: [["other", 20, [3]]], links: [["other", "sw"]] } };
  const ends = async (files) => (await currentState({ files, neighbors })).current.explicitLinks.map(({ source, target }) => [source, target]).sort();
  assert.deepEqual(await ends(both), [["device:ip:192.168.44.3", "sw"]]);
  assert.deepEqual(await ends({ b: both.b, a: both.a }), [["device:ip:192.168.44.3", "sw"]]);
  assert.deepEqual(await ends({ ...split, d: both.b }), await ends({ d: both.b, ...split }));
  assert.equal((await ends({ ...split, d: both.b })).some(([, target]) => target === "device:ip:192.168.44.2"), true);
  // A local device with a MAC address can be another one.
  const other = await currentState({ files: split, neighbors: [bare(2), neighbor(30, 3)] });
  assert.equal(other.current.explicitLinks.some(({ source, target }) => source === target), false);
  assert.equal(new Set(other.current.explicitLinks.map(({ target }) => target)).size, 2);
});

test("[EXT-06, INV-04] a link to an unknown MAC address does not lead to a device without one", async () => {
  for (const mac of ["00:00:00:00:00:00", "ff:ff:ff:ff:ff:ff", "null"]) {
    const { links } = await currentState({ files: { a: { devices: [["3", 30, [30]], ["4", null, [40]]], links: [["3", `device:mac:${mac}`]] } } });
    assert.deepEqual(links, []);
  }
});

test("[EXT-06] another device with the same id does not separate the records of an EUI-64 address", async () => {
  const [first, second] = ["00:12:4b:00:01:23:45:67", "00:12:4b:00:01:23:45:68"];
  const devices = [record("hub", null, [42], { mac: first, name: "Hub" }), record("hub", null, undefined, { mac: first, evidenceIds: ["evidence:second"] }), record("hub", null, [42], { mac: second, evidenceIds: ["evidence:third"] })];
  for (const order of [devices, devices.toReversed()]) assert.equal((await collectWithController([], order, [])).devices.filter(({ id }) => id !== "device:self").length, 2);
});

test("[EXT-06, INV-04] a device does not get the EUI-64 address that an earlier scan showed at its IP address", async () => {
  const unknown = [{ ...neighbor(20, 2), lladdr: undefined }];
  const { current } = await currentState({ profile: "deep", files: { a: { devices: [["hub", null, [2], { mac: "00:12:4b:00:01:23:45:67" }]] } }, neighbors: unknown }, { files: {}, neighbors: unknown });
  assert.deepEqual(current.devices.filter(({ id }) => id !== "device:self").map(({ id, eui64 }) => [id, eui64]), [["device:ip:192.168.44.2", undefined]]);
});

test("[EXT-06] the order of the addresses does not change whether records describe one device", async () => {
  const second = { evidenceIds: ["evidence:second"] }, sw = record("sw", 10), links = [link("a", "sw", "ap"), link("b", "sw", "ap", "evidence:second")];
  const unknown = [2, 3].map((address) => ({ ...neighbor(20, address), lladdr: undefined }));
  for (const addresses of [[2, 3], [3, 2]]) {
    const { links: found } = await collectWithController(unknown, [record("ap", null, [2]), record("ap", null, addresses, second), sw], links);
    assert.deepEqual(found, [["a", "sw", "device:ip:192.168.44.2"]]);
    const named = await collectWithController([neighbor(20, 2), neighbor(30, 3)], [record("ap", 20, [2]), record("ap", null, addresses, second), sw], links);
    assert.deepEqual(named.links, [["a", "sw", "device:mac:02:00:00:00:00:20"]]);
  }
});

test("[EXT-06, INV-04] an id that one export repeats for several devices leads to none of them from another export", async () => {
  const a = { devices: [["sw", 10, [10]]], links: [["sw", "x"]] }, repeated = [["x", 20, [20]], ["x", 40, [40]]];
  for (const others of [{}, { d: { devices: [["x", 20, [20]]] } }]) assert.deepEqual((await currentState({ files: { a, b: { devices: repeated }, c: { devices: [["x"]] }, ...others } })).links, []);
  const known = [neighbor(20, 20), neighbor(40, 40)];
  assert.deepEqual((await currentState({ files: { b: { devices: repeated } }, neighbors: known }, { files: { a, b: { devices: [["x"]] } }, neighbors: known })).links, []);
});

test("[EXT-06, INV-04] a link of another export uses the MAC address that an earlier scan showed for the id", async () => {
  const b = { devices: [["2", null, [18]]] }, c = { devices: [["sw", 10, [10]]], links: [["sw", "2"]] };
  const state = async (files) => (await currentState({ files: { b }, neighbors: [neighbor(12, 18)] }, { files: { b } }, { files: { c, ...files }, neighbors: [neighbor(13, 18), neighbor(12, 19)] })).links;
  assert.deepEqual(await state({ b: { devices: [] } }), [["c:sw-2", "10", "12"]]);
  assert.deepEqual(await state({ b: { devices: [["2"]] }, a: { devices: [["2", 13, [18]]] } }), []);
  // The last MAC address at the IP address counts.
  const twice = await currentState(...[12, 13].map((last) => ({ files: { b }, neighbors: [neighbor(last, 18)] })), { files: { b } }, { files: { c }, neighbors: [neighbor(13, 17), neighbor(12, 19)] });
  assert.deepEqual(twice.links, [["c:sw-2", "10", "13"]]);
});

test("[EXT-06, INV-04] a device with an EUI-64 address keeps its links if another export gives it another id", async () => {
  const mac = "00:12:4b:00:01:23:45:67", sw = ["sw", 10, [10]];
  const state = async (...files) => (await currentState({ files: { a: { devices: [sw, ["x", null, null, { mac }]] } } }, { files: { a: { devices: [sw], links: [["sw", "x"]] }, ...Object.fromEntries(files.map((id) => [id, { devices: [[id, null, null, { mac }]] }])) } })).links;
  assert.deepEqual(await state("y"), [["a:sw-x", "10", "y"]]);
  // Nothing shows which one is meant.
  assert.deepEqual(await state("y", "z"), []);
});

test("[EXT-06, INV-04] the order of the exports of an earlier scan does not change its links", async () => {
  const files = [["a", { devices: [["pc", 10, [10]], ["cam", null, [9]]] }], ["b", { devices: [["switch", 12, [9]], ["cam", 13, [5]]] }]];
  const now = { files: { a: { devices: [["pc", 10, [10]], ["cam"]], links: [["pc", "cam"]] }, b: { devices: [] } }, neighbors: [neighbor(10, 10), { ...neighbor(12, 9), lladdr: undefined }] };
  const found = [];
  for (const order of [files, files.toReversed()]) found.push((await currentState({ profile: "deep", files: Object.fromEntries(order), snmp: { target: 9, fdb: [] } }, now)).links);
  assert.deepEqual(found, [[["a:pc-cam", "10", ".9"]], [["a:pc-cam", "10", ".9"]]]);
});

test("[EXT-06] an EUI-64 address that means unknown does not combine devices of two exports", async () => {
  const [mac, other] = ["0x0000000000000000", "0xffffffffffffffff"];
  for (const value of [mac, other]) {
    const { last } = await currentState({ files: Object.fromEntries([20, 30].map((address) => [`${address}`, { devices: [["1", null, [address], { mac: value }]] }])) });
    assert.equal(last.devices.filter(({ id }) => id !== "device:self").length, 2);
  }
});

test("[EXT-06] a record without an id does not hide the local device that has the id from its address", async () => {
  const unknown = [2, 3].map((address) => ({ ...neighbor(20, address), lladdr: undefined }));
  const { links } = await collectWithController(unknown, [record("sw", 10), record(undefined, null, [2, 3], { evidenceIds: ["evidence:second"] })], [link("l", "sw", "device:ip:192.168.44.2")]);
  assert.deepEqual(links, [["l", "sw", "device:ip:192.168.44.2"]]);
});

test("[EXT-06] a record belongs to the only device with its id and address if other exports use the id for further devices", async () => {
  const [second, third] = ["second", "third"].map((name) => ({ evidenceIds: [`evidence:${name}`] }));
  const records = [record("cam", 20, [2, 3]), record("cam", 30, [2], second), record("cam", null, [3], third), record("sw", 10, undefined, third)];
  for (const order of [records, records.toReversed()]) {
    const { devices, links } = await collectWithController([], order, [link("l", "sw", "cam", "evidence:third")]);
    assert.deepEqual(links, [["l", "sw", "device:mac:02:00:00:00:00:20"]]);
    assert.equal(devices.filter(({ id }) => id !== "device:self").length, 3);
  }
  // Several devices have the address of the record.
  const { devices } = await collectWithController([], [...records.slice(0, 2), record("cam", null, [2], third)], []);
  assert.equal(devices.filter(({ id }) => id !== "device:self").length, 3);
});

test("[EXT-06, INV-04] a response confirms no exported device if others could have answered", async () => {
  const later = { files: { a: { devices: [["sw", 10, [10]]], links: [["sw", "camera"], ["sw", "phone"]] } } };
  const state = async (camera, phone) => {
    const { current, links } = await currentState({ profile: "standard", files: { a: { devices: [camera] }, b: { devices: [phone] } }, answers: [2] }, later);
    return [current.devices.map(({ id }) => id).filter((id) => ["camera", "phone"].includes(id)), links.map(([id]) => id)];
  };
  for (const other of [null, 30]) assert.deepEqual(await state(["camera", other && 20, [2]], ["phone", other, [2]]), [[], []]);
  // The record with a MAC address comes before the one without, as for SNMP.
  assert.deepEqual(await state(["camera", 20, [2]], ["phone", null, [2]]), [["camera"], ["a:sw-camera"]]);
  // The same applies to an answer with SNMP.
  const { last } = await currentState({ profile: "deep", files: { a: { devices: [["camera", null, [2]]] }, b: { devices: [["phone", null, [2]]] } }, snmp: { target: 2, fdb: [] } });
  assert.deepEqual(last.devices.filter(({ sourceKinds }) => sourceKinds?.includes("snmpv3")), []);
});

test("[EXT-06, INV-04] a link does not lead to a device of another export that had another MAC address before", async () => {
  const sw = ["sw", 10, [10]];
  const { links } = await currentState({ files: { a: { devices: [sw, ["cam", 20, [9]]] }, b: { devices: [["cam", 30, [9]]] } } }, { files: { a: { devices: [sw, ["cam"]], links: [["sw", "cam"]] }, b: { devices: [["cam", null, [9]]] } } });
  assert.deepEqual(links, []);
});

test("[EXT-06, EXT-14, INV-04] a device that got the IP address of a removed one does not get its links", async () => {
  const ap = ["ap", 20, [20]], before = { files: { a: { devices: [["sw", 10, [2]], ap] } }, neighbors: [neighbor(10, 2)] }, links = [["sw", "ap"]];
  const deep = { ...before, profile: "deep", snmp: { target: 2, fdb: [20] } };
  for (const between of [[], [{ ...before, profile: "standard", answers: [2] }], [before, { ...before, profile: "standard", answers: [2] }]]) {
    const state = await currentState(deep, ...between, { files: { a: { devices: [["printer", null, [2]], ap], links } } });
    assert.deepEqual(state.links, []);
  }
});

test("[EXT-06, INV-04] scans with one EUI-64 address show one device", async () => {
  const mac = "00:12:4b:00:01:23:45:67", unknown = [{ ...neighbor(20, 2), lladdr: undefined }], sw = ["sw", 10, [10]];
  const before = { profile: "deep", files: { a: { devices: [["hub", null, [2], { mac }]] } }, neighbors: unknown };
  for (const [id, address] of [["hub", 3], ["coordinator", null]]) {
    const { current, links } = await currentState(before, { files: { a: { devices: [sw], links: [["sw", "hub"]] }, b: { devices: [[id, null, address && [address], { mac }]] } } });
    assert.equal(current.devices.filter(({ eui64 }) => eui64).length, 1);
    assert.deepEqual(links.map(([linkId]) => linkId), ["a:sw-hub"]);
  }
});

test("[EXT-06, INV-04] an EUI-64 address that several devices have does not connect one of an earlier scan", async () => {
  const mac = "00:12:4b:00:01:23:45:67", files = (...ids) => ({ files: Object.fromEntries(ids.map((id) => [id, { devices: [[id, null, null, { mac }]] }])) });
  const found = { ...files("hub"), profile: "deep", neighbors: [{ ...neighbor(20, 2), lladdr: undefined }] };
  found.files.hub.devices[0][2] = [2];
  const ids = async (later) => (await currentState(found, later)).current.devices.map(({ id }) => id).filter((id) => id !== "device:self");
  assert.deepEqual(await ids(files("y")), ["y"]);
  assert.deepEqual(await ids(files("y", "z")), ["y", "z", "device:ip:192.168.44.2"]);
});

test("[EXT-06, INV-04] an EUI-64 address leads to the device whose MAC address a scan showed with it", async () => {
  const mac = "00:12:4b:00:01:23:45:67", sw = ["sw", 10, [10]], linked = { devices: [sw], links: [["sw", "x"]] };
  const both = (last) => [["x", last, [20]], ["x", null, [20], { mac }]];
  // Local collection still finds the device by its MAC address, but no export knows its EUI-64 address now.
  const local = { neighbors: [neighbor(20, 20)] };
  for (const profile of ["passive", "deep"]) {
    const { links } = await currentState({ files: { a: { devices: [["x", null, null, { mac }]] } } }, { ...local, profile, files: { a: linked, b: { devices: both(20) } } }, { ...local, files: { a: linked } });
    assert.deepEqual(links, [["a:sw-x", "10", "20"]]);
  }
  // A device with another MAC address is another one.
  const files = Object.fromEntries(both(20).map((item, index) => [index ? "b" : "a", { devices: [item] }]));
  const { links } = await currentState({ files }, { files: { a: linked, c: { devices: [["new", 30, [30]], ["new", null, [30], { mac }]] } } });
  assert.deepEqual(links, []);
});

test("[EXT-06, INV-04] an EUI-64 address that a scan showed with several MAC addresses leads to none of them", async () => {
  const mac = "00:12:4b:00:01:23:45:67", sw = ["sw", 10, [10]], linked = { devices: [sw], links: [["sw", "x"]] };
  const files = [["b", 20], ["c", 30]].map(([id, last]) => [id, { devices: [[id, last, [last]], [id, null, [last], { mac }]] }]);
  const neighbors = [neighbor(20, 20), neighbor(30, 30)];
  const state = async (entries) => (await currentState({ files: { a: { devices: [["x", null, null, { mac }]] } } }, { files: { a: linked, ...Object.fromEntries(entries) }, neighbors }, { files: { a: linked }, neighbors })).links;
  assert.deepEqual(await state([files[1]]), [["a:sw-x", "10", "30"]]);
  for (const order of [files, files.toReversed()]) assert.deepEqual(await state(order), []);
});

test("[EXT-06] a file name that looks like an IP address does not connect records", async () => {
  const { last } = await currentState({ files: { "192.168.44.20": { devices: [["x", null, [30]]] }, b: { devices: [["x", null, [20]]] } } });
  assert.deepEqual(last.devices.filter(({ id }) => id !== "device:self").map(({ addresses }) => addresses.length), [1, 1]);
});

test("[EXT-06, EXT-14, INV-04] devices of two scans with different EUI-64 addresses are not combined", async () => {
  const [first, second] = ["67", "68"].map((last) => `00:12:4b:00:01:23:45:${last}`), ap = ["ap", 20, [20]];
  const before = { profile: "deep", files: { a: { devices: [["hub", null, [2], { mac: first }], ap] } }, snmp: { target: 2, fdb: [20] } };
  for (const id of ["hub", "other"]) {
    const { current } = await currentState(before, { files: { a: { devices: [[id, null, [2], { mac: second }], ap] } } });
    assert.deepEqual(current.devices.filter(({ eui64 }) => eui64).map(({ eui64 }) => eui64.slice(-2)), ["68", "67"]);
    const source = current.explicitLinks.find(({ relation }) => relation === "forwarding-table")?.source;
    assert.equal(current.devices.find((device) => device.id === source).eui64.slice(-2), "67");
  }
});

test("[EXT-06, INV-04] an older record without a MAC address does not lead a link to a device with another one", async () => {
  const sw = ["sw", 10, [10]], b = { devices: [["cam", null, [2]]] }, links = [["sw", "cam"]], neighbors = [neighbor(20, 2)];
  const state = async (...files) => (await currentState({ profile: "deep", files: { b } }, { files: { a: { devices: [sw, ["cam", 30, [2]]] }, b } }, ...files.map((item) => ({ files: item, neighbors })))).links;
  assert.deepEqual(await state({ a: { devices: [sw], links }, b }), []);
  assert.deepEqual(await state({ a: { devices: [sw, ["cam"]], links }, b }), []);
  assert.deepEqual(await state({ a: { devices: [sw], links }, b: { devices: [["cam", 20, [2]]] } }), []);
});

test("[EXT-06, INV-04] the id of a file means its device also if another file gave the device its id", async () => {
  const before = [["wifi", { devices: [["ap-1", 20]] }], ["lan", { devices: [["port-8", 20], ["core", 10]] }]];
  const now = { files: { wifi: { devices: [["ap-1", null, [2]]] }, lan: { devices: [["core", 10]], links: [["core", "port-8"]] } } };
  for (const order of [before, before.toReversed()]) {
    const { links, current } = await currentState({ profile: "standard", files: Object.fromEntries(order) }, now);
    assert.deepEqual([links, current.devices.length], [[["lan:core-port-8", "10", ".2"]], 3]);
  }
});

test("[EXT-06, INV-04] a local refresh does not combine devices that an export lists with one id", async () => {
  const devices = [["1", null, [20], { mac: "00:12:4b:00:01:23:45:67" }], ["1", 21, [21]], ["1", 22, [22]]];
  const devicesOf = async (...scans) => (await currentState(...scans)).current.devices.map(({ addresses }) => addresses.map((address) => address.slice(-2))).filter(([last]) => /2./.test(last)).sort();
  assert.deepEqual(await devicesOf({ files: { a: { devices } } }), [["20"], ["21"], ["22"]]);
  assert.deepEqual(await devicesOf({ files: { a: { devices } } }, { profile: "local", files: {} }), [["20"], ["21"], ["22"]]);
});

test("[EXT-06, INV-04] a link does not lead to a device that an earlier scan found with other hardware", async () => {
  const sw = ["sw", 10, [10]], a = { devices: [sw], links: [["sw", "cam"]] }, b = { devices: [["cam", null, [2]]] };
  const eui = (last) => ({ mac: `00:12:4b:00:01:23:45:${last}` });
  for (const [first, second] of [[["cam", 30, [2]], ["cam", 40, [2]]], [["cam", null, [2], eui(67)], ["cam", null, [2], eui(68)]]]) {
    const { links } = await currentState({ profile: "standard", files: { a: { devices: [sw, ["cam", null, [2]]] } }, answers: [2] },
      { profile: "deep", files: { a: { devices: [sw, first] } }, snmp: { target: 2, fdb: [] } }, { files: { a: { devices: [sw, second] } } }, { files: { a, b } });
    assert.deepEqual(links, []);
  }
  const { links } = await currentState({ files: { a: { devices: [sw, ["cam", 30, [2]]] } }, neighbors: [neighbor(30, 2)] }, { profile: "deep", files: {}, neighbors: [neighbor(20, 2)] }, { files: { a, b } });
  assert.deepEqual(links, []);
});

test("[EXT-06, EXT-14, INV-04] an earlier device that two exports now show as different ones is none of them", async () => {
  const files = (first, second) => [["a", { devices: [["sw-a", first, [2]]] }], ["b", { devices: [["sw-b", second, [2]], ["ap", 20, [20]]] }]];
  for (const order of [(items) => items, (items) => items.toReversed()]) {
    const { links } = await currentState({ profile: "deep", files: Object.fromEntries(order(files(null, null))), neighbors: [{ ...neighbor(1, 2), lladdr: undefined }], snmp: { target: 2, fdb: [20] } }, { files: Object.fromEntries(order(files(30, 40))) });
    assert.deepEqual(links.filter(([, start]) => ["30", "40"].includes(start)), []);
  }
});

test("[EXT-06, INV-04] an EUI-64 address that an earlier scan gave to several devices connects none of them", async () => {
  const mac = "00:12:4b:00:01:23:45:67", files = { b: { devices: [["b", 20, [20]], ["b", null, [20], { mac }]] }, c: { devices: [["c", 30, [30]], ["c", null, [30], { mac }]] } };
  for (const neighbors of [[neighbor(20, 20), neighbor(30, 30)], [neighbor(30, 30), neighbor(20, 20)]]) {
    const { current } = await currentState({ profile: "deep", files, neighbors }, { files: { a: { devices: [["hub", null, [40], { mac }]] } } });
    assert.deepEqual(current.devices.map((device) => [device.mac?.slice(-2) ?? null, device.addresses.length]).slice(1).sort(), [[null, 1], ["20", 1], ["30", 1]]);
  }
});

test("[EXT-06, EXT-14] the MAC address of one file and the IP addresses of another one identify a device together", async () => {
  const bare = (address) => ({ ...neighbor(0, address), lladdr: undefined });
  const files = { a: { devices: [["router", 20, [2]], ["sw", 10, [10]]] }, b: { devices: [["router", null, [2, 3]], ["sw", 10, [10]]], links: [["sw", "router"]] } };
  for (const neighbors of [[neighbor(20, 2), bare(3)], [bare(3), neighbor(20, 2)]]) {
    for (const each of [files, { b: files.b, a: files.a }]) assert.deepEqual((await currentState({ files: each, neighbors })).links, [["b:sw-router", "10", "20"]]);
  }
});

test("[EXT-06, EXT-14, INV-04] an IP address does not connect a device with one that an earlier scan had separately", async () => {
  const mac = "00:12:4b:00:01:23:45:67", ap = ["ap", 20, [20]], hub = (...addresses) => ["hub", null, addresses, { mac }], snmp = { target: 2, fdb: [20] };
  // The exported device had no IP address when the scan found the other one.
  const deep = { profile: "deep", files: { a: { devices: [ap, hub()] } }, neighbors: [neighbor(30, 2)], snmp };
  const joined = { profile: "standard", files: { a: { devices: [ap, hub(2)] } }, neighbors: [neighbor(30, 2)] };
  assert.deepEqual((await currentState(deep, joined, { files: { a: { devices: [ap, hub(2)] } } })).links, [["fdb:20", "30", "20"]]);
  // The exported device claims both addresses now.
  const claimed = await currentState({ ...deep, files: { a: { devices: [ap, ["web", null, [3]]] } }, answers: [3] }, { files: { a: { devices: [ap, ["web", null, [2, 3]]] } } });
  assert.deepEqual(claimed.links, [["fdb:20", "30", "20"]]);
  // None of the two has a MAC address, but one moved to the address of the other one.
  const web = (address) => ["web", null, [address]], sw = { devices: [["sw", null, [2]]] };
  const { current, links } = await currentState({ profile: "deep", files: { a: { devices: [ap, web(3)] }, b: sw }, answers: [3], snmp }, { files: { a: { devices: [ap, web(2)] }, b: { devices: [] } } });
  assert.deepEqual(links.map(([id]) => id), ["fdb:20"]);
  assert.deepEqual(current.explicitLinks.map(({ source }) => source), ["sw"]);
});

test("[EXT-06, EXT-14, INV-04] an earlier scan can show that an EUI-64 address does not belong to a MAC address", async () => {
  const mac = "00:12:4b:00:01:23:45:67", second = "00:12:4b:00:01:23:45:68", ap = ["ap", 20, [20]], hub = (address) => ["hub", null, [address], { mac }];
  const files = (...devices) => ({ a: { devices: [ap, ...devices] } });
  // The scan before the newest one connected the exported device with MAC address 10.
  const joined = { profile: "standard", files: files(hub(4)), neighbors: [neighbor(10, 4)] };
  const both = (neighbors) => ({ profile: "deep", files: files(["x", 10, [4]], ["x", null, [4], { mac: second }], ["y", 30, [2]], ["y", null, [2], { mac }], ["z", 40, [3]], ["z", null, [3], { mac }]), neighbors, snmp: { target: 2, fdb: [20] } });
  const neighbors = [neighbor(10, 4), neighbor(30, 2), neighbor(40, 3)];
  for (const order of [neighbors, neighbors.toReversed()]) {
    const { current, links } = await currentState(both(order), joined, { files: files(hub(4)) });
    assert.deepEqual(links, [["fdb:20", "30", "20"]]);
    assert.deepEqual(current.devices.filter((device) => ["30", "40"].includes(device.mac?.slice(-2))).length, 2);
  }
  // The newer one of two scans decides which MAC address belongs to the EUI-64 address of a device.
  const older = { profile: "deep", files: files(["z", 40, [3]], ["z", null, [3], { mac }]), neighbors: [neighbor(30, 2), neighbor(40, 3)], snmp: { target: 2, fdb: [20] } };
  const newer = await currentState(older, { ...joined, neighbors: [neighbor(30, 4)] }, { files: files(hub(4)) });
  assert.deepEqual(newer.current.explicitLinks.map(({ source }) => source), ["hub"]);
  // The export changed the MAC address, and lists none now. The first one still belongs to another device.
  const x = (last, address) => files(["x", last, [address]], ["x", null, [address], { mac }]);
  const changed = await currentState({ profile: "deep", files: x(30, 2), snmp: { target: 2, fdb: [20] } }, { profile: "standard", files: x(40, 3) }, { files: files(["x", null, [3]]) });
  assert.deepEqual(changed.links, [["fdb:20", "30", "20"]]);
  // Another scan had the EUI-64 address at a third device.
  const first = { profile: "deep", files: files(hub(2)), snmp: { target: 2, fdb: [20] } };
  const other = { profile: "standard", files: files(["other", 40, [3]], ["other", null, [3], { mac }]), answers: [3], cidr: "192.168.44.0/29" };
  const last = { profile: "standard", files: files(hub(3)), neighbors: [neighbor(30, 3)] };
  const { links } = await currentState(first, other, last, { files: files(), neighbors: [neighbor(30, 4)] });
  assert.equal(links.some(([, source]) => source === "30"), false);
});

test("[EXT-06, EXT-14, INV-04] a device that is not the one a scan connected it with still matches the right one", async () => {
  const [first, second] = ["00:12:4b:00:01:23:45:67", "00:12:4b:00:01:23:45:68"], sw = ["sw", 10, [10]];
  const hub = ["hub", null, [3], { mac: first }], deep = { profile: "deep", neighbors: [neighbor(20, 2), neighbor(10, 10)], snmp: { target: 10, fdb: [20] } };
  // MAC address 20 had the IP address of an outdated record for a while.
  const between = { profile: "standard", cidr: "192.168.44.0/29", neighbors: [neighbor(20, 3)], files: { a: { devices: [sw, hub] } } };
  for (const other of [["other", null, [2], { mac: second }], ["other", null, [2]]]) {
    const files = { a: { devices: [sw, hub, other] } };
    const { current } = await currentState({ ...deep, files }, between, { files });
    assert.deepEqual(current.devices.map(({ id }) => id).sort(), ["device:self", "hub", "other", "sw"]);
    assert.deepEqual(current.explicitLinks.map(({ source, target }) => [source, target]), [["sw", "other"]]);
  }
});

test("[EXT-06, INV-04] a link follows an EUI-64 address and not the MAC address that it had before", async () => {
  const [first, second] = ["00:12:4b:00:01:23:45:67", "00:12:4b:00:01:23:45:68"], sw = ["sw", 10, [10]], links = [["sw", "hub"]];
  const pi = (mac) => [["pi", 11, [11]], ["pi", null, [11], { mac }]], stick = (id, address) => [id, null, [address], { mac: first }];
  const before = { files: { a: { devices: [sw, ["hub", 11, [11]], ["hub", null, [11], { mac: first }]] } } };
  for (const host of [pi(second), [["pi", 11, [11]]]]) {
    const moved = { files: { a: { devices: [sw, stick("hub", 22)] }, c: { devices: host } } };
    const now = (...devices) => ({ files: { a: { devices: [sw], links }, b: { devices }, c: { devices: host } } });
    assert.deepEqual((await currentState(before, moved, now(stick("hub2", 22)))).links, [["a:sw-hub", "10", ".22"]]);
    assert.deepEqual((await currentState(before, moved, now())).links, []);
  }
  // The MAC address moved to another IP address, so the record at the old one is another device.
  const at = (address) => ({ files: { a: { devices: [sw, stick("hub", 2)] } }, neighbors: [neighbor(20, address)] });
  const later = { files: { a: { devices: [sw], links }, b: { devices: [stick("hub2", 2)] } }, neighbors: [neighbor(20, 3), neighbor(30, 2)] };
  assert.deepEqual((await currentState(at(2), at(3), later)).links, [["a:sw-hub", "10", "30"]]);
  // The MAC address that it had before shows that a device with another one is not it.
  const without = { files: { a: { devices: [sw, stick("hub", 22)] } } };
  assert.deepEqual((await currentState(before, without, { files: { a: { devices: [sw], links }, b: { devices: [["hub", 40, [22]]] } } })).links, []);
  // Another device had the id and IP address of the file before.
  const replaced = { files: { a: { devices: [sw, ["hub", null, [11], { mac: second }]] } } };
  assert.deepEqual((await currentState(before, replaced, { files: { a: { devices: [sw], links }, c: { devices: [["pi", 11, [12]]] } } })).links, []);
});

test("[EXT-06, INV-04] the newest scan decides to which device an EUI-64 address leads", async () => {
  const mac = "00:12:4b:00:01:23:45:67", sw = ["sw", 10, [10]], links = [["sw", "zb"]], zb = { devices: [["zb", null, null, { mac }]] };
  const at = (last, address) => ({ devices: [["old", last, [address]], ["old", null, [address], { mac }]] });
  const deep = { profile: "deep", files: { a: at(20, 2), c: zb }, neighbors: [neighbor(20, 2)] };
  const c = { devices: [sw], links };
  // Only an exported device has it now. The one with a MAC address had it before.
  const now = await currentState(deep, { files: { b: { devices: [["new", null, [3], { mac }]] }, c } });
  assert.deepEqual(now.links, [["c:sw-zb", "10", ".3"]]);
  // The earlier scan had it at two devices, and the newest one shows one of them without it.
  const two = { ...deep, files: { a: at(20, 2), b: { devices: [["b", 30, [3]], ["b", null, [3], { mac }]] }, c: zb }, neighbors: [neighbor(20, 2), neighbor(30, 3)] };
  assert.deepEqual((await currentState(two, { files: { c }, neighbors: [neighbor(30, 3)] })).links, []);
  // Without any of them in the newest scan, the device of the earlier one has it.
  assert.deepEqual((await currentState({ ...deep, files: { a: { devices: [["hub", null, [2], { mac }]] }, c: zb }, neighbors: [], answers: [2] }, { files: { c } })).links, [["c:sw-zb", "10", ".2"]]);
});

test("[EXT-06, EXT-14, INV-04] an EUI-64 address that only an earlier scan had connects no other device", async () => {
  const mac = "00:12:4b:00:01:23:45:67", ap = ["ap", 10, [10]], hub = (extra) => ["hub", null, [2], extra];
  const bare = { ...neighbor(0, 3), lladdr: undefined };
  // The export gave the address of the switch to the other device for a while.
  const deep = { profile: "deep", files: { a: { devices: [ap, hub(), ["switch", null, [3], { mac }]] } }, neighbors: [neighbor(20, 2), bare], snmp: { target: 3, fdb: [10] } };
  const between = { profile: "standard", files: { a: { devices: [ap, hub({ mac })] } }, neighbors: [neighbor(20, 2)] };
  const { current, links } = await currentState(deep, between, { files: { a: { devices: [ap, hub()] } } });
  assert.deepEqual(links, [["fdb:10", ".3", "10"]]);
  assert.deepEqual(current.devices.find(({ id }) => id === "hub").addresses, ["192.168.44.2"]);
});

test("[EXT-06, INV-04] an id does not lead to the device that another file already used it for", async () => {
  const sw = ["sw", 10, [10]], links = [["sw", "4"]], printer = (address) => ({ devices: [["4", null, [address]]] });
  const before = { files: { a: { devices: [sw, ["4", null, [2]]], links }, b: printer(9) } };
  for (const devices of [[sw], [sw, ["4"]]]) {
    for (const neighbors of [[], [neighbor(14, 2)]]) assert.deepEqual((await currentState(before, { files: { a: { devices, links }, b: printer(2) }, neighbors })).links, []);
  }
  // Only local collection had found the other device then.
  const local = { files: { a: before.files.a }, neighbors: [neighbor(14, 9)] };
  assert.deepEqual((await currentState(local, { files: { a: { devices: [sw], links }, b: { devices: [["4", 14, [2]]] } } })).links, []);
  // It is not certain which device the other file meant then.
  const uncertain = { ...before, neighbors: [neighbor(14, 9), neighbor(14, 8)] };
  assert.deepEqual((await currentState(uncertain, { files: { a: { devices: [sw], links }, b: printer(2) } })).links, [["a:sw-4", "10", ".2"]]);
  // The other file did not use the id for another device then, so it can mean the same one.
  const alone = { files: { a: before.files.a } };
  assert.deepEqual((await currentState(alone, { files: { a: { devices: [sw], links }, b: printer(2) } })).links, [["a:sw-4", "10", ".2"]]);
});

test("[EXT-06] an EUI-64 address shows that the id of two files means one device", async () => {
  const mac = "00:12:4b:00:01:23:45:67", sensor = ["sensor", null, null, { mac }];
  const { last } = await currentState({ files: { a: { devices: [sensor] } } }, { files: { a: { devices: [["sensor"]] }, b: { devices: [sensor] } } });
  assert.deepEqual(last.devices.map(({ id }) => id), ["device:self", "sensor"]);
});

test("[EXT-06, INV-04] the newest scan decides which device has an EUI-64 address", async () => {
  const mac = "00:12:4b:00:01:23:45:67", sw = ["sw", 10, [10]], a = { devices: [sw], links: [["sw", "x"]] }, neighbors = [neighbor(20, 20), neighbor(30, 30)];
  const b = { devices: [["b", 20, [20]], ["b", null, [20], { mac }]] }, c = { devices: [["c", 30, [30]], ["c", null, [30], { mac }]] };
  const { links } = await currentState({ files: { a: { devices: [["x", null, null, { mac }]] } } }, { files: { a, b, c }, neighbors }, { files: { a, b, c: { devices: [["c", 30, [30]]] } }, neighbors });
  assert.deepEqual(links, [["a:sw-x", "10", "20"]]);
});

test("[EXT-06, INV-04] an id stays without a device while a file lists its other one without an address", async () => {
  const a = (last) => ({ devices: [["x", last]] }), b = { devices: [["x", 30, [30]]] }, neighbors = [neighbor(20, 20)];
  const idsOf = async (...scans) => Object.fromEntries((await currentState(...scans)).last.devices.map(({ id, mac }) => [mac?.slice(-2), id]));
  const [ids, renamed] = [await idsOf({ files: { a: a(20) } }, { files: { a: a(20), b } }, { files: { a: a(), b } }), await idsOf({ files: { a: a(30) } }, { files: { a: a(30), b } }, { files: { a: a(), b } })];
  assert.equal(ids[30], "device:mac:02:00:00:00:00:30");
  // Only the IP addresses showed that the devices differ, and the other device moves later.
  const byAddress = { devices: [["x", null, [20]]] }, moved = { devices: [["x", 30, [31]]] };
  const scans = [{ files: { a: byAddress } }, { files: { a: byAddress, b } }, { files: { a: a(), b } }, { files: { a: a(), b: moved } }];
  for (const count of [3, 4]) assert.equal((await idsOf(...scans.slice(0, count)))[30], "device:mac:02:00:00:00:00:30");
  // The other file starts to use the id only now, or both files did in an earlier scan of one file.
  for (const count of [2, 3]) assert.equal((await idsOf(...[{ files: { a: byAddress } }, { files: { a: a(), b } }, { files: { a: a(), b } }].slice(0, count)))[30], "device:mac:02:00:00:00:00:30");
  assert.equal((await idsOf({ files: { a: { devices: [["x", 20], ["x", 30, [30]]] } } }, { files: { a: a(), b } }))[30], "device:mac:02:00:00:00:00:30");
  // The device that both files meant moves after one of them lost its address.
  const both = { devices: [["x", 30, [30]]] };
  assert.equal((await idsOf({ files: { a: both, b } }, { files: { a: a(), b } }, { files: { a: a(), b: moved } }))[30], "x");
  // Without MAC addresses, only the earlier scan shows that it is the same device. Another file can also use the id for it.
  const at = (last) => ({ devices: [["x", null, [last]]] });
  const idAt = async (last, ...scans) => (await currentState(...scans)).last.devices.find(({ addresses }) => addresses.includes(`192.168.44.${last}`)).id;
  assert.equal(await idAt(31, { files: { a: at(30), b: at(30) } }, { files: { a: a(), b: at(31), c: { devices: [["y", 40, [40]]] } } }), "x");
  assert.equal(await idAt(30, { files: { a: at(30) } }, { files: { a: a(), c: at(30) } }), "x");
  // The earlier scan could not tell which device the id meant.
  assert.equal(await idAt(30, { files: { a: at(20) }, neighbors: [neighbor(20, 20), neighbor(20, 21)] }, { files: { a: a(), b } }), "x");
  const uncertain = { files: { a: at(20), b }, neighbors: [neighbor(20, 20), neighbor(20, 21)] };
  assert.equal(await idAt(30, uncertain, { files: { a: a(), b } }), "device:mac:02:00:00:00:00:30");
  // Both files always meant one device.
  assert.equal(renamed[30], "x");
});

test("[EXT-06, INV-04] a link does not lead to the device of another file that got the IP address", async () => {
  const sw = ["sw", 10, [10]], links = [["sw", "4"]], a = { devices: [sw, ["4", null, [2]]], links }, printer = (address) => ({ devices: [["4", 14, [address]]] });
  for (const devices of [[sw], [sw, ["4"]]]) for (const profile of ["passive", "deep"]) for (const neighbors of [[], [neighbor(14, 2)]]) {
    const { links: shown } = await currentState({ profile, files: { a, b: printer(9) } }, { files: { a: { devices, links }, b: printer(2) }, neighbors });
    assert.deepEqual(shown, []);
  }
});

test("[EXT-06, EXT-14, INV-04] a MAC address that a scan connected with an EUI-64 address keeps SNMP links at the device", async () => {
  const mac = "00:12:4b:00:01:23:45:67", ap = ["ap", 20, [20]];
  const deep = { profile: "deep", files: { a: { devices: [ap] } }, neighbors: [neighbor(30, 2)], snmp: { target: 2, fdb: [20] } };
  const both = { profile: "standard", files: { a: { devices: [ap, ["hub", 30, [2]], ["hub", null, [2], { mac }]] } }, neighbors: [neighbor(30, 2)], answers: [2] };
  const { links, current } = await currentState(deep, both, { files: { a: { devices: [ap, ["hub", null, [3], { mac }]] } } });
  assert.equal(current.devices.filter(({ addresses }) => addresses.includes("192.168.44.3")).length, 1);
  assert.deepEqual(links, [["fdb:20", ".3", "20"]]);
  // The deep scan found two devices. Later one got the IP address of the other, which an outdated export still showed.
  const hub = ["hub", null, [3], { mac }], a = { devices: [ap, hub] };
  const moved = await currentState({ ...deep, files: { a } }, { profile: "standard", files: { a }, neighbors: [neighbor(30, 3)], answers: [2] }, { files: { a } });
  assert.deepEqual(moved.current.devices.map((device) => [device.mac?.slice(-2) ?? null, device.addresses.map((address) => address.slice(11))]).slice(-3).sort(), [["20", ["20"]], ["30", ["2"]], [null, ["3"]]].sort());
  assert.deepEqual(moved.links, [["fdb:20", "30", "20"]]);
  // A link of another file to the MAC address leads to the device that had it.
  const c = { devices: [["cam", 30, [2]]] };
  const linked = await currentState({ ...deep, files: { a, c } }, { profile: "standard", files: { a }, neighbors: [neighbor(30, 3)], answers: [2] }, { files: { a, c: { devices: [], links: [["ap", "cam"]] } } });
  assert.deepEqual(linked.links.filter(([id]) => id.startsWith("c:")), [["c:ap-cam", "20", "30"]]);
  // The deep scan found another EUI-64 address for the MAC address.
  const other = { devices: [ap, ["other", 30, [2]], ["other", null, [2], { mac: "00:12:4b:00:01:23:45:68" }]] };
  const changed = await currentState({ ...deep, files: { a: other } }, { profile: "standard", files: { a }, neighbors: [neighbor(30, 3)], answers: [2] }, { files: { a } });
  assert.equal(changed.links.some(([, start]) => start === ".3"), false);
  assert.equal(changed.current.devices.filter(({ eui64 }) => eui64).length, 2);
});

test("[EXT-06, EXT-14, INV-04] an EUI-64 address that a scan connected with a MAC address does not move SNMP links", async () => {
  const mac = "00:12:4b:00:01:23:45:67", ap = ["ap", 20, [20]], hub = (address) => ["hub", null, [address], { mac }];
  const deep = { profile: "deep", files: { a: { devices: [ap, hub(2)] } }, snmp: { target: 2, fdb: [20] } };
  const both = { profile: "standard", files: { a: { devices: [ap, ["hub", 30, [3]], hub(3)] } }, neighbors: [neighbor(30, 3)] };
  const { links, current } = await currentState(deep, both, { files: { b: { devices: [ap] } }, neighbors: [neighbor(30, 4)] });
  // The device of the deep scan stays separate, and the user can merge the two.
  assert.equal(current.devices.length, 4);
  assert.deepEqual(links, [["fdb:20", ".2", "20"]]);
  // The deep scan found two devices, so the later connection comes from an outdated export.
  const outdated = { profile: "standard", files: { a: { devices: [ap, hub(3)] } }, neighbors: [neighbor(30, 3)] };
  const two = await currentState({ ...deep, neighbors: [neighbor(30, 3)] }, outdated, { files: { b: { devices: [ap] } }, neighbors: [neighbor(30, 4)] });
  assert.equal(two.links.some(([, start]) => start === "30"), false);
});

test("[EXT-06, EXT-14, INV-04] an exported device that gets the IP address of another one is not combined with it", async () => {
  const at = (address) => ({ a: { devices: [["ap", null, [address]], ["sw", 10, [10]]] } });
  const { current, links } = await currentState({ profile: "deep", files: at(2), neighbors: [neighbor(20, 3)], answers: [2], snmp: { target: 3, fdb: [10] } }, { files: at(3) });
  assert.deepEqual(current.devices.map((device) => [device.mac?.slice(-2) ?? null, device.addresses.map((address) => address.slice(11))]).slice(1).sort(), [[null, ["3", "2"]], ["10", ["10"]], ["20", ["3"]]].sort());
  assert.deepEqual(links, [["fdb:10", "20", "10"]]);
  // A device without a MAC address was only another address of the same one.
  const router = await currentState({ profile: "deep", files: {}, neighbors: [neighbor(20, 2), { ...neighbor(0, 3), lladdr: undefined }] }, { files: {}, neighbors: [neighbor(20, 2), neighbor(20, 3)] });
  assert.equal(router.current.devices.length, 2);
});

test("[EXT-06] one id and EUI-64 address in two files do not combine devices that local collection found with different MAC addresses", async () => {
  const mac = "00:12:4b:00:01:23:45:67", file = (id, last, address) => ({ devices: [[id, last, [last]], ["zig", null, [address], { mac, name: `Sensor ${address}` }]], links: [[id, "zig"]] });
  const files = [["a", file("one", 10, 20)], ["b", file("two", 11, 30)]];
  for (const order of [files, files.toReversed()]) {
    const { links, last } = await currentState({ files: Object.fromEntries(order), neighbors: [neighbor(20, 20), neighbor(30, 30)] });
    assert.deepEqual(last.devices.filter((device) => /[23]0$/.test(device.mac)).map((device) => device.name).sort(), ["Sensor 20", "Sensor 30"]);
    assert.deepEqual(links.toSorted(), [["a:one-zig", "10", "20"], ["b:two-zig", "11", "30"]]);
  }
});

test("[EXT-06, INV-04] an earlier device that several newer ones match does not fall back to a weaker match", async () => {
  const { current } = await currentState({ profile: "standard", files: { a: { devices: [["sw", null, [2], { name: "Core" }]] } }, answers: [2] },
    { files: { a: { devices: [["sw", 20, [2]], ["sw", 30, [2]]] } }, neighbors: [neighbor(20, 2)] });
  assert.deepEqual(current.devices.filter(({ id }) => id !== "device:self").map(({ mac, name }) => [mac?.slice(-2), name]), [["20", null], ["30", null]]);
});

test("[EXT-06, EXT-14, INV-04] a device that only an earlier export contained does not contest a confirmed one", async () => {
  const mac = "00:12:4b:00:01:23:45:67", ap = ["ap", 10, [10]], sw = { devices: [ap, ["sw", 20, [2]], ["sw", null, [2], { mac }]] }, ghost = { devices: [["ghost", 30, [30]], ["ghost", null, [30], { mac }]] };
  for (const files of [{ a: sw, b: ghost }, { b: ghost, a: sw }]) {
    const { links, current } = await currentState({ profile: "deep", files, snmp: { target: 2, fdb: [10] } }, { files: { a: { devices: [ap, ["sw", null, [2], { mac }]] } } });
    assert.equal(current.devices.length, 3);
    assert.deepEqual(links, [["fdb:10", ".2", "10"]]);
  }
});

test("[EXT-06] an uncertain match does not give a local device an EUI-64 address", async () => {
  const several = [2, 3].map((address) => neighbor(20, address));
  const { devices } = await collectWithController(several, [record("x", null, [2], { mac: "00:12:4b:00:01:23:45:67" })], []);
  assert.deepEqual(devices.filter(({ eui64 }) => eui64), []);
  // Neither do exports with different ones, in any order.
  const files = [["a", { devices: [["z", null, [2], { mac: "00:12:4b:00:01:23:45:67" }]] }], ["b", { devices: [["x", 20], ["x", null, null, { mac: "00:12:4b:00:01:23:45:68" }]] }]];
  const known = async (entries) => (await currentState({ files: Object.fromEntries(entries), neighbors: [neighbor(20, 2)] })).last.devices.filter(({ eui64 }) => eui64).map(({ id }) => id);
  for (const file of files) assert.deepEqual(await known([file]), ["device:mac:02:00:00:00:00:20"]);
  for (const order of [files, files.toReversed()]) assert.deepEqual(await known(order), []);
});

test("[EXT-06] an exported MAC address does not identify the scanner by only one of its IP addresses", async () => {
  const [first] = INTERFACES, addr_info = [1, 5].map((last) => ({ ...first.addr_info[0], local: `192.168.44.${last}` }));
  const state = async (addresses, neighbors = []) => (await currentState({ neighbors, files: { a: { devices: [["sw", 10, [10]], ["peer", 30, addresses]], links: [["sw", "peer"]] } }, interfaces: [{ ...first, address: undefined, addr_info }] }));
  const partial = await state([1]);
  assert.deepEqual(partial.links, []);
  assert.equal(partial.last.devices.find(({ id }) => id === "device:self").mac, null);
  assert.deepEqual((await state([1, 5])).links, [["a:sw-peer", "10", "30"]]);
  // It can also be another device at one of the addresses.
  assert.deepEqual((await state([1, 3], [{ ...neighbor(30, 3), lladdr: undefined }])).links, []);
});

test("[EXT-06] an empty id and an address of another kind are enough to store a device", async () => {
  const { devices } = await collectWithController([], [record("", null, undefined, { mac: "zigbee-custom-1" })], []);
  assert.ok(devices.some(({ id }) => id === ""));
});

test("[EXT-06] the order of the exports does not decide which device a local one is", async () => {
  const unknown = [2, 3].map((address) => ({ ...neighbor(20, address), lladdr: undefined })), second = { evidenceIds: ["evidence:second"] };
  const [zigbee, other] = ["00:12:4b:00:01:23:45:67", "00:12:4b:00:01:23:45:68"];
  const sensors = [record("z1", null, [2], { mac: zigbee }), record("z2", null, [2], { ...second, mac: other })];
  const named = [record("device:ip:192.168.44.2", 30, [2]), record("device:ip:192.168.44.3", 30, [3], second)];
  for (const devices of [sensors, named]) {
    const [first, last] = await Promise.all([devices, devices.toReversed()].map((order) => collectWithController(unknown, order, [])));
    const describe = (result) => result.devices.map(({ id, mac, eui64, addresses }) => JSON.stringify([id, mac, eui64, addresses])).sort();
    assert.deepEqual(describe(first), describe(last));
  }
  // Nothing shows which one of the sensors has the address.
  const { devices } = await collectWithController(unknown, sensors, []);
  assert.deepEqual(devices.filter(({ eui64 }) => eui64).map(({ id }) => id), ["z1", "z2"]);
  // A record without such an address can be the same device.
  const alone = await collectWithController(unknown, [sensors[0], record("other", null, [2], second)], []);
  assert.deepEqual(alone.devices.filter(({ addresses }) => addresses.includes("192.168.44.2")).map(({ id, eui64 }) => [id, eui64]), [["device:ip:192.168.44.2", "00124b0001234567"]]);
});

test("[EXT-06, INV-04] an empty text is an id like any other", async () => {
  const { links } = await currentState({ profile: "standard", files: { a: { devices: [["", null, [2]]] } }, answers: [2] }, { files: { a: { devices: [["sw", 10, [10]]], links: [["sw", ""]] } } });
  assert.deepEqual(links, [["a:sw-", "10", ".2"]]);
});

test("[EXT-06, INV-04] three exports can use one link id for different connections", async () => {
  const files = Object.fromEntries([20, 30, 40].map((last) => [`${last}`, { devices: [["sw", 10, [10]], [`x${last}`, last, [last]]], links: [["sw", `x${last}`]] }]));
  const { links } = await currentState({ files, change: (item) => ({ ...item, id: "uplink" }) });
  assert.deepEqual([links.map(([, , target]) => target).sort(), new Set(links.map(([id]) => id)).size], [["20", "30", "40"], 3]);
});

test("[EXT-06, INV-04] a link to the scanner stays if its MAC address changes", async () => {
  const files = { a: { devices: [["3", 30, [30]], ["device:self"]], links: [["3", "device:self"]] } };
  const withAddress = { a: { devices: [["3", 30, [30]], ["device:self", null, [1]]] } };
  for (const first of [files, withAddress]) {
    const { links } = await currentState({ files: first }, { files, interfaces: INTERFACES.map((item) => ({ ...item, address: "02:00:00:00:00:99" })) });
    assert.deepEqual(links, [["a:3-device:self", "30", "99"]]);
  }
  const { current, last } = await currentState({ files }, { files, interfaces: INTERFACES.map((item) => ({ ...item, address: "02:00:00:00:00:99" })) });
  assert.equal(current.devices.find(({ id }) => id === "device:self").mac, "02:00:00:00:00:99");
  assert.equal(last.exportedIds[0].ids[1].deviceId, undefined);
  assert.deepEqual(last.explicitLinks.map(({ target }) => target), ["device:self"]);
});

test("[EXT-06, INV-04] an id that several other exports use now means the device that its own export used it for", async () => {
  const [first, second] = ["00:12:4b:00:01:23:45:67", "00:12:4b:00:01:23:45:68"], sw = ["sw", 10, [10]];
  const hub = (mac, address) => ({ devices: [["hub", null, [address], { mac }]] });
  const { links } = await currentState({ files: { a: { devices: [sw, ["hub", null, null, { mac: first }]] } } }, { files: { a: { devices: [sw], links: [["sw", "hub"]] }, b: hub(first, 42), c: hub(second, 43) } });
  assert.deepEqual(links, [["a:sw-hub", "10", ".42"]]);
});

test("[EXT-06, INV-04] an id from an IP address does not show that two exported devices are the same", async () => {
  const sw = ["sw", 10, [10]], other = (id) => ({ devices: [[id, null, [20]]] });
  const { links } = await currentState({ profile: "deep", files: { a: { devices: [["4", null, [2]], sw] }, b: other("4") }, answers: [2] },
    { files: { a: { devices: [["4"], ["3", null, [2]], sw], links: [["sw", "4"]] }, b: other("3") } });
  assert.deepEqual(links, []);
});

test("[EXT-06, INV-04] an id from a MAC address means the device of an earlier scan also if an export gave it another id", async () => {
  const mac = "device:mac:02:00:00:00:00:20";
  const { links } = await currentState({ profile: "deep", files: { a: { devices: [["sw", 10, [10]], ["ap", 20, [20]]] } }, snmp: { target: 10, fdb: [20] } }, { files: { a: { devices: [["sw", 10, [10]]], links: [["sw", mac]] } } });
  assert.ok(links.some(([id, source, target]) => id === `a:sw-${mac}` && source === "10" && target === "20"));
});

test("[EXT-06, INV-04] a local device keeps its id for all files if another file lists it too", async () => {
  const local = "device:mac:02:00:00:00:00:20";
  const earlier = { profile: "deep", files: { b: { devices: [[local, 20, [20]]] } }, neighbors: [neighbor(20, 20)] };
  const { links } = await currentState(earlier, { files: { a: { devices: [["3", 30, [30]], [local]], links: [["3", local]] } } });
  assert.deepEqual(links, [[`a:3-${local}`, "30", "20"]]);
});

test("[EXT-06] an address that several records of a device show together conflicts with other devices", async () => {
  const second = { evidenceIds: ["evidence:second"] };
  const devices = [record("x", 30, [2]), record("y", 31, [99], second), record("y", null, [99, 2], { evidenceIds: ["evidence:third"] })];
  for (const order of [devices, devices.toReversed()]) {
    const result = await collectWithController([{ ...neighbor(20, 2), lladdr: undefined }], order, []);
    assert.deepEqual(result.devices.filter(({ id }) => id !== "device:self").map(({ id, mac }) => [id, mac?.slice(-2) ?? null]).sort(), [["device:ip:192.168.44.2", null], ["x", "30"], ["y", "31"]]);
  }
});

test("[EXT-06] an ambiguous id does not separate the records of another id", async () => {
  const from = (file) => ({ evidenceIds: [file] });
  const { devices } = await collectWithController([], [record("1", 20, [20]), record("2", 20, [21], from("evidence:second")), record("1", 30, [20], from("evidence:third")), record("2", null, [21], from("evidence:third"))], []);
  assert.deepEqual(devices.filter(({ id }) => id !== "device:self").map(({ id, mac }) => [id, mac?.slice(-2)]), [["2", "20"], ["device:mac:02:00:00:00:00:30", "30"]]);
});

test("[EXT-06] the order of local devices without a MAC address does not separate the records of an exported one", async () => {
  const known = [2, 3].map((address) => ({ ...neighbor(20, address), lladdr: undefined }));
  const devices = [record("ap", 30, [2, 3]), record("ap", null, [3], { evidenceIds: ["evidence:second"] }), record("sw", 10, undefined, { evidenceIds: ["evidence:third"] })];
  for (const order of [known, known.toReversed()]) assert.deepEqual((await collectWithController(order, devices, [link("l", "sw", "ap", "evidence:third")])).links, [["l", "sw", "device:ip:192.168.44.2"]]);
  // The MAC address says nothing about a local device at another address.
  const other = await collectWithController(known, [record("ap", 30, [2], { name: "First" }), record("ap", null, [3], { name: "Second" })], []);
  assert.deepEqual(other.devices.filter(({ id }) => id !== "device:self").map(({ mac, addresses, name }) => [mac?.slice(-2) ?? null, addresses, name]), [["30", ["192.168.44.2"], "First"], [null, ["192.168.44.3"], "Second"]]);
});

test("[EXT-06] a repeated id with an EUI-64 address in only one record means one device in any order", async () => {
  const records = [record("z", null, undefined, { name: "Sensor" }), record("z", null, undefined, { mac: "00:11:22:33:44:55:66:77" })];
  for (const order of [records, records.toReversed()]) {
    const result = await collectWithController([], [...order, record("sw", 10)], [link("l", "sw", "z")]);
    assert.deepEqual(result.links, [["l", "sw", "z"]]);
    assert.equal(result.devices.find(({ id }) => id === "z").name, "Sensor");
  }
});

test("[EXT-06] an id from a MAC address means the device of another file also if its own file lists it without an address", async () => {
  const mac = "device:mac:02:00:00:00:00:40";
  const { links } = await currentState({ files: { a: { devices: [["3", 30, [30]], [mac]], links: [["3", mac]] }, b: { devices: [["ap", 40, [40]]] } } });
  assert.deepEqual(links, [[`a:3-${mac}`, "30", "40"]]);
});

test("[EXT-06, INV-04] an id means the device of its own file if an older release stored several devices with it", async () => {
  const known = [neighbor(20, 20), neighbor(30, 30), neighbor(40, 40)];
  for (const order of [["a", "b"], ["b", "a"]]) {
    const device = { a: { id: "5", mac: "02:00:00:00:00:20", addresses: ["192.168.44.20"] }, b: { id: "5", mac: "02:00:00:00:00:40", addresses: ["192.168.44.40"] } };
    const old = { id: "snapshot:old", profile: "passive", observedAt: "2026-08-29T00:00:00.000Z", explicitLinks: [], warnings: [], sources: [],
      devices: order.map((file) => ({ ...device[file], source: "controller-export", evidenceIds: [`evidence:old:${file}`] })),
      evidence: order.map((source) => ({ id: `evidence:old:${source}`, type: "controller-export", source })) };
    const { last } = await currentState({ files: { b: { devices: [["5"], ["3", 30, [30]]], links: [["3", "5"]] } }, neighbors: known });
    const current = composeCurrentSnapshot([old, last]);
    assert.deepEqual(current.explicitLinks.map(({ source, target }) => [source, target]), [["device:mac:02:00:00:00:00:30", "device:mac:02:00:00:00:00:40"]]);
  }
});

test("[EXT-06, EXT-14, INV-04] SNMP links stay if another export starts or stops using the id of the switch", async () => {
  const [one, two] = [{ a: { devices: [["1", null, [10]], ["2", 20, [20]]] } }, { b: { devices: [["1", 30, [30]]] } }];
  const snmp = { target: 10, fdb: [20] };
  const local = [neighbor(20, 20)];
  for (const [first, second] of [[one, { ...one, ...two }], [{ ...one, ...two }, one], [one, one]]) {
    const { links } = await currentState({ profile: "deep", files: first, snmp, neighbors: local }, { files: second, neighbors: local });
    assert.deepEqual(links, [["fdb:20", ".10", "20"]]);
  }
});

test("[EXT-14, INV-04] an older scan that stored several devices with one id shows no SNMP link of one of them", async () => {
  const known = [neighbor(20, 20)];
  const { last } = await currentState({ files: { b: { devices: [["1", 40, [40]]] } }, neighbors: known });
  const local = { id: "device:mac:02:00:00:00:00:20", mac: "02:00:00:00:00:20", addresses: ["192.168.44.20"], source: "neighbor-cache" };
  const switches = [{ id: "1", mac: null, addresses: ["192.168.44.10"], source: "controller-export", evidenceIds: ["evidence:old:a"] },
    { id: "1", mac: "02:00:00:00:00:40", addresses: ["192.168.44.40"], source: "controller-export", evidenceIds: ["evidence:old:b"] }];
  for (const devices of [switches, switches.toReversed()]) {
    const old = { id: "snapshot:old", profile: "deep", observedAt: "2026-08-29T00:00:00.000Z", warnings: [], sources: [], devices: [local, ...devices],
      explicitLinks: [{ id: "link:fdb:1:20:3", source: "1", target: local.id, layer: "l2", label: "port 3", evidenceIds: ["evidence:snmp"] }],
      evidence: ["a", "b"].map((source) => ({ id: `evidence:old:${source}`, type: "controller-export", source })) };
    assert.deepEqual(composeCurrentSnapshot([old, last]).explicitLinks, []);
  }
});

test("[EXT-14] the order of exports does not change which exported device answered with SNMP", async () => {
  const files = [["a", { devices: [["1", 30, [10]], ["2", 20, [20]]] }], ["b", { devices: [["3", null, [10]]] }]];
  for (const order of [files, files.toReversed()]) {
    const { links } = await currentState({ profile: "deep", files: Object.fromEntries(order), snmp: { target: 10, fdb: [20] } });
    assert.deepEqual(links, [["fdb:20", "30", "20"]]);
    // The next scan still knows the device if only its MAC address is left.
    const later = await currentState({ profile: "deep", files: Object.fromEntries(order), snmp: { target: 10, fdb: [20] } }, { files: { a: { devices: [["1", 30], ["2", 20]] } } });
    assert.deepEqual(later.links, [["fdb:20", "30", "20"]]);
  }
});

test("[EXT-06] exported devices of two files with one id stay separate unless an address shows that they are the same", async () => {
  const count = async (left, right) => {
    const { last } = await currentState({ files: { a: { devices: [["1", ...left]] }, b: { devices: [["1", ...right]] } } });
    const ids = last.devices.map((device) => device.id).filter((id) => id !== "device:self");
    assert.equal(new Set(ids).size, ids.length);
    return ids.length;
  };
  assert.equal(await count([20], [null, [21]]), 2);
  assert.equal(await count([null, [21]], [20]), 2);
  assert.equal(await count([20], [20, [21]]), 1);
  assert.equal(await count([null, [21]], [20, [21]]), 1);
});

test("[EXT-14] SNMP confirms no local device if several have the IP address on different interfaces", async () => {
  const scan = async (...neighbors) => {
    const { last, links } = await currentState({ profile: "deep", files: {}, neighbors: [...neighbors, neighbor(20, 20)], snmp: { target: 10, fdb: [20] } });
    return [links, last.warnings.filter((warning) => warning.startsWith("SNMP 192.168.44.10:")).length];
  };
  const [first, second, unknown] = [neighbor(30, 10), { ...neighbor(40, 10), dev: "eth1" }, { ...neighbor(40, 10), dev: "eth1", lladdr: undefined }];
  for (const order of [[first, second], [second, first]]) assert.deepEqual(await scan(...order), [[], 1]);
  // Without a MAC address, nothing shows another device.
  for (const order of [[first, unknown], [unknown, first]]) assert.deepEqual(await scan(...order), [[["fdb:20", "30", "20"]], 0]);
});

test("[EXT-14] a scan warns if it cannot tell which exported device answered with SNMP", async () => {
  const snmp = { target: 10, fdb: [20] };
  const warnings = async (...devices) => (await currentState({ profile: "deep", files: { a: { devices } }, snmp })).last.warnings.filter((warning) => warning.includes("192.168.44.10"));
  assert.equal((await warnings(["1", 30, [10]], ["2", 31, [10]])).length, 1);
  assert.deepEqual(await warnings(["1", 30, [10]]), []);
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
