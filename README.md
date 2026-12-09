# Better Playwright Extension

An unofficial fork of the [Playwright Extension](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm) for Chrome. It lets AI agents (Claude Code, Codex, Cursor and any other client of [Playwright MCP](https://github.com/microsoft/playwright-mcp)) **keep working in your Chrome tabs while you look at something else**: another tab, another program, or a minimized window.

It is a drop-in replacement: same extension id, same protocol, same `--extension` mode of Playwright MCP. Only a few things change, all of them about hidden tabs.

> Not affiliated with or endorsed by Microsoft. Playwright is a trademark of Microsoft Corporation.

## Why this exists

With the official extension, the agent controls tabs of your real Chrome, with your logins. That is great until you switch to another tab or to your editor. Then the agent hangs on the next click:

```
TimeoutError: Timeout 5000ms exceeded.
  - waiting for element to be visible, enabled and stable
```

Chrome stops painting a tab that you cannot see, to save battery. Before each click, Playwright waits for the page to paint a couple of frames to make sure the element is not moving ("stable"). In a hidden tab, those frames never come, so the click waits until it times out. The official extension has a `--background` mode that keeps the tab behind your work, but its own documentation warns: *"Chrome throttles timers and animation frames in background tabs."*

So you end up babysitting the browser: keep the agent's tab in front, don't touch the computer, wait.

This fork keeps the hidden tab usable, so you can work while the agent works.

### Results

The end-to-end test in [`test/e2e.mjs`](test/e2e.mjs) starts a real Chromium with the extension, connects `@playwright/mcp --extension --background`, puts the person in another tab (or minimizes the window) and asks the agent to work in its hidden tab:

| What the agent does in the hidden tab | Official 0.6.0 | This fork |
| --- | --- | --- |
| Click a button | fails (timeout after 5 s) | works (~0.6 s) |
| Click a link that opens a new tab | fails | works, and the new tab goes to the agent |
| Type text | works | works |
| Take a screenshot | works | works |
| Your tab stays in front | yes | yes |

Same results with the window minimized (`MINIMIZED=1`). Tested on Windows 11 with Chromium 159 and `@playwright/mcp` 0.0.86.

## How it works

Everything happens in the tabs that the agent controls, never in your other tabs. Each controlled tab gets three things through `chrome.debugger` (see [`src/backgroundTab.ts`](src/backgroundTab.ts)):

1. **Focus emulation** (`Emulation.setFocusEmulationEnabled`). Chrome treats the page as focused, so it receives the mouse and the keyboard even if it never showed up on the screen.
2. **A tiny screencast** (32×32 pixels, one frame out of 120, `Page.startScreencast`). While a tab is being captured, Chrome keeps producing frames for it. The frames are acknowledged and thrown away inside the extension. If the agent starts its own screencast (a video recording, for example), it gets its frames as usual, and the tiny one comes back when it stops.
3. **A `requestAnimationFrame` that keeps running while the page is hidden**, installed only in the isolated world that Playwright uses for its own scripts (`__playwright_utility_world_*`). The scripts of the site never see it. While the document is hidden, the frames come from a `MessageChannel`, which Chrome does not pause, at most one every 16 ms.

There is one more fix, for links and `window.open`. When a hidden page opens a new tab, Chrome reports **your** active tab as its opener, so the official extension does not give the new tab to the agent. This fork watches `Page.windowOpen` in the agent's pages and hands the new tab to the agent. In background mode, if Chrome brings that new tab to the front, the extension switches you back to the tab you were using.

Everything else (tab groups, the approval page, the token, which tabs each client can reach, which commands are refused) is the official extension, unchanged.

## Install

Chrome allows only one extension per id, and this fork uses the id of the official extension, so that Playwright MCP finds it.

1. **Remove the official Playwright Extension**, if you have it: `chrome://extensions` → Playwright Extension → Remove.
2. **Get the extension.** Download `better-playwright-extension.zip` from the [latest release](../../releases/latest) and unzip it into a folder that will stay where it is (Chrome loads it from there). Or build it yourself:
   ```bash
   git clone https://github.com/Arturvitormb/better-playwright-extension.git
   cd better-playwright-extension
   npm ci
   npm run build        # the extension goes to dist/
   ```
3. **Load it in Chrome.** Open `chrome://extensions`, turn on **Developer mode** (top right), click **Load unpacked** and choose the folder (the unzipped one, or `dist/`).
4. **Copy your token.** Click the extension icon. The page that opens shows `PLAYWRIGHT_MCP_EXTENSION_TOKEN=...`. With the token, the agent connects without asking you to approve each time.

Chrome remembers the extension, but after you update the files, click the reload button of the extension in `chrome://extensions`.

## Configure your agent

Run Playwright MCP with `--extension --background` and the token. The `--background` flag tells the extension not to bring the agent's tabs to the front. It needs Chrome 158 or later to also open the connection page in the background.

We recommend pinning the version of `@playwright/mcp` that was tested with this fork, instead of `@latest`, so that a change of protocol does not surprise you.

**Any client with a JSON configuration** (Claude Desktop, Cursor, Windsurf, VS Code and others):

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": ["@playwright/mcp@0.0.86", "--extension", "--background"],
      "env": {
        "PLAYWRIGHT_MCP_EXTENSION_TOKEN": "your-token-here"
      }
    }
  }
}
```

**Claude Code:**

```bash
claude mcp add playwright --scope user \
  --env PLAYWRIGHT_MCP_EXTENSION_TOKEN=your-token-here \
  -- npx @playwright/mcp@0.0.86 --extension --background
```

If you use the Playwright plugin of Claude Code, disable it (`/plugin`), so that the agent does not get two Playwright servers.

**Codex** (`~/.codex/config.toml`):

```toml
[mcp_servers.playwright]
command = "npx"
args = ["@playwright/mcp@0.0.86", "--extension", "--background"]
env = { PLAYWRIGHT_MCP_EXTENSION_TOKEN = "your-token-here" }
```

On Windows, some clients need `cmd /c npx ...` instead of `npx ...`.

All the other options of the official extension work the same way: `--session-name`, `--session-color`, `--no-tab-group`, `--profile-dir-name`. See the [documentation of the official extension](https://github.com/microsoft/playwright/blob/main/packages/extension/README.md).

## Good to know

- **Pages controlled by the agent believe they are focused.** For example, `document.hasFocus()` returns `true`, and some sites behave as if you were looking at them. Your other tabs are not touched.
- **Hidden agent tabs keep rendering**, which costs a little CPU while the agent is connected. When the agent disconnects, the debugger detaches and Chrome goes back to normal.
- **Chrome shows a bar saying that an extension is debugging the browser**, as with the official extension. That is how `chrome.debugger` works.
- **A minimized window is fine.** A window that is entirely outside every screen is not: Chrome stops drawing it completely, and screenshots wait forever. That does not happen with a real window that is covered by another program.
- **Updates do not come from the Chrome Web Store.** To update, download the new release (or `git pull && npm run build`) and reload the extension.

## Development

```bash
npm ci
npm test               # type check + unit tests (Node 23.6 or later)
npm run build          # builds the extension into dist/
npx playwright install chromium
npm run test:e2e       # end-to-end test with a real Chromium (MINIMIZED=1 for the minimized window)
node test/e2e.mjs <folder>   # the same test with another build, e.g. the official extension
```

The code is the official `packages/extension` of [microsoft/playwright](https://github.com/microsoft/playwright) at commit `28c4b2e` (extension 0.6.0). The first commit of this repository is that code without changes, so `git diff <first commit>` shows everything this fork changes. To follow a newer version of the official extension, copy its `packages/extension` over the files, keep the changes listed in [NOTICE](NOTICE), and run the tests.

## License

[Apache License 2.0](LICENSE), like Playwright. See [NOTICE](NOTICE) for the origin of the code and the list of changes.
