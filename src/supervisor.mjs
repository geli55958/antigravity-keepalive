import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureDaemon, makeLogger, readControl } from './daemon.mjs';
import { detect, pidAlive, portInUse, readPid } from './discover.mjs';

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url));

/**
 * Builds the environment that Antigravity must inherit.
 *
 * This is the whole point of the supervisor: environment variables only flow
 * parent -> child. The Prism watcher relaunches Antigravity with its own
 * environment, so the watcher must itself be started with these values.
 *
 * The proxy variables are set explicitly rather than left to the system
 * settings so that everything Antigravity sends routes through the user's
 * proxy even on machines where the system proxy is not configured. NO_PROXY
 * keeps the loopback hop to the relay from being proxied back out.
 */
export function keepaliveEnv(control, base = process.env) {
  const env = { ...base };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  for (const key of Object.keys(env)) {
    if (/^(http_proxy|https_proxy|all_proxy|no_proxy|cloud_code_url)$/i.test(key)) delete env[key];
  }
  const proxy = 'http://127.0.0.1:' + control.proxyPort;
  env.HTTP_PROXY = proxy;
  env.HTTPS_PROXY = proxy;
  env.ALL_PROXY = proxy;
  env.NO_PROXY = '127.0.0.1,localhost,::1';
  env.no_proxy = env.NO_PROXY;
  env.CLOUD_CODE_URL = control.endpoint;
  return env;
}

export async function runSupervisor({ stateDir, port, proxyPort, options = {}, logFile }) {
  const log = makeLogger(logFile);
  const config = detect(options);
  const interval = options.interval ?? 5000;
  const grace = 20000;

  const lockFile = path.join(stateDir, 'supervisor.pid');
  // Only a watcher this supervisor spawned may be stopped or replaced. The
  // Prism pid file is global, so it is read for information only.
  const watcherPidFile = path.join(stateDir, 'watcher.pid');
  fs.mkdirSync(stateDir, { recursive: true });

  const previous = readPid(lockFile);
  if (previous && previous !== process.pid && pidAlive(previous)) {
    log('supervisor already running (pid=' + previous + '), exiting');
    return;
  }
  fs.writeFileSync(lockFile, String(process.pid) + '\n');

  const releaseLock = () => {
    try {
      if (readPid(lockFile) === process.pid) fs.rmSync(lockFile, { force: true });
    } catch {}
  };
  // watcher.pid deliberately survives the supervisor: a restarted supervisor
  // adopts the watcher it previously spawned instead of starting a second one.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      log('received ' + signal + ', supervisor exiting');
      releaseLock();
      process.exit(0);
    });
  }
  process.on('exit', releaseLock);

  log('supervisor started (pid=' + process.pid + '), relay port ' + port + ', proxy port ' + config.proxyPort);

  let daemonSpawnedAt = 0;
  let watcherSpawnedAt = 0;

  async function ensureRelay() {
    const control = readControl(stateDir);
    const healthy = control && portInUse(control.port) && pidAlive(control.pid);
    if (healthy) return control;
    if (Date.now() - daemonSpawnedAt < grace) return null;
    daemonSpawnedAt = Date.now();
    try {
      const started = await ensureDaemon({
        stateDir,
        port,
        proxyPort: config.proxyPort,
        entry: CLI,
        logFile,
      });
      log('relay up at ' + started.endpoint + ' (pid=' + started.pid + ')');
      return started;
    } catch (error) {
      log('relay failed to start: ' + error.message);
      return null;
    }
  }

  function ensureWatcher(control) {
    if (!config.prism.watcher) return;
    const ownPid = readPid(watcherPidFile);
    if (ownPid && pidAlive(ownPid)) return;

    // The Prism watcher keeps a pid file at a path shared by every instance of
    // this tool, so a live pid there is not proof that it is ours. Spawning a
    // second watcher would make two processes race to relaunch the app, so
    // leave a foreign one alone and say so.
    const foreignPid = readPid(config.prism.watchPidFile);
    if (foreignPid && pidAlive(foreignPid)) {
      if (foreignPid !== ownPid) {
        log(
          'a Prism watcher started outside this supervisor is running (pid=' +
            foreignPid +
            '); leaving it alone. It will not carry the keepalive environment.'
        );
      }
      return;
    }

    if (Date.now() - watcherSpawnedAt < grace) return;
    watcherSpawnedAt = Date.now();
    const child = spawn(
      config.prism.watcher,
      ['--watch', '--plugin-dir', config.prism.pluginDir],
      {
        cwd: path.dirname(config.prism.watcher),
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: keepaliveEnv(control),
      }
    );
    child.on('error', error => log('prism watcher failed to start: ' + error.message));
    child.on('exit', () => {
      try {
        if (readPid(watcherPidFile) === child.pid) fs.rmSync(watcherPidFile, { force: true });
      } catch {}
    });
    child.unref();
    try {
      fs.writeFileSync(watcherPidFile, String(child.pid) + '\n');
    } catch {}
    log('prism watcher started (pid=' + child.pid + '); Antigravity it relaunches inherits keepalive env');
  }

  // A tick can outlast the interval while the relay is still probing, and two
  // concurrent ticks would each try to spawn a daemon. Keep one at a time.
  let ticking = false;
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const control = await ensureRelay();
      if (control && !options.noWatcher) ensureWatcher(control);
    } finally {
      ticking = false;
    }
  }

  await tick();
  setInterval(() => {
    tick().catch(error => log('tick failed: ' + error.message));
  }, interval);

  return { log };
}
