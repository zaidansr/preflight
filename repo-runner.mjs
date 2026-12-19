import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACES_ROOT = path.join(__dirname, '.preflight-workspaces');

let activeRepo = null; // { repoDir, workDir, port, previewUrl, proc, isCloned, repoUrl }

function execAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { shell: process.platform === 'win32', maxBuffer: 10 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || stdout || err.message).trim().slice(0, 400)));
      resolve({ stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

export function findFreePort(startPort = 4100) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => resolve(findFreePort(startPort + 1)));
    srv.listen(startPort, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function detectProject(repoDir) {
  const candidates = ['.', 'web', 'frontend', 'client', 'app', 'site', 'public', 'dist', 'docs'];
  for (const rel of candidates) {
    const full = path.join(repoDir, rel);
    const pkgPath = path.join(full, 'package.json');
    if (fs.existsSync(pkgPath)) {
      let pkg = {};
      try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')); } catch {}
      return { kind: 'node', workDir: full, scripts: pkg.scripts || {} };
    }
  }
  for (const rel of candidates) {
    const full = path.join(repoDir, rel);
    if (fs.existsSync(path.join(full, 'index.html'))) {
      return { kind: 'static', workDir: full, scripts: {} };
    }
  }
  return { kind: 'static', workDir: repoDir, scripts: {} };
}

function startStaticServer(workDir, port) {
  const script = `
    const http = require('http');
    const fs = require('fs');
    const path = require('path');
    const root = ${JSON.stringify(workDir)};
    const mime = { '.html':'text/html', '.js':'application/javascript', '.mjs':'application/javascript', '.css':'text/css', '.json':'application/json', '.svg':'image/svg+xml', '.png':'image/png', '.jpg':'image/jpeg', '.ico':'image/x-icon' };
    http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      let fp = path.join(root, decodeURIComponent(u.pathname === '/' ? '/index.html' : u.pathname));
      if (fs.existsSync(fp) && fs.statSync(fp).isDirectory()) fp = path.join(fp, 'index.html');
      if (!fs.existsSync(fp)) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': mime[path.extname(fp)] || 'application/octet-stream' });
      fs.createReadStream(fp).pipe(res);
    }).listen(${port}, '127.0.0.1', () => console.log('Static server listening on ${port}'));
  `;
  return spawn(process.execPath, ['-e', script], { cwd: workDir, stdio: 'pipe' });
}

async function waitForHttp(url, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.status >= 200 && res.status < 400) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 600));
  }
  return false;
}

/**
 * Boots either a GitHub repo (cloned into .preflight-workspaces/) or a local folder path.
 */
export async function launchLocalRepo({ target, startCommand = '', onLog = () => {} }) {
  await stopActiveRepo();

  const clean = target.trim().replace(/\/+$/, '');
  const isGithub = /^https?:\/\/(www\.)?github\.com\/[^/]+\/[^/]+/i.test(clean);
  let repoDir = clean;
  let isCloned = false;

  if (isGithub) {
    fs.mkdirSync(WORKSPACES_ROOT, { recursive: true });
    const slug = clean.split('/').slice(-2).join('-').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
    repoDir = path.join(WORKSPACES_ROOT, `${slug}-${Date.now().toString(36)}`);
    isCloned = true;
    onLog(`Cloning ${clean}…`);
    await execAsync('git', ['clone', '--depth', '1', clean, repoDir]);
    onLog('Repository cloned.');
  } else {
    if (!fs.existsSync(repoDir) || !fs.statSync(repoDir).isDirectory()) {
      throw new Error(`Local folder not found: ${repoDir}`);
    }
    onLog(`Using local project: ${repoDir}`);
  }

  const detected = detectProject(repoDir);
  const workDir = detected.workDir;
  const port = await findFreePort(4100);
  let proc = null;
  let cmdLabel = startCommand.trim();

  if (cmdLabel && !/^https?:\/\//i.test(cmdLabel)) {
    onLog(`Running custom command on port ${port}: ${cmdLabel}`);
    proc = spawn(cmdLabel, {
      cwd: workDir,
      shell: true,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
      stdio: 'pipe',
    });
  } else if (detected.kind === 'node') {
    if (!fs.existsSync(path.join(workDir, 'node_modules'))) {
      onLog('Installing dependencies (npm install)…');
      const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      await execAsync(npmBin, ['install', '--no-audit', '--no-fund'], { cwd: workDir }).catch((e) => {
        onLog(`npm install warning: ${e.message.slice(0, 100)}`);
      });
    }

    const scripts = detected.scripts || {};
    let runCmd = '';
    if (scripts.dev) {
      const s = String(scripts.dev);
      if (s.includes('vite')) runCmd = `npm run dev -- --host 127.0.0.1 --port ${port}`;
      else if (s.includes('next')) runCmd = `npm run dev -- -H 127.0.0.1 -p ${port}`;
      else runCmd = 'npm run dev';
    } else if (scripts.start) {
      runCmd = 'npm start';
    }

    if (runCmd) {
      onLog(`Starting dev server: ${runCmd} (port ${port})`);
      proc = spawn(runCmd, {
        cwd: workDir,
        shell: true,
        env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
        stdio: 'pipe',
      });
    } else {
      onLog(`Serving static files from ${path.relative(repoDir, workDir) || '/'} on port ${port}…`);
      proc = startStaticServer(workDir, port);
    }
  } else {
    onLog(`Serving static site from ${path.relative(repoDir, workDir) || '/'} on port ${port}…`);
    proc = startStaticServer(workDir, port);
  }

  let recentLog = '';
  proc.stdout?.on('data', (c) => { recentLog = (recentLog + c.toString()).slice(-1500); });
  proc.stderr?.on('data', (c) => { recentLog = (recentLog + c.toString()).slice(-1500); });

  const previewUrl = `http://127.0.0.1:${port}`;
  onLog(`Waiting for ${previewUrl}…`);
  const ready = await waitForHttp(previewUrl, 25000);
  if (!ready) {
    try { proc.kill('SIGTERM'); } catch {}
    throw new Error(`App did not respond on port ${port}. ${recentLog.trim().slice(-200)}`);
  }

  activeRepo = {
    repoDir,
    workDir,
    port,
    previewUrl,
    proc,
    isCloned,
    repoUrl: isGithub ? clean : '',
    startCommand: cmdLabel,
    detected,
  };
  onLog(`App live at ${previewUrl}`);
  return { previewUrl, repoDir, workDir, port, isCloned };
}

export async function restartActiveRepo(onLog = () => {}) {
  if (!activeRepo) return null;
  const { repoDir, workDir, port, proc, startCommand, detected } = activeRepo;
  if (proc) {
    try { proc.kill('SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  const newPort = await findFreePort(port);
  let nextProc;
  if (startCommand && !/^https?:\/\//i.test(startCommand)) {
    nextProc = spawn(startCommand, {
      cwd: workDir,
      shell: true,
      env: { ...process.env, PORT: String(newPort), HOST: '127.0.0.1' },
      stdio: 'pipe',
    });
  } else if (detected.kind === 'node' && (detected.scripts?.dev || detected.scripts?.start)) {
    const s = String(detected.scripts.dev || '');
    const runCmd = detected.scripts.dev
      ? (s.includes('vite') ? `npm run dev -- --host 127.0.0.1 --port ${newPort}` : s.includes('next') ? `npm run dev -- -H 127.0.0.1 -p ${newPort}` : 'npm run dev')
      : 'npm start';
    nextProc = spawn(runCmd, {
      cwd: workDir,
      shell: true,
      env: { ...process.env, PORT: String(newPort), HOST: '127.0.0.1' },
      stdio: 'pipe',
    });
  } else {
    nextProc = startStaticServer(workDir, newPort);
  }
  const previewUrl = `http://127.0.0.1:${newPort}`;
  activeRepo.proc = nextProc;
  activeRepo.port = newPort;
  activeRepo.previewUrl = previewUrl;
  onLog(`Restarted patched app at ${previewUrl}`);
  await waitForHttp(previewUrl, 15000);
  return { previewUrl, port: newPort };
}

export function getActiveRepo() {
  return activeRepo;
}

export async function stopActiveRepo() {
  if (!activeRepo) return;
  const { proc } = activeRepo;
  activeRepo = null;
  if (proc) {
    try { proc.kill('SIGTERM'); } catch {}
  }
}

/**
 * Collects editable source files from the active repo for AI analysis & patching.
 */
export function collectRepoSourceFiles(maxFiles = 12) {
  if (!activeRepo) return [];
  const { repoDir, workDir } = activeRepo;
  const exts = new Set(['.html', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css']);
  const skip = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.preflight-workspaces']);
  const found = [];

  function walk(dir, depth = 0) {
    if (depth > 3 || found.length >= maxFiles) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (found.length >= maxFiles) break;
      if (skip.has(entry.name) || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (exts.has(path.extname(entry.name))) {
        try {
          const stat = fs.statSync(full);
          if (stat.size <= 120_000) {
            found.push({
              path: path.relative(repoDir, full).replace(/\\/g, '/'),
              fullPath: full,
              content: fs.readFileSync(full, 'utf8'),
            });
          }
        } catch {}
      }
    }
  }

  walk(workDir, 0);
  if (workDir !== repoDir && found.length < maxFiles) walk(repoDir, 0);
  return found;
}

export async function getRepoGitDiff() {
  if (!activeRepo) return '';
  try {
    const { stdout } = await execAsync('git', ['diff', '--no-color'], { cwd: activeRepo.repoDir });
    return stdout.trim();
  } catch {
    return '';
  }
}
