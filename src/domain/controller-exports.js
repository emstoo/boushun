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
  const address = device.mac ? normalizeEui64(device.mac) : null;
  return `device:controller:${digest([filePath, device.id ?? null, address])}`;
}

/** Returns a function that finds the evidence of the export file that a device or link was read from. */
export function exportLookup(evidence) {
  const records = new Map((evidence ?? []).filter((record) => record.type === "controller-export").map((record) => [record.id, record]));
  // The collector adds this evidence last. An export can name other evidence before it.
  return (item) => records.get(item.evidenceIds?.findLast((id) => records.has(id)));
}

/** Returns whether two devices come from different export files. A file is undefined for a device of no export. */
export function areOtherFiles(left, right) {
  return Boolean(left && right && left !== right);
}

/** Returns the newest evidence of each controller export, by file path. */
export function lastExports(snapshots = []) {
  return new Map(snapshots.flatMap((snapshot) => snapshot?.evidence ?? [])
    // An import does not require an id.
    .filter((record) => record.type === "controller-export" && typeof record.id === "string").map((record) => [record.source, record]));
}

function linkIdFor(parts) {
  return `link:controller:${digest(parts)}`;
}

function digest(parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}
