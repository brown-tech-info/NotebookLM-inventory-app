import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { Inventory, csv } from "./model.js";

export class Store {
  constructor(readonly root: string) {}

  directory(id: string): string {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid inventory ID.");
    return path.join(this.root, id);
  }

  async load(id: string): Promise<Inventory> {
    return Inventory.parse(
      JSON.parse(
        await readFile(path.join(this.directory(id), "inventory.json"), "utf8"),
      ),
    );
  }

  async list(): Promise<Inventory[]> {
    await mkdir(this.root, { recursive: true });
    const results: Inventory[] = [];
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name))
        results.push(await this.load(entry.name));
    }
    return results.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  async recover(): Promise<void> {
    for (const inventory of await this.list()) {
      if (inventory.status === "running") {
        inventory.status = "interrupted";
        inventory.issues.push(
          "The app exited during this scan. Resume to retry unfinished notebooks.",
        );
        await this.save(inventory);
      }
    }
  }

  async save(inventory: Inventory): Promise<void> {
    inventory.updatedAt = new Date().toISOString();
    const dir = this.directory(inventory.id);
    await mkdir(path.join(dir, "files"), { recursive: true });
    await this.atomic(
      path.join(dir, "inventory.json"),
      JSON.stringify(inventory, null, 2),
    );
    await this.atomic(
      path.join(dir, "notebooks.csv"),
      csv([
        [
          "Notebook",
          "URL",
          "Observed description",
          "AI description (metadata only)",
          "Status",
          "Expected sources",
          "Inventoried sources",
          "Notes (titles only)",
          "Artifacts (titles only)",
          "Issues",
        ],
        ...inventory.notebooks.map((n) => [
          n.title,
          n.url,
          n.description,
          n.aiDescription,
          n.status,
          n.expectedSourceCount,
          n.sources.length,
          n.notes.join("; "),
          n.artifacts.join("; "),
          n.issues.join("; "),
        ]),
      ]),
    );
    await this.atomic(
      path.join(dir, "sources.csv"),
      csv([
        [
          "Notebook",
          "Notebook URL",
          "Source",
          "Type",
          "Original URL",
          "Download",
          "Local file",
          "SHA256",
          "Bytes",
          "Evidence",
          "Issue",
        ],
        ...inventory.notebooks.flatMap((n) =>
          n.sources.map((s) => [
            n.title,
            n.url,
            s.title,
            s.type,
            s.url,
            s.download,
            s.localPath,
            s.sha256,
            s.bytes,
            s.evidence,
            s.issue,
          ]),
        ),
      ]),
    );
    const lines = [
      "# M365 Copilot Notebook recreation checklist",
      "",
      `Scan: ${inventory.startedAt} | Status: ${inventory.status}`,
      ...(inventory.name ? [`Saved name: ${inventory.name}`] : []),
      `Discovery exhausted detected controls: ${inventory.discoveryComplete ? "yes" : "no"}`,
      "",
      "This is an inventory, not an M365 import format. Verify access, licensing, source compatibility and sharing in the destination tenant.",
      "Only downloaded originals are included. No extracted text, note bodies, chats or generated artifacts are exported.",
      "Completeness is based on detected UI controls, not a Google API guarantee. Review source counts and warnings.",
      "",
      ...inventory.issues.map((issue) => `WARNING: ${issue}`),
      "",
    ];
    for (const n of inventory.notebooks) {
      lines.push(
        `## ${n.title.replace(/[\r\n]/g, " ")}`,
        "",
        `Original: ${n.url}`,
        `Status: ${n.status}`,
        `Description: ${n.description || "Not exposed by the UI."}`,
        "",
        "[ ] Create the destination Copilot Notebook.",
        "[ ] Upload recovered originals to the appropriate M365 location and add references.",
        "[ ] Add supported web links; recover unavailable originals manually.",
        "[ ] Reapply sharing intentionally; permissions do not migrate with this package.",
        "[ ] Compare source counts and test grounded answers.",
        "",
      );
      for (const s of n.sources)
        lines.push(
          `- ${s.title.replace(/[\r\n]/g, " ")} | ${s.type} | ${s.url || "No original URL exposed"} | ${s.localPath || s.download}${s.issue ? ` | ${s.issue}` : ""}`,
        );
      for (const issue of n.issues) lines.push(`WARNING: ${issue}`);
      lines.push("");
    }
    await this.atomic(
      path.join(dir, "recreation-checklist.md"),
      lines.join("\n"),
    );
  }

  private async atomic(filename: string, value: string): Promise<void> {
    await writeFile(filename + ".tmp", value, "utf8");
    await rename(filename + ".tmp", filename);
  }
}
