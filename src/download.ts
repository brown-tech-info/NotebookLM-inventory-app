import { lookup } from "node:dns/promises";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  blocked.addSubnet(address, prefix, "ipv4");

export function publicIpv4(address: string): boolean {
  return isIP(address) === 4 && !blocked.check(address, "ipv4");
}

export function downloadableUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      /\.(pdf|docx?|pptx?|xlsx?|txt|md|csv|epub|rtf|mp3|wav|m4a|png|jpe?g)$/i.test(
        url.pathname,
      )
    );
  } catch {
    return false;
  }
}

export async function fileInfo(
  filename: string,
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return { sha256: hash.digest("hex"), bytes: (await stat(filename)).size };
}

export async function downloadPublicFile(
  value: string,
  filename: string,
  signal?: AbortSignal,
  redirects = 0,
): Promise<void> {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443") ||
    isIP(url.hostname) ||
    redirects > 5
  )
    throw new Error(
      "Only public HTTPS document URLs on port 443 are downloaded.",
    );
  const addresses = await lookup(url.hostname, { family: 4, all: true });
  if (!addresses.length || addresses.some((a) => !publicIpv4(a.address))) {
    throw new Error(
      "Download blocked: source resolves to a private, reserved, or unsupported address.",
    );
  }
  const pinned = addresses[0]!;
  const response = await new Promise<import("node:http").IncomingMessage>(
    (resolve, reject) => {
      const request = https.get(
        url,
        {
          signal,
          headers: {
            "User-Agent": "NotebookMigrationInventory/0.1",
            "Accept-Encoding": "identity",
          },
          lookup: (_host, options, callback) => {
            if (options.all) callback(null, [pinned]);
            else callback(null, pinned.address, 4);
          },
        },
        resolve,
      );
      request.setTimeout(30_000, () =>
        request.destroy(new Error("Download timed out.")),
      );
      request.on("error", reject);
    },
  );
  if (
    [301, 302, 303, 307, 308].includes(response.statusCode || 0) &&
    response.headers.location
  ) {
    response.resume();
    return downloadPublicFile(
      new URL(response.headers.location, url).href,
      filename,
      signal,
      redirects + 1,
    );
  }
  if (
    response.statusCode !== 200 ||
    /text\/html|application\/(?:json|xhtml)/i.test(
      response.headers["content-type"] || "",
    )
  ) {
    response.resume();
    throw new Error(
      `Original file unavailable without browser authentication (HTTP ${response.statusCode}, ${response.headers["content-type"] || "unknown content type"}).`,
    );
  }
  const limit = 200 * 1024 * 1024;
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      callback(
        bytes > limit ? new Error("Download exceeds the 200 MB limit.") : null,
        chunk,
      );
    },
  });
  try {
    await pipeline(
      response,
      limiter,
      createWriteStream(filename + ".part", { flags: "wx" }),
      { signal },
    );
    if (!bytes) throw new Error("The source returned an empty file.");
    await rename(filename + ".part", filename);
  } catch (error) {
    await rm(filename + ".part", { force: true });
    throw error;
  }
}
