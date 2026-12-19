# AGENTS.md — Preflight

**Preflight** is an autonomous closed-loop UI testing and self-healing platform. Paste any GitHub repository, watch 9 live simulated desktop and mobile users (plus synchronized race-condition attacks) stress-test the live app, and let the system automatically patch and re-verify every bug until all checks pass.

## How Each Sponsored Product Is Used

### 1. Daytona (`daytona-runner.mjs`, `server.mjs`, `Dockerfile`)
* **Untrusted Repo Isolation:** When a user pastes a GitHub repository URL, Preflight uses `@daytona/sdk` (`daytona.v0.create`) to provision an isolated sandbox, clone the repo via `sandbox.git.clone`, auto-detect Node/Vite/Next/static apps, boot the dev server in a persistent session, and expose a live preview URL via `sandbox.getPreviewLink(port)`.
* **Elastic Browser Swarms:** Packages `worker.mjs` (Playwright + Chromium + CDP screencast) via `Dockerfile` for spinning up parallel cloud worker sandboxes.
* **Live Code Patching:** Reads source files from the running sandbox (`sandbox.fs.downloadFile`), writes surgical patches directly back into the sandbox (`sandbox.fs.uploadFile`), extracts the real `git diff`, and immediately re-runs the 9-screen swarm to verify 0 regressions.

### 2. Qwen Cloud (`autofix.mjs`, `nosana-job.json`)
* **Autonomous Code-Fix Brain:** Uses `Qwen/Qwen2.5-Coder-7B-Instruct` to analyze captured UI crashes, HTTP 500s, and cross-user race-condition reports alongside source files from Daytona, returning structured `{ file, find, replace, reason }` edits for the closed-loop fixer.

### 3. Nosana (`nosana-job.json`, `autofix.mjs`)
* **Decentralized GPU Inference:** Provides the OpenAI-compatible vLLM GPU deployment (`vllm/vllm-openai` on RTX 4090 / 24 GB VRAM) hosting `Qwen2.5-Coder` at zero rate limits, wired directly into `autofix.mjs` via `NOSANA_API_URL`.

### 4. Alook (`alook-bridge.mjs`, `server.mjs`)
* **Human + Agent Bug-Triage War Room:** Integrates with the official `@alook/daemon` Automation CLI (`use server --list`, `use message --send`) to automatically stream deduplicated UI bugs, synchronized `⚡ RACE CONDITION` alerts, and `✅ AUTO-FIX APPLIED` verification summaries into an Alook channel—with local PII and secret redaction (`scrubSecrets`) before messages leave the machine.

## Architecture Summary
1. **Hero & Setup (`public/index.html`):** Interactive 3D interlocking 4-piece sponsor puzzle, `.env` key persistence, and 1-click launch.
2. **Orchestrator (`server.mjs`):** WebSocket frame/event relay, synchronized multi-user Checkout Race Barrier (`barrier_ready` / `barrier_go` / `barrier_result`), and closed-loop `/api/autofix` endpoint.
3. **Browser Workers (`worker.mjs`):** 9 live Playwright browser contexts with smooth gliding desktop cursors, mobile tap ripples, CDP JPEG streaming (~12 FPS), multi-step workflows, and synchronized checkout race execution.
