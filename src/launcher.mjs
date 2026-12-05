import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureDaemon, makeLogger } from './daemon.mjs';
import { detect } from './discover.mjs';
import { keepaliveEnv } from './supervisor.mjs';

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url));

/** Debug port is what Obsidian Prism needs; without it the injection silently fails. */
export const CDP_SWITCH = '--remote-debugging-port=0';

export async function launch({ stateDir, port, proxyPort, options = {}, logFile, wait = false }) {
  const log = makeLogger(logFile);
  const config = detect(options);

  if (!config.app) {
    throw new Error('could not find Antigravity.exe; pass --app <path>');
  }

  const control = await ensureDaemon({
    stateDir,
    port,
    proxyPort: config.proxyPort,
    entry: CLI,
    logFile,
  });
  log('relay ready at ' + control.endpoint);

  const child = spawn(config.app, [CDP_SWITCH], {
    env: keepaliveEnv(control),
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  log('Antigravity started (pid=' + child.pid + ') with debug port and keepalive endpoint');

  if (wait) {
    await new Promise(resolve => {
      child.once('exit', resolve);
      child.once('error', resolve);
    });
  }
  return child.pid;
}

/** Reads the CDP port Antigravity chose, once it has written it out. */
export function readDebugPort(dataDir) {
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0].trim();
    const port = Number(raw);
    return Number.isInteger(port) && port > 0 ? port : 0;
  } catch {
    return 0;
  }
}
