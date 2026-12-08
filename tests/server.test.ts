import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import http from "node:http";
import { chromium, type Route } from "playwright";
import { startServer } from "../src/server.js";
import { newInventory } from "../src/scan.js";

test("loopback app enforces origin/token checks and renders persisted scans without HTML execution", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "notebook-http-"));
  const profileStatePath = path.join(root, "Local State");
  await writeFile(
    profileStatePath,
    JSON.stringify({
      profile: {
        info_cache: {
          Default: { name: "Personal" },
          "Profile 2": { name: "Work" },
        },
      },
    }),
  );
  const app = await startServer({ root, port: 0, profileStatePath });
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const response = await fetch(app.origin);
    assert.equal(response.status, 200);
    assert.match(
      response.headers.get("content-security-policy") || "",
      /frame-ancestors 'none'/,
    );
    assert.equal((await fetch(`${app.origin}/api/inventories`)).status, 403);
    assert.equal(
      (
        await fetch(`${app.origin}/api/bootstrap`, {
          headers: { Origin: "https://evil.test" },
        })
      ).status,
      403,
    );
    const reboundStatus = await new Promise<number | undefined>(
      (resolve, reject) => {
        http
          .get(
            `${app.origin}/api/bootstrap`,
            { headers: { Host: "evil.test" } },
            (response) => {
              response.resume();
              resolve(response.statusCode);
            },
          )
          .on("error", reject);
      },
    );
    assert.equal(reboundStatus, 403);
    const bootstrap = await fetch(`${app.origin}/api/bootstrap`).then((r) =>
      r.json(),
    );
    const headers = {
      "X-Inventory-Token": bootstrap.csrf,
      "Content-Type": "application/json",
    };
    const invalid = await fetch(`${app.origin}/api/scan`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        settings: { profile: "..\\Default", homeUrl: "https://evil.test/" },
      }),
    });
    assert.equal(invalid.status, 400);
    const inventory = newInventory({
      profile: "Default",
      homeUrl: "https://notebook.google.com/",
      downloadFiles: true,
    });
    inventory.status = "complete";
    inventory.discoveryComplete = true;
    inventory.notebooks = [
      {
        id: "fixture",
        title: '<img src=x onerror="alert(1)">',
        url: "https://notebook.google.com/notebook/test",
        description: null,
        aiDescription: null,
        metadata: {},
        sources: [],
        expectedSourceCount: 0,
        notes: [],
        artifacts: [],
        issues: [],
        status: "complete",
      },
    ];
    await app.store.save(inventory);
    const originalFile = path.join(
      app.store.directory(inventory.id),
      "files",
      "keep.pdf",
    );
    await writeFile(originalFile, "%PDF-1.4 preserved original");
    const invalidName = await fetch(
      `${app.origin}/api/inventories/${inventory.id}/save`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "   " }),
      },
    );
    assert.equal(invalidName.status, 400);
    const exported = await fetch(
      `${app.origin}/api/export/${inventory.id}/inventory.json`,
      { headers },
    );
    assert.equal(exported.status, 200);
    assert.equal((await exported.json()).id, inventory.id);
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(app.origin);
    await page.locator(".notebook h3").waitFor();
    assert.equal(
      await page.locator("#profile").inputValue(),
      "",
      "The app must not assume a profile when multiple are available.",
    );
    assert.match(
      await page.locator("#profile").innerText(),
      /Work \(Profile 2\)/,
    );
    await page.selectOption("#profile", "Profile 2");
    assert.equal(await page.locator("#manual-profile").isVisible(), false);
    await page.selectOption("#profile", "__manual");
    assert.equal(await page.locator("#manual-profile").isVisible(), true);
    assert.match(await page.locator(".notebook h3").innerText(), /<img src=x/);
    assert.equal(await page.locator(".notebook img").count(), 0);
    assert.equal(await page.locator("#summarize").isDisabled(), true);
    await page.click("#save-scan");
    await page.fill("#scan-name", "Saved research scan");
    const savedResponse = page.waitForResponse((response) =>
      response.url().endsWith(`/api/inventories/${inventory.id}/save`),
    );
    await page.click('#save-form button[type="submit"]');
    assert.equal((await savedResponse).status(), 200);
    await page.waitForFunction(() =>
      document
        .querySelector<HTMLSelectElement>("#runs")
        ?.selectedOptions[0]?.textContent?.includes("Saved research scan"),
    );
    const saved = await app.store.load(inventory.id);
    assert.equal(saved.name, "Saved research scan");
    assert.ok(saved.savedAt);
    assert.equal(saved.notebooks.length, 1);
    await page.click("#new-scan");
    assert.equal(await page.locator("#runs").inputValue(), "");
    assert.equal(await page.locator(".notebook").count(), 0);
    assert.equal(await page.locator("#stats").textContent(), "");
    assert.equal(await page.locator("#activity").textContent(), "");
    assert.equal(await page.locator("#save-scan").isDisabled(), true);
    const refreshed = page.waitForResponse((response) =>
      response.url().endsWith("/api/inventories"),
    );
    await page.click("#refresh");
    await refreshed;
    assert.equal(
      await page.locator("#runs").inputValue(),
      "",
      "Refresh must not reopen an old scan after New scan.",
    );
    assert.equal(
      await readFile(originalFile, "utf8"),
      "%PDF-1.4 preserved original",
    );
    await page.selectOption("#runs", inventory.id);
    await page.locator(".notebook h3").waitFor();
    await page.locator("#search").fill("not present");
    assert.equal(await page.locator(".notebook").count(), 0);
    await page.route("**/api/login", (route) =>
      route.fulfill({
        json: {
          userCode: "TEST-CODE",
          verificationUri: "https://github.com/login/device",
          expiresIn: 900,
        },
      }),
    );
    let provideRoute!: (route: Route) => void;
    const loginCompletion = new Promise<Route>((resolve) => {
      provideRoute = resolve;
    });
    await page.route("**/api/login/complete", (route) => provideRoute(route));
    let modelRequests = 0;
    let emptyCatalog = false;
    await page.route("**/api/models", (route) => {
      modelRequests++;
      return route.fulfill({
        json: emptyCatalog
          ? []
          : [
              { id: "test-model-a", name: "Test model A" },
              { id: "test-model-b", name: "Test model B" },
            ],
      });
    });
    await page.click("#login");
    const completionRoute = await loginCompletion;
    assert.equal(await page.locator("#login-panel").isVisible(), true);
    assert.equal(await page.locator("#login-code").textContent(), "TEST-CODE");
    assert.equal(
      await page.locator("#login-url").getAttribute("href"),
      "https://github.com/login/device",
    );
    await completionRoute.fulfill({
      json: { message: "GitHub sign-in completed." },
    });
    await page.locator("#login-panel").waitFor({ state: "hidden" });
    assert.equal(await page.locator("#login-code").textContent(), "");
    await page.waitForFunction(() =>
      document
        .querySelector("#copilot-status")
        ?.textContent?.includes("Loaded 2"),
    );
    assert.equal(
      modelRequests,
      1,
      "Successful sign-in must load models without a second button click.",
    );
    assert.equal(await page.locator("#model option").count(), 2);
    emptyCatalog = true;
    await page.click("#models");
    await page.waitForFunction(() =>
      document
        .querySelector("#copilot-status")
        ?.textContent?.includes("No Copilot models"),
    );
    assert.equal(await page.locator("#model").inputValue(), "");
    assert.equal(await page.locator("#summarize").isDisabled(), true);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
