import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { withLinkIds } from "../domain/controller-exports.js";
import { controllerFieldValue } from "../domain/record-schema.js";

/** Imports read-only exports from controller-specific bridge scripts.
 * Schema: { devices: [], links: [], services: [] }. This keeps credentials and
 * vendor API churn outside Boushun while preserving source evidence here.
 * `previousExports` has the evidence of earlier reads by file path. A file that
 * cannot be read keeps that content, so that a bridge script that is writing
 * the file does not make its devices and links disappear.
 */
export async function collectControllerSnapshots(paths, observedAt, previousExports = new Map()) {
  const devices = [];
  const links = [];
  const services = [];
  const evidence = [];
  const warnings = [];
  for (const filePath of paths ?? []) {
    let record;
    try {
      record = await readExport(filePath, observedAt, warnings);
    } catch (error) {
      const previous = previousExports.get(filePath);
      warnings.push(`Controller export ${filePath}: ${readFailure(error)}${previous ? "; the content of the last successful read is used" : ""}`);
      if (!previous) continue;
      // The database can be imported, so its evidence is checked like a file.
      record = { ...previous, raw: normalizeControllerDocument(previous.raw, filePath, warnings) };
    }
    evidence.push(record);
    const withEvidence = (item) => ({ ...item, evidenceIds: [...new Set([...(item.evidenceIds ?? []), record.id])] });
    devices.push(...record.raw.devices.map(withEvidence));
    links.push(...withLinkIds(record.raw.links, filePath).map(withEvidence));
    services.push(...record.raw.services.map(withEvidence));
  }
  return { devices, links, services, evidence, warnings };
}

async function readExport(filePath, observedAt, warnings) {
  const document = JSON.parse(await readFile(filePath, "utf8"));
  if (!document || typeof document !== "object" || Array.isArray(document)) throw new NoObjectError();
  const normalized = normalizeControllerDocument(document, filePath, warnings);
  const sourceTime = Date.parse(document.observedAt);
  const sourceObservedAt = Number.isFinite(sourceTime) && sourceTime <= Date.parse(observedAt) ? new Date(sourceTime).toISOString() : null;
  const digest = createHash("sha256").update(`${sourceObservedAt}\0${filePath}\0${JSON.stringify(normalized)}`).digest("hex").slice(0, 16);
  return { id: `evidence:${digest}`, type: "controller-export", source: filePath, observedAt: sourceObservedAt, retrievedAt: observedAt, sourceObservedAt, summary: `Read a saved controller export; device responses are unconfirmed`, raw: normalized };
}

class NoObjectError extends Error {}

/** Describes a failed read without the parser message, which can quote a credential from the file. */
function readFailure(error) {
  if (error instanceof SyntaxError) return "the file is not valid JSON";
  if (error instanceof NoObjectError) return "the file does not contain a JSON object";
  return error.code ?? "the file could not be processed";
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
  const records = input.flatMap((record) => {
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
  const ids = records.map((record) => record.id ?? null).filter((id) => id !== null);
  if (new Set(ids).size < ids.length) warnings.push(`Controller export ${filePath}: some ${label} have the same id`);
  return records;
}
