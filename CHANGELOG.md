# Changelog

## 2.3.3 (Extension) / 0.3.2 (Backend) — Tooling and Docs

- **No change in how the extension or the server behaves.**
- **Updated build tools:** Vite 8 and Vitest 5. The extension has no known vulnerable packages left, the backend 4 moderate ones in a development tool (see `backend/README.md`).
- **To build:** Node.js 22.12 or newer. Run `npm ci` again in both folders.
- **Firefox package without PowerShell:** `npm run package:firefox` works on Linux, macOS and Windows. The two `.ps1` scripts are gone.
- **`npm run dev`** now rebuilds the complete extension for both browsers.
- **`npm run check`** in both folders runs the type check, the tests and an audit of the shipped packages.
- **Docs:** Removed the conflict countdown that no longer exists and corrected the `TRUST_PROXY` default.

## 2.3.2 (Extension) / 0.3.1 (Backend) — Gemini Integration

- **Deleted instructions stay deleted:** If you remove the project instructions from the message by hand, they are not added again in that chat. After sending a message they are added as before.
- **One attempt only:** If Gemini's editor does not keep the instructions, the extension stops and offers the **Add instructions** button, even if it is switched off.
- **Remove keeps your formatting:** Only the instruction block is deleted; your text and line breaks stay.
- **Unpinning is noticed:** A chat you unpin in Gemini is unpinned in the extension too.
- **Browser menu:** **Shift + right-click** on a sidebar chat opens the browser's own menu.
- **German interface:** German labels are recognized, and the prompt button is found by the page structure first. It also searches less often while there is no place for it.
- **Backend:** Version number only, no changes.

## 2.3.1 (Extension) / 0.3.0 (Backend) — History, Backups and Safer Operation

- **Restore an earlier version:** The sync settings page lists the versions your server kept, shows how many projects, chats and prompts one holds, and restores it on all your devices. **Undo** brings back what this browser held before. Needs backend 0.3.0.
- **The server keeps history:** The last 10 versions, the newest of each hour for 24 hours and of each day for 30 days, at most 100 MB per account (`HISTORY_MAX_MB`), always at least 3.
- **Changing your passphrase does not change the history.** Earlier versions stay encrypted with the old passphrase (you are asked for it when you open one) until newer pushes replace them.
- **Daily backup** of the database to `data/backups`, the newest 7 are kept. Copy them to another machine as well.
- **Cheaper checks:** "Nothing changed" (`304`) no longer loads the stored data.
- **Safer container:** Health check, read-only file system, no Linux capabilities, memory and log limits, clean stop, a pinned base image and no compiler in the final image. `/health` now reads the database.
- **The server does not start without its migrations** instead of creating the table itself.
- **To update:** `docker compose up --build -d`, and **copy the new nginx config to your server** (keep your domain names). Without it the history is answered with `404`.

## 2.3.0 (Extension) / 0.2.9 (Backend) — Backend Security

- **Before updating the backend: every device needs extension 2.2.0 or newer.** Older versions can only get conflicts.
- **Placeholder API keys are refused:** The server does not start if a key contains `replace_with`, `changeme` or `example`. All keys in `.env.example` are now commented out. Keys shorter than 32 characters log a warning.
- **Login is checked before the upload is read.** More than 20 failed logins per IP in 10 minutes are blocked for a while. Failed logins and successful pushes are logged.
- **Stricter versions:** A push without `baseVersion` can no longer overwrite data, and implausible version numbers or dates are rejected. `npm run account:reset-version -- <accountId>` unblocks an account.
- **Rate limits:** Counted per API key, so devices behind one connection do not block each other. The nginx sample allows 120 requests per minute.
- **`TRUST_PROXY`:** A number (hop count) is no longer supported and falls back to the default.
- **Updated packages** with known high-severity problems (Fastify).
- **nginx sample:** HSTS no longer includes subdomains, and security headers are sent once. **Copy the new config to your server** (keep your domain names).
- **Extension:** Version number only, no changes.

## 2.2.9 (Extension) / 0.2.8 (Backend) — Stronger Encryption

- **Before updating: every device needs 2.2.8 or newer.** Older versions cannot read the new format and report a wrong passphrase.
- **Stronger key for server data:** PBKDF2 with 600,000 rounds (was 310,000) and a random salt per account. Your data is converted automatically the first time a device syncs; you enter nothing new.
- **Change passphrase** on the sync settings page. The server data is encrypted again; other devices then ask for the new passphrase. If an upload fails, the old one stays.
- **Backend:** Version number only, no changes.

## 2.2.8 (Extension) / 0.2.7 (Backend) — Encrypted Backups and New Encryption Format (Read Only)

- **Install this version on every device before the next one.** It can read the stronger encryption format that the next version writes. Older versions would report a wrong passphrase.
- **Encrypted backups:** Export offers **Encrypted** (recommended, with its own passphrase for the file) and **Readable**. Import recognizes both, and older backups.
- **New passphrases need 12 characters.** Shorter ones already in use keep working.
- **Generate passphrase** button on the sync settings page. A lost passphrase cannot be recovered.
- **"Unlocking…"** is shown while a key is derived.
- **Backend:** Version number only, no changes.

## 2.2.7 (Extension) / 0.2.6 (Backend) — Data Safety and Merging

- **Fewer conflict dialogs:** Changes to different items on two devices are merged automatically. The dialog appears when both changed the same project, chat or prompt, and then lists only those. The first sync of a device still asks about the whole workspace.
- **Deleted items stay deleted:** Deletions of projects, chats and prompts are recorded and synced for 90 days. An item edited on another device and not yet synced is kept instead of deleted.
- **Undo a conflict decision:** The last three states from before a decision are kept, encrypted. Restore them on the sync settings page under **Sync conflicts**.
- **Edits made while the dialog is open are kept.**
- **Notes and instructions are saved** when the panel is rebuilt, when you switch projects and when you leave the tab.
- **Prompts edited in two tabs** no longer overwrite each other.
- **Imported backups are encrypted and uploaded.**
- **Delete all local data:** Open Gemini tabs can no longer write their copy back.
- **Update all your devices:** Older versions drop the deletion records when they save.
- **Backend:** Version number only, no changes.

## 2.2.6 (Extension) / 0.2.5 (Backend) — Account Identity

- **The account is read from Google's account button only:** Email addresses in chats, images or the message box are no longer mistaken for your account.
- **Sync pauses when the account is not certain:** The panel shows **Account not confirmed**. If the account is remembered from before, **Confirm account** resumes sync for this page. Otherwise changes go to a separate local workspace that is never synced.
- **Data saved before the account was recognized:** When the account is confirmed, the extension asks whether to add that data to it.
- **Account switch:** The active project and pending new chat of the previous account are cleared.
- **No emails in the console:** Emails are left out or masked, including in the debug report.
- **Privacy policy corrected:** Your email **is** stored locally in the browser. It is never sent.
- **Backend:** The example nginx config logs only the first 8 characters of the account ID.

## 2.2.5 (Extension) / 0.2.4 (Backend) — Page Isolation

- **Sync settings have their own page:** Server URL, API key, passphrase, connection test, backup export/import and "Delete all local data" moved from the dialog inside Gemini to an extension page. Open it with **Open sync settings** in the settings dialog, or from the browser's extension options. The dialog in Gemini keeps the feature switches and shows the sync status.
- **Gemini's page can no longer read your data:** Internal events, including sync conflicts, are no longer sent through `window`. The panel, overlay, prompt picker and conflict dialog live in closed shadow roots.
- **Forged data is ignored:** A fake conflict event from the page opens nothing, and sync status is passed between tabs by the extension instead of a channel the page can read.
- **`http://` servers:** Allowed for local network addresses only, with a warning. **If your server has a public `http://` address, sync stops with a message until you use `https://`.**
- **Stricter message checks:** The background script rejects messages without a sender address, and accepts some only from the extension's own pages.
- **Backend:** Version number only, no changes.

## 2.2.4 (Extension) / 0.2.3 (Backend) — Sync Reliability

- **"In sync" means the server has your data:** If the server's data was deleted or restored from an older backup, the extension now uploads it again. It no longer shows "in sync" based only on its own records, and a newer edit from another device is still reported as a conflict.
- **Firefox and servers with a port:** Host permission is requested without the port, so addresses such as `http://192.168.0.2:3350` work. Permissions granted earlier in Chrome with a port stay valid.
- **Changing the server address:** Saving a different server URL now uploads every account to the new server. A trailing slash does not count as a change.
- **No false conflict for identical data:** If local and server data are the same, a pull no longer asks you to choose between them.
- **One writer for sync state:** Only the background script updates the sync records, so two parts of the extension can no longer overwrite each other.
- **Backend:** Version number only, no changes.

## 2.2.3 (Extension) / 0.2.2 (Backend) — Page Responsiveness

- **Fast clicks in long chats:** A click or right-click outside the sidebar no longer searches the conversation for a chat ID.
- **No more folding loop:** The fold button is no longer counted as part of the response, so folded answers stay folded. Two responses that share an ID now fold separately, and folding switches itself off for the page if a response keeps flipping.
- **Less work while you use the page:** Menus are found without searching the whole document on every frame, the sidebar renders only when something visible changed, and three page-wide observers were merged into one.
- **Cheaper sync:** A burst of edits is encrypted once after it ends, the decrypted workspace is cached in memory, byte copies are faster, and server payloads are no longer serialized for disabled debug logs.
- **Backend:** Version number only, no changes.

## 2.2.2 (Extension) / 0.2.1 (Backend) — Sidebar Freeze Fix

- **No more sidebar freezes with many chats:** A sidebar rescan now counts the chat links once instead of searching the whole list again for every chat. This removes the known cause of the browser's "stop this extension" prompt.
- **Less work per rescan:** Chat IDs are parsed once per link, the unused search for the Gems section is gone, and hidden tabs no longer rescan until you return to them.
- **First extension tests:** Added `npm test` (vitest + happy-dom) covering chat hiding, pinned rows, dragging and the cost of a rescan.
- **Backend:** Version number only, no changes.

## 2.2.1 (Extension) — Active Chat Highlighting

- **Active chat highlighting in projects & folders:** Opening a chat inside a project or folder now highlights its row in the extension sidebar (`.active` + `aria-current="page"`) and stays synced across clicks, SPA navigation, rescans, and light/dark theme changes.
- **Native Gemini style matching:** Dynamically mirrors Gemini's own selected conversation row's computed background, text color, font weight, and border radius (cached per light/dark theme to prevent a darker fallback flash on the initial click before Gemini marks the row selected). Falls back to Gemini theme tokens and `#171717` in dark mode when no native selected row is present.

## 2.2.0 (Extension) / 0.2.0 (Backend) — Security, Performance & Sync Hardening

### Performance & Memory (Slow-Tab Fixes)
- **Eliminated streaming CPU spikes & layout thrashing:** Debounced `prompts/injector.ts` (250 ms) and `responseFolding.ts` (350 ms, scoped to `main`, without `characterData` or $O(N^2)$ root checks), disconnected `rootObserver` once `sidebarRoot` is mounted, throttled `accountWatcher.ts` and skipped redundant `storage.local` identity writes, and removed `characterData: true` from `composerObserver.ts`.
- **Eliminated scroll/click `TreeWalker` jank:** `cleanupMenuArtifacts()` in `dom/menus.ts` now short-circuits immediately when no menu is open, and `positionMenuToAnchor()` bounds its `requestAnimationFrame` loop.
- **Fixed memory & listener leaks:** Added `destroy()` with `AbortController` cleanup to `createProjectsPanel()` and `createWorkspaceDrawer()` (cleaning up observers, global listeners, `promptStore` subscriptions, and overlay DOM nodes on sidebar re-mount). Fixed stale observer/listener/`setInterval` leaks when re-opening `conflictModal` or `settingsModal`.
- **Reduced render-path overhead:** Cached `featureSettings` in memory and gated Firefox Xray `JSON.parse(JSON.stringify())` sanitization to Firefox content scripts only.

### Sync Reliability, Multi-Tab Coordination & Payload Efficiency
- **Optimistic concurrency & offline conflict detection:** Added `baseVersion` tracking (`sync_meta_${accountHash}` `lastSyncedVersion` + `dirty`) and SQLite `IMMEDIATE` transactions so concurrent or offline edits on two devices never silently overwrite each other.
- **Multi-tab coordination:** Subscribed `index.ts` to `storage.onChanged` for live cross-tab sidebar updates and passphrase-rotation key invalidation, and coordinated sync pulls/pushes with `navigator.locks` to prevent N-tab sync storms.
- **Payload size & bandwidth reduction:** Added pre-encryption `gzip` compression (`CompressionStream`, backward-compatible with uncompressed blobs), conditional `GET` via `ETag` / `If-None-Match` (`304 Not Modified`), canonical `/app/<id>` URL normalization (stopping `/u/<n>/` ping-pong loops), pruning of unassigned/unpinned chats from `workspace.chats`, and moving device-local `uiPrefs` (`gp_ui_prefs_${accountHash}`) and prompt usage stats off the remote sync push path.
- **Conflict resolution & Sync Now fixes:** Fixed the manual "Sync Now" pull/push race, fixed `conflictModal` chat counting for schema v3, paused auto-resolve countdowns in background tabs, refreshed the sidebar immediately after `'merge'` (with `Math.max` version math), and made dismissed conflicts re-openable from the conflict badge.
- **Actionable sync errors & circuit breakers:** Surfaced `429`, `413`, `5xx`, timeout, `permission_denied`, and `decryption_failed` errors in the status badge tooltip/modals, added bounded exponential backoff retries for transient failures, added an auth/passphrase circuit breaker for `401`/`403`/`decryption_failed`, and verified passphrases via `testPassphrase()` on save.

### Security, Permissions & MV3 Proxy
- **Session-first passphrase storage:** Passphrases are now stored in `storage.session` by default (cleared on browser exit) with an explicit opt-in for persistent disk storage; legacy `gemini_sync_config` is deleted immediately after migration.
- **Locked local storage & backup hardening:** Serialized `workspace_${accountHash}` mutations via `navigator.locks` (`withWorkspaceLock`), removed the duplicate drawer `saveWorkspace()` write, validated `accountHash` keys and legacy payloads on backup import, and flushed pending sync pushes before post-import reload.
- **MV3 host permissions & background proxy hardening:** Fixed `{ origins }` argument shape in `webext.ts`, added a dedicated `grant-permission.html` extension page so Chrome and Firefox MV3 host-permission prompts retain user-gesture activation, stopped masking permission IPC failures, validated sender/URL/`accountId` in `background.ts`, removed `Content-Type` from `GET` pulls, added bounded `GET` retries, and re-checked revoked host permissions.
- **Shadow DOM XSS & inspector gating:** Escaped `project.id` and `conversationId` attributes with `escapeAttr()`, enforced a strict Gemini URL allowlist (`sanitizeGeminiUrl()`) on `chat.lastUrl` and navigation, and gated `sidebarInspector.ts` behind debug mode without unsolicited clipboard writes.

### Gemini SPA & Manifest Hygiene
- **MAIN-world SPA navigation bridge:** Added `gp-spa-navigation` event emission in `pageBridge.js` to replace dead isolated-world `history.pushState`/`replaceState` monkey-patches.
- **SPA & DOM edge cases:** Stabilized `responseFolding.ts` keys during streaming and across SPA route changes, fixed Project Instructions pill cleanup, `activeProjectId` clearing, the "New chat in project" auto-assign race, mid-stream reload detection, and `[/Project Instructions]` sentinel parsing. Tightened `getConversationId()`, fixed missed native `isPinned` sync, improved structural selectors, removed the `body *` layout scan, and fixed UTF-8 mojibake.
- **Manifest & package cleanup:** Removed unused `"tabs"` permission, redundant `web_accessible_resources`, dead ChatGPT modules, `gemini-response-fold-lite.js`, `[gp-debug]` wrappers, and API key suffix logging.

### Backend (`0.2.0`)
- Enabled `trustProxy` (default `'127.0.0.1'`, configurable via `TRUST_PROXY`) so per-IP rate limiting works behind nginx, and tightened CORS (`origin: false` by default, or `CORS_ORIGINS` allowlist).
- Added Base64 & length validation on `PushSyncDto` (`iv`, `ciphertext`) and optional `baseVersion` support inside SQLite `IMMEDIATE` transactions.
- Added `ETag` / `If-None-Match` (`304 Not Modified`) support on `GET /api/v1/sync/:accountId`.
- Added loopback `GET /health` endpoint, `PRAGMA synchronous = NORMAL`, fail-closed Drizzle migrations, `ApiKeyRegistry` cleanup, and aligned `docker-compose.yml` default port to `3350`.

## 2.1.1 — Account-Safe Navigation Fix

- **Fixed: "New chat in project/folder" switched the Google account.** The context-menu action performed a hard navigation to the bare `/app` URL. Gemini resolves URLs without the `/u/<n>/` prefix to the browser profile's *default* Google account, so the page fully reloaded and landed on the other logged-in account (Gemini's own new-chat button avoids this via client-side routing). All extension navigation targets now re-apply the active `/u/<n>/` account scope — the new-chat action, panel chat links (including middle/ctrl-click), and stored fallback URLs — so navigating stays inside the account you are working in.

## 2.1.0 — System Prompt Modes, Multi API Keys, Sync-Now Button & Import/Export

- **System prompt injection modes** (Settings → Features): *Automatically add project instructions* prepends the project's system prompt & notes into the composer for new chats in the project (existing behavior, now toggleable), and a new *Show an "Add instructions" button* toggle adds a manual inject button next to the prompt library button in the chat window.
- **Sync now button** — new refresh badge in the panel header triggers an immediate push/pull cycle with the backend, independent of the debounced auto-sync.
- **Multi API keys (backend)** — the backend now supports per-person `API_KEY_<NAME>` keys, each bound to a fixed set of account hashes (or `*` for all). Keys are validated in constant time via SHA-256 digest lookup; a key without an `_ACCOUNTS` binding fails startup (fail-closed). Generate secrets with `openssl rand -base64 32`.
- **Export / Import data** — the Settings modal gained dedicated Export/Import actions for the full multi-account schema (projects, folders, prompts, sync settings). Importing never overwrites account data that already exists on the device.
- **Drag and drop fixed** — dragging chats into folders/projects works again.
- **Prompt Library redesign** — refreshed picker and edit-prompt modal styling with the shared neutral light/dark surfaces and typography.
- **Debug logging toggle** — optional verbose sync logging in settings for diagnosing backend connectivity.
- **Sync fixes** — adding a second device no longer duplicates prompts; sync failures with the backend resolved.
- **Backend & Docker** — fixed SQLite issues on container start, added the production nginx reverse-proxy config (TLS, edge API-key gate, rate limiting, privacy-safe logging), and the `data/` volume is now created with `chown -R 1000:1000` so the container's `node` user can open the database.

## 2.0.8 — Mobile Support (Firefox for Android & Chromium mobile forks)

- New touch-first mobile detection (`src/shared/env.ts`): UA + coarse-pointer + touch + viewport signals; desktop (even with a touchscreen or a narrow window) is never misclassified.
- Sidebar panel on mobile: project/folder/chat action buttons are always visible instead of hover-revealed, 40px rows, larger kebabs/workspace buttons, bigger header badges.
- Dialogs on mobile: create/edit, project details and target picker render as full-width scrollable sheets with a 5-column icon grid; sync settings and conflict dialogs become full-width sheets with 16px inputs (no focus zoom) and safe-area padding.
- Injected items in Gemini's native chat menu use 44px touch targets on mobile (36px on desktop, unchanged).
- Project Workspace drawer goes edge-to-edge on mobile with safe-area padding; toasts are bottom-centered with `env(safe-area-inset-bottom)`.
- Sync lifecycle hardened for mobile: `visibilitychange`/`pagehide` flush pending debounced pushes immediately (no lost edits when backgrounding the tab), and pulls resume on visibility change and `pageshow`, not just window focus.
- Conflict modal countdown now also pauses on touch interaction (2.5s resume), since hover-pause is unavailable on touch devices.

## 2.0.7 — Advanced Project Workspace UI

- Hierarchical sidebar tree now persists per-account collapse state under `collapsed_folders_${accountHash}`; sync pulls and background refreshes no longer collapse opened folders.
- Project/folder context menus gained **Move to…** (reparent into any container or back to root) and **New chat in project** (creates a conversation that is auto-assigned to the project).
- New **Project Workspace drawer**: a slide-over panel per project with a **System Prompt** tab (auto-applied to new chats) and a **Project Notes** tab (local scratchpad). Both fields autosave (400 ms debounce) into the account-partitioned encrypted workspace and trigger the sync push; status badge shows Saving…/Saved.
- System prompts are automatically injected into blank conversations for the active project, with an in-composer "⚡ … Instructions Applied / Remove" pill. Multi-turn conversations are never touched.
- New icons: chevrons, subfolder, notes, and instructions; workspace button on project header rows.

## 2.0.6 — Sync Settings UI, Per-Account Passphrase Switcher & Conflict Modal

- Sync Settings modal with per-account passphrase management and connection status.
- Conflict resolution modal for encrypted-blob merge conflicts.
- Cross-browser manifests (Chromium + Firefox).