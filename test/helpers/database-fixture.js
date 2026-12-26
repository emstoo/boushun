import { collectDemo } from "../../src/collectors/demo.js";

// JSON has no infinity, but JSON.parse turns a number that is too large into one.
const HUGE_NUMBER = "huge-number-placeholder";
// The unpaired surrogate also stands for text that is neither a date nor a number.
// An object without a usable toString() fails in every text conversion.
const DAMAGED_VALUES = [undefined, null, 5, "\ud800", { toString: null }, [null], HUGE_NUMBER];

/** A snapshot in which every field that a reader uses has a value. */
export function completeSnapshot(id, minute) {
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
    explicitLinks: [{ ...demo.explicitLinks[0], target: self.id, addresses: self.addresses }],
    unresolvedLinks: [{ ...demo.explicitLinks[0], id: "link:unresolved", target: "device:unknown" }],
    scan: { ...demo.scan, method: "icmp-echo", probes: demo.scan.probes.slice(0, 1) },
    tcpServices: { ...demo.tcpServices, preset: "lan-common", customPorts: "", endpoints: demo.tcpServices.endpoints.slice(0, 1) },
    udpServices: { ...demo.udpServices, preset: "safe-common", customPorts: "", endpoints: demo.udpServices.endpoints.slice(0, 1), uncertainEndpoints: demo.udpServices.uncertainEndpoints.slice(0, 1) },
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

export function completeOverrides() {
  const at = "2026-01-01T00:00:00.000Z";
  const merge = { id: "merge:1", sourceIds: ["device:router", "device:hidden"], targetId: "device:router", name: "gateway", role: "gateway" };
  const split = { id: "split:1", sourceId: "device:router", targetId: "device:manual:second", addresses: ["192.168.50.7"], name: "second", role: "host" };
  const selfSplit = { ...split, id: "split:2", sourceId: "device:self", targetId: "device:manual:self", addresses: ["192.168.50.50"] };
  return {
    devices: { "device:self": { name: "probe", role: "scanner", tags: ["local"] } },
    merges: [merge],
    splits: [split, selfSplit],
    audit: [
      { id: "audit:1", at, actor: "local-user", action: "device.recommended-split", details: { splits: [split] } },
      { id: "audit:2", at, actor: "local-user", action: "device.merge", details: merge },
    ],
  };
}

export function completeDatabase(snapshots) {
  const at = "2026-01-01T00:00:00.000Z";
  const schedule = { id: "schedule:1", protocol: "tcp", enabled: false, cidr: "192.168.50.0/24", preset: "lan-common", customPorts: "", intervalMinutes: 60, createdAt: at, updatedAt: at, nextRunAt: at, lastRunAt: at, lastStatus: "failed", lastError: "synthetic" };
  return {
    version: 2,
    snapshots,
    layout: { "logical:device:router": { x: 10, y: 20 } },
    overrides: completeOverrides(),
    settings: { interfaces: { docker0: { map: true, identity: true, scan: true } }, serviceSchedules: [schedule] },
    notifications: [{ id: "notification:1", type: "new-port", fingerprint: "synthetic", scheduleId: schedule.id, snapshotId: null, observedAt: at, protocol: "tcp", address: "192.168.50.1", port: 443, service: "https", readAt: null }],
  };
}

/** Lists one change per field and unexpected value. */
export function damageTo(original) {
  return pathsIn(original).flatMap((keys) => DAMAGED_VALUES
    .filter((value) => value !== undefined || typeof keys.at(-1) !== "number")
    .map((value) => ({ keys, value, label: `${keys.join(".")} = ${JSON.stringify(value)}` })));
}

export function applyDamage(original, changes) {
  // structuredClone() would keep records that share one object linked.
  const damaged = JSON.parse(JSON.stringify(original));
  for (const { keys, value } of changes) {
    const owner = keys.slice(0, -1).reduce((current, key) => current[key], damaged);
    owner[keys.at(-1)] = value;
  }
  return damaged;
}

export function post(url, body) {
  const text = JSON.stringify(body).replaceAll(`"${HUGE_NUMBER}"`, "1e999");
  return fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: text });
}

// The first element stands for its array; the elements share one shape.
function pathsIn(value, prefix = []) {
  if (value === null || typeof value !== "object") return [];
  const keys = Array.isArray(value) ? (value.length ? [0] : []) : Object.keys(value);
  return keys.flatMap((key) => [[...prefix, key], ...pathsIn(value[key], [...prefix, key])]);
}
