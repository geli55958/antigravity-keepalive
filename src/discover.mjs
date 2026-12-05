import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const HOME = os.homedir();
export const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
export const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

/** Where the app keeps its user data, per Electron convention. */
export const DATA_DIR = path.join(APPDATA, 'Antigravity');

const isFile = p => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};
const isDir = p => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Locates the Antigravity executable. Checks the default install location
 * first, then falls back to the registry, then to the uninstall entries.
 */
export function findApp() {
  const candidates = [
    path.join(LOCALAPPDATA, 'Programs', 'antigravity', 'Antigravity.exe'),
    path.join(LOCALAPPDATA, 'Programs', 'Antigravity', 'Antigravity.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Antigravity', 'Antigravity.exe'),
  ];
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }

  for (const hive of ['HKCU', 'HKLM']) {
    try {
      const out = execFileSync(
        'reg',
        ['query', hive + '\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', '/s', '/f', 'Antigravity', '/d'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
      );
      const match = out.match(/"DisplayIcon"\s+REG_SZ\s+"?([^",]+\.exe)/i);
      if (match && isFile(match[1])) return match[1];
    } catch {}
  }
  return null;
}

/**
 * Locates the Obsidian Prism plugin directory. This is the thing whose
 * CDP-based injection breaks when the app is relaunched without a debug port.
 */
export function findPrism() {
  const pluginDir = path.join(HOME, '.gemini', 'config', 'plugins', 'obsidian-prism');
  const watcher = path.join(LOCALAPPDATA, 'obsidian-prism', 'obsidian-prism-watcher.exe');
  return {
    pluginDir: isDir(pluginDir) ? pluginDir : null,
    watcher: isFile(watcher) ? watcher : null,
    watchPidFile: path.join(LOCALAPPDATA, 'obsidian-prism', '.watch.pid'),
    daemonLog: path.join(pluginDir, 'daemon.log'),
  };
}

/** Reads the system proxy settings, which is where the user's local proxy port lives. */
export function findProxyPort() {
  try {
    const out = execFileSync(
      'reg',
      [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
        '/v',
        'ProxyServer',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
    );
    const match = out.match(/ProxyServer\s+REG_SZ\s+(\S+)/i);
    if (match) {
      // Formats seen in the wild: "127.0.0.1:10808", "http=127.0.0.1:10809;https=...".
      const entries = match[1].split(';');
      const preferred = entries.find(e => /^https?=/i.test(e)) ?? entries[0];
      const port = preferred.includes('=') ? preferred.split('=')[1] : preferred;
      const value = Number(port.split(':').pop());
      if (Number.isInteger(value) && value > 0 && value < 65536) return value;
    }
  } catch {}
  return null;
}

/** True when something is listening on the port. */
export function portInUse(port) {
  try {
    const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    return out
      .split(/\r?\n/)
      .some(line => line.includes('LISTENING') && new RegExp(':' + port + '\\s').test(line));
  } catch {
    return false;
  }
}

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function readPid(file) {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function detect({ proxyPort, app, prismDir } = {}) {
  const appPath = app || findApp();
  const prism = findPrism();
  return {
    app: appPath,
    appFound: Boolean(appPath),
    dataDir: DATA_DIR,
    devToolsPortFile: path.join(DATA_DIR, 'DevToolsActivePort'),
    prism: {
      pluginDir: prismDir || prism.pluginDir,
      pluginFound: Boolean(prismDir || prism.pluginDir),
      watcher: prism.watcher,
      watchPidFile: prism.watchPidFile,
      daemonLog: prism.daemonLog,
    },
    proxyPort: Number(proxyPort) || findProxyPort() || 10808,
  };
}
