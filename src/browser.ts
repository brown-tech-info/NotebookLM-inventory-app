import { createRequire } from "node:module";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { browserScript } from "./browser-scripts.js";
import type { Settings } from "./model.js";

const require = createRequire(import.meta.url);
export const Discovery = z.object({
  notebooks: z.array(z.object({ url: z.string(), title: z.string() })),
  exhausted: z.boolean(),
});
export const SourceRow = z.object({
  key: z.string().nullable(),
  title: z.string(),
  label: z.string(),
  icon: z.string(),
});
export type SourceRow = z.infer<typeof SourceRow>;
export const Inspection = z.object({
  title: z.string(),
  description: z.string().nullable(),
  sources: z.array(SourceRow),
  expectedSourceCount: z.number().nullable(),
  notes: z.array(z.string()),
  artifacts: z.array(z.string()),
  sharing: z.string().nullable(),
  empty: z.boolean(),
  exhausted: z.boolean(),
  ambiguousSources: z.boolean().default(false),
});
export const SourceDetail = z.object({
  url: z.string().nullable(),
  download: z.object({ suggestedFilename: z.string() }).nullable(),
  evidence: z.string(),
});

export interface Browser {
  run<T>(operation: string, input: object, schema: z.ZodType<T>): Promise<T>;
  close(): Promise<void>;
}

export function extractResult(texts: string[]): unknown {
  for (const text of texts) {
    const match = text.match(/### Result\s*\n([\s\S]*?)(?=\n### |$)/);
    if (match) return JSON.parse(match[1]!.trim());
    try {
      return JSON.parse(text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  throw new Error(
    "Playwright returned no structured result. The MCP response format may have changed.",
  );
}

export class McpBrowser implements Browser {
  private readonly client = new Client({
    name: "notebook-inventory",
    version: "0.1.0",
  });
  private transport?: StdioClientTransport;
  private tool = "";

  async connect(
    settings: Settings,
    output: string,
    token?: string,
  ): Promise<void> {
    const cli = path.join(
      path.dirname(require.resolve("@playwright/mcp/package.json")),
      "cli.js",
    );
    const env: Record<string, string> = {};
    for (const name of [
      "PATH",
      "SystemRoot",
      "WINDIR",
      "TEMP",
      "TMP",
      "USERPROFILE",
      "HOME",
      "LOCALAPPDATA",
      "APPDATA",
      "PROGRAMFILES",
      "PROGRAMFILES(X86)",
      "COMSPEC",
    ]) {
      const value = process.env[name];
      if (value) env[name] = value;
    }
    if (token) env.PLAYWRIGHT_MCP_EXTENSION_TOKEN = token;
    this.transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        cli,
        "--extension",
        "--browser",
        "chrome",
        "--profile-dir-name",
        settings.profile,
        "--session-name",
        "Notebook migration inventory",
        "--output-dir",
        output,
        "--image-responses",
        "omit",
        "--console-level",
        "error",
      ],
      env,
      cwd: output,
      stderr: "pipe",
    });
    await this.client.connect(this.transport);
    const tools = await this.client.listTools();
    this.tool =
      tools.tools.find((t) => t.name === "browser_run_code_unsafe")?.name ||
      tools.tools.find((t) => t.name === "browser_run_code")?.name ||
      "";
    if (!this.tool)
      throw new Error(
        "The installed Playwright MCP does not expose the required code tool.",
      );
    await this.run(
      "connect",
      { homeUrl: settings.homeUrl },
      z.object({ url: z.string(), title: z.string() }),
    );
  }

  async run<T>(
    operation: string,
    input: object,
    schema: z.ZodType<T>,
  ): Promise<T> {
    const code = browserScript.replace(
      "PAYLOAD",
      JSON.stringify({ operation, input }),
    );
    const result = await this.client.callTool(
      { name: this.tool, arguments: { code } },
      undefined,
      { timeout: 1_800_000 },
    );
    const texts = Array.isArray(result.content)
      ? result.content
          .filter((part) => part.type === "text")
          .map((part) => String(part.text))
      : [];
    if (result.isError) {
      // Do not surface full MCP responses: they may contain document text or signed URLs.
      const known = texts
        .join("\n")
        .match(/(?:Error:|### Error)\s*([^\n]+)/)?.[1];
      throw new Error(
        known?.slice(0, 300) ||
          "Playwright operation failed. Check browser approval, login, and the page layout.",
      );
    }
    return schema.parse(extractResult(texts));
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
