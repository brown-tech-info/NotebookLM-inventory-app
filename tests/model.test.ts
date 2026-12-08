import assert from "node:assert/strict";
import test from "node:test";
import { csv, notebookUrl, safeName, Settings } from "../src/model.js";
import { downloadableUrl, publicIpv4 } from "../src/download.js";
import { extractResult } from "../src/browser.js";

test("settings accept account-specific home URLs but reject unrelated sites and profile paths", () => {
  const valid = {
    profile: "Profile 2",
    homeUrl: "https://notebook.google.com/u/1/",
    downloadFiles: true,
  };
  assert.equal(Settings.parse(valid).profile, "Profile 2");
  for (const homeUrl of [
    "http://notebook.google.com/",
    "https://notebook.google.com.evil.test/",
    "https://notebook.google.com/notebook/abc",
    "https://user:pass@notebook.google.com/",
  ]) {
    assert.equal(Settings.safeParse({ ...valid, homeUrl }).success, false);
  }
  assert.equal(
    Settings.safeParse({ ...valid, profile: "..\\Default" }).success,
    false,
  );
  assert.equal(
    notebookUrl("https://notebook.google.com/u/1/notebook/abc?usp=sharing#x"),
    "https://notebook.google.com/u/1/notebook/abc",
  );
  assert.throws(() => notebookUrl("https://evil.test/notebook/abc"));
  assert.equal(
    notebookUrl(
      "https://notebook.google.com/notebook/abc?usp=sharing",
      "https://notebook.google.com/?authuser=1",
    ),
    "https://notebook.google.com/notebook/abc?authuser=1",
  );
});

test("CSV escapes formulas, quotes and multiline values", () => {
  const result = csv([['=HYPERLINK("bad")', "one,\ntwo", " @SUM(A1)", null]]);
  assert.equal(
    result,
    '\uFEFF"\'=HYPERLINK(""bad"")","one,\ntwo","\' @SUM(A1)",""\r\n',
  );
});

test("download names cannot escape the inventory directory or use Windows device names", () => {
  assert.equal(safeName("..\\CON.pdf"), ".._CON.pdf");
  assert.equal(safeName("CON.pdf"), "file_CON.pdf");
  assert.equal(safeName('a:b?"<>|. '), "a_b_____");
});

test("public downloads reject private/reserved destinations and detect only direct file URLs", () => {
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "172.20.1.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.1.1",
    "224.1.1.1",
    "::1",
    "::ffff:127.0.0.1",
  ]) {
    assert.equal(publicIpv4(address), false, address);
  }
  assert.equal(publicIpv4("8.8.8.8"), true);
  assert.equal(downloadableUrl("https://example.test/a.PDF?token=x"), true);
  assert.equal(downloadableUrl("https://example.test/article"), false);
  assert.equal(downloadableUrl("file:///C:/test.pdf"), false);
});

test("MCP result parsing ignores surrounding snapshots and rejects malformed results", () => {
  assert.deepEqual(
    extractResult(['### Result\n{"sources":[]}\n### Page\nprivate text']),
    { sources: [] },
  );
  assert.throws(() => extractResult(["### Result\nnot json\n### Page\nbody"]));
  assert.throws(() => extractResult(["no result"]));
});
