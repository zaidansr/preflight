#!/usr/bin/env node
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(__dirname, '..', 'server.mjs');

function findOpenPort(start = 3000) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.unref();
    s.on('error', () => resolve(findOpenPort(start + 1)));
    s.listen(start, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

const port = Number(process.env.PORT) || (await findOpenPort(3000));
const child = spawn(process.execPath, [serverPath], {
  env: { ...process.env, PORT: String(port) },
  stdio: 'inherit',
});

setTimeout(() => openBrowser(`http://localhost:${port}`), 1100);
child.on('exit', (code) => process.exit(code ?? 0));
