import fs from 'node:fs';
import path from 'node:path';
import { openModelConnection, startRelay } from './relay.mjs';
import { pidAlive, portInUse } from './discover.mjs';

export const DEFAULT_PORT = 18765;
export const DEFAULT_PROXY_PORT = 10808;

export function makeLogger(logFile) {
  return message => {
    const line = '[' + new Date().toISOString() + '] ' + message;
    console.log(line);
    if (!logFile) return;
    try {
      fs.appendFileSync(logFile, line + '\n');
    } catch {}
  };
}

export function controlPath(stateDir) {
  return path.join(stateDir, 'keepalive.json');
}

export function readControl(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(controlPath(stateDir), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Starts the keepalive relay and blocks until it is signalled to stop.
 * Verifies the proxy can actually reach the model endpoint before declaring
 * itself ready, so a broken proxy fails loudly instead of silently hanging.
 */
export async function runDaemon({ stateDir, port, proxyPort, logFile, log }) {
  const endpointPath = '/keepalive';
  const proxy = 'http://127.0.0.1:' + proxyPort;

  const relay = await startRelay({
    connect: signal => openModelConnection(signal, proxy),
    port,
    prefix: endpointPath,
    log,
  });

  const status = await probe(relay.endpoint, log);
  if (status !== 'ok') {
    // The supervisor starts this process with stdio ignored, so the thrown
    // message never reaches anyone; log it where the user will look.
    log('relay not ready: ' + status);
    relay.close();
    throw new Error(status);
  }

  const state = {
    pid: process.pid,
    endpoint: relay.endpoint,
    port: relay.port,
    proxyPort,
    startedAt: new Date().toISOString(),
  };
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(controlPath(stateDir), JSON.stringify(state, null, 2) + '\n');

  log('relay ready at ' + relay.endpoint + ' -> ' + proxy + ' -> ' + 'model endpoint');

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    log('shutting down relay');
    relay.close();
    try {
      fs.rmSync(controlPath(stateDir), { force: true });
    } catch {}
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);

  return relay;
}

/**
 * How long the reachability probe may take. Callers that wait for the relay to
 * come up must allow at least this long, or they give up on a daemon that is
 * still working.
 */
export const PROBE_TIMEOUT_MS = 26000;

/** Confirms the proxy can reach the model host. A 404 on the bare root is the expected answer. */
async function probe(endpoint, log) {
  try {
    const response = await fetch(endpoint + '/', { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    await response.arrayBuffer();
    if (response.status === 404) return 'ok';
    return 'model endpoint returned HTTP ' + response.status;
  } catch (error) {
    if (error.name === 'TimeoutError') return 'model endpoint unreachable (timeout)';
    return 'model endpoint unreachable (' + (error.cause?.code ?? error.message) + ')';
  }
}

/** Starts a detached daemon if the port is not already served. Returns the control record. */
export async function ensureDaemon({ stateDir, port, proxyPort, entry, logFile }) {
  const existing = readControl(stateDir);
  if (existing && portInUse(existing.port) && pidAlive(existing.pid)) return existing;

  // A listener we do not own must not be adopted: the caller's environment
  // would then point at it while we know nothing about its proxy, and the
  // result is a proxy URL built from `undefined`.
  if (portInUse(port)) {
    throw new Error(
      'port ' + port + ' is already in use by another process; stop it or pass --port <n>'
    );
  }

  const { spawn } = await import('node:child_process');
  const child = spawn(
    process.execPath,
    [entry, 'daemon', '--port', String(port), '--proxy-port', String(proxyPort), '--state-dir', stateDir],
    { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, AGK_DAEMON_CHILD: '1' } }
  );
  child.unref();

  // A daemon that dies (bad proxy, port taken after the check above) must not
  // make the caller sit through the whole timeout as if it were still working.
  let exitCode = null;
  child.on('exit', code => {
    exitCode = code ?? -1;
  });

  // The daemon only writes its control file after the reachability probe, so
  // this budget has to cover the probe plus process start. Waiting less made
  // the supervisor give up on daemons that were still probing.
  const deadline = Date.now() + PROBE_TIMEOUT_MS + 10000;
  while (Date.now() < deadline) {
    await sleep(250);
    const control = readControl(stateDir);
    // Only the daemon just spawned may be returned: a stale keepalive.json from
    // an earlier run can name a port that is now served by something else.
    if (control && control.pid === child.pid && portInUse(control.port)) return control;
    if (exitCode !== null) {
      throw new Error('relay exited with code ' + exitCode + '; see ' + logFile);
    }
  }
  throw new Error('relay did not become ready on port ' + port);
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
