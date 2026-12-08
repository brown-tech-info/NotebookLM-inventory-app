import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, SourceRow } from "./browser.js";
import { Discovery, Inspection, SourceDetail } from "./browser.js";
import { downloadableUrl, downloadPublicFile, fileInfo } from "./download.js";
import {
  errorMessage,
  notebookUrl,
  safeName,
  type Inventory,
  type Notebook,
  type Settings,
  type Source,
} from "./model.js";
import { Store } from "./store.js";

export function classifySource(
  row: SourceRow,
  url: string | null,
): Source["type"] {
  const fileLike =
    /\.(pdf|docx?|pptx?|xlsx?|epub|csv|txt|md|mp3|wav|m4a)$/i.test(row.title) ||
    /picture_as_pdf|drive_pdf|description|audio_file|image/.test(row.icon);
  if (url) {
    const host = new URL(url).hostname;
    if (
      host === "youtu.be" ||
      host === "youtube.com" ||
      host.endsWith(".youtube.com")
    )
      return "youtube";
    if (["docs.google.com", "drive.google.com"].includes(host))
      return "google-drive";
    if (downloadableUrl(url) || fileLike) return "file";
    return "url";
  }
  if (fileLike) return "file";
  if (/text_snippet|content_paste/.test(row.icon)) return "text";
  if (/\b(web|link|language)\b/.test(row.icon)) return "url";
  return "unknown";
}

export function newInventory(settings: Settings): Inventory {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    id: randomUUID(),
    name: null,
    savedAt: null,
    startedAt: now,
    updatedAt: now,
    settings,
    status: "running",
    discoveryComplete: false,
    notebooks: [],
    issues: [],
    events: [],
  };
}

export class Scanner {
  readonly abort = new AbortController();
  constructor(
    readonly store: Store,
    readonly inventory: Inventory,
    private readonly browser: Browser,
  ) {}

  async log(message: string): Promise<void> {
    this.inventory.events.push({ at: new Date().toISOString(), message });
    await this.store.save(this.inventory);
  }

  async run(): Promise<void> {
    const inventory = this.inventory;
    inventory.status = "running";
    try {
      if (!inventory.discoveryComplete) {
        await this.log(
          "Discovering notebooks. Approve the Playwright extension connection if prompted.",
        );
        const found = await this.browser.run(
          "discover",
          { homeUrl: inventory.settings.homeUrl },
          Discovery,
        );
        for (const item of found.notebooks) {
          const url = notebookUrl(item.url, inventory.settings.homeUrl);
          if (!inventory.notebooks.some((n) => n.url === url)) {
            inventory.notebooks.push({
              id: randomUUID(),
              title: item.title || "Untitled notebook",
              url,
              description: null,
              aiDescription: null,
              metadata: {},
              sources: [],
              expectedSourceCount: null,
              notes: [],
              artifacts: [],
              issues: [],
              status: "pending",
            });
          }
        }
        inventory.discoveryComplete = found.exhausted;
        if (!found.exhausted)
          inventory.issues.push(
            "Discovery reached its safety limit. Not all notebooks may be listed.",
          );
        await this.log(`Discovered ${inventory.notebooks.length} notebooks.`);
      }
      for (const notebook of inventory.notebooks) {
        if (this.abort.signal.aborted) break;
        if (notebook.status === "complete") continue;
        await this.inspect(notebook);
      }
      inventory.status = this.abort.signal.aborted
        ? "stopped"
        : inventory.discoveryComplete &&
            inventory.notebooks.every((n) => n.status === "complete")
          ? "complete"
          : "partial";
      await this.log(`Scan ${inventory.status}.`);
    } catch (error) {
      inventory.status = this.abort.signal.aborted ? "stopped" : "failed";
      inventory.issues.push(errorMessage(error));
      await this.log(`Scan ${inventory.status}: ${errorMessage(error)}`);
    } finally {
      try {
        await this.browser.close();
      } catch (error) {
        inventory.issues.push(
          `Browser disconnect failed: ${errorMessage(error)}`,
        );
        if (inventory.status === "complete") inventory.status = "partial";
      }
      await this.store.save(inventory);
    }
  }

  private async inspect(notebook: Notebook): Promise<void> {
    try {
      await this.log(`Inspecting ${notebook.title}`);
      const inspection = await this.browser.run(
        "inspect",
        { url: notebook.url, title: notebook.title },
        Inspection,
      );
      notebook.title = inspection.title;
      notebook.description = inspection.description;
      notebook.expectedSourceCount = inspection.expectedSourceCount;
      notebook.notes = inspection.notes;
      notebook.artifacts = inspection.artifacts;
      notebook.metadata = {
        sharing: inspection.sharing || "Not exposed",
        ownership: "Not exposed",
        dates: "Not exposed",
        notesAndArtifacts:
          "Visible titles only; absence is not a verified zero count.",
        observedAt: new Date().toISOString(),
      };
      notebook.issues = [];
      if (!inspection.exhausted)
        notebook.issues.push("Source discovery reached its safety limit.");
      if (inspection.ambiguousSources)
        notebook.issues.push(
          "Duplicate source titles without stable IDs were found; verify source identities manually.",
        );
      if (!inspection.sources.length && !inspection.empty)
        notebook.issues.push(
          "No source rows recognized; source completeness could not be verified.",
        );
      if (
        inspection.expectedSourceCount !== null &&
        inspection.expectedSourceCount !== inspection.sources.length
      )
        notebook.issues.push(
          `Source count mismatch: UI reports ${inspection.expectedSourceCount}; found ${inspection.sources.length}.`,
        );
      const rows = inspection.sources;
      notebook.sources = notebook.sources.filter((s) =>
        rows.some((row) => (row.key || row.title) === s.id),
      );
      if (new Set(rows.map((s) => s.key || s.title)).size !== rows.length)
        notebook.issues.push(
          "Sources without stable IDs have duplicate titles; verify them manually.",
        );
      for (const row of rows) {
        if (this.abort.signal.aborted) break;
        const id = row.key || row.title;
        const previous = notebook.sources.find((s) => s.id === id);
        if (previous?.download === "downloaded" && previous.localPath) {
          const filename = path.resolve(
            this.store.directory(this.inventory.id),
            previous.localPath,
          );
          if (
            !path
              .relative(this.store.directory(this.inventory.id), filename)
              .startsWith("..")
          ) {
            try {
              const info = await fileInfo(filename);
              if (
                info.sha256 === previous.sha256 &&
                info.bytes === previous.bytes
              )
                continue;
            } catch (error) {
              if (!(
                error instanceof Error &&
                "code" in error &&
                error.code === "ENOENT"
              ))
                throw error;
            }
          }
        }
        const source = await this.inspectSource(notebook, row);
        const index = notebook.sources.findIndex((s) => s.id === id);
        if (index < 0) notebook.sources.push(source);
        else notebook.sources[index] = source;
        await this.log(`Recorded source: ${row.title}`);
      }
      if (this.abort.signal.aborted) {
        notebook.status = "partial";
        return;
      }
      notebook.status =
        notebook.issues.length || notebook.sources.some((s) => s.issue)
          ? "partial"
          : "complete";
    } catch (error) {
      notebook.status = "failed";
      notebook.issues.push(errorMessage(error));
      await this.log(`Notebook needs attention: ${errorMessage(error)}`);
    }
  }

  private async inspectSource(
    notebook: Notebook,
    row: SourceRow,
  ): Promise<Source> {
    const source: Source = {
      id: row.key || row.title,
      title: row.title,
      type: classifySource(row, null),
      url: null,
      evidence: `Source list icon: ${row.icon || "not exposed"}`,
      download: this.inventory.settings.downloadFiles
        ? "unavailable"
        : "not-requested",
      localPath: null,
      sha256: null,
      bytes: null,
      issue: null,
    };
    const directory = path.join(
      this.store.directory(this.inventory.id),
      "files",
      notebook.id,
    );
    await mkdir(directory, { recursive: true });
    const temp = path.join(directory, `${randomUUID()}.download`);
    try {
      const detail = await this.browser.run(
        "source",
        {
          ...row,
          notebookUrl: notebook.url,
          destination: temp,
          downloadFiles: this.inventory.settings.downloadFiles,
        },
        SourceDetail,
      );
      if (detail.url) {
        const url = new URL(detail.url);
        if (
          !["https:", "http:"].includes(url.protocol) ||
          url.username ||
          url.password
        )
          throw new Error("Source viewer exposed an unsafe original URL.");
        source.url = url.href;
      }
      source.type = classifySource(row, source.url);
      source.evidence = detail.evidence;
      let filename = detail.download?.suggestedFilename;
      if (
        !filename &&
        source.url &&
        source.type === "file" &&
        this.inventory.settings.downloadFiles
      ) {
        await downloadPublicFile(source.url, temp, this.abort.signal);
        filename = downloadableUrl(source.url)
          ? decodeURIComponent(
              new URL(source.url).pathname.split("/").pop() || row.title,
            )
          : row.title;
      }
      if (filename) {
        const info = await fileInfo(temp);
        const destination = path.join(
          directory,
          `${info.sha256.slice(0, 12)}-${safeName(filename)}`,
        );
        await rename(temp, destination);
        Object.assign(source, info, {
          download: "downloaded",
          localPath: path.relative(
            this.store.directory(this.inventory.id),
            destination,
          ),
        });
      } else if (["url", "youtube"].includes(source.type) && source.url) {
        source.download = "link-only";
      } else if (source.type === "url") {
        source.issue =
          "Original website URL was not exposed. Open the source in NotebookLM and verify its original link manually.";
      } else if (source.type === "unknown") {
        source.issue =
          "Source type and original URL could not be verified. Inspect this source manually in NotebookLM.";
      } else if (this.inventory.settings.downloadFiles) {
        source.issue =
          "No original-file download exposed by NotebookLM. Locate the uploaded file on your computer or at its original provider; extracted text is not the original file.";
      }
    } catch (error) {
      source.download = "failed";
      source.issue = errorMessage(error);
      // A failed viewer/download can leave the source panel open. Reopen the notebook before continuing.
      try {
        await this.browser.run(
          "inspect",
          { url: notebook.url, title: notebook.title },
          Inspection,
        );
      } catch (recoveryError) {
        throw new Error(
          `Source inspection failed (${source.issue}); notebook recovery also failed (${errorMessage(recoveryError)}).`,
        );
      }
    } finally {
      await rm(temp, { force: true });
    }
    return source;
  }
}
