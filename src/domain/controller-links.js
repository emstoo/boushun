import { createHash } from "node:crypto";

/**
 * Gives links of one controller export without an id one that depends only on
 * what they connect, so that a regenerated export keeps it. Labels are left out
 * because they can contain changing values such as a link speed. Links that
 * connect the same devices in the same way are numbered in file order.
 */
export function withLinkIds(links, filePath) {
  const counts = new Map();
  return links.map((link) => {
    if (idText(link.id) !== null) return link;
    const connection = [filePath, ...[link.source, link.target, link.layer, link.relation].map(idText)];
    const digest = createHash("sha256").update(JSON.stringify(connection)).digest("hex").slice(0, 16);
    const index = counts.get(digest) ?? 0;
    counts.set(digest, index + 1);
    return { ...link, id: `link:controller:${digest}:${index}` };
  });
}

/** Returns the id of the evidence for the export file that a device or link was read from. The collector adds it last. */
export function exportEvidenceId(item, evidenceIds) {
  return item.evidenceIds?.findLast((id) => evidenceIds.has(id));
}

/** Returns the evidence of the controller exports whose links a snapshot contains. */
export function exportRecords(snapshot) {
  // An import does not check the raw data of evidence.
  return (snapshot?.evidence ?? []).filter((record) => record.type === "controller-export" && Array.isArray(record.raw?.links));
}

/**
 * Reads the controller exports that a snapshot contains. `exports` has the
 * devices and links of each file, including links whose devices the scan did not
 * find. `fileOf` returns the file of a link, and `currentId` the id that
 * `withLinkIds` gives to a stored link.
 */
export function readExports(snapshot) {
  const files = new Map((snapshot?.evidence ?? []).map((record) => [record.id, record.source]));
  const exports = new Map();
  const currentIds = new Map();
  for (const record of exportRecords(snapshot)) {
    const [devices, rawLinks] = [record.raw.devices, record.raw.links].map((list) => Array.isArray(list) ? list.map((item) => item ?? {}) : []);
    const links = withLinkIds(rawLinks, record.source);
    exports.set(record.source, { devices, links: new Map(links.map((link) => [idText(link.id), link])) });
    // Releases up to v0.2.1 derived the id of a link from the digest of the evidence.
    const digest = String(record.id).replace(/^evidence:/, "");
    rawLinks.forEach((link, index) => {
      if (idText(link.id) === null) currentIds.set(`link:controller:${digest}:${index}`, links[index].id);
    });
  }
  return {
    exports,
    fileOf: (link) => files.get(exportEvidenceId(link, files)),
    currentId: (link) => currentIds.get(link.id) ?? link.id,
  };
}

/** Returns whether two versions of an exported link connect the same exported devices. */
export function sameEndpoints(left, right) {
  return idText(left?.source) === idText(right?.source) && idText(left?.target) === idText(right?.target);
}

export function idText(value) {
  return value === null || value === undefined || typeof value === "object" ? null : String(value);
}
