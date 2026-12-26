import test from "node:test";
import assert from "node:assert/strict";
import { applyDamage, completeDatabase, completeSnapshot, damageTo, post } from "./helpers/database-fixture.js";
import { startApp } from "./helpers/web-app.js";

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
  // A service without a device of the same id has no presence record.
  snapshot.controller.services.push({ id: "valueOf", name: "valueOf", kind: "kubernetes-loadbalancer", addresses: ["192.168.50.50"], ports: [] });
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
  assert.ok(topologies.services.nodes.some((node) => node.id === "valueOf"));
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
