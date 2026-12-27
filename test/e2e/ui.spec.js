import { expect, test } from "@playwright/test";
import { startSyntheticDemoServer } from "./demo-server.js";

let demo;

test.beforeEach(async () => {
  demo = await startSyntheticDemoServer();
});

test.afterEach(async () => {
  await demo.close();
  demo = null;
});

async function openDemo(page) {
  await page.clock.setFixedTime(demo.demoTime);
  await page.goto(demo.baseURL);
  await expect(page.getByRole("link", { name: "Boushun home" })).toBeVisible();
  await expect(page.getByText("Demo mode", { exact: true })).toBeVisible();
}

test("[UI-01, UI-02] synthetic demo exposes every primary screen", async ({ page }) => {
  await openDemo(page);
  const screens = [
    ["Topology", "Network map"],
    ["Open ports", "Open ports"],
    ["Inventory", "Device inventory"],
    ["Evidence", "Evidence ledger"],
    ["Sources", "Data sources"],
    ["History", "History timeline"],
    ["Automation", "Automation"],
    ["Database", "Database"],
  ];

  for (const [navigation, heading] of screens) {
    await page.locator(`.nav-item[data-section]`, { hasText: navigation }).click();
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
  }
});

test("[MTL-11, MTL-12] MAC history is searchable from History and reachable from Inventory", async ({ page }) => {
  await openDemo(page);
  await page.locator('.nav-item[data-section="history"]').click();
  await page.getByLabel("History view").selectOption("mac");
  await page.locator("#mac-timeline-selector").fill("02:00:00:00:00:30");
  await expect(page.locator("#mac-timeline-summary")).toContainText("storage.demo.test");
  await expect(page.locator("#mac-timeline-summary")).toContainText("Locally administered");
  await expect(page.locator("#mac-timeline-list .mac-timeline-entry")).toHaveCount(1);
  await expect(page.locator("#mac-timeline-list")).toContainText("192.168.50.30");
  await expect(page.locator("#mac-timeline-list")).not.toContainText(/offline|disconnected/i);

  await page.locator("#mac-timeline-selector").fill("");
  await expect(page.locator("#mac-timeline-summary")).toBeHidden();
  await expect(page.locator("#mac-timeline-list .mac-timeline-entry")).toHaveCount(0);

  await page.locator("#mac-timeline-selector").fill("020000000030");
  await expect(page.locator("#mac-timeline-selector")).toHaveValue("02:00:00:00:00:30");
  await expect(page.locator("#mac-timeline-summary")).toContainText("storage.demo.test");

  await page.locator("#mac-timeline-selector").fill("02-00-00-00-00-99");
  await expect(page.locator("#mac-timeline-selector")).toHaveValue("02:00:00:00:00:99");
  await expect(page.locator("#mac-timeline-summary")).toBeHidden();
  await expect(page.locator("#mac-timeline-status")).toContainText("No retained history was found");

  await page.locator("#mac-timeline-selector").fill("02-00-00-00-00-30");
  await expect(page.locator("#mac-timeline-selector")).toHaveValue("02:00:00:00:00:30");
  await expect(page.locator("#mac-timeline-summary")).toContainText("storage.demo.test");

  await page.locator('.nav-item[data-section="inventory"]').click();
  await page.locator("#inventory-body tr", { hasText: "storage.demo.test" }).getByRole("button", { name: /View details/ }).click();
  await expect(page.locator("#drawer-mac-timeline")).toBeVisible();
  await page.locator("#drawer-mac-timeline").click();
  await expect(page.locator("#history-section")).toBeVisible();
  await expect(page.getByLabel("History view")).toHaveValue("mac");
  await expect(page.locator("#mac-timeline-selector")).toHaveValue("02:00:00:00:00:30");
  await expect(page.locator("#mac-timeline-summary")).toContainText("storage.demo.test");
});

test("topology labels fit and basic details remain readable", async ({ page }) => {
  await openDemo(page);
  await expect(page.getByRole("complementary", { name: "Node status legend" })).toContainText("Responded");
  await expect(page.locator(".graph-node")).toHaveCount(9);
  const nodeTitleClearances = await page.locator(".graph-node").evaluateAll((nodes) => nodes.map((node) => {
    const card = node.querySelector(".node-card").getBBox();
    const title = node.querySelector(".node-title").getBBox();
    return {
      label: node.getAttribute("aria-label"),
      cardRight: card.x + card.width,
      titleRight: title.x + title.width,
    };
  }));
  for (const clearance of nodeTitleClearances) {
    expect(clearance.titleRight, clearance.label).toBeLessThanOrEqual(clearance.cardRight - 6);
  }
  await expect(page.locator(".graph-node", { hasText: "access-point.demo.test" }).locator(".node-title"))
    .toHaveText("access-point.demo.test");

  await page.getByRole("button", { name: "Zoom in" }).click();
  await expect(page.locator("#zoom-level")).not.toHaveText("100%");
  await page.getByRole("button", { name: "Reset zoom and map position" }).click();
  await expect(page.locator("#zoom-level")).toHaveText("100%");

  await page.locator(".graph-node", { hasText: "storage.demo.test" }).click();
  await expect(page.locator("#detail-drawer")).toBeVisible();
  await expect(page.locator("#drawer-title")).toHaveText("storage.demo.test");
  await expect(page.locator("#drawer-ports .drawer-port-row")).toHaveCount(2);
  await expect(page.locator("#drawer-ports .drawer-port-row").first()).toContainText("22");
  await expect(page.locator("#drawer-ports .drawer-port-row").first()).toContainText("TCP");
  await expect(page.locator("#drawer-actions-section").getByRole("button", { name: "Scan TCP" })).toBeVisible();
  await expect(page.locator("#drawer-actions-section").getByRole("button", { name: "Export CSV" })).toBeVisible();
});

test("[TOP-06, UI-08] topology controls filter nodes and links while keeping context visible", async ({ page }) => {
  await openDemo(page);
  const initialCaption = await page.locator("#graph-caption").textContent();
  await page.locator("#map-view").selectOption("physical");
  await expect(page.locator("#graph-caption")).toContainText("Physical");
  await expect(page.locator("#map-companion")).toBeVisible();
  await page.locator("#layer-filter").selectOption("l2");
  await expect(page.locator("#graph-caption")).toContainText("links");
  await page.locator("#confidence-filter").selectOption("verified");
  await expect(page.locator(".graph-node")).not.toHaveCount(9);
  await expect(page.getByRole("complementary", { name: "Node status legend" })).toContainText("Responded");
  await page.locator("#confidence-filter").selectOption("all");
  await page.locator("#layer-filter").selectOption("all");
  await page.locator("#map-view").selectOption("logical");
  await page.locator("#graph-search").fill("storage.demo.test");
  await expect(page.locator(".graph-node", { hasText: "storage.demo.test" })).not.toHaveClass(/dimmed/);
  await expect(page.locator(".graph-node.dimmed")).not.toHaveCount(0);
  expect(await page.locator("#graph-caption").textContent()).toBe(initialCaption);
});

test("[UI-09] keyboard node and link activation reaches details and the drawer closes", async ({ page }) => {
  await openDemo(page);
  const node = page.locator(".graph-node", { hasText: "storage.demo.test" });
  await node.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#drawer-title")).toHaveText("storage.demo.test");
  await page.locator("#drawer-close").click();
  await expect(page.locator("#detail-drawer")).toBeHidden();
  const link = page.locator(".graph-edge-hit").first();
  await link.focus();
  await page.keyboard.press("Space");
  await expect(page.locator("#detail-drawer")).toBeVisible();
  await expect(page.locator("#drawer-kind")).toContainText("L2 physical-or-l2");
  await page.locator("#drawer-close").click();
});

test("[UI-10] drag, pan, wheel, button zoom, and reset keep pins and viewport separate", async ({ page }) => {
  await openDemo(page);
  const node = page.locator(".graph-node", { hasText: "storage.demo.test" });
  const before = await node.getAttribute("transform");
  await node.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const event = (type, x, y) => new PointerEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
    element.dispatchEvent(event("pointerdown", box.x + 20, box.y + 20));
    window.dispatchEvent(event("pointermove", box.x + 80, box.y + 55));
    window.dispatchEvent(event("pointerup", box.x + 80, box.y + 55));
  });
  await expect(node).not.toHaveAttribute("transform", before);
  await expect(page.locator("#detail-drawer")).toBeHidden();
  await expect.poll(async () => Object.keys(await savedLayout(page))).toEqual(["logical:device:nas"]);

  const camera = page.locator(".graph-camera");
  const initialCamera = await camera.getAttribute("transform");
  await page.locator("#network-graph").evaluate((element) => {
    const box = element.getBoundingClientRect();
    const event = (type, x, y) => new PointerEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
    element.dispatchEvent(event("pointerdown", box.x + box.width - 8, box.y + box.height - 8));
    window.dispatchEvent(event("pointermove", box.x + box.width - 58, box.y + box.height - 48));
    window.dispatchEvent(event("pointerup", box.x + box.width - 58, box.y + box.height - 48));
  });
  await expect(camera).not.toHaveAttribute("transform", initialCamera);
  await page.locator("#network-graph").hover({ position: { x: 10, y: 10 } });
  await page.mouse.wheel(0, -300);
  await expect(page.locator("#zoom-level")).not.toHaveText("100%");
  await page.getByRole("button", { name: "Zoom out" }).click();
  await page.getByRole("button", { name: "Reset zoom and map position" }).click();
  await expect(page.locator("#zoom-level")).toHaveText("100%");
  const pinnedAfterViewportReset = await (await page.request.get(`${demo.baseURL}/api/state`)).json();
  expect(pinnedAfterViewportReset.layout["logical:device:nas"]).toBeTruthy();
  await page.getByRole("button", { name: "Reset layout" }).click();
  await expect.poll(async () => Object.keys((await (await page.request.get(`${demo.baseURL}/api/state`)).json()).layout).length).toBe(0);
});

async function dragCard(card) {
  await card.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const event = (type, x, y) => new PointerEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
    element.dispatchEvent(event("pointerdown", box.x + 20, box.y + 20));
    window.dispatchEvent(event("pointermove", box.x + 80, box.y + 150));
    window.dispatchEvent(event("pointerup", box.x + 80, box.y + 150));
  });
}

async function refreshSources(page) {
  await expect(page.locator("#passive-scan")).toBeEnabled();
  // The refresh draws a new graph, so the marked one disappears when the new state is applied.
  await page.locator(".graph-camera").evaluate((element) => element.setAttribute("data-outdated", ""));
  await page.locator("#passive-scan").evaluate((element) => element.click());
  await expect(page.locator(".graph-camera[data-outdated]")).toHaveCount(0);
  await expect(page.locator("#loading-overlay")).toBeHidden();
  // A dropped card draws a new graph too. The button is enabled again only after the refresh.
  await expect(page.locator("#passive-scan")).toBeEnabled();
}

const savedLayout = async (page) => (await (await page.request.get(`${demo.baseURL}/api/state`)).json()).layout;

test("[UI-10, TOP-18] resetting the layout keeps the pins of other views and reports a failed save", async ({ page }) => {
  await openDemo(page);
  const node = page.locator(".graph-node", { hasText: "storage.demo.test" });
  const position = () => node.getAttribute("transform");
  const automatic = {};
  const pinned = {};
  for (const view of ["logical", "services"]) {
    await page.locator("#map-view").selectOption(view);
    automatic[view] = await position();
    await dragCard(node);
    pinned[view] = await position();
    expect(pinned[view]).not.toBe(automatic[view]);
    await expect.poll(async () => Object.keys(await savedLayout(page))).toContain(`${view}:device:nas`);
  }
  const saved = await savedLayout(page);

  await page.route("**/api/layout", (route) => route.fulfill({ status: 500, json: { error: "disk full" } }));
  await page.getByRole("button", { name: "Reset layout" }).click();
  await expect(page.locator("#toast")).toHaveText("Layout was not reset: disk full");
  await expect(node).toHaveAttribute("transform", pinned.services);
  expect(await savedLayout(page)).toEqual(saved);
  await page.unroute("**/api/layout");

  await page.getByRole("button", { name: "Reset layout" }).click();
  await expect(page.locator("#toast")).toHaveText("Automatic layout restored.");
  await expect(node).toHaveAttribute("transform", automatic.services);
  expect(await savedLayout(page)).toEqual({ "logical:device:nas": saved["logical:device:nas"] });

  await page.reload();
  await page.locator("#map-view").selectOption("logical");
  await expect(node).toHaveAttribute("transform", pinned.logical);
  await page.locator("#map-view").selectOption("services");
  await expect(node).toHaveAttribute("transform", automatic.services);
});

test("[UI-10, TOP-13, TOP-18] resetting the layout removes pins without a view name for the shown devices only", async ({ page }) => {
  const others = { "device:removed": { x: 10, y: 10 }, "services:device:nas": { x: 500, y: 400 } };
  await demo.store.saveLayout({ "device:nas": { x: 700, y: 300 }, ...others });
  await openDemo(page);
  const node = page.locator(".graph-node", { hasText: "storage.demo.test" });
  await expect(node).toHaveAttribute("transform", "translate(700 300)");
  await page.getByRole("button", { name: "Reset layout" }).click();
  await expect(node).not.toHaveAttribute("transform", "translate(700 300)");
  await expect.poll(() => savedLayout(page)).toEqual(others);
});

test("[UI-10, TOP-18] a card dropped while the layout is being reset is saved after the reset", async ({ page }) => {
  await openDemo(page);
  const storage = page.locator(".graph-node", { hasText: "storage.demo.test" });
  const scanner = page.locator(".graph-node.role-scanner");
  const button = page.getByRole("button", { name: "Reset layout" });
  await dragCard(storage);
  await expect.poll(async () => Object.keys(await savedLayout(page))).toEqual(["logical:device:nas"]);

  for (const fails of [true, false]) {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let requests = 0;
    await page.route("**/api/layout", async (route) => {
      requests += 1;
      if (requests > 1) return route.continue();
      await held;
      return fails ? route.fulfill({ status: 500, json: { error: "disk full" } }) : route.continue();
    });
    await button.click();
    await expect.poll(() => requests).toBe(1);
    await dragCard(scanner);
    const pinned = await scanner.getAttribute("transform");
    release();
    await expect.poll(async () => Object.keys(await savedLayout(page)).sort())
      .toEqual(fails ? ["logical:device:nas", "logical:device:self"] : ["logical:device:self"]);
    expect(requests).toBe(2);
    await page.unroute("**/api/layout");

    const shown = await Promise.all([storage, scanner].map((card) => card.getAttribute("transform")));
    expect(shown[1]).toBe(pinned);
    await page.reload();
    await expect(storage).toHaveAttribute("transform", shown[0]);
    await expect(scanner).toHaveAttribute("transform", shown[1]);
  }
});

test("[UI-10, TOP-18] a card dropped while another one is being saved survives a refresh in between", async ({ page }) => {
  await openDemo(page);
  const scanner = page.locator(".graph-node.role-scanner");
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let requests = 0;
  await page.route("**/api/layout", async (route) => {
    requests += 1;
    if (requests === 1) await held;
    await route.continue();
  });
  await dragCard(page.locator(".graph-node", { hasText: "storage.demo.test" }));
  await dragCard(scanner);
  await refreshSources(page);
  release();
  await expect.poll(async () => Object.keys(await savedLayout(page)).sort()).toEqual(["logical:device:nas", "logical:device:self"]);
});

function hold() {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  return { held, release };
}

for (const fails of [false, true]) test(`[UI-10, TOP-18] an outdated refresh during a save that ${fails ? "fails" : "succeeds"} does not remove other pins`, async ({ page }) => {
  await openDemo(page);
  const [storage, scanner, gateway] = [page.locator(".graph-node", { hasText: "storage.demo.test" }), page.locator(".graph-node.role-scanner"), page.locator(".graph-node.role-gateway")];
  const [refresh, save] = [hold(), hold()];
  let outdated = false, saves = 0;
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    outdated = true;
    await refresh.held;
    await route.fulfill({ response });
  });
  await page.route("**/api/layout", async (route) => {
    saves += 1;
    if (saves !== 2) return route.continue();
    if (!fails) await route.fetch();
    await save.held;
    return route.fulfill(fails ? { status: 500, json: { error: "disk full" } } : { json: {} });
  });
  const before = await scanner.getAttribute("transform");
  const refreshed = refreshSources(page);
  await expect.poll(() => outdated).toBe(true);
  await dragCard(storage);
  await dragCard(scanner);
  await expect.poll(() => saves).toBe(2);
  refresh.release();
  await refreshed;
  await dragCard(gateway);
  const pinned = await Promise.all([storage, scanner, gateway].map((card) => card.getAttribute("transform")));
  save.release();
  await expect.poll(() => saves).toBe(3);
  await expect(scanner).toHaveAttribute("transform", fails ? before : pinned[1]);
  await expect.poll(async () => Object.entries(await savedLayout(page)).map(([key, { x, y }]) => `${key} translate(${x} ${y})`).sort()).toEqual([
    `logical:device:nas ${pinned[0]}`, `logical:device:router ${pinned[2]}`, ...(fails ? [] : [`logical:device:self ${pinned[1]}`])]);
  await expect(storage).toHaveAttribute("transform", pinned[0]);
});

test("[UI-10, TOP-18] a refresh from before a save shows the layout of a database that was imported since", async ({ page }) => {
  await openDemo(page);
  const [storage, scanner] = [page.locator(".graph-node", { hasText: "storage.demo.test" }), page.locator(".graph-node.role-scanner")];
  const database = await (await page.request.get(`${demo.baseURL}/api/database/export`)).json();
  database.state.layout = { "logical:device:nas": { x: 700, y: 300 } };
  const { held, release } = hold();
  let requests = 0;
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    requests += 1;
    await held;
    await route.fulfill({ response });
  });
  const refreshed = refreshSources(page);
  await expect.poll(() => requests).toBe(1);
  await dragCard(scanner);
  await page.locator("#reset-layout").evaluate((element) => element.click());
  // The message shows that the page has handled the answers of both saves.
  await expect(page.locator("#toast")).toHaveText("Automatic layout restored.");
  await page.request.post(`${demo.baseURL}/api/database/import`, { data: { confirmation: "IMPORT", database } });
  release();
  await refreshed;
  await expect(storage).toHaveAttribute("transform", "translate(700 300)");
  expect(requests).toBe(2);
  await dragCard(scanner);
  await expect.poll(async () => Object.keys(await savedLayout(page)).sort()).toEqual(["logical:device:nas", "logical:device:self"]);
});

test("[UI-10, TOP-18] a pin stays if it is saved while an outdated refresh shows the replaced database", async ({ page }) => {
  await openDemo(page);
  const [storage, scanner, gateway] = [page.locator(".graph-node", { hasText: "storage.demo.test" }), page.locator(".graph-node.role-scanner"), page.locator(".graph-node.role-gateway")];
  const database = await (await page.request.get(`${demo.baseURL}/api/database/export`)).json();
  const replaced = await (await page.request.get(`${demo.baseURL}/api/state`)).json();
  await page.request.post(`${demo.baseURL}/api/database/import`, { data: { confirmation: "IMPORT", database } });
  await refreshSources(page);
  const [save, refresh] = [hold(), hold()];
  let isSaving = false, isRefreshing = false;
  await page.route("**/api/layout", async (route) => {
    isSaving = true;
    await save.held;
    await route.continue();
  });
  await dragCard(storage);
  await dragCard(scanner);
  await expect.poll(() => isSaving).toBe(true);
  await page.route("**/api/state", (route) => route.fulfill({ json: replaced }));
  await refreshSources(page);
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    isRefreshing = true;
    await refresh.held;
    await route.fulfill({ response });
  });
  const refreshed = refreshSources(page);
  await expect.poll(() => isRefreshing).toBe(true);
  save.release();
  // The page rejects the waiting change after it has handled the first save.
  await expect(page.locator("#toast")).toContainText("The database changed");
  refresh.release();
  await refreshed;
  await dragCard(gateway);
  await expect.poll(async () => Object.keys(await savedLayout(page)).sort()).toEqual(["logical:device:nas", "logical:device:router"]);
});

test("[UI-10, TOP-18] an outdated refresh does not reject changes to the database that was loaded since", async ({ page }) => {
  await openDemo(page);
  const [storage, scanner] = [page.locator(".graph-node", { hasText: "storage.demo.test" }), page.locator(".graph-node.role-scanner")];
  const database = await (await page.request.get(`${demo.baseURL}/api/database/export`)).json();
  database.state.layout = { "logical:device:nas": { x: 700, y: 300 } };
  const [refresh, save] = [hold(), hold()];
  let refreshes = 0, isSaving = false;
  await page.route("**/api/state", async (route) => {
    const isFirst = !refreshes;
    const response = await route.fetch();
    refreshes += 1;
    if (isFirst) await refresh.held;
    await route.fulfill({ response });
  });
  await page.route("**/api/layout", async (route) => {
    isSaving = true;
    await save.held;
    await route.continue();
  });
  await page.locator("#passive-scan").evaluate((element) => element.click());
  await expect.poll(() => refreshes).toBe(1);
  await page.request.post(`${demo.baseURL}/api/database/import`, { data: { confirmation: "IMPORT", database } });
  await page.locator('[aria-label="Scan eth0"]').evaluate((element) => element.click());
  await expect(storage).toHaveAttribute("transform", "translate(700 300)");
  await dragCard(storage);
  await dragCard(scanner);
  await expect.poll(() => isSaving).toBe(true);
  const pinned = await Promise.all([storage, scanner].map((card) => card.getAttribute("transform")));
  refresh.release();
  await expect(page.locator("#passive-scan")).toBeEnabled();
  save.release();
  await expect.poll(async () => Object.entries(await savedLayout(page)).map(([key, { x, y }]) => `${key} translate(${x} ${y})`).sort()).toEqual([`logical:device:nas ${pinned[0]}`, `logical:device:self ${pinned[1]}`]);
});

test("[UI-10, TOP-18] a failed reset does not bring back the pins of a later one", async ({ page }) => {
  await demo.store.saveLayout({ "logical:device:nas": { x: 700, y: 300 }, "services:device:nas": { x: 500, y: 400 } });
  await openDemo(page);
  const node = page.locator(".graph-node", { hasText: "storage.demo.test" });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let requests = 0;
  await page.route("**/api/layout", async (route) => {
    requests += 1;
    if (requests > 1) return route.continue();
    await held;
    return route.fulfill({ status: 500, json: { error: "disk full" } });
  });
  await page.getByRole("button", { name: "Reset layout" }).click();
  await page.locator("#map-view").selectOption("services");
  await expect(node).toHaveAttribute("transform", "translate(500 400)");
  await page.getByRole("button", { name: "Reset layout" }).click();
  release();
  await expect.poll(async () => Object.keys(await savedLayout(page))).toEqual(["logical:device:nas"]);
  await expect(node).not.toHaveAttribute("transform", "translate(500 400)");
  await page.locator("#map-view").selectOption("logical");
  await expect(node).toHaveAttribute("transform", "translate(700 300)");
});

test("[UI-10, TOP-18] the answer to a reset does not change a database that was imported since then", async ({ page }) => {
  const layout = { "logical:device:nas": { x: 700, y: 300 } };
  await demo.store.saveLayout(layout);
  await openDemo(page);
  const node = page.locator(".graph-node", { hasText: "storage.demo.test" });
  const database = await (await page.request.get(`${demo.baseURL}/api/database/export`)).json();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/api/layout", async (route) => {
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Reset layout" }).click();
  await expect.poll(() => savedLayout(page)).toEqual({});
  await page.request.post(`${demo.baseURL}/api/database/import`, { data: { confirmation: "IMPORT", database } });
  await refreshSources(page);
  release();
  await expect(page.locator("#toast")).toHaveText("Automatic layout restored.");
  await expect(node).toHaveAttribute("transform", "translate(700 300)");
  expect(await savedLayout(page)).toEqual(layout);
});

test("[UI-10, TOP-18] a change that waits for another save does not reach a database that was imported since then", async ({ page }) => {
  await openDemo(page);
  const node = page.locator(".graph-node", { hasText: "storage.demo.test" });
  const database = await (await page.request.get(`${demo.baseURL}/api/database/export`)).json();
  database.state.layout = { "logical:device:nas": { x: 700, y: 300 } };
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const statuses = [];
  await page.route("**/api/layout", async (route) => {
    if (!statuses.length) await held;
    const response = await route.fetch();
    statuses.push(response.status());
    await route.fulfill({ response });
  });
  await dragCard(node);
  await page.getByRole("button", { name: "Reset layout" }).click();
  await page.request.post(`${demo.baseURL}/api/database/import`, { data: { confirmation: "IMPORT", database } });
  await refreshSources(page);
  await expect(node).toHaveAttribute("transform", "translate(700 300)");
  release();
  await expect(page.locator("#toast")).toContainText("Layout was not reset: The database changed");
  expect(statuses).toEqual([409]);
  await expect(node).toHaveAttribute("transform", "translate(700 300)");
  expect(await savedLayout(page)).toEqual(database.state.layout);
});

test("[UI-10, TOP-18] a card that is dragged while the database is replaced is not pinned in the new one", async ({ page }) => {
  await openDemo(page);
  const node = page.locator(".graph-node", { hasText: "storage.demo.test" });
  const database = await (await page.request.get(`${demo.baseURL}/api/database/export`)).json();
  const saves = [];
  page.on("request", (request) => { if (request.url().endsWith("/api/layout")) saves.push(request.method()); });
  const box = await node.locator(".node-card").boundingBox();
  const before = await node.getAttribute("transform");
  const send = (type) => page.evaluate(([name, clientX, clientY]) =>
    window.dispatchEvent(new PointerEvent(name, { button: 0, clientX, clientY })), [type, box.x + 60, box.y + 160]);
  await node.dispatchEvent("pointerdown", { button: 0, clientX: box.x + 20, clientY: box.y + 20 });
  await send("pointermove");
  await expect(node).not.toHaveAttribute("transform", before);
  await page.request.post(`${demo.baseURL}/api/database/import`, { data: { confirmation: "IMPORT", database } });
  await refreshSources(page);
  await send("pointerup");
  await dragCard(page.locator(".graph-node.role-scanner"));
  await expect.poll(async () => Object.keys(await savedLayout(page))).toEqual(["logical:device:self"]);
  expect(saves).toHaveLength(1);
});

test("[UI-10, TOP-18] a card whose position cannot be saved returns to its place", async ({ page }) => {
  await openDemo(page);
  const node = page.locator(".graph-node", { hasText: "storage.demo.test" });
  const before = await node.getAttribute("transform");
  await page.route("**/api/layout", (route) => route.fulfill({ status: 500, json: { error: "disk full" } }));
  await dragCard(node);
  await expect(page.locator("#toast")).toHaveText("Layout was not saved: disk full");
  await expect(node).toHaveAttribute("transform", before);
  expect(await savedLayout(page)).toEqual({});
});

test("[UI-10, TOP-18] the layout can be changed on a page that was opened during a scan", async ({ page }) => {
  const job = { id: "scan:running", status: "running", profile: "standard", progress: { completed: 1, total: 2 } };
  await page.route("**/api/scans/*", (route) => route.fulfill({ json: { job } }));
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), scanning: true, activeScan: job } });
  });
  await openDemo(page);
  await expect(page.locator("#scan-status")).toBeVisible();
  await dragCard(page.locator(".graph-node", { hasText: "storage.demo.test" }));
  await expect.poll(async () => Object.keys(await savedLayout(page))).toEqual(["logical:device:nas"]);
});

test("[UI-10, TOP-18] the layout of a database that the page has not loaded is not reset", async ({ page }) => {
  const layout = { "logical:device:nas": { x: 700, y: 300 }, "services:device:nas": { x: 500, y: 400 } };
  await demo.store.saveLayout(layout);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/api/state", async (route) => { await held; await route.continue(); });
  await page.goto(demo.baseURL);
  await page.getByRole("button", { name: "Reset layout" }).click();
  release();
  const node = page.locator(".graph-node", { hasText: "storage.demo.test" });
  await expect(node).toHaveAttribute("transform", "translate(700 300)");
  expect(await savedLayout(page)).toEqual(layout);

  // Another tab replaces the database.
  const database = await (await page.request.get(`${demo.baseURL}/api/database/export`)).json();
  const imported = await page.request.post(`${demo.baseURL}/api/database/import`, { data: { confirmation: "IMPORT", database } });
  expect(imported.ok()).toBe(true);
  await page.getByRole("button", { name: "Reset layout" }).click();
  await expect(page.locator("#toast")).toContainText("Layout was not reset: The database changed");
  await expect(node).toHaveAttribute("transform", "translate(700 300)");
  expect(await savedLayout(page)).toEqual(layout);
});

test("[UI-10, TOP-17] a card under a dragged card stays until the drop and then moves clear of it", async ({ page }) => {
  await openDemo(page);
  const dragged = page.locator(".graph-node", { hasText: "storage.demo.test" });
  const id = await page.locator(".graph-node").evaluateAll((elements) =>
    elements.findIndex((element) => !element.textContent.includes("storage.demo.test") && element.classList.contains("role-host")));
  const covered = page.locator(".graph-node").nth(id);
  const before = await covered.getAttribute("transform");
  const target = await covered.locator(".node-card").boundingBox();
  const start = await dragged.locator(".node-card").boundingBox();
  const send = (type, x, y) => page.evaluate(([name, clientX, clientY]) =>
    window.dispatchEvent(new PointerEvent(name, { bubbles: true, button: 0, clientX, clientY })), [type, x, y]);
  await dragged.dispatchEvent("pointerdown", { button: 0, clientX: start.x + 20, clientY: start.y + 20 });
  await send("pointermove", target.x + 30, target.y + 25);
  await expect(covered).toHaveAttribute("transform", before);
  const dropped = await dragged.getAttribute("transform");
  await send("pointerup", target.x + 30, target.y + 25);
  await expect(covered).not.toHaveAttribute("transform", before);
  await expect(dragged).toHaveAttribute("transform", dropped);
  await expect(page.locator("#detail-drawer")).toBeHidden();
  const overlapping = await page.locator(".graph-node").evaluateAll((elements) => {
    const boxes = elements.map((element) => element.querySelector(".node-card").getBoundingClientRect());
    return boxes.flatMap((a, index) => boxes.slice(index + 1)
      .filter((b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom)).length;
  });
  expect(overlapping).toBe(0);
  await page.getByRole("button", { name: "Reset layout" }).click();
  await expect(covered).toHaveAttribute("transform", before);
});

test("[UI-10, TOP-13] a refresh during a drag keeps the drop position, and a click or a view change pins nothing", async ({ page }) => {
  await openDemo(page);
  const node = page.locator(".graph-node", { hasText: "storage.demo.test" });
  const send = (type, x, y, pointerId = 0) => page.evaluate(([name, clientX, clientY, id]) =>
    window.dispatchEvent(new PointerEvent(name, { bubbles: true, button: 0, clientX, clientY, pointerId: id })), [type, x, y, pointerId]);
  const layout = async () => (await (await page.request.get(`${demo.baseURL}/api/state`)).json()).layout;
  const before = await node.getAttribute("transform");
  const box = await node.locator(".node-card").boundingBox();

  await node.dispatchEvent("pointerdown", { button: 0, clientX: box.x + 20, clientY: box.y + 20 });
  await send("pointermove", box.x + 21, box.y + 21);
  await send("pointerup", box.x + 21, box.y + 21);
  await expect(node).toHaveAttribute("transform", before);
  expect(await layout()).toEqual({});

  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), layout: { "logical:device:self": { x: 5, y: 900 } } } });
  });
  await node.dispatchEvent("pointerdown", { button: 0, clientX: box.x + 20, clientY: box.y + 20 });
  await refreshSources(page);
  await expect(page.locator(".graph-node.role-scanner")).toHaveAttribute("transform", "translate(5 900)");
  await send("pointerup", box.x + 20, box.y + 20);
  await page.unroute("**/api/state");
  await refreshSources(page);
  await expect(node).toHaveAttribute("transform", before);

  await node.dispatchEvent("pointerdown", { button: 0, clientX: box.x + 20, clientY: box.y + 20 });
  await send("pointermove", box.x + 60, box.y + 160);
  const dragged = await node.getAttribute("transform");
  expect(dragged).not.toBe(before);
  await refreshSources(page);
  await expect(node).toHaveAttribute("transform", dragged);
  await send("pointerup", box.x + 60, box.y + 160);
  await expect(node).toHaveAttribute("transform", dragged);
  const [x, y] = dragged.match(/\d+/g).map(Number);
  await expect.poll(layout).toEqual({ "logical:device:nas": { x, y } });
  await page.getByRole("button", { name: "Reset layout" }).click();
  await expect.poll(layout).toEqual({});
  await expect(node).toHaveAttribute("transform", before);

  // A second finger on another card changes nothing.
  await node.dispatchEvent("pointerdown", { button: 0, clientX: box.x + 20, clientY: box.y + 20 });
  await send("pointermove", box.x + 60, box.y + 160);
  await page.locator(".graph-node.role-scanner").dispatchEvent("pointerdown", { button: 0, clientX: 5, clientY: 5, pointerId: 2 });
  await send("pointermove", 50, 50, 2);
  await send("pointercancel", 50, 50, 2);
  await send("pointerup", 50, 50, 2);
  await expect(node).toHaveAttribute("transform", dragged);
  expect(await layout()).toEqual({});
  await send("pointerup", box.x + 60, box.y + 160);
  await expect.poll(layout).toEqual({ "logical:device:nas": { x, y } });
  await page.getByRole("button", { name: "Reset layout" }).click();
  await expect.poll(layout).toEqual({});
  await expect(node).toHaveAttribute("transform", before);

  for (const interrupt of [
    () => send("pointercancel", box.x + 60, box.y + 160),
    () => page.locator("#reset-layout").evaluate((element) => element.click()),
    // The release was lost, and the same pointer presses another card.
    () => page.locator(".graph-node.role-scanner").dispatchEvent("pointerdown", { button: 0, clientX: 5, clientY: 5 }),
  ]) {
    await node.dispatchEvent("pointerdown", { button: 0, clientX: box.x + 20, clientY: box.y + 20 });
    await send("pointermove", box.x + 60, box.y + 160);
    await expect(node).toHaveAttribute("transform", dragged);
    await interrupt();
    await expect(node).toHaveAttribute("transform", before);
    await send("pointerup", box.x + 60, box.y + 160);
    await expect(node).toHaveAttribute("transform", before);
    expect(await layout()).toEqual({});
  }

  await page.locator("#map-view").selectOption("physical");
  const physical = await node.getAttribute("transform");
  await page.locator("#map-view").selectOption("logical");
  await node.dispatchEvent("pointerdown", { button: 0, clientX: box.x + 20, clientY: box.y + 20 });
  await send("pointermove", box.x + 60, box.y + 160);
  await page.locator("#map-view").selectOption("physical");
  await expect(node).toHaveAttribute("transform", physical);
  await send("pointerup", box.x + 60, box.y + 160);
  await expect(node).toHaveAttribute("transform", physical);
  await page.locator("#map-view").selectOption("logical");
  await node.dispatchEvent("pointerdown", { button: 0, clientX: box.x + 20, clientY: box.y + 20 });
  await send("pointermove", box.x + 60, box.y + 160);
  await page.locator('.nav-item[data-section="ports"]').evaluate((element) => element.click());
  await send("pointermove", box.x + 80, box.y + 180);
  await send("pointerup", box.x + 80, box.y + 180);
  await page.locator('.nav-item[data-section="map"]').click();
  await expect(node).toHaveAttribute("transform", before);
  expect(await layout()).toEqual({});
});

test("[UI-05, UI-06, UI-07] service results and bounded custom-port previews stay distinct", async ({ page }) => {
  await openDemo(page);
  await page.locator('.nav-item[data-section="ports"]').click();
  await expect(page.locator("#ports-body tr")).toHaveCount(8);

  await page.locator("#port-protocol-filter").selectOption("tcp");
  await expect(page.locator("#ports-body tr")).toHaveCount(6);
  await page.locator("#port-search").fill("storage.demo.test");
  await expect(page.locator("#ports-body tr")).toHaveCount(2);

  await page.locator("#port-search").fill("");
  await page.locator("#port-protocol-filter").selectOption("udp");
  await page.locator("#port-state-filter").selectOption("uncertain");
  await expect(page.locator("#ports-body tr")).toHaveCount(1);
  await expect(page.locator("#ports-body tr")).toContainText("Open | filtered");

  await page.locator("#open-service-dialog").click();
  await expect(page.getByRole("heading", { name: "Discover TCP services?" })).toBeVisible();
  await page.locator("#service-custom-ports").fill("8123");
  await expect(page.locator("#service-scan-summary")).toContainText("254 IP addresses × 13 TCP ports");
  await page.locator("#service-custom-ports").fill("70000");
  await expect(page.locator("#service-scan-summary")).toContainText(/invalid|between 1 and 65535/i);
  await expect(page.locator("#confirm-service-scan")).toBeDisabled();
  await page.locator("#service-dialog").getByRole("button", { name: "Close" }).click();

  await page.locator("#open-udp-dialog").click();
  await page.locator("#udp-custom-ports").fill("8123");
  await expect(page.locator("#udp-scan-summary")).toContainText("254 IP addresses");
  await page.locator("#udp-custom-ports").fill("70000");
  await expect(page.locator("#udp-scan-summary")).toContainText(/invalid|between 1 and 65535/i);
  await expect(page.locator("#confirm-udp-scan")).toBeDisabled();
  await page.locator("#udp-dialog").getByRole("button", { name: "Close" }).click();
});

test("[UI-11] identity override, merge, and split actions refresh projection and audit", async ({ page }) => {
  await openDemo(page);
  await page.locator('.nav-item[data-section="inventory"]').click();
  await page.locator("#inventory-body tr", { hasText: "storage.demo.test" }).getByRole("button", { name: /View details/ }).click();
  await page.locator("#device-name").fill("storage-edited.demo.test");
  await page.locator("#device-role").fill("backup-server");
  await page.locator("#device-tags").fill("critical, synthetic");
  await page.locator("#device-editor").getByRole("button", { name: /Save/ }).click();
  await expect(page.locator("#toast")).toContainText("audit record");
  await expect(page.locator("#drawer-title")).toHaveText("storage-edited.demo.test");

  page.once("dialog", (dialog) => dialog.accept("device:camera"));
  await page.locator("#merge-device").click();
  await expect(page.locator("#toast")).toContainText("Devices merged");
  const merged = await (await page.request.get(`${demo.baseURL}/api/state`)).json();
  expect(merged.inventory.devices.some((device) => device.id === "device:nas")).toBe(true);
  expect(merged.inventory.ipAssignments.some((assignment) => assignment.deviceId === "device:nas" && assignment.address === "192.168.50.41")).toBe(true);

  const replies = ["192.168.50.41", "camera-split.demo.test"];
  page.on("dialog", (dialog) => dialog.accept(replies.shift()));
  await page.locator("#split-device").click();
  await expect(page.locator("#toast")).toContainText("separate device");
  const split = await (await page.request.get(`${demo.baseURL}/api/state`)).json();
  const splitDevice = split.inventory.devices.find((device) => device.name === "camera-split.demo.test");
  expect(splitDevice).toBeTruthy();
  expect(split.inventory.ipAssignments.some((assignment) => assignment.deviceId === splitDevice.id && assignment.address === "192.168.50.41")).toBe(true);
  expect(split.overrides.audit.slice(-3).map((entry) => entry.action)).toEqual(expect.arrayContaining(["device.override", "device.merge", "device.split"]));
});

test("[UI-13, UI-19] interface policy persists and a server error restores the checkbox", async ({ page }) => {
  await openDemo(page);
  await page.locator('.nav-item[data-section="sources"]').click();
  const map = page.getByLabel("Map eth0");
  await map.uncheck();
  await page.locator('.nav-item[data-section="map"]').click();
  await expect(page.locator(".graph-node").filter({ hasText: /storage.*\.demo\.test/ })).toHaveCount(0);
  await page.locator('.nav-item[data-section="sources"]').click();
  await map.check();
  const identity = page.getByLabel("Identity eth0");
  await identity.uncheck();
  await page.locator('.nav-item[data-section="inventory"]').click();
  await expect(page.locator("#inventory-body tr").filter({ hasText: /storage.*\.demo\.test/ })).toHaveCount(0);
  await page.locator('.nav-item[data-section="sources"]').click();
  await identity.check();
  const scan = page.getByLabel("Scan eth0");
  await scan.uncheck();
  await expect(page.locator("#toast")).toContainText("updated");
  const disabled = await (await page.request.get(`${demo.baseURL}/api/state`)).json();
  expect(disabled.settings.interfaces.eth0.scan).toBe(false);
  await expect(page.locator("#open-scan-dialog")).toBeDisabled();
  await scan.check();
  await expect(page.locator("#open-scan-dialog")).toBeEnabled();

  await page.route("**/api/settings/interfaces/eth0", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "synthetic policy failure" }) }));
  await scan.uncheck();
  await expect(page.locator("#toast")).toContainText("synthetic policy failure");
  await expect(scan).toBeChecked();
  await expect(scan).toBeEnabled();
  // Removing a route while the page sends a request can make that request hang.
  await page.unroute("**/api/settings/interfaces/eth0");
  await expect.poll(async () => {
    const payload = await (await page.request.get(`${demo.baseURL}/api/state`)).json();
    return payload.settings.interfaces.eth0;
  }).toEqual({ map: true, identity: true, scan: true });
});

test("[UI-14] arbitrary history selections render semantic changes for their metadata", async ({ page }) => {
  const first = await demo.store.latest();
  const second = structuredClone(first);
  second.id = "demo-history-second";
  second.observedAt = "2026-03-20T10:00:00.000Z";
  second.devices.find((device) => device.id === "device:nas").name = "storage-renamed.demo.test";
  await demo.store.saveSnapshot(second);
  await openDemo(page);
  await page.locator('.nav-item[data-section="history"]').click();
  await expect(page.locator("#history-from option")).toHaveCount(2);
  await page.locator("#history-from").selectOption(first.id);
  await page.locator("#history-to").selectOption(second.id);
  await page.locator("#compare-history").click();
  await expect(page.locator("#history-result")).toContainText("meaningful changes");
  await expect(page.locator("#history-result")).toContainText(/storage|name|identity/i);
  await expect(page.locator("#history-from")).toHaveValue(first.id);
  await expect(page.locator("#history-to")).toHaveValue(second.id);
});

test("[UI-15] database preview is non-mutating and a failed import remains retryable", async ({ page }) => {
  await openDemo(page);
  await page.locator('.nav-item[data-section="database"]').click();
  const exported = await (await page.request.get(`${demo.baseURL}/api/database/export`)).json();
  const before = await demo.store.read();
  await page.locator("#database-file").setInputFiles({ name: "backup.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(exported)) });
  await expect(page.locator("#database-import-preview")).toContainText("backup.json");
  await expect(page.locator("#database-import")).toBeEnabled();
  expect(await demo.store.read()).toEqual(before);
  await page.route("**/api/database/import", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "synthetic import failure" }) }));
  page.once("dialog", (dialog) => dialog.accept());
  await page.locator("#database-import").click();
  await expect(page.locator("#toast")).toContainText("synthetic import failure");
  await expect(page.locator("#database-import")).toBeEnabled();
  await page.unroute("**/api/database/import");
  expect(await demo.store.read()).toEqual(before);
  page.once("dialog", (dialog) => dialog.accept());
  await page.locator("#database-import").click();
  await expect(page.locator("#toast")).toContainText("Database imported");
  await expect(page.locator("#database-import-preview")).toContainText("Import complete");
});

test("[UI-20] current JSON, SVG, inventory, ports, and selected-target exports download", async ({ page }) => {
  await openDemo(page);
  for (const selector of ["#export-json", "#export-svg"]) {
    const download = page.waitForEvent("download");
    await page.locator(selector).click();
    expect((await download).suggestedFilename()).toMatch(/\.(json|svg)$/);
  }
  await page.locator('.nav-item[data-section="inventory"]').click();
  let download = page.waitForEvent("download");
  await page.locator("#export-inventory-csv").click();
  expect((await download).suggestedFilename()).toMatch(/\.csv$/);
  await page.locator('.nav-item[data-section="ports"]').click();
  download = page.waitForEvent("download");
  await page.locator("#export-ports-csv").click();
  expect((await download).suggestedFilename()).toMatch(/\.csv$/);
  await page.locator('.nav-item[data-section="map"]').click();
  await page.locator(".graph-node").filter({ hasText: /storage.*\.demo\.test/ }).click();
  download = page.waitForEvent("download");
  await page.locator("#drawer-export-target").click();
  expect((await download).suggestedFilename()).toMatch(/storage.*\.csv$/);
});

test("[UI-01, LOC-02] database reset exposes and recovers through the empty-state action", async ({ page }) => {
  await openDemo(page);
  await page.locator('.nav-item[data-section="database"]').click();
  await expect.poll(async () => Number(await page.locator("#database-stat-snapshots").textContent())).toBeGreaterThanOrEqual(1);
  await expect(page.getByRole("button", { name: "Download database" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Import database" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Reset database" })).toBeEnabled();

  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toMatch(/backup/i);
    expect(dialog.message()).toMatch(/schedule/i);
    await dialog.accept("RESET");
  });
  await page.getByRole("button", { name: "Reset database" }).click();
  await expect(page.locator("#database-empty-status")).toBeVisible();
  await expect(page.locator(".graph-node")).toHaveCount(0);
  await expect(page.locator("#detail-drawer")).toBeHidden();
  await expect(page.locator("#open-scan-dialog")).toBeDisabled();
  await page.locator("#database-collect-facts").click();
  await expect(page.locator("#database-empty-status")).toBeHidden();
  await expect(page.locator("#open-scan-dialog")).toBeEnabled();
  await expect(page.locator("#toast")).toContainText("Device confirmation has not been performed");
  const current = await (await page.request.get(`${demo.baseURL}/api/state`)).json();
  expect(current.inventory.devices.map((device) => device.id)).toEqual(["device:self"]);
  await expect(page.locator("#last-seen")).not.toContainText("Observed");
});
