# firefly
Firefox Brain

Browser Desk is a Firefox desktop sidebar for inspecting and controlling tabs in a local or paired Firefox window. It works with Firefox 146 or later.

## Install

Download `browser-desk.xpi` from the repository’s **Releases**. Open `about:addons` in Firefox, use the gear menu, and choose **Install Add-on From File**. Select the downloaded XPI. Open Browser Desk from the Firefox extensions menu or its pinned toolbar button.

To try this checkout before the first signed release, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `extension/manifest.json`. Firefox removes the temporary install when it restarts. [Mozilla’s temporary installation instructions](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/)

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

## GitHub releases

Publish this directory as the repository root. Add `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` as repository Actions secrets. Set the add-on ID in `extension/manifest.json` before the first release if you want to use your own, then keep it stable across updates. Push a tag that matches the manifest version, such as `v0.1.1`.

The workflow runs tests and Mozilla’s linter, obtains a Mozilla-signed unlisted XPI, then publishes the XPI and relay ZIP to GitHub Releases. GitHub hosts the downloads. Firefox requires Mozilla’s signature for a permanent install on the standard release browser. Install updates by downloading the latest signed XPI from Releases. [Mozilla’s signing guide](https://extensionworkshop.com/documentation/publish/self-distribution/)

Run `npm test` to check pairing, session lifetime, command validation, window scope, and network capture. The relay has no npm dependencies.
