import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { completeDatabase, completeSnapshot, post } from "./helpers/database-fixture.js";
import { startApp } from "./helpers/web-app.js";

const SOURCE = new URL("../src/", import.meta.url);
const READER_DIRECTORIES = ["domain/", "topology/", "web/"];

// The other import tests damage fields that the fixture has. This one adds every
// property name that a reader mentions to every record, which finds fields that
// are read but missing from both the fixture and the record schema.
test("[DB-08] a field that is read but unknown to the import checks cannot break the app", async (t) => {
  const { baseUrl, render } = await startApp(t);
  const names = await propertyNamesInReaders();
  assert.ok(names.includes("addresses") && names.length > 300, `${names.length} names`);
  const newest = completeSnapshot("snapshot:newest", 1);
  // The previous snapshot has a response with a port, which later checks must cover, and nothing else to compare with.
  const previous = {
    id: "snapshot:previous",
    observedAt: "2026-01-01T00:00:00.000Z",
    observationChecks: [{ method: "icmp-echo", retrievedAt: "2026-01-01T00:00:00.000Z", ports: [80], responses: [{ method: "icmp-echo", address: "192.168.50.1", port: 80 }] }],
  };
  const database = completeDatabase([previous, newest]);
  const { snapshots, ...manualData } = database;
  const paths = [...recordsIn(newest).map((keys) => ["snapshots", 1, ...keys]), ...recordsIn(manualData).filter((keys) => keys.length)];

  for (const value of [{ toString: null }, 5]) {
    for (const keys of paths) {
      const record = keys.reduce((current, key) => current[key], database);
      let added = names.filter((name) => !Object.hasOwn(record, name));
      const withAddedFields = () => {
        const copy = JSON.parse(JSON.stringify(database));
        const target = keys.reduce((current, key) => current[key], copy);
        for (const name of added) target[name] = value;
        return copy;
      };
      // Leave out the fields that the checks reject; the others must be harmless.
      for (;;) {
        const response = await post(`${baseUrl}/api/database/import/preview`, { database: withAddedFields() });
        const { error } = await response.json();
        if (response.status === 200) break;
        const rejected = added.find((name) => error.includes(`${name} must be`) || error.includes(`${name}[0] must be`) || error.includes(`["${name}"] must be`));
        assert.ok(response.status === 400 && rejected, `${keys.join(".")}: ${response.status} ${error}`);
        added = added.filter((name) => name !== rejected);
      }
      const label = `unlisted fields of ${keys.join(".")} set to ${JSON.stringify(value)}`;
      const imported = await post(`${baseUrl}/api/database/import`, { database: withAddedFields(), confirmation: "IMPORT" });
      assert.equal(imported.status, 200, `${label}: ${await imported.text()}`);
      await assert.doesNotReject(render(), label);
    }
  }
});

async function propertyNamesInReaders() {
  const files = [new URL("server.js", SOURCE)];
  for (const directory of READER_DIRECTORIES) {
    for (const name of await readdir(new URL(directory, SOURCE))) {
      if (name.endsWith(".js")) files.push(new URL(`${directory}${name}`, SOURCE));
    }
  }
  const text = (await Promise.all(files.map((file) => readFile(file, "utf8")))).join("\n");
  const names = new Set([...text.matchAll(/\.([a-zA-Z_]\w*)/g)].map((match) => match[1]));
  return [...names].filter((name) => !(name in Object.prototype));
}

// The first element stands for its array; the elements share one shape.
function recordsIn(value, prefix = []) {
  if (value === null || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.length ? recordsIn(value[0], [...prefix, 0]) : [];
  return [prefix, ...Object.entries(value).flatMap(([key, item]) => recordsIn(item, [...prefix, key]))];
}
