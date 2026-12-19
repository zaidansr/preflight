/**
 * Official Alook Automation Bridge (@alook/daemon)
 * Uses `npx --yes @alook/daemon@latest use ...` with ALOOK_ACCESS_CODE passed only
 * via child process env (never logged, never written into message files).
 *
 * Also supports a fallback generic webhook URL if `target` starts with http(s)://.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const NPX_BIN = process.platform === 'win32' ? 'npx.cmd' : 'npx';

let config = {
  accessCode: (process.env.ALOOK_ACCESS_CODE || '').trim(),
  accessCodeFile: (process.env.ALOOK_ACCESS_CODE_FILE || '').trim(),
  target: (process.env.ALOOK_TARGET || process.env.ALOOK_WEBHOOK_URL || '').trim(),
  as: (process.env.ALOOK_AS || 'me').trim(),
  serverUrl: (process.env.ALOOK_SERVER_URL || '').trim(),
};

const sentKeys = new Set();

export function setAlookConfig({ accessCode, accessCodeFile, target, webhookUrl, as, serverUrl } = {}) {
  if (typeof accessCode === 'string') config.accessCode = accessCode.trim();
  if (typeof accessCodeFile === 'string') config.accessCodeFile = accessCodeFile.trim();
  if (typeof target === 'string') config.target = target.trim();
  else if (typeof webhookUrl === 'string') config.target = webhookUrl.trim();
  if (typeof as === 'string' && as.trim()) config.as = as.trim();
  if (typeof serverUrl === 'string') config.serverUrl = serverUrl.trim();
  return getAlookStatus();
}

export function getAlookStatus() {
  const isWebhook = /^https?:\/\//i.test(config.target);
  const hasCred = Boolean(config.accessCode || config.accessCodeFile);
  return {
    configured: isWebhook || (hasCred && Boolean(config.target)),
    mode: isWebhook ? 'webhook' : 'alook-cli',
    target: config.target,
    as: config.as,
  };
}

export function resetAlookDedupe() {
  sentKeys.clear();
}

// Local PII & secret redactor (agent.md notes Automation sends bypass bot local PII filters)
export function scrubSecrets(text) {
  return String(text || '')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|dtn_[A-Za-z0-9_-]{12,})\b/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED_TOKEN]');
}

function runAlookCli(subArgs) {
  return new Promise((resolve, reject) => {
    const args = ['--yes', '@alook/daemon@latest', 'use'];
    if (config.serverUrl) args.push('--server-url', config.serverUrl);
    if (config.accessCodeFile) args.push('--access-code-file', config.accessCodeFile);
    args.push(...subArgs);

    const env = { ...process.env };
    if (config.accessCode && !config.accessCodeFile) {
      env.ALOOK_ACCESS_CODE = config.accessCode;
    }

    execFile(NPX_BIN, args, { env, timeout: 30000, shell: process.platform === 'win32' }, (err, stdout, stderr) => {
      const lines = (stdout || '').trim().split(/\r?\n/).filter(Boolean);
      const lastLine = lines[lines.length - 1] || '';
      let parsed = null;
      try { parsed = JSON.parse(lastLine); } catch {}

      if (parsed && parsed.error) {
        return reject(new Error(typeof parsed.error === 'string' ? parsed.error : (parsed.error.message || JSON.stringify(parsed.error))));
      }
      if (parsed && parsed.success !== undefined) {
        return resolve(parsed.success);
      }
      if (err) {
        return reject(new Error((stderr || stdout || err.message).trim().slice(0, 240)));
      }
      resolve(parsed || { raw: lastLine });
    });
  });
}

export async function listAlookChannels() {
  if (!config.accessCode && !config.accessCodeFile) {
    throw new Error('Paste your Alook Automation Access Code first (or set ALOOK_ACCESS_CODE).');
  }
  const res = await runAlookCli(['server', '--list']);
  const servers = res?.servers || (Array.isArray(res) ? res : []);
  const channels = [];
  for (const s of servers) {
    for (const ch of s.channels || []) {
      channels.push({
        ref: ch.ref,
        name: ch.name,
        type: ch.type,
        serverHandle: s.handle || s.name,
      });
    }
  }
  return { servers, channels };
}

async function sendMessage(text, metadata = {}) {
  if (!config.target) return { sent: false, reason: 'no_target' };

  // Fallback: generic webhook URL if target is an http(s) URL
  if (/^https?:\/\//i.test(config.target)) {
    const res = await fetch(config.target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'SwarmQA', content: text, text, metadata }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`Webhook HTTP ${res.status}`);
    return { sent: true, mode: 'webhook' };
  }

  // Official Alook Automation CLI (`message --send --target <ref> --as <sender> --file <utf8-file>`)
  if (!config.accessCode && !config.accessCodeFile) {
    throw new Error('Missing Alook Automation Access Code.');
  }

  const tmpFile = path.join(os.tmpdir(), `swarmqa-alook-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.txt`);
  fs.writeFileSync(tmpFile, text, 'utf8');
  try {
    const result = await runAlookCli([
      'message',
      '--send',
      '--target',
      config.target,
      '--as',
      config.as || 'me',
      '--file',
      tmpFile,
    ]);
    return { sent: true, mode: 'alook-cli', result };
  } finally {
    fs.unlink(tmpFile, () => {});
  }
}

export async function notifyAlookBug({ persona, workflowName, error, race = false, targetUrl = '' }) {
  if (!getAlookStatus().configured) return { sent: false };

  const dedupeKey = `${workflowName}::${error}`;
  if (sentKeys.has(dedupeKey)) return { sent: false, deduped: true };
  sentKeys.add(dedupeKey);

  const cleanError = scrubSecrets(error);
  const tag = race ? '⚡ RACE CONDITION' : '🐞 UI BUG';
  const content = [
    `**[${tag}]** \`${workflowName || 'Workflow'}\` (${persona || 'Swarm Worker'})`,
    `> ${cleanError}`,
    targetUrl ? `Target: ${targetUrl}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return sendMessage(content, { persona, workflowName, race, error: cleanError });
}

export async function notifyAlookFix({ summary, appliedCount, provider = 'daytona' }) {
  if (!getAlookStatus().configured) return { sent: false };

  const content = [
    `**[✅ AUTO-FIX APPLIED]** (${appliedCount} patch${appliedCount === 1 ? '' : 'es'} via \`${provider}\`)`,
    `> ${scrubSecrets(summary)}`,
    `_Re-running 9-screen swarm to verify 0 regressions..._`,
  ].join('\n');

  return sendMessage(content, { event: 'autofix_applied', appliedCount, provider });
}

export async function sendAlookTestAlert() {
  if (!config.target) {
    throw new Error('Enter a channel ref (e.g. /myserver#0042/general) or click Find Channels first.');
  }
  const content = `**[Preflight Connected]** Autonomous 9-screen UI tester is now streaming bug & race-condition alerts to \`${config.target}\`.`;
  return sendMessage(content, { event: 'test_ping' });
}
