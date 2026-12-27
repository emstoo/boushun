import { exportedIdsOf, exportLookup, linkIdInFile } from "./controller-exports.js";
import { haveDifferentHardware, isOnlyExported, isOtherDevice, sharesAddress, unusedDeviceId } from "./device-match.js";
import { haveDifferentMacs, haveSameMac, normalizeMac } from "./mac.js";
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
  const selectedSnapshots = new Set([base, facts, icmp, deep, tcp, udp, nodeSource, serviceSource, ...respondingSnapshots]);
  const selected = [...new Set(history)].filter((snapshot) => selectedSnapshots.has(snapshot));

  // Newer scans come first, so that they decide which device an address belongs to.
  const newestFirst = [icmp, deep, ...respondingSnapshots].filter(Boolean).sort((left, right) => history.indexOf(right) - history.indexOf(left));
  // Each scan of the current release has all controller exports, so a device that only an earlier export contained is gone.
  const withExports = new Set(facts?.unresolvedLinks ? [base, facts] : history);
  const responding = new Set(responses.map((response) => JSON.stringify([response.snapshotId, response.address])));
  const { exportedIdsIn, isFoundBySnmp } = exportFacts();
  const isExportOnly = (snapshot, device) => isOnlyExported(device) && !isFoundBySnmp(snapshot, device);
  // A response comes from the device that something else than an export found at the address, if there is one.
  // It confirms no exported device if several have the address, but one with a MAC address comes before the ones without.
  // Neither does a response from an address that another one of the devices in `newer` has now.
  const isUnconfirmed = (snapshot, device, newer) => isExportOnly(snapshot, device)
    && !device.addresses?.some((address) => responding.has(JSON.stringify([snapshot.id, address]))
      && !snapshot.devices.some((other) => (!isExportOnly(snapshot, other) || haveDifferentMacs(other, device) || !normalizeMac(device.mac) && other.id !== device.id) && other.addresses?.includes(address))
      && !newer.some((other) => other.addresses.includes(address) && !haveSameMac(other, device)));
  const { devices, currentIds, unconfirmed, origins } = mergeDevices([...new Set([base, facts, ...newestFirst].filter(Boolean))], withExports, isUnconfirmed, exportedIdsIn);
  const discovery = {
    ...(base.discovery ?? {}),
    dhcp: facts?.discovery?.dhcp ?? [],
    mdns: deep?.discovery?.mdns ?? [],
    ssdp: deep?.discovery?.ssdp ?? [],
  };
  const sources = composeSources({ base, facts, icmp, deep, tcp, udp });
  const evidence = uniqueById(selected.flatMap((snapshot) => snapshot.evidence ?? []));
  const explicitLinks = composeLinks({ history, facts, deep, devices, currentIds, unconfirmed, origins, isExportOnly, exportedIdsIn, responses });
  const warnings = [...new Set(selected.flatMap((snapshot) => (snapshot.warnings ?? [])
    .filter((warning) => withExports.has(snapshot) || !String(warning).startsWith("Controller export "))))];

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

/** Returns functions that look up what a scan stored about its exported devices. */
function exportFacts() {
  const once = (read) => {
    const results = new Map();
    return (snapshot) => results.get(snapshot) ?? results.set(snapshot, read(snapshot)).get(snapshot);
  };
  const exportedIdsIn = once(exportedIdsOf);
  const snmpTargetsIn = once((snapshot) => {
    const exportOf = exportLookup(snapshot.evidence);
    // Only SNMP adds links that come from no export. Their target is a device that a switch found.
    return new Set((snapshot.explicitLinks ?? []).filter((link) => !exportOf(link)).map((link) => link.target));
  });
  return {
    exportedIdsIn,
    // Switches know devices by MAC address. Releases up to v0.2.1 could store another one with the same id.
    isFoundBySnmp: (snapshot, device) => normalizeMac(device.mac) !== null && snmpTargetsIn(snapshot).has(device.id),
  };
}

/**
 * Combines the links of the newest facts, which contain all controller exports,
 * with the SNMP links of the last deep scan.
 */
function composeLinks({ history, facts, deep, devices, currentIds, unconfirmed, origins, isExportOnly, exportedIdsIn, responses }) {
  if (!facts) return [];
  // The current state contains all scans with a current response, so nothing else can confirm a device of the other ones.
  const isUnconfirmed = (snapshot, device) => currentIds.has(snapshot) ? unconfirmed.has(device) : isExportOnly(snapshot, device);
  const idIn = (snapshot, id) => currentIds.get(snapshot).has(id) ? currentIds.get(snapshot).get(id) : id;
  const linksOf = (snapshot) => (snapshot.explicitLinks ?? []).map((link) => ({ ...link, source: idIn(snapshot, link.source), target: idIn(snapshot, link.target) }));
  const wanted = new Set((facts.unresolvedLinks ?? []).flatMap((link) => [link.source, link.target]));
  const searched = wanted.size ? history : [];
  // What each id meant in the scans: for all files if something else than an export showed the device, else for the file that declared it.
  const meanings = Map.groupBy(searched.flatMap((snapshot) => [
    ...(snapshot.devices ?? []).filter((device) => wanted.has(device.id) && !isUnconfirmed(snapshot, device))
      .map((device) => ({ snapshot, id: device.id, device, files: device.source !== "controller-export" ? [] : exportedIdsIn(snapshot).filter(({ id, deviceId }) => id === device.id && deviceId === id).map(({ file }) => file) })),
    ...exportedIdsIn(snapshot).filter(({ id }) => wanted.has(id)).map(({ file, id, device }) => ({ snapshot, id, device, declaredIn: file, files: [file], isUncertain: Boolean(device) && isUnconfirmed(snapshot, device) })),
  ]), ({ id }) => id);
  const isSame = (left, right, inOtherFile = true) => left.device === right.device || !isOtherDevice(left.device, right.device, inOtherFile);
  // Returns the record of the device that all records mean, or null if they mean several devices or an uncertain one.
  const onlyDevice = (items) => {
    // Several files can use one id for different devices, and releases up to v0.2.1 could store them with it.
    if (items.some((item) => !item?.device) || items.some((left) => items.some((right) => !isSame(left, right)))) return null;
    return items.find(({ device }) => normalizeMac(device.mac)) ?? items[0];
  };
  const lastDevice = (records) => onlyDevice(records.filter(({ snapshot }) => snapshot === records.at(-1).snapshot));
  // buildInventory() adds a device with such an id for a response from an unknown address.
  const knownAddresses = new Set(devices.flatMap((device) => device.addresses));
  const respondingIds = new Set(responses.filter(({ address }) => !knownAddresses.has(address)).map(({ address }) => `device:ip:${address}`));
  // It gets another id if a device already has this one.
  for (const { id } of devices) respondingIds.delete(id);
  const idByMac = new Map(devices.filter((device) => origins.get(device).ownMac).toReversed().map((device) => [origins.get(device).ownMac, device.id]));
  const devicesByEui64 = Map.groupBy(devices.filter((device) => device.eui64), (device) => device.eui64);
  // The newest scan decides, but its export can lack the address.
  for (const [eui64, found] of Map.groupBy(devices.filter((device) => origins.get(device).ownEui64), (device) => origins.get(device).ownEui64)) {
    if (!devicesByEui64.has(eui64)) devicesByEui64.set(eui64, found);
  }
  // The last scan that found a MAC address for an EUI-64 address decides. It is not certain if the scan found several, or if
  // a later scan had the two addresses at different devices.
  const macsByEui64 = new Map();
  for (const snapshot of searched) {
    for (const [eui64, found] of Map.groupBy((snapshot.devices ?? []).filter((device) => device.eui64), (device) => device.eui64)) {
      const macs = unique(found.map((device) => normalizeMac(device.mac)).filter(Boolean));
      const isMoved = !macs.length && snapshot.devices.some((device) => macsByEui64.get(eui64)?.includes(normalizeMac(device.mac)));
      if (macs.length || isMoved) macsByEui64.set(eui64, macs);
    }
  }
  // Adds the MAC address that an earlier scan showed for the id and IP address in the same file.
  const withKnownMac = (record, records) => {
    if (normalizeMac(record.device.mac)) return record;
    const known = records.slice(0, records.indexOf(record)).findLast(({ device, declaredIn }) => normalizeMac(device?.mac) && record.files.includes(declaredIn) && sharesAddress(device, record.device) && !haveDifferentHardware(device, record.device));
    return known ? { ...record, device: { ...record.device, mac: known.device.mac } } : record;
  };
  // Returns what an export meant with an id in the last scan that found its device, and undefined if there is none.
  const meaningIn = (records, file) => {
    const own = records.filter(({ declaredIn, device }) => declaredIn === file && device !== undefined);
    const last = own.length ? lastDevice(own) : undefined;
    return last && withKnownMac(last, records);
  };
  // Returns the device that an id means in an export, null if it is not certain, and undefined if no scan found one.
  const meaningOf = (records, file) => {
    const own = file ? meaningIn(records, file) : undefined;
    if (own !== undefined) return own;
    // If the export lists the id itself, the id means no device that only another export has with it.
    const isListed = Boolean(file) && records.some(({ snapshot, declaredIn }) => snapshot === facts && declaredIn === file);
    const shared = records.filter(({ files }) => !isListed || !files.length);
    const inScan = (scan) => shared.filter(({ snapshot }) => snapshot === scan)
      .map((record) => record.declaredIn ? meaningIn(records, record.declaredIn) : record).filter((record) => record !== undefined);
    const now = inScan(facts);
    const last = now.length ? now : inScan(shared.findLast(({ device }) => device !== undefined)?.snapshot);
    return last.length ? onlyDevice(last) : undefined;
  };
  const earlierId = (id, file) => {
    const records = meanings.get(id) ?? [];
    const meaning = meaningOf(records, file);
    if (meaning === null) return null;
    // Only the scanner has this id, also if its MAC address changed.
    if (meaning?.device.id === "device:self") return devices.some((device) => device.id === "device:self") ? "device:self" : null;
    const { eui64, addresses } = meaning?.device ?? {};
    const mac = normalizeMac(meaning ? meaning.device.mac : id.startsWith("device:mac:") ? id.slice("device:mac:".length) : null);
    if (mac && idByMac.has(mac)) return idByMac.get(mac);
    const sameEui64 = (devicesByEui64.get(eui64) ?? []).filter((device) => !haveDifferentMacs(origins.get(device), { mac }));
    if (sameEui64.length === 1) return sameEui64[0].id;
    const macs = macsByEui64.get(eui64) ?? [], lastMac = mac ?? (macs.length === 1 ? macs[0] : null);
    const withMac = lastMac ? devices.find((device) => device.id === idByMac.get(lastMac)) : null;
    if (withMac && !haveDifferentHardware(origins.get(withMac), { eui64 })) return withMac.id;
    if (sameEui64.length) return null;
    // The current state contains only some of the scans, and not all of their devices. Another export can list the device now.
    // The same file can mean the same device at another address, but not if nothing confirmed the new address.
    const isInOtherFile = ({ files }) => meaning.isUncertain || files.length > 0 && meaning.files.length > 0 && !files.some((file) => meaning.files.includes(file));
    // Another device of the scan that shows the meaning can have the IP address now.
    const isKnownOther = ({ device }) => meaning.snapshot.devices.some((other) => other !== meaning.device && haveSameMac(other, device) && other.addresses?.length && !sharesAddress(other, meaning.device));
    // So can the device that the other file already used the id for in that scan.
    const isOtherInFile = ({ files }) => records.some((record) => record.snapshot === meaning.snapshot && record.device && record.device.id !== meaning.device.id && files.includes(record.declaredIn));
    const shown = meaning ? records.filter((record) => record.device && (currentIds.get(record.snapshot)?.get(record.device.id) ?? null) !== null && isSame(withKnownMac(record, records), meaning, isInOtherFile(record)) && !isKnownOther(record) && !isOtherInFile(record)) : [];
    const current = shown.length ? lastDevice(shown) : null;
    if (current) {
      // Other scans can show that the device with this id now has another address of its hardware.
      const now = currentIds.get(current.snapshot).get(current.device.id);
      return devices.some((device) => device.id === now && haveDifferentHardware(origins.get(device), { mac: lastMac, eui64 })) ? null : now;
    }
    const isAddress = !addresses || addresses.some((address) => id === `device:ip:${address}`);
    return !lastMac && isAddress && respondingIds.has(id) ? id : null;
  };
  const exportOfFacts = exportLookup(facts.evidence);
  const unresolved = (facts.unresolvedLinks ?? []).map(({ unresolvedEnds, ...link }) => {
    // An id of the export can also be the id that the scan gave to another device.
    const endOf = (end) => unresolvedEnds?.includes(end) || !currentIds.get(facts).has(link[end])
      ? earlierId(link[end], exportOfFacts(link)?.source)
      : currentIds.get(facts).get(link[end]);
    return { ...link, source: endOf("source"), target: endOf("target") };
  }).filter((link) => link.source !== null && link.target !== null);
  const isShown = (link) => link.source !== null && link.target !== null && link.source !== link.target;
  const links = [...linksOf(facts), ...unresolved];
  if (deep && deep !== facts) {
    const exportOf = exportLookup(deep.evidence);
    links.push(...linksOf(deep).filter((link, index) => {
      if (!exportOf(link)) return true;
      // Releases up to v0.2.1 stored no unresolved links, so the deep scan provides them until the next scan.
      const stored = deep.explicitLinks[index];
      return !facts.unresolvedLinks && link.source === stored.source && link.target === stored.target;
    }));
  }
  // Two files, or a file and SNMP, can use one link id. Only now it is known whether these links connect the same devices.
  const connects = (link) => JSON.stringify([[link.source, link.target].sort(), link.layer, link.relation]);
  const reports = links.filter(exportOfFacts).map((link) => ({ id: link.id, connection: connects(link), file: exportOfFacts(link).source }));
  const reportsById = Map.groupBy(facts.unresolvedLinks ? reports : [], ({ id }) => id);
  const foundById = Map.groupBy(facts.unresolvedLinks ? links.filter((link) => !exportOfFacts(link) && isShown(link)) : [], ({ id }) => id);
  for (const [index, link] of links.entries()) {
    const sameId = exportOfFacts(link) ? reportsById.get(link.id) ?? [] : [];
    const isOther = sameId.some(({ connection, file }) => connection !== connects(link) && file !== exportOfFacts(link).source);
    if (!isOther && !(sameId.length && foundById.get(link.id)?.some((found) => connects(found) !== connects(link)))) continue;
    // Files that report the same connection share the id.
    const [file] = sameId.filter(({ connection }) => connection === connects(link)).map((report) => report.file).sort();
    let id = linkIdInFile(link, file);
    while (links.some((other) => other.id === id && connects(other) !== connects(link))) id = linkIdInFile({ id }, file);
    links[index] = { ...link, id };
  }
  const ids = new Set();
  // Devices that were separate in a scan can be one device now.
  return links.filter((link) => isShown(link) && !ids.has(link.id) && ids.add(link.id));
}

/**
 * Combines the devices of several scans, starting with the newest. `currentIds`
 * has the id in the current state for each device id of each scan. It is null if
 * only an IP address connects the devices, because that can have moved since.
 * `unconfirmed` has the stored devices whose existence only an export shows.
 * Outside of the scans in `withExports`, a device of an export is gone unless the
 * scan confirmed it, and it is never combined with another one by IP address.
 * `origins` has the MAC and EUI-64 address of each device, also if only an IP
 * address connects it with the scan that found them.
 */
function mergeDevices(snapshots, withExports, isUnconfirmed, exportedIdsIn) {
  const devices = [];
  const currentIds = new Map();
  const unconfirmed = new Set();
  // The addresses and exported ids of each device, also if it got them from another scan. An IP address alone gives it
  // neither the exported ids nor the `ownMac` and `ownEui64` of another scan.
  const origins = new Map();
  for (const [index, snapshot] of snapshots.entries()) {
    const ids = new Map();
    const exportedIds = Map.groupBy(exportedIdsIn(snapshot), ({ device }) => device);
    currentIds.set(snapshot, ids);
    // The state before this scan, so that the order of its devices does not matter.
    const newer = devices.map((device) => ({ device, mac: device.mac, addresses: device.addresses }));
    const gone = [];
    const certainOnes = [];
    const records = (snapshot.devices ?? []).map((stored) => {
      const mac = normalizeMac(stored.mac);
      return { stored, candidate: { ...stored, retrievedAt: snapshot.observedAt }, origin: { ownMac: mac, ownEui64: stored.eui64, mac, eui64: stored.eui64, exportKeys: (exportedIds.get(stored) ?? []).map(({ file, id }) => exportKey(file, id)) } };
    });
    for (const { stored } of records) if (isUnconfirmed(snapshot, stored, newer)) unconfirmed.add(stored);
    const isGone = (stored) => !withExports.has(snapshot) && unconfirmed.has(stored);
    const byId = new Map(devices.map((device) => [device.id, device]));
    // The newer devices that a device of this scan certainly is not.
    const refuted = new Map();
    const canBe = (record, device) => !refuted.get(record)?.has(device);
    const identify = (record) => {
      const { candidate, origin } = record;
      // Most devices keep their id and MAC address, so this avoids a search through all devices.
      const known = byId.get(candidate.id);
      if (known && origin.mac && origins.get(known).ownMac === origin.mac && canBe(record, known)) return known;
      if (!refuted.has(record)) return identifyDevice(devices, newer, candidate, origins, origin);
      return identifyDevice(devices.filter((device) => canBe(record, device)), newer.filter(({ device }) => canBe(record, device)), candidate, origins, origin);
    };
    // This scan can have an EUI-64 address, which another one connected with a MAC address, at a device with another MAC address.
    const withEui64 = Map.groupBy(records.filter(({ origin }) => origin.eui64), ({ origin }) => origin.eui64);
    for (const { device } of newer) {
      const known = origins.get(device);
      if (known.ownEui64 && withEui64.get(known.ownEui64)?.some(({ origin }) => haveDifferentHardware(origin, known))) origins.set(device, { ...known, ownEui64: device.eui64, eui64: device.eui64 });
    }
    let matches, ambiguous;
    // Without an address that was not certain, the devices of this scan can match differently.
    for (let found = null; !found || found.length;) {
      matches = new Map(records.map((record) => [record, identify(record)]));
      // Nothing shows which one of several devices of this scan it is, unless the MAC address does.
      const claims = [...Map.groupBy(records.filter((record) => matches.get(record)), (record) => matches.get(record))];
      ambiguous = new Set(claims.flatMap(([device, claimants]) => ambiguousOnes(claimants, origins.get(device), isGone)));
      // A MAC or EUI-64 address from another scan is not certain if this scan has it at a device with another address of the
      // other kind, or if a separate device matches too.
      found = claims.flatMap(([device, claimants]) => {
        const known = origins.get(device), mac = normalizeMac(device.mac);
        const isDerived = ({ origin }) => !(mac && origin.mac === mac) && !(device.eui64 && origin.eui64 === device.eui64)
          && Boolean(origin.mac && origin.mac === known.ownMac || origin.eui64 && origin.eui64 === known.ownEui64);
        const derived = claimants.filter(isDerived);
        return derived.length < claimants.length || derived.some(({ origin }) => haveDifferentHardware(origin, known)) ? derived : [];
      });
      for (const record of found) refuted.set(record, new Set(refuted.get(record)).add(matches.get(record)));
      for (const device of new Set(found.map((record) => matches.get(record)))) forgetDerived(device, origins);
    }
    const isCertain = (record) => Boolean(matches.get(record)) && !ambiguous.has(record);
    // The other ones can only have the IP address of a newer device. Nothing shows which one of several with it is meant.
    const byAddress = Map.groupBy(records.filter(({ stored }) => !isGone(stored)).flatMap((record) => (record.stored.addresses ?? []).map((address) => ({ address, record }))), ({ address }) => address);
    const isContested = (record, address) => byAddress.get(address).some((other) => other.record !== record && !(record.origin.mac && other.record.origin.mac === record.origin.mac));
    // This scan had a certain device at another IP address, so a device with a hardware address is not the same one.
    // Neither is one without, unless the certain one only got a further address.
    const elsewhere = new Map(records.filter((record) => isCertain(record) && record.stored.addresses?.length).map((record) => [matches.get(record), record.stored.addresses]));
    const sameAddress = new Map(records.filter((record) => index > 0 && !isCertain(record) && !ambiguous.has(record) && !isGone(record.stored)).flatMap((record) => {
      const { candidate, origin } = record;
      const [found, ...others] = newer.filter((item) => canBe(record, item.device) && sharesAddress(item, candidate) && !haveDifferentHardware(origins.get(item.device), origin));
      if (!found || others.length || candidate.addresses.some((address) => found.addresses.includes(address) && isContested(record, address))) return [];
      const earlier = elsewhere.get(found.device);
      return earlier && (origin.mac || origin.eui64 || !earlier.some((address) => found.addresses.includes(address))) ? [] : [[record, found.device]];
    }));
    for (const found of Map.groupBy(sameAddress.keys(), (record) => sameAddress.get(record)).values()) {
      if (found.some((left) => found.some((right) => haveDifferentHardware(left.origin, right.origin)))) for (const record of found) sameAddress.delete(record);
    }
    for (const record of [...records.filter(isCertain), ...records.filter((item) => !isCertain(item))]) {
      const { stored, candidate, origin } = record;
      const identified = ambiguous.has(record) ? null : identify(record);
      const { device, certain } = index === 0 ? addDevice(devices, candidate, origins, origin) : mergeDevice(devices, newer, candidate, origins, origin, identified, isGone(stored), sameAddress.get(record));
      if (!device) {
        gone.push(stored);
        continue;
      }
      if (certain) certainOnes.push([device, origin]);
      const id = certain ? device.id : null;
      // Releases up to v0.2.1 could store different devices with the same id.
      ids.set(candidate.id, !ids.has(candidate.id) || ids.get(candidate.id) === id ? id : null);
    }
    // The order of the devices of this scan does not matter if they get its exported ids and addresses only now.
    for (const [device, { mac, eui64, exportKeys }] of certainOnes) {
      const known = origins.get(device);
      origins.set(device, { ...known, ownMac: known.ownMac ?? mac, ownEui64: known.ownEui64 ?? eui64, exportKeys: unique([...known.exportKeys, ...exportKeys]) });
    }
    // The current state does not contain these devices. Another record with the same id shows which one it meant only if it can be the same device.
    for (const stored of gone) {
      const isDifferent = snapshot.devices.some((other) => other.id === stored.id && isOtherDevice(other, stored, true));
      if (!ids.has(stored.id) || isDifferent) ids.set(stored.id, null);
    }
  }
  return { devices, currentIds, unconfirmed, origins };
}

function addDevice(devices, candidate, origins, origin) {
  const device = cloneDevice(candidate);
  devices.push(device);
  origins.set(device, origin);
  return { device, certain: true };
}

/** Returns the devices of one scan that match one newer device, although their addresses show that they are different ones. */
function ambiguousOnes(claimants, known, isGone) {
  const others = claimants.filter(({ origin }) => !origin.mac || origin.mac !== known.ownMac);
  const isOther = (left) => (right) => haveDifferentHardware(left.origin, right.origin);
  // A device that is gone does not count if there is another one.
  const present = others.filter(({ stored }) => !isGone(stored));
  if (!present.length) return others.some((left) => others.some(isOther(left))) ? others : [];
  return present.some((left) => present.some(isOther(left))) ? others : others.filter((left) => present.some(isOther(left)));
}

/** Removes the MAC and EUI-64 address that a device has only from another scan. */
function forgetDerived(device, origins) {
  const mac = normalizeMac(device.mac), { eui64 } = device;
  origins.set(device, { ...origins.get(device), ownMac: mac, ownEui64: eui64, mac, eui64 });
}

/**
 * Returns the device that a device of an earlier scan certainly is, by its MAC or
 * EUI-64 address or an id. `newer` has the devices of the scans after it. If
 * several match without a MAC address, none does, also not by weaker evidence.
 */
function identifyDevice(devices, newer, candidate, origins, origin) {
  const isPossible = (device) => !haveDifferentHardware(origins.get(device), origin);
  // An id of an export file and an address mean the same device in all scans, also if the device got another id.
  const sharesExport = (device) => origins.get(device).exportKeys.some((key) => origin.exportKeys.includes(key));
  const isSameExport = (item) => sharesExport(item.device) && sharesAddress(item, candidate) && isPossible(item.device);
  const canHaveId = (device) => {
    const { mac, eui64, exportKeys } = origins.get(device);
    const inOtherExport = Boolean(exportKeys.length && origin.exportKeys.length) && !sharesExport(device);
    // An id from an IP address shows no more than the address.
    return !(inOtherExport && device.id.startsWith("device:ip:")) && !isOtherDevice({ ...device, mac, eui64 }, candidate, inOtherExport);
  };
  // Local configuration belongs exclusively to the latest snapshot.
  if (candidate.id === "device:self") return devices.find((device) => device.id === "device:self");
  const sameMac = origin.mac ? devices.filter((device) => origins.get(device).ownMac === origin.mac) : [];
  if (sameMac.length) return sameMac.find((device) => device.id === candidate.id) ?? sameMac[0];
  const only = (found) => found.length === 1 ? found[0].device : undefined;
  const sameExport = newer.filter(isSameExport);
  if (sameExport.length) return only(sameExport);
  const sameId = devices.find((device) => device.id === candidate.id && canHaveId(device));
  if (sameId) return sameId;
  // The id of a device that several exports contain is the one of the first file.
  const sameExportedId = isOnlyExported(candidate) ? newer.filter(({ device }) => isOnlyExported(device) && sharesExport(device) && canHaveId(device)) : [];
  if (sameExportedId.length) return only(sameExportedId);
  // A scan can store several devices with one EUI-64 address, because exports give them different ids.
  return candidate.eui64 ? only(newer.filter(({ device }) => origins.get(device).ownEui64 === candidate.eui64 && isPossible(device))) : undefined;
}

/**
 * Adds a device of an earlier scan to the `identified` one, to the one that has
 * its IP address now (`sameAddress`), or as a device of its own.
 */
function mergeDevice(devices, newer, candidate, origins, origin, identified, isGone, sameAddress) {
  const self = devices.find((device) => device.id === "device:self");
  if (candidate.id === "device:self") return { device: self, certain: Boolean(self) };
  if (!identified && isGone) return {};
  const current = identified
    ?? (origin.mac ? devices.find((device) => origins.get(device).mac === origin.mac && !haveDifferentHardware(origins.get(device), origin)) : null)
    ?? (sameAddress && !haveDifferentHardware(origins.get(sameAddress), origin) ? sameAddress : null);
  const certain = Boolean(identified);
  if (current && current === self) return { device: self, certain };
  if (!current) {
    const isUsed = devices.some((device) => device.id === candidate.id);
    return addDevice(devices, isUsed ? { ...candidate, id: unusedDeviceId(candidate, devices) } : candidate, origins, origin);
  }
  origins.set(current, { ...origins.get(current), mac: origins.get(current).mac ?? origin.mac, eui64: origins.get(current).eui64 ?? origin.eui64 });
  // An address that a newer scan found at another device has moved there.
  const kept = (candidate.addresses ?? []).filter((address) => !newer.some((device) => device.addresses.includes(address)));
  current.addresses = unique([...current.addresses, ...kept]);
  current.evidenceIds = unique([...(current.evidenceIds ?? []), ...(candidate.evidenceIds ?? [])]);
  current.sourceKinds = unique([current.source, ...(current.sourceKinds ?? []), candidate.source, ...(candidate.sourceKinds ?? [])].filter(Boolean));
  for (const field of ["name", "manufacturer", "model", "os"]) current[field] ||= candidate[field] ?? null;
  if ((current.role ?? "host") === "host" && candidate.role && candidate.role !== "host") current.role = candidate.role;
  if (confidenceRank(candidate.identityConfidence) > confidenceRank(current.identityConfidence)) {
    current.identityConfidence = candidate.identityConfidence;
  }
  return { device: current, certain };
}

function exportKey(file, id) {
  return JSON.stringify([file, id]);
}

function cloneDevice(device) {
  return {
    ...device,
    addresses: [...(device.addresses ?? [])],
    evidenceIds: [...(device.evidenceIds ?? [])],
    sourceKinds: [...(device.sourceKinds ?? [])],
  };
}

function confidenceRank(value) {
  return ({ weak: 0, inferred: 1, strong: 2, verified: 3 })[value] ?? 0;
}

function findLatest(snapshots, predicate) {
  return [...snapshots].reverse().find(predicate) ?? null;
}

function uniqueById(items) {
  return [...new Map(items.map((item) => [item.id, item])).values()];
}

function unique(values) {
  return [...new Set(values)];
}
