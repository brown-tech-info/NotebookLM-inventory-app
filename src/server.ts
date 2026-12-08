import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { McpBrowser } from "./browser.js";
import { CopilotService } from "./copilot.js";
import { errorMessage, Settings, type Inventory } from "./model.js";
import { newInventory, Scanner } from "./scan.js";
import { Store } from "./store.js";
import { discoverChromeProfiles } from "./profiles.js";

const publicRoot = path.resolve("public");

export async function startServer(
  options: { root?: string; port?: number; profileStatePath?: string } = {},
) {
  const store = new Store(
    path.resolve(
      options.root || process.env.INVENTORY_OUTPUT_DIR || "inventory-data",
    ),
  );
  await store.recover();
  const copilot = new CopilotService(store.root);
  const csrf = randomBytes(32).toString("hex");
  let active: { scanner: Scanner; task: Promise<void> } | undefined;
  let busy = false;
  let login: Awaited<ReturnType<CopilotService["beginLogin"]>> | undefined;
  let loginTimer: NodeJS.Timeout | undefined;
  let origin = "";

  function json(response: ServerResponse, status: number, data: unknown) {
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
    });
    response.end(JSON.stringify(data));
  }

  async function body(request: IncomingMessage): Promise<unknown> {
    if (!request.headers["content-type"]?.startsWith("application/json"))
      throw new Error("Expected application/json.");
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 16_384) throw new Error("Request too large.");
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  async function launch(inventory: Inventory, token?: string) {
    const browser = new McpBrowser();
    const scanner = new Scanner(store, inventory, browser);
    await store.save(inventory);
    const task = (async () => {
      try {
        await scanner.log(
          "Connecting to Chrome. Approve access in the selected profile.",
        );
        await browser.connect(
          inventory.settings,
          store.directory(inventory.id),
          token,
        );
        if (scanner.abort.signal.aborted) {
          inventory.status = "stopped";
          await browser.close();
          await store.save(inventory);
        } else await scanner.run();
      } catch (error) {
        inventory.status = scanner.abort.signal.aborted ? "stopped" : "failed";
        inventory.issues.push(errorMessage(error));
        try {
          await browser.close();
        } catch (closeError) {
          inventory.issues.push(
            `Browser disconnect: ${errorMessage(closeError)}`,
          );
        }
        await store.save(inventory);
      }
    })();
    active = { scanner, task };
    void task.then(
      () => {
        if (active?.scanner === scanner) active = undefined;
      },
      (error) => {
        console.error("Could not persist scan result:", errorMessage(error));
        if (active?.scanner === scanner) active = undefined;
      },
    );
  }

  const server = createServer((request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    void route(request, response).catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy(error instanceof Error ? error : undefined);
        return;
      }
      json(
        response,
        error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 500,
        {
          error: errorMessage(error),
        },
      );
    });
  });

  async function route(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (
      !origin ||
      request.headers.host !== new URL(origin).host ||
      (request.headers.origin && request.headers.origin !== origin) ||
      request.headers["sec-fetch-site"] === "cross-site"
    ) {
      json(response, 403, {
        error: "Only this app's localhost origin is allowed.",
      });
      return;
    }
    const url = new URL(request.url || "/", origin);
    if (url.pathname === "/api/bootstrap" && request.method === "GET") {
      const profiles = await discoverChromeProfiles(options.profileStatePath);
      json(response, 200, {
        csrf,
        outputRoot: store.root,
        active: active?.scanner.inventory.id || null,
        busy,
        ...profiles,
      });
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      if (request.headers["x-inventory-token"] !== csrf) {
        json(response, 403, {
          error: "Invalid session token. Reload the page.",
        });
        return;
      }
      if (url.pathname === "/api/inventories" && request.method === "GET") {
        json(response, 200, await store.list());
        return;
      }
      const saveMatch = url.pathname.match(
        /^\/api\/inventories\/([a-f0-9-]{36})\/save$/,
      );
      if (saveMatch && request.method === "POST") {
        if (active || busy) {
          json(response, 409, {
            error: "Finish the current operation before saving.",
          });
          return;
        }
        busy = true;
        try {
          const input = z
            .object({ name: z.string().trim().min(1).max(100) })
            .parse(await body(request));
          const inventory = await store.load(saveMatch[1]!);
          inventory.name = input.name;
          inventory.savedAt = new Date().toISOString();
          await store.save(inventory);
          json(response, 200, { id: inventory.id, name: inventory.name });
        } finally {
          busy = false;
        }
        return;
      }
      if (url.pathname === "/api/scan" && request.method === "POST") {
        if (active || busy) {
          json(response, 409, { error: "Another operation is running." });
          return;
        }
        busy = true;
        try {
          const input = z
            .object({
              settings: Settings,
              extensionToken: z.string().max(4096).optional(),
              resumeId: z.string().uuid().optional(),
            })
            .parse(await body(request));
          const inventory = input.resumeId
            ? await store.load(input.resumeId)
            : newInventory(input.settings);
          if (
            input.resumeId &&
            (inventory.settings.profile !== input.settings.profile ||
              inventory.settings.homeUrl !== input.settings.homeUrl)
          ) {
            json(response, 400, {
              error: "Resume must use the original profile and home URL.",
            });
            return;
          }
          inventory.status = "running";
          await launch(inventory, input.extensionToken);
          json(response, 202, { id: inventory.id });
        } finally {
          busy = false;
        }
        return;
      }
      if (url.pathname === "/api/stop" && request.method === "POST") {
        active?.scanner.abort.abort();
        json(response, 200, {
          message:
            "Stop requested. Waiting for the current browser operation; downloads may finish first.",
        });
        return;
      }
      if (url.pathname === "/api/login" && request.method === "POST") {
        if (active || busy) {
          json(response, 409, { error: "Finish the current operation first." });
          return;
        }
        busy = true;
        try {
          login = await copilot.beginLogin();
          const current = login;
          loginTimer = setTimeout(
            () => {
              void current
                .cancel()
                .catch((error) =>
                  console.error("Sign-in cleanup failed:", errorMessage(error)),
                )
                .finally(() => {
                  if (login === current) {
                    login = undefined;
                    busy = false;
                  }
                });
            },
            (login.details.expiresIn + 30) * 1000,
          );
          json(response, 200, login.details);
        } catch (error) {
          busy = false;
          throw error;
        }
        return;
      }
      if (url.pathname === "/api/login/complete" && request.method === "POST") {
        const current = login;
        if (!current) {
          json(response, 409, { error: "No active sign-in. Start again." });
          return;
        }
        try {
          await current.complete();
          json(response, 200, {
            message: "GitHub sign-in completed.",
          });
        } finally {
          clearTimeout(loginTimer);
          if (login === current) {
            login = undefined;
            busy = false;
          }
        }
        return;
      }
      if (url.pathname === "/api/login/cancel" && request.method === "POST") {
        const current = login;
        try {
          await current?.cancel();
          json(response, 200, { message: "Sign-in cancelled." });
        } finally {
          clearTimeout(loginTimer);
          if (login === current) {
            login = undefined;
            busy = false;
          }
        }
        return;
      }
      if (url.pathname === "/api/models" && request.method === "POST") {
        if (active || busy) {
          json(response, 409, { error: "Finish the current operation first." });
          return;
        }
        busy = true;
        try {
          json(response, 200, await copilot.models());
        } finally {
          busy = false;
        }
        return;
      }
      if (url.pathname === "/api/summarize" && request.method === "POST") {
        if (active || busy) {
          json(response, 409, { error: "Finish the current operation first." });
          return;
        }
        busy = true;
        try {
          const input = z
            .object({
              id: z.string().uuid(),
              model: z.string().min(1).max(200),
              consent: z.literal(true),
            })
            .parse(await body(request));
          const inventory = await store.load(input.id);
          try {
            await copilot.summarize(inventory, input.model);
            inventory.events.push({
              at: new Date().toISOString(),
              message:
                "Copilot descriptions generated from notebook and source titles only.",
            });
          } catch (error) {
            inventory.issues.push(
              `Copilot summary failed: ${errorMessage(error)}`,
            );
            throw error;
          } finally {
            await store.save(inventory);
          }
          json(response, 200, { message: "Descriptions generated." });
        } finally {
          busy = false;
        }
        return;
      }
      const exportMatch = url.pathname.match(
        /^\/api\/export\/([a-f0-9-]{36})\/(inventory\.json|notebooks\.csv|sources\.csv|recreation-checklist\.md)$/,
      );
      if (exportMatch && request.method === "GET") {
        const filename = path.join(
          store.directory(exportMatch[1]!),
          exportMatch[2]!,
        );
        const content = await readFile(filename);
        response.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${exportMatch[2]}"`,
        });
        response.end(content);
        return;
      }
      json(response, 404, { error: "API route not found." });
      return;
    }
    if (request.method !== "GET") {
      json(response, 405, { error: "Method not allowed." });
      return;
    }
    const assets: Record<string, [string, string]> = {
      "/": ["index.html", "text/html; charset=utf-8"],
      "/app.js": ["app.js", "text/javascript; charset=utf-8"],
      "/style.css": ["style.css", "text/css; charset=utf-8"],
    };
    const asset = assets[url.pathname];
    if (!asset) {
      json(response, 404, { error: "Not found." });
      return;
    }
    const filename = path.join(publicRoot, asset[0]);
    response.writeHead(200, {
      "Content-Type": asset[1],
      "Content-Length": (await stat(filename)).size,
    });
    createReadStream(filename).pipe(response);
  }

  await mkdir(store.root, { recursive: true });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(
      options.port ?? Number(process.env.PORT || 4327),
      "127.0.0.1",
      resolve,
    );
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Local server did not start.");
  origin = `http://127.0.0.1:${address.port}`;
  return {
    server,
    origin,
    store,
    async close() {
      clearTimeout(loginTimer);
      await login?.cancel();
      await copilot.close();
      if (active) {
        active.scanner.abort.abort();
        await active.task;
      }
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const app = await startServer();
  console.log(
    `Notebook migration inventory: ${app.origin}\nLocal output: ${app.store.root}\nPress Ctrl+C to stop.`,
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void app.close().then(
        () => process.exit(0),
        (error) => {
          console.error(errorMessage(error));
          process.exit(1);
        },
      );
    });
  }
}
