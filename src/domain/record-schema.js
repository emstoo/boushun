/**
 * Describes the records that Boushun stores.
 *
 * The read model and the web app use stored records without checking them, so
 * values that they cannot process must be stopped where data enters: when a
 * database is imported and when a controller export is read. Only fields that a
 * reader depends on are listed; an import keeps unknown fields. Fields that the
 * collectors may leave out or set to null stay optional.
 */

// Snapshot ids become a URL path segment and the quoted file name of the JSON
// export: printable ASCII without quotes and backslashes, and not a dot segment.
const SNAPSHOT_ID = /^(?!\.{1,2}$)[\x20\x21\x23-\x5b\x5d-\x7e]{1,200}$/;

// Fields that must be text for sorting, searching, or percent-encoding, but that
// controller exports may supply as numbers.
const NUMERIC_TEXT_FIELDS = new Set([
  "id", "name", "source", "target", "layer", "interface", "namespace", "kind", "addresses", "evidenceIds",
]);

const string = (value, location) => {
  if (typeof value !== "string") throw invalid(location, "a string");
};

// Identifiers and addresses are percent-encoded, which fails on unpaired surrogates.
const identifier = (value, location) => {
  if (typeof value !== "string" || !value.isWellFormed()) throw invalid(location, "a valid Unicode string");
};

// Values that are only displayed. Controller exports may supply numbers.
const text = (value, location) => {
  if (!["string", "boolean"].includes(typeof value) && !Number.isFinite(value)) throw invalid(location, "text");
};

// JSON.parse turns a number that is too large into Infinity, which is saved as null.
const number = (value, location) => {
  if (!Number.isFinite(value)) throw invalid(location, "a finite number");
};

// The web app cannot format an invalid date.
const date = (value, location) => {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw invalid(location, "a date string");
};

const list = (check) => (value, location) => {
  if (!Array.isArray(value)) throw invalid(location, "an array");
  value.forEach((item, index) => check(item, `${location}[${index}]`));
};

const record = (required, optional = {}) => (value, location) => {
  assertRecord(value, location);
  for (const [key, check] of Object.entries(required)) check(value[key], join(location, key));
  for (const [key, check] of Object.entries(optional)) {
    if (value[key] !== undefined && value[key] !== null) check(value[key], join(location, key));
  }
};

const recordMap = (check) => (value, location) => {
  assertRecord(value, location);
  for (const [key, item] of Object.entries(value)) check(item, `${location}[${JSON.stringify(key)}]`);
};

const evidenceIds = list(string);

const deviceFields = {
  id: identifier,
  name: string,
  addresses: list(identifier),
  mac: identifier,
  interface: identifier,
  state: text,
  role: text,
  manufacturer: text,
  model: text,
  os: text,
  identityConfidence: text,
  source: text,
  sourceKinds: list(text),
  tags: list(text),
  retrievedAt: date,
  evidenceIds,
};

const networkInterface = record({ name: identifier }, {
  mac: identifier,
  state: text,
  addresses: list(record({ address: identifier }, { cidr: identifier, evidenceId: string })),
});

const evidence = record({ type: string }, {
  id: string,
  source: text,
  summary: text,
  observedAt: date,
  retrievedAt: date,
  sourceObservedAt: date,
});

const linkFields = {
  id: text,
  source: identifier,
  target: identifier,
  layer: string,
  relation: text,
  confidence: text,
  label: text,
  addresses: list(text),
  evidenceIds,
};

const announcement = record({}, {
  address: text,
  responderAddress: identifier,
  hostname: string,
  name: string,
  manufacturer: text,
  model: text,
  source: text,
  observedAt: date,
  evidenceIds,
});

const endpoint = record({ address: identifier, port: number }, {
  state: string,
  service: text,
  serviceConfidence: text,
  observedAt: date,
  latencyMs: number,
  responseBytes: number,
  probesSent: number,
  evidenceIds,
});

const serviceScan = record({ ports: list(number) }, {
  method: string,
  cidr: string,
  targetCount: number,
  portCount: number,
  attemptCount: number,
  openCount: number,
  uncertainCount: number,
  endpoints: list(endpoint),
  uncertainEndpoints: list(endpoint),
  outcomeCounts: record({}),
});

const serviceFields = {
  id: identifier,
  name: identifier,
  namespace: identifier,
  kind: string,
  addresses: list(identifier),
  clusterAddresses: list(text),
  ports: list(record({}, { protocol: text, port: text, nodePort: text })),
  evidenceIds,
};

const kubernetesNode = record({ name: identifier }, {
  addresses: list(identifier),
  roles: list(text),
  osImage: text,
  architecture: text,
  conditions: list(record({}, { type: text, status: text, lastHeartbeatTime: text })),
  evidenceIds,
});

const observationCheck = record({
  method: string,
  retrievedAt: date,
  ports: list(number),
  responses: list(record({ method: string, address: identifier }, { port: number, respondedAt: date, evidenceIds })),
}, {
  cidr: string,
  addresses: list(string),
});

const snapshot = record({}, {
  profile: string,
  hostname: text,
  retrievedAt: date,
  summary: record({}, { deviceCount: number }),
  devices: list(record({ id: identifier }, deviceFields)),
  interfaces: list(networkInterface),
  routes: list(record({}, { destination: string, gateway: string, evidenceId: string })),
  resolver: list(text),
  scanCandidates: list(string),
  evidence: list(evidence),
  explicitLinks: list(record({ source: identifier, target: identifier }, linkFields)),
  sources: list(record({ id: string }, { status: text, label: text, message: text, recordCount: number, observedAt: date })),
  warnings: list(text),
  discovery: record({}, { dhcp: list(announcement), mdns: list(announcement), ssdp: list(announcement) }),
  scan: record({}, {
    method: string,
    cidr: string,
    responsiveCount: number,
    probes: list(record({ address: identifier }, { result: string, observedAt: date, evidenceId: string })),
  }),
  tcpServices: serviceScan,
  udpServices: serviceScan,
  kubernetes: record({}, {
    retrievedAt: date,
    nodeRetrievedAt: date,
    nodes: list(kubernetesNode),
    services: list(record({}, serviceFields)),
  }),
  snmp: record({}, { observations: list(record({ target: identifier }, { observedAt: date, evidenceIds })) }),
  controller: record({}, { devices: list(record({})), links: list(record({})), services: list(record({}, serviceFields)) }),
  observationChecks: list(observationCheck),
});

const overrides = record({}, {
  devices: recordMap(record({}, { name: string, role: string, tags: list(string) })),
  merges: list(record({ sourceIds: list(string) }, { targetId: identifier, name: string, role: string })),
  splits: list(record({ sourceId: string, targetId: identifier, addresses: list(string) }, { name: string, role: string })),
  audit: list(record({ at: date, action: string }, { details: record({}, { id: text, targetId: text, splits: list(record({})) }) })),
});

// The store checks the meaning of schedules and notifications when it sanitizes them.
const settings = record({}, {
  interfaces: recordMap(record({})),
  serviceSchedules: list(record({}, { id: identifier, intervalMinutes: text })),
});

const notifications = list(record({}, { address: text, port: text }));

const CONTROLLER_FIELDS = { devices: deviceFields, links: linkFields, services: serviceFields };

/** Returns the value to store for a controller export field, or undefined when no reader can use it. */
export function controllerFieldValue(kind, field, value) {
  if (value === null) return null;
  const converted = NUMERIC_TEXT_FIELDS.has(field) ? numbersToText(value) : value;
  try {
    CONTROLLER_FIELDS[kind][field](converted, field);
    return converted;
  } catch (error) {
    if (error.code === "BAD_REQUEST") return undefined;
    throw error;
  }
}

/** Converts numeric names and ids that releases up to v0.2.1 stored from controller exports. */
export function withTextIdentifiers(snapshot) {
  if (!isRecord(snapshot)) return snapshot;
  const result = { ...snapshot };
  for (const key of ["devices", "explicitLinks"]) if (Array.isArray(result[key])) result[key] = result[key].map(recordWithText);
  if (Array.isArray(result.controller?.services)) {
    result.controller = { ...result.controller, services: result.controller.services.map(recordWithText) };
  }
  return result;
}

function recordWithText(value) {
  if (!isRecord(value)) return value;
  const result = { ...value };
  for (const field of NUMERIC_TEXT_FIELDS) if (Object.hasOwn(result, field)) result[field] = numbersToText(result[field]);
  return result;
}

function numbersToText(value) {
  const convert = (item) => (["number", "boolean"].includes(typeof item) ? String(item) : item);
  return Array.isArray(value) ? value.map(convert) : convert(value);
}

export function assertImportableSnapshot(value) {
  if (!isRecord(value) || typeof value.id !== "string" || !SNAPSHOT_ID.test(value.id)) {
    throw badRequest("Every snapshot must have a valid id");
  }
  if (typeof value.observedAt !== "string" || !Number.isFinite(Date.parse(value.observedAt))) {
    throw badRequest(`Snapshot ${value.id} has an invalid observedAt value`);
  }
  describe(`Snapshot ${value.id}`, () => snapshot(value, ""));
}

export function assertImportableOverrides(value) {
  describe("Database overrides", () => overrides(value, ""));
}

export function assertImportableSettings(value) {
  describe("Database settings", () => settings(value, ""));
}

export function assertImportableNotifications(value) {
  describe("Database", () => notifications(value, "notifications"));
}

function describe(subject, check) {
  try {
    check();
  } catch (error) {
    if (error.code === "BAD_REQUEST") error.message = `${subject} ${error.message}`;
    throw error;
  }
}

function assertRecord(value, location) {
  if (!isRecord(value)) throw invalid(location, "an object");
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function join(location, key) {
  return location ? `${location}.${key}` : key;
}

function invalid(location, expected) {
  return badRequest(`${location} must be ${expected}`);
}

function badRequest(message) {
  const error = new Error(message);
  error.code = "BAD_REQUEST";
  return error;
}
