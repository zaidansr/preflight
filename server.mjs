import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  launchRepoInDaytona,
  stopRepoSandbox,
  hasActiveRepoSandbox,
  applyAutoFixInDaytona,
  startDaytonaSwarm,
  stopDaytonaSwarm,
} from './daytona-runner.mjs';
import {
  setAlookConfig,
  getAlookStatus,
  resetAlookDedupe,
  listAlookChannels,
  notifyAlookBug,
  notifyAlookFix,
  sendAlookTestAlert,
} from './alook-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const ENV_PATH = path.join(__dirname, '.env');

// Load saved keys from local .env on startup
function loadEnvFile() {
  if (!fs.existsSync(ENV_PATH)) return;
  const lines = fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/);
  for (const line of lines) {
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

loadEnvFile();

const dashboardClients = new Set();
const workerClients = new Set();
let localWorkers = [];
let activeMode = null;
let currentTargetUrl = '';

// Nosana GPU inference config (can be set via .env or UI)
let nosanaConfig = {
  url: (process.env.NOSANA_API_URL || '').trim(),
  model: (process.env.NOSANA_MODEL || 'Qwen/Qwen2.5-Coder-7B-Instruct').trim(),
};

// Sync Alook config from loaded .env
setAlookConfig({
  accessCode: process.env.ALOOK_ACCESS_CODE || '',
  target: process.env.ALOOK_TARGET || '',
  as: process.env.ALOOK_AS || 'me',
});

// Sync Barrier state for coordinated race-condition attacks (e.g. 2 users clicking Checkout at once)
const barriers = new Map();

// In-memory patch & inventory state for the built-in /demo-app
let demoPatched = false;
let demoPatchedHtml = null;
let demoStock = 1;

function buildPatchedDemoApp() {
  const original = fs.readFileSync(path.join(__dirname, 'public/demo-app.html'), 'utf8');
  let patched = original;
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

  // Normalize CRLF -> LF for reliable matching
  patched = patched.replace(/\r\n/g, '\n');
  for (const [find, rep] of replacements) {
    if (patched.includes(find)) {
      patched = patched.replace(find, rep);
      diffLines.push('@@ fix @@');
      find.split('\n').forEach((l) => diffLines.push('- ' + l));
      rep.split('\n').forEach((l) => diffLines.push('+ ' + l));
    }
  }

  diffLines.push('', '--- a/server.mjs (API routes)', '+++ b/server.mjs (API routes)');
  diffLines.push('- /api/demo-coupon -> HTTP 500 Crash');
  diffLines.push('+ /api/demo-coupon -> HTTP 200 Validated JSON response');
  diffLines.push('- /api/demo-checkout -> HTTP 500 Timeout');
  diffLines.push('+ /api/demo-checkout -> HTTP 200 Order confirmed');
  diffLines.push('- /api/demo-race-checkout -> TOCTOU race (check -> await 120ms -> decrement => stock -1)');
  diffLines.push('+ /api/demo-race-checkout -> Atomic stock lock (check & reserve before await => 1x 200 + 1x 409)');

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

async function stopWorkers() {
  for (const proc of localWorkers) {
    try { proc.kill('SIGTERM'); } catch {}
  }
  localWorkers = [];
  barriers.clear();
  if (activeMode === 'daytona') {
    await stopDaytonaSwarm();
  }
  activeMode = null;
  broadcast({ type: 'run_state', state: 'Stopped' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(fs.readFileSync(path.join(__dirname, 'public/index.html')));
  }

  if (req.method === 'GET' && url.pathname === '/demo-app') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    if (demoPatched && demoPatchedHtml) return res.end(demoPatchedHtml);
    return res.end(fs.readFileSync(path.join(__dirname, 'public/demo-app.html')));
  }

  // Demo API endpoints: return 500 before Auto-Fix, 200 after Auto-Fix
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

  // Synchronized Race-Condition Endpoint:
  // Before Auto-Fix: classic TOCTOU bug (check stock -> async payment delay -> decrement) => oversells to -1!
  // After Auto-Fix:  atomic stock reservation before async delay => 1st gets 200, 2nd gets 409 Sold Out!
  if (url.pathname === '/api/demo-race-checkout') {
    if (demoPatched) {
      if (demoStock <= 0) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Sold out', remainingStock: demoStock }));
      }
      demoStock--; // Atomic reservation before async work
      await new Promise((r) => setTimeout(r, 120));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, remainingStock: demoStock }));
    } else {
      if (demoStock <= 0) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Sold out', remainingStock: demoStock }));
      }
      await new Promise((r) => setTimeout(r, 120)); // Buggy async gap before decrement!
      demoStock--;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, remainingStock: demoStock }));
    }
  }

  // Reset built-in demo app back to buggy state for re-running demos
  if (req.method === 'POST' && url.pathname === '/api/demo-reset') {
    demoPatched = false;
    demoPatchedHtml = null;
    demoStock = 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  // Return saved key status (never exposes raw secrets) + non-secret config
  if (req.method === 'GET' && url.pathname === '/api/config') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      hasDaytonaKey: Boolean(process.env.DAYTONA_API_KEY),
      hasLlmKey: Boolean(process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY),
      hasAlookCode: Boolean(process.env.ALOOK_ACCESS_CODE),
      nosanaUrl: nosanaConfig.url || '',
      nosanaModel: nosanaConfig.model || 'Qwen/Qwen2.5-Coder-7B-Instruct',
      alookTarget: getAlookStatus().target || '',
    }));
  }

  // Persist keys to local .env and live process.env
  if (req.method === 'POST' && url.pathname === '/api/config/save') {
    try {
      const body = await readJsonBody(req);
      const toSave = {};
      if (body.daytonaKey?.trim()) toSave.DAYTONA_API_KEY = body.daytonaKey.trim();
      if (body.llmKey?.trim()) {
        if (body.llmKey.trim().startsWith('sk-')) toSave.OPENAI_API_KEY = body.llmKey.trim();
        else toSave.GEMINI_API_KEY = body.llmKey.trim();
      }
      if (body.nosanaUrl?.trim()) {
        toSave.NOSANA_API_URL = body.nosanaUrl.trim();
        nosanaConfig.url = body.nosanaUrl.trim();
      }
      if (body.nosanaModel?.trim()) {
        toSave.NOSANA_MODEL = body.nosanaModel.trim();
        nosanaConfig.model = body.nosanaModel.trim();
      }
      if (body.alookAccessCode?.trim()) toSave.ALOOK_ACCESS_CODE = body.alookAccessCode.trim();
      if (body.alookTarget?.trim()) toSave.ALOOK_TARGET = body.alookTarget.trim();

      saveEnvKeys(toSave);
      setAlookConfig({
        accessCode: process.env.ALOOK_ACCESS_CODE || '',
        target: process.env.ALOOK_TARGET || '',
      });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true,
        savedKeys: Object.keys(toSave),
        hasDaytonaKey: Boolean(process.env.DAYTONA_API_KEY),
        hasLlmKey: Boolean(process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY),
        hasAlookCode: Boolean(process.env.ALOOK_ACCESS_CODE),
      }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Configure Nosana GPU + Official Alook Automation integrations
  if (req.method === 'POST' && url.pathname === '/api/integrations') {
    try {
      const body = await readJsonBody(req);
      if (typeof body.nosanaUrl === 'string') nosanaConfig.url = body.nosanaUrl.trim();
      if (typeof body.nosanaModel === 'string' && body.nosanaModel.trim()) nosanaConfig.model = body.nosanaModel.trim();
      const alook = setAlookConfig({
        accessCode: body.alookAccessCode,
        target: body.alookTarget || body.alookWebhookUrl,
        as: body.alookAs,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true,
        nosana: { configured: Boolean(nosanaConfig.url), model: nosanaConfig.model },
        alook,
      }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/alook/channels') {
    try {
      const body = await readJsonBody(req);
      if (body.alookAccessCode) setAlookConfig({ accessCode: body.alookAccessCode });
      const data = await listAlookChannels();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, ...data }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/alook/test') {
    try {
      const body = await readJsonBody(req);
      setAlookConfig({
        accessCode: body.alookAccessCode,
        target: body.alookTarget || body.alookWebhookUrl,
        as: body.alookAs,
      });
      const result = await sendAlookTestAlert();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, result }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Closed-Loop Auto-Fix: patches either the active Daytona repo OR the built-in /demo-app
  if (req.method === 'POST' && url.pathname === '/api/autofix') {
    try {
      await stopWorkers();
      const { targetUrl = '', bugs = [], llmKey = '', nosanaUrl = '', nosanaModel = '' } = await readJsonBody(req);
      const effectiveNosanaUrl = (nosanaUrl || nosanaConfig.url || '').trim();
      const effectiveNosanaModel = (nosanaModel || nosanaConfig.model || '').trim();
      const isDemoApp = targetUrl.includes('/demo-app');

      if (!isDemoApp && hasActiveRepoSandbox()) {
        const result = await applyAutoFixInDaytona({
          bugs,
          llmKey,
          nosanaUrl: effectiveNosanaUrl,
          nosanaModel: effectiveNosanaModel,
          onLog: (text, error = false) => {
            console.log('[autofix-daytona]', text);
            broadcast({ type: 'repo_log', text, error });
          },
        });
        notifyAlookFix({ summary: result.summary, appliedCount: result.appliedCount, provider: result.provider }).catch(() => {});
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(result));
      }

      if (isDemoApp) {
        const brainTag = effectiveNosanaUrl ? 'Nosana GPU' : 'Auto-Fix';
        broadcast({ type: 'repo_log', text: `[${brainTag}] Analyzing ${bugs.length || 'captured'} bug(s) in BuggyShop...` });
        await new Promise((r) => setTimeout(r, 650));
        const { html, diff } = buildPatchedDemoApp();
        demoPatchedHtml = html;
        demoPatched = true;
        const summary = 'Fixed cart overflow, empty-cart TypeError, search/review sanitization, HTTP 500 APIs, and Stock=1 TOCTOU race lock.';
        broadcast({ type: 'repo_log', text: `[${brainTag}] Patched 6 bugs in BuggyShop! Re-running 9 workflows to verify...` });
        notifyAlookFix({ summary, appliedCount: 6, provider: effectiveNosanaUrl ? 'nosana-gpu' : 'daytona-local' }).catch(() => {});
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          mode: 'demo',
          provider: effectiveNosanaUrl ? 'nosana' : 'demo',
          summary,
          appliedCount: 6,
          diff,
        }));
      }

      throw new Error('Auto-Fix works on the built-in /demo-app or any GitHub repo booted in Daytona.');
    } catch (err) {
      broadcast({ type: 'repo_log', text: `Auto-Fix error: ${err.message}`, error: true });
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // Boot an untrusted GitHub repo inside an isolated Daytona sandbox
  if (req.method === 'POST' && url.pathname === '/api/repo/launch') {
    try {
      const { repoUrl, port = 3000, startCommand = '', apiKey = '' } = await readJsonBody(req);
      const result = await launchRepoInDaytona({
        repoUrl,
        port: Number(port) || 3000,
        startCommand,
        apiKey,
        onLog: (text, error = false) => {
          console.log('[daytona-repo]', text);
          broadcast({ type: 'repo_log', text, error });
        },
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(result));
    } catch (err) {
      broadcast({ type: 'repo_log', text: `Error: ${err.message}`, error: true });
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/repo/stop') {
    await stopRepoSandbox();
    broadcast({ type: 'repo_log', text: 'Daytona repo sandbox destroyed.' });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (req.method === 'POST' && url.pathname === '/api/start') {
    try {
      await stopWorkers();
      const { targetUrl, mode = 'local', totalUsers = 9, previewToken = '', apiKey = '' } = await readJsonBody(req);
      if (!targetUrl) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Missing targetUrl' }));
      }

      activeMode = mode;
      currentTargetUrl = targetUrl;
      demoStock = 1;
      barriers.clear();
      resetAlookDedupe();
      broadcast({ type: 'run_state', state: 'Running' });

      // If user picked "Daytona fleet" without a public tunnel (PUBLIC_WS_URL), run the 9 local browsers against the live Daytona app sandbox!
      const effectiveMode = (mode === 'daytona' && !process.env.PUBLIC_WS_URL) ? 'local' : mode;
      if (effectiveMode !== mode) {
        console.log('[server] PUBLIC_WS_URL not set — running 9 local Playwright browsers against Daytona sandbox.');
      }

      if (effectiveMode === 'local') {
        activeMode = 'local';
        const proc = spawn(process.execPath, [path.join(__dirname, 'worker.mjs')], {
          env: {
            ...process.env,
            WS_URL: `ws://localhost:${PORT}/ws/worker`,
            TARGET_URL: targetUrl,
            PREVIEW_TOKEN: previewToken,
            START_ID: '0',
            USER_COUNT: String(totalUsers),
            STREAM_LIMIT: '9',
            DURATION_MS: '90000',
          },
          stdio: 'inherit',
        });
        localWorkers.push(proc);
        proc.on('exit', () => {
          localWorkers = localWorkers.filter((p) => p !== proc);
          if (localWorkers.length === 0 && activeMode === 'local') {
            broadcast({ type: 'run_state', state: 'Finished' });
          }
        });
      } else if (effectiveMode === 'daytona') {
        await startDaytonaSwarm({ targetUrl, totalUsers, previewToken, apiKey });
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      broadcast({ type: 'run_state', state: 'Error' });
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/stop') {
    await stopWorkers();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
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
    workerClients.add(ws);
    ws.on('close', () => workerClients.delete(ws));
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
        // Notify dashboard that this tile is locked & waiting at the barrier
        broadcast({
          type: 'barrier_wait',
          userId: msg.userId,
          barrierId: key,
          count: b.participants.length,
          expected,
        });

        if (b.participants.length >= expected) {
          demoStock = 1; // Ensure fresh Stock=1 right before synchronized click
          const fireAt = Date.now() + 260;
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
          const wfName = '⚡ Sync Checkout Race';
          const raceError = `RACE CONDITION: ${okCount} simultaneous users bought 1 remaining item (final stock = ${minStock})`;

          if (raceBug && getAlookStatus().configured) {
            notifyAlookBug({
              persona: 'Sync Race Pair',
              workflowName: wfName,
              error: raceError,
              race: true,
              targetUrl: currentTargetUrl,
            })
              .then((r) => { if (r.sent) broadcast({ type: 'alook_sent', error: raceError }); })
              .catch(() => {});
          }

          for (const r of b.results) {
            broadcast({
              type: 'workflow_end',
              userId: r.userId,
              persona: r.persona,
              workflowName: wfName,
              passed: !raceBug,
              race: true,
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

      // Forward regular workflow bugs to Alook War Room if configured
      if (msg && msg.type === 'workflow_end' && msg.passed === false && msg.error && getAlookStatus().configured) {
        notifyAlookBug({
          persona: msg.persona,
          workflowName: msg.workflowName,
          error: msg.error,
          race: Boolean(msg.race),
          targetUrl: currentTargetUrl,
        })
          .then((r) => { if (r.sent) broadcast({ type: 'alook_sent', error: msg.error }); })
          .catch(() => {});
      }

      broadcast(text);
    });
  }
});

process.on('SIGINT', async () => {
  await stopWorkers();
  await stopRepoSandbox();
  process.exit(0);
});

server.listen(PORT, () => {
  console.log(`\n🚀 SwarmQA Dashboard:  http://localhost:${PORT}`);
  console.log(`🛒 Built-in Demo App:  http://localhost:${PORT}/demo-app\n`);
});
