import { Daytona } from '@daytona/sdk';

let activeWorkerSandboxes = [];
let activeRepoSandbox = null;
let activeRepoMeta = null; // { repoDir, workDir, port, previewUrl, previewToken }

function getClient(overrideApiKey) {
  const apiKey = (overrideApiKey || process.env.DAYTONA_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('Missing Daytona API key. Paste it in the Repo bar or set DAYTONA_API_KEY in your terminal.');
  }
  return new Daytona({ apiKey });
}

/**
 * Clones an untrusted GitHub repo into an isolated Daytona sandbox,
 * auto-detects root or subfolder web apps (Node or static HTML),
 * boots the server, and returns a live Daytona Preview URL.
 */
export async function launchRepoInDaytona({ repoUrl, port = 3000, startCommand = '', apiKey = '', onLog = () => {} }) {
  await stopRepoSandbox();

  const cleanUrl = repoUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/.+\/.+/.test(cleanUrl)) {
    throw new Error('Please enter a valid GitHub repository URL (e.g. https://github.com/owner/repo)');
  }

  const daytona = getClient(apiKey);
  const t0 = Date.now();
  onLog('Provisioning isolated Daytona sandbox...');

  const sandbox = await daytona.v0.create({
    language: 'typescript',
    public: true,
    autoStopInterval: 10,
  });
  activeRepoSandbox = sandbox;
  onLog(`Sandbox ${sandbox.id} ready (${Date.now() - t0}ms). Cloning ${cleanUrl}...`);

  try {
    const repoDir = '/tmp/swarmqa-app';
    await sandbox.process.executeCommand(`rm -rf ${repoDir}`);
    await sandbox.git.clone(cleanUrl, repoDir);
    onLog('Repository cloned. Inspecting project structure...');

    let workDir = repoDir;
    let cmd = startCommand.trim();
    // Guard against accidentally pasting a URL (e.g. Nosana URL) into Start Command
    if (/^https?:\/\//i.test(cmd)) {
      onLog('Ignoring URL in Start Command field — auto-detecting project start script...');
      cmd = '';
    }

    if (!cmd) {
      // Check root and common web subfolders for package.json or index.html
      const probe = await sandbox.process.executeCommand(
        `node -e '
          const fs = require("fs");
          const path = require("path");
          const root = "${repoDir}";
          const dirs = [".", "web", "frontend", "client", "app", "site", "public", "dist", "docs"];
          for (const d of dirs) {
            const full = path.join(root, d);
            const pkgPath = path.join(full, "package.json");
            if (fs.existsSync(pkgPath)) {
              const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
              console.log(JSON.stringify({ kind: "node", dir: full, scripts: pkg.scripts || {} }));
              process.exit(0);
            }
          }
          for (const d of dirs) {
            const full = path.join(root, d);
            if (fs.existsSync(path.join(full, "index.html"))) {
              console.log(JSON.stringify({ kind: "static", dir: full }));
              process.exit(0);
            }
          }
          console.log(JSON.stringify({ kind: "static", dir: root }));
        '`
      );

      let detected = { kind: 'static', dir: repoDir, scripts: {} };
      try { detected = JSON.parse((probe.result || '').trim().split('\n').pop()); } catch {}
      workDir = detected.dir || repoDir;
      const relDir = workDir === repoDir ? '/' : workDir.replace(repoDir, '');

      if (detected.kind === 'node') {
        onLog(`Detected Node.js app in ${relDir} — running npm install...`);
        const installRes = await sandbox.process.executeCommand('npm install --no-audit --no-fund', workDir);
        if (installRes.exitCode && installRes.exitCode !== 0) {
          onLog(`npm install exited with ${installRes.exitCode}, continuing...`);
        }

        const scripts = detected.scripts || {};
        if (scripts.dev) {
          const devScript = String(scripts.dev);
          if (devScript.includes('vite')) {
            cmd = `npm run dev -- --host 0.0.0.0 --port ${port}`;
          } else if (devScript.includes('next')) {
            cmd = `PORT=${port} npm run dev -- -H 0.0.0.0 -p ${port}`;
          } else {
            cmd = `PORT=${port} HOST=0.0.0.0 npm run dev`;
          }
        } else if (scripts.start) {
          cmd = `PORT=${port} HOST=0.0.0.0 npm start`;
        } else {
          cmd = `python3 -m http.server ${port} --bind 0.0.0.0`;
        }
      } else {
        onLog(`Detected static web app in ${relDir} — starting HTTP server...`);
        cmd = `python3 -m http.server ${port} --bind 0.0.0.0 || npx -y serve -l ${port} .`;
      }
    }

    onLog(`Starting server in ${workDir}: ${cmd}`);
    const sessionId = 'app-server';
    await sandbox.process.createSession(sessionId);
    await sandbox.process.executeSessionCommand(sessionId, {
      command: `cd "${workDir}" && (${cmd}) > /tmp/app-server.log 2>&1`,
      runAsync: true,
    });

    const preview = await sandbox.getPreviewLink(Number(port));
    onLog(`Preview URL: ${preview.url} — waiting for server...`);

    const headers = preview.token ? { 'X-Daytona-Preview-Token': preview.token } : {};
    let ready = false;
    for (let i = 0; i < 25; i++) {
      try {
        const res = await fetch(preview.url, { headers, signal: AbortSignal.timeout(2000) });
        if (res.status >= 200 && res.status < 400) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 1000));
    }

    if (!ready) {
      const logOut = await sandbox.process.executeCommand('tail -n 15 /tmp/app-server.log 2>/dev/null || true');
      const snippet = (logOut.result || '').trim().slice(0, 200);
      onLog(`Server did not respond on port ${port}. Log: ${snippet || '(empty)'}`, true);
    } else {
      onLog(`App is live on Daytona! (${preview.url})`);
    }

    activeRepoMeta = {
      repoDir,
      workDir,
      port: Number(port),
      previewUrl: preview.url,
      previewToken: preview.token || '',
    };

    return {
      sandboxId: sandbox.id,
      previewUrl: preview.url,
      previewToken: preview.token || '',
    };
  } catch (err) {
    await stopRepoSandbox();
    throw err;
  }
}

export async function stopRepoSandbox() {
  if (!activeRepoSandbox) return;
  const sb = activeRepoSandbox;
  activeRepoSandbox = null;
  activeRepoMeta = null;
  try {
    await sb.delete();
    console.log(`[daytona] Deleted repo sandbox ${sb.id}`);
  } catch (err) {
    console.error(`[daytona] Failed to delete repo sandbox ${sb.id}:`, err.message);
  }
}

export function hasActiveRepoSandbox() {
  return Boolean(activeRepoSandbox && activeRepoMeta);
}

/**
 * Closed-Loop Auto-Fix inside Daytona:
 * 1. Reads key web source files from the running Daytona sandbox
 * 2. Calls the LLM to produce surgical { file, find, replace } patches
 * 3. Applies edits inside the sandbox via sandbox.fs.uploadFile
 * 4. Returns the real `git diff` + summary so the UI can show it & re-run the 9-screen swarm!
 */
export async function applyAutoFixInDaytona({ bugs, llmKey = '', nosanaUrl = '', nosanaModel = '', onLog = () => {} }) {
  if (!activeRepoSandbox || !activeRepoMeta) {
    throw new Error('No active Daytona repo sandbox found.');
  }
  const { generateAIPatches } = await import('./autofix.mjs');
  const sb = activeRepoSandbox;
  const { workDir, repoDir } = activeRepoMeta;

  onLog('Reading source files from Daytona sandbox...');
  const listRes = await sb.process.executeCommand(
    `find "${workDir}" -maxdepth 3 -type f \\( -name "*.html" -o -name "*.js" -o -name "*.mjs" -o -name "*.ts" -o -name "*.tsx" -o -name "*.jsx" \\) ! -path "*/node_modules/*" | head -n 8`
  );
  const filePaths = (listRes.result || '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

  if (filePaths.length === 0) {
    throw new Error(`No editable JS/HTML/TS source files found in ${workDir}`);
  }

  const files = [];
  for (const fullPath of filePaths) {
    try {
      const buf = await sb.fs.downloadFile(fullPath);
      const rel = fullPath.replace(repoDir + '/', '');
      files.push({ path: rel, fullPath, content: buf.toString('utf8') });
    } catch {}
  }

  const engineLabel = nosanaUrl || process.env.NOSANA_API_URL ? 'Nosana GPU' : 'AI';
  onLog(`Analyzing ${bugs.length} bug(s) across ${files.length} file(s) with ${engineLabel}...`);
  const patchPlan = await generateAIPatches({ bugs, files, llmKey, nosanaUrl, nosanaModel });

  if (!patchPlan.edits.length) {
    throw new Error('AI did not return any applicable edits for these bugs.');
  }

  let appliedCount = 0;
  for (const edit of patchPlan.edits) {
    const match = files.find((f) => f.path === edit.file || f.fullPath.endsWith(edit.file));
    if (!match || !edit.find || !match.content.includes(edit.find)) continue;
    match.content = match.content.replace(edit.find, edit.replace);
    await sb.fs.uploadFile(Buffer.from(match.content, 'utf8'), match.fullPath);
    appliedCount++;
    onLog(`Patched ${match.path} inside Daytona sandbox`);
  }

  if (appliedCount === 0) {
    throw new Error('Could not match AI edit targets against sandbox files.');
  }

  const diffRes = await sb.process.executeCommand('git diff --no-color', repoDir);
  const diff = (diffRes.result || '').trim() || patchPlan.edits.map((e) => `- ${e.find}\n+ ${e.replace}`).join('\n\n');

  onLog(`Applied ${appliedCount} fix(es) in Daytona! Re-running swarm to verify...`);
  return {
    mode: 'daytona',
    provider: patchPlan.provider || 'ai',
    summary: patchPlan.summary,
    appliedCount,
    diff,
    previewUrl: activeRepoMeta.previewUrl,
    previewToken: activeRepoMeta.previewToken,
  };
}

export async function startDaytonaSwarm({ targetUrl, totalUsers, previewToken = '', apiKey = '' }) {
  const publicWsUrl = process.env.PUBLIC_WS_URL;
  if (!publicWsUrl) {
    throw new Error('PUBLIC_WS_URL is not set (e.g. wss://xxxx.trycloudflare.com/ws/worker). Cloud worker sandboxes need a public WS URL to stream frames back.');
  }

  const daytona = getClient(apiKey);
  const usersPerSandbox = 9;
  const sandboxCount = Math.ceil(totalUsers / usersPerSandbox);
  const snapshot = process.env.DAYTONA_SNAPSHOT;

  console.log(`[daytona] Spinning up ${sandboxCount} worker sandbox(es) for ${totalUsers} users...`);

  const creates = Array.from({ length: sandboxCount }, async (_, idx) => {
    const startId = idx * usersPerSandbox;
    const count = Math.min(usersPerSandbox, totalUsers - startId);

    const sandbox = await daytona.v0.create(
      snapshot ? { snapshot } : { language: 'typescript' }
    );
    activeWorkerSandboxes.push(sandbox);

    const envParts = [
      `WS_URL="${publicWsUrl}"`,
      `TARGET_URL="${targetUrl}"`,
      `START_ID=${startId}`,
      `USER_COUNT=${count}`,
      `STREAM_LIMIT=9`,
      `DURATION_MS=60000`,
    ];
    if (previewToken) envParts.push(`PREVIEW_TOKEN="${previewToken}"`);

    const sessionId = `worker-${idx}`;
    await sandbox.process.createSession(sessionId);
    await sandbox.process.executeSessionCommand(sessionId, {
      command: `${envParts.join(' ')} node /app/worker.mjs`,
      runAsync: true,
    });
    console.log(`[daytona] Worker sandbox ${sandbox.id} running users ${startId}..${startId + count - 1}`);
  });

  await Promise.all(creates);
}

export async function stopDaytonaSwarm() {
  const toDelete = activeWorkerSandboxes;
  activeWorkerSandboxes = [];
  await Promise.allSettled(
    toDelete.map(async (sb) => {
      try {
        await sb.delete();
        console.log(`[daytona] Deleted worker sandbox ${sb.id}`);
      } catch (err) {
        console.error(`[daytona] Failed to delete ${sb.id}:`, err.message);
      }
    })
  );
}
