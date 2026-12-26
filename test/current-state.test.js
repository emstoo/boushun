import test from "node:test";
import assert from "node:assert/strict";
import { composeCurrentSnapshot } from "../src/domain/current-state.js";
import { buildInventory } from "../src/domain/inventory.js";

function snapshot(id, profile, extra = {}) {
  return {
    id,
    profile,
    observedAt: `2026-08-22T00:0${id}:00.000Z`,
    devices: [{
      id: "device:mac:aa:bb:cc:dd:ee:ff",
      mac: "aa:bb:cc:dd:ee:ff",
      addresses: ["192.168.50.10"],
      name: null,
      role: "host",
      identityConfidence: "strong",
      evidenceIds: [`evidence:${id}:device`],
      source: "neighbor-cache",
    }],
    interfaces: [],
    evidence: [{ id: `evidence:${id}`, observedAt: `2026-08-22T00:0${id}:00.000Z` }],
    explicitLinks: [],
    discovery: { dhcp: [], mdns: [], ssdp: [] },
    sources: [],
    warnings: [],
    summary: {},
    ...extra,
  };
}

test("[COL-12, INV-02, INV-04] current state retains the latest dataset from every scan workflow", () => {
  const deep = snapshot("1", "deep", {
    devices: [
      {
        id: "device:mac:aa:bb:cc:dd:ee:ff",
        mac: "aa:bb:cc:dd:ee:ff",
        addresses: ["192.168.50.10"],
        name: "printer.local",
        role: "host",
        identityConfidence: "strong",
        evidenceIds: ["evidence:deep-device"],
        source: "neighbor-cache",
        sourceKinds: ["mdns"],
      },
      {
        id: "device:ip:192.168.50.20",
        mac: null,
        addresses: ["192.168.50.20"],
        name: null,
        role: "host",
        identityConfidence: "verified",
        evidenceIds: ["evidence:icmp-device"],
        source: "icmp-echo",
      },
    ],
    scan: { method: "icmp-echo", cidr: "192.168.50.0/24", responsiveCount: 2 },
    discovery: { dhcp: [], mdns: [{ address: "192.168.50.10", name: "printer.local" }], ssdp: [] },
    snmp: { targetCount: 1, observations: [{ target: "192.168.50.1" }] },
    explicitLinks: [{ id: "link:lldp", source: "device:router", target: "device:switch" }],
    sources: [
      { id: "icmp", status: "connected", recordCount: 2 },
      { id: "mdns", status: "connected", recordCount: 1 },
      { id: "ssdp", status: "connected", recordCount: 0 },
      { id: "snmpv3", status: "connected", recordCount: 1 },
    ],
  });
  const tcp = snapshot("2", "tcp-services", {
    tcpServices: {
      method: "tcp-connect",
      cidr: "192.168.50.0/24",
      openCount: 1,
      openHostCount: 1,
      endpoints: [{ address: "192.168.50.10", port: 443, evidenceIds: ["evidence:tcp"] }],
    },
    sources: [{ id: "tcp-services", status: "connected", recordCount: 1 }],
  });
  const udp = snapshot("3", "udp-services", {
    udpServices: {
      method: "udp-probe",
      cidr: "192.168.50.0/24",
      openCount: 1,
      openHostCount: 1,
      uncertainCount: 0,
      endpoints: [{ address: "192.168.50.10", port: 53, evidenceIds: ["evidence:udp"] }],
    },
    sources: [
      { id: "local-network", status: "connected", recordCount: 3 },
      { id: "icmp", status: "not-run", recordCount: 0 },
      { id: "tcp-services", status: "not-run", recordCount: 0 },
      { id: "udp-services", status: "connected", recordCount: 1 },
    ],
  });

  const current = composeCurrentSnapshot([deep, tcp, udp]);

  assert.equal(current.profile, "current");
  assert.equal(current.sourceProfile, "udp-services");
  assert.equal(current.scan.method, "icmp-echo");
  assert.equal(current.tcpServices.endpoints[0].port, 443);
  assert.equal(current.udpServices.endpoints[0].port, 53);
  assert.equal(current.discovery.mdns[0].name, "printer.local");
  assert.equal(current.snmp.observations.length, 1);
  assert.equal(current.explicitLinks[0].id, "link:lldp");
  assert.equal(current.devices.find((device) => device.id.endsWith("ee:ff")).name, "printer.local");
  assert.ok(current.devices.some((device) => device.id === "device:ip:192.168.50.20"));
  assert.equal(current.sources.find((source) => source.id === "icmp").status, "connected");
  assert.equal(current.sources.find((source) => source.id === "tcp-services").status, "connected");
  assert.equal(current.sources.find((source) => source.id === "udp-services").status, "connected");
  assert.equal(current.composition.sources["tcp-services"].snapshotId, "2");
  assert.equal(udp.profile, "udp-services");
  assert.equal(udp.tcpServices, undefined);
});

test("[INV-03] repeated identity observations merge evidence, sources, addresses, and confidence", () => {
  const response = snapshot("1", "standard", {
    devices: [{
      id: "device:response",
      mac: "02:00:00:00:00:42",
      addresses: ["192.168.50.42"],
      name: "observed.test",
      role: "host",
      identityConfidence: "verified",
      evidenceIds: ["evidence:response"],
      source: "icmp-echo",
    }],
    scan: { method: "icmp-echo", cidr: "192.168.50.0/24", responsiveCount: 1 },
  });
  const passive = snapshot("2", "passive", {
    devices: [{
      id: "device:cache",
      mac: "02:00:00:00:00:42",
      addresses: ["192.168.50.42", "192.168.50.43"],
      name: null,
      role: "host",
      identityConfidence: "weak",
      evidenceIds: ["evidence:cache"],
      source: "neighbor-cache",
    }],
  });

  const current = composeCurrentSnapshot([response, passive]);
  const device = current.devices.find((item) => item.mac === "02:00:00:00:00:42");
  assert.equal(current.devices.filter((item) => item.mac === device.mac).length, 1);
  assert.deepEqual(device.addresses, ["192.168.50.42", "192.168.50.43"]);
  assert.deepEqual(device.evidenceIds.sort(), ["evidence:cache", "evidence:response"]);
  assert.deepEqual(device.sourceKinds.sort(), ["icmp-echo", "neighbor-cache"]);
  assert.equal(device.identityConfidence, "verified");
  assert.equal(device.name, "observed.test");
});

test("[TOP-10] current state can be projected at any point in history", () => {
  const passive = snapshot("1", "passive", {
    sources: [{ id: "local-network", status: "connected", recordCount: 1 }],
  });
  const tcp = snapshot("2", "tcp-services", {
    tcpServices: { method: "tcp-connect", openCount: 0, openHostCount: 0, endpoints: [] },
    sources: [{ id: "tcp-services", status: "connected", recordCount: 0 }],
  });
  const laterPassive = snapshot("3", "passive", {
    sources: [
      { id: "local-network", status: "connected", recordCount: 1 },
      { id: "tcp-services", status: "not-run", recordCount: 0 },
    ],
  });

  assert.equal(composeCurrentSnapshot([passive]).tcpServices, null);
  assert.equal(composeCurrentSnapshot([passive, tcp]).tcpServices.method, "tcp-connect");
  assert.equal(composeCurrentSnapshot([passive, tcp, laterPassive]).tcpServices.method, "tcp-connect");
});

test("[INV-18] local refresh replaces self configuration while preserving other observations and history", () => {
  const self = (address) => ({ id: "device:self", role: "scanner", source: "local-interface",
    addresses: [address], mac: "02:00:00:00:00:01", interface: "eth0", evidenceIds: ["evidence:local"] });
  const localInterface = (address) => ({ name: "eth0", state: "UP", mac: "02:00:00:00:00:01",
    addresses: [{ address, cidr: "192.168.50.0/24", evidenceId: "evidence:local" }] });
  const earlier = snapshot("1", "deep", {
    devices: [self("192.168.50.10"), { id: "device:remote", addresses: ["192.168.50.30"], source: "icmp-echo", evidenceIds: ["evidence:reply"] }],
    interfaces: [localInterface("192.168.50.10")],
    scan: { method: "icmp-echo", cidr: "192.168.50.30/32", probes: [
      { address: "192.168.50.30", result: "response", observedAt: "2026-08-22T00:01:00.000Z", evidenceId: "evidence:reply" },
    ] },
  });
  const local = snapshot("2", "local", {
    devices: [self("192.168.50.20")], interfaces: [localInterface("192.168.50.20")],
    routes: [{ destination: "default", gateway: "192.168.50.1", interface: "eth0" }],
    scanCandidates: ["192.168.50.0/24"],
  });
  const history = [earlier, local];
  const original = structuredClone(history);
  const current = composeCurrentSnapshot(history);
  assert.deepEqual(current.devices.find((device) => device.id === "device:self").addresses, ["192.168.50.20"]);
  assert.deepEqual(current.interfaces, local.interfaces);
  assert.deepEqual(current.routes, local.routes);
  assert.deepEqual(current.scanCandidates, local.scanCandidates);
  const inventory = buildInventory(current);
  assert.deepEqual(inventory.ipAssignments.filter((item) => item.deviceId === "device:self").map((item) => item.address), ["192.168.50.20"]);
  assert.equal(inventory.devices.find((device) => device.id === "device:remote").observation.lastResponseAt, earlier.observedAt);
  assert.deepEqual(composeCurrentSnapshot([earlier]).devices.find((device) => device.id === "device:self").addresses, ["192.168.50.10"]);
  assert.deepEqual(history, original);
});

test("[INV-19, OBS-06] local refresh retains DNS and DHCP data with their source provenance until the next passive update", () => {
  const passive = snapshot("1", "passive", {
    resolver: ["192.168.50.53"],
    discovery: { dhcp: [{ address: "192.168.50.30", hostname: "leased.test", evidenceIds: ["evidence:lease"] }], mdns: [], ssdp: [] },
    evidence: [{ id: "evidence:lease", type: "dhcp-lease", observedAt: "2026-08-22T00:01:00.000Z" }],
    sources: [{ id: "dns-config", status: "connected", recordCount: 1 }, { id: "dhcp-leases", status: "connected", recordCount: 1 }],
  });
  const local = snapshot("2", "local", { devices: [], resolver: [],
    sources: [{ id: "local-network", status: "connected", recordCount: 1 }] });
  const refreshed = snapshot("3", "passive", { resolver: [],
    sources: [{ id: "dns-config", status: "connected", recordCount: 0 }, { id: "dhcp-leases", status: "connected", recordCount: 0 }] });
  const history = [passive, local, refreshed];
  const original = structuredClone(history);
  const current = composeCurrentSnapshot(history.slice(0, 2));
  assert.deepEqual(current.resolver, passive.resolver);
  assert.deepEqual(current.discovery.dhcp, passive.discovery.dhcp);
  assert.ok(current.evidence.some((record) => record.id === "evidence:lease"));
  for (const id of ["dns-config", "dhcp-leases"]) {
    const source = current.sources.find((item) => item.id === id);
    assert.equal(source.status, "connected");
    assert.equal(source.recordCount, 1);
    assert.equal(source.observedAt, passive.observedAt);
    assert.equal(source.snapshotId, passive.id);
  }
  const updated = composeCurrentSnapshot(history);
  assert.deepEqual(updated.resolver, []);
  assert.deepEqual(updated.discovery.dhcp, []);
  for (const id of ["dns-config", "dhcp-leases"]) {
    const source = updated.sources.find((item) => item.id === id);
    assert.equal(source.recordCount, 0);
    assert.equal(source.observedAt, refreshed.observedAt);
    assert.equal(source.snapshotId, refreshed.id);
  }
  assert.deepEqual(history, original);
});

const FILE = "/exports/a.json";
const device = (name, last, ...addresses) => ({ id: `device:${name}`, mac: last && `02:00:00:00:00:${last}`, addresses: addresses.map((address) => `192.168.50.${address}`) });
const uplink = (source, target, extra) => ({ source: `device:${source}`, target: `device:${target}`, layer: "l2", relation: "controller-uplink", ...extra });
const linkSummary = (snapshots) => composeCurrentSnapshot(snapshots).explicitLinks.map((link) => [link.label, link.source, link.target]);

/** Builds a snapshot as v0.2.1 stored it: a link without an id got one from the digest of the whole export. */
function exported(id, profile, digest, devices, links, stored = links, source = FILE) {
  return snapshot(id, profile, {
    devices,
    evidence: [{ id: `evidence:${digest}`, type: "controller-export", source, raw: { devices: [], links, services: [] } }],
    explicitLinks: stored.map((link) => ({ id: `link:controller:${digest}:${links.indexOf(link)}`, ...link, evidenceIds: [`evidence:${digest}`] })),
  });
}

test("[INV-04, EXT-06] the newest read of a controller export replaces its links from the last deep scan", () => {
  const devices = [device("switch", 10, 10), device("ap", 11, 11), device("camera", 12, 12)];
  const kept = [uplink("switch", "ap", { label: "port 8" }), uplink("switch", "ap", { label: "port 9" }), uplink("switch", "ap", { label: "l3", layer: "l3" }),
    uplink("switch", "ap", { label: "other relation", relation: "wireless" }), uplink("switch", "ap", { label: "named", id: "link:named" })];
  const unresolved = uplink("switch", "camera", { label: "endpoint only known to the deep scan" });
  const removed = [uplink("ap", "camera", { label: "removed" }), uplink("ap", "camera", { label: "removed too", id: "link:removed" })];
  const deep = exported("1", "deep", "1111111111111111", devices, [...removed, ...kept, unresolved]);
  deep.explicitLinks.push({ id: "link:lldp", source: "device:switch", target: "device:ap", layer: "l2", relation: "controller-uplink", label: "LLDP", evidenceIds: ["evidence:snmp"] });
  const otherFile = exported("1", "deep", "3333333333333333", [], [uplink("switch", "ap", { label: "other file" })], undefined, "/exports/b.json");
  deep.evidence.push(...otherFile.evidence);
  deep.explicitLinks.push(...otherFile.explicitLinks);
  const passive = exported("2", "passive", "2222222222222222", devices.slice(0, 2), [...kept, unresolved], kept);
  const local = snapshot("3", "local", { devices: [], explicitLinks: undefined });
  const history = [deep, passive, local];
  const original = structuredClone(history);

  const labels = (snapshots) => composeCurrentSnapshot(snapshots).explicitLinks.map((link) => link.label);
  const expected = ["port 8", "port 9", "l3", "other relation", "named", "endpoint only known to the deep scan", "LLDP", "other file"];
  assert.deepEqual(labels([deep, passive]), expected);
  assert.deepEqual(labels(history), expected);
  assert.deepEqual(history, original);
  // The change history must not report a kept link as removed and added.
  const ids = (snapshots) => new Set(composeCurrentSnapshot(snapshots).explicitLinks.map((link) => link.id));
  assert.equal(ids([deep]).size, 10);
  assert.deepEqual([...ids([deep, passive])].filter((id) => !ids([deep]).has(id)), []);
});

test("[INV-04, EXT-06] a failed read of a controller export keeps the links from the last deep scan", () => {
  const devices = [device("switch", 10, 10), device("ap", 11, 11)];
  const deep = exported("1", "deep", "1111111111111111", devices, [uplink("switch", "ap", { label: "port 8" })]);
  assert.deepEqual(linkSummary([deep, snapshot("2", "passive", { devices })]), [["port 8", "device:switch", "device:ap"]]);
  // An import does not check the raw export, so it can contain anything.
  for (const raw of [null, "text", { links: 5 }, { links: [null, 5, { source: { toString: null }, target: ["x"] }] }]) {
    const passive = snapshot("2", "passive", { devices, evidence: [{ id: "evidence:x", type: "controller-export", source: FILE, raw }] });
    assert.doesNotThrow(() => composeCurrentSnapshot([deep, passive]));
  }
});

test("[INV-04, EXT-06] parallel links with their own ids stay when a passive scan finds only one of them", () => {
  const links = [uplink("exported", "switch", { id: "link:port-8", label: "8" }), uplink("local", "switch", { id: "link:port-9", label: "9" })];
  const deep = exported("1", "deep", "1111111111111111", [device("switch", 10, 10), device("local", 11, 11)], links);
  deep.explicitLinks[0].source = "device:local";
  const passive = exported("2", "passive", "1111111111111111", [device("switch", 10, 10), device("exported", 11, 11)], links, links.slice(0, 1));
  assert.deepEqual(linkSummary([deep, passive]), [["8", "device:exported", "device:switch"], ["9", "device:exported", "device:switch"]]);
});

test("[INV-04, EXT-14] a link from a deep scan is not moved to another device that now has the address", () => {
  const deep = (...phone) => snapshot("2", "deep", { devices: [device("switch", 10, 10), device("phone", ...phone)], explicitLinks: [uplink("switch", "phone", { id: "link:lldp", label: "x" })] });
  const passive = (...devices) => snapshot("3", "passive", { devices: [device("switch", 10, 10), ...devices] });
  const target = (snapshots) => {
    const current = composeCurrentSnapshot(snapshots);
    const [link] = current.explicitLinks;
    assert.ok(!link || current.devices.some((item) => item.id === link.target));
    assert.deepEqual(buildInventory(current).links, current.explicitLinks);
    return link?.target;
  };

  assert.equal(target([deep(20, 20), passive(device("current", 20, 20))]), "device:current");
  // A different MAC address is a different device, which keeps its own link.
  assert.equal(target([deep(20, 20), passive(device("current", 30, 20))]), "device:phone");
  // Without a MAC address, nothing shows whether the address still belongs to the same device.
  assert.equal(target([deep(null, 20), passive(device("current", 20, 20))]), undefined);
  assert.equal(target([deep(20, 20), passive(device("current", null, 20))]), undefined);
  assert.equal(target([deep(null, 20), passive(device("self", 1, 20))]), undefined);
  // Releases up to v0.2.1 could store two devices with one id.
  const twice = deep(20, 20);
  twice.devices.push(device("phone", 21, 21));
  assert.equal(target([twice, passive(device("current", 20, 20))]), undefined);
  assert.equal(target([twice, passive(device("phone", 21, 21))]), undefined);
  // The same id with another MAC address is another device, except for the scanner itself.
  assert.equal(target([deep(20, 20), passive(device("phone", 30, 30))]), "device:mac:02:00:00:00:00:20");
  assert.equal(target([deep(null, 20), passive(device("phone", 30, 30))]), "device:phone");
  const toSelf = deep(20, 20);
  toSelf.devices.push(device("self", "01", 1));
  toSelf.explicitLinks[0].target = "device:self";
  assert.equal(target([toSelf, passive(device("self", "02", 1))]), "device:self");
});

test("[INV-04] devices with different MAC addresses stay separate when an IP address moves between scans", () => {
  const earlier = snapshot("1", "deep", { devices: [{ ...device("phone", 20, 20), name: "Phone" }] });
  const passive = snapshot("2", "passive", { devices: [{ ...device("laptop", 30, 20), name: null }] });
  const current = composeCurrentSnapshot([earlier, passive]);
  assert.deepEqual(current.devices.map((item) => [item.id, item.name]), [["device:laptop", null], ["device:phone", "Phone"]]);
  const inventory = buildInventory(current);
  assert.deepEqual(inventory.ipAssignments.map((item) => [item.address, item.deviceId]), [["192.168.50.20", "device:laptop"]]);
});

test("[INV-04, EXT-06] a moved controller link keeps only its newest endpoints, and combined devices get no link to themselves", () => {
  const deep = snapshot("1", "deep", {
    devices: [device("switch", 10, 10), device("ap", 11, 11), device("camera", 12, 12), device("camera-copy", 12, 13)],
    explicitLinks: [uplink("switch", "ap", { id: "link:uplink", label: "old" }), uplink("camera", "camera-copy", { id: "link:combined", label: "combined" })],
  });
  const passive = snapshot("2", "passive", {
    devices: [device("switch", 10, 10), device("ap", 11, 11), device("camera", 12, 13)],
    explicitLinks: [uplink("camera", "ap", { id: "link:uplink", label: "new" })],
  });
  assert.deepEqual(linkSummary([deep, passive]), [["new", "device:camera", "device:ap"]]);
});

test("[INV-15] links of merged devices move to the merged device", () => {
  const raw = snapshot("1", "deep", {
    devices: ["switch", "ap", "ap-copy", "camera"].map((name, index) => device(name, 10 + index, 10 + index)),
    explicitLinks: [uplink("switch", "ap-copy", { id: "link:moved" }), uplink("ap", "ap-copy", { id: "link:inside" }), uplink("ap-copy", "camera", { id: "link:moved-source" }), uplink("switch", "camera", { id: "link:other" }), uplink("switch", "missing", { id: "link:missing" })],
  });
  const original = structuredClone(raw);
  for (const sourceIds of [["device:ap", "device:ap-copy"], ["device:ap-copy"]]) {
    const inventory = buildInventory(raw, { devices: {}, merges: [{ sourceIds, targetId: "device:ap" }], splits: [], audit: [] });
    // The target keeps its own addresses also when it is not listed as a source.
    assert.equal(inventory.devices.find((item) => item.id === "device:ap").ipAssignmentIds.length, 2);
    assert.deepEqual(inventory.links.map((link) => [link.id, link.source, link.target]), [["link:moved", "device:switch", "device:ap"], ["link:moved-source", "device:ap", "device:camera"], ["link:other", "device:switch", "device:camera"]]);
  }
  assert.deepEqual(raw, original);
});

test("[INV-04] devices with different MAC addresses are not combined through an id or a device without a MAC address", () => {
  const named = (item, name) => ({ ...item, name });
  const summary = (snapshots) => composeCurrentSnapshot(snapshots).devices.map((item) => [item.id, item.name, item.addresses.map((address) => address.split(".")[3]).join()]);
  assert.deepEqual(summary([
    snapshot("1", "deep", { devices: [named(device("1", 20, 20), "A")] }),
    snapshot("2", "passive", { devices: [named(device("1", 30, 30), "B")] }),
  ]), [["device:1", "B", "30"], ["device:mac:02:00:00:00:00:20", "A", "20"]]);
  // The newest scan decides which device the address belongs to.
  const scan = { method: "icmp-echo", cidr: "192.168.50.0/24", responsiveCount: 1 };
  assert.deepEqual(summary([
    snapshot("1", "deep", { devices: [named(device("older", 20, 20), "older")] }),
    snapshot("2", "standard", { devices: [named(device("newer", 30, 20), "newer")], scan }),
    snapshot("3", "passive", { devices: [named(device("ap", null, 20), null)] }),
  ]), [["device:ap", "newer", "20"], ["device:older", "older", "20"]]);
  assert.deepEqual(summary([
    snapshot("1", "standard", { devices: [named(device("older", 20, 20), "older")], scan }),
    snapshot("2", "deep", { devices: [named(device("newer", 30, 20), "newer")] }),
    snapshot("3", "passive", { devices: [] }),
  ]), [["device:newer", "newer", "20"], ["device:older", "older", "20"]]);
});

test("[INV-04, EXT-06] the last successful read of an export decides which links from the deep scan stay", () => {
  const sw = device("switch", 10, 10), ap = device("ap", 11, 11), camera = device("camera", 12, 12);
  const base = [sw, ap, camera];
  const port = (target, label, id = "link:port-8") => uplink("switch", target, { id, label });
  const withExport = (item, devices) => { item.evidence[0].raw.devices = devices; return item; };
  const failed = snapshot("4", "passive", { devices: base });
  const deep = exported("1", "deep", "1111111111111111", base, [port("ap", "old")]);

  // Removed, moved, and relabelled links stay that way when the next read fails.
  const removed = exported("2", "passive", "2222222222222222", base, []);
  assert.deepEqual(linkSummary([deep, removed, failed]), []);
  const moved = exported("2", "passive", "2222222222222222", base, [port("camera", "new")]);
  assert.deepEqual(linkSummary([deep, moved, failed]), [["new", "device:switch", "device:camera"]]);
  assert.deepEqual(linkSummary([exported("0", "passive", "3333333333333333", base, [port("camera", "before the deep scan")]), snapshot("1", "deep", { devices: base }), failed]), []);

  // Each file counts on its own.
  const twoFiles = exported("2", "passive", "2222222222222222", base, [port("ap", "superseded")]);
  const second = exported("2", "passive", "4444444444444444", base, [port("camera", "other file", "link:b")], undefined, "/exports/b.json");
  twoFiles.evidence.push(...second.evidence);
  twoFiles.explicitLinks.push(...second.explicitLinks);
  assert.deepEqual(linkSummary([deep, twoFiles, exported("3", "passive", "5555555555555555", base, [])]), [["other file", "device:switch", "device:camera"]]);
  // An imported snapshot can contain a link that its export does not.
  const inconsistent = exported("1", "deep", "1111111111111111", base, [], []);
  inconsistent.explicitLinks = structuredClone(deep.explicitLinks);
  assert.deepEqual(linkSummary([inconsistent, removed]), []);

  // The new endpoint is unknown, so neither the old nor the new connection is shown.
  const movedToUnknown = exported("2", "passive", "2222222222222222", base, [port("missing", "new")], []);
  assert.deepEqual(linkSummary([deep, movedToUnknown]), []);
  const movedSource = exported("2", "passive", "2222222222222222", base, [{ ...port("ap", "new"), source: "device:missing" }], []);
  assert.deepEqual(linkSummary([deep, movedSource]), []);

  // The passive scan did not find the endpoint, so the deep scan still provides it.
  const local = exported("1", "deep", "1111111111111111", base, [port("ap", "kept")]);
  const notFound = withExport(exported("2", "passive", "2222222222222222", [sw], [port("ap", "kept")], []), [{ id: "device:switch" }]);
  assert.deepEqual(linkSummary([local, notFound]), [["kept", "device:switch", "device:ap"]]);

  // The passive scan found the address at a device with two addresses, so it dropped the link on purpose.
  const router = device("router", 11, 11, 21);
  const exportedAp = { id: "device:exported", addresses: ["192.168.50.11"] };
  const before = withExport(exported("1", "deep", "1111111111111111", [sw, device("router", 11, 11)], [port("exported", "ip only")]), [exportedAp]);
  before.explicitLinks[0].target = "device:router";
  const ambiguous = withExport(exported("2", "passive", "2222222222222222", [sw, router], [port("exported", "ip only")], []), [exportedAp]);
  assert.deepEqual(linkSummary([before, ambiguous]), []);
  // Only the camera is missing here. The other endpoint is certain by its MAC address, its own id, or its only address.
  const toCamera = [uplink("exported", "camera", { id: "link:camera", label: "x" })];
  const earlier = (exportedDevice) => {
    const item = withExport(exported("1", "deep", "1111111111111111", [device("router", 11, 11), camera], toCamera), [exportedDevice]);
    item.explicitLinks[0].source = "device:router";
    return item;
  };
  for (const [exportedDevice, devices, source] of [
    [{ ...exportedAp, mac: "02:00:00:00:00:11" }, [router], "device:router"],
    [exportedAp, [device("router", 11, 11)], "device:router"],
    [exportedAp, [device("exported", null, 11), router], "device:router"],
  ]) {
    const later = withExport(exported("2", "passive", "2222222222222222", devices, toCamera, []), [exportedDevice]);
    assert.deepEqual(linkSummary([earlier(exportedDevice), later]), [["x", source, "device:camera"]]);
  }
  assert.deepEqual(linkSummary([before]), [["ip only", "device:switch", "device:router"]]);
});
