import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { errorMessage } from "./model.js";

const LocalState = z.object({
  profile: z.object({
    info_cache: z.record(z.string(), z.object({ name: z.string().optional() })),
  }),
});

export async function discoverChromeProfiles(filename?: string): Promise<{
  profiles: { directory: string; name: string }[];
  notice: string | null;
}> {
  const defaultPath =
    process.platform === "win32"
      ? path.join(
          process.env.LOCALAPPDATA ||
            path.join(os.homedir(), "AppData", "Local"),
          "Google",
          "Chrome",
          "User Data",
          "Local State",
        )
      : null;
  const stateFile = filename || defaultPath;
  if (!stateFile)
    return {
      profiles: [],
      notice:
        "Automatic profile discovery is Windows-only. Enter the profile directory from chrome://version.",
    };
  try {
    const state = LocalState.parse(
      JSON.parse(await readFile(stateFile, "utf8")),
    );
    const profiles = Object.entries(state.profile.info_cache)
      .filter(([directory]) => /^(Default|Profile \d+)$/.test(directory))
      .map(([directory, info]) => ({ directory, name: info.name || directory }))
      .sort((a, b) =>
        a.directory.localeCompare(b.directory, undefined, { numeric: true }),
      );
    return {
      profiles,
      notice: profiles.length
        ? null
        : "No standard Chrome profiles were found. Enter the profile directory manually.",
    };
  } catch (error) {
    return {
      profiles: [],
      notice: `Could not read Chrome's profile list: ${errorMessage(error)}. Enter the profile directory manually.`,
    };
  }
}
