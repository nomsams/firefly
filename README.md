# firefly
Firefox Brain

Browser Desk is a Firefox desktop sidebar for inspecting and controlling tabs in a local or paired Firefox window. It works with Firefox 146 or later.

## Install in Firefox

### Try it now

1. Download the source ZIP and extract it. [Download the current source](https://github.com/nomsams/firefly/archive/refs/heads/main.zip)
2. In Firefox desktop, paste `about:debugging#/runtime/this-firefox` into the address bar and press Enter.
3. Click **Load Temporary Add-on** and select `firefly-main/extension/manifest.json` in the extracted folder.
4. Open the puzzle-piece menu in the Firefox toolbar and click **Browser Desk**. The sidebar opens. Click **Allow website access** to inspect a page, click controls, scroll, or take screenshots.

You can also use the ZIP built by GitHub. Open a successful **Firefox add-on** run, download and extract its **firefox-build** artifact, then select the inner `browser-desk-unsigned.zip` at step 3. Firefox removes temporary add-ons when it restarts. [GitHub Actions runs](https://github.com/nomsams/firefly/actions/workflows/firefox.yml) · [Mozilla's temporary install guide](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/)

### Install a signed release

1. Download `browser-desk.xpi` from GitHub Releases when a signed release is available. [Firefly releases](https://github.com/nomsams/firefly/releases)
2. In Firefox, open `about:addons`, click the gear menu, and choose **Install Add-on From File**.
3. Select `browser-desk.xpi` and click **Add** in the Firefox prompt. Open **Browser Desk** from the toolbar extensions menu.

The standard Firefox release browser requires a Mozilla-signed XPI for permanent installation. GitHub Pages can serve documentation and download links. [Mozilla's signing guide](https://extensionworkshop.com/documentation/publish/self-distribution/)

## Local browser

Open the **Browser** section. From there you can open a URL or blank tab, switch tabs, and close them. Select **Allow website access** to inspect page text, click a visible control, scroll, or capture and save a screenshot. Inspection lists clickable controls in the main document and a bounded preview of its text.

In **Network**, select **Start recording**, then choose **Reload tab** or trigger a page action. Expand a request to see its method, status, duration, selected headers, and available text payloads. Recording keeps the latest 40 requests from one tab in memory. Payload previews are limited to roughly 4 KB each. Response previews cover text from page loads and Fetch/XHR. WebSocket frames, binary bodies, and some cached or service-worker responses are outside this version’s capture. Firefox restricts access to some built-in and privileged pages. Control clicks use page DOM events and may be rejected by sites that require native input.

## Remote browser

Use the same Browser Desk release for both Firefox add-ons and the relay. The **host** is the computer whose Firefox window you want to operate. The **controller** is the computer you use to operate it.

1. On the host, unpack `browser-desk-relay.zip` or use this checkout. With Node.js 22 or later, run `node relay.mjs`. The relay prints a local address and owner key. Keep it running.
2. From the controller, connect to the host through an SSH tunnel. This example assumes the host already accepts your SSH login. Keep the tunnel open.

   ```sh
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8765:127.0.0.1:8765 user@host
   ```

   Both sidebars use `http://127.0.0.1:8765`. For two Firefox windows on one computer, skip SSH. If your environment already provides a trusted HTTPS reverse proxy to the host relay, enter its HTTPS origin on the controller.
3. On the host, open **Connection → Share this Firefox window**, paste the relay owner key, and select **Start sharing**. Approve Firefox’s permissions. Enable HTTP traffic sharing only if the controller needs it.
4. On the controller, open **Connection → Connect to another Firefox**, paste the host’s one-time pairing code, and select **Connect**. The **Browser** and **Network** sections now target the shared window.
5. To stop sharing, select **End session** or close either sidebar. The relay also expires the session if either browser stops responding.

A controller can see and interact with HTTP(S) tabs in the shared window during the session. Use a separate Firefox window with tabs you intend to share. Screenshots, page text, and HTTP payloads can contain private information. The relay listens on loopback, has no hosted dependency, and retains commands and results in memory only for delivery. Browser Desk uses no telemetry; local mode uses no relay.

## Give an agent a Firefox task

Browser Desk includes a local Model Context Protocol (MCP) server for Codex CLI and Claude Code. The agent can open pages, read controls, click, enter ordinary form values, and take screenshots in each Firefox window you pair. Install Node.js 22 or later on the computer running the agent. Use the repository checkout or extract `browser-desk-relay.zip` there.

1. Register the server in your agent client. Replace the example path with the absolute path to the downloaded `agent.mjs`, then start a new agent session. [Codex MCP setup](https://developers.openai.com/codex/mcp) · [Claude Code MCP setup](https://code.claude.com/docs/en/mcp)

   ```powershell
   codex mcp add browser-desk -- node "C:/path/to/firefly/agent.mjs"
   claude mcp add --scope user --transport stdio browser-desk -- node "C:/path/to/firefly/agent.mjs"
   ```

2. Sign in to the website directly in the Firefox window you intend to share. Start `node relay.mjs` on that computer and open **Browser Desk → Connection → Share this Firefox window**. Use the relay owner key in the sidebar. Password and verification-code fields are handled in Firefox.
3. Give the agent the **one-time pairing code** and a name for that browser, such as `local` or `staging`. Ask it to use `firefox_connect`. The default relay address is `http://127.0.0.1:8765`. For another computer, use the SSH tunnel above. To pair a second host at the same time, forward a different local port and specify that address, for example `http://127.0.0.1:8766`.
4. Describe the task and name the browser to use for each step. For example, “In `staging` Firefox, open the Supabase project named Staging. Create an `events` table with a UUID primary key named `id` and a text column named `event_type`. Verify the table in the dashboard. Then show me the result in `local` Firefox.”

Give each pairing code to the agent or the Firefox controller sidebar that will use it. A code is consumed by its first connection. The agent can change a dashboard using the permissions of the signed-in Firefox session. Select **End session** in the host sidebar whenever you want to revoke access.

## GitHub builds and checksums

Every push to `main` and pull request runs `npm test` and Mozilla's extension linter, builds the add-on and relay ZIPs, and compares their contents with the checked-out Git commit. The **firefox-build** artifact includes `BUILD-COMMIT`, `SOURCE-SHA256SUMS`, and `SHA256SUMS`. GitHub checks the source and package hashes before uploading. [GitHub Actions runs](https://github.com/nomsams/firefly/actions/workflows/firefox.yml)

To verify a download on Windows, run PowerShell in the folder containing the package and compare the hash with the matching line in `SHA256SUMS`. Use `browser-desk.xpi` in place of the ZIP name for a signed release.

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\browser-desk-unsigned.zip
Get-Content -LiteralPath .\SHA256SUMS
```

For permanent installs, add `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` under **Settings → Secrets and variables → Actions**. Push a tag matching the version in `extension/manifest.json`, such as `v0.2.0`. The tag workflow requests Mozilla signing and publishes the signed XPI, relay ZIP, and package checksums to GitHub Releases. Keep the add-on ID stable between releases so Firefox can install updates. [Mozilla's self-distribution instructions](https://extensionworkshop.com/documentation/publish/self-distribution/)
