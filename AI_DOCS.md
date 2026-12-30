# AI_DOCS.md — Machine contract

Version: 2.3.3 (Extension) / 0.3.2 (Backend)

## Local storage keys (webext.storage.local & storage.session)

| Key | Shape | Owned by | Notes |
| --- | --- | --- | --- |
| `gemini_projects_v1` | `StoredState` | background (`src/background.ts`) | Legacy flat project/chat state; `getState`/`upsertProject`/`moveChat` read/write this. |
| `workspace_${accountHash}` | `WorkspacePayload` (schema v4) | shared (`src/shared/storage.ts`) | Account-partitioned encrypted sync blob. Projects, prompts, assigned/pinned chats, tagMeta. Mutations serialized via `withWorkspaceLock()`. |
| `sync_meta_${accountHash}` | `{ lastSyncedVersion, dirty, etag?, localVersion? }` | written by `src/background.ts` (transitions in `src/shared/syncMeta.ts`) | Per-account sync metadata for `baseVersion` concurrency, offline conflict detection, and conditional `GET` (`If-None-Match`). |
| `sync_base_${accountHash}` | `{ projects, chats, prompts: { [id]: updatedAt }, tags: { [tag]: color } }` | shared (`src/shared/storage.ts`), written by the sync engine | Last state the server confirmed. Removed on a `404` pull and when the server URL changes. |
| `workspace_safety_${accountHash}` | `{ savedAt, resolution, envelope }[]` (max 3, newest first; `resolution` may be `restore`) | shared (`src/shared/storage.ts`) | Vault-sealed workspace from before each conflict decision or restore. Not part of backups. |
| `gp_wiped_at` | `number` | settings page | Set by "Delete all local data"; the only key that survives it. |
| `gp_ui_prefs_${accountHash}` | `{ projectsCollapsed, foldersCollapsed }` | shared (`src/shared/storage.ts`) | Device-local sidebar UI preferences (kept off the remote sync push path). |
| `collapsed_folders_${accountHash}` | `string[]` | content (`src/content/index.ts`) | Per-account collapsed folder ids for the sidebar tree. |
| `sync_kdf_${accountHash}` | `{ salt, rounds }` (salt Base64, not secret) | shared (`src/shared/storage.ts`), written by `SyncKey` | Settings the account's server data is written with; replaced by those of downloaded data. While missing, pulls send no `If-None-Match`. |
| `gemini_sync_settings` | `SyncSettings` | shared (`src/shared/storage.ts`) | Server URL, API key, opt-in disk passphrase flag (`rememberPassphraseOnDisk`). Legacy `gemini_sync_config` is deleted upon migration. |
| `gemini_sync_session_passphrases` | `{ globalPassphrase, accountPassphrases }` | shared (`src/shared/storage.ts`) | Stored in `storage.session` by default (cleared on browser exit) unless `rememberPassphraseOnDisk` is enabled. |
| `gemini_account_identity_registry` | `{ byHash: { [hash]: email }, byIndex: { [urlIndex]: email } }` | shared (`src/shared/account.ts`) | Plain-text emails. `byHash` is needed to open the local vault; `byIndex` remembers the account of `/u/<n>`. |
| `gp_fallback_merge_declined_${accountHash}` | `string` (fallback hash) | content (`src/content/fallbackWorkspace.ts`) | The user answered "Not now" to merging that fallback workspace. |
| `gp_pending_new_chat_project` | `string` (sessionStorage) | content (`src/content/index.ts`) | Survives the full page navigation used by "New chat in project". |

## Workspace project fields (extended)

`Project` gained `systemPrompt?: string` and `notes?: string`. Both are optional, plaintext locally, ciphertext at rest in the sync blob. Written via the Project Workspace drawer (`storage.updateProjectMetadata` path through `saveWorkspace`); also mirrored into `StoredState` via `upsertProject` for sidebar badges.

## Runtime message types (background)

- `upsertProject` — accepts the extended `Project` (parentId, systemPrompt, notes, order).
- No new message types added in 2.0.7; reparenting reuses `upsertProject`.

## Content-script hooks

- `initComposerObserver(callbacks)` — `src/content/dom/composerObserver.ts`. `onNewChatReady(composer)` fires once per blank conversation; `onConversationChanged(id|null)` on navigation. Never fires for conversations with user turns.
- `subscribePageChanges(callback, delayMs)` — `src/content/dom/pageObserver.ts`. One shared body `MutationObserver` (composer observer, prompt button, account watcher); skips batches that only change `model-response` content while an answer streams. Returns an unsubscribe function.
- `saveWorkspace()` returns the written envelope IV; workspace mutators pass it on as `StoredState.revision`. The sidebar skips the `storage.onChanged` reload for a revision it has already applied.
- `getWorkspace()` caches the last decrypted payload per account in memory, keyed by envelope IV and account identity.
- Push order: debounce (750 ms), then compress and encrypt, then `SYNC_ENQUEUE_PUSH` with `delayMs: 0`. `flushPendingPushes()` ends the debounce early. A tab skips its push when `sync_meta` shows a newer local revision.
- `SYNC_META_UPDATE` `{ accountId, update }` → `{ ok: true, meta } | { ok: false, error }`. `update.op`: `markDirty { localVersion? }`, `pushed { pushedVersion, etag?, currentVersion? }`, `adopted { version, localVersion?, etag? }`, `reset { lastSyncedVersion, localVersion? }` (sets `dirty`, drops `etag`). If the background does not answer, the content script only sets `dirty: true`.
- Pull: `404` with a local workspace resets to `lastSyncedVersion: 0` and uploads. Server older than local: `reset` to the server version when `lastSyncedVersion` is higher, or equal and not dirty; when lower, leave it so the push gets `409`. Equal version with equivalent content is in sync even if dirty.
- Status `synced` requires a server answer (push, `304`, or pull). A skipped push that has none from this session pulls first.
- Saving a different server URL (normalized) cancels pending pushes and resets every local account.
- Host permission pattern is `protocol//hostname/*` (`src/shared/serverOrigin.ts`); an older grant with a port is also accepted. A rejected pattern is error kind `permission_pattern_rejected`.
- Response fold keys: `<conversationId>::id:<id>` or `<conversationId>::hash:<fnv1a>`, with `#<n>` appended to the 2nd and later responses that would share a key. Folding stops for the page (not persisted) after more than 5 automatic state changes of one response in 10 s.
- `injectProjectInstructions(composer, systemPrompt, projectName)` / `removeProjectInstructions(composer)` — `src/content/prompts/injector.ts`.
- `formatProjectInstructionPrefix(systemPrompt)` — `src/content/prompts/composer.ts`.
- Synthetic events dispatched for programmatic composer writes: `beforeinput`, `input`, `change` (all `bubbles: true`).

## UI handles

- `createProjectsPanel` returns `setActiveProject(projectId|null)` and `getActiveProjectId()` in addition to previous methods.
- `src/content/ui/workspaceDrawer.ts` exports `createWorkspaceDrawer(options)` with `open(project)`, `close()`, `isOpen()`.
- `createTargetPickerModal` additionally returns `openReparent(projectId, projects, onPick)`.

## Feature settings (2.1.0)

| Key | Shape | Owned by | Notes |
| --- | --- | --- | --- |
| `gp_feature_settings` | `{ autoApplyProjectInstructions: boolean, showInstructionsButton: boolean, debugLogging: boolean }` | shared (`src/shared/storage.ts`) read/written by the settings modal | Defaults: auto `true`, button `false`, debug `false`. Changes emit `gemini-projects:feature-settings-changed` on the private event bus (normalized settings as `detail`). |

- `autoApplyProjectInstructions` — auto-prepend the project's system prompt & notes into the composer.
- `showInstructionsButton` — show the manual "Add instructions" header button in project chats (`configureInstructionsButton` / `setInstructionsButtonVisible`).

## Account-scoped URLs (2.1.1)

- `src/shared/account.ts` exports `withActiveAccountScope(href)`: re-applies the active `/u/<index>/` account prefix (from `window.location.pathname`) to extension-generated navigation targets. Rules: same-origin absolute URLs and paths without a `/u/N/` segment get the current prefix; anything already scoped is returned unchanged; different-origin URLs are never touched.
- Used by `navigateToNewChat()` (`src/content/index.ts`), the `lastUrl` fallback in `syncNativeChatsFromDom()`, and the panel chat-row href fallback + `navigateToProjectChat()` (`src/content/ui/projectsPanel.ts`). Rationale: a bare `/app` URL is resolved by Google to the profile's *default* Google account, so hard-navigating to one switches accounts.

## Mobile environment detection (2.0.8)

- `src/shared/env.ts` exports `isMobileEnvironment()` / `isMobileLayout()` / `hasTouchInput()`; true only for touch-first devices (UA mobile + coarse pointer, or coarse pointer + touch + ≤720px viewport).
- The panel and overlay shadow hosts receive a `.gp-mobile` class (toggled in `projectsPanel.attachThemeObserver`, together with `.dark`); all mobile CSS in the panel/overlay/drawer is keyed on `:host(.gp-mobile)`. The settings/conflict modals add a `gp-mobile` class on their root element instead.
- `syncEngine.flushPendingPushes()` runs all pending debounced pushes immediately; called from the content script on `visibilitychange → hidden` and `pagehide`.

## External calls

- None added: icons are inline SVG, drawer is in-extension shadow DOM, no CDNs.

## Sync Contract & Security Hardening (2.2.0 / 0.2.0)

- **Optimistic concurrency (`baseVersion`):** `EncryptedSyncEnvelope` and `PushSyncDto` accept an optional `baseVersion` (`number >= 0`). Backend `SyncService.upsertBlob()` runs inside a SQLite `IMMEDIATE` transaction and returns `409 Conflict` when `existing.version !== dto.baseVersion` or `dto.version <= existing.version`.
- **Conditional `GET` (`ETag` / `304`):** `GET /api/v1/sync/:accountId` returns `ETag: "v<version>-<updatedAt>"` and `304 Not Modified` when `If-None-Match` matches.
- **Pre-encryption compression:** `encryptWorkspace()` compresses UTF-8 JSON with `CompressionStream('gzip')` (when available) before AES-GCM-256 encryption; `decryptWorkspace()` supports both gzip-compressed and legacy uncompressed payloads.
- **URL & DOM sanitization:** `sanitizeGeminiUrl()` (`src/shared/schemas.ts`) restricts `chat.lastUrl` and navigation targets to relative `/...` paths or `https://gemini.google.com` origins. Synced `chat.lastUrl` is normalized to `/app/<id>` without `/u/<n>/` prefixes; `withActiveAccountScope()` re-applies the active `/u/<n>/` prefix at render/navigation time.
- **SPA navigation bridge:** `public/pageBridge.js` (`world: "MAIN"`, `document_start`) wraps `history.pushState`/`replaceState` and dispatches `gp-spa-navigation` (`CustomEvent<{ href }>`), consumed via `onSpaNavigation()` (`src/content/dom/spaNavigation.ts`).
- **Host permission grant flow:** `grant-permission.html` (`src/grantPermission.ts`) is the fallback that requests optional host permissions synchronously on button click to preserve user-gesture activation in Chrome & Firefox MV3.
- **Instruction block sentinel:** `formatProjectInstructionPrefix()` uses `[/Project Instructions]` (`PROJECT_INSTRUCTIONS_END_MARKER`) as the closing delimiter (with legacy `\n]` fallback).
- **Lifecycle & manifest hygiene:** `createProjectsPanel()` and `createWorkspaceDrawer()` expose `destroy()` backed by `AbortController`. Unused `"tabs"` permission, redundant `web_accessible_resources`, dead `chatgpt/` modules, `messageTimestamps.ts`, and `gemini-response-fold-lite.js` were removed; `sidebarInspector.ts` is gated behind `debugLogging`.
- **Backend endpoints & config:** Added unauthenticated loopback `GET /health` (`{ status: 'ok' }`), `TRUST_PROXY` (default `'loopback,uniquelocal'`), `CORS_ORIGINS` (default `false`), `PRAGMA synchronous = NORMAL`, and fail-closed Drizzle migrations.

## Backend security (2.3.0 / 0.2.9)

- **Shared setup:** `createAdapter()` and `configureApp(app)` in `src/configure-app.ts` are used by `main.ts` and the tests.
- **Login check:** `onRequest` hook (`src/common/auth.hook.ts`) on `/api/v1/sync/`, before the body is read; `OPTIONS` is skipped. `401` unknown/missing key, `403` account not bound to the key, `429` + `Retry-After` after 20 failures per IP in 10 minutes. `ApiKeyGuard` remains as a second check.
- **Rate limit:** 120/min per route, counted per key name (`KeyThrottlerGuard`), per IP without a key. nginx sample: `120r/m`, `burst=30`.
- **Push rules (replace the 2.2.0 rule below):** once data exists, a missing or mismatched `baseVersion` or `version <= stored` is `409`, except an identical repeat. `version` > stored + 1,000,000, `version`/`baseVersion` > 1,000,000,000, or `updatedAt` > now + 1 day is `400`.
- **Keys:** secrets are trimmed; values containing `replace_with`, `changeme` or `example` stop the start; below 32 characters logs a warning.
- **`TRUST_PROXY`:** default `loopback,uniquelocal`. Hop counts are no longer supported (fall back to the default, with a warning); `true` logs a warning.
- **Headers:** the backend sends no HSTS; the nginx sample hides the backend's security headers and sends its own.
- **Repair:** `npm run account:reset-version -- <accountId>` saves the row to `reset-*.json` beside the database and deletes it; devices reseed after the `404`.

## Encryption formats and backups (2.2.8 / 0.2.7)

- **Old format** (read only since 2.2.9): `ciphertext` = Base64 AES-GCM-256 output. Key: PBKDF2-SHA256, 310,000 rounds, salt = UTF-8 bytes of the account hash.
- **`GPS2` format** (read since 2.2.8; written for server data since 2.2.9, and for backup files): Base64 of `"GPS2"` (4 bytes) | rounds (uint32 big endian) | salt (16 bytes) | AES-GCM data. `iv` stays a separate field. Writers use 600,000 rounds; readers reject values outside 100,000–5,000,000 and try the old format when `GPS2` data cannot be opened.
- **Keys:** `SyncKey` (`src/shared/crypto.ts`) holds a non-extractable PBKDF2 key and caches one AES key per salt + rounds. The local vault is unchanged.
- **Passphrases:** new ones need 12 characters; one already stored, or one that opens the server data, is accepted as it is.
- **Conversion (2.2.9):** a pull that finds old-format data with nothing left to reconcile raises the workspace `version` by one, marks it dirty and pushes it.
- **Change passphrase** (`src/shared/passphraseChange.ts`): pull, verify, push `version + 1` with a new salt for each account. A failed upload restores the earlier ones with the old passphrase (`version + 2`). `SYNC_PUSH` accepts `keepMeta: true`: the background then skips `sync_meta` and the push history.
- **Encrypted backup file:** `{ version: 4, format: "gp-backup-encrypted", iv, ciphertext }`, `ciphertext` in `GPS2` format over the gzip envelope of the version 3 backup JSON. Readable backups stay `version: 3`.

## Data safety and merging (2.2.7 / 0.2.6)

- **Schema v4:** `WorkspacePayload.deleted?: { projects, chats, prompts: { [id]: deletedAt } }`. Entries expire after 90 days; adding an item again removes its entry.
- **Mutations:** every local change goes through `mutateWorkspace` in `storage.ts`, which calls `trackChanges()` (`src/shared/merge.ts`): records deletions, sets `updatedAt` on changed items, and restores it on projects and prompts saved unchanged.
- **Prompts:** `mutateWorkspacePrompts(accountHash, (library) => …)` replaces `updateWorkspacePrompts`. `library` is `{ prompts, tagMeta }` as stored now.
- **Merge:** `mergeWorkspaces(local, remote, accountId, base?, prefer?)` → `{ workspace, conflicts }`. With a base: one side changed (`updatedAt` differs from base) wins; both changed with different content is a conflict; delete vs. edit keeps the edit. Without a base: the newer item wins and a deletion newer than `updatedAt` removes it. Then repair: missing parent → top level, chat of a missing project → unassigned (dropped unless pinned).
- **Conflicts:** with a base and no item conflicts the engine merges without asking (at most 3 times in a row without a successful push). An empty server state without `deleted` always asks. `SyncConflictDetail.items?: { type, id, name }[]`; when set, the resolution only decides those items (`merge` = newest).
- **Undo:** `findSafetyCopy(accountHash?)`, `undoLastConflictDecision(accountHash)`. The restored state is saved as a new edit.
- **Wipe:** `enableWipeGuard()` (content script only) makes `storageLocalSet`, `updateSyncMeta` and `saveSyncSettings` do nothing when `gp_wiped_at` is not older than the page. Tabs call `syncEngine.stop()` and reload; the background drops queued pushes.
- **Import:** an account without local data is saved encrypted and marked `dirty`. Plaintext partitions are sealed the first time they are opened.

## Account identity (2.2.6 / 0.2.5)

- **Source:** only `a[href*="accounts.google.com/SignOutOptions"]` outside `main`, editors and message elements (`readAccountButtonEmails()`).
- **Resolution:** `resolveAccount()` returns `{ state: 'confirmed' | 'remembered' | 'unknown', hash, email? }`. `unknown` carries `sha256("account_index_<n>")`, the fallback ID.
- **Sync gate:** `syncEngine.setAccountGate(isAccountConfirmed)`. `remembered` passes only after `confirmRememberedAccount()`. An account confirmed once stays confirmed for that URL index until the page reloads.
- **Fallback IDs:** no legacy migration, no prompt seeding, never synced.
- **Event:** `gemini-workspace:account-state` `{ accountId }`, on the private bus.

## Page isolation (2.2.5 / 0.2.4)

- **Private events:** `src/shared/eventBus.ts` exports `bus` (`EventTarget`), `emit(name, detail)` and `on(name, handler)`. Names: `gemini-workspace:sync-status`, `:sync-conflict` (`{ accountId }` only; data via `syncEngine.getUnresolvedConflict()`), `:workspace-updated`, `:account-changed`, `:vault-locked`, `gemini-projects:feature-settings-changed`. None are dispatched on `window`.
- `gp-spa-navigation` stays on `window`; its `detail` is ignored and `window.location.href` is read.
- **Closed shadow roots:** `src/content/dom/shadowRoots.ts` (`attachClosedShadow`, `getClosedShadow`, `findOwnHost`, `trackEventsInside`). Document listeners see only the host in `composedPath()`. Conflict and settings modals mount in the overlay root.
- **Settings page:** `settings.html?account=<64 hex>` (`src/settingsPage.ts`, also `options_ui` with `open_in_tab`). Owns server URL, API key, passphrase, connection test, permission request, export/import and data wipe.
- **Messages:** `SYNC_OPEN_SETTINGS_PAGE { accountId? }` → `{ opened, error? }`; `SYNC_STATUS_RELAY { detail }` → other Gemini tabs receive `SYNC_STATUS_CHANGED { detail }`; `SYNC_DATA_WIPED` → Gemini tabs receive it and reload. Replaces `BroadcastChannel('gp-sync-coord')`.
- **Sender check:** own extension ID and `sender.url` required (Gemini or own page). `SYNC_SESSION_CLEAR`, `SYNC_CHECK_PERMISSION`, `SYNC_OPEN_PERMISSION_PAGE`, `SYNC_DATA_WIPED`: own pages only.
- **`http://` rule:** `checkServerUrl()` (`src/shared/serverOrigin.ts`) allows it for `localhost`, `127/8`, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `*.local`, `::1`, `fc00::/7`, `fe80::/10`. Otherwise pull, push and enqueue return error kind `insecure_url`, which pauses the account.

## Tooling (2.3.3 / 0.3.2)

- No storage keys, messages, routes or data formats changed.
- **Node:** the extension tools need `^22.12.0 || >=24.0.0`.
- **Build:** `scripts/build.mjs [--target=chrome|firefox] [--watch]` (Vite 8, one IIFE per entry, `import.meta` defined as `{}`); there is no `vite.config.ts`. `public/` changes are not watched on their own.
- **Package:** `scripts/package.mjs --target=chrome|firefox` → `release/{store|firefox}-upload-<version>-<stamp>/gemini-projects-<version>-{webstore|firefox}-<stamp>.zip`. Contains manifest-referenced files and the permission and settings pages only.
- **Check:** `npm run check` in both parts.

## Gemini integration (2.3.2 / 0.3.1)

- No storage keys, messages, routes or data formats changed.
- `prompts/instructionGuard.ts`: after an insertion, a blank composer means **sent** if the conversation id changed or the user-message count (`countUserTurns`) rose within `SEND_SETTLE_MS` (2 s), else **deleted** (dismissed for that chat). The text is verified once after `VERIFY_DELAY_MS` (300 ms).
- `dom/unpinDetector.ts`: a chat seen with a pin icon in this page session and then without it in 2 scans in a row is saved with `isPinned: false` (`setWorkspaceChatPinned`). Chats never seen with the icon are not touched.
- Prompt button: structural selectors first (`simplified-input-menu button`, `.toolbox-drawer-button`, `.leading-actions-wrapper button`), labels only choose between matches or serve as fallback. Failed searches back off up to 5 s.

## History, backups and operations (2.3.1 / 0.3.0)

- **Table** `sync_blob_history`: `id` (autoincrement), `account_id`, `version`, `updated_at`, `replaced_at`, `iv`, `ciphertext`; index `(account_id, replaced_at)`. `upsertBlob()` copies the replaced row there in the same transaction, then prunes that account (`src/sync/history-retention.ts`, ages by `replaced_at`).
- **Routes** (same login, account check and rate limit as sync): `GET /api/v1/sync/:accountId/history` → `[{ id, version, updatedAt, replacedAt, size }]`, newest first; `GET …/history/:id` → `{ id, accountId, version, updatedAt, replacedAt, iv, ciphertext }`, `400` non-numeric ID, `404` unknown.
- **`304`:** `getBlobMeta()` reads `version` and `updated_at`; the ciphertext is loaded only if the ETag differs.
- **Backups** (`src/database/backup.service.ts`): `BACKUP_DIR` (default `<dir of DB_PATH>/backups`), `BACKUP_INTERVAL_HOURS` (24), `BACKUP_KEEP` (7); names `sync-<ISO time with - for : and .>.db`, written as `.db.tmp` and renamed. `HISTORY_MAX_MB` (100).
- **Operations:** `app.enableShutdownHooks()`; `/health` queries `sync_blobs` (`503` on failure). Start fails without `drizzle/meta/_journal.json` (resolved relative to the code, not the working directory). `0000` uses `CREATE TABLE IF NOT EXISTS`.
- **Message** `SYNC_HISTORY { accountId, serverUrl, apiKey, id? }` (own pages only) → `SyncApiResponse` with the list, or with `id` one version.
- **Restore** (`src/shared/restore.ts`): the current passphrase must open the server's current blob; an old version is opened with a `SyncKey` without a store. `restoreEarlierVersion(accountHash, earlier, server)` (`storage.ts`) saves a safety copy, applies the version as a new edit (changed items get `updatedAt` = now, removed ones deletion records), sets `version` above local and server, and the settings page pushes it with `baseVersion` = server version.

