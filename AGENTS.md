# ModelDock development

## Scope

- ModelDock configures direct API access for OpenCode TUI and Desktop, VS Code, Codex, GitHub Copilot app and CLI, Claude Code TUI and Junie. Use `src/shared/tool-categories.ts` and `src/shared/tool-capabilities.ts` for navigation and selection constraints.
- Keep the desktop app in TypeScript and React. Use a narrow Electron preload API. Only explicit model discovery, parameter checks and connection tests contact upstream services from ModelDock. Native clients make their own inference requests. Do not introduce a gateway, local listener, reverse proxy, network control, subscription login or credential import.
- Keep providers and models global and model discovery inside the supplier page. Preserve the user's own base URLs, model IDs and protocol choices. Check vendor documentation before changing limits or capability flags. Use exact provider and endpoint matching for alternate API paths. Never redirect API keys based on a model ID alone.

## Data and configuration

- Keep credentials in encrypted main-process storage. Default previews hide keys. Explicit reveal, copy, export and user-requested synchronization are the only paths for disclosing selected API keys. Never log credentials or request bodies. Do not check in real keys, databases or user profile directories.
- Retain existing data paths and encrypted rows. Preserve retired account data in place and exclude it from BYOK APIs, model lists and credential resolution. Migrations never apply external configuration on startup. Preserve explicit empty selections. Never silently pick an API key for an ambiguous single-source binding.
- Tool selection edits save immediately. Debounce external writes by 400 ms, keep only the latest selection per tool and serialize with main-process locks. Manual sync flushes the queue. Restore and undo cancel queued writes. Never enqueue on startup or navigation. Leave failures visible until another user action.
- Validate and back up before writing. Protect key-bearing files and backups, preserve foreign entries and account state, roll back partial failures and reject concurrent edits. Keep an encrypted checkpoint of the latest material sync, including affected files, ownership and selection. Only widen VS Code or Copilot app cleanup after explicit confirmation.
- Codex uses one Responses source. Claude Code uses one Messages endpoint. OpenCode TUI and Desktop keep separate selections but may share their XDG file. Preserve foreign providers, comments and visibility settings. Keep the Copilot CLI registry and JSONC preferences independent of the Copilot app's native registry and system credential storage. Never edit Copilot's internal account database. Junie custom profiles and its ACP entry are independent of the IDE's built-in account. Preserve unrelated MCP entries, skills and sessions.

## Verification and release

- Run `npm run typecheck`, `npm test` and `npm run build` for relevant changes. Verify UI changes in the Electron renderer. Use synthetic credentials and isolated homes for tests, including subprocesses. Never point a test at live configuration. Distinguish configuration checks, mock inference and real upstream or desktop acceptance.
- `npm run pack:win` verifies the full directory package. Keep `release/win-unpacked` current when no app is running. When a running app requires a separate versioned build, report its path and wait for the old app to exit before replacing the usual directory. Never terminate a user's app for packaging.
- Keep LICENSE, LICENSE-MIT and third party notices, and distribute the corresponding source with releases.
