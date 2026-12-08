import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { z } from "zod";
import { Inspection, type Browser } from "../src/browser.js";
import { classifySource, newInventory, Scanner } from "../src/scan.js";
import { Store } from "../src/store.js";

const settings = {
  profile: "Default",
  homeUrl: "https://notebook.google.com/",
  downloadFiles: true,
};
const url = "https://notebook.google.com/notebook/test-id";

class FixtureBrowser implements Browser {
  inspected = 0;
  closed = false;
  failDownload = false;
  count = 2;
  async run<T>(
    operation: string,
    _input: object,
    schema: z.ZodType<T>,
  ): Promise<T> {
    if (operation === "discover")
      return schema.parse({
        notebooks: [
          { url, title: "Research" },
          { url: url + "?duplicate=1", title: "Research duplicate" },
        ],
        exhausted: true,
      });
    if (operation === "inspect") {
      this.inspected++;
      return schema.parse({
        title: "Research",
        description: null,
        sharing: null,
        sources: [
          { key: "web", title: "Web", icon: "link", label: "" },
          {
            key: "file",
            title: "Original.pdf",
            icon: "picture_as_pdf",
            label: "",
          },
        ],
        expectedSourceCount: this.count,
        empty: false,
        exhausted: true,
        notes: ["Note title"],
        artifacts: ["Audio overview"],
      });
    }
    if (this.failDownload) throw new Error("Viewer failed.");
    const sourceInput = z
      .object({ key: z.string(), destination: z.string() })
      .parse(_input);
    if (sourceInput.key === "file") {
      await writeFile(sourceInput.destination, "%PDF-1.4 fixture");
      return schema.parse({
        url: null,
        download: { suggestedFilename: "Original.pdf" },
        evidence: "Browser download",
      });
    }
    return schema.parse({
      url: "https://example.test/article",
      download: null,
      evidence: "Original-source link exposed",
    });
  }
  async close() {
    this.closed = true;
  }
}

test("scan persists deduplicated notebook associations, URLs and export package", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "notebook-scan-"));
  try {
    const store = new Store(root);
    const inventory = newInventory(settings);
    const browser = new FixtureBrowser();
    await new Scanner(store, inventory, browser).run();
    assert.equal(inventory.status, "complete");
    assert.equal(inventory.notebooks.length, 1);
    assert.equal(inventory.notebooks[0]?.sources.length, 2);
    assert.equal(
      inventory.notebooks[0]?.sources[0]?.url,
      "https://example.test/article",
    );
    const original = inventory.notebooks[0]?.sources[1];
    assert.equal(original?.download, "downloaded");
    assert.equal(original?.bytes, 16);
    assert.equal(
      await readFile(
        path.join(store.directory(inventory.id), original!.localPath!),
        "utf8",
      ),
      "%PDF-1.4 fixture",
    );
    assert.equal(browser.closed, true);
    const saved = await store.load(inventory.id);
    assert.equal(saved.notebooks[0]?.description, null);
    assert.match(
      await readFile(
        path.join(store.directory(inventory.id), "sources.csv"),
        "utf8",
      ),
      /example.test/,
    );
    assert.match(
      await readFile(
        path.join(store.directory(inventory.id), "recreation-checklist.md"),
        "utf8",
      ),
      /permissions do not migrate/,
    );
    assert.equal((await store.list()).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("source failure is recorded and count mismatches cannot produce a complete scan", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "notebook-partial-"));
  try {
    const inventory = newInventory(settings);
    const browser = new FixtureBrowser();
    browser.failDownload = true;
    browser.count = 3;
    await new Scanner(new Store(root), inventory, browser).run();
    assert.equal(inventory.status, "partial");
    assert.match(
      inventory.notebooks[0]?.issues.join(" ") || "",
      /count mismatch/,
    );
    assert.equal(inventory.notebooks[0]?.sources[0]?.download, "failed");
    assert.match(
      inventory.notebooks[0]?.sources[0]?.issue || "",
      /Viewer failed/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("restart recovery and resume preserve completed notebooks", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "notebook-resume-"));
  try {
    const store = new Store(root);
    const inventory = newInventory(settings);
    const browser = new FixtureBrowser();
    await new Scanner(store, inventory, browser).run();
    inventory.status = "running";
    await store.save(inventory);
    await store.recover();
    const saved = await store.load(inventory.id);
    assert.equal(saved.status, "interrupted");
    const resumedBrowser = new FixtureBrowser();
    await new Scanner(store, saved, resumedBrowser).run();
    assert.equal(resumedBrowser.inspected, 0);
    assert.equal(saved.status, "complete");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stop preserves pending notebook rather than claiming completion", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "notebook-stop-"));
  try {
    const inventory = newInventory(settings);
    const scanner = new Scanner(
      new Store(root),
      inventory,
      new FixtureBrowser(),
    );
    scanner.abort.abort();
    await scanner.run();
    assert.equal(inventory.status, "stopped");
    assert.equal(inventory.notebooks[0]?.status, "pending");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("current source icons distinguish uploaded PDFs and websites with missing URLs", async () => {
  const pdf = {
    key: null,
    title: "Uploaded reference",
    label: "",
    icon: "drive_pdf",
  };
  const website = {
    key: null,
    title: "Website",
    label: "",
    icon: "more_vert web",
  };
  assert.equal(classifySource(pdf, null), "file");
  assert.equal(classifySource(website, null), "url");
  const root = await mkdtemp(path.join(os.tmpdir(), "notebook-source-types-"));
  try {
    class CurrentUiBrowser extends FixtureBrowser {
      override async run<T>(
        operation: string,
        input: object,
        schema: z.ZodType<T>,
      ): Promise<T> {
        if (operation === "inspect") {
          const result = await super.run(operation, input, Inspection);
          return schema.parse({ ...result, sources: [pdf, website] });
        }
        if (operation === "source")
          return schema.parse({
            url: null,
            download: null,
            evidence: "No original exposed",
          });
        return super.run(operation, input, schema);
      }
    }
    const inventory = newInventory(settings);
    await new Scanner(new Store(root), inventory, new CurrentUiBrowser()).run();
    assert.equal(inventory.status, "partial");
    const sources = inventory.notebooks[0]!.sources;
    assert.equal(sources[0]!.type, "file");
    assert.match(sources[0]!.issue!, /uploaded file/);
    assert.equal(sources[1]!.type, "url");
    assert.equal(sources[1]!.download, "unavailable");
    assert.match(sources[1]!.issue!, /Original website URL/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
