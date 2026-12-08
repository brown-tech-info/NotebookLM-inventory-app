import { z } from "zod";

export const Settings = z.object({
  profile: z
    .string()
    .regex(
      /^(Default|Profile \d+)$/,
      "Use Default or Profile N from chrome://version.",
    ),
  homeUrl: z
    .string()
    .url()
    .refine((value) => {
      const url = new URL(value);
      return (
        url.protocol === "https:" &&
        ["notebook.google.com", "notebooklm.google.com"].includes(
          url.hostname,
        ) &&
        !url.username &&
        !url.password &&
        !url.port &&
        !url.pathname.includes("/notebook/")
      );
    }, "Use the HTTPS NotebookLM home URL, not an individual notebook."),
  downloadFiles: z.boolean().default(true),
});
export type Settings = z.infer<typeof Settings>;

export const Source = z.object({
  id: z.string(),
  title: z.string(),
  type: z.enum(["url", "file", "google-drive", "youtube", "text", "unknown"]),
  url: z.string().nullable(),
  evidence: z.string(),
  download: z.enum([
    "not-requested",
    "link-only",
    "downloaded",
    "unavailable",
    "failed",
  ]),
  localPath: z.string().nullable(),
  sha256: z.string().nullable(),
  bytes: z.number().nullable(),
  issue: z.string().nullable(),
});
export type Source = z.infer<typeof Source>;

export const Notebook = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  description: z.string().nullable(),
  aiDescription: z.string().nullable().default(null),
  metadata: z.record(z.string(), z.string()),
  sources: z.array(Source),
  expectedSourceCount: z.number().nullable(),
  notes: z.array(z.string()),
  artifacts: z.array(z.string()),
  issues: z.array(z.string()),
  status: z.enum(["pending", "complete", "partial", "failed"]),
});
export type Notebook = z.infer<typeof Notebook>;

export const Inventory = z.object({
  schemaVersion: z.literal(1),
  id: z.string().uuid(),
  name: z.string().nullable().default(null),
  savedAt: z.string().nullable().default(null),
  startedAt: z.string(),
  updatedAt: z.string(),
  settings: Settings,
  status: z.enum([
    "running",
    "stopped",
    "complete",
    "partial",
    "failed",
    "interrupted",
  ]),
  discoveryComplete: z.boolean(),
  notebooks: z.array(Notebook),
  issues: z.array(z.string()),
  events: z.array(z.object({ at: z.string(), message: z.string() })),
});
export type Inventory = z.infer<typeof Inventory>;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function safeName(value: string): string {
  const name = value
    .normalize("NFKC")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/g, "")
    .slice(0, 100);
  return !name || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)
    ? `file_${name || "untitled"}`
    : name;
}

export function notebookUrl(value: string, homeUrl?: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    !["notebook.google.com", "notebooklm.google.com"].includes(url.hostname) ||
    url.port ||
    url.username ||
    url.password ||
    !/\/notebook\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname)
  ) {
    throw new Error("Unrecognized notebook URL.");
  }
  url.hash = "";
  const account =
    url.searchParams.get("authuser") ||
    (homeUrl ? new URL(homeUrl).searchParams.get("authuser") : null);
  url.search = "";
  if (account) url.searchParams.set("authuser", account);
  return url.href;
}

export function csvCell(value: unknown): string {
  let text = value == null ? "" : String(value);
  if (/^[\s]*[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export function csv(rows: unknown[][]): string {
  return (
    "\uFEFF" +
    rows.map((row) => row.map(csvCell).join(",")).join("\r\n") +
    "\r\n"
  );
}
