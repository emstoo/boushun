import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { controllerFieldValue } from "../domain/record-schema.js";

/** Imports read-only exports from controller-specific bridge scripts.
 * Schema: { devices: [], links: [], services: [] }. This keeps credentials and
 * vendor API churn outside Boushun while preserving source evidence here.
 */
export async function collectControllerSnapshots(paths, observedAt) {
  const devices = [];
  const links = [];
  const services = [];
  const evidence = [];
  const warnings = [];
  for (const filePath of paths ?? []) {
    try {
      const document = JSON.parse(await readFile(filePath, "utf8"));
      const normalized = normalizeControllerDocument(document, filePath, warnings);
      const sourceTime = Date.parse(document.observedAt);
      const sourceObservedAt = Number.isFinite(sourceTime) && sourceTime <= Date.parse(observedAt) ? new Date(sourceTime).toISOString() : null;
      const digest = createHash("sha256").update(`${sourceObservedAt}\0${filePath}\0${JSON.stringify(normalized)}`).digest("hex").slice(0, 16);
      const record = { id: `evidence:${digest}`, type: "controller-export", source: filePath, observedAt: sourceObservedAt, retrievedAt: observedAt, sourceObservedAt, summary: `Read a saved controller export; device responses are unconfirmed`, raw: normalized };
      evidence.push(record);
      devices.push(...normalized.devices.map((item) => ({ ...item, evidenceIds: [...new Set([...(item.evidenceIds ?? []), record.id])] })));
      links.push(...withLinkIds(normalized.links, filePath).map((item) => ({ ...item, evidenceIds: [...new Set([...(item.evidenceIds ?? []), record.id])] })));
      services.push(...normalized.services.map((item) => ({ ...item, evidenceIds: [...new Set([...(item.evidenceIds ?? []), record.id])] })));
    } catch (error) {
      warnings.push(`Controller export ${filePath}: ${readFailure(error)}`);
    }
  }
  return { devices, links, services, evidence, warnings };
}

/** Describes a failed read without the parser message, which can quote a credential from the file. */
function readFailure(error) {
  if (error instanceof SyntaxError) return "the file is not valid JSON";
  return error.code ?? "the file could not be processed";
}

/**
 * Gives links without an id one that depends only on what they connect, so that
 * a regenerated export keeps it. Labels are left out because they can contain
 * changing values such as a link speed.
 */
function withLinkIds(links, filePath) {
  const counts = new Map();
  return links.map((link) => {
    if ((link.id ?? null) !== null) return link;
    const digest = createHash("sha256").update(JSON.stringify([filePath, link.source, link.target, link.layer, link.relation])).digest("hex").slice(0, 16);
    const index = counts.get(digest) ?? 0;
    counts.set(digest, index + 1);
    return { ...link, id: `link:controller:${digest}:${index}` };
  });
}

const DEVICE_FIELDS = ["id", "name", "mac", "addresses", "role", "manufacturer", "model", "state", "interface", "identityConfidence", "evidenceIds"];
const LINK_FIELDS = ["id", "source", "target", "layer", "relation", "confidence", "label", "evidenceIds"];
const SERVICE_FIELDS = ["id", "name", "namespace", "kind", "addresses", "clusterAddresses", "ports", "evidenceIds"];

function normalizeControllerDocument(input, filePath, warnings) {
  const document = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  return {
    devices: normalizeRecords(document.devices, DEVICE_FIELDS, "devices", filePath, warnings),
    links: normalizeRecords(document.links, LINK_FIELDS, "links", filePath, warnings),
    services: normalizeRecords(document.services, SERVICE_FIELDS, "services", filePath, warnings),
  };
}

function normalizeRecords(input, fields, label, filePath, warnings) {
  if (input === undefined) return [];
  if (!Array.isArray(input)) {
    warnings.push(`Controller export ${filePath}: ${label} must be an array`);
    return [];
  }
  return input.flatMap((record) => {
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      warnings.push(`Controller export ${filePath}: ignored an invalid ${label} record`);
      return [];
    }
    return [Object.fromEntries(fields.flatMap((field) => {
      if (!Object.hasOwn(record, field)) return [];
      const { value, ignored } = controllerFieldValue(label, field, structuredClone(record[field]));
      const warning = `Controller export ${filePath}: ignored invalid ${label} ${field} values`;
      if (ignored && !warnings.includes(warning)) warnings.push(warning);
      return value === undefined ? [] : [[field, value]];
    }))];
  });
}
