import { chromium } from 'playwright';
import WebSocket from 'ws';

const WS_URL = process.env.WS_URL || 'ws://127.0.0.1:3000/ws/worker';
const TARGET_URL = process.env.TARGET_URL || 'http://127.0.0.1:3000/demo-app';
const START_ID = Number(process.env.START_ID || 0);
const USER_COUNT = Number(process.env.USER_COUNT || 9);
const STREAM_LIMIT = Number(process.env.STREAM_LIMIT || 9);
const DURATION_MS = Number(process.env.DURATION_MS || 120000);

const PERSONAS = [
  { name: 'Mobile Shopper', viewport: { width: 390, height: 740 }, mobile: true, color: '#38bdf8', slow3g: false },
  { name: 'Chaos Clicker', viewport: { width: 640, height: 480 }, mobile: false, color: '#f43f5e', slow3g: false },
  { name: 'Form Fuzzer', viewport: { width: 640, height: 480 }, mobile: false, color: '#f59e0b', slow3g: false },
  { name: 'Slow 3G User', viewport: { width: 390, height: 740 }, mobile: true, color: '#a855f7', slow3g: true },
  { name: 'Checkout Tester', viewport: { width: 640, height: 480 }, mobile: false, color: '#10b981', slow3g: false },
  { name: 'Coupon Hunter', viewport: { width: 640, height: 480 }, mobile: false, color: '#ec4899', slow3g: false },
  { name: 'Search Spammer', viewport: { width: 640, height: 480 }, mobile: false, color: '#06b6d4', slow3g: false },
  { name: 'Mobile Reviewer', viewport: { width: 390, height: 740 }, mobile: true, color: '#eab308', slow3g: false },
  { name: 'Nav Explorer', viewport: { width: 640, height: 480 }, mobile: false, color: '#6366f1', slow3g: false },
];

const WORKFLOWS = [
  { id: 'browse', name: 'Browse & Inspect Flow', kind: 'browse', steps: 4 },
  { id: 'nav', name: 'Multi-Page Navigation', kind: 'nav', steps: 4 },
  { id: 'search_clean', name: 'Standard Search Flow', kind: 'search_clean', steps: 3 },
  { id: 'search_fuzz', name: 'Search Input Fuzzing', kind: 'search_fuzz', steps: 3 },
  { id: 'checkout_happy', name: 'Add to Cart & Inspect', kind: 'browse', steps: 4 },
  { id: 'checkout_edge', name: 'Empty / Invalid Checkout', kind: 'checkout_edge', steps: 4 },
  { id: 'coupon_test', name: 'Promo Code Stress Test', kind: 'coupon', steps: 4 },
  { id: 'scroll_read', name: 'Scroll & Deep Read', kind: 'scroll', steps: 4 },
  { id: 'form_fuzz', name: 'XSS / SQLi Form Probe', kind: 'fuzzer', steps: 4 },
  { id: 'reload_flow', name: 'State & Reload Check', kind: 'reload', steps: 4 },
];

const FUZZ_INPUTS = ["' OR 1=1 --", '<script>alert(1)</script>', 'FREE100', 'not-an-email'];
const CLEAN_INPUTS = ['keyboard', 'webcam', 'test@example.com', 'Great product!'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const barrierWaiters = new Map();

function connectWs() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'barrier_go') {
          const list = barrierWaiters.get(msg.barrierId) || [];
          barrierWaiters.delete(msg.barrierId);
          for (const fn of list) fn(msg);
        }
      } catch {}
    });
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

function waitForBarrier(ws, barrierId, expected, userId, personaName) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ fireAt: Date.now() }), 8000);
    if (!barrierWaiters.has(barrierId)) barrierWaiters.set(barrierId, []);
    barrierWaiters.get(barrierId).push((msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'barrier_ready', barrierId, expected, userId, persona: personaName }));
    }
  });
}

function getCursorOverlayScript() {
  return () => {
    const isMobile = __IS_MOBILE__;
    const color = __COLOR__;

    function ensureOverlay() {
      if (document.getElementById('__preflight_overlay')) return;
      const style = document.createElement('style');
      style.textContent = `
        #__preflight_cursor {
          position: fixed; left: -100px; top: -100px; z-index: 2147483647;
          pointer-events: none; transition: left 70ms linear, top 70ms linear, transform 90ms ease;
        }
        .__preflight_ripple {
          position: fixed; pointer-events: none; z-index: 2147483646;
          border-radius: 9999px; transform: translate(-50%, -50%) scale(0.3);
          border: 3px solid ${color}; background: ${color}33;
          width: 44px; height: 44px; opacity: 0.95;
          animation: __preflight_pop 480ms ease-out forwards;
        }
        @keyframes __preflight_pop {
          to { transform: translate(-50%, -50%) scale(1.6); opacity: 0; }
        }
      `;
      document.documentElement.appendChild(style);

      const root = document.createElement('div');
      root.id = '__preflight_overlay';
      const cursor = document.createElement('div');
      cursor.id = '__preflight_cursor';

      if (isMobile) {
        cursor.innerHTML = `<div style="width:28px;height:28px;margin-left:-14px;margin-top:-14px;border-radius:9999px;background:${color}55;border:2.5px solid ${color};box-shadow:0 0 10px ${color}88;"></div>`;
      } else {
        cursor.innerHTML = `<svg width="24" height="24" viewBox="0 0 24 24" style="filter:drop-shadow(0 2px 3px rgba(0,0,0,0.45))"><path d="M3 2L19 12.5L11.5 14L8.5 21L3 2Z" fill="${color}" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/></svg>`;
      }
      root.appendChild(cursor);
      document.documentElement.appendChild(root);
    }

    function spawnRipple(x, y) {
      ensureOverlay();
      const r = document.createElement('div');
      r.className = '__preflight_ripple';
      r.style.left = x + 'px';
      r.style.top = y + 'px';
      document.documentElement.appendChild(r);
      setTimeout(() => r.remove(), 500);
    }

    window.addEventListener('mousemove', (e) => {
      ensureOverlay();
      const c = document.getElementById('__preflight_cursor');
      if (c) { c.style.left = e.clientX + 'px'; c.style.top = e.clientY + 'px'; }
    }, true);

    window.addEventListener('mousedown', (e) => {
      ensureOverlay();
      const c = document.getElementById('__preflight_cursor');
      if (c) {
        c.style.left = e.clientX + 'px';
        c.style.top = e.clientY + 'px';
        c.style.transform = 'scale(0.82)';
        setTimeout(() => { c.style.transform = 'scale(1)'; }, 120);
      }
      spawnRipple(e.clientX, e.clientY);
    }, true);

    window.addEventListener('DOMContentLoaded', ensureOverlay);
  };
}

async function smoothClick(page, locator) {
  await locator.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
  const box = await locator.boundingBox().catch(() => null);
  if (!box) {
    await locator.click({ timeout: 1500 }).catch(() => {});
    return;
  }
  const tx = box.x + box.width * (0.3 + Math.random() * 0.4);
  const ty = box.y + box.height * (0.3 + Math.random() * 0.4);
  await page.mouse.move(tx, ty, { steps: 9 }).catch(() => {});
  await sleep(75);
  await page.mouse.click(tx, ty).catch(() => {});
}

async function smoothType(page, locator, text) {
  await smoothClick(page, locator);
  await locator.fill('').catch(() => {});
  await page.keyboard.type(text, { delay: 26 }).catch(() => {});
}

async function smoothScroll(page, deltaY) {
  for (let i = 0; i < 4; i++) {
    await page.mouse.wheel(0, deltaY / 4).catch(() => {});
    await sleep(50);
  }
}

async function captureFailureScreenshot(page) {
  try {
    const buf = await page.screenshot({ type: 'jpeg', quality: 60 });
    return buf.toString('base64');
  } catch {
    return null;
  }
}

async function runLayoutAndA11yProbe(page, isMobile) {
  try {
    return await page.evaluate((mobile) => {
      const issues = [];
      if (mobile && document.documentElement.scrollWidth > document.documentElement.clientWidth + 12) {
        issues.push({
          category: 'overflow',
          error: `Mobile horizontal overflow (${document.documentElement.scrollWidth}px > ${document.documentElement.clientWidth}px)`,
        });
      }
      const imgsNoAlt = [...document.querySelectorAll('img:not([alt])')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 12 && r.height > 12;
      }).length;
      if (imgsNoAlt > 0) {
        issues.push({ category: 'a11y', error: `Accessibility: ${imgsNoAlt} visible image(s) missing alt attribute` });
      }
      return issues;
    }, isMobile);
  } catch {
    return [];
  }
}

async function executeWorkflowStep(page, wf, stepIdx, persona, send, steps) {
  const navBtns = await page.locator('nav button:visible, nav a:visible, [data-nav]:visible').all();
  const safeBtns = await page.locator('main button:visible:not(#checkoutBtn):not(#mysteryBtn), a:visible').all();
  const allBtns = await page.locator('button:visible, a:visible').all();
  const inputs = await page.locator('input:visible, textarea:visible').all();
  const verb = persona.mobile ? 'Tapped' : 'Clicked';

  const logStep = (text) => {
    steps.push(text);
    send({ type: 'action', text });
  };

  if (wf.kind === 'scroll') {
    const dir = stepIdx % 2 === 0 ? 280 : -200;
    await smoothScroll(page, dir);
    logStep(`${dir > 0 ? 'Scrolled down' : 'Scrolled up'} (${stepIdx + 1}/${wf.steps})`);
    if (navBtns.length && stepIdx === wf.steps - 1) {
      const btn = pick(navBtns);
      const lbl = ((await btn.innerText().catch(() => '')) || 'tab').trim().slice(0, 20);
      await smoothClick(page, btn);
      logStep(`${verb} "${lbl}"`);
    }
    return;
  }

  if (wf.kind === 'nav' && navBtns.length) {
    const btn = navBtns[stepIdx % navBtns.length];
    const lbl = ((await btn.innerText().catch(() => '')) || 'nav').trim().slice(0, 20);
    await smoothClick(page, btn);
    logStep(`Switched view → ${lbl}`);
    return;
  }

  if (wf.kind === 'reload' && stepIdx === 2) {
    await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    logStep('Reloaded page & verified state');
    return;
  }

  if ((wf.kind === 'search_clean' || wf.kind === 'search_fuzz') && inputs.length && stepIdx === 0) {
    const el = inputs[0];
    const val = wf.kind === 'search_clean' ? pick(CLEAN_INPUTS) : pick(FUZZ_INPUTS);
    await smoothType(page, el, val);
    logStep(`Typed "${val}" into search`);
    const goBtn = page.locator('#searchBtn:visible, button[type="submit"]:visible').first();
    if (await goBtn.count()) {
      await smoothClick(page, goBtn);
      logStep('Submitted search');
    }
    return;
  }

  if ((wf.kind === 'fuzzer' || wf.kind === 'coupon') && inputs.length) {
    const el = pick(inputs);
    const val = wf.kind === 'coupon' ? 'FREE100' : pick(FUZZ_INPUTS);
    await smoothType(page, el, val);
    logStep(`Entered "${val.slice(0, 22)}"`);
    if (allBtns.length) {
      const btn = pick(allBtns);
      const lbl = ((await btn.innerText().catch(() => '')) || 'Submit').trim().slice(0, 20);
      await smoothClick(page, btn);
      logStep(`${verb} "${lbl}"`);
    }
    return;
  }

  if (wf.kind === 'checkout_edge') {
    const cartNav = page.locator('[data-nav="checkout"]:visible').first();
    if (stepIdx === 0 && (await cartNav.count())) {
      await smoothClick(page, cartNav);
      logStep('Opened Cart & Checkout');
      return;
    }
    const checkoutBtn = page.locator('#checkoutBtn:visible').first();
    if (await checkoutBtn.count()) {
      await smoothClick(page, checkoutBtn);
      logStep(`${verb} "Complete Purchase"`);
      return;
    }
  }

  const pool = wf.kind === 'browse' && safeBtns.length ? safeBtns : allBtns;
  if (pool.length) {
    const btn = pick(pool);
    const lbl = ((await btn.innerText().catch(() => '')) || 'button').trim().slice(0, 22);
    await smoothClick(page, btn);
    logStep(`${verb} "${lbl}"`);
  } else {
    await smoothScroll(page, 220);
    logStep('Browsed page');
  }
}

async function runUser(browser, ws, userId) {
  const persona = PERSONAS[userId % PERSONAS.length];
  const label = userId < 9 ? persona.name : `${persona.name} #${userId + 1}`;
  const shouldStream = userId < STREAM_LIMIT;

  const send = (payload) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ userId, persona: label, ...payload }));
    }
  };

  const context = await browser.newContext({
    viewport: persona.viewport,
    isMobile: persona.mobile,
    hasTouch: persona.mobile,
  });

  if (shouldStream) {
    const fnStr = getCursorOverlayScript()
      .toString()
      .replace('__IS_MOBILE__', String(persona.mobile))
      .replace('__COLOR__', JSON.stringify(persona.color));
    await context.addInitScript(`(${fnStr})()`);
  }

  const page = await context.newPage();

  let currentWorkflowBugs = [];
  const recordBug = (category, errorText) => {
    if (!currentWorkflowBugs.some((b) => b.error === errorText)) {
      currentWorkflowBugs.push({ category, error: errorText });
    }
  };

  page.on('pageerror', (err) => recordBug('crash', err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') recordBug('console', msg.text());
  });
  page.on('response', (res) => {
    if (res.status() >= 400) {
      try {
        const p = new URL(res.url()).pathname;
        if (p === '/favicon.ico') return;
        if (p === '/api/demo-race-checkout' && res.status() === 409) return;
        recordBug('http', `HTTP ${res.status()} ${res.request().method()} ${p}`);
      } catch {
        recordBug('http', `HTTP ${res.status()}`);
      }
    }
  });

  const cdp = await context.newCDPSession(page);
  if (persona.slow3g) {
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 260,
      downloadThroughput: (600 * 1024) / 8,
      uploadThroughput: (600 * 1024) / 8,
    });
  }

  if (shouldStream) {
    let lastFrameAt = 0;
    cdp.on('Page.screencastFrame', async ({ data, sessionId }) => {
      try { await cdp.send('Page.screencastFrameAck', { sessionId }); } catch {}
      const now = Date.now();
      if (now - lastFrameAt >= 85) {
        lastFrameAt = now;
        send({ type: 'frame', data });
      }
    });
    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 45,
      maxWidth: 640,
      maxHeight: 480,
      everyNthFrame: 1,
    });
  }

  send({ type: 'status', active: true });

  const deadline = Date.now() + DURATION_MS;
  let wfOffset = userId;
  let runNumber = 0;
  let probedLayoutOnce = false;

  async function runSyncCheckoutRace(roundIdx) {
    const barrierId = `checkout-race-${roundIdx}`;
    const steps = [];
    send({ type: 'workflow_start', workflowName: 'Sync Checkout Race', runNumber });
    send({ type: 'action', text: 'Staging simultaneous checkout…' });

    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
    steps.push(`Opened ${TARGET_URL}`);
    const addBtn = page.locator('.add-cart:visible').first();
    const cartNav = page.locator('[data-nav="checkout"]:visible').first();
    if (!(await addBtn.count()) || !(await cartNav.count())) return false;

    await smoothClick(page, addBtn);
    steps.push('Added last item in stock to cart');
    send({ type: 'action', text: 'Added last item in stock' });
    await sleep(200);

    await smoothClick(page, cartNav);
    steps.push('Navigated to Cart & Checkout');
    send({ type: 'action', text: 'Opened Cart & Checkout' });
    await sleep(200);

    const emailEl = page.locator('#emailInput:visible').first();
    if (await emailEl.count()) {
      await smoothType(page, emailEl, `user${userId}@preflight.dev`);
      steps.push(`Entered email user${userId}@preflight.dev`);
    }

    const checkoutBtn = page.locator('#checkoutBtn:visible').first();
    await checkoutBtn.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
    const box = await checkoutBtn.boundingBox().catch(() => null);
    if (box) {
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 10 }).catch(() => {});
    }
    send({ type: 'action', text: 'Waiting at Sync Barrier…' });

    const go = await waitForBarrier(ws, barrierId, 2, userId, label);
    const delay = Math.max(0, (go.fireAt || Date.now()) - Date.now());
    if (delay > 0) await sleep(delay);

    steps.push('Clicked Complete Purchase simultaneously at sync barrier');
    send({ type: 'action', text: 'Clicking Checkout simultaneously!' });
    const respPromise = page.waitForResponse((r) => r.url().includes('/api/demo-race-checkout'), { timeout: 4000 }).catch(() => null);
    if (box) {
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
    } else {
      await checkoutBtn.click({ timeout: 1500 }).catch(() => {});
    }

    const resp = await respPromise;
    let status = resp ? resp.status() : 0;
    let remainingStock = null;
    if (resp) {
      try {
        const j = await resp.json();
        if (typeof j.remainingStock === 'number') remainingStock = j.remainingStock;
      } catch {}
    }

    await sleep(180);
    const screenshot = remainingStock !== null && remainingStock < 0 ? await captureFailureScreenshot(page) : null;

    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'barrier_result',
        barrierId,
        userId,
        persona: label,
        status,
        remainingStock,
        steps,
        screenshot,
      }));
    }
    await sleep(1500);
    return true;
  }

  try {
    while (Date.now() < deadline && ws.readyState === WebSocket.OPEN) {
      runNumber++;

      if ((userId === 0 || userId === 4) && (runNumber === 1 || runNumber === 4)) {
        const ranRace = await runSyncCheckoutRace(runNumber);
        if (ranRace) continue;
      }

      const wf = WORKFLOWS[wfOffset % WORKFLOWS.length];
      wfOffset++;
      currentWorkflowBugs = [];
      const steps = [];

      send({ type: 'workflow_start', workflowName: wf.name, runNumber });
      send({ type: 'action', text: `Starting: ${wf.name}` });

      const t0 = performance.now();
      await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
      const loadMs = Math.round(performance.now() - t0);
      steps.push(`Opened ${TARGET_URL} (${loadMs}ms)`);
      await page.mouse.move(persona.viewport.width / 2, 110, { steps: 4 }).catch(() => {});

      // One-time gentle mobile overflow / a11y audit on external apps
      if (!probedLayoutOnce && !TARGET_URL.includes('/demo-app')) {
        probedLayoutOnce = true;
        const auditIssues = await runLayoutAndA11yProbe(page, persona.mobile);
        for (const ai of auditIssues) recordBug(ai.category, ai.error);
      }

      for (let step = 0; step < wf.steps; step++) {
        if (Date.now() >= deadline || ws.readyState !== WebSocket.OPEN) break;
        await executeWorkflowStep(page, wf, step, persona, send, steps);
        await sleep(400 + Math.random() * 360);
        if (currentWorkflowBugs.length > 0) break;
      }

      if (currentWorkflowBugs.length > 0) {
        const primary = currentWorkflowBugs[0];
        const screenshot = await captureFailureScreenshot(page);
        send({
          type: 'workflow_end',
          workflowName: wf.name,
          passed: false,
          category: primary.category,
          error: primary.error,
          steps,
          screenshot,
          loadMs,
          pageUrl: page.url(),
        });
      } else {
        send({
          type: 'workflow_end',
          workflowName: wf.name,
          passed: true,
          loadMs,
        });
      }

      await sleep(1050);
    }
  } catch (err) {
    send({
      type: 'workflow_end',
      workflowName: 'Session',
      passed: false,
      category: 'crash',
      error: err.message.slice(0, 140),
      steps: ['Session runtime error'],
    });
  } finally {
    send({ type: 'status', active: false });
    await context.close().catch(() => {});
  }
}

async function main() {
  const ws = await connectWs();
  const browser = await chromium.launch({ headless: true });

  const tasks = [];
  for (let i = 0; i < USER_COUNT; i++) {
    tasks.push(runUser(browser, ws, START_ID + i));
    await sleep(140);
  }

  await Promise.allSettled(tasks);
  await browser.close();
  ws.close();
}

main().catch((err) => {
  console.error('[worker error]', err);
  process.exit(1);
});
