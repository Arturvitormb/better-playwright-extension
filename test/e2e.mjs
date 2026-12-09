// End-to-end test: a real Chromium with the extension, @playwright/mcp in --extension --background mode,
// and the person in another tab. The agent must click, type and take screenshots in its hidden tab.
//
//   npm run build && npm run test:e2e              (this extension, from dist/)
//   node test/e2e.mjs <folder of another build>    (for example, the official extension, to compare)
//
// Two scenarios:
//   default       the person works in another tab of the same window (the window opens outside the
//                 visible screen, and Chrome is told to treat it as visible)
//   MINIMIZED=1   the person minimizes the window (the window shows up on the screen for a moment)
//
// Needs Chromium from Playwright (npx playwright install chromium) and Node 22 or later.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');

const OFFICIAL_ID = 'mmlmfjhmonkocbjadbfplnigmagldckm';
const root = path.resolve(import.meta.dirname, '..');
const extensionDir = path.resolve(process.argv[2] || path.join(root, 'dist'));
const executable = chromium.executablePath();
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bpe-e2e-'));
const TOKEN = 'e2e-token-' + Math.random().toString(36).slice(2);
const debugPort = 9300 + Math.floor(Math.random() * 500);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Page of the agent: the button reacts only after an animation frame, like many real sites.
const AGENT_PAGE = `<!doctype html><title>Agent</title>
<button id=b onclick="requestAnimationFrame(() => document.getElementById('r').textContent = 'clicked')">Click me</button>
<input id=i aria-label=field><p id=r>nothing</p>
<a href=/popup target=_blank>Open popup</a>`;
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  if (req.url === '/agent') res.end(AGENT_PAGE);
  else if (req.url === '/popup') res.end('<!doctype html><title>Popup</title><p>Opened by the agent</p>');
  else res.end('<!doctype html><title>Person</title><p>Tab of the person</p>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browserProcess = spawn(executable, [
  `--user-data-dir=${userDataDir}`,
  `--load-extension=${extensionDir}`,
  `--disable-extensions-except=${extensionDir}`,
  '--disable-features=DisableLoadExtensionCommandLineSwitch',
  `--remote-debugging-port=${debugPort}`,
  '--no-first-run', '--no-default-browser-check',
  ...(process.env.MINIMIZED === '1' ? ['--window-position=100,100'] : ['--window-position=-3000,0']), '--window-size=900,700',
  // Chrome stops drawing a window outside every screen, which does not happen to a real window: this flag
  // makes it treat the window as visible. The person is in another tab, so the tab of the agent is hidden.
  ...(process.env.MINIMIZED === '1' ? [] : ['--disable-backgrounding-occluded-windows']),
  `${base}/person`,
], { stdio: ['ignore', 'ignore', 'pipe'] });
let browserOutput = '';
browserProcess.stderr.on('data', chunk => { browserOutput = (browserOutput + chunk).slice(-3000); });
let browserExit;
browserProcess.on('exit', code => { browserExit = code; });

/* Minimal client of the Chrome DevTools Protocol: the test looks at the browser as the person sees it. */
async function connectBrowser() {
  let wsUrl;
  for (let i = 0; i < 150 && !wsUrl && browserExit === undefined; i++) {
    wsUrl = await fetch(`http://127.0.0.1:${debugPort}/json/version`).then(r => r.json()).then(j => j.webSocketDebuggerUrl).catch(() => undefined);
    if (!wsUrl) await sleep(200);
  }
  if (!wsUrl) throw new Error(`Chromium did not start (exit code ${browserExit}):\n${browserOutput}`);
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let lastId = 0;
  const pending = new Map();
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    const callbacks = pending.get(message.id);
    if (!callbacks) return;
    pending.delete(message.id);
    if (message.error) callbacks.reject(new Error(message.error.message)); else callbacks.resolve(message.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++lastId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const targets = async () => (await send('Target.getTargets')).targetInfos;
  // evaluates an expression in the page whose address ends with the suffix
  const evaluate = (urlSuffix, expression) => evaluateIn(t => t.type === 'page' && t.url.endsWith(urlSuffix), expression);
  const evaluateIn = async (predicate, expression) => {
    const target = (await targets()).find(predicate);
    if (!target) return undefined;
    const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    try {
      const { result } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      return result.value;
    } finally {
      await send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  };
  return { send, targets, evaluate, evaluateIn, close: () => ws.close() };
}

let mcp;
let browser;
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'ok    ' : 'FAILED'} ${name}${detail ? ` (${detail})` : ''}`);
}

try {
  browser = await connectBrowser();
  let extensionId;
  for (let i = 0; i < 50 && !extensionId; i++) {
    const worker = (await browser.targets()).find(t => t.url.startsWith('chrome-extension://') && t.url.endsWith('/lib/background.mjs'));
    extensionId = worker && new URL(worker.url).host;
    if (!extensionId) await sleep(200);
  }
  check('extension loaded with the id of the official one', extensionId === OFFICIAL_ID, extensionId);

  // the token that lets the client connect without the approval page
  const { targetId: manageId } = await browser.send('Target.createTarget', { url: `chrome-extension://${extensionId}/manage.html`, background: true });
  for (let i = 0; i < 50; i++) {
    const done = await browser.evaluate('/manage.html', `localStorage.setItem('auth-token', ${JSON.stringify(TOKEN)}), localStorage.getItem('auth-token')`).catch(() => undefined);
    if (done === TOKEN) break;
    await sleep(100);
  }
  await browser.send('Target.closeTarget', { targetId: manageId });
  const person = (await browser.targets()).find(t => t.type === 'page' && t.url.endsWith('/person'));
  await browser.send('Target.activateTarget', { targetId: person.targetId });

  // the MCP server, as an agent would start it
  const cli = path.join(path.dirname(require.resolve('@playwright/mcp/package.json')), 'cli.js');
  mcp = spawn(process.execPath, [cli, '--extension', '--background', '--executable-path', executable, '--user-data-dir', userDataDir], {
    env: { ...process.env, PLAYWRIGHT_MCP_EXTENSION_TOKEN: TOKEN },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let buffer = '';
  let lastId = 0;
  const pending = new Map();
  mcp.stdout.on('data', data => {
    buffer += data;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
  });
  const call = (method, params, timeoutMs = 30000) => new Promise((resolve, reject) => {
    const id = ++lastId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${params?.name || method}: no answer in ${timeoutMs / 1000}s`)); }, timeoutMs);
    pending.set(id, message => { clearTimeout(timer); resolve(message); });
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const tool = async (name, args, timeoutMs) => {
    const started = Date.now();
    const answer = await call('tools/call', { name, arguments: args }, timeoutMs).catch(error => ({ error }));
    const content = answer.result?.content || [];
    const text = answer.error ? String(answer.error.message || answer.error) : content.map(c => c.text || '').join('\n');
    return { text, content, failed: !!(answer.error || answer.result?.isError), ms: Date.now() - started };
  };
  await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const navigation = await tool('browser_navigate', { url: `${base}/agent` }, 60000);
  check('agent opened its page', !navigation.failed && await browser.evaluate('/agent', 'document.title') === 'Agent', navigation.failed ? navigation.text.slice(0, 200) : `${navigation.ms} ms`);

  // The person goes back to their tab (older Chrome versions open the first tab of the agent in front).
  const personTab = (await browser.targets()).find(t => t.type === 'page' && t.url.endsWith('/person'));
  await browser.send('Target.activateTarget', { targetId: personTab.targetId });
  if (process.env.MINIMIZED === '1') {
    // the person minimizes the window of Chrome
    const { windowId } = await browser.send('Browser.getWindowForTarget', { targetId: personTab.targetId });
    await browser.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
  }
  await sleep(500);
  const activeTab = async () => browser.evaluateIn(t => t.url.endsWith('/lib/background.mjs'), `chrome.tabs.query({ active: true }).then(tabs => tabs.map(t => t.url || t.pendingUrl).join(' '))`);
  const active = await activeTab();
  check('the tab of the person stays in front', /\/person$/.test(active), `active: ${active}`);

  const snapshot = await tool('browser_snapshot', {});
  const buttonRef = (snapshot.text.match(/button "Click me" \[ref=([^\]]+)\]/) || [])[1];
  const fieldRef = (snapshot.text.match(/textbox "field" \[ref=([^\]]+)\]/) || [])[1];

  const click = await tool('browser_click', { element: 'Click me button', target: buttonRef, ref: buttonRef }, 20000);
  const clicked = await browser.evaluate('/agent', `document.getElementById('r').textContent`);
  check('click in the hidden tab', !click.failed && clicked === 'clicked', `${click.ms} ms${click.failed ? `: ${click.text.slice(0, 2000)}` : ''}`);

  const typing = await tool('browser_type', { element: 'field', target: fieldRef, ref: fieldRef, text: 'hello' }, 20000);
  const typed = await browser.evaluate('/agent', `document.getElementById('i').value`);
  check('typing in the hidden tab', !typing.failed && typed === 'hello', `${typing.ms} ms${typing.failed ? `: ${typing.text.slice(0, 160)}` : ''}`);

  const shot = await tool('browser_take_screenshot', { type: 'png' }, 20000);
  check('screenshot of the hidden tab', !shot.failed && shot.content.some(c => c.type === 'image'), `${shot.ms} ms${shot.failed ? `: ${shot.text.replace(/\s+/g, ' ').slice(0, 400)}` : ''}`);

  const snapshot2 = await tool('browser_snapshot', {});
  const linkRef = (snapshot2.text.match(/link "Open popup" \[ref=([^\]]+)\]/) || [])[1];
  const popup = await tool('browser_click', { element: 'Open popup link', target: linkRef, ref: linkRef }, 20000);
  await sleep(1000);
  const tabs = await tool('browser_tabs', { action: 'list' }, 20000);
  check('a tab opened by a link of the agent goes to the agent', !popup.failed && /\/popup/.test(tabs.text), popup.failed ? popup.text.slice(0, 160) : tabs.text.replace(/\s+/g, ' ').slice(0, 160));

  check('the person is still in their tab at the end', /\/person$/.test(await activeTab()));
} catch (error) {
  check('test ran to the end', false, error.message);
} finally {
  mcp?.kill();
  browser?.close();
  browserProcess.kill();
  server.close();
}

const failed = results.filter(r => !r.ok).length;
console.log(failed ? `\n${failed} check(s) failed` : '\nall good');
await sleep(1500);
fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5 });
process.exit(failed ? 1 : 0);
