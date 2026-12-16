# firefly
Firefox Brain

Browser Desk is a Firefox desktop sidebar for inspecting and controlling tabs in a local or paired Firefox window. It works with Firefox 146 or later.

## Install in Firefox

1. In Firefox desktop (146 or later), open **https://nomsams.github.io/firefly/** and click **Install in Firefox**.
2. Click **Add** in the Firefox prompt.
3. Open the puzzle-piece menu in the toolbar and click **Browser Desk**. Click **Allow website access** to inspect pages, click controls, scroll, or take screenshots.

The add-on is signed by Mozilla, stays installed after Firefox restarts, and updates itself. If Firefox saves the file instead of asking, open `about:addons`, click the gear menu, choose **Install Add-on From File**, and select the downloaded `browser-desk.xpi`. You can also download it from [GitHub Releases](https://github.com/nomsams/firefly/releases).

### How GitHub publishes it

Nothing is built by hand. When a new version number reaches `main`, GitHub Actions runs the tests and Mozilla's linter, has Mozilla sign the add-on, checks the signed package against the committed source, and publishes a GitHub release. It then redeploys the install page and `updates.json`, which installed copies use to update.

To ship a change, raise `version` in both `package.json` and `extension/manifest.json` (they must match) and merge to `main`. A merge without a new version updates the checks only.

One-time setup for a fork or new repository:

1. Create an add-on developer account at [addons.mozilla.org](https://addons.mozilla.org/developers/) and generate API credentials at `/developers/addon/api/key/`.
2. Add them under **Settings → Secrets and variables → Actions** as `AMO_JWT_ISSUER` and `AMO_JWT_SECRET`.
3. Under **Settings → Pages**, set **Source** to **GitHub Actions**.
4. Keep the add-on ID in `extension/manifest.json` stable, and change `update_url` there to your own Pages address.

[Mozilla's self-distribution guide](https://extensionworkshop.com/documentation/publish/self-distribution/)

### Try an unreleased build

Open the latest **Firefox add-on** run for `main` in [GitHub Actions](https://github.com/nomsams/firefly/actions/workflows/firefox.yml?query=branch%3Amain), download **firefox-build**, and extract it. In Firefox, open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**, and select the inner `browser-desk-unsigned.zip`. Firefox removes temporary add-ons when it restarts.

## Local browser

Open the **Browser** section. From there you can open a URL or blank tab, switch tabs, and close them. Select **Allow website access** to inspect page text, click a visible control, scroll, or capture and save a screenshot. Inspection lists clickable controls in the main document and a bounded preview of its text.

In **Network**, select **Start recording**, then choose **Reload tab** or trigger a page action. Expand a request to see its method, status, duration, selected headers, and available text payloads. Recording keeps the latest 40 requests from one tab in memory. Payload previews are limited to roughly 4 KB each. Response previews cover text from page loads and Fetch/XHR. WebSocket frames, binary bodies, and some cached or service-worker responses are outside this version’s capture. Firefox restricts access to some built-in and privileged pages. Control clicks use page DOM events and may be rejected by sites that require native input.

## Remote browser

The **host** is the computer whose Firefox window you want to operate. The **controller** is the computer you use to operate it (usually the agent). Everything the two sides say is encrypted end to end with the one-time pairing code, so whatever carries it sees only ciphertext. You do not need an SSH tunnel, a VPN or a trusted network. Choose how the two sides connect under **Connection** (the agent takes the same choice as `method`):

| Connection | What it is | You need |
|---|---|---|
| **Direct, peer to peer** (default, `method: "p2p"`) | A WebRTC data channel straight between the two computers. A public, free ntfy topic only introduces them: it carries an offer and an answer that are sealed with the pairing code first. | Nothing to run or deploy. The agent needs one extra package (`npm install`, see below). |
| **Direct, introduced through my relay** (`method: "p2p"` with `relay`) | The same direct channel, but the introduction goes through your own relay instead of ntfy. | A relay address (below). |
| **Everything through my relay** (`method: "relay"`) | All traffic passes through a relay. Use this when the two networks block direct connections (some corporate networks and mobile carriers do). | A relay: a free Cloudflare Worker, a Tailscale address, or `node relay.mjs` somewhere both can reach. |

Both sides must pick the same method. The sidebar's **Copy connection details and code for the agent** button copies the method, the relay address (if any) and the pairing code in one go, ready to paste to the agent.

1. On the host, open **Connection → Share this Firefox window**, keep **Direct, peer to peer**, choose the windows to share (this window is ticked by default; private windows are never listed), and select **Start sharing**. Approve Firefox's permissions. Firefox shows a one-time pairing code.
2. Give the pairing code to the controller by a channel you trust, such as a message to yourself. For an agent, call `firefox_connect` with the session name and the code. In the sidebar of another Firefox, open **Connection → Connect to another Firefox**, keep the same method, enter the code and select **Connect**.
3. A direct connection is normally up within a few seconds. If it cannot be made (both sides behind strict NATs), both sides get the message "A direct connection could not be made": switch both to a relay method.
4. To stop sharing, select **End session** or close either sidebar. A session also ends when either side stops responding for 20 seconds, and a code that is not used within 10 minutes expires.

**The extra package.** Node does not include WebRTC, so the agent loads `node-datachannel` (prebuilt binaries for Windows, macOS and Linux) for direct connections. Run `npm install` once in the Browser Desk folder; if it is missing the agent says so and you can still use `method: "relay"`. Set `BROWSER_DESK_STUN` (comma-separated `stun:host:port` entries) to use your own STUN servers instead of Google's and Cloudflare's public ones.

### Running a relay yourself

With Node.js 22 or later, unpack `browser-desk-relay.zip` (or use this checkout) where both computers can reach it and run `node relay.mjs`. It listens on `http://127.0.0.1:8765` by default. To make it reachable from other computers, set the address it listens on, for example `BROWSER_DESK_HOST=0.0.0.0` (and `BROWSER_DESK_PORT`), and put it behind HTTPS if you can.

```powershell
$env:BROWSER_DESK_HOST = "0.0.0.0"; node relay.mjs
```

For two Firefox windows on one computer, the default is enough. With **Tailscale**, run the relay on one machine and use its Tailscale address (for example `http://100.64.0.1:8765`) as the relay address on both sides.

### How the connection is protected

- The pairing code is 256 bits of randomness that never goes through the relay. Both sides derive the mailbox name, a handshake key and a salt from it. The relay learns a mailbox name that cannot be turned back into the code.
- Each session runs an authenticated ECDH (P-256) handshake, so every session has fresh keys. A leaked code cannot decrypt a recorded session, and someone without the code cannot join, read, change or replay anything.
- Messages use AES-256-GCM with a counter, so tampering, duplicates and reordering are rejected, and a dropped message ends the session instead of being skipped.
- The code works for one controller. After the first one is confirmed, further attempts are ignored.
- With a **direct** connection the two computers learn each other's public IP address (that is how a direct path is found), and the STUN servers see that a connection is being set up. The introduction service sees a topic name derived from the code, when offers and answers are posted and from which IP address, but cannot read or alter them. If you do not want the other side to see your IP address, use a relay method, where each side only talks to the relay.
- The relay can still see that a session exists, when it is active, roughly how large messages are, and the IP addresses that connect. It can stop a session by dropping traffic, and anyone who can reach it can fill its small mailbox limits. Run it behind a firewall or on a private network when that matters.
- Anyone who has the pairing code while the session is open can control the shared window, so treat it like a password.

A controller can see and interact with HTTP(S) tabs in the shared window during the session. Use a separate Firefox window with tabs you intend to share. Screenshots, page text, and HTTP payloads can contain private information. The relay keeps messages in memory only until they are delivered. Browser Desk uses no telemetry; local mode uses no relay.

### A free relay on Cloudflare (no server, no VPN)

The two machines never connect to each other: each one only makes outbound HTTPS requests to the relay, and everything it carries is end-to-end encrypted with the pairing code. So the relay can live on a service you do not control. `worker/` is the same relay as `relay.mjs` for a Cloudflare Worker with a Durable Object, which runs on Cloudflare's free plan:

```powershell
cd worker
npx wrangler deploy
```

Log in to a free Cloudflare account when asked. Wrangler prints an address such as `https://browser-desk-relay.<you>.workers.dev`; opening it in a browser shows a one-line description. Then:

1. On the remote computer, install the add-on, open **Connection**, choose **Everything through my relay** (or **Direct, introduced through my relay**), paste that address, choose the windows and select **Share**. Firefox asks once for permission to reach that address. The sidebar remembers the choice, and **Copy connection details and code for the agent** copies the method, address and code for you.
2. Give them to the agent (`firefox_connect` with `method`, `relay` and `code`). The code works once.

Nothing on the remote computer is installed besides the add-on, no ports are opened, and the relay only ever stores small encrypted mailboxes for a few minutes. Cloudflare's free limits can change; a long-polling relay stays well inside them for one or two sessions, but check the Workers and Durable Objects limits if you share many browsers at once. The Worker has no cap on the number of sessions of its own, so keep the address to yourself. `npm test` runs the real encrypted client against it.

## Give an agent a Firefox task

Browser Desk includes a local Model Context Protocol (MCP) server for Codex CLI and Claude Code. The agent can open pages, read controls, click, enter ordinary form values, and take screenshots in each Firefox window you pair. Install Node.js 22 or later on the computer running the agent. Use the repository checkout or extract `browser-desk-relay.zip` there.

1. Register the server in your agent client. Replace the example path with the absolute path to the downloaded `agent.mjs`, then start a new agent session. [Codex MCP setup](https://developers.openai.com/codex/mcp) · [Claude Code MCP setup](https://code.claude.com/docs/en/mcp)

   ```powershell
   codex mcp add browser-desk -- node "C:/path/to/firefly/agent.mjs"
   claude mcp add --scope user --transport stdio browser-desk -- node "C:/path/to/firefly/agent.mjs"
   ```

2. Sign in to the website directly in the Firefox window you intend to share, then open **Browser Desk → Connection → Share this Firefox window**. Direct peer to peer needs no relay; run `npm install` in the Browser Desk folder once for it. Password and verification-code fields are handled in Firefox.
3. Give the agent the **one-time pairing code** and a name for that browser, such as `local` or `staging`. Ask it to use `firefox_connect`, passing the `method` and `relay` address the host used (direct peer to peer is the default and needs neither). Several hosts can share one relay; each has its own code.
4. Describe the task and name the browser to use for each step. For example, “In `staging` Firefox, open the Supabase project named Staging. Create an `events` table with a UUID primary key named `id` and a text column named `event_type`. Verify the table in the dashboard. Then show me the result in `local` Firefox.”

### Several browsers and routing rules

Pair as many Firefox windows as you like, each under its own name: regular Firefox and Firefox Nightly, a work profile, a staging machine. Install the add-on in each one, start sharing in each (they can use the same relay), and call `firefox_connect` once per browser with that browser's pairing code and a name such as `regular` or `nightly`. Each browser keeps its own signed-in accounts, cookies and saved logins.

To say which site belongs in which browser, copy `browser-desk.config.example.json` to `browser-desk.config.json` next to `agent.mjs` (or set `BROWSER_DESK_CONFIG` to another path) and edit it:

```json
{
  "mode": "enforce",
  "rules": [
    { "hosts": ["github.com"], "use": "nightly" },
    { "hosts": ["supabase.com", "mail.google.com", "cloudflare.com"], "use": "regular" }
  ],
  "accounts": [{ "site": "github.com", "browser": "nightly", "account": "your user name" }]
}
```

- A host such as `github.com` covers its subdomains; the most specific host wins, so `mail.google.com` can differ from `google.com`. Hosts are bare names: no `https://`, path or wildcard.
- `use` is the name you gave the browser when connecting. In `enforce` mode (the default) `tabs.create` and `tabs.navigate` to a site in the wrong browser are refused with a message naming the right one. `warn` mode only adds a warning.
- `firefox_route` tells the agent which browser a URL belongs in and whether it is connected. `firefox_sessions` lists the connected browsers, the rules and any notes. `tabs.list` and `page.inspect` mark a tab that is on a site belonging to another browser.
- The agent reads the file on every call, so edits apply immediately. A file that is missing means no rules; one that is broken is reported and blocks navigation until fixed.
- Redirects inside a browser (such as an OAuth sign-in that passes through another site) are not blocked: rules apply to the agent's own navigation.

**There is deliberately no place for passwords.** The file names sites, browsers and the plain name of the signed-in account, and any other field (`password`, `token` and so on) is rejected. The add-on also refuses to type into password fields. Sign in yourself in each Firefox, or use Firefox's own saved logins, and the agent keeps working in that signed-in browser. When a site needs a sign-in, the agent should stop and ask you.

### What the agent can do

- **Tabs:** list, open, navigate, switch, close, reload, go back and forward.
- **Many tabs and windows:** every action takes a tab id, so the agent can work in any tab of the shared windows without switching to it. Commands for different tabs run at the same time (up to 6); commands for one tab run in order. Clicks, key presses and typing report any tabs they opened as `newTabs`. A screenshot of a background tab briefly brings it forward and then restores the tab you were on.
- **Reading mode:** `page.read` returns the page's main content as compact text (headings, links, lists, tables and code; menus, footers, banners and hidden elements removed) plus an outline of its headings. It comes one page at a time (`maxChars`, default 12000): continue at `nextOffset`, or jump with `section` to a heading. This is much cheaper than sending HTML or a full control list.
- **Finding controls:** `page.find` ranks every control on the whole page against a description such as "save button" and returns a snapshot you can click straight away. `page.inspect` lists up to 200 visible controls (including open shadow DOM and same-origin frames), optionally filtered with `query`, and puts controls inside an open dialog first.
- **Screenshots:** `scale`, `quality`, a `region` of the visible page, or one inspected control (`index` + `snapshot`) keep images small.
- **Network and console:** opt-in. `network.read` filters by `urlContains` and `limit`; `console.start` / `console.read` / `console.stop` capture a tab's `console` output and errors from the moment capture starts (filter with `contains`, `onlyErrors`), and `clear` forgets what was returned. Both need the host to tick the HTTP and console box when sharing.
- **Batches:** `firefox_batch` runs up to 20 read and act steps in one round trip, in order, stopping at the first error (or continuing with `continueOnError`). Every step is checked, routing rules included, before any step runs. Screenshots come back as images.
- **Pointer:** `page.click`, `page.dblclick`, `page.rightclick` and `page.hover` scroll the control into view, move a visible blue cursor to it and send the full pointer and mouse event sequence a real mouse sends (over, enter, move, down, up, click). If another element covers the control, the agent gets an error naming it. `page.clickAt` clicks viewport coordinates for canvases and maps.
- **Keyboard:** `page.type` types into a field with key events (`clear` replaces the contents), `page.key` presses Enter, Tab, Escape, arrows, Home/End, PageUp/PageDown, Backspace/Delete or any character, with Ctrl/Shift/Alt/Meta. `page.fill` sets a whole field or select at once.
- **Drag, select and upload:** `page.drag` moves from a control or a point to another control or point (native drag and drop for draggable items, pointer events otherwise), `page.selectText` selects a control's text, `page.upload` attaches files to a file input. Clicks, keys and drags take `modifiers` such as `ctrl`.
- **Scroll and wait:** `page.scroll` by page or by pixels in any direction, `page.scrollTo` a control, `page.wait` for text to appear or disappear.

### Staying in control of what the agent touches

The host sidebar (Connection) shows and enforces all of this while a session is shared:

- **Site approvals.** By default the controller may only use sites you approve. The first command for a new site is refused with a note and the site appears in the sidebar with *Allow 1 hour*, *Allow 24 hours*, *Allow this session* and *Deny*; the agent tells you and retries once you have answered. Sites you list under "Always allowed sites" (comma separated, covers subdomains) never ask. Tabs on unapproved sites are hidden from `tabs.list`, and a pop-up opened on an unapproved site is reported without its address. Choose "Any website" to turn this off. Approved sites can be revoked at any time.
- **Tab scope.** Share every tab in the chosen windows, or only tabs the controller opens plus tabs you hand over with *Hand over active tab*.
- **Pause control** refuses every command until you resume, without ending the session.
- **Activity log.** The last 40 actions with the agent's own one-line `summary`. Typed text is never copied into the log, only its length.
- **File uploads** are off unless you tick the box, and even then the agent can only send files from folders you list under `"uploads"` in `browser-desk.config.json` (absolute paths; links that lead outside a folder are refused; at most 5 files and about 4 MB per upload):

  ```json
  { "uploads": ["C:\\Users\\you\\Documents\\for-agent"] }
  ```

**Not built, on purpose or because Firefox does not allow it:** running arbitrary JavaScript in a page, GIF recordings, answering `alert`/`confirm` dialogs, resizing the window, and storing credentials. The console capture hooks `console` methods in the page, so it sees messages logged after capture starts but not the browser's own errors.

Control indexes stay valid until the next inspect, a navigation or the control leaving the page. Events are generated by the page script, so Firefox marks them untrusted and a few sites ignore them. Sign-in, password and one-time-code fields stay off limits to typing; enter those yourself in Firefox. Browser shortcuts such as Ctrl+T are not available.

Give each pairing code to the agent or the Firefox controller sidebar that will use it. A code is consumed by its first connection. The agent can change a dashboard using the permissions of the signed-in Firefox session. Select **End session** in the host sidebar whenever you want to revoke access.

## GitHub builds and checksums

Push the source to GitHub. The hosted runner runs `npm test` and Mozilla's extension linter on pushes to `main` and pull requests. It builds the add-on and relay ZIPs, compares their contents with the checked-out Git commit, and verifies their SHA-256 hashes before uploading **firefox-build**. The artifact includes `BUILD-COMMIT`, `SOURCE-SHA256SUMS`, and `SHA256SUMS`. [GitHub Actions runs](https://github.com/nomsams/firefly/actions/workflows/firefox.yml)

To verify a download on Windows, run PowerShell in the folder containing the package and compare the hash with the matching line in `SHA256SUMS`. Use `browser-desk.xpi` in place of the ZIP name for a signed release.

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\browser-desk-unsigned.zip
Get-Content -LiteralPath .\SHA256SUMS
```

Signed releases publish `browser-desk.xpi`, `browser-desk-relay.zip` and `SHA256SUMS` to GitHub Releases. See [How GitHub publishes it](#how-github-publishes-it).
