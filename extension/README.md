# Synced Projects for Gemini

Add local Projects, a Prompt Library, and encrypted multi-device sync to Gemini.

> Fork of [linyushuo0818/gemini-folder-extension](https://github.com/linyushuo0818/gemini-folder-extension) — the original local Projects & Prompt Library extension — heavily extended with hierarchical workspaces, per-project System Prompts & Notes, and zero-knowledge encrypted sync to your own backend.

## What It Does

Gemini Projects helps you organize Gemini chats into local project folders in the sidebar. It is useful when you work across topics, clients, classes, writing projects, research threads, or anything else that needs a cleaner history than one long chat list.

It also includes a local Prompt Library, so you can save prompts you reuse often and insert them quickly while writing in Gemini.

## Highlights

- Create local Projects in the Gemini sidebar
- **Nested subfolders** inside projects and folders (up to 3 levels), with collapsible trees whose expand/collapse state persists per Google account
- **Move to…** context action to reparent projects and folders, and drag-and-drop chats into any subfolder
- Move existing chats into Projects
- Remove a chat from a Project without deleting the original Gemini chat
- See when a Project chat is missing because it was deleted from Gemini history on another device
- Choose Project icons and colors
- Use the compact Project menu to pin, edit, or delete a Project. Pinned Projects stay above other Projects after reload; unpinning restores their original order.
- Back up and restore your local Projects and prompts
- Save, search, edit, and reuse prompts from a local Prompt Library
- Keep your organization data in browser-local storage

## Project Workspace (New)

Every project now has a **Workspace drawer** (open it via the instructions icon on a project row):

- **System Prompt** — freeform instructions that are automatically injected into the composer when you start a new chat inside the project. An in-composer pill confirms "Instructions Applied" with a one-click Remove; ongoing multi-turn conversations are never touched.
- **Project Notes** — a freeform scratchpad for references, outlines, and links. Both fields autosave 400 ms after you stop typing and are included in encrypted sync.

## Encrypted Multi-Device Sync (New)

Optional, self-hosted, zero-knowledge sync of your entire workspace across devices and browsers:

- **How it works** — the workspace (projects, subfolders, notes, system prompts, prompt library) is encrypted in the browser with AES-GCM-256 using a key derived from your passphrase (PBKDF2, 600,000 iterations, SHA-256, random salt per account). Only opaque ciphertext and IV are sent to the server — the backend can never read your data, and your passphrase is never transmitted or stored.
- **Multi-account isolation** — each Google account (`/u/0/`, `/u/1/`, …) gets its own workspace, identified only by a locally computed SHA-256 hash. Raw email addresses never leave the browser.
- **Local-first** — every change saves locally immediately; pushes are debounced (750 ms) in the background. Pulls happen automatically on window focus and on network reconnect. When the server is unreachable, the sidebar keeps rendering the locally saved folders/projects (the sync badge reports "offline/error" but your data stays). An empty or reset server state never wipes a populated local workspace — local data is kept and the server is re-seeded from it instead.
- **Conflict resolution** — when two devices change the same workspace, a modal offers *Use Newest*, *Merge Both*, *Keep This Device*, or *Keep Other Device*.
- **Sync status badge** — a live pill in the panel header shows Synced / Syncing / Offline / Conflict / Error / Unconfigured; click it to open settings.
- **Header badges** — the panel header carries **Prompts** (opens the prompt library with a live count of saved prompts), **Sync now**, and **Settings** (feature switches, sync status and **Open sync settings**).
- **Sync settings page** — an extension page (also reachable through the browser's extension options) with backup/restore, local-data wipe, server URL, API key, a Test Connection button (distinguishes unreachable server vs. invalid key), and a global-or-per-account passphrase switcher with masked inputs and reveal toggles.
- **Page isolation** — the Gemini website cannot read the API key or passphrase, and the extension's UI sits in closed shadow roots. Plain `http://` servers are accepted on the local network only.
- **No telemetry** — network requests go only to the server URL you configure. No external CDNs, fonts, or trackers are ever contacted.

To use sync you need a backend; see the repository root README and `backend/README.md` for a one-command Docker setup. Without a backend the extension works exactly as before, fully locally.

## Cross-Browser Builds

- `npm run build:chrome` → `dist/chrome` (Chromium: Chrome, Brave, Edge)
- `npm run build:firefox` → `dist/firefox` (Firefox & Zen Browser)
- `npm run build:all` → both

## Mobile Support (New)

The extension also runs on mobile browsers that support WebExtensions — **Firefox for Android** (121+, use `dist/firefox`) and **Chromium mobile forks with extension support** such as Kiwi, Lemur, Mises or Edge Canary (use `dist/chrome`; plain Chrome for Android does not support extensions).

On touch-first devices the UI automatically adapts (detected via UA, touch and pointer signals; desktop behavior is never altered):

- Project/folder/chat action buttons are **always visible** instead of hover-revealed.
- Larger touch targets: 40px rows, 36px row actions, 44px menu items, 32px header badges.
- Create/edit, project-details and picker dialogs render as **full-width scrollable sheets**; the icon grid wraps to 5 columns per row.
- The **Settings** and **conflict resolution** dialogs become full-width bottom-sheet-like dialogs with 16px inputs (no focus zoom) and safe-area padding.
- The **Project Workspace drawer** goes edge-to-edge with safe-area padding.
- Toasts are bottom-centered and respect `env(safe-area-inset-bottom)`.
- Sync is mobile-robust: pulls resume on `visibilitychange`/`pageshow` (not just window focus), and pending debounced pushes are flushed immediately when the tab is hidden or unloaded so app switching never loses edits.

Everything else — encryption, per-account workspaces, hierarchy, prompt library and injection — behaves identically to desktop.

## Install (from source)

### Build Requirements

- **OS:** Linux, macOS, or Windows
- **Node.js:** v20 LTS or newer (includes `npm`) — download from https://nodejs.org/

### Build Steps

From the `extension/` directory (or the root of the submitted source archive):

1. Install exact dependencies:
   ```bash
   npm ci
   ```
2. Build the extension:
   - Firefox / Zen only: `npm run build:firefox` → outputs `dist/firefox/`
   - Chrome / Chromium only: `npm run build:chrome` → outputs `dist/chrome/`
   - Both targets: `npm run build:all`

### Load in Browser

1. Open `chrome://extensions` (Chrome/Brave/Edge) or `about:debugging#/runtime/this-firefox` (Firefox/Zen).
2. Enable `Developer mode` (Chromium only).
3. Click `Load unpacked` → select `dist/chrome` (Chromium), or `Load Temporary Add-on` → select `dist/firefox/manifest.json` (Firefox/Zen).

## Install from Upstream Releases

Download the latest zip from the [GitHub Releases](https://github.com/linyushuo0818/Gemini-Folder-Extension/releases) page of the original project, extract it, then follow steps 3–5 above with the extracted folder. Note that the upstream release does not include this fork's sync, workspace drawer, or subfolder features — build from source for those.

## Privacy

- Projects, notes, prompts, and system prompts are stored locally with browser extension storage.
- When sync is configured, all data is gzip-compressed and AES-GCM-256 encrypted client-side before leaving the browser; only ciphertext reaches your backend. Passphrases are stored in `storage.session` by default (cleared on browser exit) unless you explicitly opt in to persistent disk storage.
- Account identifiers are SHA-256 hashed locally. The account email is stored locally in the browser and is never sent.
- The local vault prevents casual reading of the extension storage. It does not protect against someone with access to your browser profile.
- Optional host permissions for your self-hosted sync server are requested only when you configure sync (via a user-gesture-safe extension permission page); unused `"tabs"` permissions were removed.
- The extension does not require a separate account and contacts only the server URL you explicitly configure — no telemetry or third-party calls.
- Gemini itself still runs on Google's website, so Gemini account activity is governed by Google's own policies.

## Build and package

Run `npm ci`, `npm run check` (types, tests, audit of the shipped packages), then `npm run package:store` (Chrome) or `npm run package:firefox`. This needs Node.js 22.12 or newer. Packaging uses the system `zip` utility on macOS/Linux, or PowerShell's `Compress-Archive` on Windows. The release ZIP contains only manifest-referenced runtime scripts and icons; source maps, unused legacy scripts, local data and development notes are excluded. Generated files stay under `release/` and are not committed.

For local testing, build first and load the folder containing the generated `manifest.json`. In this development workspace, the built runtime is synchronized to the sibling `chrome/` folder. Disable the Web Store installation before enabling the unpacked build to avoid duplicate injections. The two extension IDs have separate local storage; disabling the store build preserves its data. After local validation, create a separate upload ZIP with `npm run package:store`. While developing, `npm run dev` rebuilds both targets on every change.

The Prompt Library uses the color roles, typography scale, and form structure from the [MCP Apps for Claude UI kit](https://www.figma.com/community/file/1597641111449594397/mcp-apps-for-claude): 14px body text, 40px inputs, 36px buttons, and 16px textarea padding. Forms use the Primary surface with separate container, control, and secondary-button border strengths. Fonts use system fallbacks when Google Sans Flex or JetBrains Mono is unavailable; no font files are bundled. Peer headings in the library, prompt editors, and project dialogs share the same 24px sans-serif type with weight 600. The unified sans headings and 28px panel, 16px row, and 12px control corners are project adaptations rather than the kit's default desktop component specifications.

## Current Version

### v2.3.3 — Tooling and Docs

Updated build tools, and both release packages can be built on Linux, macOS and Windows. See [CHANGELOG.md](../CHANGELOG.md).

### v2.3.1 — Restore an Earlier Version

The sync settings page can restore any version your server kept (backend 0.3.0 or newer). See [CHANGELOG.md](../CHANGELOG.md).

### v2.3.0 — Backend Security

Backend release; the extension only changes its version number. See [CHANGELOG.md](../CHANGELOG.md).

### v2.2.9 — Stronger Encryption

PBKDF2 with 600,000 rounds and a random salt, and **Change passphrase**. Every device needs v2.2.8 or newer. See [CHANGELOG.md](../CHANGELOG.md).

### v2.2.8 — Encrypted Backups

Backup files can be encrypted, new passphrases need 12 characters, and the new encryption format can be read. Install it on every device before the next version. See [CHANGELOG.md](../CHANGELOG.md).

### v2.2.7 — Data Safety and Merging

Automatic merging with synced deletions, undo for conflict decisions, and no more lost notes or prompt edits. See [CHANGELOG.md](../CHANGELOG.md).

### v2.2.6 — Account Identity
- The account is read from Google's account button only.
- Sync pauses while the account is not confirmed.

### v2.2.5 — Page Isolation
- Sync settings, backups and data removal moved to the extension's own page.
- Internal events are private and the UI uses closed shadow roots.
- Public `http://` servers are refused; use `https://`.

### v2.2.4 — Sync Reliability

- "In sync" is shown only after the server confirmed the data; deleted or restored server data is uploaded again.
- Firefox works with server addresses that include a port.
- Changing the server URL uploads every account to the new server.

### v2.2.3 — Page Responsiveness

- **Faster clicks and calmer long chats:** Clicks outside the sidebar cost almost nothing, folded responses stay folded, and streaming answers cause less background work.

### v2.2.2 — Sidebar Freeze Fix

- **No more freezes with many chats:** The sidebar rescan now does work in proportion to the number of chats instead of its square, and hidden tabs wait until you return before rescanning.

### v2.2.1 — Active Chat Highlighting

- **Selected chat highlighting:** Opening a chat inside a project or folder now highlights its row in the extension sidebar across clicks, SPA navigation, rescans, and light/dark theme switches.
- **Native Gemini styling:** Mirrors Gemini's own selected conversation background, text color, weight, and radius (cached per theme so the initial click never flashes too dark before Gemini updates its native selection), with theme-aware fallbacks.

### v2.2.0 — Security, Performance & Sync Hardening

- **Performance & leak fixes:** Eliminated streaming CPU spikes and slow-tab warnings by debouncing/scoping DOM observers, short-circuiting menu `TreeWalker` scans when no menu is open, caching feature settings, and adding `AbortController`-backed `destroy()` cleanup for the projects panel, workspace drawer, and modals.
- **Sync reliability & efficiency:** Added `baseVersion` optimistic concurrency and offline `dirty` tracking, cross-tab `storage.onChanged` synchronization + `navigator.locks` coordination, pre-encryption `gzip` compression, conditional `GET` (`304 Not Modified`), canonical `/app/<id>` URLs (preventing `/u/<n>/` sync loops), and actionable error tooltips/retries/circuit breakers.
- **Security & MV3 permissions:** Moved passphrases to `storage.session` by default (opt-in disk persistence), serialized `storage.local` workspace writes, added `grant-permission.html` for Chrome/Firefox MV3 user-gesture host permission prompts, hardened Shadow DOM attribute escaping and Gemini URL allowlisting, and validated backup imports.
- **SPA & manifest hygiene:** Added a MAIN-world SPA navigation bridge (`pageBridge.js`), stabilized response folding during streaming, fixed Project Instructions SPA edge cases, removed unused `"tabs"` permission and dead ChatGPT/fold-lite files, and gated debug inspector tooling.

### Fork additions (this repository)

- Mobile support for Firefox for Android and Chromium-based mobile browsers, with a touch-tuned UI (`src/shared/env.ts` detection; always-visible actions, full-width sheets, safe-area insets, visibility-driven sync).
- Hierarchical projects & nested subfolders with persistent per-account collapse state and Move to… reparenting.
- Project Workspace drawer with autosaving System Prompts (auto-injected into new chats, with in-composer Remove pill) and Project Notes.
- Zero-knowledge AES-GCM-256 sync engine (PBKDF2 key derivation) with debounced local-first pushes, auto-pull on focus/reconnect, and a 4-way conflict modal.
- Multi-account identity engine: SHA-256-hashed, fully partitioned workspaces per Google account, with legacy flat-data auto-migration.
- Sync Settings modal (server URL, API key with masked inputs, connection tester, global/per-account passphrase switcher) and live sync status badge in the panel header.
- Panel header badge row: **Prompts** pill (opens the prompt library, live saved-prompt count, add/edit/search), **Config** pill (sync settings) and a **Settings** gear pill with data Export/Import and the Delete-all-local-data danger zone (moved out of the sync modal; Backup/Restore buttons also left the project dialog for the new home).
- Cross-browser Manifest V3 builds for Chrome and Firefox/Zen.

## Notes

Gemini Projects is an unofficial extension and is not affiliated with Google or Gemini.
