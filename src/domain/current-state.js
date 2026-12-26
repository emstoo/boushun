import { exportRecords, idText, readExports, sameEndpoints } from "./controller-links.js";
import { deviceByAddress, sharesAddress } from "./device-match.js";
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

  // Newer scans come first, so that they decide which device an address belongs to.
  const newestFirst = [icmp, deep, ...respondingSnapshots].filter(Boolean).sort((left, right) => history.indexOf(right) - history.indexOf(left));
  const { devices, macs } = mergeDevices(stampedDevices(base), uniqueSnapshots([facts, ...newestFirst]).flatMap(stampedDevices));
  const discovery = {
    ...(base.discovery ?? {}),
    dhcp: facts?.discovery?.dhcp ?? [],
    mdns: deep?.discovery?.mdns ?? [],
    ssdp: deep?.discovery?.ssdp ?? [],
  };
  const sources = composeSources({ base, facts, icmp, deep, tcp, udp });
  const evidence = uniqueById(selected.flatMap((snapshot) => snapshot.evidence ?? []));
  const explicitLinks = composeLinks(history, facts, deep, (device) => currentDeviceId(devices, macs, device));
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
 * Combines the links of the newest facts and the last deep scan. Both scans read
 * the controller exports, so the last successful read of a file since the deep
 * scan decides which links the file still contains. The deep scan only adds
 * links from SNMP and links whose devices the later scans did not find.
 */
function composeLinks(history, facts, deep, currentDevice) {
  const lastSnapshots = new Map();
  for (const snapshot of deep ? history.slice(history.indexOf(deep)) : [facts]) {
    for (const record of exportRecords(snapshot)) lastSnapshots.set(record.source, snapshot);
  }
  const reads = new Map([...new Set([facts, deep, ...lastSnapshots.values()])].map((snapshot) => [snapshot, readExports(snapshot)]));
  const { exports: deepExports, fileOf, currentId } = reads.get(deep);
  const isCurrent = (link) => {
    const file = fileOf(link);
    const snapshot = lastSnapshots.get(file);
    if (!snapshot || snapshot === deep) return true;
    const { devices, links } = reads.get(snapshot).exports.get(file);
    const latest = links.get(idText(currentId(link)));
    return latest !== undefined && sameEndpoints(latest, deepExports.get(file)?.links.get(idText(currentId(link))))
      && [latest.source, latest.target].every((id) => !isRejected(snapshot, devices, id));
  };
  const linksOf = (snapshot, isWanted) => currentLinks(snapshot, reads.get(snapshot), currentDevice, isWanted);
  const links = [
    ...linksOf(facts),
    ...[...new Set(lastSnapshots.values())].filter((snapshot) => snapshot !== facts && snapshot !== deep)
      .flatMap((snapshot) => linksOf(snapshot, (link, file) => lastSnapshots.get(file) === snapshot)),
    ...(deep && deep !== facts ? linksOf(deep, isCurrent) : []),
  ];
  const ids = new Set();
  return links.filter((link) => !ids.has(link.id) && ids.add(link.id));
}

/** Returns whether a scan found the address of an exported device but could not tell which local device it is. */
function isRejected(snapshot, devices, id) {
  const devicesWithId = devices.filter((device) => idText(device.id) === idText(id));
  return devicesWithId.some((device) => !device.mac && Array.isArray(device.addresses)
    && snapshot.devices?.some((item) => sharesAddress(item, device))
    && !snapshot.devices.some((item) => item.id === idText(id)) && !deviceByAddress(snapshot.devices, device));
}

/** Returns the wanted links of a snapshot with their current ids and those of their devices. */
function currentLinks(snapshot, { currentId, fileOf }, currentDevice, isWanted = () => true) {
  if (!snapshot?.explicitLinks?.length) return [];
  const deviceIds = new Map();
  for (const device of snapshot.devices ?? []) {
    const id = currentDevice(device);
    // Releases up to v0.2.1 could store different devices with the same id.
    deviceIds.set(device.id, !deviceIds.has(device.id) || deviceIds.get(device.id) === id ? id : null);
  }
  return uniqueById(snapshot.explicitLinks.filter((link) => isWanted(link, fileOf(link))).flatMap((link) => {
    const [source, target] = [link.source, link.target].map((id) => deviceIds.has(id) ? deviceIds.get(id) : id);
    if (source === null || target === null) return [];
    // Two devices of the snapshot can be one device now.
    if (source === target && link.source !== link.target) return [];
    return [{ ...link, id: currentId(link), source, target }];
  }));
}

/**
 * Returns null if the current state has no device that is certainly the given
 * one. An IP address does not show this, because it can have moved since then.
 */
function currentDeviceId(devices, macs, device) {
  const sameId = devices.find((item) => item.id === device.id);
  if (sameId && (sameId.id === "device:self" || !haveDifferentMacs({ mac: macs.get(sameId.id) }, device))) return sameId.id;
  return (device.mac ? devices.find((item) => item.mac === device.mac)?.id : null) ?? null;
}

/**
 * Combines devices of several scans. `macs` contains the MAC address of each
 * device, or the one that a device without a MAC address was combined with, so
 * that it does not connect devices whose MAC addresses differ.
 */
function mergeDevices(baseDevices, enrichmentDevices) {
  const devices = baseDevices.map(cloneDevice);
  const macs = new Map(devices.map((device) => [device.id, device.mac]));
  for (const candidate of enrichmentDevices) {
    // Local configuration belongs exclusively to the latest snapshot.
    if (candidate.id === "device:self") continue;
    const current = findMatchingDevice(devices, macs, candidate);
    if (current?.id === "device:self") continue;
    if (!current) {
      const id = devices.some((device) => device.id === candidate.id) ? `device:mac:${candidate.mac}` : candidate.id;
      devices.push({ ...cloneDevice(candidate), id });
      macs.set(id, candidate.mac);
      continue;
    }
    macs.set(current.id, macs.get(current.id) ?? candidate.mac);
    current.addresses = unique([...(current.addresses ?? []), ...(candidate.addresses ?? [])]);
    current.evidenceIds = unique([...(current.evidenceIds ?? []), ...(candidate.evidenceIds ?? [])]);
    current.sourceKinds = unique([current.source, ...(current.sourceKinds ?? []), candidate.source, ...(candidate.sourceKinds ?? [])].filter(Boolean));
    for (const field of ["name", "manufacturer", "model", "os"]) current[field] ||= candidate[field] ?? null;
    if ((current.role ?? "host") === "host" && candidate.role && candidate.role !== "host") current.role = candidate.role;
    if (confidenceRank(candidate.identityConfidence) > confidenceRank(current.identityConfidence)) {
      current.identityConfidence = candidate.identityConfidence;
    }
  }
  return { devices, macs };
}

function findMatchingDevice(devices, macs, candidate) {
  const isPossible = (device) => !haveDifferentMacs({ mac: macs.get(device.id) }, candidate);
  return devices.find((device) => device.id === candidate.id && isPossible(device))
    ?? (candidate.mac ? devices.find((device) => device.mac === candidate.mac) : null)
    ?? devices.find((device) => sharesAddress(device, candidate) && isPossible(device));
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
