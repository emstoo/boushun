import path from "node:path";
import { assertSafeScanCIDR, parseCIDR } from "../domain/ipv4.js";
import { areOtherFiles, deviceIdInFile, exportLookup, linkIdInFile } from "../domain/controller-exports.js";
import { deviceByAddress, isOtherDevice, ownDeviceId, sharesAddress, unusedDeviceId } from "../domain/device-match.js";
import { haveDifferentMacs, isUnknownMac, normalizeEui64, normalizeMac } from "../domain/mac.js";
import { collectLinux } from "./linux.js";
import { collectKubernetes } from "./kubernetes.js";
import { collectDiscovery } from "./discovery.js";
import { collectSnmp, readSnmpTargets } from "./snmp.js";
import { collectControllerSnapshots } from "./controller.js";
import { loadOuiDatabase, organizationForMac } from "../enrichment/oui.js";

export async function collectNetwork(options = {}) {
  const onProgress = options.onProgress ?? (() => {});
  const kubernetesCollector = options.kubernetesCollector ?? collectKubernetes;
  const controllerCollector = options.controllerCollector ?? collectControllerSnapshots;
  const discoveryCollector = options.discoveryCollector ?? collectDiscovery;
  const snmpCollector = options.snmpCollector ?? collectSnmp;
  const snapshot = await collectLinux({ ...options, onProgress });
  throwIfAborted(options.signal);
  snapshot.scanCandidates = allowedCandidates(snapshot.scanCandidates, options.allowedCIDRs ?? []);
  if (options.profile === "local") {
    snapshot.sources = snapshot.sources.filter((source) => source.id === "local-network");
    return snapshot;
  }

  onProgress({ phase: "identification", completed: 0, total: 2, message: "Matching Kubernetes and OUI data" });
  const kubernetes = await kubernetesCollector({
    observedAt: snapshot.observedAt,
    signal: options.signal,
    api: options.kubernetesApi,
    kubeConfig: options.kubeConfig,
  });
  snapshot.kubernetes = {
    available: kubernetes.available,
    nodeStatus: kubernetes.nodeStatus,
    serviceStatus: kubernetes.serviceStatus,
    retrievedAt: new Date().toISOString(),
    nodes: kubernetes.nodes,
    services: kubernetes.services,
  };
  snapshot.evidence.push(...kubernetes.evidence);
  snapshot.warnings.push(...kubernetes.warnings);
  snapshot.sources.push(kubernetes.source);

  const controllerPaths = options.controllerSnapshotPaths ?? splitPaths(process.env.BOUSHUN_CONTROLLER_SNAPSHOT_PATHS);
  const controller = await controllerCollector(controllerPaths, snapshot.observedAt, options.previousExports);
  applyController(snapshot, controller);
  snapshot.sources.push({
    id: "controller-exports",
    label: "Controller exports",
    configured: controllerPaths.length > 0,
    status: controllerPaths.length === 0 ? "not-configured" : controller.warnings.length ? "degraded" : "connected",
    recordCount: controller.devices.length + controller.links.length + controller.services.length,
    message: controllerPaths.length === 0 ? "No controller export paths are configured" : `${controllerPaths.length} export path${controllerPaths.length === 1 ? "" : "s"} configured`,
  });

  const ouiPath = options.ouiPath ?? process.env.BOUSHUN_OUI_PATH ?? path.join(options.dataDirectory ?? "data", "oui.csv");
  const oui = await loadOuiDatabase(ouiPath);
  for (const device of snapshot.devices) device.manufacturer ||= organizationForMac(oui.records, device.mac);
  const ouiMessages = {
    connected: `Loaded ${oui.records.size} vendor prefixes`,
    missing: "OUI database file was not found",
    unreadable: "OUI database file is not readable by the Boushun process",
    invalid: "OUI database file is not a valid IEEE MA-L CSV",
  };
  snapshot.sources.push({
    id: "oui-database",
    label: "OUI vendor database",
    configured: oui.state !== "missing",
    status: oui.state === "connected" ? "connected" : oui.state === "missing" ? "not-configured" : "degraded",
    recordCount: oui.records.size,
    message: ouiMessages[oui.state],
  });
  onProgress({ phase: "identification", completed: 2, total: 2, message: "Identity matching complete" });

  if (options.profile === "deep") {
    onProgress({ phase: "discovery", completed: 0, total: 2, message: "Discovering mDNS and SSDP announcements" });
    const discovery = await discoveryCollector({ observedAt: snapshot.observedAt, signal: options.signal });
    snapshot.discovery = { mdns: discovery.mdns, ssdp: discovery.ssdp, dhcp: snapshot.discovery?.dhcp ?? [] };
    snapshot.evidence.push(...discovery.evidence);
    snapshot.warnings.push(...discovery.warnings);
    snapshot.sources.push(
      discoverySource("mdns", "mDNS discovery", discovery.mdns, discovery.warnings),
      discoverySource("ssdp", "SSDP discovery", discovery.ssdp, discovery.warnings),
    );
    onProgress({ phase: "discovery", completed: 1, total: 2, message: "Collecting SNMPv3 topology" });

    const snmpPath = options.snmpConfigPath ?? process.env.BOUSHUN_SNMP_CONFIG;
    const targets = options.snmpTargets ?? await readSnmpTargets(snmpPath);
    const snmpResult = await snmpCollector({
      targets,
      observedAt: snapshot.observedAt,
      signal: options.signal,
      onProgress,
      createSession: options.createSnmpSession,
    });
    snapshot.snmp = { targetCount: targets.length, observations: snmpResult.observations };
    snapshot.evidence.push(...snmpResult.evidence);
    snapshot.warnings.push(...snmpResult.warnings);
    snapshot.sources.push({
      id: "snmpv3",
      label: "SNMPv3 topology",
      configured: targets.length > 0,
      status: targets.length === 0 ? "not-configured" : snmpResult.warnings.length ? "degraded" : "connected",
      recordCount: snmpResult.observations.length,
      message: targets.length === 0 ? "No SNMPv3 targets are configured" : `${snmpResult.observations.length}/${targets.length} targets responded`,
    });
    applySnmp(snapshot, snmpResult.observations);
    onProgress({ phase: "discovery", completed: 2, total: 2, message: "Deep discovery complete" });
  } else {
    snapshot.sources.push(
      { id: "mdns", label: "mDNS discovery", configured: true, status: "not-run", recordCount: 0, message: "Run a deep scan to collect mDNS announcements" },
      { id: "ssdp", label: "SSDP discovery", configured: true, status: "not-run", recordCount: 0, message: "Run a deep scan to collect SSDP announcements" },
      { id: "snmpv3", label: "SNMPv3 topology", configured: Boolean(options.snmpTargets?.length || options.snmpConfigPath || process.env.BOUSHUN_SNMP_CONFIG), status: "not-run", recordCount: 0, message: "Run a deep scan to collect SNMPv3 topology" },
    );
  }

  return snapshot;
}

function allowedCandidates(candidates, allowed) {
  return [...new Set(candidates.flatMap((cidr) => {
    const local = parseCIDR(cidr);
    return [cidr, ...allowed.filter((item) => {
      const scope = parseCIDR(item);
      return scope && local && scope.networkInt >= local.networkInt && scope.broadcastInt <= local.broadcastInt;
    })].flatMap((item) => {
      try { return [assertSafeScanCIDR(item, allowed).canonical]; } catch { return []; }
    });
  }))];
}

function discoverySource(id, label, records, warnings) {
  const failed = warnings.some((warning) => warning.toLowerCase().includes(id.toLowerCase()));
  return {
    id,
    label,
    configured: true,
    status: failed ? "degraded" : "connected",
    recordCount: records.length,
    message: failed ? `${label} completed with warnings` : `${label} completed`,
  };
}

function applyController(snapshot, controller) {
  const localDevices = [...snapshot.devices];
  const byMac = new Map(localDevices.filter((item) => item.mac).map((item) => [item.mac, item]));
  const exportOf = exportLookup(controller.evidence);
  const fileOf = (item) => exportOf(item)?.source;
  // Some devices have only an address of another kind, such as EUI-64. Their id can also mean a local device.
  const hasOtherAddress = ({ id, mac }) => Boolean(mac && (id || normalizeEui64(mac))) && !isUnknownMac(mac) && !localDevices.some((device) => device.id === id);
  const addressesByMac = new Map([...Map.groupBy(controller.devices, (input) => normalizeMac(input.mac))]
    .map(([mac, items]) => [mac, items.flatMap((item) => item.addresses ?? [])]));
  // A record that names a local device shows its MAC address, which also identifies it for the other records.
  for (const input of controller.devices) {
    const mac = normalizeMac(input.mac);
    const named = localDevices.find((device) => device.id === input.id);
    if (!mac || byMac.has(mac) || !named || firstByAddress(localDevices, { ...input, addresses: addressesByMac.get(mac) }, controller.devices) !== named) continue;
    named.mac = mac;
    byMac.set(mac, named);
  }
  const records = controller.devices.map((input) => {
    const mac = normalizeMac(input.mac);
    const sameMac = byMac.get(mac);
    // Records with one MAC address describe one device, so the order of the exports does not matter.
    const wanted = mac ? { ...input, addresses: addressesByMac.get(mac) } : input;
    const existing = sameMac ?? firstByAddress(localDevices, wanted, controller.devices);
    // The first local device with one of the addresses can be another one.
    const identified = !existing || sameMac || existing.id === input.id || deviceByAddress(localDevices, wanted) === existing;
    let device = existing;
    if (existing) {
      existing.name = input.name || existing.name;
      existing.role = input.role || existing.role;
      existing.manufacturer = input.manufacturer || existing.manufacturer;
      existing.model = input.model || existing.model;
      if (existing.source === "controller-export") existing.addresses = [...new Set([...existing.addresses, ...(input.addresses ?? [])])];
      if (identified && !existing.mac && normalizeMac(input.mac)) {
        existing.mac = normalizeMac(input.mac);
        byMac.set(existing.mac, existing);
      }
      existing.evidenceIds = [...new Set([...existing.evidenceIds, ...(input.evidenceIds ?? [])])];
      existing.sourceKinds = [...new Set([...(existing.sourceKinds ?? []), "controller-export"] )];
    } else if (normalizeMac(input.mac) || input.addresses?.length || hasOtherAddress(input)) {
      device = {
        id: null,
        name: input.name ?? null,
        role: input.role ?? "host",
        addresses: input.addresses ?? [],
        mac: normalizeMac(input.mac),
        state: input.state ?? "UNKNOWN",
        interface: input.interface ?? null,
        identityConfidence: input.identityConfidence ?? "strong",
        evidenceIds: input.evidenceIds ?? [],
        source: "controller-export",
      };
      snapshot.devices.push(device);
      if (device.mac) byMac.set(device.mac, device);
    }
    return { input, device, identified, file: fileOf(input) };
  });
  assignIds(records, localDevices, snapshot.devices);
  const exported = records.map(({ input, device, identified, file }) => {
    // In its file, a record without an id has the generated one, also if other files use that for another device.
    const id = input.id ?? generatedId(input, file);
    // Without an address, only the id itself can name a local device.
    const named = device ?? localDevices.find((item) => item.id === id);
    return { id, file, deviceId: identified ? named?.id : null };
  });
  const { resolved, unresolved } = resolveLinks(controller.links, exported, snapshot.devices, fileOf);
  snapshot.explicitLinks = [...(snapshot.explicitLinks ?? []), ...resolved];
  // The device can still be known from an earlier scan, so composeCurrentSnapshot() looks for it.
  snapshot.unresolvedLinks = unresolved;
  snapshot.controller = { services: controller.services };
  snapshot.evidence.push(...controller.evidence);
  snapshot.warnings.push(...controller.warnings);
}

/**
 * Gives the devices that only exports contain their ids, after all records were
 * matched. If an id means several devices, none of these keeps it. Otherwise names
 * and merges saved for one could apply to another. A local device keeps its id,
 * because it has it without any export too.
 */
function assignIds(records, localDevices, devices) {
  const matched = records.filter((record) => record.device);
  const wantedIds = new Map();
  const claims = new Map();
  const claim = (id, item) => claims.set(id, [...(claims.get(id) ?? []), item]);
  // Several records can describe one device, so what they know is compared together.
  const addresses = new Map();
  const files = new Map();
  for (const { input, device, file } of matched) {
    files.set(device, new Set([...(files.get(device) ?? []), file]));
    addresses.set(device, [...(addresses.get(device) ?? device.addresses), ...(input.addresses ?? [])]);
    if (device.id === null && !wantedIds.has(device)) wantedIds.set(device, { input, file, id: input.id ?? generatedId(input, file) });
    // An IP address can match a device without showing that it is the same one, so the record's own MAC address counts.
    const mac = normalizeMac(input.mac) ?? device.mac;
    if ((input.id ?? null) !== null) claim(input.id, { device, file, mac });
    claim(generatedId(input, file), { device, mac });
  }
  for (const device of localDevices) claim(device.id, { device, isLocal: true });
  const known = ({ device, mac }) => ({ mac, addresses: addresses.get(device) });
  // A file that has a record for each of the devices shows that an id of another file means only one of them.
  const inOneFile = (left, right) => areOtherFiles(left.file, right.file) && left.device !== right.device
    && [...files.get(left.device)].some((file) => files.get(right.device).has(file));
  const differs = (left, right) => left.isLocal || right.isLocal || inOneFile(left, right) || isOtherDevice(known(left), known(right), left.file !== right.file);
  const ambiguous = new Set([...claims].filter(([, items]) => items.some((left, index) => items.slice(index + 1).some((right) => differs(left, right)))).map(([id]) => id));
  for (const [device, { id }] of wantedIds) if (!ambiguous.has(id)) device.id = id;
  for (const [device, { input, file }] of wantedIds) device.id ??= unusedDeviceId(device, devices, ambiguous, generatedId(input, file));
}

/** Returns the id that a scan gives an exported device whose own id is missing or ambiguous. */
function generatedId(input, file) {
  return normalizeMac(input.mac) || input.addresses?.length ? ownDeviceId(input) : deviceIdInFile(input, file);
}

/** Returns the first local device that has one of the addresses, in the order of the export. */
function firstByAddress(localDevices, input, exportedDevices) {
  const matches = localDevices.filter((device) => sharesAddress(device, input)
    // Several exported MAC addresses match only a local device without one. It cannot be all of them.
    && !exportedDevices.some((other) => haveDifferentMacs(other, input) && sharesAddress(device, other)));
  return matches.find((device) => device.id === input.id)
    ?? input.addresses?.map((address) => matches.findLast((device) => device.addresses.includes(address))).find(Boolean);
}

/**
 * Resolves the endpoints of controller links. An id that the same export
 * declares means that device. Otherwise it means a device of another export or a
 * local device. A link is dropped if this leads to several devices or to one
 * that could not be identified, and it stays unresolved if the scan found none.
 */
function resolveLinks(links, exported, devices, fileOf) {
  const deviceIds = new Set(devices.map((device) => device.id));
  const resolve = (link, id) => {
    if ((id ?? null) === null) return null;
    const declared = exported.filter((item) => item.id === id);
    const sameFile = declared.filter((item) => item.file === fileOf(link));
    const ids = new Set((sameFile.length ? sameFile : declared).map((item) => item.deviceId));
    if (!sameFile.length && deviceIds.has(id)) ids.add(id);
    if (ids.size > 1) return null;
    const [deviceId] = ids;
    // The file declares a device that the scan did not find, but the id also means another device.
    return deviceId === undefined && declared.some((item) => item.deviceId !== undefined) ? null : deviceId;
  };
  const resolved = [];
  const unresolved = [];
  for (const link of links) {
    const [source, target] = [resolve(link, link.source), resolve(link, link.target)];
    if (source === null || target === null) continue;
    // Two exported devices can match the same local device.
    if (source !== undefined && source === target && link.source !== link.target) continue;
    const list = source === undefined || target === undefined ? unresolved : resolved;
    list.push({ ...link, source: source ?? link.source, target: target ?? link.target });
  }
  const connects = (link) => JSON.stringify([[link.source, link.target].sort(), link.layer, link.relation]);
  const withOwnIds = (list) => list.map((link) => {
    const sameId = [...resolved, ...unresolved].filter((other) => other.id === link.id);
    if (!sameId.some((other) => fileOf(other) !== fileOf(link) && connects(other) !== connects(link))) return link;
    // Files that report the same connection share the id.
    return { ...link, id: linkIdInFile(link, fileOf(sameId.find((other) => connects(other) === connects(link)))) };
  });
  return { resolved: withOwnIds(resolved), unresolved: withOwnIds(unresolved) };
}

function applySnmp(snapshot, observations) {
  // Local devices keep an address that an exported device also has.
  const isExported = (device) => device.source === "controller-export";
  const devices = [...snapshot.devices.filter(isExported), ...snapshot.devices.filter((device) => !isExported(device))];
  const devicesByAddress = new Map(devices.flatMap((device) => device.addresses.map((address) => [address, device])));
  const devicesByMac = new Map(snapshot.devices.filter((device) => device.mac).map((device) => [device.mac, device]));
  snapshot.explicitLinks ||= [];
  for (const observation of observations) {
    const source = devicesByAddress.get(observation.target);
    if (!source) continue;
    // Exports can give the address to different devices. Then nothing shows which one answered.
    const claimants = isExported(source) ? devices.filter((device) => device.addresses.includes(observation.target)) : [];
    if (claimants.some((left) => claimants.some((right) => haveDifferentMacs(left, right)))) continue;
    source.name = observation.name || source.name;
    source.role = source.role === "gateway" ? "gateway" : "switch";
    source.model ||= observation.description;
    source.sourceKinds = [...new Set([...(source.sourceKinds ?? []), "snmpv3"] )];
    source.evidenceIds = [...new Set([...source.evidenceIds, ...observation.evidenceIds])];
    for (const neighbor of observation.lldp ?? []) {
      const target = devicesByMac.get(normalizeMac(neighbor.chassisId));
      if (!target || target.id === source.id) continue;
      snapshot.explicitLinks.push({
        id: `link:lldp:${safeId(source.id)}:${safeId(target.id)}:${safeId(neighbor.portId)}`,
        source: source.id,
        target: target.id,
        layer: "l2",
        relation: "lldp-neighbor",
        confidence: "strong",
        label: neighbor.portDescription || neighbor.portId || "LLDP",
        evidenceIds: observation.evidenceIds,
      });
    }
    for (const entry of observation.fdb ?? []) {
      const target = devicesByMac.get(entry.mac);
      if (!target || target.id === source.id) continue;
      snapshot.explicitLinks.push({
        id: `link:fdb:${safeId(source.id)}:${safeId(target.id)}:${entry.interfaceIndex ?? entry.bridgePort}`,
        source: source.id,
        target: target.id,
        layer: "l2",
        relation: "forwarding-table",
        confidence: "inferred",
        label: `port ${entry.interfaceIndex ?? entry.bridgePort ?? "?"}`,
        evidenceIds: observation.evidenceIds,
      });
    }
  }
}

function safeId(value) {
  return encodeURIComponent(String(value));
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const error = new Error("Scan cancelled");
  error.name = "AbortError";
  throw error;
}

function splitPaths(value) {
  return typeof value === "string" ? value.split(":").map((item) => item.trim()).filter(Boolean) : [];
}
