import { createHash } from "node:crypto";
import { normalizeEui64 } from "./mac.js";

/**
 * Gives links of one controller export without an id one that depends only on
 * what they connect, so that a regenerated export keeps it. Labels are left out
 * because they can contain changing values such as a link speed. Links that
 * connect the same devices in the same way are numbered in file order.
 */
export function withLinkIds(links, filePath) {
  const counts = new Map();
  const used = new Set(links.map((link) => link.id));
  return links.map((link) => {
    if ((link.id ?? null) !== null) return link;
    const id = linkIdFor([filePath, link.source, link.target, link.layer, link.relation]);
    let index = counts.get(id) ?? 0;
    while (used.has(`${id}:${index}`)) index += 1;
    counts.set(id, index + 1);
    return { ...link, id: `${id}:${index}` };
  });
}

/** Returns the id of a link in one file when another file uses its own id for a link between other devices. */
export function linkIdInFile(link, filePath) {
  return linkIdFor([filePath, link.id]);
}

/** Returns an id for a device of one file that has neither a MAC nor an IP address. */
export function deviceIdInFile(device, filePath) {
  const address = normalizeEui64(device.mac);
  return `device:controller:${digest([filePath, device.id ?? null, address])}`;
}

/** Returns a function that finds the evidence of the export file that a device or link was read from. */
export function exportLookup(evidence) {
  // An import does not require an id.
  const records = new Map((evidence ?? []).filter((record) => record.type === "controller-export" && typeof record.id === "string").map((record) => [record.id, record]));
  // The collector adds this evidence last. An export can name other evidence before it.
  return (item) => records.get(item.evidenceIds?.findLast((id) => records.has(id)));
}

/**
 * Returns which device each id of each export file meant in a scan, as records
 * with `file`, `id`, `deviceId`, and the stored `device`. The two are null if the
 * device is not certain, and undefined if the scan did not find it.
 */
export function exportedIdsOf(snapshot) {
  if (snapshot.exportedIds) {
    const devices = new Map((snapshot.devices ?? []).map((device) => [device.id, device]));
    return snapshot.exportedIds.flatMap(({ file, ids }) => ids.map(({ id, deviceId }) => {
      const device = deviceId === undefined ? undefined : devices.get(deviceId) ?? null;
      return { file, id, deviceId: device && deviceId, device };
    }));
  }
  // Releases up to v0.2.1 stored only the evidence of a device. Local devices had another id than in the export.
  const exportOf = exportLookup(snapshot.evidence);
  return (snapshot.devices ?? []).filter((device) => device.source === "controller-export" && exportOf(device))
    .map((device) => ({ file: exportOf(device).source, id: device.id, deviceId: device.id, device }));
}

/** Returns the newest evidence of each controller export, by file path. */
export function lastExports(snapshots = []) {
  return new Map(snapshots.flatMap((snapshot) => snapshot?.evidence ?? [])
    .filter((record) => record.type === "controller-export" && typeof record.id === "string").map((record) => [record.source, record]));
}

/**
 * Returns the ids for which each controller export showed a device in the stored
 * scans, by file path. Each has the last `device`, or null if that is not certain,
 * the `files` that used the id then, and whether it meant several devices (`isShared`).
 */
export function earlierIds(snapshots = []) {
  const found = snapshots.filter(Boolean).flatMap((snapshot) => {
    const items = exportedIdsOf(snapshot).filter(({ device }) => device !== undefined);
    return [...Map.groupBy(items, ({ id }) => id).values()].flatMap((same) => {
      // A device that is not certain counts as its own one.
      const files = new Set(same.map(({ file }) => file)), isShared = new Set(same.map(({ device }) => device ?? {})).size > 1;
      return same.map((item) => ({ ...item, files, isShared }));
    });
  });
  return new Map([...Map.groupBy(found, ({ file }) => file)].map(([file, items]) => [file, new Map(items.map(({ id, device, files, isShared }) => [id, { device, files, isShared }]))]));
}

function linkIdFor(parts) {
  return `link:controller:${digest(parts)}`;
}

function digest(parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}
