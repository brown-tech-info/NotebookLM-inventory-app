import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { createConnection } from "@playwright/mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { browserScript } from "../src/browser-scripts.js";
import {
  extractResult,
  Discovery,
  Inspection,
  SourceDetail,
} from "../src/browser.js";
import { z } from "zod";

const home = "https://notebook.google.com/";
const notebookUrl = `${home}notebook/fixture`;
const fixture = `<!doctype html><h1>Research</h1>
<div class="notebook-description">Observed description</div><p>1 source</p>
<div class="single-source-container" data-source-id="pdf">
  <button class="source-title">Reference.pdf</button><mat-icon>picture_as_pdf</mat-icon>
</div>
<div class="note-title">Planning note</div><div class="artifact-title">Audio overview</div>
<script>
document.querySelector('.source-title').onclick=()=>{
 const panel=document.createElement('div');panel.className='source-viewer';
 panel.innerHTML='<a class="source-link" href="https://example.test/original.pdf">Open original</a><p>PRIVATE DOCUMENT BODY SENTINEL</p><a href="https://example.test/citation">In-document citation</a><button id="download">Download original</button><button id="back">Back to sources</button>';
 document.body.append(panel);
 panel.querySelector('#back').onclick=()=>panel.remove();
 panel.querySelector('#download').onclick=()=>{
  const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['%PDF-1.4 fixture original']));a.download='Reference.pdf';a.click();
 };
};
</script>`;
const modernFixture = `<!doctype html>
<style>
.single-source-container{position:relative;padding:16px}
.source-stretched-button{position:absolute;inset:0;background:transparent;border:0}
.source-title{position:relative}
@keyframes moving{from{transform:translateX(0)}to{transform:translateX(20px)}}
#close{animation:moving .1s infinite alternate}
source-viewer{display:block;width:0;height:0;overflow:visible}
source-viewer .source-title-container{width:320px}
</style>
<input class="title-input" value="Untitled notebook"><h1>Not the notebook title</h1>
<section class="source-panel">
 <div class="panel-header"><button id="close" aria-label="Close source view" hidden>Close</button></div>
 <div id="rows"></div>
</section>
<script>
setTimeout(()=>{
 document.querySelector('.title-input').value='Hydrated notebook title';
 document.querySelector('#rows').innerHTML='<p>2 sources</p>' +
  '<div class="single-source-container"><button class="source-stretched-button" aria-label="Website"></button><div class="source-title">Website</div><img class="favicon-icon" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"></div>' +
  '<div class="single-source-container"><button class="source-stretched-button" aria-label="Uploaded reference"></button><div class="source-title">Uploaded reference</div><mat-icon class="google-symbols">drive_pdf</mat-icon></div>';
 for(const button of document.querySelectorAll('.source-stretched-button')){
  button.onclick=()=>{
   document.querySelector('#rows').hidden=true;
   const panel=document.createElement('source-viewer');
   panel.innerHTML='<div class="header"><div class="source-title-container"></div></div><p>PRIVATE DOCUMENT BODY SENTINEL</p><a href="https://example.test/citation-only">In-document citation</a>';
   panel.querySelector('.source-title-container').textContent=button.getAttribute('aria-label');
   if(button.getAttribute('aria-label')==='Website'){
    const original=document.createElement('button');original.className='source-link-button';
    original.setAttribute('aria-label','Open in new tab');
    original.onclick=()=>window.open('https://example.test/real-original','_blank');
    setTimeout(()=>panel.querySelector('.source-title-container').append(original),1300);
   }
   document.querySelector('.source-panel').append(panel);
   const close=document.querySelector('#close');close.hidden=false;
   close.onclick=()=>{panel.remove();close.hidden=true;document.querySelector('#rows').hidden=false;};
  };
 }
},1800);
</script>`;

test("real MCP executes discovery, source metadata extraction and original download in isolated Chrome", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "notebook-browser-"));
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const context = await browser.newContext({ acceptDownloads: true });
  let originalNavigations = 0;
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.href === "https://example.test/real-original")
      originalNavigations++;
    const cards = url.searchParams.has("p") ? ["c"] : ["a", "b"];
    const cardPage =
      cards
        .map(
          (id) =>
            `<div class="project-button" data-project-id="${id}" onclick="location.href='/notebook/${id}'"><span class="project-title">Duplicate title</span></div>`,
        )
        .join("") +
      (url.searchParams.has("p")
        ? ""
        : `<button onclick="location.href='/cards?p=2'">Next page</button>`);
    await route.fulfill({
      contentType: "text/html",
      body:
        url.pathname === "/notebook/modern"
          ? modernFixture
          : url.pathname === "/modern"
            ? `<project-button class="project-button"><span class="project-button-title">Home card title</span><a href="${home}notebook/modern"></a></project-button>`
            : url.pathname.includes("/notebook/")
              ? fixture
              : url.pathname === "/cards"
                ? cardPage
                : `<a href="${notebookUrl}">Research</a>`,
    });
  });
  const mcp = await createConnection(
    { outputDir: root, webmcp: false },
    async () => context,
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "inventory-fixture-test", version: "1.0" });
  try {
    await mcp.connect(b);
    await client.connect(a);
    const tools = await client.listTools();
    const tool = tools.tools.find(
      (item) => item.name === "browser_run_code_unsafe",
    );
    assert.ok(
      tool,
      "Pinned MCP must expose the expected application-only code tool.",
    );
    async function run<T>(
      operation: string,
      input: object,
      schema: z.ZodType<T>,
    ): Promise<T> {
      const result = await client.callTool(
        {
          name: tool!.name,
          arguments: {
            code: browserScript.replace(
              "PAYLOAD",
              JSON.stringify({ operation, input }),
            ),
          },
        },
        undefined,
        { timeout: 60_000 },
      );
      assert.equal(result.isError, undefined, JSON.stringify(result));
      const texts = Array.isArray(result.content)
        ? result.content
            .filter((part) => part.type === "text")
            .map((part) => String(part.text))
        : [];
      return schema.parse(extractResult(texts));
    }
    await run("connect", { homeUrl: home }, z.object({ url: z.string() }));
    const found = await run("discover", { homeUrl: home }, Discovery);
    assert.equal(found.notebooks.length, 1);
    assert.equal(found.exhausted, true);
    const inspection = await run(
      "inspect",
      { url: notebookUrl, title: "Research" },
      Inspection,
    );
    assert.equal(inspection.sources[0]?.title, "Reference.pdf");
    assert.equal(inspection.expectedSourceCount, 1);
    assert.deepEqual(inspection.notes, ["Planning note"]);
    assert.equal(
      JSON.stringify(inspection).includes("PRIVATE DOCUMENT BODY SENTINEL"),
      false,
    );
    const destination = path.join(root, "original.pdf");
    const detail = await run(
      "source",
      {
        key: "pdf",
        title: "Reference.pdf",
        notebookUrl,
        downloadFiles: true,
        destination,
      },
      SourceDetail,
    );
    assert.equal(detail.url, "https://example.test/original.pdf");
    assert.equal(detail.download?.suggestedFilename, "Reference.pdf");
    assert.equal(
      JSON.stringify(detail).includes("PRIVATE DOCUMENT BODY SENTINEL"),
      false,
    );
    assert.equal(
      await readFile(destination, "utf8"),
      "%PDF-1.4 fixture original",
    );
    const cardDiscovery = await run(
      "discover",
      { homeUrl: home + "cards" },
      Discovery,
    );
    assert.equal(
      cardDiscovery.notebooks.length,
      3,
      "Duplicate notebook titles on paginated cards must not be deduplicated.",
    );
    assert.equal(cardDiscovery.exhausted, true);
    const modernDiscovery = await run(
      "discover",
      { homeUrl: home + "modern" },
      Discovery,
    );
    assert.deepEqual(modernDiscovery.notebooks, [
      { url: home + "notebook/modern", title: "Home card title" },
    ]);
    const modernInspection = await run(
      "inspect",
      { url: home + "notebook/modern", title: "Home card title" },
      Inspection,
    );
    assert.equal(modernInspection.title, "Hydrated notebook title");
    assert.equal(modernInspection.sources.length, 2);
    assert.match(modernInspection.sources[0]!.icon, /\bweb\b/);
    assert.match(modernInspection.sources[1]!.icon, /drive_pdf/);
    const pageCount = context.pages().length;
    for (const row of modernInspection.sources) {
      const source = await run(
        "source",
        {
          ...row,
          notebookUrl: home + "notebook/modern",
          downloadFiles: true,
          destination: path.join(root, "modern.download"),
        },
        SourceDetail,
      );
      assert.equal(
        source.url,
        row.title === "Website" ? "https://example.test/real-original" : null,
      );
      assert.equal(source.download, null);
      assert.equal(
        JSON.stringify(source).includes("PRIVATE DOCUMENT BODY SENTINEL"),
        false,
      );
      assert.equal(context.pages().length, pageCount);
    }
    assert.equal(
      originalNavigations,
      0,
      "Reading an original URL must not load that website or depend on its response.",
    );
  } finally {
    await client.close();
    await mcp.close();
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
