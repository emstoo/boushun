/**
 * Describes the records that Boushun stores.
 *
 * The read model and the web app use stored records without checking them, so
 * values that they cannot process must be stopped where data enters: when a
 * database is imported and when a controller export is read. Only fields that a
 * reader depends on are listed; an import keeps unknown fields. Fields that the
 * collectors may leave out or set to null stay optional.
 */

// Fields that must be text for sorting, searching, or percent-encoding, but that
// controller exports and JSON lease files may supply as numbers.
const TEXT_FIELDS = {
  devices: ["id", "name", "interface", "addresses", "evidenceIds"],
  links: ["id", "source", "target", "layer", "evidenceIds"],
  services: ["id", "name", "namespace", "kind", "addresses", "evidenceIds"],
  leases: ["address", "hostname"],
};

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
  name: text,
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
  preset: text,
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

const portFields = { name: text, protocol: text, port: text, nodePort: text };
const port = record({}, portFields);

const serviceFields = {
  id: identifier,
  name: identifier,
  namespace: identifier,
  kind: string,
  addresses: list(identifier),
  clusterAddresses: list(text),
  ports: list(port),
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
    ports: list(number),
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

/** Returns the usable part of a controller export field and whether anything unusable was left out. */
export function controllerFieldValue(kind, field, value) {
  if (value === null) return { value, ignored: false };
  let usable = TEXT_FIELDS[kind].includes(field) ? numbersToText(value) : value;
  if (field === "ports" && Array.isArray(value)) {
    // Bridge data may hold credentials, so only the known port fields are stored.
    usable = value.filter(isUsablePort).map((port) => Object.fromEntries(Object.entries(port).filter(([key]) => Object.hasOwn(portFields, key))));
  }
  if (!passes(CONTROLLER_FIELDS[kind][field], usable)) return { value: undefined, ignored: true };
  return { value: usable, ignored: field === "ports" && usable.length < value.length };
}

/** Returns a value from a lease file as text, or null when it is neither text nor a number. */
export function leaseText(value) {
  const converted = numbersToText(value);
  return typeof converted === "string" ? converted : null;
}

/**
 * Adapts a snapshot from a release that stored controller and lease values
 * unchanged: numeric names and ids become text, and unusable ports are removed.
 */
export function withCurrentTypes(snapshot) {
  if (!isRecord(snapshot)) return snapshot;
  const result = { ...snapshot };
  convertList(result, "devices", (item) => recordWithText("devices", item));
  convertList(result, "explicitLinks", (item) => recordWithText("links", item));
  if (isRecord(snapshot.controller)) {
    result.controller = { ...snapshot.controller };
    convertList(result.controller, "services", (item) => withUsablePorts(recordWithText("services", item)));
  }
  if (isRecord(snapshot.discovery)) {
    result.discovery = { ...snapshot.discovery };
    convertList(result.discovery, "dhcp", (item) => recordWithText("leases", item));
  }
  return result;
}

function convertList(owner, key, convert) {
  if (Array.isArray(owner[key])) owner[key] = owner[key].map(convert);
}

function recordWithText(kind, item) {
  if (!isRecord(item)) return item;
  const numeric = TEXT_FIELDS[kind].filter((field) => [item[field]].flat().some(isNumberOrBoolean));
  return numeric.length ? { ...item, ...Object.fromEntries(numeric.map((field) => [field, numbersToText(item[field])])) } : item;
}

function withUsablePorts(service) {
  return Array.isArray(service?.ports) ? { ...service, ports: service.ports.filter(isUsablePort) } : service;
}

function isUsablePort(value) {
  return passes(port, value);
}

function numbersToText(value) {
  const convert = (item) => (isNumberOrBoolean(item) ? String(item) : item);
  return Array.isArray(value) ? value.map(convert) : convert(value);
}

function isNumberOrBoolean(value) {
  return Number.isFinite(value) || typeof value === "boolean";
}

function passes(check, value) {
  try {
    check(value, "");
    return true;
  } catch (error) {
    if (error.code === "BAD_REQUEST") return false;
    throw error;
  }
}

export function assertImportableSnapshot(value) {
  if (!isRecord(value) || !isSnapshotId(value.id)) {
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

// Snapshot ids become a URL path segment, so they must be encodable and not a dot segment.
function isSnapshotId(value) {
  return typeof value === "string" && value.isWellFormed() && value.length > 0 && value.length <= 200 && ![".", ".."].includes(value);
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
