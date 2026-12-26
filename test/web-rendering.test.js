import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createBoushunServer } from "../src/server.js";
import { applyDamage, completeDatabase, completeSnapshot, damageTo, post } from "./helpers/database-fixture.js";

const WEB_DIRECTORY = fileURLToPath(new URL("../src/web/", import.meta.url));
const VIEWS = ["logical", "physical", "services"];
const DAMAGE_PER_IMPORT = 8;

test("[DB-06, DB-08] an accepted import can be rendered, read, and imported again", async (t) => {
  const { baseUrl, render } = await startApp(t);
  const database = completeDatabase([completeSnapshot("snapshot:previous", 0), completeSnapshot("snapshot:newest", 1)]);
  // The web app shows the newest snapshot, so only that one is damaged.
  const [previous, newest] = database.snapshots;
  const databaseWith = (snapshot) => ({ ...database, snapshots: [previous, snapshot] });
  const { snapshots, version, ...manualData } = database;
  const targets = [
    [newest, databaseWith],
    [{ observationChecks: await observationChecks(baseUrl, database) }, (checks) => databaseWith({ ...newest, ...checks })],
    [manualData, (damaged) => ({ ...database, ...damaged })],
  ];

  const importAndRender = async (candidate, label) => {
    const imported = await post(`${baseUrl}/api/database/import`, { database: candidate, confirmation: "IMPORT" });
    assert.equal(imported.status, 200, `${label}: ${await imported.text()}`);
    try {
      await render();
    } catch (error) {
      throw new Error(`Rendering failed after ${label}: ${error.stack}`, { cause: error });
    }
    const exported = await (await fetch(`${baseUrl}/api/database/export`)).json();
    const preview = await post(`${baseUrl}/api/database/import/preview`, { database: exported });
    assert.equal(preview.status, 200, `Importing the export again failed after ${label}: ${await preview.text()}`);
  };
  for (const [original, complete] of targets) {
    await importAndRender(complete(original), "an undamaged import");
    const accepted = [];
    for (const change of damageTo(original)) {
      const response = await post(`${baseUrl}/api/database/import/preview`, { database: complete(applyDamage(original, [change])) });
      const { error } = await response.json();
      assert.ok([200, 400].includes(response.status), `${change.label}: preview returned ${response.status} ${error}`);
      if (response.status === 200) accepted.push(change);
    }
    assert.ok(accepted.length > 5, `${accepted.length} accepted`);
    for (const batch of independentBatches(accepted)) {
      await importAndRender(complete(applyDamage(original, batch)), batch.map(({ label }) => label).join(", "));
    }
  }
});

test("[DB-08, TOP-12] identifiers named after object members are rendered like any other", async (t) => {
  const { baseUrl, render } = await startApp(t);
  const snapshot = completeSnapshot("snapshot:members", 1);
  const names = ["__proto__", "constructor", "toString"];
  names.forEach((id, index) => {
    const address = `192.168.50.${60 + index}`;
    snapshot.devices.push({ id, role: id, addresses: [address] });
    snapshot.scan.probes.push({ address, result: "response", observedAt: snapshot.observedAt });
    snapshot.controller.services.push({ id, name: id, kind: "kubernetes-loadbalancer", addresses: ["192.168.50.50"], ports: [] });
  });
  const imported = await post(`${baseUrl}/api/database/import`, { database: { version: 2, snapshots: [snapshot] }, confirmation: "IMPORT" });
  assert.equal(imported.status, 200, await imported.text());
  const { topologies } = await render();
  for (const view of ["logical", "services"]) {
    const ids = topologies[view].nodes.map((node) => node.id);
    assert.deepEqual(names.filter((id) => !ids.includes(id)), [], `${view} nodes`);
  }
});

async function observationChecks(baseUrl, database) {
  const imported = await post(`${baseUrl}/api/database/import`, { database, confirmation: "IMPORT" });
  assert.equal(imported.status, 200, await imported.text());
  const state = await (await fetch(`${baseUrl}/api/state`)).json();
  return state.snapshot.observationChecks.filter((check) => check.method === "tcp-connect");
}

// Damage to separate fields can share an import, which keeps the number of imports low.
function independentBatches(changes) {
  const overlaps = (left, right) => left.keys.every((key, index) => index >= right.keys.length || key === right.keys[index]);
  const batches = [];
  for (const change of changes) {
    const batch = batches.find((items) => items.length < DAMAGE_PER_IMPORT && !items.some((item) => overlaps(item, change)));
    if (batch) batch.push(change);
    else batches.push([change]);
  }
  return batches;
}

/** Runs the real web app against a real server. Only the DOM is replaced. */
async function startApp(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boushun-web-rendering-"));
  const { server } = await createBoushunServer({ host: "127.0.0.1", port: 0, dataDirectory: path.join(directory, "data"), startScheduler: false, demo: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const originals = { document: globalThis.document, window: globalThis.window, fetch: globalThis.fetch };
  t.after(async () => {
    Object.assign(globalThis, originals);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });

  globalThis.document = domStub();
  globalThis.window = domStub();
  globalThis.fetch = (route, options) => originals.fetch(String(route).startsWith("/") ? `${baseUrl}${route}` : route, options);
  // The app is a page script without exports, so the test loads a copy that has them.
  const webDirectory = path.join(directory, "web");
  await cp(WEB_DIRECTORY, webDirectory, { recursive: true });
  await appendFile(path.join(webDirectory, "app.js"), "\nexport { applyPayload, macTimelineEntry, openDetail, state };\n");
  await appendFile(path.join(directory, "package.json"), '{"type":"module"}\n');
  const app = await import(pathToFileURL(path.join(webDirectory, "app.js")).href);
  assert.ok(app.state.payload, "the app loaded the demo state");

  const get = async (pathname) => {
    const response = await fetch(pathname);
    const body = await response.text();
    assert.equal(response.status, 200, `${pathname}: ${body.slice(0, 200)}`);
    return body;
  };
  const render = async () => {
    const [payload, history, database, timeline] = (await Promise.all([
      "/api/state", "/api/history", "/api/database", "/api/mac-timelines/02:00:00:00:00:01",
      "/api/mac-timelines", "/api/export", "/api/export/inventory.csv", "/api/export/ports.csv",
    ].map(get))).slice(0, 4).map((body) => JSON.parse(body));
    payload.database = database.summary;
    app.state.history = history;
    for (const view of VIEWS) {
      app.state.view = view;
      app.state.selected = null;
      app.applyPayload(payload);
      const topology = payload.topologies[view];
      for (const node of [...topology.nodes, ...topology.unplacedNodes]) app.openDetail(node, "node");
      for (const link of topology.links) app.openDetail(link, "link");
    }
    timeline.entries.forEach(app.macTimelineEntry);
    // Controls put these identifiers in request paths.
    for (const { id } of [...payload.inventory.devices, ...payload.serviceSchedules, ...history]) encodeURIComponent(id);
    for (const { name } of payload.interfaceControls) encodeURIComponent(name);
    return payload;
  };
  return { baseUrl, render };
}

// Accepts every DOM operation, but converts values to text as the DOM does and
// rejects coordinates that a browser cannot draw.
function domStub() {
  const members = new Map();
  const accept = (values) => {
    for (const value of values) if (value !== null && typeof value === "object") String(value);
    if (["viewBox", "transform", "d"].includes(values[0]) && /NaN|undefined/.test(values[1])) {
      throw new Error(`Invalid ${values[0]}: ${values[1]}`);
    }
  };
  return new Proxy(function () {}, {
    get(_, key) {
      if (key === Symbol.toPrimitive) return () => 0;
      if (key === Symbol.iterator) return function* () {};
      if (key === "then") return undefined;
      if (key === "getAttribute") return () => "0 0 10 10";
      if (!members.has(key)) members.set(key, domStub());
      return members.get(key);
    },
    set(_, key, value) {
      accept([key, value]);
      members.set(key, value);
      return true;
    },
    apply(_, __, values) {
      accept(values);
      return domStub();
    },
    construct: () => domStub(),
  });
}
