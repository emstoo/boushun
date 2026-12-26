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

/**
 * Reads the link ids of the controller exports that a snapshot contains.
 * `fileOf` returns the export file of a link, `currentId` the id that
 * `withLinkIds` gives to a stored link, and `idsByFile` contains all links of
 * each file, including those whose devices the scan did not find.
 */
export function exportedLinks(snapshot) {
  const files = new Map();
  const idsByFile = new Map();
  const currentIds = new Map();
  for (const record of snapshot?.evidence ?? []) {
    if (record.type !== "controller-export") continue;
    files.set(record.id, record.source);
    // An import does not check the raw data of evidence.
    if (!Array.isArray(record.raw?.links)) continue;
    const ids = withLinkIds(record.raw.links.map((link) => link ?? {}), record.source).map((link) => idText(link.id));
    idsByFile.set(record.source, new Set(ids));
    // Releases up to v0.2.1 derived the id of a link from the digest of the evidence.
    const digest = String(record.id).replace(/^evidence:/, "");
    record.raw.links.forEach((link, index) => {
      if (idText(link?.id) === null) currentIds.set(`link:controller:${digest}:${index}`, ids[index]);
    });
  }
  return {
    idsByFile,
    fileOf: (link) => files.get(link.evidenceIds?.find((id) => files.has(id))),
    currentId: (link) => currentIds.get(link.id) ?? link.id,
  };
}

function idText(value) {
  return value === null || value === undefined || typeof value === "object" ? null : String(value);
}
