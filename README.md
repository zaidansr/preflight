# Preflight

**Autonomous 9-screen UI tester, race-condition hunter, and AI self-healing PR creator.**

Point Preflight at any **GitHub repository**, **local project folder**, or **live URL**. Nine simulated desktop and mobile users stress-test your app in real time—complete with visible gliding cursors, mobile tap ripples, and synchronized multi-user race-condition attacks. When bugs are caught, Preflight captures screenshots and reproduction steps, uses multimodal AI (Gemini, OpenAI, or Anthropic) to patch your code, re-runs all 9 browsers to verify the fix, and opens a GitHub Pull Request.

---

## Quick Start (1 Command)

**Prerequisites:** [Node.js 20+](https://nodejs.org/) and `git`.

```bash
git clone https://github.com/zaidansr/preflight.git
cd preflight
npm install
npx playwright install chromium
npm start
```

`npm start` automatically finds an open port, boots Preflight, and opens the dashboard in your browser.

* **Windows shortcut:** After `npm install`, you can just double-click **`start-preflight.bat`** anytime—no terminal commands needed.

---

## How to Use

1. **Choose a target** in the launcher:
   * **Demo Store** (`http://localhost:3000/demo-app`) — works immediately with zero API keys to test the full red → fix → green loop.
   * **GitHub repo URL** (e.g. `https://github.com/zaidansr/buggyshop-demo`) — Preflight clones it locally, installs dependencies, auto-detects Node/Vite/Next/static apps, and boots it on a free port.
   * **Local folder path** (e.g. `C:\projects\my-app`) or **any live URL** (e.g. `http://localhost:5173`).
2. **Click `Run Preflight`:**
   * Watch **9 live browser screens** run multi-step workflows simultaneously.
   * Two users automatically synchronize on Checkout to test for **race conditions** (overselling a 1-item stock).
   * Caught issues fly into the bottom **Issues** dock as deduplicated red **`!`** / **`⚡`** badges. Click any badge to inspect the **crash screenshot**, **reproduction steps**, and **Copy Playwright Test** (`.spec.ts`).
   * Click **`Pause`** anytime to freeze both the live screens and the auto-loop timer.
3. **Auto-Fix & Create PR:**
   * Click the **Settings (⚙)** gear to save an AI API key (**Gemini**, **OpenAI**, or **Anthropic**—auto-detected) and an optional **GitHub Token** (`GITHUB_TOKEN`) to your local `.env`.
   * When Preflight transitions from **Testing → Fixing**, the AI inspects the captured screenshots + repro steps + source files, applies surgical patches, restarts your app, and re-runs all 9 browsers to verify **0 regressions**.
   * Click **`Diff`** to inspect the exact patch, or **`Create PR`** to commit to a `preflight/fix-*` branch, push, and open a GitHub Pull Request.

---

## What Preflight Catches
* **Uncaught JS Crashes** (`pageerror`)
* **HTTP 4xx / 5xx API Failures**
* **Console Errors**
* **Multi-User Race Conditions** (synchronized barrier attacks on critical actions)
* **Mobile Layout Overflow** (horizontal overflow on mobile viewports)
* **Accessibility (A11y) Issues** (missing image `alt`, unlabeled buttons)

---

## Project Structure
* `bin/preflight.mjs` & `start-preflight.bat` — Zero-friction launcher (auto-port + auto-open browser).
* `server.mjs` — Orchestrator, WebSocket frame relay, Sync Barrier coordinator, and REST API.
* `worker.mjs` — 9-context Playwright engine with CDP screencasting, cursors/taps, screenshots, and repro traces.
* `repo-runner.mjs` — Local/GitHub repo cloner, auto-detector, dev-server manager, and `git diff` helper.
* `autofix.mjs` — Multimodal AI code patcher (Gemini, OpenAI, Anthropic).
* `github-pr.mjs` — Branch creation, commit, push, and GitHub Pull Request creator.
* `public/index.html` — Dark-mode Presentation UI with phase stepper, Health Score, Issues dock, and Diff/PR modals.
* `public/demo-app.html` — Built-in storefront with planted UI & concurrency bugs for instant testing.

## License
MIT
