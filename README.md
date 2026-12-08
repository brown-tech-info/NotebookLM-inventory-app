# NotebookLM inventory app

A Windows-first, locally hosted web app for preparing Gemini Notebook / NotebookLM inventories before manually recreating them in **Microsoft 365 Copilot Notebooks**.

Inventory your notebooks and source references, recover original files where available, and export a local migration checklist. This app does **not** automatically migrate notebooks to Microsoft 365.

**Status: working prototype with an experimental Google UI adapter.** Automated tests exercise real Chrome and real Playwright MCP against controlled pages. Read-only compatibility checks also exercise a selected signed-in Google account; Google UI changes can still affect inventory completeness.

## Quick start

Requirements:

- Windows, [Node.js **22.12 or newer**](https://nodejs.org/) with npm, and installed Google Chrome.
- The [Microsoft Playwright extension](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm), installed in the Chrome profile containing your signed-in Google account.
- Access to your notebooks in that Chrome profile. The adapter expects English UI controls.
- For optional AI descriptions: eligible GitHub Copilot access. Sign in using the app's GitHub.com device-authorization flow, or reuse existing Copilot CLI authentication. No separate CLI installation or LLM API key is required.

Get the source using **Code > Download ZIP** on GitHub and extract it, or clone it with Git:

```powershell
git clone https://github.com/brown-tech-info/NotebookLM-inventory-app.git
Set-Location .\NotebookLM-inventory-app
```

In PowerShell, open the extracted/cloned directory containing `package.json`, then run:

```powershell
npm ci
npm start
```

Open **http://127.0.0.1:4327**. Stop the app with Ctrl+C.

**GitHub sign-in is not required for scanning or exporting.** It is needed only for optional AI descriptions. Google access and an internet connection are required for live notebook collection.

The app bundles the MCP server and Copilot runtime as npm dependencies; the Chrome extension does not provide those components itself. No separate Playwright browser installation, Google API key, Azure subscription or Microsoft 365 sign-in is needed to create an inventory.

Keep the PowerShell window running while using the app. After restarting it, reopen the same local address to access previous scans.

### Port and output folder

To select a different output location or port before starting:

```powershell
$env:INVENTORY_OUTPUT_DIR = 'C:\NotebookInventory'
$env:PORT = '4328'
npm start
```

Only run one app instance against an output directory at a time.

## Using the app

1. Choose a Chrome profile from the app's picker. It lists display names alongside directory names and deliberately does not choose one for you. Discovery reads only the profile-name entries from Chrome's local `Local State` file, not cookies or sign-in data. For custom Chrome installations, choose manual entry: open `chrome://version` in the intended profile and copy the last component of **Profile Path**, such as `Default` or `Profile 1`.
2. Sign in to the intended Google account and visit the notebook home page, such as `https://notebook.google.com/`. Paste that URL into the app. Account-specific paths such as `/u/1/` are supported; a scan covers one selected Google account, not all accounts in Chrome.
3. Click **Connect & scan**. Approve the extension connection in Chrome. Select no existing tabs if you want the extension to create a fresh tab. Keep the browser open; do not edit notebooks or navigate the controlled tab while scanning.
4. Review the notebook/source counts, warnings, download statuses and local package folder. **Complete** means detected controls were exhausted with no recorded failures; it is not an authoritative Google API count. **Partial** can mean all notebooks and sources were inventoried but requested original files were unavailable; check the per-source recovery warnings.
5. Export JSON, CSVs or the recreation checklist. Recovered files are already in the package folder.

Use **Save scan** to give a scan a name and reopen it later from **Saved scans and recovery checkpoints**. Progress is always written to disk automatically, including unnamed recovery checkpoints. **New scan** clears the current results view and prepares a fresh scan; it does not delete previous scans or downloaded source files, and it does not start browser automation until you click **Connect & scan**.

An optional profile-specific `PLAYWRIGHT_MCP_EXTENSION_TOKEN` can be pasted into the form to avoid connection approval. The app does not persist it in inventory JSON, logs or browser storage. Clear the field or reload to discard a token entered but not used.

Stop requests take effect after the current browser operation. Discovery can be lengthy for many notebooks. Progress is checkpointed after each source and notebook; interrupted/stopped/partial runs can be resumed. Unfinished notebooks are retried; original files already recovered within them are checked before reuse. **To discover newly added notebooks, use New scan, then Connect & scan. Resume retries the existing inventory; it does not refresh its notebook list.**

### Reading the results

| Result        | Meaning                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `complete`    | Detected notebook/source controls were exhausted without recorded issues. This is not an authoritative Google API count. |
| `partial`     | Some collection or requested recovery work needs attention. Read the notebook and source warnings.                       |
| `downloaded`  | Original bytes were saved locally, with their size and SHA-256 recorded.                                                 |
| `link-only`   | The original website/video URL was recorded; no file download is needed for this reference.                              |
| `unavailable` | No supported original-file recovery was exposed, or a required source URL could not be verified. See the warning.        |
| `failed`      | An attempted source inspection or download failed. It was not silently treated as success.                               |

## What is collected

- Notebook title, canonical notebook URL, explicitly exposed notebook description, observed source count, and capture time.
- Source title, type, original URL when unambiguously exposed, download result, local relative filename, SHA-256 and size.
- Visible note and Studio-artifact titles only. Their visible counts are **not verified totals**.
- Sharing information where explicitly exposed. Unavailable ownership, dates, descriptions and URLs remain unknown rather than being invented.
- Per-notebook and per-source failures, count mismatches and manual recovery actions.

The collector uses application-owned DOM queries through Playwright MCP, not an LLM agent. It scrolls detected containers and checks English next/load-more controls. Card-based notebooks without anchors are opened to obtain their URLs. When a source exposes its original through an **Open in new tab** button, the collector temporarily observes that button's synchronous browser-open request and restores the browser function immediately afterward. This records the requested URL without opening the website, following regional redirects or depending on its response. Links inside document bodies are not treated as original-source links. Unsupported layouts, duplicate source titles without IDs and missing original links are reported conservatively.

No chats, note bodies, source text or generated artifact contents are exported. No notebook edits, source deletions, sharing changes or Google-to-M365 uploads are performed.

## Original files

The app tries an explicitly labelled download button inside the source viewer. Otherwise, sources identified as files with original URLs are attempted over public HTTPS without Google cookies. File-name recognition includes PDFs and Word `.doc`/`.docx` documents; recognizing a file does not guarantee its original is downloadable.

Public downloads have a 200 MB limit, a timeout and bounded redirects. Each redirect is checked; private/reserved destinations are blocked and DNS results are pinned for the request. Public download support currently requires an IPv4-resolvable hostname. Authentication pages and HTML/JSON responses are rejected, not saved as documents.

Downloads preserve the original bytes; they are not converted or replaced with extracted text. Windows-safe filenames include a content-hash prefix. Notebook associations remain in the manifest even when a file cannot be recovered.

**An uploaded original may no longer be recoverable from NotebookLM.** The checked uploaded-PDF viewers expose no original download, and their source menus offer only rename/remove actions. Such files remain explicitly unavailable; locate them on your computer or at their original provider. Google Drive sources may require manual recovery from Drive. A URL may point to a changed version, not the version imported into NotebookLM. Verify important files before migration. No access-control, DRM or download restrictions are bypassed.

## Package layout

```text
inventory-data\
  <scan-id>\
    inventory.json
    notebooks.csv
    sources.csv
    recreation-checklist.md
    files\
      <notebook-id>\
        <hash>-<original-filename>
```

Playwright may also save its own local diagnostic/download artifacts inside the scan folder. The JSON manifest identifies the files associated with sources.

The package is **not** an M365 bulk-import format. Use the checklist to create destination Copilot Notebooks, upload recovered originals to an appropriate M365 location, add supported references, and deliberately reapply permissions. Review [Microsoft's supported references](https://support.microsoft.com/en-us/microsoft-365-copilot/add-references-to-your-microsoft-365-copilot-notebook) for your tenant.

## Copilot and privacy

The app listens on `127.0.0.1` only. It checks Host/Origin and requires a per-process token on its API. It does not expose a general filesystem browser or a remote browser-control endpoint. The MCP arbitrary-code tool is used only with fixed application code and is never exposed to the LLM.

Collection and inventory storage are local. Google remains online, and optional Copilot inference runs through GitHub's model service. Loading the model catalog also contacts GitHub.

For AI descriptions, sign in if necessary. Models load automatically after sign-in; use **Load my Copilot models** to retry or reuse an existing sign-in. Choose an available model and explicitly consent. Only notebook and source titles are sent. The model has no tools, browser access or document access, and descriptions are labelled as AI inference. Document-body consent is not implemented because version one never sends document bodies. Your Copilot allowance and organization policies apply.

The app's built-in sign-in targets GitHub.com and uses the runtime's secure credential storage. It never silently approves plaintext credential storage. Enterprise-host accounts or flows needing additional account selection can use existing Copilot CLI authentication instead. One-time device codes are shown only during sign-in, never added to exports.

The SDK uses a separate bundled runtime process and the usual Copilot credentials directory (`COPILOT_HOME`, or `~\.copilot`). The app deliberately uses its pinned runtime instead of inheriting `COPILOT_CLI_PATH`. It retains the authenticated SDK session while the app runs and uses that session's model catalog, avoiding a login-to-model handoff through a newly started unauthenticated process. If stored credentials cannot be read after a restart, sign in again; the app reports credential-storage and empty-catalog errors explicitly instead of showing an unexplained empty picker. Runtime session state can include the titles sent for AI descriptions.

The SDK's `empty` mode disables OS keychain access. This single-user desktop integration therefore uses its keychain-capable mode with tools, host/repository hooks, custom instructions, extensions, skills, cross-session memory and ambient configuration discovery explicitly disabled. No plaintext credential-storage fallback is enabled.

Local packages are **not encrypted** and can include confidential URLs or originals. Store them in an access-controlled folder, protect them like the original documents, and do not commit or share them unintentionally. A local app is not a security boundary against other processes running as your user.

## Troubleshooting

| Problem                                        | What to check                                                                                                                                                                                                         |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local page will not open                       | Keep `npm start` running and use the exact address printed in PowerShell. If the port is occupied, set `PORT` as shown above and restart.                                                                             |
| Chrome does not connect                        | Install the Microsoft Playwright extension in the selected profile, keep Chrome open, and approve its connection prompt. Use the directory name such as `Profile 1`, not a full profile path.                         |
| Notebooks are missing                          | Check the signed-in Google account, selected Chrome profile and home URL. Use **New scan** to discover newly created notebooks.                                                                                       |
| Copilot models are missing                     | Scanning still works. For AI descriptions, complete device sign-in, confirm your account has eligible Copilot access, then use **Load my Copilot models**. Credential-storage and policy errors are shown in the app. |
| Every source is listed but the scan is partial | Check recovery warnings. Uploaded originals may be unavailable even when the inventory itself is collected successfully.                                                                                              |
| An original needs authentication               | Public HTTPS recovery deliberately does not reuse your Google cookies. Recover the file manually from its provider if the source viewer offers no download.                                                           |
| Google controls are no longer recognized       | The adapter is experimental and expects English controls. Check the notebook manually; do not assume an incomplete scan is a complete inventory.                                                                      |

## Keeping private data out of GitHub

Only publish application source, configuration, documentation and synthetic test fixtures. The repository's `.gitignore` excludes local inventories, recovered files, browser/MCP artifacts, credentials, dependency folders and build output.

- Prefer the default ignored `inventory-data` folder, or an output folder outside the repository. Keep any custom `COPILOT_HOME` outside the checkout too. Never place real output inside source or test directories.
- Never commit extension tokens, device codes, `.env` files, Copilot session storage, Chrome profile data, authenticated browser logs or screenshots of private notebooks.
- Before committing or pushing, review `git status --short`, `git diff --cached --stat` and `git diff --cached`. Ignoring a file does not remove it from an existing commit or prevent `git add --force`.
- Use invented notebook/source names and public example URLs in tests and bug reports. Do not attach real inventory exports or recovered originals to public issues.

The ignore policy allows only the existing top-level project files and `src`, `public` and `tests` directories. New top-level paths are ignored by default, including custom output folders. Review and explicitly allow any intentional new project path before adding it. The `"private": true` package setting prevents accidental npm publication; it does not make a GitHub repository private.

## Development and validation

The lockfile pins dependency versions and integrity hashes without registry-specific download URLs. `npm ci` uses your configured npm registry. On managed networks, use your organization's approved registry and certificate configuration; do not disable TLS verification.

```powershell
npm run check
npm test
npm run build
npm run format:check
```

Tests use a separate headless Chrome context, synthetic pages and temporary output folders. They do not open your normal Chrome profile or read real notebooks. Tests cover MCP discovery/source inspection/browser downloads, saved inventories, partial failures, restart recovery, stop behavior, exports, API origin checks and browser rendering. A public sample PDF was also used to verify the HTTPS download path.

The compiled server can be started from the project root using:

```powershell
node .\dist\src\server.js
```

Live Google UI traversal and authenticated Copilot inference require user-provided account access and are not proven by fixture tests. Separate read-only checks verified current notebook title controls, source opening and original-URL buttons against a selected account. Secure access to the existing GitHub credentials and discovery of the account's live Copilot model catalog were also verified; no notebook content was sent for that check.

## Integration references

- [Playwright Chrome extension, profiles and connection approval](https://github.com/microsoft/playwright/blob/main/packages/extension/README.md)
- [Copilot SDK setup](https://github.com/microsoft/copilot-sdk/blob/main/docs/getting-started.md)
- [Copilot SDK authentication](https://github.com/microsoft/copilot-sdk/blob/main/docs/auth/authenticate.md)
- [Google source types and limitations](https://support.google.com/notebooklm/answer/16215270?hl=en)
