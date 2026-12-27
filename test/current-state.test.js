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
  assert.ok(current.devices.every((item) => typeof item.retrievedAt === "string"));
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
function exported(id, profile, digest, devices, links, stored = links) {
  return snapshot(id, profile, {
    devices,
    evidence: [{ id: `evidence:${digest}`, type: "controller-export", source: FILE, raw: { devices: [], links, services: [] } }],
    explicitLinks: stored.map((link) => ({ id: `link:controller:${digest}:${links.indexOf(link)}`, ...link, evidenceIds: [`evidence:${digest}`] })),
  });
}

/** Marks a snapshot as one of the current release, which stores the links whose devices the scan did not find. */
const withUnresolved = (item, links = []) => ({ ...item, unresolvedLinks: links.map((link) => ({ id: `link:${link.label}`, ...link, evidenceIds: [item.evidence?.[0]?.id] })) });

test("[INV-04, EXT-06] the newest scan replaces the controller links of the last deep scan", () => {
  const devices = [device("switch", 10, 10), device("ap", 11, 11), device("camera", 12, 12)];
  const kept = [uplink("switch", "ap", { label: "port 8", id: "link:8" }), uplink("switch", "ap", { label: "port 9", id: "link:9" })];
  const unresolved = uplink("switch", "camera", { label: "endpoint only known to the deep scan", id: "link:camera" });
  const removed = [uplink("ap", "camera", { label: "removed" }), uplink("ap", "camera", { label: "removed too", id: "link:removed" })];
  const deep = exported("1", "deep", "1111111111111111", devices, [...removed, ...kept, unresolved]);
  deep.explicitLinks.push({ id: "link:lldp", source: "device:switch", target: "device:ap", layer: "l2", relation: "lldp-neighbor", label: "LLDP", evidenceIds: ["evidence:snmp"] });
  deep.evidence.push({ id: "evidence:snmp", type: "snmp-topology", source: "snmpv3" });
  const passive = withUnresolved(exported("2", "passive", "2222222222222222", devices.slice(0, 2), kept), [unresolved]);
  const local = snapshot("3", "local", { devices: [], explicitLinks: undefined });
  const history = [deep, passive, local];
  const original = structuredClone(history);

  const expected = ["port 8", "port 9", "endpoint only known to the deep scan", "LLDP"];
  for (const snapshots of [[deep, passive], history]) {
    const current = composeCurrentSnapshot(snapshots);
    assert.deepEqual(current.explicitLinks.map((link) => link.label), expected);
    // The app looks up the evidence of a link by id.
    const evidence = new Set(current.evidence.map((record) => record.id));
    assert.ok(current.explicitLinks.every((link) => link.evidenceIds.every((id) => evidence.has(id))));
  }
  assert.deepEqual(history, original);
  // A scan that an earlier release stored does not say which links it could not resolve, so the deep scan provides them.
  assert.ok(linkSummary([deep, exported("2", "passive", "2222222222222222", devices, [])]).some(([label]) => label === "removed"));
});

test("[INV-04, EXT-06] an unresolved link uses only local devices of earlier scans that are certain", () => {
  const sw = device("switch", 10, 10);
  const deepWith = (...devices) => snapshot("1", "deep", { devices });
  const later = (devices, target = "ap") => withUnresolved(snapshot("2", "passive", { devices }), [uplink("switch", target, { label: "x" })]);

  assert.deepEqual(linkSummary([deepWith(sw, device("ap", 11, 11)), later([sw])]), [["x", "device:switch", "device:ap"]]);
  // The device has another id now.
  assert.deepEqual(linkSummary([deepWith(sw, device("ap", 11, 11)), later([sw, device("renamed", 11, 12)])]), [["x", "device:switch", "device:renamed"]]);
  // Both endpoints can be missing.
  assert.deepEqual(linkSummary([deepWith(sw, device("ap", 11, 11)), later([])]), [["x", "device:switch", "device:ap"]]);
  assert.deepEqual(linkSummary([deepWith(sw), later([sw])]), []);
  // Only the IP address is the same, so the device can be another one.
  assert.deepEqual(linkSummary([deepWith(sw, device("ap", null, 11)), later([sw, device("other", 21, 11)])]), []);
  // An earlier passive scan is enough if the current state has the device.
  const seen = snapshot("0", "passive", { devices: [device("ap", 11, 11)] });
  assert.deepEqual(linkSummary([seen, deepWith(sw), later([sw, device("exported", 11, 12)])]), [["x", "device:switch", "device:exported"]]);
  assert.deepEqual(linkSummary([seen, deepWith(sw), later([sw])]), []);
  // A passive scan in between, which the current state does not contain, changes nothing.
  const between = (...addresses) => snapshot("1b", "passive", { devices: [device("ap", ...addresses)] });
  for (const mac of [null, 11]) assert.deepEqual(linkSummary([deepWith(sw, device("ap", null, 11)), between(mac, 11), later([sw])]), [["x", "device:switch", "device:ap"]]);
  assert.deepEqual(linkSummary([deepWith(sw, device("ap", 11, 11)), between(21, 11), later([sw])]), []);
  assert.deepEqual(linkSummary([deepWith(sw), between(null, 11), later([sw, device("other", null, 12)])]), []);
  // The scan in between knew the MAC address, which says more than the older id.
  assert.deepEqual(linkSummary([deepWith(sw, device("ap", null, 11)), between(11, 11), later([sw, device("moved", 11, 12)])]), [["x", "device:switch", "device:moved"]]);
  // The newest scan that found the id decides.
  assert.deepEqual(linkSummary([snapshot("0", "passive", { devices: [device("ap", 21, 21)] }), seen, later([sw, device("a", 21, 21), device("b", 11, 11)])]), [["x", "device:switch", "device:b"]]);
  // The newest scan has the device, but a later local refresh shows its address at the scanner.
  const refreshed = snapshot("3", "local", { devices: [device("self", "01", 11)] });
  assert.deepEqual(linkSummary([deepWith(sw, device("ap", 11, 11)), later([sw, { ...device("ap", null, 11), source: "controller-export" }]), refreshed]), []);
  // The id is certain also without a MAC address if no newer scan found the address elsewhere.
  assert.deepEqual(linkSummary([deepWith(sw, device("ap", null, 11)), later([sw])]), [["x", "device:switch", "device:ap"]]);
  // Nothing shows what the id meant: the export no longer contains the device, and the scans stored no exported ids.
  const onlyExported = { ...device("ap", 11, 11), source: "controller-export" };
  assert.deepEqual(linkSummary([deepWith(sw, onlyExported), later([sw])]), []);
  assert.deepEqual(linkSummary([deepWith(sw, onlyExported), later([sw, device("local", 11, 11)])]), []);
});

test("[INV-04] an id does not combine devices if another scan showed their MAC addresses", () => {
  const scan = { method: "icmp-echo", cidr: "192.168.50.0/24", probes: [] };
  // The newest scan did not see the MAC address, which the one before it knew for the same IP address.
  const current = composeCurrentSnapshot([snapshot("1", "deep", { devices: [device("ap", 22, 22)] }), snapshot("2", "standard", { devices: [device("ap", 11, 11)], scan }), snapshot("3", "passive", { devices: [device("ap", null, 11)] })]);
  assert.deepEqual(current.devices.map((item) => item.addresses), [["192.168.50.11"], ["192.168.50.22"]]);
});

test("[INV-04] the scanner gets no address from earlier scans", () => {
  const current = composeCurrentSnapshot([snapshot("1", "deep", { devices: [{ ...device("probe", "01", 9), source: "neighbor-cache" }] }), snapshot("2", "passive", { devices: [device("self", "01", 1)] })]);
  assert.deepEqual(current.devices.map((item) => [item.id, item.addresses]), [["device:self", ["192.168.50.1"]]]);
});

test("[INV-04] a device with the same MAC address is preferred over one with the same id", () => {
  const link = [uplink("switch", "ap", { id: "link:fdb", label: "x" })];
  const deep = snapshot("1", "deep", { devices: [device("switch", 10, 10), device("ap", 11, 20)], explicitLinks: link });
  assert.deepEqual(linkSummary([deep, snapshot("2", "passive", { devices: [device("ap", null, 20), device("local", 11, 21)] })]), [["x", "device:switch", "device:local"]]);
  // Two devices can have one MAC address.
  assert.deepEqual(linkSummary([deep, snapshot("2", "passive", { devices: [device("other", 11, 21), device("ap", 11, 20)] })]), [["x", "device:switch", "device:ap"]]);
});

test("[INV-04, EXT-06] a device that only an earlier export contained disappears with the next scan", () => {
  const onlyExported = { ...device("ap", 11, 11), source: "controller-export" };
  const deep = snapshot("1", "deep", { devices: [device("switch", 10, 10), onlyExported, { ...device("polled", 12, 12), source: "controller-export", sourceKinds: ["snmpv3"] }, { ...device("twice", 13, 13), source: "controller-export", sourceKinds: ["controller-export"] }] });
  const ids = (...snapshots) => composeCurrentSnapshot(snapshots).devices.map((item) => item.id);
  const passive = withUnresolved(snapshot("2", "passive", { devices: [] }));
  assert.deepEqual(ids(deep, passive), ["device:switch", "device:polled"]);
  assert.deepEqual(linkSummary([deep, withUnresolved(snapshot("2", "passive", { devices: [] }), [uplink("switch", "polled", { label: "x" })])]), [["x", "device:switch", "device:polled"]]);
  // A response shows that a device exists as long as no other device has its address.
  const scan = { method: "icmp-echo", cidr: "192.168.50.0/24", probes: [{ address: "192.168.50.11", result: "response", observedAt: "2026-08-22T00:01:00.000Z", evidenceId: "evidence:1" }] };
  const answered = { ...deep, scan };
  const linkToAp = [uplink("switch", "ap", { label: "x" })];
  assert.deepEqual(ids(answered, passive), ["device:switch", "device:ap", "device:polled"]);
  assert.deepEqual(linkSummary([answered, withUnresolved(snapshot("2", "passive", { devices: [] }), linkToAp)]), [["x", "device:switch", "device:ap"]]);
  assert.deepEqual(ids(answered, withUnresolved(snapshot("2", "passive", { devices: [device("laptop", 21, 11)] }))), ["device:laptop", "device:switch", "device:polled"]);
  // The response came from the device that local collection found at the address.
  for (const last of [21, null]) {
    const reused = { ...answered, devices: [...deep.devices, device("phone", last, 11)] };
    assert.deepEqual(ids(reused, passive), ["device:switch", "device:polled", "device:phone"]);
  }
  // Only an address that answered counts, not a further one that another device has now.
  const twoAddresses = { ...answered, devices: [{ ...device("ap", 11, 11, 12), source: "controller-export" }] };
  assert.deepEqual(ids(twoAddresses, withUnresolved(snapshot("2", "passive", { devices: [device("laptop", 21, 12)] }))), ["device:laptop", "device:ap"]);
  // Two exports gave the address to different devices, so the response does not show which one exists.
  const claimed = { ...answered, devices: [...deep.devices, { ...device("rival", 31, 11), source: "controller-export" }] };
  assert.deepEqual(ids(claimed, passive), ["device:switch", "device:polled"]);
  // Without a MAC address, it can be the same device. One response shows only one of them.
  assert.deepEqual(ids({ ...answered, devices: [...deep.devices, { ...device("alias", null, 11), source: "controller-export" }] }, passive), ["device:switch", "device:ap", "device:polled"]);
  // Earlier releases stored an unknown MAC address as it was.
  for (const mac of [null, "00:00:00:00:00:00"]) {
    const both = { ...answered, devices: [{ ...onlyExported, id: "device:unknown", mac }, onlyExported] };
    assert.deepEqual(ids(both, passive), ["device:ap"]);
  }
  // Its name does not move to another device that has the IP address now.
  const named = snapshot("1", "deep", { devices: [{ ...device("ap", null, 11), name: "AP Lobby", role: "access-point", source: "controller-export" }] });
  const laptop = { ...device("laptop", 21, 11), name: null };
  assert.deepEqual(composeCurrentSnapshot([named, withUnresolved(snapshot("2", "passive", { devices: [laptop] }))]).devices.map((item) => [item.name, item.role]), [[null, undefined]]);
  // The same MAC address is the same device, so the name stays.
  const sameMac = snapshot("1", "deep", { devices: [{ ...onlyExported, name: "AP Lobby" }] });
  assert.deepEqual(composeCurrentSnapshot([sameMac, withUnresolved(snapshot("2", "passive", { devices: [{ ...device("local", 11, 12), name: null }] }))]).devices.map((item) => item.name), ["AP Lobby"]);
  // A link does not lead to a device whose address another one has now.
  assert.deepEqual(linkSummary([answered, withUnresolved(snapshot("2", "passive", { devices: [device("laptop", 21, 11)] }), linkToAp)]), []);
  // Links of the deep scan follow it too.
  const snmpLink = { ...deep, explicitLinks: [uplink("switch", "ap", { id: "link:lldp", label: "x" })] };
  assert.deepEqual(linkSummary([snmpLink, withUnresolved(snapshot("2", "passive", { devices: [device("local", 11, 12)] }))]), [["x", "device:switch", "device:local"]]);
  // Scans of earlier releases and scans that read the export still contain it.
  assert.ok(ids(deep, snapshot("2", "passive", { devices: [] })).includes("device:ap"));
  assert.ok(ids(deep, withUnresolved(snapshot("2", "passive", { devices: [onlyExported] })), snapshot("3", "local", { devices: [device("self", "01", 1)] })).includes("device:ap"));
});

test("[INV-04, EXT-06] an unresolved link does not use an older device of another export with the same id", () => {
  const sw = device("switch", 10, 10);
  // The first scan is the last deep one, so the current state contains only its device.
  const scans = (secondFile, ...addresses) => [["1", "deep", FILE, device("ap", null, 20)], ["2", "passive", secondFile, device("ap", ...addresses)]].map(([id, profile, source, item]) => snapshot(id, profile, {
    evidence: [{ id: `evidence:${id}`, type: "controller-export", source }],
    devices: [sw, { ...item, source: "controller-export", sourceKinds: ["snmpv3"], evidenceIds: [`evidence:${id}`] }],
  }));
  const links = (history) => linkSummary([...history, withUnresolved(snapshot("3", "passive", { devices: [sw] }), [uplink("switch", "ap", { label: "x" })])]);
  for (const mac of [21, null]) {
    assert.deepEqual(links(scans("/exports/b.json", mac, 21)), []);
    // The same file or address can mean the same device.
    for (const same of [scans(FILE, mac, 21), scans("/exports/b.json", mac, 20)]) assert.deepEqual(links(same), [["x", "device:switch", "device:ap"]]);
    // An export only described the first device, which local collection found.
    const [first, last] = scans("/exports/b.json", mac, 21);
    const local = { ...first, devices: [sw, { ...first.devices[1], source: "neighbor-cache" }] };
    assert.deepEqual(links([local, last]), [["x", "device:switch", "device:ap"]]);
  }
});

test("[INV-04, EXT-06] an unresolved link prefers the device that the same export meant earlier", () => {
  const scan = (id, source, ...devices) => snapshot(id, "deep", {
    evidence: [{ id: `evidence:${id}`, type: "controller-export", source }, { id: "evidence:snmp", type: "snmpv3" }],
    devices: [device("switch", 10, 10), ...devices.map((item) => ({ ...item, source: "controller-export", evidenceIds: [`evidence:${id}`] }))],
    explicitLinks: devices.map((item) => ({ ...uplink("switch", "router", { id: `link:${item.mac}` }), evidenceIds: ["evidence:snmp"] })),
    scan: { method: "icmp-echo", cidr: "192.168.50.0/24", probes: devices.map((item) => ({ address: item.addresses[0], result: "response", observedAt: `2026-08-22T00:0${id}:00.000Z`, evidenceId: "evidence:1" })) },
  });
  const [first, second] = [scan("1", FILE, device("router", 21, 21)), scan("2", "/exports/b.json", device("router", 20, 20))];
  const target = (history, source) => {
    const last = snapshot("3", "passive", { devices: [device("switch", 10, 10)], evidence: [{ id: "evidence:3", type: "controller-export", source }] });
    const current = composeCurrentSnapshot([...history, withUnresolved(last, [uplink("switch", "router", { label: "x" })])]);
    return current.explicitLinks.filter((link) => link.label === "x").map((link) => current.devices.find((item) => item.id === link.target).mac);
  };
  for (const history of [[first, second], [second, first].map((item, index) => ({ ...item, observedAt: `2026-08-22T00:0${index + 1}:00.000Z` }))]) {
    assert.deepEqual(target(history, FILE), ["02:00:00:00:00:21"]);
    assert.deepEqual(target(history, "/exports/b.json"), ["02:00:00:00:00:20"]);
  }
  // A file that declares the id without an address does not mean the device of another file.
  const declaring = withUnresolved(snapshot("3", "passive", { devices: [device("switch", 10, 10)], evidence: [{ id: "evidence:3", type: "controller-export", source: FILE }], exportedIds: [{ file: FILE, ids: [{ id: "device:router" }] }] }), [uplink("switch", "router", { label: "x" })]);
  assert.deepEqual(linkSummary([second, declaring]).filter(([label]) => label === "x"), []);
  // A third file means the newest one.
  assert.deepEqual(target([first, second], "/exports/c.json"), ["02:00:00:00:00:20"]);
});

test("[INV-04, EXT-06] links never lead to a device that the current state does not contain", () => {
  // The newest scan could not read the interfaces of the scanner.
  const before = snapshot("1", "deep", { devices: [device("self", "01", 1), device("switch", 10, 10)], explicitLinks: [uplink("switch", "self", { id: "link:fdb", label: "fdb" })] });
  const last = withUnresolved(snapshot("2", "passive", { devices: [device("switch", 10, 10)] }), [uplink("switch", "self", { label: "x" })]);
  assert.deepEqual(linkSummary([before, last]), []);
});

test("[INV-04, EXT-06] an unresolved link does not use a device whose response came from an address that has moved", () => {
  const sw = device("switch", 10, 10);
  const evidence = [{ id: "evidence:snmp", type: "snmpv3" }];
  const probes = [{ address: "192.168.50.20", result: "response", observedAt: "2026-08-22T00:01:00.000Z", evidenceId: "evidence:1" }];
  const answered = (last) => snapshot("1", "standard", { devices: [{ ...device("ap", last, 20), source: "controller-export" }], scan: { method: "icmp-echo", cidr: "192.168.50.0/24", probes } });
  const links = (before, ...devices) => linkSummary([...before, withUnresolved(snapshot("2", "passive", { devices: [sw, ...devices] }), [uplink("switch", "ap", { label: "x" })])]).filter(([label]) => label === "x");
  const laptop = device("laptop", 99, 20);
  // Only the earlier export said that the id means this device.
  assert.deepEqual(links([answered(11)], laptop, device("local", 11, 30)), []);
  // The same applies to a scan without a response, which the current state does not contain.
  const unanswered = { ...answered(11), profile: "passive", scan: null };
  assert.deepEqual(links([unanswered, snapshot("1", "deep", { devices: [] })], device("local", 11, 30)), []);
  // The address did not move if it still belongs to the same device.
  assert.deepEqual(links([answered(11)], device("local", 11, 20)), [["x", "device:switch", "device:local"]]);
  // The device that SNMP found is still the last one that is certain.
  const deep = snapshot("0", "deep", { evidence, devices: [sw, { ...device("ap", 11, 11), source: "controller-export" }], explicitLinks: [uplink("switch", "ap", { id: "link:fdb", label: "fdb", evidenceIds: ["evidence:snmp"] })] });
  assert.deepEqual(links([deep, answered(33)], laptop), [["x", "device:switch", "device:ap"]]);
  // An older device that had the address before changes nothing.
  assert.deepEqual(links([snapshot("0", "deep", { devices: [device("phone", 40, 20)] }), answered(11)]), [["x", "device:switch", "device:ap"]]);
});

test("[INV-04, EXT-06, EXT-14] a device of an earlier export stays if SNMP found it", () => {
  const ap = { ...device("ap", 11, 11), source: "controller-export" };
  const evidence = [{ id: "evidence:export", type: "controller-export", source: FILE }, { id: "evidence:snmp", type: "snmpv3" }];
  const ids = (evidenceId) => {
    const deep = snapshot("1", "deep", { devices: [device("switch", 10, 10), ap], evidence, explicitLinks: [uplink("switch", "ap", { id: "link:1", label: "x", evidenceIds: [evidenceId] })] });
    const current = composeCurrentSnapshot([deep, withUnresolved(snapshot("2", "passive", { devices: [device("switch", 10, 10)] }))]);
    return [current.devices.map((item) => item.id), current.explicitLinks.map((item) => item.label)];
  };
  assert.deepEqual(ids("evidence:snmp"), [["device:switch", "device:ap"], ["x"]]);
  // A link of the export itself does not show that the device exists.
  assert.deepEqual(ids("evidence:export"), [["device:switch"], []]);
  // A response from its address does not confirm another exported device.
  const scan = { method: "icmp-echo", cidr: "192.168.50.0/24", probes: [{ address: "192.168.50.11", result: "response", observedAt: "2026-08-22T00:01:00.000Z", evidenceId: "evidence:1" }] };
  const alias = { ...device("alias", null, 11), source: "controller-export" };
  const answered = snapshot("1", "deep", { devices: [ap, alias], evidence, scan, explicitLinks: [uplink("switch", "ap", { id: "link:1", label: "x", evidenceIds: ["evidence:snmp"] })] });
  assert.deepEqual(composeCurrentSnapshot([answered, withUnresolved(snapshot("2", "passive", { devices: [] }))]).devices.map((item) => item.id), ["device:ap"]);
});

test("[INV-04, EXT-06] an unresolved link can use a device that only a response showed", () => {
  const scan = { method: "icmp-echo", cidr: "192.168.50.0/24", probes: [{ address: "192.168.50.20", result: "response", observedAt: "2026-08-22T00:01:00.000Z", evidenceId: "evidence:1" }] };
  const answered = snapshot("1", "standard", { devices: [], scan });
  const byAddress = { ...uplink("switch", "ap"), target: "device:ip:192.168.50.20" };
  const summary = (before, devices) => {
    const current = composeCurrentSnapshot([...before, withUnresolved(snapshot("2", "passive", { devices: [device("switch", 10, 10), ...devices] }), [byAddress])]);
    const { links } = buildInventory(current);
    // The composed snapshot is also exported, so it has no link that the inventory cannot show.
    assert.equal(current.explicitLinks.length, links.length);
    return links.map((link) => [link.source, link.target]);
  };
  assert.deepEqual(summary([answered], []), [["device:switch", "device:ip:192.168.50.20"]]);
  assert.deepEqual(summary([snapshot("1", "standard", { devices: [], scan: { ...scan, probes: [] } })], []), []);
  // Another device has the id that the response would get.
  const renamed = { ...device("x", 40, 21), id: "device:ip:192.168.50.20", name: "Renamed", source: "controller-export" };
  const inventory = buildInventory(composeCurrentSnapshot([answered, withUnresolved(snapshot("2", "passive", { devices: [renamed] }))]));
  assert.deepEqual(inventory.devices.map((item) => [item.id, item.name]), [["device:ip:192.168.50.20", "Renamed"], ["device:ip:192.168.50.20-2", null]]);
  assert.deepEqual(summary([{ ...answered, devices: [{ ...renamed, source: "neighbor-cache" }], profile: "deep" }], [device("moved", 40, 22)]), [["device:switch", "device:moved"]]);
  // The address belongs to another device now, or the id meant a device with a known MAC address.
  assert.deepEqual(summary([answered], [device("other", 30, 20)]), []);
  const identified = snapshot("0", "passive", { devices: [{ ...device("x", 20, 20), id: "device:ip:192.168.50.20" }] });
  assert.deepEqual(summary([identified, answered], []), []);
});

test("[INV-04, EXT-06] records of an earlier scan with the same id do not hide which device it meant", () => {
  const exported = (item, extra) => ({ ...item, source: "controller-export", ...extra });
  const current = [device("switch", 10, 10), device("now", 30, 21)];
  // One export knew the MAC address and SNMP found it, the other one knew only the IP address.
  const records = [exported(device("ap", null, 20)), exported(device("ap", 30, 20))];
  for (const devices of [records, records.toReversed()]) {
    const deep = snapshot("1", "deep", { devices: [device("switch", 10, 10), ...devices], explicitLinks: [uplink("switch", "ap", { id: "link:fdb", label: "fdb" })] });
    assert.deepEqual(linkSummary([deep, withUnresolved(snapshot("2", "passive", { devices: current }))]), [["fdb", "device:switch", "device:now"]]);
  }
  const target = (earlier, later = current) => linkSummary([
    snapshot("1", "passive", { devices: earlier }), withUnresolved(snapshot("2", "passive", { devices: later }), [uplink("switch", "ap", { label: "x" })]),
  ]).map((link) => link[2]);
  const local = [device("ap", 30, 20), device("ap", null, 20)];
  assert.deepEqual([target(local), target(local.toReversed())], [["device:now"], ["device:now"]]);
  // Releases up to v0.2.1 could store different devices with the same id.
  const different = [device("ap", 30, 20), device("ap", 40, 22)];
  assert.deepEqual([target(different), target(different.toReversed())], [[], []]);
  assert.deepEqual([target([...different, device("ap", 30, 20)]), target([...different, device("ap", null, 20)])], [[], []]);
  // A record that fits both of them does not connect them.
  assert.deepEqual(target([...different, { ...device("ap", null, 20), addresses: different.flatMap(({ addresses }) => addresses) }]), []);
  const once = snapshot("0", "deep", { devices: [device("switch", 10, 10), device("ap", 30, 20)] });
  assert.deepEqual(linkSummary([once, snapshot("1", "passive", { devices: different }), withUnresolved(snapshot("2", "passive", { devices: current }), [uplink("switch", "ap", { label: "x" })])]), []);
  // A link of the deep scan does not lead to another device that has the id now.
  const reused = snapshot("1", "deep", { devices: [device("switch", 10, 10), exported(device("ap", 30, 20))], explicitLinks: [uplink("switch", "ap", { id: "link:fdb", label: "fdb" })] });
  assert.deepEqual(linkSummary([reused, withUnresolved(snapshot("2", "passive", { devices: [device("switch", 10, 10), device("ap", 40, 22)] }))]), [["fdb", "device:switch", "device:mac:02:00:00:00:00:30"]]);
  // A later scan with only one of them decides.
  const twice = snapshot("0", "deep", { devices: [device("switch", 10, 10), ...different] });
  assert.deepEqual(linkSummary([twice, snapshot("1", "passive", { devices: [device("ap", 30, 20)] }), withUnresolved(snapshot("2", "passive", { devices: current }), [uplink("switch", "ap", { label: "x" })])]), [["x", "device:switch", "device:now"]]);
  assert.deepEqual(linkSummary([twice, snapshot("1", "passive", { devices: [device("ap", null, 20)] }), withUnresolved(snapshot("2", "passive", { devices: current }), [uplink("switch", "ap", { label: "x" })])]), []);
});

test("[INV-04, EXT-06, EXT-14] a device that only shares the IP address does not come before the one that an export names", () => {
  const evidence = [{ id: "evidence:a", type: "controller-export", source: FILE }], x = { ...device("x", null, 20), source: "controller-export", evidenceIds: ["evidence:a"] };
  const [first, second] = [{ ...device("first", 21, 20), name: "First" }, { ...device("second", 22, 20), name: "Second" }];
  const now = { ...withUnresolved(snapshot("2", "passive", { evidence, devices: [device("switch", 10, 10), x] })), exportedIds: [{ file: FILE, ids: [{ id: "x", deviceId: "device:x" }] }] };
  for (const order of [[first, second], [second, first]]) {
    const deep = snapshot("1", "deep", { evidence, devices: [device("switch", 10, 10), ...order], explicitLinks: ["first", "second"].map((id) => uplink("switch", id, { id: `link:${id}`, label: id })) });
    const state = composeCurrentSnapshot([{ ...deep, exportedIds: [{ file: FILE, ids: [{ id: "x", deviceId: "device:first" }] }] }, now]);
    assert.equal(state.devices.find(({ id }) => id === "device:x").name, "First");
    assert.deepEqual(state.explicitLinks.map(({ label, target }) => [label, target]), [["first", "device:x"], ["second", "device:second"]]);
    // Without the export, nothing shows which one it is.
    const unnamed = composeCurrentSnapshot([deep, { ...now, exportedIds: [] }]);
    assert.deepEqual(unnamed.devices.map(({ id, name }) => [id, name ?? null]).sort(), [["device:first", "First"], ["device:second", "Second"], ["device:switch", null], ["device:x", null]]);
    assert.deepEqual(unnamed.explicitLinks.map(({ label, target }) => [label, target]), [["first", "device:first"], ["second", "device:second"]]);
  }
});

test("[INV-04, EXT-06] the id of an export comes before an IP address that another device had, in any order", () => {
  const evidence = [{ id: "evidence:a", type: "controller-export", source: FILE }], exportedIds = [{ file: FILE, ids: [{ id: "x", deviceId: "device:x" }] }];
  const x = { ...device("x", null, 20), source: "controller-export", evidenceIds: ["evidence:a"] };
  const earlier = [{ ...device("other", 22, 20), name: "Other" }, { ...x, mac: device("x", 21, 21).mac, addresses: ["192.168.50.21"], name: "X" }];
  for (const devices of [earlier, earlier.toReversed()]) {
    const deep = snapshot("1", "deep", { evidence, devices, exportedIds, tcpServices: { method: "tcp-connect", results: [] } });
    const state = composeCurrentSnapshot([withUnresolved(deep), { ...withUnresolved(snapshot("2", "passive", { evidence, devices: [x] })), exportedIds }]);
    assert.deepEqual(state.devices.map(({ id, name }) => [id, name ?? null]).sort(), [["device:other", "Other"], ["device:x", "X"]]);
  }
});

test("[INV-04, EXT-06, EXT-14] an IP address that two devices of a scan had connects none, also if one has no MAC address", () => {
  const first = { ...device("first", 21, 20), name: "First" }, second = { ...device("second", null, 20), name: "Second" }, sw = device("switch", 10, 10);
  const deep = (...devices) => snapshot("1", "deep", { devices: [sw, ...devices], explicitLinks: [uplink("switch", "second", { id: "link:fdb", label: "fdb" })] });
  for (const now of [device("first", 21, 20), device("now", null, 20)]) for (const order of [[first, second], [second, first]]) {
    const state = composeCurrentSnapshot([deep(...order), withUnresolved(snapshot("2", "passive", { devices: [sw, now] }))]);
    assert.deepEqual(state.devices.map(({ id, name }) => [id, name ?? null]).filter(([, name]) => name).sort(), [["device:first", "First"], ["device:second", "Second"]]);
    assert.deepEqual(state.explicitLinks.map(({ target }) => target), ["device:second"]);
  }
});

test("[INV-04, EXT-06] an id that several files gave to different devices of a scan connects none of them", () => {
  const files = ["/a.json", "/b.json", "/c.json"], evidence = files.map((source) => ({ id: `evidence:${source}`, type: "controller-export", source }));
  const exported = (id, last, items) => ({ ...device(id, last, 20), name: id, source: "controller-export", evidenceIds: items.map(({ id: item }) => item) });
  const idsOf = (...devices) => files.map((file, index) => ({ file, ids: [{ id: "x", deviceId: `device:${devices[index]}` }] }));
  const now = { ...withUnresolved(snapshot("2", "passive", { evidence, devices: [exported("x", null, evidence)] })), exportedIds: idsOf("x", "x", "x") };
  const earlier = [exported("one", 21, [evidence[0]]), exported("two", 22, [evidence[1]]), exported("three", null, [evidence[2]])];
  for (const devices of [earlier, earlier.toReversed()]) {
    const deep = snapshot("1", "deep", { evidence, devices: devices.map((item) => ({ ...item, sourceKinds: ["controller-export", "neighbor-cache"] })), exportedIds: idsOf("one", "two", "three") });
    const state = composeCurrentSnapshot([withUnresolved(deep), now]);
    assert.deepEqual(state.devices.map(({ id, name }) => [id, name]).sort(), [["device:one", "one"], ["device:three", "three"], ["device:two", "two"], ["device:x", "x"]]);
  }
});

test("[INV-04, EXT-06, EXT-14] a MAC address of the newest scan decides, whatever else matches", () => {
  const evidence = [{ id: "evidence:a", type: "controller-export", source: FILE }], exportedIds = [{ file: FILE, ids: [{ id: "x", deviceId: "device:x" }] }], sw = device("switch", 10, 10);
  const x = (last) => ({ ...device("x", last, 20), source: "controller-export", evidenceIds: ["evidence:a"] });
  for (const order of [(items) => items, (items) => items.toReversed()]) {
    const deep = snapshot("1", "deep", { evidence, exportedIds, devices: [sw, ...order([device("local", 21, 21), { ...x(null), sourceKinds: ["neighbor-cache"] }])], explicitLinks: [uplink("switch", "local", { id: "link:fdb", label: "fdb" })] });
    const state = composeCurrentSnapshot([withUnresolved(deep), { ...withUnresolved(snapshot("2", "passive", { evidence, devices: [sw, x(21)] })), exportedIds }]);
    assert.deepEqual(state.explicitLinks.map(({ target }) => target), ["device:x"]);
  }
});

test("[INV-04, EXT-06, EXT-14] two records of a scan that exports now show as one device keep their links, also with one hardware address", () => {
  const files = ["/a.json", "/b.json"], evidence = files.map((source) => ({ id: `evidence:${source}`, type: "controller-export", source }));
  const idsOf = (...names) => files.map((file, index) => ({ file, ids: [{ id: "x", deviceId: `device:${names[index]}` }] }));
  const now = { ...withUnresolved(snapshot("2", "passive", { evidence, devices: [device("switch", 10, 10), { ...device("x", null, 20, 30), source: "controller-export", evidenceIds: evidence.map(({ id }) => id) }] })), exportedIds: idsOf("x", "x") };
  for (const hardware of [{ mac: "02:00:00:00:00:21" }, { eui64: "00124b0001234567" }]) {
    const devices = [device("switch", 10, 10), { ...device("one", null, 20), ...hardware }, device("two", null, 30)];
    const deep = snapshot("1", "deep", { evidence, devices, exportedIds: idsOf("one", "two"), explicitLinks: ["one", "two"].map((name) => uplink("switch", name, { id: `link:${name}`, label: name })) });
    const state = composeCurrentSnapshot([withUnresolved(deep), now]);
    assert.deepEqual(state.explicitLinks.map(({ label, target }) => [label, target]), [["one", "device:x"], ["two", "device:x"]]);
  }
});

test("[INV-04] a device does not get the id of another one in the same scan", () => {
  const first = device("same", 20, 20), second = { ...device("same-2", null, 21), name: "Second" };
  for (const devices of [[first, second], [second, first]]) {
    const state = composeCurrentSnapshot([snapshot("1", "deep", { devices: devices.map((item) => item === second ? { ...item, id: "device:mac:02:00:00:00:00:20-2" } : { ...item, id: "device:mac:02:00:00:00:00:20" }) }), snapshot("2", "passive", { devices: [{ ...device("other", 99, 99), id: "device:mac:02:00:00:00:00:20" }] })]);
    assert.deepEqual(state.devices.map(({ id, mac, name }) => [id.slice(28), mac ?? null, name ?? null]).sort(), [["", "02:00:00:00:00:99", null], ["-2", null, "Second"], ["-3", "02:00:00:00:00:20", null]]);
  }
});

test("[INV-04, EXT-06, EXT-14] a hardware address that a scan gave an exported device does not connect one that was separate before", () => {
  const evidence = [{ id: "evidence:a", type: "controller-export", source: "/a.json" }];
  const x = { ...device("x", null, 20), source: "controller-export", evidenceIds: ["evidence:a"] };
  const scan = (id, profile, devices, extra = {}) => withUnresolved(snapshot(id, profile, { evidence, devices: [device("switch", 10, 10), ...devices], exportedIds: [{ file: "/a.json", ids: [{ id: "x", deviceId: "device:x" }] }], ...extra }));
  for (const hardware of [{ mac: "02:00:00:00:00:21" }, { eui64: "00124b0001234567" }]) {
    const deep = scan("1", "deep", [{ ...device("one", null, 30), ...hardware }, x], { explicitLinks: [uplink("switch", "one", { id: "link:one" })] });
    const state = composeCurrentSnapshot([deep, scan("2", "standard", [{ ...x, ...hardware }], { scan: { method: "icmp-echo", cidr: "192.168.50.0/24", responses: [], probes: [] } }), scan("3", "passive", [x])]);
    assert.deepEqual(state.devices.map(({ id }) => id).sort(), ["device:one", "device:switch", "device:x"]);
    assert.deepEqual(state.explicitLinks.map(({ target }) => target), ["device:one"]);
  }
});

test("[INV-04] an EUI-64 address of an earlier scan keeps older devices with another one separate", () => {
  const hub = (id, last, name) => ({ ...device(id, null, 20), name, ...(last ? { eui64: `00124b00012345${last}` } : {}) });
  const state = composeCurrentSnapshot([snapshot("1", "deep", { devices: [hub("a", 67, "A")] }), snapshot("2", "standard", { devices: [hub("b", 68, "B")], scan: { method: "icmp-echo", cidr: "192.168.50.0/24", responsive: [] } }), withUnresolved(snapshot("3", "passive", { devices: [hub("c", null, null)] }))]);
  assert.deepEqual(state.devices.map(({ id, name }) => [id, name]).sort(), [["device:a", "A"], ["device:c", "B"]]);
});

test("[INV-04, EXT-06, EXT-14] a device that could be several newer ones with its IP address stays separate", () => {
  const known = { ...device("known", 21, 20), name: "Known" }, sw = device("switch", 10, 10);
  const deep = snapshot("1", "deep", { devices: [sw, known], explicitLinks: [uplink("switch", "known", { id: "link:fdb", label: "fdb" })] });
  const exported = ["one", "two"].map((id) => ({ ...device(id, null, 20), source: "controller-export" }));
  for (const order of [exported, exported.toReversed()]) {
    const state = composeCurrentSnapshot([deep, withUnresolved(snapshot("2", "passive", { devices: [sw, ...order] }))]);
    assert.deepEqual(state.devices.map(({ id, name }) => [id, name ?? null]).sort(), [["device:known", "Known"], ["device:one", null], ["device:switch", null], ["device:two", null]]);
    assert.deepEqual(state.explicitLinks.map(({ target }) => target), ["device:known"]);
  }
  // One newer device has the addresses of two earlier ones.
  const pair = ["one", "two"].map((name, index) => ({ ...device(name, 21 + index, 20 + index), name }));
  const three = [...pair, { ...device("three", null, 22), name: "three" }];
  for (const order of [three, three.toReversed()]) {
    const before = snapshot("1", "deep", { devices: [sw, ...order], explicitLinks: three.map(({ name }) => uplink("switch", name, { id: `link:${name}`, label: name })) });
    const state = composeCurrentSnapshot([before, withUnresolved(snapshot("2", "passive", { devices: [sw, { ...device("both", null, 20, 21, 22), source: "controller-export" }] }))]);
    assert.deepEqual(state.explicitLinks.map(({ target }) => target), ["device:one", "device:two", "device:three"]);
    assert.equal(state.devices.find(({ id }) => id === "device:both").name ?? null, null);
  }
  // Each of the two earlier devices shares an address with one that the other one can be too.
  for (const order of [pair, pair.toReversed()]) {
    const now = [{ ...device("wide", null, 20, 21), source: "controller-export" }, { ...device("narrow", null, 20), source: "controller-export" }];
    const state = composeCurrentSnapshot([snapshot("1", "deep", { devices: [sw, ...order] }), withUnresolved(snapshot("2", "passive", { devices: [sw, ...now] }))]);
    assert.deepEqual(state.devices.map(({ id, name }) => [id, name ?? null]).sort(), [["device:narrow", null], ["device:one", "one"], ["device:switch", null], ["device:wide", "two"]]);
  }
  // Only one device has the address now.
  const single = composeCurrentSnapshot([deep, withUnresolved(snapshot("2", "passive", { devices: [sw, exported[0]] }))]);
  assert.deepEqual(single.devices.map(({ id, name }) => [id, name ?? null]), [["device:switch", null], ["device:one", "Known"]]);
  // Another device also had one of its addresses.
  const shared = composeCurrentSnapshot([{ ...deep, devices: [sw, { ...known, addresses: [...known.addresses, "192.168.50.21"] }, device("second", 22, 20)] }, withUnresolved(snapshot("2", "passive", { devices: [sw, exported[0]] }))]);
  assert.deepEqual(shared.devices.map(({ id, name }) => [id, name ?? null]).sort(), [["device:known", "Known"], ["device:one", null], ["device:second", null], ["device:switch", null]]);
  // A device that only an export contained, and that is gone, does not count.
  const withGone = { ...deep, devices: [...deep.devices, { ...device("gone", 22, 20), source: "controller-export" }] };
  assert.deepEqual(composeCurrentSnapshot([withGone, withUnresolved(snapshot("2", "passive", { devices: [sw, exported[0]] }))]).devices.map(({ id }) => id), ["device:switch", "device:one"]);
});

test("[INV-04] a device that gets another id in the current state never gets the id of a different device", () => {
  const current = composeCurrentSnapshot([
    snapshot("1", "deep", { devices: [device("ap", 20, 20)] }),
    snapshot("2", "passive", { devices: [device("ap", 30, 30), { ...device("x", 40, 40), id: "device:mac:02:00:00:00:00:20" }] }),
  ]);
  assert.equal(new Set(current.devices.map((item) => item.id)).size, 3);
  assert.equal(buildInventory(current).interfaces.length, 3);
});

test("[INV-04, EXT-06] devices of two exports with the same id stay separate between scans", () => {
  const from = (file, item) => ({ ...item, source: "controller-export", evidenceIds: [`evidence:${file}`] });
  const evidence = ["a", "b"].map((file) => ({ id: `evidence:${file}`, type: "controller-export", source: `/exports/${file}.json` }));
  const summary = (earlier, later) => composeCurrentSnapshot([snapshot("1", "deep", { devices: [earlier], evidence }), snapshot("2", "passive", { devices: [later], evidence })])
    .devices.map((item) => [item.id, item.addresses.length]);

  assert.deepEqual(summary(from("b", device("1", null, 50)), from("a", device("1", null, 40))), [["device:1", 1], ["device:ip:192.168.50.50", 1]]);
  // One file means one device, which can get another address.
  assert.deepEqual(summary(from("a", device("1", null, 50)), from("a", device("1", null, 40))), [["device:1", 2]]);
  assert.deepEqual(summary(from("b", device("1", null, 40, 50)), from("a", device("1", null, 40))), [["device:1", 2]]);
  // A device that local collection found has no export file.
  assert.deepEqual(summary(device("1", null, 50), from("a", device("1", null, 40))), [["device:1", 2]]);
});

test("[INV-04] the order of the devices in an earlier scan does not change which of them are combined", () => {
  const earlier = [device("x", 20, 20), device("y", null, 20)];
  for (const devices of [earlier, earlier.toReversed()]) {
    const current = composeCurrentSnapshot([snapshot("1", "deep", { devices }), snapshot("2", "passive", { devices: [device("x", 20)] })]);
    assert.deepEqual(current.devices.map((item) => item.id), ["device:x", "device:y"]);
  }
});

test("[INV-04] a device keeps the role and sources that only an earlier scan found", () => {
  const current = (earlier, later) => {
    const { devices } = composeCurrentSnapshot([snapshot("1", "deep", { devices: [{ ...device("x", 20, 20), source: "neighbor-cache", ...earlier }] }), snapshot("2", "passive", { devices: [{ ...device("x", 20, 20), ...later }] })]);
    return [devices[0].role, devices[0].sourceKinds];
  };
  assert.deepEqual(current({ role: "switch", sourceKinds: ["snmpv3"] }, { role: "host", source: "controller-export", sourceKinds: ["dhcp"] }), ["switch", ["controller-export", "dhcp", "neighbor-cache", "snmpv3"]]);
  assert.deepEqual(current({ role: "switch" }, {}), ["switch", ["neighbor-cache"]]);
  assert.deepEqual(current({ role: "switch" }, { role: "gateway" }), ["gateway", ["neighbor-cache"]]);
  assert.deepEqual(current({ role: "host" }, { role: "gateway" }), ["gateway", ["neighbor-cache"]]);
});

test("[INV-04] scans with the same id are combined like other scans, and the newest one stays the base", () => {
  const deep = snapshot("1", "deep", { evidence: [{ id: "evidence:snmp", type: "snmp-topology" }], devices: [device("switch", 10, 10), { ...device("ap", 11, 11), name: "old" }], explicitLinks: [uplink("switch", "ap", { id: "link:lldp", label: "x" })] });
  const passive = snapshot("1", "passive", { devices: [{ ...device("ap", 11, 11), name: "new" }] });
  assert.deepEqual(linkSummary([deep, passive]), [["x", "device:switch", "device:ap"]]);
  assert.deepEqual(composeCurrentSnapshot([deep, passive]).evidence.map((record) => record.id), ["evidence:snmp", "evidence:1"]);
  assert.deepEqual(composeCurrentSnapshot([deep, passive]).devices.map((item) => [item.id, item.name ?? null]), [["device:ap", "new"], ["device:switch", null]]);
});

test("[INV-04, EXT-06] a local refresh does not combine devices that the last passive scan kept separate", () => {
  const passive = snapshot("1", "passive", {
    devices: [device("switch", 10, 10), device("stack-1", null, 20), device("stack-2", null, 20), device("ap", 21, 20)],
    explicitLinks: ["stack-1", "stack-2", "ap"].map((name) => uplink("switch", name, { id: `link:${name}`, label: name })),
  });
  const local = snapshot("2", "local", { devices: [device("self", "01", 1)] });
  assert.equal(linkSummary([passive]).length, 3);
  assert.deepEqual(linkSummary([passive, local]), linkSummary([passive]));
});

test("[INV-04] stored MAC addresses are compared by value, and one that means unknown is ignored", () => {
  const ids = (...macs) => composeCurrentSnapshot(macs.map((mac, index) => snapshot(`${index}`, index ? "passive" : "deep", { devices: [{ ...device(`d${index}`, null, 10 + index), mac }] })))
    .devices.map((item) => item.id);
  assert.deepEqual(ids("02-00-00-00-00-AA", "02:00:00:00:00:aa"), ["device:d1"]);
  assert.deepEqual(ids("00:00:00:00:00:00", "00:00:00:00:00:00"), ["device:d1", "device:d0"]);
  // The same applies when an unresolved link needs a device of a scan that the current state does not contain.
  const target = (before, now) => linkSummary([
    snapshot("1", "passive", { devices: [{ ...device("old", null, 11), mac: before }] }),
    withUnresolved(snapshot("2", "passive", { devices: [device("switch", 10, 10), { ...device("now", null, 12), mac: now }] }), [uplink("switch", "old", { label: "x" })]),
  ]).map((link) => link[2]);
  assert.deepEqual(target("02-00-00-00-00-AA", "02:00:00:00:00:aa"), ["device:now"]);
  assert.deepEqual(target("00:00:00:00:00:00", "00:00:00:00:00:00"), []);
});

test("[INV-04, EXT-07] a warning about a controller export disappears when the next scan can read it", () => {
  const deep = snapshot("1", "deep", { warnings: ["Controller export /exports/a.json: ENOENT", "SNMP failed", 5] });
  const passive = snapshot("2", "passive", { warnings: ["Controller export /exports/b.json: ENOENT"] });
  assert.deepEqual(composeCurrentSnapshot([deep, withUnresolved(passive)]).warnings, ["SNMP failed", 5, "Controller export /exports/b.json: ENOENT"]);
  // Scans of earlier releases did not contain all exports.
  assert.equal(composeCurrentSnapshot([deep, passive]).warnings.length, 4);
});

test("[INV-04] an IP address that moved belongs to the device that the newest scan found at it", () => {
  const current = composeCurrentSnapshot([
    snapshot("1", "deep", { devices: [device("phone", 20, 20, 25)] }),
    snapshot("2", "passive", { devices: [device("phone", 20, 21), device("laptop", 30, 20)] }),
  ]);
  const owners = buildInventory(current).ipAssignments.map((item) => [item.address, item.deviceId]);
  assert.deepEqual(owners.sort(), [["192.168.50.20", "device:laptop"], ["192.168.50.21", "device:phone"], ["192.168.50.25", "device:phone"]]);
});

test("[INV-04] a device without a MAC address in the newest scan is not split by its earlier address", () => {
  const scan = { method: "icmp-echo", cidr: "192.168.50.0/24", responsiveCount: 1 };
  const current = composeCurrentSnapshot([
    snapshot("1", "deep", { devices: [device("older", 20, 20)] }),
    snapshot("2", "standard", { devices: [device("newer", 20, 21)], scan }),
    snapshot("3", "passive", { devices: [device("printer", null, 21)] }),
  ]);
  assert.deepEqual(current.devices.map((item) => item.id), ["device:printer"]);
  // Only an IP address connects the two, so links do not follow.
  const linked = snapshot("1", "deep", { devices: [device("switch", 10, 10), device("older", 20, 20)], explicitLinks: [uplink("switch", "older", { id: "link:lldp", label: "x" })] });
  assert.deepEqual(linkSummary([linked, snapshot("2", "standard", { devices: [device("newer", 20, 21)], scan }), snapshot("3", "passive", { devices: [device("printer", null, 21)] })]), []);
});

test("[INV-04, EXT-06] parallel links with their own ids stay when a passive scan finds only one of them", () => {
  const links = [uplink("exported", "switch", { id: "link:port-8", label: "8" }), uplink("local", "switch", { id: "link:port-9", label: "9" })];
  const deep = exported("1", "deep", "1111111111111111", [device("switch", 10, 10), device("local", 11, 11)], links);
  deep.explicitLinks[0].source = "device:local";
  const passive = withUnresolved(exported("2", "passive", "1111111111111111", [device("switch", 10, 10), device("exported", 11, 11)], links, links.slice(0, 1)), links.slice(1));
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
  // Only devices of exports disappear when a scan of the current release does not find them.
  assert.deepEqual(composeCurrentSnapshot([earlier, withUnresolved(passive)]).devices.map((item) => item.id), ["device:laptop", "device:phone"]);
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
  // The same with links that an export shows. One that it does not contain any more is gone, unlike one from SNMP.
  const evidence = [{ id: "evidence:a", type: "controller-export", source: FILE }], shown = { evidenceIds: ["evidence:a"] };
  const withEvidence = (scan) => ({ ...scan, evidence, unresolvedLinks: [], exportedIds: [], explicitLinks: scan.explicitLinks.map((link) => ({ ...link, ...shown })) });
  const before = withEvidence({ ...deep, explicitLinks: [...deep.explicitLinks, uplink("switch", "camera", { id: "link:removed", label: "removed" })] });
  before.explicitLinks.push(uplink("switch", "ap", { id: "link:fdb", label: "fdb" }));
  assert.deepEqual(linkSummary([before, withEvidence(passive)]), [["new", "device:camera", "device:ap"], ["fdb", "device:switch", "device:ap"]]);
});

test("[INV-04, EXT-14] export evidence without an id does not hide links from SNMP", () => {
  const devices = [device("switch", 10, 10), device("ap", 11, 11)], evidence = [{ type: "controller-export", source: FILE }];
  const deep = snapshot("1", "deep", { devices, evidence, explicitLinks: [uplink("switch", "ap", { id: "link:fdb", label: "fdb" })] });
  assert.deepEqual(linkSummary([deep, withUnresolved(snapshot("2", "passive", { devices }))]), [["fdb", "device:switch", "device:ap"]]);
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
  // The target can be hidden, for example by an interface policy.
  const hidden = buildInventory({ ...raw, devices: raw.devices.filter((item) => item.id !== "device:ap") }, { devices: {}, merges: [{ sourceIds: ["device:ap", "device:ap-copy"], targetId: "device:ap" }], splits: [], audit: [] });
  assert.deepEqual(hidden.links.map((link) => [link.id, link.source, link.target]), [["link:moved", "device:switch", "device:ap"], ["link:moved-source", "device:ap", "device:camera"], ["link:other", "device:switch", "device:camera"]]);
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
