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

/** Confirms the proxy can reach the model host. A 404 on the bare root is the expected answer. */
async function probe(endpoint, log) {
  try {
    const response = await fetch(endpoint + '/', { signal: AbortSignal.timeout(26000) });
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

  for (let attempt = 0; attempt < 60; attempt++) {
    await sleep(250);
    const control = readControl(stateDir);
    // Only the daemon just spawned may be returned: a stale keepalive.json from
    // an earlier run can name a port that is now served by something else.
    if (control && control.pid === child.pid && portInUse(control.port)) return control;
  }
  throw new Error('relay did not become ready on port ' + port);
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
