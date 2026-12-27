import assert from "node:assert/strict";
import { appendFile, cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createBoushunServer } from "../../src/server.js";

const WEB_DIRECTORY = fileURLToPath(new URL("../../src/web/", import.meta.url));
const VIEWS = ["logical", "physical", "services"];

/** Runs the real web app against a real server. Only the DOM is replaced. */
export async function startApp(t) {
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
    for (const view of VIEWS) {
      app.state.view = view;
      app.state.selected = null;
      app.applyPayload({ payload, history, request: app.state.shownRequest, layoutRevision: app.state.layoutRevision });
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
