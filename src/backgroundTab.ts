/**
 * Better Playwright Extension: keeps a tab that the agent controls usable while it is hidden.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/*
 * Chrome stops painting a tab that is not visible: another tab is in front, the window is
 * minimized or covered. Playwright waits for the page to paint before each click ("element is
 * stable") and the mouse of a tab that never showed up on screen goes nowhere, so the agent hangs
 * while the person works in another tab. Three things keep the tab usable:
 *
 *  1. Focus emulation: Chrome treats the page as focused, so it receives the mouse and the keyboard.
 *  2. A tiny screencast (32x32, one frame out of 120): Chrome keeps producing frames, so screenshots
 *     and waits for the next paint go on. Its frames are acknowledged here and never reach the client.
 *  3. A replacement of requestAnimationFrame, only inside the isolated world of Playwright (never in
 *     the world of the site): while the document is hidden, the frames come from a MessageChannel,
 *     which Chrome does not pause.
 */

export const KEEP_DRAWING_SCREENCAST = { format: 'jpeg', quality: 1, maxWidth: 32, maxHeight: 32, everyNthFrame: 120 };

const PLAYWRIGHT_UTILITY_WORLD = /^__playwright_utility_world_/;

export const HIDDEN_RAF_SCRIPT = `(() => {
  const g = globalThis;
  if (g.__betterPlaywrightRaf || typeof g.requestAnimationFrame !== 'function') return;
  g.__betterPlaywrightRaf = true;
  const nativeRaf = g.requestAnimationFrame.bind(g);
  const nativeCaf = g.cancelAnimationFrame.bind(g);
  const now = () => g.performance.now();
  const pending = new Map();
  let lastId = 1e9;
  let running = false;
  let frameTime = 0;
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    running = false;
    if (!pending.size) return;
    const t = now();
    if (t - frameTime < 16) { running = true; channel.port2.postMessage(0); return; }
    frameTime = t;
    const callbacks = [...pending.values()];
    pending.clear();
    for (const cb of callbacks) { try { cb(t); } catch (e) { setTimeout(() => { throw e; }); } }
  };
  // A page can say it is visible and still get no frames (a tab behind the screencast on Linux, for one):
  // the frame of Chrome races a timer, and the first one wins.
  const racing = new Map();
  const finish = (id, t) => {
    const entry = racing.get(id);
    if (!entry) return;
    racing.delete(id);
    nativeCaf(entry.native);
    clearTimeout(entry.timer);
    try { entry.cb(t); } catch (e) { setTimeout(() => { throw e; }); }
  };
  g.requestAnimationFrame = cb => {
    const id = ++lastId;
    if (g.document && g.document.visibilityState !== 'hidden') {
      racing.set(id, { cb, native: nativeRaf(t => finish(id, t)), timer: setTimeout(() => finish(id, now()), 100) });
      return id;
    }
    pending.set(id, cb);
    if (!running) { running = true; channel.port2.postMessage(0); }
    return id;
  };
  g.cancelAnimationFrame = id => {
    const entry = racing.get(id);
    if (entry) { racing.delete(id); nativeCaf(entry.native); clearTimeout(entry.timer); }
    else if (id > 1e9) pending.delete(id);
    else nativeCaf(id);
  };
})();`;

type Params = { [key: string]: unknown } | undefined;
type Send = (cdpSessionId: string | undefined, method: string, params?: Params) => Promise<any>;

export function isPlaywrightUtilityWorld(params: Params): boolean {
  return PLAYWRIGHT_UTILITY_WORLD.test(String(params?.worldName ?? ''));
}

export class BackgroundTab {
  private _send: Send;
  private _clientScreencast = false;
  private _active = false;

  constructor(send: Send) {
    this._send = send;
  }

  // Called when the debugger attaches.
  async start(): Promise<void> {
    this._active = true;
    this._clientScreencast = false;
    await this._keepDrawing();
  }

  stop(): void {
    this._active = false;
  }

  // Sends a command of the client with the changes above.
  async sendCommand(cdpSessionId: string | undefined, method: string, params?: Params): Promise<unknown> {
    const root = !cdpSessionId;
    if (root && method === 'Emulation.setFocusEmulationEnabled')
      params = { ...params, enabled: true };
    if (root && method === 'Page.startScreencast')
      this._clientScreencast = true;
    const utilityWorld = isPlaywrightUtilityWorld(params);
    if (utilityWorld && method === 'Page.addScriptToEvaluateOnNewDocument')
      params = { ...params, source: `${HIDDEN_RAF_SCRIPT}\n${String(params?.source ?? '')}` };

    const result = await this._send(cdpSessionId, method, params);

    if (utilityWorld && method === 'Page.createIsolatedWorld' && result?.executionContextId)
      await this._send(cdpSessionId, 'Runtime.evaluate', { expression: HIDDEN_RAF_SCRIPT, contextId: result.executionContextId }).catch(() => {});
    if (root && method === 'Page.stopScreencast') {
      this._clientScreencast = false;
      await this._keepDrawing();
    }
    if (root && method === 'Page.enable')
      await this._keepDrawing();
    return result;
  }

  // Returns true for the frames of the tiny screencast, which are acknowledged here and not forwarded.
  swallowEvent(source: chrome.debugger.DebuggerSession, method: string, params?: object): boolean {
    if (method !== 'Page.screencastFrame' || source.sessionId || this._clientScreencast)
      return false;
    const sessionId = (params as { sessionId?: number } | undefined)?.sessionId;
    this._send(undefined, 'Page.screencastFrameAck', { sessionId }).catch(() => {});
    return true;
  }

  private async _keepDrawing(): Promise<void> {
    if (!this._active)
      return;
    await this._send(undefined, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    if (!this._clientScreencast)
      await this._send(undefined, 'Page.startScreencast', KEEP_DRAWING_SCREENCAST).catch(() => {});
  }
}
