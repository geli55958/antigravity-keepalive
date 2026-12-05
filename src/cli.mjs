#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_PORT, PROBE_TIMEOUT_MS, makeLogger, readControl, runDaemon, sleep } from './daemon.mjs';
import { detect, pidAlive, portInUse, readPid } from './discover.mjs';
import { runSupervisor } from './supervisor.mjs';
import { launch, readDebugPort } from './launcher.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));

const DEFAULT_STATE_DIR = path.join(
  process.env.LOCALAPPDATA || path.join(process.env.HOME || '', 'AppData', 'Local'),
  'antigravity-keepalive'
);

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string', default: String(DEFAULT_PORT) },
    'proxy-port': { type: 'string' },
    'state-dir': { type: 'string', default: DEFAULT_STATE_DIR },
    app: { type: 'string' },
    'prism-dir': { type: 'string' },
    interval: { type: 'string' },
    'no-watcher': { type: 'boolean', default: false },
    'no-color': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
    version: { type: 'boolean', short: 'v', default: false },
  },
});

const command = positionals[0] ?? 'help';
const stateDir = path.resolve(values['state-dir']);
const port = Number(values.port);
const logFile = path.join(stateDir, 'keepalive.log');
const supLogFile = path.join(stateDir, 'supervisor.log');

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  fail('--port must be 1-65535');
}

const color = process.stdout.isTTY && !values['no-color'];
const paint = (code, text) => (color ? '\u001b[' + code + 'm' + text + '\u001b[0m' : text);
const ok = text => paint('32', text);
const warn = text => paint('33', text);
const bad = text => paint('31', text);
const dim = text => paint('2', text);

function fail(message) {
  console.error(bad('error: ') + message);
  process.exit(1);
}

function options() {
  return {
    app: values.app,
    prismDir: values['prism-dir'],
    proxyPort: values['proxy-port'] ? Number(values['proxy-port']) : undefined,
    noWatcher: values['no-watcher'],
    interval: values.interval ? Number(values.interval) : undefined,
  };
}

async function main() {
  switch (command) {
    case 'daemon':
      return startDaemon();
    case 'start':
      return startDetached();
    case 'supervisor':
      return startSupervisor();
    case 'launch':
      return startApp();
    case 'doctor':
      return doctor();
    case 'status':
      return status();
    case 'install':
      return installAutostart();
    case 'uninstall':
      return uninstallAutostart();
    case 'stop':
      return stopAll();
    case 'help':
      return help();
    default:
      return fail('unknown command "' + command + '"; run with --help');
  }
}

async function startDaemon() {
  const config = detect(options());
  const log = makeLogger(logFile);
  await runDaemon({
    stateDir,
    port,
    proxyPort: config.proxyPort,
    logFile,
    log,
  });
}

async function startSupervisor() {
  const config = detect(options());
  await runSupervisor({
    stateDir,
    port,
    proxyPort: config.proxyPort,
    options: options(),
    logFile: supLogFile,
  });
}

/** `start` returns to the shell so `launch` can run in the same window. */
async function startDetached() {
  const { spawn } = await import('node:child_process');
  const args = [path.join(HERE, 'cli.mjs'), 'supervisor', '--port', String(port), '--state-dir', stateDir];
  if (values['no-watcher']) args.push('--no-watcher');
  if (values['proxy-port']) args.push('--proxy-port', values['proxy-port']);
  if (values.app) args.push('--app', values.app);
  if (values['prism-dir']) args.push('--prism-dir', values['prism-dir']);

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();

  // The supervisor cannot report ready before its relay has passed the
  // reachability probe, so this has to outlast that probe.
  const deadline = Date.now() + PROBE_TIMEOUT_MS + 10000;
  while (Date.now() < deadline) {
    await sleep(250);
    const control = readControl(stateDir);
    // A leftover keepalive.json would otherwise make this report success for a
    // supervisor that never came up, so require the one we spawned to own it.
    const ownPid = readPid(path.join(stateDir, 'supervisor.pid'));
    if (control && ownPid === child.pid && portInUse(control.port) && pidAlive(control.pid)) {
      console.log(ok('supervisor running') + dim(' relay at ' + control.endpoint));
      return;
    }
  }
  fail('supervisor did not become ready; see ' + supLogFile);
}

async function startApp() {
  const config = detect(options());
  await launch({
    stateDir,
    port,
    proxyPort: config.proxyPort,
    options: options(),
    logFile,
  });
  const pid = await waitForWindow(config, 30000);
  if (!pid) {
    fail('Antigravity did not start; check the log at ' + logFile);
  }
  const debugPort = readDebugPort(config.dataDir);
  console.log(ok('Antigravity is up') + dim(' (debug port ' + (debugPort || 'n/a') + ')'));
  if (!debugPort && config.prism.pluginFound) {
    console.log(warn('warning: no debug port yet; Obsidian Prism injection may fail'));
  }
}

async function waitForWindow(config, timeoutMs) {
  const { execFileSync } = await import('node:child_process');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const out = execFileSync(
        'tasklist',
        ['/FI', 'IMAGENAME eq Antigravity.exe', '/FO', 'CSV', '/NH'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
      );
      if (out.includes('Antigravity.exe')) return true;
    } catch {}
    await sleep(500);
  }
  return false;
}

async function doctor() {
  const config = detect(options());
  console.log(paint('1', 'antigravity-keepalive ' + PKG.version) + '\n');

  const rows = [];
  rows.push([
    'Antigravity',
    config.appFound,
    config.app ?? 'not found; pass --app <path>',
  ]);

  const control = readControl(stateDir);
  const relayUp = control ? portInUse(control.port) && pidAlive(control.pid) : false;
  rows.push([
    'relay',
    relayUp,
    relayUp ? control.endpoint : 'not running (run: agk start)',
  ]);

  rows.push([
    'proxy port',
    config.proxyPort > 0,
    config.proxyPort ? '127.0.0.1:' + config.proxyPort : 'not detected; pass --proxy-port',
  ]);

  const proxyListening = portInUse(config.proxyPort);
  rows.push(['proxy listening', proxyListening, proxyListening ? 'yes' : 'nothing on that port']);

  rows.push([
    'Obsidian Prism',
    config.prism.pluginFound,
    config.prism.pluginDir ?? 'not installed (keepalive still works)',
  ]);

  const watcherPid = readPid(path.join(stateDir, 'watcher.pid'));
  const foreignWatcherPid = readPid(config.prism.watchPidFile);
  const watcherUp = watcherPid > 0 && pidAlive(watcherPid);
  const foreignUp = !watcherUp && foreignWatcherPid > 0 && pidAlive(foreignWatcherPid);
  rows.push([
    'Prism watcher',
    watcherUp || foreignUp,
    watcherUp
      ? 'pid ' + watcherPid
      : foreignUp
        ? 'pid ' + foreignWatcherPid + ' (not started by this supervisor)'
        : 'not running',
  ]);

  const debugPort = readDebugPort(config.dataDir);
  rows.push(['debug port', debugPort > 0, debugPort ? String(debugPort) : 'none; Prism cannot inject']);

  for (const [label, good, detail] of rows) {
    console.log('  ' + (good ? ok('OK  ') : warn('--  ')) + label.padEnd(18) + dim(detail));
  }

  console.log('\n' + paint('1', 'reachability'));
  const reach = await probeReachability(config.proxyPort);
  console.log('  ' + (reach === 'ok' ? ok('OK  ') : bad('FAIL')) + 'model endpoint'.padEnd(18) + dim(reach));

  if (reach !== 'ok') {
    console.log('\n' + warn('The proxy cannot reach the model endpoint.'));
    console.log(dim('  Check that your proxy client is running and the port is correct.'));
  }
  return undefined;
}

async function probeReachability(proxyPort) {
  const { openModelConnection } = await import('./relay.mjs');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const socket = await openModelConnection(controller.signal, 'http://127.0.0.1:' + proxyPort);
    socket.destroy();
    return 'ok';
  } catch (error) {
    return error.code ?? error.message;
  } finally {
    clearTimeout(timer);
  }
}

async function status() {
  const config = detect(options());
  const control = readControl(stateDir);
  const relayUp = control ? portInUse(control.port) && pidAlive(control.pid) : false;
  const supPid = readPid(path.join(stateDir, 'supervisor.pid'));
  const ownWatcherPid = readPid(path.join(stateDir, 'watcher.pid'));
  const foreignWatcherPid = readPid(config.prism.watchPidFile);
  const watcherPid =
    ownWatcherPid && pidAlive(ownWatcherPid)
      ? ownWatcherPid
      : foreignWatcherPid && pidAlive(foreignWatcherPid)
        ? foreignWatcherPid
        : 0;
  const watcherOwned = watcherPid !== 0 && watcherPid === ownWatcherPid;
  const debugPort = readDebugPort(config.dataDir);

  console.log('relay      ' + (relayUp ? ok('running') + dim(' ' + control.endpoint) : warn('stopped')));
  console.log('supervisor ' + (pidAlive(supPid) ? ok('running') + dim(' pid ' + supPid) : warn('stopped')));
  console.log(
    'watcher    ' +
      (watcherPid
        ? ok('running') +
          dim(' pid ' + watcherPid + (watcherOwned ? '' : ' (not started by this supervisor)'))
        : warn('stopped'))
  );
  console.log('debug port ' + (debugPort ? ok(String(debugPort)) : warn('none')));

  const logTail = tail(logFile, 5);
  if (logTail.length) {
    console.log('\n' + dim('recent relay activity'));
    for (const line of logTail) console.log(dim('  ' + line));
  }
}

function tail(file, count) {
  try {
    return fs.readFileSync(file, 'utf8').trimEnd().split(/\r?\n/).slice(-count);
  } catch {
    return [];
  }
}

async function installAutostart() {
  const startup = path.join(
    process.env.APPDATA || '',
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Startup'
  );
  if (!fs.existsSync(startup)) fail('startup folder not found: ' + startup);

  const vbs = path.join(HERE, '..', 'bin', 'start-supervisor.vbs');
  if (!fs.existsSync(vbs)) fail('missing launcher: ' + vbs);

  const target = path.join(startup, 'antigravity-keepalive.lnk');
  const script = [
    '$s = (New-Object -ComObject WScript.Shell).CreateShortcut("' + target + '")',
    '$s.TargetPath = "' + path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe') + '"',
    '$s.Arguments = \'"' + vbs + '"\'',
    '$s.WorkingDirectory = "' + path.join(HERE, '..') + '"',
    '$s.WindowStyle = 7',
    '$s.Description = "Antigravity keepalive supervisor"',
    '$s.Save()',
  ].join('; ');

  const { execFileSync } = await import('node:child_process');
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    stdio: 'inherit',
    windowsHide: true,
  });

  console.log(ok('autostart installed'));
  console.log(dim('  ' + target));
  console.log(dim('\nIt starts on next login. To start it now: agk start'));
}

async function uninstallAutostart() {
  const startup = path.join(
    process.env.APPDATA || '',
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Startup'
  );
  const target = path.join(startup, 'antigravity-keepalive.lnk');
  if (!fs.existsSync(target)) {
    console.log(warn('autostart entry not found; nothing to do'));
    return;
  }
  fs.rmSync(target, { force: true });
  console.log(ok('autostart removed'));
}

async function stopAll() {
  const control = readControl(stateDir);
  const targets = [
    ['supervisor', readPid(path.join(stateDir, 'supervisor.pid'))],
    ['relay', control?.pid ?? 0],
    // The watcher has to go too: left running, it relaunches Antigravity from
    // its own environment, which no longer has CLOUD_CODE_URL. Only a watcher
    // this supervisor spawned is stopped, so a second install is left alone.
    ['prism watcher', readPid(path.join(stateDir, 'watcher.pid'))],
  ];
  for (const [label, pid] of targets) {
    if (pid && pidAlive(pid)) {
      try {
        process.kill(pid);
        console.log('stopped ' + label + dim(' pid ' + pid));
      } catch (error) {
        console.log(warn('could not stop ' + label + ': ' + error.message));
      }
    }
  }
  for (const file of ['supervisor.pid', 'watcher.pid']) {
    try {
      fs.rmSync(path.join(stateDir, file), { force: true });
    } catch {}
  }
}

function help() {
  console.log(
    paint('1', 'antigravity-keepalive ' + PKG.version) +
      '\n' +
      dim('Keeps Antigravity long tasks alive and Obsidian Prism injected.') +
      '\n\n' +
      paint('1', 'Usage') +
      '\n  agk <command> [options]\n\n' +
      paint('1', 'Commands') +
      '\n  start        Start the supervisor in the background (relay + Prism watcher)' +
      '\n  launch       Start Antigravity with the debug port and keepalive endpoint' +
      '\n  status       Show what is currently running' +
      '\n  doctor       Check the environment and report problems' +
      '\n  install      Add the supervisor to the Windows startup folder' +
      '\n  uninstall    Remove the startup entry' +
      '\n  stop         Stop the supervisor, relay and Prism watcher' +
      '\n\n' +
      dim('Internal: daemon, supervisor') +
      '\n\n' +
      paint('1', 'Options') +
      '\n  --port <n>         Relay port (default ' +
      DEFAULT_PORT +
      ')' +
      '\n  --proxy-port <n>   Local proxy port (auto-detected from system settings)' +
      '\n  --app <path>       Antigravity.exe path (auto-detected)' +
      '\n  --state-dir <dir>  Where to keep logs and pid files' +
      '\n  --no-watcher       Do not manage the Obsidian Prism watcher' +
      '\n  --no-color         Disable colored output'
  );
}

main().catch(error => fail(error.message));
