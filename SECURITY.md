# Security Policy

Empir3 Bridge runs locally and can control a real Chrome instance. When you enable desktop tools, it can also move and click the host mouse. That is powerful, so the security boundary is explicit.

The default mode is local-only MCP/CLI use. Empir3 relay is opt-in: it starts only after you pair this PC with an Empir3 account.

## What The Bridge Accesses

- A dedicated Chrome profile at `~/.empir3-bridge/profile/`.
- A local CDP bridge, default `127.0.0.1:9867`.
- A local HTTP/WebSocket wrapper, default `127.0.0.1:3006`.
- Chat config (mode, API key, per-tool toggles) at `~/.empir3-bridge/config.json`.
- Bridge auth token after Empir3 pairing at `%APPDATA%\Empir3\bridge-auth.json` on Windows, `~/.empir3/Empir3/bridge-auth.json` on macOS/Linux.
- Bridge settings (permissions, device name, handlers, custom providers) at `%APPDATA%\Empir3\bridge-settings.json` on Windows, `~/.empir3/Empir3/bridge-settings.json` on macOS/Linux.
- The per-user local API token at `~/.empir3-bridge/nonce` (0600 in a 0700 directory on macOS/Linux, owner-only ACL on Windows).
- Local conversations under `~/.empir3-bridge/conversations/`.
- Generated artifacts under `~/.empir3-bridge/artifacts/`.
- Local screenshots and feedback under `./feedback/`.
- Local recordings under `./recordings/`.
- Optional GitHub Releases check to see whether a newer bridge version exists.

If desktop tools are enabled, the bridge can read monitor bounds, capture desktop screenshots, and move/click/drag the mouse in physical screen coordinates.

## What The Bridge Does Not Access By Default

- Your normal Chrome profile.
- Your files outside the bridge data paths.
- Your LAN or the public internet as a server.
- Empir3 cloud services unless you explicitly pair this PC.

The wrapper and CDP bridge bind to `127.0.0.1` by default. Chrome is launched with `--remote-debugging-address=127.0.0.1`.

## Empir3 Pairing And Remote Relay

Pairing is optional. When you pair with Empir3, the bridge stores a local auth token, reports the device to Empir3, and opens an outbound websocket to the Empir3 relay. The relay can deliver browser, desktop, file, CLI, and companion commands to the bridge, but local device permissions remain the final enforcement layer.

Important boundaries:

- No Empir3 account is required for local MCP use.
- Signing out deletes the local bridge auth token.
- Remote relay does not expose `:3006` or `:9867` to the public internet.
- Every remote command passes the website (Empir3) read/write/execute policy and this PC's own read/write/execute switches, category switches (Browse the web, Desktop control, Run commands), handler-family gates, and hard blocks for known-dangerous commands. This includes each step of a remote workflow (`bridge_control_run`, checks and recording playback): a step that clicks or types needs Execute on both sides even though looking at a page needs only Read. Stopping, releasing control and stopping a video are never blocked. The website policy binds only work that arrives from Empir3; the same command sent from this PC (the CLI, local HTTP or MCP) is bound by this PC's own switches. Remote file pull checks a path under every name it has, including Windows short (8.3) names.
- A per-tool switch turns that tool off for a direct remote call of it and for local MCP and overlay callers. Steps inside a remote workflow are governed by the read/write/execute and category switches, not by the per-tool switches. The bundled CLI is an owner tool and is not bound by the per-tool switches.
- Remote file pull refuses the Bridge's own private state (settings folder, tokens, logs, its Chrome profiles, CLI transcripts) and browser cookie and password stores. It has its own switch, `desktop_file_pull`, so it can be turned off without turning off all of Read.
- The tray and welcome console show paired/relay status, current permissions, and revoke/sign-out actions.

## Local API Authentication

Loopback is shared by every account and process on a computer, so the bridge does not treat "the request came from 127.0.0.1" or "the request has no browser headers" as proof of ownership.

- Native callers on `:3006` and `:9867` must send the per-user token from `~/.empir3-bridge/nonce` in the `X-Empir3-Nonce` header. Without it only `GET /api/health` and `GET /api/status` answer, and `/api/status` then returns liveness only (no tabs, URLs or account).
- The token travels only in that header. It is never accepted from a query string, never returned by `/api/identity`, never placed in a tab URL, a command line or page HTML.
- The localhost console signs in with a single-use, short-lived launch link minted by a token holder (tray, desktop app, CLI). Consuming it creates a session held only in the running server's memory: random values, never derived from the token, lost when the Bridge restarts, ended after 12 idle hours and 7 days at most. The API credential is a session key kept in the console origin's localStorage and sent as `X-Empir3-Session` (or the control WebSocket's subprotocol) from that origin only. The HttpOnly, SameSite=Strict page cookie only decides whether a console page renders: browsers send cookies to every port on `localhost`, so a listener another account runs could receive it, and it opens no API.
- Agents drive the Bridge's own Chrome, so that browser's console is the owner's surface, not the agents'. Agent navigation (navigate, tab open, show) refuses the console's origin regardless of the local-origin allowlist; the CDP bridge refuses agent reads, scripts and input (snapshot, text, evaluate, actions, uploads, dialogs, recordings) on a tab that shows it; and the diagnostic lab pages agents drive are served on the separate `127.0.0.1` origin, which never holds a console session. The tray opens the console in that browser through an owner-only route that requires the token.
- A foreign browser origin is refused even if it presents the token; CORS is granted only to the console's own localhost origin; cross-site navigations reach only the HTML page shells, never an `/api` route.
- Clients verify the listener before every request that carries the token, commands or typed text: `GET /api/health?challenge=<hex>` (or `GET /identity` on the CDP bridge) returns an HMAC proof derived from the token and bound to the listener's service, address and port. A program that takes a free Bridge port cannot produce one, and cannot relay one from another live Bridge listener (the CDP bridge, a scale sibling, the other address family). First-party clients dial `127.0.0.1` rather than `localhost`, keep no cached trust, and the wrapper re-proves the CDP bridge before each call.
- Re-pairing, sign-out, account-profile restore, permission changes and every command require the token or the console session.
- Approving a browser prompt (FedCM account choice) requires the console session key from the console origin. An agent limited to the MCP or relay tools cannot approve its own prompt. A native process that holds the owner's token is owner-equivalent (it could mint a console link), so this does not defend against code already running as the owner.
- If `EMPIR3_BRIDGE_HOST` exposes the listener beyond loopback, every request from another machine needs the token, liveness included.

### Known residual: Chrome's DevTools port

The bridge's dedicated Chrome runs with `--remote-debugging-port` bound to `127.0.0.1` (default `9222`). Chrome's DevTools protocol has no authentication, so any local account or process can attach to that port and control the bridge's Chrome profile, including its logged-in sessions. This is a known residual on computers shared by several OS accounts. Moving Chrome to `--remote-debugging-pipe` (no TCP listener) is planned separately. Until then, do not run the bridge on a computer where you do not trust the other local accounts. The same port is why the bridge still reattaches to whatever answers on it after Chrome restarts.

### Known residuals: agents and the console

- Desktop control (clicks, typing and screenshots at screen coordinates) acts on whatever is on screen, including a console window. Turn desktop control on only for agents you would let use your keyboard.
- An agent with Read, or the Empir3 app's live browser view, can capture the pixels of a console tab that is current in the Bridge browser (`browser_screenshot`, video, monitor frames). It cannot read the page's text, script it or send it input.
- Console sessions do not survive a Bridge restart. The desktop app reopens its console automatically; a browser tab shows "signed out" until you reopen the console from the tray or app.

### Notes for other local clients

A client outside this repository (for example a usage monitor) must read the token from the owner-only file, check the listener's identity proof before each request that carries it, and dial `127.0.0.1`.

## Tool Safety

Write-capable tools are disabled by default:

- browser click/type/key tools
- desktop click/hover/drag tools
- JavaScript eval
- recording and replay tools

Remote Empir3 relay commands are subject to the same local permission gates. Turning a category off (Browse the web, Desktop control, Run commands) blocks it for local MCP, the CLI, the welcome console, and paired Empir3 relay. Run commands starts off; a Bridge that already had Execute on when this was introduced keeps it on once, so nothing it did before stops silently.

You can inspect the current state:

```bash
npx tsx src/cli.ts safety-status
```

You can revoke write control:

```bash
npx tsx src/cli.ts revoke-control
```

More detail: [docs/SAFETY.md](docs/SAFETY.md).

## Sensitive Local Data

Screenshots, recordings, and conversation logs may contain private page data. Do not attach them to public issues without reviewing them first.

If you use API mode in chat settings, your Anthropic API key is stored locally in:

```text
~/.empir3-bridge/config.json
```

Any custom OpenAI-compatible provider keys you add (Ollama, OpenRouter, vLLM, etc.) are stored locally in:

```text
%APPDATA%\Empir3\bridge-settings.json    (Windows)
~/.empir3/Empir3/bridge-settings.json    (macOS/Linux)
```

The bridge does not upload these keys to Empir3.

If you pair with Empir3, the bridge auth token is stored locally in:

```text
%APPDATA%\Empir3\bridge-auth.json    (Windows)
~/.empir3/Empir3/bridge-auth.json    (macOS/Linux)
```

Treat this file like a login credential for this device. Use tray **Sign out** or the welcome console account controls to remove it.

## Reporting A Vulnerability

Email **security@empir3.com** with:

- description of the issue
- reproduction steps
- affected OS and version
- proof of concept, if available

If the repository is public on GitHub, you may also open a private security advisory:

```text
https://github.com/empir3hq/empir3-bridge/security/advisories/new
```

Please do not file public GitHub issues for security problems.

## Response

We aim to acknowledge security reports within 72 hours and coordinate disclosure with the reporter.

## Supported Versions

Only the latest minor version receives security fixes.

| Version | Supported |
| --- | --- |
| 0.3.x | Yes |
| < 0.3 | No |
