import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { collectControllerSnapshots } from "../src/collectors/controller.js";
import { lastExports, withLinkIds } from "../src/domain/controller-exports.js";

test("[EXT-06, EXT-08, API-11] controller exports retain schema fields without exposing out-of-schema markers", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boushun-controller-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const exportPath = path.join(directory, "controller.json");
  const marker = "TEST_SECRET_MARKER_DO_NOT_EXPOSE";
  await writeFile(exportPath, JSON.stringify({
    token: marker,
    devices: [{
      id: "device:ap-1",
      name: "AP",
      mac: "00:11:22:33:44:55",
      addresses: ["192.168.50.20"],
      role: "access-point",
      vendorCredential: marker,
    }],
    links: [{ source: "device:switch-1", target: "device:ap-1", relation: "controller-uplink", privateData: marker }],
    services: [{ id: "service:web", name: "Web", ports: [{ protocol: "TCP", port: 443, password: marker }], password: marker }],
  }));

  const result = await collectControllerSnapshots([exportPath], "2026-08-31T00:00:00.000Z");
  assert.equal(result.devices[0].name, "AP");
  assert.equal(result.links[0].relation, "controller-uplink");
  assert.equal(result.services[0].ports[0].port, 443);
  assert.equal(result.evidence[0].raw.devices[0].vendorCredential, undefined);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(marker));
});

test("[EXT-06] a missing, invalid, or future time of a controller export is unknown", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boushun-controller-time-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const exportPath = path.join(directory, "controller.json");
  for (const [observedAt, expected] of [[undefined, null], ["yesterday", null], ["2026-08-31T00:00:01.000Z", null], ["2026-08-30T00:00:00Z", "2026-08-30T00:00:00.000Z"]]) {
    await writeFile(exportPath, JSON.stringify({ observedAt }));
    const { evidence } = await collectControllerSnapshots([exportPath], "2026-08-31T00:00:00.000Z");
    assert.equal(evidence[0].sourceObservedAt, expected);
  }
});

test("[EXT-07] malformed controller fields do not discard valid fields or other files", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boushun-controller-partial-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const partialPath = path.join(directory, "partial.json");
  const malformedPath = path.join(directory, "malformed.json");
  await writeFile(partialPath, JSON.stringify({ devices: {}, links: [{ source: "device:a", target: "device:b" }], services: [] }));
  await writeFile(malformedPath, "{");

  const result = await collectControllerSnapshots([partialPath, malformedPath], "2026-08-31T00:00:00.000Z");
  assert.equal(result.devices.length, 0);
  assert.equal(result.links.length, 1);
  assert.equal(result.evidence.length, 1);
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings[0], /devices must be an array/);
});

test("[EXT-06, EXT-07] controller fields are stored as text or ignored when no reader can use them", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boushun-controller-types-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const exportPath = path.join(directory, "types.json");
  await writeFile(exportPath, JSON.stringify({
    devices: [
      { id: 7, name: 123, mac: "02:00:00:00:00:07", addresses: ["192.168.50.7"], model: 9, role: { kind: "host" } },
      { id: "device:b", name: null, addresses: ["192.168.50.8"], role: ["host"] },
    ],
    links: [{ source: 7, target: "device:b", layer: 2 }],
    services: [{ id: 12, name: 53, ports: 5 }, { id: "service:b", ports: [443, { port: 80, nodePort: "30080", protocol: {} }, { port: 53, protocol: "UDP" }] }],
  }));

  const result = await collectControllerSnapshots([exportPath], "2026-08-31T00:00:00.000Z");
  const [first, second] = result.devices.map(({ evidenceIds, ...device }) => device);
  assert.deepEqual(first, { id: "7", name: "123", mac: "02:00:00:00:00:07", addresses: ["192.168.50.7"], model: 9 });
  assert.deepEqual(second, { id: "device:b", name: null, addresses: ["192.168.50.8"] });
  assert.equal(result.links[0].source, "7");
  assert.equal(result.links[0].layer, "2");
  assert.equal(result.services[0].id, "12");
  assert.equal(result.services[0].name, "53");
  assert.equal(Object.hasOwn(result.services[0], "ports"), false);
  assert.deepEqual(result.services[1].ports, [{ protocol: "UDP", port: 53 }]);
  assert.deepEqual(result.warnings, [
    `Controller export ${exportPath}: ignored invalid devices role values`,
    `Controller export ${exportPath}: ignored invalid services ports values`,
  ]);
});

test("[EXT-06, EXT-07] a controller value of false is not a name, and one unusable list item does not discard the list", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boushun-controller-lists-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const exportPath = path.join(directory, "lists.json");
  await writeFile(exportPath, JSON.stringify({
    devices: [{ id: "device:a", name: false, addresses: ["192.168.50.7", {}, null] }, { id: false, name: true, mac: false, addresses: "192.168.50.8" }, { id: "device:b", addresses: [null] }],
    links: [{ source: false, target: "device:a", layer: false }],
    services: [{ id: "service:a", name: "cam\ud83d", addresses: ["192.168.50.7", null], clusterAddresses: [{}, false] }],
  }));

  const result = await collectControllerSnapshots([exportPath], "2026-08-31T00:00:00.000Z");
  const [device, unnamed] = result.devices;
  // An id is a reference, so the device and its links must keep the same one.
  assert.deepEqual([unnamed.id, unnamed.name, unnamed.addresses, result.links[0].source, result.links[0].layer], ["false", "true", ["192.168.50.8"], "false", "false"]);
  assert.equal(device.name, null);
  assert.deepEqual(device.addresses, ["192.168.50.7"]);
  const [service] = result.services;
  assert.equal(service.name, "cam\ufffd");
  assert.deepEqual([service.addresses, service.clusterAddresses], [["192.168.50.7"], []]);
  // Only values that cannot be used cause a warning, not values that mean "unknown".
  assert.deepEqual(result.warnings, ["devices addresses", "services clusterAddresses"]
    .map((field) => `Controller export ${exportPath}: ignored invalid ${field} values`));
});

test("[EXT-07, EXT-08] a syntax error in a controller export never puts file content into the warning", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boushun-controller-syntax-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const marker = "TEST_SECRET_MARKER";
  const exportPath = path.join(directory, "syntax.json");
  const missingPath = path.join(directory, "missing.json");
  for (const text of [marker, `{"token":"${marker}"`, `{"token":"a" ${marker}}`, `{"token":${marker}}`]) {
    await writeFile(exportPath, text);
    const result = await collectControllerSnapshots([exportPath, missingPath], "2026-08-31T00:00:00.000Z");
    assert.deepEqual(result.warnings, [
      `Controller export ${exportPath}: the file is not valid JSON`,
      `Controller export ${missingPath}: ENOENT`,
    ]);
  }
});

test("[EXT-06] controller links without an id keep the same id when the export is regenerated", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boushun-controller-link-ids-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const exportPath = path.join(directory, "links.json");
  const link = { source: "device:switch-1", target: "device:ap-1", layer: "l2", relation: "controller-uplink" };
  const collect = async (observedAt, links) => {
    await writeFile(exportPath, JSON.stringify({ observedAt, devices: [{ id: "device:ap-1", name: observedAt }], links }));
    return (await collectControllerSnapshots([exportPath], "2026-08-31T00:00:00.000Z")).links.map((item) => item.id);
  };

  const first = await collect("2026-08-30T00:00:00.000Z", [
    { ...link, label: "port 8" }, { ...link, label: "port 9" }, { ...link, target: "device:ap-2" }, { ...link, id: "link:named" },
    { ...link, layer: "l3" }, { ...link, relation: "wireless" },
  ]);
  assert.equal(new Set(first).size, 6);
  assert.equal(first[3], "link:named");
  const second = await collect("2026-08-30T01:00:00.000Z", [
    { ...link, relation: "wireless" }, { ...link, layer: "l3" }, { ...link, target: "device:ap-2" }, { ...link, label: "port 8, 1 Gbps", confidence: "strong" }, { ...link, label: "port 9" },
  ]);
  assert.deepEqual(second, [first[5], first[4], first[2], first[0], first[1]]);
  // Two controllers can use the same ids for different devices.
  const otherPath = path.join(directory, "other.json");
  await writeFile(otherPath, JSON.stringify({ links: [link] }));
  const both = await collectControllerSnapshots([exportPath, otherPath], "2026-08-31T00:00:00.000Z");
  assert.equal(new Set(both.links.map((item) => item.id)).size, both.links.length);
});

test("[EXT-06] a generated link id is not the one that another link of the export has", () => {
  const [{ id }] = withLinkIds([{ source: "a", target: "b" }], "/exports/a.json");
  const links = [{ source: "a", target: "b" }, { id, source: "c", target: "d" }, { source: "a", target: "b" }];
  const ids = withLinkIds(links, "/exports/a.json").map((link) => link.id);
  assert.equal(ids[1], id);
  assert.equal(new Set(ids).size, 3);
});

test("[EXT-06, EXT-07] a controller export that cannot be read keeps the content of its last successful read", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boushun-controller-previous-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const exportPath = path.join(directory, "export.json");
  const otherPath = path.join(directory, "other.json");
  const write = (file, name) => writeFile(file, JSON.stringify({ devices: [{ id: 7, name }], links: [{ source: 7, target: "b" }], services: [{ id: "s", name }] }));
  const scans = [];
  const collect = async (minute) => {
    const result = await collectControllerSnapshots([exportPath, otherPath], `2026-08-31T00:0${minute}:00.000Z`, lastExports(scans));
    scans.push({ evidence: result.evidence });
    return result;
  };

  await write(exportPath, "first");
  await write(otherPath, "other");
  await collect(1);
  await write(exportPath, "second");
  const read = await collect(2);
  await writeFile(exportPath, "{");
  // Two failed reads in a row keep the content and the time of the read that succeeded.
  await collect(3);
  const failed = await collect(4);
  assert.deepEqual(failed.devices.map((device) => device.name), ["second", "other"]);
  for (const key of ["devices", "links", "services"]) assert.deepEqual(failed[key], read[key]);
  assert.deepEqual(failed.evidence.map((record) => record.retrievedAt), ["2026-08-31T00:02:00.000Z", "2026-08-31T00:04:00.000Z"]);
  assert.deepEqual(failed.warnings, [`Controller export ${exportPath}: the file is not valid JSON; the content of the last successful read is used`]);
  await write(exportPath, "third");
  assert.deepEqual((await collect(5)).devices.map((device) => device.name), ["third", "other"]);

  // A file without a JSON object is not an empty export.
  for (const text of ["[]", "null", "5", '"text"']) {
    await writeFile(exportPath, text);
    const result = await collect(6);
    assert.deepEqual(result.devices.map((device) => device.name), ["third", "other"]);
    assert.deepEqual(result.warnings, [`Controller export ${exportPath}: the file does not contain a JSON object; the content of the last successful read is used`]);
  }

  // The evidence of an imported database can contain anything.
  assert.equal(lastExports([{ evidence: [{ type: "controller-export", source: exportPath, raw: {} }] }]).size, 0);
  await writeFile(exportPath, "{");
  const damaged = { devices: 5, links: [null, { source: { toString: null } }] };
  const ignored = ["devices must be an array", "ignored an invalid links record", "ignored invalid links source values"];
  for (const [raw, warnings] of [[undefined, []], [null, []], ["text", []], [damaged, ignored]]) {
    const previous = new Map([[exportPath, { id: "evidence:x", type: "controller-export", source: exportPath, raw }]]);
    const result = await collectControllerSnapshots([exportPath], "2026-08-31T00:00:00.000Z", previous);
    assert.deepEqual(result.devices, []);
    assert.deepEqual(result.warnings.slice(1), warnings.map((text) => `Controller export ${exportPath}: ${text}`));
  }
});

test("[EXT-07] repeated ids in one controller export cause a warning", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boushun-controller-repeated-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const exportPath = path.join(directory, "export.json");
  await writeFile(exportPath, JSON.stringify({ devices: [{ id: 7 }, { id: "7" }, {}, {}], links: [{ source: "7", target: "b" }, { source: "7", target: "b" }] }));
  const result = await collectControllerSnapshots([exportPath], "2026-08-31T00:00:00.000Z");
  const sameId = `Controller export ${exportPath}: some devices have the same id`;
  assert.deepEqual(result.warnings, [sameId]);
  // The content is still used if the next read fails, and so is the warning.
  await writeFile(exportPath, "{");
  const failed = await collectControllerSnapshots([exportPath], "2026-08-30T00:02:00.000Z", lastExports([{ evidence: result.evidence }]));
  assert.deepEqual(failed.warnings, [`Controller export ${exportPath}: the file is not valid JSON; the content of the last successful read is used`, sameId]);
});
