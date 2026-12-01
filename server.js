// TT Local Runner — zero-dependency control server for the local dev stack.
// Usage: node server.js   →   http://localhost:7777
//
// Processes are started detached with output redirected to logs/<id>.log, so they keep running
// if this server is restarted; on restart they are re-adopted by port / pid.

const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const config = require('./config');

const ROOT = __dirname;
const LOG_DIR = path.join(ROOT, 'logs');
const STATE_FILE = path.join(LOG_DIR, '.pids.json');
const BUILDS_FILE = path.join(LOG_DIR, '.builds.json');
const SHELL = process.env.SHELL || '/bin/zsh';
const HOOP = path.join(os.homedir(), '.hoop/bin/hoop');

fs.mkdirSync(LOG_DIR, { recursive: true });
process.env.PATH = [path.dirname(HOOP), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH].join(':');

// ─── State ──────────────────────────────────────────────────────────────

const services = new Map(config.services.map((s) => [s.id, s]));
const RUNNER_LOG = 'runner';
// A container card shows the ports of all its containers; each container logs to logs/<container>.log.
for (const s of config.services) if (s.containers) s.ports = s.containers.flatMap((c) => c.ports || []);
const LOG_IDS = [RUNNER_LOG, ...config.services.flatMap((s) => (s.containers ? s.containers.map((c) => c.name) : [s.id]))];

/** id → { status, message, pid, managed, lastExit, startedAt, busy } */
const state = new Map();
for (const s of config.services) state.set(s.id, { status: 'stopped', message: '', pid: null, busy: false });

let pids = {};
try {
  pids = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
} catch {
  pids = {};
}
const savePids = () => fs.writeFileSync(STATE_FILE, JSON.stringify(pids, null, 2));

/** id → { status: 'running' | 'passed' | 'failed' | 'interrupted', startedAt, finishedAt } — last build per card. */
let builds = {};
try {
  builds = JSON.parse(fs.readFileSync(BUILDS_FILE, 'utf8'));
} catch {
  builds = {};
}
// A build still marked running was cut off by a server restart.
for (const b of Object.values(builds)) if (b.status === 'running') b.status = 'interrupted';
const saveBuilds = () => fs.writeFileSync(BUILDS_FILE, JSON.stringify(builds, null, 2));

let podmanMachine = 'unknown';
let runAllActive = false;

// ─── App DB switch ──────────────────────────────────────────────────────
// The Java services (run here or from IntelliJ) always use one fixed MongoDB port; the runner forwards it to the
// tunnel picked in the header, so changing DB never means editing a run configuration.

const SWITCH = config.mongoSwitch;
const MONGO_ACTIVE = SWITCH.depId; // placeholder in `dependsOn` for "whichever MongoDB is picked"
const TARGET_FILE = path.join(LOG_DIR, '.mongo-target.json');
const mongoTargets = config.services.filter((s) => s.kind === 'hoop' && /^mongo/.test(s.id));
let mongoTarget = SWITCH.default;
try {
  const saved = JSON.parse(fs.readFileSync(TARGET_FILE, 'utf8')).target;
  if (mongoTargets.some((s) => s.id === saved)) mongoTarget = saved;
} catch {
  /* first run — keep the default */
}

/** dependsOn with the App DB placeholder replaced by the picked tunnel. */
const depsOf = (svc) => (svc.dependsOn || []).map((d) => (d === MONGO_ACTIVE ? mongoTarget : d));

// ─── Logging ────────────────────────────────────────────────────────────

const logPath = (id) => path.join(LOG_DIR, `${id}.log`);

function appendLog(id, text) {
  const line = text.endsWith('\n') ? text : text + '\n';
  fs.appendFileSync(logPath(id), line);
}

function runnerLog(msg) {
  const ts = new Date().toLocaleTimeString();
  appendLog(RUNNER_LOG, `[${ts}] ${msg}`);
}

/** Polls each log file for new bytes and pushes them to SSE clients. */
const logOffsets = new Map();
function pumpLogs() {
  for (const id of LOG_IDS) {
    let size;
    try {
      size = fs.statSync(logPath(id)).size;
    } catch {
      continue;
    }
    const from = logOffsets.get(id);
    if (from === undefined) {
      logOffsets.set(id, size);
      continue;
    }
    if (size < from) {
      logOffsets.set(id, size); // truncated (cleared)
      continue;
    }
    if (size === from) continue;
    const fd = fs.openSync(logPath(id), 'r');
    const buf = Buffer.alloc(Math.min(size - from, 512 * 1024));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    fs.closeSync(fd);
    logOffsets.set(id, size);
    broadcast({ type: 'log', id, text: buf.toString('utf8') });
  }
}

function readTail(id, maxBytes = 200 * 1024) {
  try {
    const size = fs.statSync(logPath(id)).size;
    const start = Math.max(0, size - maxBytes);
    const fd = fs.openSync(logPath(id), 'r');
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch {
    return '';
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, { timeout = 30000, env = process.env } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, env }, (err, stdout, stderr) =>
      resolve({ ok: !err, code: err ? err.code : 0, stdout: String(stdout), stderr: String(stderr) })
    );
  });
}

/** Runs a short command and streams its output into a service log. */
function runLogged(id, cmd, args, opts = {}) {
  return new Promise((resolve) => {
    appendLog(id, `$ ${[cmd, ...args].join(' ')}`);
    const child = spawn(cmd, args, { env: process.env, ...opts });
    child.stdout.on('data', (d) => appendLog(id, d.toString()));
    child.stderr.on('data', (d) => appendLog(id, d.toString()));
    child.on('error', (e) => {
      appendLog(id, `[runner] ${e.message}`);
      resolve(false);
    });
    child.on('close', (code) => resolve(code === 0));
  });
}

function portOpen(port) {
  const probe = (host) =>
    new Promise((resolve, reject) => {
      const s = net.connect({ host, port });
      s.setTimeout(700);
      s.once('connect', () => {
        s.destroy();
        resolve(true);
      });
      s.once('error', reject);
      s.once('timeout', () => {
        s.destroy();
        reject(new Error('timeout'));
      });
    });
  return Promise.any([probe('127.0.0.1'), probe('::1')]).catch(() => false);
}

const alive = (pid) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function listenerPids(port) {
  const r = await run('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN']);
  return r.stdout
    .split('\n')
    .map((x) => parseInt(x, 10))
    .filter(Boolean);
}

/** Starts a detached process (own process group) with output appended to its log. */
function spawnManaged(svc, command, baseEnv = process.env) {
  const out = fs.openSync(logPath(svc.id), 'a');
  appendLog(svc.id, `\n[runner] ── start ${new Date().toLocaleString()} ──\n$ (cd ${svc.cwd || ROOT}) ${command}`);
  const child = spawn(SHELL, ['-lc', command], {
    cwd: svc.cwd || ROOT,
    env: { ...baseEnv, ...(svc.env || {}), FORCE_COLOR: '0', NO_COLOR: '1' },
    detached: true,
    stdio: ['ignore', out, out]
  });
  fs.closeSync(out);
  child.on('exit', (code, signal) => {
    const st = state.get(svc.id);
    st.lastExit = { code, signal };
    appendLog(svc.id, `[runner] process exited (code=${code}${signal ? `, signal=${signal}` : ''})`);
    if (pids[svc.id] === child.pid) {
      delete pids[svc.id];
      savePids();
    }
  });
  child.unref();
  pids[svc.id] = child.pid;
  savePids();
  return child.pid;
}

async function killGroup(pid, id) {
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
  }
  for (let i = 0; i < 20 && alive(pid); i++) await sleep(500);
  if (alive(pid)) {
    appendLog(id, '[runner] still alive after 10s — sending SIGKILL');
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }
}

// ─── Podman ─────────────────────────────────────────────────────────────

/** container name → { state, ports } */
let containers = {};
const logFollowers = new Map();

async function refreshPodman() {
  const m = await run('podman', ['machine', 'inspect', '--format', '{{.State}}'], { timeout: 10000 });
  podmanMachine = m.ok ? m.stdout.trim().split('\n')[0] || 'unknown' : 'not available';
  if (podmanMachine !== 'running') {
    containers = {};
    return;
  }
  const r = await run('podman', ['ps', '-a', '--format', 'json'], { timeout: 10000 });
  if (!r.ok) return;
  const next = {};
  try {
    for (const c of JSON.parse(r.stdout || '[]')) {
      const name = (c.Names || [])[0];
      next[name] = { state: c.State, status: c.Status };
    }
  } catch {
    return;
  }
  containers = next;
}

function followContainerLogs(name) {
  if (logFollowers.has(name)) return;
  const out = fs.openSync(logPath(name), 'a');
  const child = spawn('podman', ['logs', '-f', '--since', '5s', name], { stdio: ['ignore', out, out] });
  fs.closeSync(out);
  logFollowers.set(name, child);
  child.on('exit', () => logFollowers.delete(name));
}

// Single-flight: the boot-time start and a Run & connect all / container start share one `podman machine start`.
let podmanStarting = null;
function ensurePodmanMachine() {
  if (!podmanStarting) {
    podmanStarting = (async () => {
      await refreshPodman();
      if (podmanMachine === 'running') return true;
      if (podmanMachine === 'not available') {
        runnerLog('✗ podman not found — install it or add it to PATH');
        return false;
      }
      runnerLog('Podman machine is not running — starting it');
      const ok = await runLogged(RUNNER_LOG, 'podman', ['machine', 'start']);
      await refreshPodman();
      const up = ok && podmanMachine === 'running';
      runnerLog(up ? '✓ Podman machine running' : `✗ Podman machine did not start (${podmanMachine})`);
      return up;
    })().finally(() => (podmanStarting = null));
  }
  return podmanStarting;
}

// ─── Hoop login ─────────────────────────────────────────────────────────

const hoopLogins = () => config.services.filter((s) => s.kind === 'hoop-login');
const hoopLoggedIn = new Map(); // login id → true/false (absent = not checked yet)
const hoopCheckedAt = new Map();

/** The hoop-login a card uses: itself, or the hoop-login it dependsOn. */
const loginOf = (svc) => (svc.kind === 'hoop-login' ? svc : (svc.dependsOn || []).map((d) => services.get(d)).find((d) => d && d.kind === 'hoop-login'));

/** Env for hoop commands: a login with `hoopHome` gets its own HOME, so its config/token don't clash with dev's. */
function hoopEnv(svc, extra = {}) {
  const login = loginOf(svc);
  // The `open` shim comes first on PATH, so any browser hoop opens on its own (e.g. `hoop connect` hitting an
  // expired token) loads in the background instead of stealing focus from the app you're working in.
  const env = { ...process.env, PATH: `${SHIM_DIR}:${process.env.PATH}`, ...extra };
  if (login && login.hoopHome) env.HOME = login.hoopHome;
  return env;
}

async function refreshHoopLogin(login, force = false) {
  if (!force && Date.now() - (hoopCheckedAt.get(login.id) || 0) < 60000) return;
  hoopCheckedAt.set(login.id, Date.now());
  const r = await run(HOOP, ['admin', 'get', 'connections'], { timeout: 15000, env: hoopEnv(login) });
  hoopLoggedIn.set(login.id, r.ok);
  if (r.ok) autoLoginTried.delete(login.id);
}

const refreshHoopLogins = (force = false) => Promise.all(hoopLogins().map((l) => refreshHoopLogin(l, force)));

/** Points an isolated hoop HOME at its gateway (`hoop login` alone would ask for the URL). Re-runs `hoop config create`
 *  when the config is missing, empty or points at another gateway. */
async function ensureHoopConfig(login) {
  if (!login.hoopHome) return;
  const file = path.join(login.hoopHome, '.hoop', 'config.toml');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (current.includes(login.apiUrl)) return;
  fs.mkdirSync(login.hoopHome, { recursive: true });
  await runLogged(login.id, HOOP, ['config', 'create', '--api-url', login.apiUrl], { env: hoopEnv(login) });
}

// ─── Hoop auto-reconnect ────────────────────────────────────────────────
// Every tunnel seen up is "wanted" until you stop it from the runner. A wanted tunnel that goes down (hoop exits on
// gateway timeouts / RST_STREAM / expired tokens) is reconnected with backoff; if the session expired, the browser
// login is opened once and the tunnels follow once it succeeds. Kept in memory only: after a runner restart, the
// tunnels already up are adopted, so a fresh start never pops browser logins for tunnels you weren't using.

const hoopWanted = new Set();
function setWanted(id, on) {
  if (hoopWanted.has(id) === on) return;
  on ? hoopWanted.add(id) : hoopWanted.delete(id);
  reconnects.delete(id);
}

const RECONNECT_DELAYS = [2, 5, 10, 20, 30, 60]; // seconds; stays at the last one
/** id → { attempts, nextAt, note } */
const reconnects = new Map();
const reconnecting = new Set(); // attempts in flight
const autoLoginTried = new Set(); // login ids whose browser login was already opened since the session expired

async function reconnectHoop(svc) {
  const id = svc.id;
  const r = reconnects.get(id) || { attempts: 0, nextAt: 0 };
  reconnects.set(id, r);
  const login = loginOf(svc);
  if (r.attempts === 0 && login) await refreshHoopLogin(login, true); // first try after a drop: is the session still good?
  if (login && !hoopLoggedIn.get(login.id)) {
    r.nextAt = Date.now() + 5000; // re-checked cheaply; a successful login refreshes the status immediately
    if (config.hoopAutoLogin !== false && !autoLoginTried.has(login.id) && !state.get(login.id).busy) {
      autoLoginTried.add(login.id);
      r.note = `${login.name} expired — signing in in the background…`;
      appendLog(id, `[runner] ${r.note}`);
      runnerLog(`${svc.name} dropped: ${login.name} expired — signing in in the background, will reconnect after`);
      startBackgroundLogin(login)
        .then((ok) =>
          runnerLog(ok ? `✓ ${login.name} renewed in the background` : `✗ ${login.name} sign-in did not finish — log in from its card to reconnect`)
        )
        .catch((e) => runnerLog(`✗ ${login.name} background sign-in: ${e.message}`));
    } else if (!state.get(login.id).busy) {
      r.note = `${login.name} expired — log in to reconnect`;
    }
    return;
  }
  r.attempts++;
  r.note = `Connection dropped — reconnecting (attempt ${r.attempts})…`;
  const delay = RECONNECT_DELAYS[Math.min(r.attempts, RECONNECT_DELAYS.length) - 1];
  r.nextAt = Date.now() + delay * 1000;
  appendLog(id, `[runner] connection dropped — reconnecting (attempt ${r.attempts})`);
  if (r.attempts === 1) runnerLog(`${svc.name} dropped — reconnecting`);
  if (hoopWanted.has(id)) await startService(id); // not stopped meanwhile
}

/** Runs after each status refresh: kicks a reconnect for every wanted tunnel that is down. */
function superviseHoop() {
  for (const id of hoopWanted) {
    const svc = services.get(id);
    const st = state.get(id);
    const r = reconnects.get(id);
    if (st.status === 'running') {
      if (r && r.attempts) runnerLog(`✓ ${svc.name} reconnected`);
      if (r) reconnects.delete(id);
      continue;
    }
    if (st.busy || st.pid || st.waitingFor || ensuring.has(id) || reconnecting.has(id)) continue;
    if (r && Date.now() < r.nextAt) continue;
    reconnecting.add(id);
    reconnectHoop(svc)
      .catch((e) => appendLog(id, `[runner] reconnect failed: ${e.message}`))
      .finally(() => reconnecting.delete(id));
  }
}

// Browser logins share hoop's callback port (:3587), so only one runs at a time.
let loginQueue = Promise.resolve();

// After a browser login, close hoop's "You're logged-in!" tab (served by the CLI on :3587) and bring the
// runner tab back to the front. Chrome only; macOS asks once for permission to control Chrome.
const RETURN_TO_RUNNER = `
on run argv
  set runnerPort to item 1 of argv
  if application "Google Chrome" is not running then return "Chrome not running"
  tell application "Google Chrome"
    repeat with wi from (count of windows) to 1 by -1
      repeat with ti from (count of tabs of window wi) to 1 by -1
        set u to URL of tab ti of window wi
        if u starts with "http://127.0.0.1:3587" or u starts with "http://localhost:3587" then close tab ti of window wi
      end repeat
    end repeat
    repeat with wi from 1 to (count of windows)
      repeat with ti from 1 to (count of tabs of window wi)
        set u to URL of tab ti of window wi
        if u starts with ("http://localhost:" & runnerPort) or u starts with ("http://127.0.0.1:" & runnerPort) then
          set w to window wi
          set active tab index of w to ti
          set index of w to 1
          activate
          return "runner tab focused"
        end if
      end repeat
    end repeat
  end tell
  return "no runner tab open"
end run`;

function returnToRunnerTab() {
  return new Promise((resolve) => {
    const child = execFile('osascript', ['-', String(config.port)], { timeout: 15000 }, (err, stdout, stderr) =>
      resolve(err ? `could not switch tabs: ${String(stderr).trim() || err.message}` : String(stdout).trim())
    );
    child.stdin.end(RETURN_TO_RUNNER);
  });
}

// ─── Launchers (editors + terminals) ────────────────────────────────────
// Editors come from config.ides; terminals are found on disk. Each gets its real macOS icon, converted once to PNG.

const APP_DIRS = ['/Applications', path.join(os.homedir(), 'Applications'), '/Applications/Utilities', '/System/Applications', '/System/Applications/Utilities'];
const TERMINALS = [
  ['terminal', 'Terminal', 'Terminal'],
  ['warp', 'Warp', 'Warp'],
  ['iterm', 'iTerm', 'iTerm'],
  ['ghostty', 'Ghostty', 'Ghostty'],
  ['wezterm', 'WezTerm', 'WezTerm'],
  ['kitty', 'kitty', 'kitty'],
  ['alacritty', 'Alacritty', 'Alacritty'],
  ['hyper', 'Hyper', 'Hyper'],
  ['tabby', 'Tabby', 'Tabby']
];
const ICON_DIR = path.join(LOG_DIR, '.icons');

/** Full path of an installed `<name>.app`, or null. */
function appPath(name) {
  for (const dir of APP_DIRS) {
    const p = path.join(dir, `${name}.app`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** id → { label, app, path, terminal? } — only what is installed. Rebuilt on each /api/config, so new installs show up. */
function launchers() {
  const out = {};
  for (const [id, ide] of Object.entries(config.ides || {})) {
    const p = appPath(ide.app);
    if (p) out[id] = { ...ide, path: p };
  }
  for (const [id, label, app] of TERMINALS) {
    const p = appPath(app);
    if (p) out[id] = { label, app, path: p, terminal: true };
  }
  return out;
}

/** PNG of an app's icon (cached under logs/.icons), or null if it has no .icns. */
async function appIcon(id, appDir) {
  const png = path.join(ICON_DIR, `${id}.png`);
  if (fs.existsSync(png)) return png;
  const r = await run('plutil', ['-extract', 'CFBundleIconFile', 'raw', path.join(appDir, 'Contents/Info.plist')]);
  let name = r.ok ? r.stdout.trim() : 'AppIcon';
  if (!name.endsWith('.icns')) name += '.icns';
  const icns = path.join(appDir, 'Contents/Resources', name);
  if (!fs.existsSync(icns)) return null;
  fs.mkdirSync(ICON_DIR, { recursive: true });
  const ok = (await run('sips', ['-s', 'format', 'png', '-Z', '96', icns, '--out', png])).ok;
  return ok && fs.existsSync(png) ? png : null;
}

// ─── Background hoop login ──────────────────────────────────────────────
// For auto-reconnects: `hoop login` starts the browser with `open <url>`. A shim `open` hands that URL to the runner,
// which loads it in a background Chrome tab (no focus change). SSO usually completes there on its own; only when it
// needs you (fingerprint / password) is that tab brought to the front — and afterwards you're sent back to the app you
// were in.

const SHIM_DIR = path.join(LOG_DIR, '.shim');
fs.mkdirSync(SHIM_DIR, { recursive: true });
fs.writeFileSync(
  path.join(SHIM_DIR, 'open'),
  '#!/bin/sh\n# Written by tt-local-runner: hands the hoop login URL to the runner, or opens it without taking focus.\n' +
    'if [ -n "$TT_LOGIN_URL_FILE" ]; then printf \'%s\' "$1" > "$TT_LOGIN_URL_FILE"; exit 0; fi\n' +
    'if [ -n "$TT_OPEN_FOREGROUND" ]; then exec /usr/bin/open "$@"; fi\nexec /usr/bin/open -g "$@"\n',
  { mode: 0o755 }
);
const QUIET_LOGIN_MS = 12000; // longer than this = the sign-in page is waiting for you
const LOGIN_GIVE_UP_MS = 5 * 60000;

function osa(script, args = []) {
  return new Promise((resolve) => {
    const child = execFile('osascript', ['-', ...args], { timeout: 15000 }, (err, stdout) => resolve(err ? null : String(stdout).trim()));
    child.stdin.end(script);
  });
}

const CHROME_BG_TAB = `
on run argv
  if application "Google Chrome" is not running then return ""
  tell application "Google Chrome"
    if (count of windows) = 0 then return ""
    set w to window 1
    set keep to active tab index of w
    set t to make new tab at end of tabs of w with properties {URL:(item 1 of argv)}
    set active tab index of w to keep
    return (id of t) as text
  end tell
end run`;

const CHROME_TAB = `
on run argv
  set tid to (item 1 of argv) as integer
  set mode to item 2 of argv
  tell application "Google Chrome"
    repeat with w in windows
      set i to 0
      repeat with t in tabs of w
        set i to i + 1
        if (id of t) = tid then
          if mode is "close" then
            close t
          else
            set active tab index of w to i
            set index of w to 1
            activate
          end if
          return "ok"
        end if
      end repeat
    end repeat
  end tell
  return "missing"
end run`;

const CHROME_TAB_URL = `
on run argv
  set tid to (item 1 of argv) as integer
  tell application "Google Chrome"
    repeat with w in windows
      repeat with t in tabs of w
        if (id of t) = tid then return URL of t
      end repeat
    end repeat
  end tell
  return ""
end run`;

// Identity-provider pages: a background tab still sitting on one of these is waiting for you (passkey / password / MFA).
const IDP_PAGE = /^https:\/\/(login\.microsoftonline\.com|login\.live\.com|login\.windows\.net|[\w.-]*okta\.com|accounts\.google\.com|[\w.-]*auth0\.com)\//i;

/** Seconds since your last keystroke / mouse move (macOS HID idle time; no permission needed). */
async function idleSeconds() {
  const m = (await run('ioreg', ['-c', 'IOHIDSystem', '-d', '4', '-r', '-k', 'HIDIdleTime'])).stdout.match(/"HIDIdleTime"\s*=\s*(\d+)/);
  return m ? Number(m[1]) / 1e9 : Infinity;
}

const CLOSE_CALLBACK_TABS = `
tell application "Google Chrome"
  repeat with w in windows
    repeat with ti from (count of tabs of w) to 1 by -1
      set u to URL of tab ti of w
      if u starts with "http://127.0.0.1:3587" or u starts with "http://localhost:3587" then close tab ti of w
    end repeat
  end repeat
end tell`;

/** Bundle id of the app you're in right now (no permission prompt needed). */
async function frontApp() {
  const asn = (await run('lsappinfo', ['front'])).stdout.trim();
  if (!asn) return null;
  const m = (await run('lsappinfo', ['info', '-only', 'bundleid', asn])).stdout.match(/bundleID="([^"]+)"/i);
  return m ? m[1] : null;
}

const notify = (title, text) =>
  osa(`on run argv\n display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"\nend run`, [title, text]);

/** Logs `login` in without taking focus; resolves true when the session is valid again. */
async function backgroundLogin(login) {
  const st = state.get(login.id);
  const urlFile = path.join(LOG_DIR, `.login-url-${login.id}`);
  fs.writeFileSync(urlFile, '');
  await ensureHoopConfig(login);
  st.loginNote = 'Signing in quietly in the background…';
  appendLog(login.id, `[runner] session expired — signing in quietly in a background tab`);
  appendLog(login.id, `$ ${HOOP} login`);

  const child = spawn(HOOP, ['login'], { env: hoopEnv(login, { TT_LOGIN_URL_FILE: urlFile }) });
  child.stdout.on('data', (d) => appendLog(login.id, d.toString()));
  child.stderr.on('data', (d) => appendLog(login.id, d.toString()));
  const exited = new Promise((resolve) => {
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
  const giveUp = setTimeout(() => child.kill(), LOGIN_GIVE_UP_MS);

  // Wait for hoop to hand over the sign-in URL (or to fail before it gets there).
  let url = '';
  for (let i = 0; i < 60 && !url; i++) {
    const done = await Promise.race([exited.then(() => true), sleep(250).then(() => false)]);
    url = fs.readFileSync(urlFile, 'utf8').trim();
    if (done && !url) break;
  }

  let tab = null;
  if (url) {
    tab = (await osa(CHROME_BG_TAB, [url])) || null;
    if (!tab) await run('open', ['-g', url]); // Chrome not open — let the default browser load it without focus
    // Give SSO time to finish on its own. With a tab we can see where it is: only a tab still parked on the
    // identity provider's page after QUIET_LOGIN_MS is waiting for you; anything else is just slow, so keep waiting.
    const started = Date.now();
    let needsYou = false;
    while (!(await Promise.race([exited.then(() => true), sleep(1000).then(() => false)]))) {
      if (Date.now() - started < QUIET_LOGIN_MS) continue;
      if (!tab) { needsYou = true; break; }
      const at = (await osa(CHROME_TAB_URL, [tab])) || '';
      if (IDP_PAGE.test(at) || Date.now() - started > 60000) { needsYou = true; break; }
    }
    if (needsYou) {
      // Tell you first, and never yank focus mid-typing: the tab comes forward once you pause for a moment.
      st.loginNote = 'Needs you — confirm sign-in in the browser';
      appendLog(login.id, '[runner] sign-in needs you (fingerprint / password) — will bring the tab forward when you pause typing');
      runnerLog(`${login.name}: sign-in needs you (fingerprint / password)`);
      notify('Hoop sign-in needs you', `${login.name}: the sign-in tab opens when you pause — confirm with your fingerprint or password.`);
      let done = false;
      while (!(done = await Promise.race([exited.then(() => true), sleep(500).then(() => false)])) && (await idleSeconds()) < 2.5);
      if (!done) {
        const prev = await frontApp();
        if (tab) await osa(CHROME_TAB, [tab, 'focus']);
        else await run('open', [url]);
        const ok = await exited;
        if (ok && prev && prev !== 'com.google.Chrome') await run('open', ['-b', prev]); // back to where you were
      }
    }
  }
  const ok = await exited;
  clearTimeout(giveUp);
  if (tab) await osa(CHROME_TAB, [tab, 'close']);
  await osa(CLOSE_CALLBACK_TABS);
  st.loginNote = null;
  await refreshHoopLogin(login, true);
  return !!hoopLoggedIn.get(login.id);
}

/** Queues a background login for `login` (one browser login at a time — they share hoop's :3587 callback). */
function startBackgroundLogin(login) {
  const st = state.get(login.id);
  st.busy = true;
  const p = loginQueue.then(() => backgroundLogin(login)).finally(() => (st.busy = false));
  loginQueue = p.catch(() => {});
  return p;
}

// ─── Git ────────────────────────────────────────────────────────────────

/** cwd → { branch, added, deleted } — uncommitted changes (staged + unstaged) vs HEAD. */
const gitInfo = new Map();

async function refreshGit() {
  const cwds = [...new Set(config.services.filter((s) => s.cwd).map((s) => s.cwd))];
  await Promise.all(
    cwds.map(async (cwd) => {
      let b = await run('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 10000 });
      if (!b.ok) return gitInfo.delete(cwd);
      let branch = b.stdout.trim();
      if (branch === 'HEAD') branch = `detached @ ${(await run('git', ['-C', cwd, 'rev-parse', '--short', 'HEAD'])).stdout.trim()}`;
      const d = await run('git', ['-C', cwd, 'diff', 'HEAD', '--shortstat'], { timeout: 20000 });
      const num = (re) => Number((d.stdout.match(re) || [])[1] || 0);
      gitInfo.set(cwd, { branch, added: num(/(\d+) insertion/), deleted: num(/(\d+) deletion/) });
    })
  );
}

// ─── Status ─────────────────────────────────────────────────────────────

async function computeStatus(svc) {
  const st = state.get(svc.id);
  const portsUp = svc.ports ? await Promise.all(svc.ports.map(portOpen)) : [];
  st.ports = (svc.ports || []).map((p, i) => ({ port: p, open: portsUp[i] }));
  const allUp = portsUp.length > 0 && portsUp.every(Boolean);
  const anyUp = portsUp.some(Boolean);

  if (st.waitingFor) return set(st, 'starting', `Waiting for ${st.waitingFor}…`);

  if (svc.kind === 'hoop-login') {
    if (st.busy) return set(st, 'starting', st.loginNote || 'Waiting for browser login…');
    if (!hoopLoggedIn.has(svc.id)) return set(st, 'starting', 'Checking…');
    return hoopLoggedIn.get(svc.id) ? set(st, 'running', 'Logged in') : set(st, 'stopped', 'Not logged in');
  }

  if (svc.kind === 'container') {
    st.containers = svc.containers.map(({ name }) => {
      const c = containers[name];
      const cs = !c ? 'missing' : c.state;
      if (cs === 'running') followContainerLogs(name);
      return { name, state: cs, status: c ? c.status || c.state : 'not found' };
    });
    if (podmanMachine !== 'running') return set(st, 'stopped', `Podman machine ${podmanMachine}`);
    const missing = st.containers.filter((c) => c.state === 'missing');
    if (missing.length) return set(st, 'failed', `Not found: ${missing.map((c) => c.name).join(', ')}`);
    const up = st.containers.filter((c) => c.state === 'running').length;
    const total = st.containers.length;
    if (up === total) return set(st, allUp ? 'running' : 'starting', allUp ? `All ${total} running` : 'Waiting for ports…');
    if (up > 0 || st.busy) return set(st, 'starting', `${up}/${total} running`);
    return set(st, 'stopped', 'Stopped');
  }

  // hoop + process: port-driven
  const pid = pids[svc.id];
  st.pid = alive(pid) ? pid : null;
  st.managed = !!st.pid;
  st.reconnecting = false;
  if (allUp) {
    if (svc.kind === 'hoop') setWanted(svc.id, true);
    return set(st, 'running', st.managed ? 'Running' : 'Running (started outside runner)');
  }
  if (st.pid) return set(st, 'starting', anyUp ? 'Partially up…' : 'Starting…');
  if (st.busy) return set(st, 'starting', 'Starting…');
  if (svc.kind === 'hoop' && hoopWanted.has(svc.id)) {
    st.reconnecting = true;
    const login = loginOf(svc);
    const loginNote = login && state.get(login.id).loginNote;
    return set(st, 'starting', loginNote ? `${login.name}: ${loginNote}` : (reconnects.get(svc.id) || {}).note || 'Connection dropped — reconnecting…');
  }
  if (st.lastExit && st.lastExit.code !== 0 && st.lastExit.signal == null) {
    return set(st, 'failed', `Exited with code ${st.lastExit.code} — check log`);
  }
  return set(st, 'stopped', anyUp ? 'Partially up (outside runner)' : 'Stopped');
}

function set(st, status, message) {
  st.status = status;
  st.message = message;
}

function snapshot() {
  return {
    type: 'status',
    podmanMachine,
    runAllActive,
    mongo: { port: SWITCH.port, target: mongoTarget, connections: proxied.size, error: proxyError },
    services: config.services.map((s) => {
      const st = state.get(s.id);
      return {
        id: s.id,
        status: st.status,
        message: st.message,
        ports: st.ports || [],
        containers: st.containers,
        git: s.cwd ? gitInfo.get(s.cwd) : undefined,
        build: builds[s.id],
        pid: st.pid,
        busy: st.busy
      };
    })
  };
}

async function refreshAll() {
  await Promise.all([refreshPodman(), refreshHoopLogins()]);
  await Promise.all(config.services.map(computeStatus));
  superviseHoop();
  broadcast(snapshot());
}

// ─── Actions ────────────────────────────────────────────────────────────

async function startService(id) {
  const svc = services.get(id);
  const st = state.get(id);
  if (!svc) throw new Error(`Unknown service ${id}`);
  await computeStatus(svc);
  if (st.status === 'running' || (st.status === 'starting' && !st.busy && !st.reconnecting)) return;
  st.busy = true;
  st.lastExit = null;
  try {
    switch (svc.kind) {
      case 'hoop-login': {
        const login = loginQueue.then(async () => {
          await ensureHoopConfig(svc);
          appendLog(id, '[runner] opening browser for hoop login…');
          await runLogged(id, HOOP, ['login'], { env: hoopEnv(svc, { TT_OPEN_FOREGROUND: '1' }) }); // you clicked Log in
          await refreshHoopLogin(svc, true);
          if (hoopLoggedIn.get(id)) {
            await sleep(1500); // let the success page show briefly
            runnerLog(`${svc.name} done — ${await returnToRunnerTab()}`);
          }
        });
        loginQueue = login.catch(() => {});
        await login;
        break;
      }
      case 'hoop':
        spawnManaged(svc, `exec "${HOOP}" connect ${svc.connection}${svc.args ? ' ' + svc.args : ''}`, hoopEnv(svc));
        break;
      case 'container':
        if (!(await ensurePodmanMachine())) throw new Error('Podman machine could not be started');
        await Promise.all(svc.containers.map((c) => runLogged(c.name, 'podman', ['start', c.name])));
        break;
      case 'process':
        spawnManaged(svc, svc.cmd);
        break;
    }
  } finally {
    st.busy = false;
  }
}

async function stopService(id) {
  const svc = services.get(id);
  const st = state.get(id);
  if (!svc) throw new Error(`Unknown service ${id}`);
  if (st.waitingFor) {
    st.startToken = null; // cancels a start that is still waiting on its dependencies
    st.waitingFor = null;
    appendLog(id, '[runner] start cancelled');
    return;
  }
  // Stopped on purpose: don't reconnect it (and after a logout, none of that login's tunnels).
  if (svc.kind === 'hoop') setWanted(id, false);
  if (svc.kind === 'hoop-login') for (const t of config.services) if (t.kind === 'hoop' && loginOf(t) === svc) setWanted(t.id, false);
  st.busy = true;
  try {
    if (svc.kind === 'hoop-login') {
      await runLogged(id, HOOP, ['logout'], { env: hoopEnv(svc) });
      await refreshHoopLogin(svc, true);
      return;
    }
    if (svc.kind === 'container') {
      await Promise.all(svc.containers.map((c) => runLogged(c.name, 'podman', ['stop', c.name])));
      return;
    }
    const pid = pids[id];
    if (alive(pid)) {
      appendLog(id, `[runner] stopping process group ${pid}`);
      await killGroup(pid, id);
    }
    delete pids[id];
    savePids();
    // Anything still listening was started outside the runner — stop it by port.
    for (const port of svc.ports || []) {
      for (const p of await listenerPids(port)) {
        appendLog(id, `[runner] port ${port} still held by pid ${p} (started outside runner) — stopping it`);
        await killGroup(p, id);
      }
    }
    st.lastExit = null;
  } finally {
    st.busy = false;
  }
}

async function buildService(id) {
  const svc = services.get(id);
  if (!svc || !svc.build) throw new Error(`${id} has no build command`);
  const st = state.get(id);
  if (builds[id] && builds[id].status === 'running') throw new Error(`${svc.name} is already building`);
  st.busy = true;
  builds[id] = { status: 'running', startedAt: Date.now() };
  saveBuilds();
  broadcast(snapshot());
  let ok = false;
  try {
    appendLog(id, `\n[runner] ── build ${new Date().toLocaleString()} ──`);
    ok = await runLogged(id, SHELL, ['-lc', svc.build], { cwd: svc.cwd, env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' } });
    appendLog(id, ok ? '[runner] ✓ build passed' : '[runner] ✗ build FAILED');
    runnerLog(`${ok ? '✓' : '✗'} ${svc.name} build ${ok ? 'passed' : 'failed'}`);
  } finally {
    builds[id] = { ...builds[id], status: ok ? 'passed' : 'failed', finishedAt: Date.now() };
    saveBuilds();
    st.busy = false;
  }
}

const startTimeout = (s) => s.startTimeoutSec || (s.kind === 'hoop-login' ? 300 : 90);

/** id → promise that resolves once that service is up (shared, so a dependency is only started once). */
const ensuring = new Map();

function ensureUp(id) {
  if (ensuring.has(id)) return ensuring.get(id);
  const svc = services.get(id);
  const p = (async () => {
    await computeStatus(svc);
    if (state.get(id).status === 'running') return;
    await startWithDeps(id);
    if (!(await waitFor(id, startTimeout(svc)))) throw new Error(`${svc.name} did not come up — see its log`);
  })().finally(() => ensuring.delete(id));
  ensuring.set(id, p);
  return p;
}

/**
 * Starts every `dependsOn` service first (waiting until each is up), then the service itself.
 * `optionalDeps` are started and waited for the same way, but a failure there doesn't block the start.
 */
async function startWithDeps(id) {
  const svc = services.get(id);
  if (!svc) throw new Error(`Unknown service ${id}`);
  const optional = svc.optionalDeps || [];
  const deps = [...depsOf(svc), ...optional];
  if (deps.length) {
    const st = state.get(id);
    const token = (st.startToken = {});
    const pending = [];
    for (const d of deps) {
      await computeStatus(services.get(d));
      if (state.get(d).status !== 'running') pending.push(d);
    }
    if (pending.length) {
      const names = pending.map((d) => services.get(d).name).join(', ');
      st.waitingFor = names;
      appendLog(id, `[runner] waiting for ${names}`);
      runnerLog(`${svc.name} needs ${names} — starting them first`);
      refreshAll();
      try {
        await Promise.all(
          pending.map((d) =>
            optional.includes(d)
              ? ensureUp(d).catch((e) => appendLog(id, `[runner] optional ${services.get(d).name} unavailable (${e.message}) — continuing`))
              : ensureUp(d)
          )
        );
      } catch (e) {
        appendLog(id, `[runner] ✗ ${e.message} — not starting`);
        throw e;
      } finally {
        if (st.startToken === token) st.waitingFor = null;
      }
      if (st.startToken !== token) return; // stopped while waiting
      appendLog(id, '[runner] dependencies are up');
    }
  }
  await startService(id);
}

async function waitFor(id, timeoutSec) {
  const svc = services.get(id);
  const deadline = Date.now() + timeoutSec * 1000;
  // Give a just-spawned process a moment before judging it.
  await sleep(1500);
  while (Date.now() < deadline) {
    await computeStatus(svc);
    const st = state.get(id);
    if (st.status === 'running') return true;
    if (st.status === 'failed') return false;
    if (svc.kind === 'process' || svc.kind === 'hoop') {
      if (!st.pid && !st.busy) return false; // process died before its port opened
    }
    await sleep(2000);
  }
  return false;
}

async function runAll(ids) {
  if (runAllActive) throw new Error('Run all is already in progress');
  runAllActive = true;
  broadcast(snapshot());
  const wanted = new Set(ids && ids.length ? ids : config.services.map((s) => s.id));
  const stages = [...new Set(config.services.map((s) => s.stage))].sort((a, b) => a - b);
  runnerLog(`Run & connect all: ${[...wanted].join(', ')}`);
  // A failed hoop login only skips the cards that need that session (dev and QA are independent).
  const failedLogins = new Set();
  const needs = (svc, dep, seen = new Set()) =>
    depsOf(svc).some((d) => d === dep || (!seen.has(d) && seen.add(d) && needs(services.get(d), dep, seen)));
  try {
    for (const stage of stages) {
      const batch = config.services.filter((s) => {
        if (s.stage !== stage || !wanted.has(s.id)) return false;
        const lost = [...failedLogins].find((l) => needs(s, l));
        if (lost) runnerLog(`– ${s.name} skipped: ${services.get(lost).name} failed`);
        return !lost;
      });
      if (!batch.length) continue;
      runnerLog(`Stage ${stage}: ${batch.map((s) => s.name).join(', ')}`);
      if (batch.some((s) => s.kind === 'container') && !(await ensurePodmanMachine())) {
        runnerLog('✗ Podman machine is not running — skipping containers');
        continue;
      }
      await Promise.all(
        batch.map(async (s) => {
          try {
            await startWithDeps(s.id);
            const ok = await waitFor(s.id, startTimeout(s));
            runnerLog(`${ok ? '✓' : '✗'} ${s.name}${ok ? ' is up' : ' did not come up — see its log'}`);
            if (!ok && s.kind === 'hoop-login') failedLogins.add(s.id);
          } catch (e) {
            runnerLog(`✗ ${s.name}: ${e.message}`);
            if (s.kind === 'hoop-login') failedLogins.add(s.id);
          }
        })
      );
    }
    runnerLog('Run & connect all finished');
  } finally {
    runAllActive = false;
    refreshAll();
  }
}

async function stopAll(ids) {
  const wanted = new Set(ids && ids.length ? ids : config.services.map((s) => s.id));
  for (const l of hoopLogins()) wanted.delete(l.id); // keep the SSO sessions; log out explicitly from their cards
  const stages = [...new Set(config.services.map((s) => s.stage))].sort((a, b) => b - a);
  runnerLog('Stop / disconnect all');
  for (const stage of stages) {
    const batch = config.services.filter((s) => s.stage === stage && wanted.has(s.id));
    await Promise.all(
      batch.map(async (s) => {
        await computeStatus(s);
        if (state.get(s.id).status === 'stopped') return;
        try {
          await stopService(s.id);
          runnerLog(`■ ${s.name} stopped`);
        } catch (e) {
          runnerLog(`✗ ${s.name}: ${e.message}`);
        }
      })
    );
  }
  runnerLog('Stop / disconnect all finished');
  refreshAll();
}

// ─── App DB forwarder ───────────────────────────────────────────────────

/** Open client ↔ tunnel socket pairs, dropped on a switch so the app's driver reconnects to the new DB. */
const proxied = new Set();
let proxyError = null;
let lastDownWarn = 0;

const proxy = net.createServer((client) => {
  const svc = services.get(mongoTarget);
  // `localhost` + autoSelectFamily reaches the tunnel whether hoop bound 127.0.0.1 or ::1.
  const upstream = net.connect({ host: 'localhost', port: svc.ports[0], autoSelectFamily: true });
  const pair = { client, upstream };
  proxied.add(pair);
  const close = () => {
    client.destroy();
    upstream.destroy();
    proxied.delete(pair);
  };
  upstream.once('error', (e) => {
    if (Date.now() - lastDownWarn > 30000) {
      lastDownWarn = Date.now();
      runnerLog(`✗ App DB :${SWITCH.port} → ${svc.name} (:${svc.ports[0]}) unreachable (${e.code || e.message}) — connect that tunnel`);
    }
    close();
  });
  client.once('error', close);
  client.once('close', close);
  upstream.once('close', close);
  client.pipe(upstream).pipe(client);
});
proxy.on('error', (e) => {
  proxyError = e.code === 'EADDRINUSE' ? `port ${SWITCH.port} is already in use` : e.message;
  runnerLog(`✗ App DB forwarder could not start: ${proxyError}`);
});
proxy.listen(SWITCH.port, '127.0.0.1', () =>
  runnerLog(`App DB :${SWITCH.port} → ${services.get(mongoTarget).name} (:${services.get(mongoTarget).ports[0]})`)
);

function switchMongo(id) {
  const svc = services.get(id);
  if (!mongoTargets.includes(svc)) throw new Error(`${id} is not a MongoDB tunnel`);
  const prev = mongoTarget;
  mongoTarget = id;
  fs.writeFileSync(TARGET_FILE, JSON.stringify({ target: id }, null, 2));
  const dropped = proxied.size;
  for (const { client, upstream } of [...proxied]) {
    client.destroy();
    upstream.destroy();
  }
  proxied.clear();
  if (prev !== id) {
    runnerLog(
      `App DB :${SWITCH.port} → ${svc.name} (:${svc.ports[0]})` +
        (dropped ? ` — dropped ${dropped} open connection(s); restart running services to clear cached data` : '')
    );
  }
  return ensureUp(id); // connect the tunnel (and its hoop login) if it isn't up yet
}

// ─── HTTP ───────────────────────────────────────────────────────────────

const clients = new Set();
function broadcast(msg) {
  const data = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of clients) res.write(data);
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        resolve({});
      }
    });
  });
}

const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};

/** Fire-and-forget: the UI follows progress through SSE. */
function kick(res, promise, label) {
  promise.catch((e) => runnerLog(`✗ ${label}: ${e.message}`)).finally(refreshAll);
  json(res, 202, { ok: true });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(path.join(ROOT, 'public/index.html')).pipe(res);
  }

  if (req.method === 'GET' && p === '/api/config') {
    return json(res, 200, {
      sections: config.sections,
      ides: Object.fromEntries(Object.entries(launchers()).map(([id, l]) => [id, { label: l.label, terminal: !!l.terminal }])),
      mongoSwitch: { ...SWITCH, targets: mongoTargets.map((s) => s.id) },
      services: config.services.map(({ cmd, env, ...rest }) => rest)
    });
  }

  if (req.method === 'POST' && p === '/api/mongo-target') {
    const { id } = await readBody(req);
    if (!mongoTargets.some((s) => s.id === id)) return json(res, 400, { error: `${id} is not a MongoDB tunnel` });
    return kick(res, switchMongo(id), `App DB → ${services.get(id).name}`);
  }

  if (req.method === 'GET' && p === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  const logMatch = p.match(/^\/api\/logs\/([\w-]+)$/);
  if (logMatch) {
    const id = logMatch[1];
    if (req.method === 'GET') return json(res, 200, { id, text: readTail(id) });
    if (req.method === 'DELETE') {
      fs.writeFileSync(logPath(id), '');
      return json(res, 200, { ok: true });
    }
  }

  if (req.method === 'POST' && p === '/api/run-all') {
    const body = await readBody(req);
    if (runAllActive) return json(res, 409, { error: 'Run all is already in progress' });
    return kick(res, runAll(body.ids), 'Run all');
  }
  if (req.method === 'POST' && p === '/api/stop-all') {
    const body = await readBody(req);
    return kick(res, stopAll(body.ids), 'Stop all');
  }

  const iconMatch = p.match(/^\/api\/app-icon\/([\w-]+)$/);
  if (req.method === 'GET' && iconMatch) {
    const l = launchers()[iconMatch[1]];
    const png = l && (await appIcon(iconMatch[1], l.path));
    if (!png) return json(res, 404, { error: 'No icon' });
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400' });
    return fs.createReadStream(png).pipe(res);
  }

  const openMatch = p.match(/^\/api\/services\/([\w-]+)\/open\/([\w-]+)$/);
  if (req.method === 'POST' && openMatch) {
    const [, id, ideId] = openMatch;
    const svc = services.get(id);
    const ide = launchers()[ideId];
    if (!svc || !svc.cwd) return json(res, 404, { error: `${id} has no project folder` });
    if (!ide) return json(res, 404, { error: `Unknown editor ${ideId}` });
    const r = await run('open', ['-a', ide.app, svc.cwd], { timeout: 15000 });
    if (!r.ok) return json(res, 500, { error: `Could not open ${svc.cwd} in ${ide.label}: ${r.stderr.trim() || 'open failed'}` });
    runnerLog(`Opened ${svc.name} in ${ide.label}`);
    return json(res, 200, { ok: true });
  }

  const action = p.match(/^\/api\/services\/([\w-]+)\/(start|stop|restart|build)$/);
  if (req.method === 'POST' && action) {
    const [, id, verb] = action;
    if (!services.has(id)) return json(res, 404, { error: `Unknown service ${id}` });
    const name = services.get(id).name;
    const job =
      verb === 'start'
        ? startWithDeps(id)
        : verb === 'stop'
          ? stopService(id)
          : verb === 'build'
            ? buildService(id)
            : stopService(id).then(() => startWithDeps(id));
    return kick(res, job, `${verb} ${name}`);
  }

  json(res, 404, { error: 'Not found' });
});

server.listen(config.port, '127.0.0.1', () => {
  runnerLog(`Runner started on http://localhost:${config.port}`);
  console.log(`TT Local Runner → http://localhost:${config.port}`);
  // Bring the Podman machine up with the runner (set `startPodmanMachine: false` in config.js to skip).
  if (config.startPodmanMachine !== false) {
    console.log('Checking Podman machine…');
    ensurePodmanMachine()
      .then((up) => console.log(up ? 'Podman machine running' : `Podman machine not started (${podmanMachine}) — see the Runner log`))
      .catch((e) => console.log(`Podman machine start failed: ${e.message}`));
  }
});

setInterval(pumpLogs, 500);
setInterval(() => refreshAll().catch(() => {}), 3000);
setInterval(() => refreshGit().catch(() => {}), 10000);
refreshGit().catch(() => {});
refreshAll().catch(() => {});
