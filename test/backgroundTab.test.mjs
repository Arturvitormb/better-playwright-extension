// Tests of src/backgroundTab.ts. Node 23.6 or later runs the TypeScript file directly.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { BackgroundTab, HIDDEN_RAF_SCRIPT, KEEP_DRAWING_SCREENCAST } from '../src/backgroundTab.ts';

function fakeTab(results = {}) {
  const sent = [];
  const tab = new BackgroundTab(async (cdpSessionId, method, params) => {
    sent.push({ cdpSessionId, method, params });
    return results[method];
  });
  return { tab, sent };
}

test('on attach: focus emulation and a tiny screencast', async () => {
  const { tab, sent } = fakeTab();
  await tab.start();
  assert.deepEqual(sent.map(c => c.method), ['Emulation.setFocusEmulationEnabled', 'Page.startScreencast']);
  assert.deepEqual(sent[0].params, { enabled: true });
  assert.deepEqual(sent[1].params, KEEP_DRAWING_SCREENCAST);
});

test('the client cannot turn off the focus emulation of the tab', async () => {
  const { tab, sent } = fakeTab();
  await tab.sendCommand(undefined, 'Emulation.setFocusEmulationEnabled', { enabled: false });
  assert.deepEqual(sent[0].params, { enabled: true });
  // in a child session (an iframe of another site, for example) the command goes as it is
  await tab.sendCommand('filha', 'Emulation.setFocusEmulationEnabled', { enabled: false });
  assert.deepEqual(sent[1].params, { enabled: false });
});

test('the requestAnimationFrame replacement goes only into the isolated world of Playwright', async () => {
  const { tab, sent } = fakeTab({ 'Page.createIsolatedWorld': { executionContextId: 7 } });
  await tab.sendCommand(undefined, 'Page.addScriptToEvaluateOnNewDocument', { source: 'x()', worldName: '__playwright_utility_world_page@1' });
  assert.ok(sent[0].params.source.startsWith(HIDDEN_RAF_SCRIPT));
  assert.ok(sent[0].params.source.endsWith('\nx()'));

  await tab.sendCommand(undefined, 'Page.addScriptToEvaluateOnNewDocument', { source: 'of the site' });
  assert.equal(sent[1].params.source, 'of the site');

  await tab.sendCommand('s1', 'Page.createIsolatedWorld', { frameId: 'f', worldName: '__playwright_utility_world_page@1' });
  assert.equal(sent[3].method, 'Runtime.evaluate');
  assert.equal(sent[3].cdpSessionId, 's1');
  assert.deepEqual(sent[3].params, { expression: HIDDEN_RAF_SCRIPT, contextId: 7 });

  sent.length = 0;
  await tab.sendCommand(undefined, 'Page.createIsolatedWorld', { frameId: 'f', worldName: 'outro' });
  assert.deepEqual(sent.map(c => c.method), ['Page.createIsolatedWorld']);
});

test('frames of the tiny screencast do not reach the client; frames of its own screencast do', async () => {
  const { tab, sent } = fakeTab();
  await tab.start();
  sent.length = 0;
  assert.equal(tab.swallowEvent({ tabId: 1 }, 'Page.screencastFrame', { sessionId: 3 }), true);
  assert.deepEqual(sent[0], { cdpSessionId: undefined, method: 'Page.screencastFrameAck', params: { sessionId: 3 } });
  assert.equal(tab.swallowEvent({ tabId: 1 }, 'Page.loadEventFired', {}), false);

  // the client starts its own screencast (a video recording, for example): the frames are its own
  await tab.sendCommand(undefined, 'Page.startScreencast', { format: 'jpeg' });
  assert.equal(tab.swallowEvent({ tabId: 1 }, 'Page.screencastFrame', { sessionId: 4 }), false);

  // when it stops, the tiny screencast comes back
  sent.length = 0;
  await tab.sendCommand(undefined, 'Page.stopScreencast');
  assert.deepEqual(sent.map(c => c.method), ['Page.stopScreencast', 'Emulation.setFocusEmulationEnabled', 'Page.startScreencast']);
  assert.equal(tab.swallowEvent({ tabId: 1 }, 'Page.screencastFrame', { sessionId: 5 }), true);
});

test('detached, it sends nothing on its own', async () => {
  const { tab, sent } = fakeTab();
  await tab.start();
  tab.stop();
  sent.length = 0;
  await tab.sendCommand(undefined, 'Page.enable');
  assert.deepEqual(sent.map(c => c.method), ['Page.enable']);
});

test('requestAnimationFrame keeps running while the page is hidden', async () => {
  let nativeCalls = 0;
  const nativeCallbacks = [];
  const document = { visibilityState: 'hidden' };
  // keeps the channels to close them at the end (an open channel keeps the test running)
  const channels = [];
  const context = vm.createContext({
    document, setTimeout, clearTimeout, performance,
    MessageChannel: class { constructor() { const c = new MessageChannel(); channels.push(c); return c; } },
    requestAnimationFrame: cb => { nativeCalls++; nativeCallbacks.push(cb); return nativeCalls; },
    cancelAnimationFrame: () => {},
  });
  context.globalThis = context;
  vm.runInContext(HIDDEN_RAF_SCRIPT, context);

  const time = await new Promise(resolve => context.requestAnimationFrame(resolve));
  assert.equal(typeof time, 'number');
  assert.equal(nativeCalls, 0);

  // cancelled before the frame: it does not run
  let ran = false;
  const id = context.requestAnimationFrame(() => { ran = true; });
  context.cancelAnimationFrame(id);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(ran, false);

  // visible: the requestAnimationFrame of Chrome, and it runs the callback once
  document.visibilityState = 'visible';
  let calls = 0;
  context.requestAnimationFrame(t => { calls++; assert.equal(t, 123); });
  assert.equal(nativeCalls, 1);
  nativeCallbacks[0](123);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(calls, 1);

  // visible but Chrome draws no frame: the timer runs it
  const late = await new Promise(resolve => context.requestAnimationFrame(resolve));
  assert.equal(typeof late, 'number');
  assert.equal(nativeCalls, 2);

  // cancelled while visible: neither runs it
  ran = false;
  const visibleId = context.requestAnimationFrame(() => { ran = true; });
  context.cancelAnimationFrame(visibleId);
  nativeCallbacks[2](1);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(ran, false);
  for (const c of channels) c.port1.close();
});
