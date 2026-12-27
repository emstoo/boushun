import path from "node:path";
import { assertSafeScanCIDR, parseCIDR } from "../domain/ipv4.js";
import { deviceIdInFile, exportLookup } from "../domain/controller-exports.js";
import { deviceByAddress, haveDifferentHardware, isOtherDevice, ownDeviceId, sharesAddress, unusedDeviceId } from "../domain/device-match.js";
import { haveDifferentMacs, haveSameMac, isUnknownMac, normalizeEui64, normalizeMac } from "../domain/mac.js";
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
  applyController(snapshot, controller, options.earlierIds);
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
    const snmpWarnings = [...snmpResult.warnings, ...applySnmp(snapshot, snmpResult.observations)];
    snapshot.warnings.push(...snmpWarnings);
    snapshot.sources.push({
      id: "snmpv3",
      label: "SNMPv3 topology",
      configured: targets.length > 0,
      status: targets.length === 0 ? "not-configured" : snmpWarnings.length ? "degraded" : "connected",
      recordCount: snmpResult.observations.length,
      message: targets.length === 0 ? "No SNMPv3 targets are configured" : `${snmpResult.observations.length}/${targets.length} targets responded`,
    });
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

function applyController(snapshot, controller, earlierIds = new Map()) {
  const localDevices = [...snapshot.devices];
  const byMac = new Map(localDevices.filter((item) => item.mac).map((item) => [item.mac, item]));
  const exportOf = exportLookup(controller.evidence);
  const fileOf = (item) => exportOf(item)?.source;
  // Some devices have only an address of another kind, such as EUI-64. Their id can also mean a local device.
  const hasOtherAddress = ({ id, mac }) => Boolean(mac && ((id ?? null) !== null || normalizeEui64(mac))) && !isUnknownMac(mac) && !localDevices.some((device) => device.id === id);
  // The records of one device are matched together, so the order of the exports does not matter.
  const locals = new Map(controller.devices.map((input) => [input, byMac.has(normalizeMac(input.mac)) ? [byMac.get(normalizeMac(input.mac))] : localsByAddress(localDevices, input, controller.devices)]));
  const groups = groupByDevice(controller.devices, fileOf, (input) => locals.get(input));
  // Only together, the records of a device show all addresses that it claims.
  const exportedDevices = [...new Set(groups.values())];
  // A record that names a local device shows its MAC address, which also identifies it for the other records.
  for (const input of controller.devices.toSorted((left, right) => String(left.id).localeCompare(String(right.id)))) {
    const { mac, eui64, addresses } = groups.get(input);
    const named = localDevices.find((device) => device.id === input.id);
    if (!mac || byMac.has(mac) || !named || matchByAddress(localDevices, { ...input, mac, eui64, addresses }, exportedDevices).device !== named) continue;
    named.mac = mac;
    byMac.set(mac, named);
  }
  const eui64s = new Map();
  const records = controller.devices.map((input) => {
    const group = groups.get(input);
    const sameMac = byMac.get(group.mac);
    const match = sameMac ? { device: sameMac, identified: true }
      : matchByAddress(localDevices, { ...input, mac: group.mac, eui64: group.eui64, addresses: group.addresses }, exportedDevices);
    const existing = match.device ?? group.device;
    const identified = !match.device || match.identified;
    let device = existing;
    if (existing) {
      existing.name = input.name || existing.name;
      existing.role = input.role || existing.role;
      existing.manufacturer = input.manufacturer || existing.manufacturer;
      existing.model = input.model || existing.model;
      if (existing.source === "controller-export") existing.addresses = [...new Set([...existing.addresses, ...(input.addresses ?? [])])];
      if (identified && !existing.mac && group.mac) {
        existing.mac = group.mac;
        byMac.set(existing.mac, existing);
      }
      if (identified && group.eui64) eui64s.set(existing, new Set(eui64s.get(existing)).add(group.eui64));
      existing.evidenceIds = [...new Set([...existing.evidenceIds, ...(input.evidenceIds ?? [])])];
      existing.sourceKinds = [...new Set([...(existing.sourceKinds ?? []), "controller-export"] )];
    } else if (group.mac || group.addresses.length || group.records.some(hasOtherAddress)) {
      device = {
        id: null,
        name: input.name ?? null,
        role: input.role ?? "host",
        addresses: input.addresses ?? [],
        mac: group.mac,
        ...(group.eui64 ? { eui64: group.eui64 } : {}),
        state: input.state ?? "UNKNOWN",
        interface: input.interface ?? null,
        identityConfidence: input.identityConfidence ?? "strong",
        evidenceIds: input.evidenceIds ?? [],
        source: "controller-export",
      };
      snapshot.devices.push(device);
      group.device = device;
      if (device.mac) byMac.set(device.mac, device);
    }
    return { input, device, identified, file: fileOf(input) };
  });
  // Exports can give a local device several EUI-64 addresses. Then nothing shows which one it has.
  for (const [device, found] of eui64s) if (found.size === 1) [device.eui64] = found;
  assignIds(records, localDevices, snapshot.devices, earlierIds);
  const byOwnId = new Map(snapshot.devices.filter((item) => item.mac).map((item) => [ownDeviceId(item), item]));
  const exported = records.map(({ input, device, identified, file }) => {
    // In its file, a record without an id has the generated one, also if other files use that for another device.
    const id = input.id ?? generatedId(input, file);
    // Without an address, only the id itself can name a device: any one by its MAC address, or a local one if the file
    // did not use the id before. Otherwise composeCurrentSnapshot() looks for the device that it meant then.
    const named = device ?? byOwnId.get(id) ?? (earlierIds.get(file)?.has(id) ? undefined : localDevices.find((item) => item.id === id));
    return { id, file, deviceId: identified ? named?.id : null, isFound: Boolean(device), isGenerated: (input.id ?? null) === null };
    // An export that gives no id says nothing about it if its device is not certain.
  }).filter(({ deviceId, isGenerated }) => deviceId !== null || !isGenerated);
  const { resolved, unresolved } = resolveLinks(controller.links, exported, snapshot.devices, fileOf, earlierIds);
  snapshot.explicitLinks = [...(snapshot.explicitLinks ?? []), ...resolved];
  // The device can still be known from an earlier scan, so composeCurrentSnapshot() looks for it.
  snapshot.unresolvedLinks = unresolved;
  // Later scans need to know which device an id meant in its file, also if the device has another id here. Without an
  // address, the id itself is all that the file knows.
  snapshot.exportedIds = [...Map.groupBy(exported.filter(({ file }) => file), ({ file }) => file)]
    .map(([file, items]) => ({ file, ids: items.map(({ id, deviceId, isFound }) => ({ id, deviceId: isFound ? deviceId : undefined })) }));
  snapshot.controller = { services: controller.services };
  snapshot.evidence.push(...controller.evidence);
  snapshot.warnings.push(...controller.warnings);
}

/**
 * Returns the group of each exported record, with the MAC address and all IP
 * addresses of the device that its records describe. Records belong together if
 * they have one MAC address, or one id in the same file or with a shared IP or
 * EUI-64 address. Ids do not join records if this would give a device several addresses
 * of its hardware or make it several local devices. Then only the records
 * without a hardware address join the one device that they are connected to.
 */
function groupByDevice(inputs, fileOf, localsOf) {
  // Joins all items that are together in one of the lists, also through other items.
  const connect = (lists) => {
    const groupOf = new Map(lists.flat().map((item) => [item, [item]]));
    for (const list of lists) {
      const joined = [...new Set(list.map((item) => groupOf.get(item)))].flat();
      for (const item of joined) groupOf.set(item, joined);
    }
    return [...new Set(groupOf.values())];
  };
  const hardwareOf = ({ mac }) => normalizeMac(mac) ?? normalizeEui64(mac);
  // An EUI-64 address counts only together with the id.
  const keyOf = (input) => normalizeMac(input.mac) ?? (hardwareOf(input) && (input.id ?? null) !== null ? JSON.stringify([input.id, hardwareOf(input)]) : input);
  const placesOf = (records) => records.filter((input) => (input.id ?? null) !== null)
    .flatMap((input) => [fileOf(input) && `file:${fileOf(input)}`, hardwareOf(input), ...(input.addresses ?? [])].filter(Boolean).map((place) => ({ records, id: input.id, place })));
  const canJoin = (group) => {
    const records = group.flat();
    const locals = [...new Set(records.flatMap(localsOf))];
    // A device can have one address of each kind.
    const hasOne = (addresses) => new Set(addresses.filter(Boolean)).size <= 1;
    const hasOneOfEach = hasOne([...records, ...locals].map(({ mac }) => normalizeMac(mac))) && hasOne(records.map(({ mac }) => normalizeEui64(mac)));
    // An exported hardware address shows that the local device with it and the ones without any that have its IP addresses
    // are one device. A record that shares an IP address with it adds its own ones.
    const hasHardware = (input, local) => normalizeMac(input.mac) || normalizeEui64(input.mac) && !hasMac(local, inputs);
    const isMatched = (local) => records.some((input) => records.some((known) => hasHardware(known, local) && (known === input || sharesAddress(known, input))) && (local.mac ? haveSameMac(local, input) : sharesAddress(local, input)));
    return hasOneOfEach && locals.filter((local) => !isMatched(local)).length + (locals.some(isMatched) ? 1 : 0) <= 1;
  };
  // Local collection can show that records with one id and EUI-64 address are several devices.
  const byMac = [...Map.groupBy(inputs, keyOf).values()].flatMap((records) => normalizeMac(records[0].mac) || canJoin(records) ? [records] : records.map((input) => [input]));
  // If an id means several devices, a record without an address of the hardware still belongs to the only one that it is
  // connected to. Without one, or with several, it stays separate.
  const splitByDevice = (group, places) => {
    const hasHardware = (records) => records.some(hardwareOf);
    const others = connect(places.map((place) => place.filter((records) => !hasHardware(records))));
    return others.flatMap((unknown) => {
      const known = new Set(places.filter((place) => place.some((records) => unknown.includes(records))).flat().filter(hasHardware));
      return known.size === 1 ? [{ known: [...known][0], unknown }] : [];
    }).reduce((joined, { known, unknown }) => joined.set(known, [...(joined.get(known) ?? [known]), ...unknown]), new Map()).values();
  };
  // An id that means several devices does not affect the records of other ids.
  const sameId = [...Map.groupBy(byMac.flatMap(placesOf), ({ id }) => id).values()].flatMap((items) => {
    const places = [...Map.groupBy(items, ({ place }) => place).values()].map((same) => [...new Set(same.map(({ records }) => records))]);
    return connect(places).flatMap((group) => canJoin(group) ? [group] : [...splitByDevice(group, places.filter(([first]) => group.includes(first)))]);
  }).filter(canJoin);
  const groups = connect([...byMac.map((records) => [records]), ...sameId]).flatMap((group) => canJoin(group) ? [group.flat()] : group);
  return new Map(groups.flatMap((records) => {
    const group = { mac: records.map((input) => normalizeMac(input.mac)).find(Boolean) ?? null, eui64: records.map((input) => normalizeEui64(input.mac)).find(Boolean) ?? null, addresses: [...new Set(records.flatMap((input) => input.addresses ?? []))], device: null, records };
    return records.map((input) => [input, group]);
  }));
}

/**
 * Gives the devices that only exports contain their ids, after all records were
 * matched. If an id means several devices, none of these keeps it. Otherwise names
 * and merges saved for one could apply to another. A local device keeps its id,
 * because it has it without any export too. A file that lists an id without an
 * address means the device that `earlierIds` has for it.
 */
function assignIds(records, localDevices, devices, earlierIds) {
  const wantedIds = new Map();
  const claims = new Map();
  const claim = (id, device) => claims.set(id, new Set(claims.get(id)).add(device));
  for (const { input, device, file } of records.filter((record) => record.device)) {
    if (device.id === null) wantedIds.set(device, [...(wantedIds.get(device) ?? []), { input, file }]);
    if ((input.id ?? null) !== null) claim(input.id, device);
    claim(generatedId(input, file), device);
  }
  for (const device of localDevices) claim(device.id, device);
  const ambiguous = new Set([...claims].filter(([, claimants]) => claimants.size > 1).map(([id]) => id));
  for (const { input, device, file } of records) {
    const earlier = device ? null : earlierIds.get(file)?.get(input.id);
    if (!earlier) continue;
    // A device that both files meant then can have another IP address now.
    const isOther = (record) => record.device && earlier.device && record.input.id === input.id
      && (haveDifferentHardware(record.device, earlier.device) || !earlier.files.has(record.file) && isOtherDevice(record.device, earlier.device, true));
    if (earlier.isShared || records.some(isOther)) ambiguous.add(input.id);
  }
  for (const [device, items] of wantedIds) {
    device.id = items.map(({ input }) => input.id ?? null).find((id) => id !== null && !ambiguous.has(id)) ?? null;
  }
  for (const [device, [{ input, file }]] of wantedIds) device.id ??= unusedDeviceId(device, devices, ambiguous, generatedId({ ...input, mac: device.mac ?? device.eui64 ?? input.mac, addresses: device.addresses }, file));
}

/** Returns the id that a scan gives an exported device whose own id is missing or ambiguous. */
function generatedId(input, file) {
  return normalizeMac(input.mac) || input.addresses?.length ? ownDeviceId(input) : deviceIdInFile(input, file);
}

/** Returns the local devices that an exported one can be because they share an IP address. */
function localsByAddress(localDevices, input, exportedDevices) {
  const hardwareOf = ({ mac, eui64 }) => ({ mac, eui64: eui64 ?? normalizeEui64(mac) });
  const isOther = (other) => haveDifferentHardware(hardwareOf(other), hardwareOf(input));
  return localDevices.filter((device) => sharesAddress(device, input)
    // Several exported MAC or EUI-64 addresses match only a local device without one. It cannot be all of them.
    && !exportedDevices.some((other) => sharesAddress(device, other) && isOther(other)));
}

/** Returns whether a local device has a MAC address or an exported one can give it one, whatever their order is. */
function hasMac(device, exportedDevices) {
  return Boolean(device.mac) || exportedDevices.some((other) => normalizeMac(other.mac) && sharesAddress(device, other));
}

/**
 * Returns the local device that has one of the addresses, and whether the export
 * identifies it. Otherwise it is the first one in the order of the export, and
 * can be another device.
 */
function matchByAddress(localDevices, input, exportedDevices) {
  const matches = localsByAddress(localDevices, input, exportedDevices);
  const named = matches.find((device) => device.id === input.id);
  // If none of these has a MAC address, a hardware address of the export shows that all of them are the same device. Their
  // order in the neighbor cache does not matter. As for deviceByAddress(), the export has to list all their addresses.
  const isListed = (device) => device.addresses.every((address) => address.includes(":") || input.addresses.includes(address));
  const known = named ?? ((normalizeMac(input.mac) || input.eui64 && !matches.some((device) => hasMac(device, exportedDevices))) && matches.every(isListed) ? matches.toSorted((left, right) => left.id.localeCompare(right.id))[0] : null);
  if (known) return { device: known, identified: true };
  const device = input.addresses?.map((address) => matches.findLast((item) => item.addresses.includes(address))).find(Boolean);
  return { device, identified: Boolean(device) && deviceByAddress(localDevices, input) === device };
}

/**
 * Resolves the endpoints of controller links. An id that the same export
 * declares means that device. Otherwise it means a device of another export or a
 * local device, unless the export used it for one of its own before
 * (`earlierIds`), which only composeCurrentSnapshot() can find. A link is dropped if this leads to several devices or to one
 * that could not be identified, and it stays unresolved if the scan found none.
 * `unresolvedEnds` then names the ends that still have the id of the export.
 */
function resolveLinks(links, exported, devices, fileOf, earlierIds) {
  // The id that a scan generates from a MAC address means the device also if an export gives it another one.
  const deviceIds = new Map([...devices.filter((device) => device.mac).map((device) => [ownDeviceId(device), device.id]), ...devices.map((device) => [device.id, device.id])]);
  const exportedById = Map.groupBy(exported, (item) => item.id);
  const resolve = (link, id) => {
    if ((id ?? null) === null) return null;
    const declared = exportedById.get(id) ?? [];
    const sameFile = declared.filter((item) => item.file === fileOf(link));
    if (!sameFile.length && earlierIds.get(fileOf(link))?.has(id)) return undefined;
    const ids = new Set((sameFile.length ? sameFile : declared).map((item) => item.deviceId));
    if (!sameFile.length && deviceIds.has(id)) ids.add(deviceIds.get(id));
    // Another export can list the id without an address. Only the history shows whether both mean the same device.
    if (!sameFile.length && ids.has(undefined) && !ids.has(null)) return undefined;
    return ids.size > 1 ? null : [...ids][0];
  };
  const resolved = [];
  const unresolved = [];
  for (const link of links) {
    const [source, target] = [resolve(link, link.source), resolve(link, link.target)];
    if (source === null || target === null) continue;
    // Two exported devices can match the same local device.
    if (source !== undefined && source === target && link.source !== link.target) continue;
    const unresolvedEnds = [source === undefined && "source", target === undefined && "target"].filter(Boolean);
    const known = { ...link, source: source ?? link.source, target: target ?? link.target };
    if (unresolvedEnds.length) unresolved.push({ ...known, unresolvedEnds });
    else resolved.push(known);
  }
  return { resolved, unresolved };
}

/** Adds the names and links that SNMP found to the snapshot. Returns the warnings. */
function applySnmp(snapshot, observations) {
  const warnings = [];
  // The scanner answers at its own addresses, and local devices keep an address that an exported device also has.
  const rank = (device) => device.id === "device:self" ? 2 : device.source === "controller-export" ? 0 : 1;
  // Later scans recognize a device by its MAC address, so one with it comes before one without. The order in which the
  // devices were found does not matter.
  const devices = snapshot.devices.toSorted((left, right) => rank(left) - rank(right) || Boolean(left.mac) - Boolean(right.mac) || right.id.localeCompare(left.id));
  const devicesByAddress = new Map(devices.flatMap((device) => device.addresses.map((address) => [address, device])));
  const devicesByMac = new Map(snapshot.devices.filter((device) => device.mac).map((device) => [device.mac, device]));
  snapshot.explicitLinks ||= [];
  for (const observation of observations) {
    const source = devicesByAddress.get(observation.target);
    if (!source) continue;
    // Exports can give the address to different devices, and so can several interfaces. Then nothing shows which one
    // answered, but one with a MAC address comes before the ones without.
    const claimants = devices.filter((device) => rank(device) === rank(source) && device.addresses.includes(observation.target));
    if (!source.mac && claimants.length > 1 || claimants.some((left) => claimants.some((right) => haveDifferentMacs(left, right)))) {
      warnings.push(`SNMP ${observation.target}: several devices have this address, so the answer is not assigned to any of them`);
      continue;
    }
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
  return warnings;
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
