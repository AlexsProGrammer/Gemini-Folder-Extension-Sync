# Privacy Policy — Synced Projects for Gemini

**Last updated:** December 30, 2026  
**Extension:** Synced Projects for Gemini (Chrome, Edge, Brave, Firefox, Zen)  
**Source code:** https://github.com/AlexsProGrammer/Gemini-Folder-Extension-Sync

## Overview

**Synced Projects for Gemini** is a local-first, open-source browser extension that organizes Google Gemini (`gemini.google.com`) chats into projects and subfolders, with a prompt library, per-project system prompts/notes, and optional self-hosted encrypted sync.

The developer **does not operate any central server** and **does not collect, receive, sell, or share** your personal data.

---

## 1. Data Processed Locally (No Backend Required)

By default, all data stays exclusively on your device inside browser extension storage (`storage.local` and `storage.session`):

- **Workspace data:** project and folder names, nesting structure, icons/colors, pinning state, chat titles, canonical Gemini chat links (`/app/<id>`), and missing-chat status.
- **User-created content:** project notes, per-project system prompts, and saved prompts in the Prompt Library.
- **Account separation:** The extension reads the email of the signed-in account from Google's account button and hashes it with SHA-256 to keep one workspace per account. **The email is also stored locally** in browser extension storage, because the key of the local vault is derived from it. It is never transmitted.
- **Account ID:** The hash is not anonymous. Someone who already knows your email address can compute the same hash and recognize it, for example in server logs.
- **Local vault:** Workspaces are encrypted in storage. This prevents casual reading of the storage, but it does **not** protect against someone with access to your browser profile, because what is needed to decrypt is stored there too.
- **Settings:** UI preferences and feature toggles (such as system prompt injection mode).
- **Key settings:** The salt and iteration count of your synced data are stored locally. They are not secret.
- **Sync history:** To merge changes, the extension keeps the IDs and modification times of the last synced items, your tag names and colors, and up to three encrypted copies of the workspace from before conflict decisions. Deleted items leave their ID and deletion time in the synced workspace for 90 days.

You can inspect, export, import, or permanently delete all local data at any time through the extension's sync settings page or by removing the extension. Backup files can be **encrypted** with a passphrase (PBKDF2-SHA256, 600,000 iterations, AES-GCM-256) or **readable**. A readable file contains all notes, prompts and chat titles as plain text.

---

## 2. Optional Self-Hosted Sync

Multi-device sync is **disabled by default**. It only activates if you explicitly configure your own server URL, API key, and passphrase on the extension's sync settings page. Unencrypted `http://` is accepted for local network addresses only.

When sync is enabled:

- **Zero-knowledge encryption:** Workspace data is gzip-compressed and encrypted in your browser using **AES-GCM-256** with a key derived from your passphrase via **PBKDF2 (SHA-256, 600,000 iterations, random salt)**.
- **Encrypted payload only:** Only opaque Base64 ciphertext and initialization vectors (IVs) are sent to the server you configured. The backend cannot read your data.
- **Passphrase handling:** Your passphrase never leaves your browser. By default it is stored only in `storage.session` (cleared when the browser closes). Persistent disk storage is strictly opt-in.
- **History and backups on your server:** The backend keeps earlier encrypted versions (the last 10, plus hourly for a day and daily for 30 days, within a size limit) and daily copies of its database. Data you deleted stays in them until they are replaced, and versions from before a passphrase change open with the earlier passphrase.
- **API key & server:** Your API key is sent only as a Bearer token to the server URL you configured to authenticate requests. Each key can be restricted to specific SHA-256 account hashes.
- **Backend logging:** The open-source sync backend included in this repository stores encrypted blobs in a local SQLite file under your control and redacts authorization headers and client IP addresses from logs.

If you host your own instance of the backend, you act as the sole data controller and operator for that server.

---

## 3. Browser Permissions

The extension requests only the permissions required for its features:

- **`storage`:** Stores workspace data, prompts, and settings locally in the browser (`storage.local`), and holds the optional sync passphrase in memory (`storage.session`) by default.
- **`https://gemini.google.com/*` (host permission & content scripts):** Renders the projects panel, workspace drawer, and prompt library inside Gemini, inserts system prompts into the composer when triggered, and tracks single-page-app navigation via a lightweight bridge script (`pageBridge.js`).
- **`https://*/*` and `http://*/*` (optional host permissions):** Not granted automatically. Requested explicitly via user gesture (on `settings.html`, or `grant-permission.html` as a fallback) only when you configure a self-hosted sync server URL.

No `tabs`, browsing history, cookies, or location permissions are requested.

---

## 4. No Tracking, Telemetry, or Third-Party Sharing

- No analytics, crash reporting, or telemetry.
- No advertisements or affiliate tracking.
- No external CDNs, remote fonts, remote code execution, or third-party scripts.
- No data is transferred to the developer or any third party.

In accordance with the **Chrome Web Store User Data Policy (Limited Use)**, any data accessed by the extension is used solely to provide its user-facing features and is never sold, transferred to third parties, or used for advertising, profiling, or creditworthiness purposes.

---

## 5. GDPR / DSGVO Summary

- **Data minimization & privacy by design:** No account registration with the developer is required; local-only mode sends zero network requests.
- **Confidentiality & integrity:** Client-side AES-GCM-256 encryption protects the content sent to your server; only the SHA-256 account hash identifies the account there.
- **User rights (access, portability, erasure):**
  - *Access & Portability:* Export your full workspace to a file from the extension's sync settings page.
  - *Erasure:* Delete all local data from the extension's sync settings page (or uninstall the extension). If you use the self-hosted backend, delete your data directly on your server (the SQLite database file, which holds the history, and the `backups` folder, including copies you made elsewhere).

---

## 6. Third-Party Services

This extension runs on Google Gemini (`https://gemini.google.com`), which is operated by Google. Your use of Gemini itself is governed by Google's own Privacy Policy and Terms of Service. This extension is unofficial and not affiliated with Google.

---

## 7. Open Source & Changes

The full source code for both the extension and the optional sync backend is publicly available for audit at:

https://github.com/AlexsProGrammer/Gemini-Folder-Extension-Sync

Material changes to this policy will be committed to this file along with an updated "Last updated" date.

---

## 8. Contact

For privacy questions, bug reports, or security issues, please open an issue on GitHub:

https://github.com/AlexsProGrammer/Gemini-Folder-Extension-Sync/issues
