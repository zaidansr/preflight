# AGENTS.md — Preflight

**Preflight** is a standalone, local-first autonomous UI testing and self-healing developer tool.

## Architecture
* **`bin/preflight.mjs` / `start-preflight.bat`:** Launches `server.mjs` on an open port and opens the browser automatically.
* **`server.mjs`:** HTTP + WebSocket orchestrator, Sync Barrier for multi-user race testing, `.env` key persistence, `/api/target/prepare`, `/api/start`, `/api/autofix`, and `/api/pr/create`.
* **`repo-runner.mjs`:** Clones GitHub repos into `.preflight-workspaces/` or attaches to local project folders, auto-detects Node/Vite/Next/static servers, manages restart after patching, and collects source files + `git diff`.
* **`worker.mjs`:** Runs 9 isolated Playwright `BrowserContext`s with gliding desktop cursors, mobile tap ripples, ~12 FPS CDP JPEG streaming, failure screenshots, repro step traces, mobile overflow/A11y checks, and synchronized race-condition execution.
* **`autofix.mjs`:** Zero-dependency multimodal AI patcher supporting Anthropic, OpenAI, and Google Gemini via native `fetch`.
* **`github-pr.mjs`:** Creates `preflight/fix-*` branches, commits verified patches, pushes to `origin`, and opens GitHub Pull Requests via the GitHub REST API.
* **`public/index.html`:** Clean dark-mode workspace UI with launcher, settings modal, phase stepper, health score, 3×3 live grid, deduplicated Issues dock with crash screenshots & Playwright `.spec.ts` export, Diff viewer, and Create PR flow.
