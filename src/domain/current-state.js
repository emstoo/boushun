import { haveDifferentMacs } from "./mac.js";
import { observationChecks, currentResponses } from "./observation.js";

const BASE_SOURCE_IDS = new Set([
  "local-network",
  "dns-config",
  "dhcp-leases",
  "kubernetes",
  "controller-exports",
  "oui-database",
]);

/**
 * Builds the current read model from append-only scan snapshots.
 *
 * A scan snapshot is an observation made by one workflow, not a replacement for
 * every other workflow. The newest passive facts form the base while source-owned
 * datasets (ICMP, discovery, SNMP, TCP and UDP) retain their latest observation.
 * No stored snapshot is mutated, so existing v1/v2 state files need no rewrite.
 */
export function composeCurrentSnapshot(snapshots = []) {
  const history = snapshots.filter(Boolean);
  const base = history.at(-1);
  if (!base) return null;

  const icmp = findLatest(history, (snapshot) => snapshot.scan?.method === "icmp-echo");
  const deep = findLatest(history, (snapshot) => snapshot.profile === "deep"
    || snapshot.sources?.some((source) => ["mdns", "ssdp", "snmpv3"].includes(source.id) && source.status !== "not-run"));
  const tcp = findLatest(history, (snapshot) => snapshot.tcpServices?.method === "tcp-connect");
  const udp = findLatest(history, (snapshot) => snapshot.udpServices?.method === "udp-probe");
  const facts = base.profile === "local" ? findLatest(history, (snapshot) => snapshot.profile !== "local") : base;
  const checks = history.flatMap(observationChecks);
  const responses = currentResponses(checks);
  const responseSnapshotIds = new Set(responses.map((response) => response.snapshotId));
  const respondingSnapshots = history.filter((snapshot) => responseSnapshotIds.has(snapshot.id));
  const nodeSource = findLatest(history, (snapshot) => snapshot.kubernetes && snapshot.kubernetes.available !== false && snapshot.kubernetes.nodeStatus !== "unavailable");
  const serviceSource = findLatest(history, (snapshot) => snapshot.kubernetes && snapshot.kubernetes.available !== false && snapshot.kubernetes.serviceStatus !== "unavailable");
  const selectedIds = new Set([base, facts, icmp, deep, tcp, udp, nodeSource, serviceSource, ...respondingSnapshots].filter(Boolean).map((snapshot) => snapshot.id));
  const selected = uniqueSnapshots(history.filter((snapshot) => selectedIds.has(snapshot.id)));

  const devices = mergeDevices(stampedDevices(base), uniqueSnapshots([facts, icmp, deep, ...respondingSnapshots]).flatMap(stampedDevices));
  const discovery = {
    ...(base.discovery ?? {}),
    dhcp: facts?.discovery?.dhcp ?? [],
    mdns: deep?.discovery?.mdns ?? [],
    ssdp: deep?.discovery?.ssdp ?? [],
  };
  const sources = composeSources({ base, facts, icmp, deep, tcp, udp });
  const evidence = uniqueById(selected.flatMap((snapshot) => snapshot.evidence ?? []));
  const explicitLinks = composeLinks(devices, facts, deep);
  const warnings = [...new Set(selected.flatMap((snapshot) => snapshot.warnings ?? []))];

  return {
    ...base,
    profile: "current",
    sourceProfile: base.profile,
    devices,
    resolver: facts?.resolver ?? [],
    kubernetes: nodeSource || serviceSource ? {
      ...(base.kubernetes ?? facts?.kubernetes),
      nodes: nodeSource?.kubernetes.nodes ?? [],
      services: serviceSource?.kubernetes.services ?? [],
      nodeRetrievedAt: nodeSource?.kubernetes.retrievedAt ?? nodeSource?.observedAt ?? null,
      serviceRetrievedAt: serviceSource?.kubernetes.retrievedAt ?? serviceSource?.observedAt ?? null,
    } : null,
    controller: base.controller ?? facts?.controller ?? null,
    observationChecks: checks,
    discovery,
    scan: icmp?.scan ?? null,
    snmp: deep?.snmp ?? null,
    tcpServices: composeServiceResults(history, tcp, "tcpServices", "tcp-connect", responses),
    udpServices: composeServiceResults(history, udp, "udpServices", "udp-probe", responses),
    evidence,
    explicitLinks,
    warnings,
    sources,
    summary: composeSummary(base.summary, icmp, tcp, udp),
    composition: {
      latestSnapshotId: base.id,
      sourceProfile: base.profile,
      sources: Object.fromEntries(Object.entries({
        base,
        icmp,
        discovery: deep,
        snmpv3: deep,
        "tcp-services": tcp,
        "udp-services": udp,
      }).filter(([, snapshot]) => snapshot).map(([id, snapshot]) => [id, {
        snapshotId: snapshot.id,
        observedAt: snapshot.observedAt,
      }])),
    },
  };
}

function composeServiceResults(history, latest, field, method, responses) {
  if (!latest) return null;
  const snapshots = new Map(history.map((snapshot) => [snapshot.id, snapshot]));
  const endpoints = responses.filter((response) => response.method === method).flatMap((response) => {
    const owner = snapshots.get(response.snapshotId);
    const result = owner?.[field];
    const endpoint = result?.endpoints?.find((item) => item.address === response.address && item.port === response.port);
    return endpoint ? [{ ...endpoint, observedAt: response.respondedAt, snapshotId: owner.id,
      coverage: { cidr: result.cidr, ports: result.ports ?? [], observedAt: owner.observedAt } }] : [];
  });
  return { ...latest[field], endpoints };
}

function composeSources(owners) {
  const result = new Map();
  addSources(result, owners.facts, (id) => BASE_SOURCE_IDS.has(id) && id !== "local-network");
  addSources(result, owners.base, (id) => BASE_SOURCE_IDS.has(id));
  addSources(result, owners.icmp, (id) => id === "icmp");
  addSources(result, owners.deep, (id) => ["mdns", "ssdp", "snmpv3"].includes(id));
  addSources(result, owners.tcp, (id) => id === "tcp-services");
  addSources(result, owners.udp, (id) => id === "udp-services");
  return [...result.values()];
}

function addSources(target, snapshot, accepts) {
  for (const source of snapshot?.sources ?? []) {
    if (!accepts(source.id)) continue;
    target.set(source.id, { ...source, observedAt: source.observedAt ?? snapshot.observedAt, snapshotId: snapshot.id });
  }
}

function composeSummary(summary, icmp, tcp, udp) {
  return {
    ...(summary ?? {}),
    ...(icmp?.scan ? { responsiveCount: icmp.scan.responsiveCount } : {}),
    ...(tcp?.tcpServices ? {
      tcpServiceCount: tcp.tcpServices.openCount,
      tcpServiceHostCount: tcp.tcpServices.openHostCount,
    } : {}),
    ...(udp?.udpServices ? {
      udpServiceCount: udp.udpServices.openCount,
      udpServiceHostCount: udp.udpServices.openHostCount,
      udpServiceUncertainCount: udp.udpServices.uncertainCount,
    } : {}),
  };
}

/**
 * Adds the links of the last deep scan to those of the newest facts. Both scans
 * read the controller exports, so a link that the facts contain again is taken
 * from there. Other links stay, because a passive scan reads no SNMP data and
 * can miss an endpoint.
 */
function composeLinks(devices, facts, deep) {
  const links = currentLinks(devices, facts);
  if (!deep || deep === facts) return links;
  const ids = new Set(links.map((link) => link.id));
  const connections = new Set(exportedConnections(facts, links).filter(Boolean));
  const deepLinks = currentLinks(devices, deep);
  const deepConnections = exportedConnections(deep, deepLinks);
  return [...links, ...deepLinks.filter((link, index) => !ids.has(link.id) && !connections.has(deepConnections[index]))];
}

/** Returns the links of a snapshot with the ids that its devices have in the current state. */
function currentLinks(devices, snapshot) {
  if (!snapshot?.explicitLinks?.length) return [];
  const currentIds = new Map((snapshot.devices ?? []).map((device) => {
    const current = findMatchingDevice(devices, device);
    // The address can belong to another device since the snapshot.
    const moved = !current || (current.id !== device.id && haveDifferentMacs(current, device));
    return [device.id, moved ? device.id : current.id];
  }));
  return uniqueById(snapshot.explicitLinks).flatMap((link) => {
    const source = currentIds.get(link.source) ?? link.source;
    const target = currentIds.get(link.target) ?? link.target;
    return source === target && link.source !== link.target ? [] : [{ ...link, source, target }];
  });
}

/**
 * Identifies what each controller link connects. The result is null for other links.
 * Links without an id got a new one with every changed export in v0.2.1 and
 * earlier, so stored links cannot be compared by id alone.
 */
function exportedConnections(snapshot, links) {
  const files = new Map((snapshot.evidence ?? []).filter((item) => item.type === "controller-export").map((item) => [item.id, item.source]));
  return links.map((link) => {
    const evidenceId = link.evidenceIds?.find((id) => files.has(id));
    return evidenceId === undefined ? null : JSON.stringify([files.get(evidenceId), link.source, link.target, link.layer, link.relation]);
  });
}

function mergeDevices(baseDevices, enrichmentDevices) {
  const devices = baseDevices.map(cloneDevice);
  for (const candidate of enrichmentDevices) {
    // Local configuration belongs exclusively to the latest snapshot.
    if (candidate.id === "device:self") continue;
    const current = findMatchingDevice(devices, candidate);
    if (current?.id === "device:self") continue;
    if (!current) {
      devices.push(cloneDevice(candidate));
      continue;
    }
    current.addresses = unique([...(current.addresses ?? []), ...(candidate.addresses ?? [])]);
    current.evidenceIds = unique([...(current.evidenceIds ?? []), ...(candidate.evidenceIds ?? [])]);
    current.sourceKinds = unique([current.source, ...(current.sourceKinds ?? []), candidate.source, ...(candidate.sourceKinds ?? [])].filter(Boolean));
    for (const field of ["name", "manufacturer", "model", "os"]) current[field] ||= candidate[field] ?? null;
    if ((current.role ?? "host") === "host" && candidate.role && candidate.role !== "host") current.role = candidate.role;
    if (confidenceRank(candidate.identityConfidence) > confidenceRank(current.identityConfidence)) {
      current.identityConfidence = candidate.identityConfidence;
    }
  }
  return devices;
}

function findMatchingDevice(devices, candidate) {
  const addresses = new Set(candidate.addresses ?? []);
  return devices.find((device) => device.id === candidate.id)
    ?? (candidate.mac ? devices.find((device) => device.mac === candidate.mac) : null)
    ?? devices.find((device) => (device.addresses ?? []).some((address) => addresses.has(address)));
}

function cloneDevice(device) {
  return {
    ...device,
    addresses: [...(device.addresses ?? [])],
    evidenceIds: [...(device.evidenceIds ?? [])],
    sourceKinds: [...(device.sourceKinds ?? [])],
  };
}

function stampedDevices(snapshot) {
  return (snapshot.devices ?? []).map((device) => ({ ...device, retrievedAt: snapshot.observedAt }));
}

function confidenceRank(value) {
  return ({ weak: 0, inferred: 1, strong: 2, verified: 3 })[value] ?? 0;
}

function findLatest(snapshots, predicate) {
  return [...snapshots].reverse().find(predicate) ?? null;
}

function uniqueSnapshots(snapshots) {
  return [...new Map(snapshots.filter(Boolean).map((snapshot) => [snapshot.id, snapshot])).values()];
}

function uniqueById(items) {
  return [...new Map(items.map((item) => [item.id, item])).values()];
}

function unique(values) {
  return [...new Set(values)];
}
