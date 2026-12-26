/**
 * Describes the records that an imported database may contain.
 *
 * The read model and the web app use stored records without checking them, so a
 * value that they cannot process must be rejected here. Only fields that a
 * reader depends on are listed; unknown fields are kept and never rejected.
 * Fields that the collectors may leave out or set to null stay optional.
 */

// Snapshot ids are used in URLs and in the file name header of the JSON export.
const PRINTABLE_ASCII = /^[\x20-\x7e]{1,200}$/;

const string = (value, location) => {
  if (typeof value !== "string") throw invalid(location, "a string");
};

// Identifiers and addresses are percent-encoded, which fails on unpaired surrogates.
const identifier = (value, location) => {
  if (typeof value !== "string" || !value.isWellFormed()) throw invalid(location, "a valid Unicode string");
};

// Values that are only displayed. Controller exports may supply numbers.
const text = (value, location) => {
  if (!["string", "number", "boolean"].includes(typeof value)) throw invalid(location, "text");
};

const number = (value, location) => {
  if (typeof value !== "number") throw invalid(location, "a number");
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

const device = record({ id: identifier }, {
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
});

const networkInterface = record({ name: identifier }, {
  mac: string,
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

const link = record({ source: identifier, target: identifier }, {
  id: text,
  layer: string,
  relation: text,
  confidence: text,
  label: text,
  evidenceIds,
});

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
  evidenceIds,
});

const serviceScan = record({ ports: list(number) }, {
  method: string,
  cidr: string,
  endpoints: list(endpoint),
  uncertainEndpoints: list(endpoint),
  outcomeCounts: record({}),
});

const service = record({}, {
  id: identifier,
  name: identifier,
  namespace: identifier,
  kind: string,
  addresses: list(identifier),
  clusterAddresses: list(text),
  ports: list(record({}, { protocol: text, port: text, nodePort: number })),
  evidenceIds,
});

const kubernetesNode = record({ name: identifier }, {
  addresses: list(identifier),
  roles: list(text),
  osImage: text,
  architecture: text,
  conditions: list(record({})),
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
  summary: record({}),
  devices: list(device),
  interfaces: list(networkInterface),
  routes: list(record({}, { destination: string, gateway: string, evidenceId: string })),
  resolver: list(text),
  scanCandidates: list(string),
  evidence: list(evidence),
  explicitLinks: list(link),
  sources: list(record({ id: string }, { status: text, label: text, message: text, observedAt: date })),
  warnings: list(text),
  discovery: record({}, { dhcp: list(announcement), mdns: list(announcement), ssdp: list(announcement) }),
  scan: record({}, {
    method: string,
    cidr: string,
    probes: list(record({ address: identifier }, { result: string, observedAt: date, evidenceId: string })),
  }),
  tcpServices: serviceScan,
  udpServices: serviceScan,
  kubernetes: record({}, {
    retrievedAt: date,
    nodeRetrievedAt: date,
    nodes: list(kubernetesNode),
    services: list(service),
  }),
  snmp: record({}, { observations: list(record({ target: identifier }, { observedAt: date, evidenceIds })) }),
  controller: record({}, { devices: list(record({})), links: list(record({})), services: list(service) }),
  observationChecks: list(observationCheck),
});

const overrides = record({}, {
  devices: recordMap(record({}, { name: string, role: string, tags: list(string) })),
  merges: list(record({ sourceIds: list(string) }, { targetId: identifier, name: string, role: string })),
  splits: list(record({ sourceId: string, targetId: identifier, addresses: list(string) }, { name: string, role: string })),
  audit: list(record({ at: date, action: string }, { details: record({}, { splits: list(record({})) }) })),
});

const interfacePolicies = recordMap(record({}));

export function assertImportableSnapshot(value) {
  if (!isRecord(value) || typeof value.id !== "string" || !PRINTABLE_ASCII.test(value.id)) {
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

export function assertImportableInterfacePolicies(value) {
  describe("Database settings", () => interfacePolicies(value, "interfaces"));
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
