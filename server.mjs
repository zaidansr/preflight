import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  launchLocalRepo,
  restartActiveRepo,
  getActiveRepo,
  stopActiveRepo,
  collectRepoSourceFiles,
  getRepoGitDiff,
} from './repo-runner.mjs';
import { createFixPullRequest } from './github-pr.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const ENV_PATH = path.join(__dirname, '.env');

// Load local .env on startup
function loadEnvFile() {
  if (!fs.existsSync(ENV_PATH)) return;
  for (const line of fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const val = m[2].replace(/^["']|["']$/g, '');
    if (val && !process.env[m[1]]) process.env[m[1]] = val;
  }
}

function saveEnvKeys(updates) {
  const map = new Map();
  if (fs.existsSync(ENV_PATH)) {
    for (const line of fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) map.set(m[1], m[2].replace(/^["']|["']$/g, ''));
    }
  }
  for (const [k, v] of Object.entries(updates)) {
    if (typeof v === 'string' && v.trim()) {
      map.set(k, v.trim());
      process.env[k] = v.trim();
    }
  }
  const out = [...map.entries()].map(([k, v]) => `${k}=${JSON.stringify(v)}`).join('\n') + '\n';
  fs.writeFileSync(ENV_PATH, out, 'utf8');
}

function detectAiProvider() {
  if (process.env.ANTHROPIC_API_KEY) return 'anthropic';
  if (process.env.OPENAI_API_KEY) return 'openai';
  if (process.env.GEMINI_API_KEY) return 'gemini';
  return null;
}

loadEnvFile();

const dashboardClients = new Set();
let activeWorkers = [];
const barriers = new Map();

// Built-in Demo Store state (lets anyone test the full Red -> AI Fix -> Green loop with zero setup)
let demoPatched = false;
let demoPatchedHtml = null;
let demoStock = 1;

function buildPatchedDemoApp() {
  const original = fs.readFileSync(path.join(__dirname, 'public/demo-app.html'), 'utf8');
  let patched = original.replace(/\r\n/g, '\n');
  const diffLines = ['--- a/public/demo-app.html', '+++ b/public/demo-app.html'];

  const replacements = [
    [
      `if (cart.length > 4) {\n          throw new Error('RangeError: Cart inventory overflow (>4 items)');\n        }`,
      `if (cart.length > 4) {\n          cart = cart.slice(0, 4);\n          showBanner('Cart limit reached (max 4 items)');\n        }`,
    ],
    [
      `if (/[<>'"]/.test(txt)) {\n        console.error('XSSSanitizerError: Rejected malformed review payload');\n        showBanner('Review rejected by sanitizer', true);\n        return;\n      }`,
      `const safeTxt = txt.replace(/[<>'"]/g, '');\n      if (!safeTxt.trim()) {\n        showBanner('Please enter a valid review');\n        return;\n      }`,
    ],
    [
      `if (/[<>'"{}\\[\\]]/.test(q)) {\n        console.error('SearchParserError: Unescaped query token -> ' + q);\n        showBanner('Search failed to parse query', true);\n        return;\n      }`,
      `const safeQ = q.replace(/[<>'"{}\\[\\]]/g, '').trim();`,
    ],
    [
      `if (cart.length === 0) {\n        throw new TypeError("Cannot read properties of undefined (reading 'subtotal')");\n      }`,
      `if (cart.length === 0) {\n        showBanner('Add an item to your cart before checking out');\n        return;\n      }`,
    ],
    [
      `if (!email.includes('@')) {\n        await fetch('/api/demo-checkout', { method: 'POST' });\n        showBanner('Payment gateway error (500)', true);\n        return;\n      }`,
      `if (!email.includes('@')) {\n        showBanner('Please enter a valid email address');\n        return;\n      }`,
    ],
    [
      `showBanner(\`Showing results for "\${q || 'all'}"\`);`,
      `showBanner(\`Showing results for "\${safeQ || 'all'}"\`);`,
    ],
  ];

  for (const [find, rep] of replacements) {
    if (patched.includes(find)) {
      patched = patched.replace(find, rep);
      diffLines.push('@@ fix @@');
      find.split('\n').forEach((l) => diffLines.push('- ' + l));
      rep.split('\n').forEach((l) => diffLines.push('+ ' + l));
    }
  }

  diffLines.push('', '--- a/server.mjs (Demo API routes)', '+++ b/server.mjs (Demo API routes)');
  diffLines.push('- /api/demo-coupon -> HTTP 500 Crash');
  diffLines.push('+ /api/demo-coupon -> HTTP 200 Validated JSON');
  diffLines.push('- /api/demo-checkout -> HTTP 500 Timeout');
  diffLines.push('+ /api/demo-checkout -> HTTP 200 Order confirmed');
  diffLines.push('- /api/demo-race-checkout -> TOCTOU async gap (stock oversells to -1)');
  diffLines.push('+ /api/demo-race-checkout -> Atomic stock lock (1x 200 + 1x 409 Sold Out)');

  return { html: patched, diff: diffLines.join('\n') };
}

function broadcast(msg) {
  const str = typeof msg === 'string' ? msg : JSON.stringify(msg);
  for (const client of dashboardClients) {
    if (client.readyState === 1) client.send(str);
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function stopWorkers() {
  for (const proc of activeWorkers) {
    try { proc.kill('SIGTERM'); } catch {}
  }
  activeWorkers = [];
  barriers.clear();
  broadcast({ type: 'run_state', state: 'Stopped' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // Static pages
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(fs.readFileSync(path.join(__dirname, 'public/index.html')));
  }

  if (req.method === 'GET' && url.pathname === '/demo-app') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    if (demoPatched && demoPatchedHtml) return res.end(demoPatchedHtml);
    return res.end(fs.readFileSync(path.join(__dirname, 'public/demo-app.html')));
  }

  if (url.pathname === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }

  // Built-in Demo Store API routes
  if (url.pathname === '/api/demo-coupon') {
    if (demoPatched) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, discount: 10 }));
    }
    res.writeHead(500, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Coupon validation crashed' }));
  }

  if (url.pathname === '/api/demo-checkout') {
    if (demoPatched) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, orderId: 'ORD-1001' }));
    }
    res.writeHead(500, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Payment processor timeout' }));
  }

  if (url.pathname === '/api/demo-race-checkout') {
    if (demoPatched) {
      if (demoStock <= 0) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Sold out', remainingStock: demoStock }));
      }
      demoStock--;
      await new Promise((r) => setTimeout(r, 120));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, remainingStock: demoStock }));
    } else {
      if (demoStock <= 0) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Sold out', remainingStock: demoStock }));
      }
      await new Promise((r) => setTimeout(r, 120));
      demoStock--;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, remainingStock: demoStock }));
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/demo-reset') {
    demoPatched = false;
    demoPatchedHtml = null;
    demoStock = 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  // Config endpoints (never expose raw secrets on GET)
  if (req.method === 'GET' && url.pathname === '/api/config') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      hasLlmKey: Boolean(detectAiProvider()),
      aiProvider: detectAiProvider(),
      hasGithubToken: Boolean(process.env.GITHUB_TOKEN),
    }));
  }

  if (req.method === 'POST' && url.pathname === '/api/config/save') {
    try {
      const body = await readJsonBody(req);
      const toSave = {};
      const llm = (body.llmKey || '').trim();
      if (llm) {
        if (llm.startsWith('sk-ant-')) toSave.ANTHROPIC_API_KEY = llm;
        else if (llm.startsWith('sk-')) toSave.OPENAI_API_KEY = llm;
        else toSave.GEMINI_API_KEY = llm;
      }
      if (body.githubToken?.trim()) {
        toSave.GITHUB_TOKEN = body.githubToken.trim();
      }
      saveEnvKeys(toSave);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true,
        hasLlmKey: Boolean(detectAiProvider()),
        aiProvider: detectAiProvider(),
        hasGithubToken: Boolean(process.env.GITHUB_TOKEN),
      }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Prepare target: GitHub repo URL, local folder path, or live HTTP(S) URL
  if (req.method === 'POST' && url.pathname === '/api/target/prepare') {
    try {
      stopWorkers();
      const { target = '', startCommand = '' } = await readJsonBody(req);
      const clean = target.trim();
      if (!clean) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Enter a GitHub repo URL, local folder path, or live URL.' }));
      }

      const isGithub = /^https?:\/\/(www\.)?github\.com\/[^/]+\/[^/]+/i.test(clean);
      const isLiveUrl = /^https?:\/\//i.test(clean) && !isGithub;

      if (isLiveUrl) {
        await stopActiveRepo();
        if (clean.includes('/demo-app')) {
          demoPatched = false;
          demoPatchedHtml = null;
          demoStock = 1;
        }
        broadcast({ type: 'target_log', text: `Target ready: ${clean}` });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ previewUrl: clean, isRepo: false }));
      }

      const info = await launchLocalRepo({
        target: clean,
        startCommand,
        onLog: (text) => {
          console.log('[repo]', text);
          broadcast({ type: 'target_log', text });
        },
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ...info, isRepo: true }));
    } catch (err) {
      broadcast({ type: 'target_log', text: `Error: ${err.message}`, error: true });
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Start 9-screen Playwright swarm
  if (req.method === 'POST' && url.pathname === '/api/start') {
    try {
      stopWorkers();
      const { targetUrl, totalUsers = 9 } = await readJsonBody(req);
      if (!targetUrl) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Missing targetUrl' }));
      }

      demoStock = 1;
      barriers.clear();
      broadcast({ type: 'run_state', state: 'Running' });

      const proc = spawn(process.execPath, [path.join(__dirname, 'worker.mjs')], {
        env: {
          ...process.env,
          WS_URL: `ws://127.0.0.1:${PORT}/ws/worker`,
          TARGET_URL: targetUrl,
          START_ID: '0',
          USER_COUNT: String(totalUsers),
          STREAM_LIMIT: '9',
          DURATION_MS: '120000',
        },
        stdio: 'inherit',
      });
      activeWorkers.push(proc);
      proc.on('exit', () => {
        activeWorkers = activeWorkers.filter((p) => p !== proc);
        if (activeWorkers.length === 0) {
          broadcast({ type: 'run_state', state: 'Finished' });
        }
      });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      broadcast({ type: 'run_state', state: 'Error' });
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/stop') {
    stopWorkers();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  // Closed-Loop Multimodal AI Auto-Fix (works on local/cloned repos AND built-in /demo-app)
  if (req.method === 'POST' && url.pathname === '/api/autofix') {
    try {
      stopWorkers();
      const { targetUrl = '', bugs = [], llmKey = '' } = await readJsonBody(req);
      const isDemoApp = targetUrl.includes('/demo-app');
      const repo = getActiveRepo();

      if (!isDemoApp && repo) {
        const { generateAIPatches } = await import('./autofix.mjs');
        const files = collectRepoSourceFiles(12);
        if (!files.length) throw new Error('No editable source files found in this repository.');

        broadcast({ type: 'target_log', text: `AI analyzing ${bugs.length} issue(s) across ${files.length} files…` });
        const patchPlan = await generateAIPatches({ bugs, files, llmKey });

        let appliedCount = 0;
        for (const edit of patchPlan.edits || []) {
          const match = files.find((f) => f.path === edit.file || f.fullPath.endsWith(edit.file));
          if (!match || !edit.find || !match.content.includes(edit.find)) continue;
          match.content = match.content.replace(edit.find, edit.replace);
          fs.writeFileSync(match.fullPath, match.content, 'utf8');
          appliedCount++;
        }

        if (appliedCount === 0) {
          throw new Error('AI returned edits that did not match the current source files.');
        }

        const diff = (await getRepoGitDiff()) ||
          patchPlan.edits.map((e) => `--- ${e.file}\n- ${e.find}\n+ ${e.replace}`).join('\n\n');

        const restarted = await restartActiveRepo((t) => broadcast({ type: 'target_log', text: t }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          mode: 'repo',
          provider: patchPlan.provider,
          summary: patchPlan.summary,
          appliedCount,
          diff,
          previewUrl: restarted?.previewUrl || repo.previewUrl,
          canCreatePr: true,
        }));
      }

      if (isDemoApp) {
        broadcast({ type: 'target_log', text: `Patching ${bugs.length || 'captured'} bug(s) in Demo Store…` });
        await new Promise((r) => setTimeout(r, 600));
        const { html, diff } = buildPatchedDemoApp();
        demoPatchedHtml = html;
        demoPatched = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          mode: 'demo',
          provider: 'built-in',
          summary: 'Fixed cart overflow, empty-cart TypeError, search/review sanitization, HTTP 500 APIs, and Stock=1 TOCTOU checkout race.',
          appliedCount: 6,
          diff,
          previewUrl: targetUrl,
          canCreatePr: false,
        }));
      }

      throw new Error('Auto-Fix requires a GitHub repo URL, a local project folder, or the built-in Demo Store.');
    } catch (err) {
      broadcast({ type: 'target_log', text: `Auto-Fix error: ${err.message}`, error: true });
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Create a real GitHub Pull Request from the verified AI patches
  if (req.method === 'POST' && url.pathname === '/api/pr/create') {
    try {
      const repo = getActiveRepo();
      if (!repo) {
        throw new Error('PR creation requires a GitHub repo or local git repository target.');
      }
      const { summary, bugs = [], beforeScore = null, afterScore = null, githubToken = '' } = await readJsonBody(req);
      const result = await createFixPullRequest({
        repoDir: repo.repoDir,
        summary,
        bugs,
        beforeScore,
        afterScore,
        githubToken,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  res.writeHead(404);
  res.end('Not found');
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws, req) => {
  if (req.url === '/ws/dashboard') {
    dashboardClients.add(ws);
    ws.on('close', () => dashboardClients.delete(ws));
  } else if (req.url === '/ws/worker') {
    ws.on('message', (data) => {
      const text = data.toString();
      let msg = null;
      try { msg = JSON.parse(text); } catch {}

      if (msg && msg.type === 'barrier_ready') {
        const key = msg.barrierId || 'checkout-race';
        const expected = msg.expected || 2;
        if (!barriers.has(key)) {
          barriers.set(key, { expected, participants: [], results: [] });
        }
        const b = barriers.get(key);
        if (!b.participants.find((p) => p.userId === msg.userId)) {
          b.participants.push({ userId: msg.userId, persona: msg.persona, ws });
        }
        broadcast({
          type: 'barrier_wait',
          userId: msg.userId,
          barrierId: key,
          count: b.participants.length,
          expected,
        });

        if (b.participants.length >= expected) {
          demoStock = 1;
          const fireAt = Date.now() + 240;
          const goMsg = JSON.stringify({ type: 'barrier_go', barrierId: key, fireAt });
          for (const p of b.participants) {
            if (p.ws.readyState === 1) p.ws.send(goMsg);
          }
          broadcast({
            type: 'barrier_fire',
            barrierId: key,
            userIds: b.participants.map((p) => p.userId),
          });
        }
        return;
      }

      if (msg && msg.type === 'barrier_result') {
        const key = msg.barrierId || 'checkout-race';
        const b = barriers.get(key);
        if (!b) return;
        b.results.push(msg);

        if (b.results.length >= b.expected) {
          const okCount = b.results.filter((r) => r.status === 200).length;
          const conflictCount = b.results.filter((r) => r.status === 409).length;
          const stocks = b.results.map((r) => r.remainingStock).filter((s) => typeof s === 'number');
          const minStock = stocks.length ? Math.min(...stocks) : 0;
          const raceBug = okCount > 1 || minStock < 0;
          const wfName = 'Sync Checkout Race';
          const raceError = `RACE CONDITION: ${okCount} simultaneous users bought 1 remaining item (final stock = ${minStock})`;

          for (const r of b.results) {
            broadcast({
              type: 'workflow_end',
              userId: r.userId,
              persona: r.persona,
              workflowName: wfName,
              passed: !raceBug,
              race: true,
              category: 'race',
              steps: r.steps || ['Added last item in stock', 'Opened Checkout', 'Synced at barrier', 'Clicked Complete Purchase simultaneously'],
              screenshot: r.screenshot || null,
              error: raceBug ? raceError : undefined,
              note: !raceBug
                ? `Atomic lock held (${okCount} confirmed, ${conflictCount} got 409 Sold Out)`
                : undefined,
            });
          }
          barriers.delete(key);
        }
        return;
      }

      broadcast(text);
    });
  }
});

process.on('SIGINT', async () => {
  stopWorkers();
  await stopActiveRepo();
  process.exit(0);
});

server.listen(PORT, () => {
  console.log(`\n✈ Preflight running at http://localhost:${PORT}`);
  console.log(`  Built-in Demo Store:  http://localhost:${PORT}/demo-app\n`);
});
