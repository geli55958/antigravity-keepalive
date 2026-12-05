# antigravity-keepalive

Keep Antigravity long-running tasks from being cut off, and keep Obsidian Prism
injected after a restart.

[中文说明](docs/README.zh-CN.md)

## The problem

Two things break in the same way, for the same reason.

**Long tasks get cut off.** A generation that stays silent for roughly 35 seconds
gets dropped by an intermediary. The stream dies mid-answer and you have to start
over. Nothing is wrong with your account or the model.

**Obsidian Prism disappears.** Prism injects its UI through the Chrome DevTools
Protocol, which requires Antigravity to be launched with
`--remote-debugging-port=0`. Launch it any other way — a plain shortcut, a
launcher script, an auto-update restart — and the injection silently fails. The
app looks stock, and nothing tells you why.

These are the same problem: something in the middle needs the connection or the
process to look a particular way, and the default path does not provide it.

## What this does

A local relay sits between Antigravity and the model endpoint:

```
Antigravity  ->  127.0.0.1:18765/keepalive  ->  your proxy  ->  model endpoint
                        |
                   sends HTTP/2 PING
                   every 35s of silence
```

The relay opens one HTTP/2 connection to the model endpoint and forwards
requests over it. When that connection goes quiet for 35 seconds, the relay sends
an HTTP/2 PING **on the same connection** and waits for the ACK. The connection
carries traffic, so nothing in the middle decides it is dead and drops it.

The PING matters specifically because it is a frame on the existing connection,
not a new request. A fresh request would be visible to the server as extra
traffic; a PING is connection-level and costs nothing.

A supervisor process keeps two things running and, critically, starts the Prism
watcher with the right environment:

```
supervisor
    |-- relay (127.0.0.1:18765)
    |-- Prism watcher  (inherits CLOUD_CODE_URL)
             |-- relaunches Antigravity (inherits CLOUD_CODE_URL, gets --remote-debugging-port=0)
```

Environment variables only flow from parent to child. The Prism watcher
relaunches Antigravity using its own environment, so the watcher must itself be
started with `CLOUD_CODE_URL` set. That is the reason the supervisor exists
rather than two independent background tasks.

## Requirements

- Windows 10 or 11
- Node.js 20 or newer
- Antigravity installed
- A local HTTP proxy that can reach the model endpoint (any client that exposes
  an HTTP or mixed port — Clash, v2rayN, sing-box, and so on)

Obsidian Prism is optional. Without it the keepalive still works.

## Install

```bat
git clone https://github.com/geli55958/antigravity-keepalive.git
cd antigravity-keepalive
node src\cli.mjs doctor
```

`doctor` checks every piece and tells you what is missing. Fix anything it
reports before going further.

Then start the supervisor and launch the app:

```bat
node src\cli.mjs start
node src\cli.mjs launch
```

To start the supervisor automatically at login:

```bat
node src\cli.mjs install
```

## Commands

| Command | What it does |
|---|---|
| `start` | Start the supervisor in the background (relay + Prism watcher) |
| `launch` | Start Antigravity with the debug port and keepalive endpoint |
| `status` | Show what is running right now |
| `doctor` | Check the environment and report problems |
| `install` | Add the supervisor to the Windows startup folder |
| `uninstall` | Remove the startup entry |
| `stop` | Stop the supervisor, relay and the Prism watcher it started |

## Options

| Option | Default | Meaning |
|---|---|---|
| `--port <n>` | `18765` | Relay listen port |
| `--proxy-port <n>` | auto | Your local proxy port, read from system settings |
| `--app <path>` | auto | Path to `Antigravity.exe` |
| `--state-dir <dir>` | `%LOCALAPPDATA%\antigravity-keepalive` | Where logs and pid files live |
| `--no-watcher` | off | Do not manage the Prism watcher |
| `--no-color` | off | Disable colored output |

Paths and the proxy port are detected automatically. You only need the options
above when detection picks the wrong thing.

## Verifying it works

Send a prompt that generates for more than 35 seconds, then check the log:

```bat
type "%LOCALAPPDATA%\antigravity-keepalive\keepalive.log"
```

Look for a `generation` line with `pings=` greater than zero:

```
[2026-12-04T12:20:53.927Z] request 4 generation HTTP 200 48210ms bytes=91240 max_gap_ms=38200 pings=3
```

`pings=3` means the connection was kept alive three times during silence. A
`pings=0` on a short task is normal — nothing went idle long enough to need it.

## Troubleshooting

**`doctor` says the model endpoint is unreachable.**
Your proxy is not running, or the port is wrong. Check that the port in your
proxy client matches what `doctor` reports, and pass `--proxy-port <n>` if it
does not.

**Prism still does not appear.**
Check `status` — if `debug port` shows `none`, Antigravity was not launched
through this tool. Close it and run `node src\cli.mjs launch`. Also confirm Prism
itself is installed; this project does not install it.

**Nothing happens when I double-click the VBS.**
The `.vbs` files must stay pure ASCII. VBScript reads them using the system ANSI
code page, so a UTF-8 file containing non-ASCII characters is parsed as invalid
syntax and `wscript` opens a modal error dialog behind other windows. If you edit
them, keep them ASCII.

**The relay port is already in use.**
Something else is on 18765. Pass `--port <n>` with a free port to both `start`
and `launch`.

**`status` or `doctor` says the watcher was "not started by this supervisor".**
Another install (or an older copy of this tool) already runs a Prism watcher.
This supervisor will not start a second one, because two watchers would race to
relaunch the app, and it will not stop one it did not start. Stop the other
install's supervisor first if you want this one to own the watcher.

**Prism stops being injected after a restart.**
The watcher relaunches Antigravity from its own environment. If it was started
outside this supervisor, that environment has no `CLOUD_CODE_URL` and no debug
port, so both features are lost. Let this supervisor own the watcher.

## How it works

`src/relay.mjs` is the core. It accepts a request, opens a tunnel through your
proxy with `CONNECT`, does the TLS handshake itself so it can request `h2` via
ALPN, then forwards the request over an HTTP/2 session on that socket. A timer
watches for silence; when the connection has been idle for `idleMs` it calls
`session.ping()` and waits up to `ackMs` for the ACK. A failed PING tears the
request down rather than leaving it hanging.

The relay also refuses requests that do not carry the expected `Host` header or
that carry an `Origin` header, so a browser page cannot use it as an open proxy.
The path prefix is random by default for the same reason.

`src/supervisor.mjs` polls every 5 seconds, restarting the relay if its port
stops responding and the watcher it started if its pid is gone. It passes
`CLOUD_CODE_URL` into both children so that anything they spawn inherits it.

Which watcher belongs to this supervisor is recorded in `watcher.pid` inside
`--state-dir`. The pid file Prism writes itself sits at a global path, so it is
only read to find out whether *some other* watcher is running — never to decide
what to stop. Otherwise two installs would kill each other's watcher.

## Tests

```bat
node --test
```

The relay test starts a fake upstream that drops connections after 400 ms of
silence — the same behavior as the real endpoint — and asserts that with pings
enabled the response completes intact, and with pings disabled it is cut off.

## License

MIT
