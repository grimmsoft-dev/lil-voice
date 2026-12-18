// LilVoice - main process.
// Finds the other computer on the network, carries call set-up messages, and
// serves the pages that OBS loads to get each person's voice as its own source.
// The sound itself travels directly between the two apps (WebRTC, in ui.js).

const { app, BrowserWindow, ipcMain, clipboard, Menu } = require('electron');
const http = require('http');
const dgram = require('dgram');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE_PORT = 8487;
const DISCOVERY_PORT = 8488;
const PORT_SPAN = 21;
const instanceId = crypto.randomBytes(8).toString('hex');

// Give the other computer our real network address so sound goes direct.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

let win;
let port = BASE_PORT;
let busy = false; // ringing, calling or in a call
let nextId = 1;
const streams = new Map(); // id -> open event stream (a caller, or an OBS page)

// ---------- helpers ----------

function lanAddress() {
  const skip = /virtual|vethernet|vmware|vbox|wsl|hyper-v|loopback|bluetooth|tailscale|zerotier/i;
  let fallback = null;
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue;
      if (skip.test(name)) { fallback = fallback || a.address; continue; }
      return a.address;
    }
  }
  return fallback || '127.0.0.1';
}

// A short code that stands for this computer's network address, for when the
// automatic search cannot reach the other computer (for example a different wifi).
const CODE_CHARS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function makeCode() {
  const parts = lanAddress().split('.').map(Number);
  let n = (((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3]) * PORT_SPAN + (port - BASE_PORT);
  let out = '';
  for (let i = 0; i < 8; i++) { out = CODE_CHARS[n % 32] + out; n = Math.floor(n / 32); }
  return out.slice(0, 4) + '-' + out.slice(4);
}

function readCode(text) {
  const t = String(text || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (t.length !== 8) return null;
  let n = 0;
  for (const ch of t) {
    const v = CODE_CHARS.indexOf(ch);
    if (v < 0) return null;
    n = n * 32 + v;
  }
  const p = BASE_PORT + (n % PORT_SPAN);
  let ip = Math.floor(n / PORT_SPAN);
  if (ip > 0xffffffff) return null;
  const parts = [];
  for (let i = 0; i < 4; i++) { parts.unshift(ip % 256); ip = Math.floor(ip / 256); }
  return `http://${parts.join('.')}:${p}`;
}

// Is LilVoice running at this address? Resolves with that computer's name, or null.
function probe(origin) {
  return new Promise((resolve) => {
    const req = http.get(origin + '/who', { timeout: 2500 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; if (body.length > 500) req.destroy(); });
      res.on('end', () => {
        try { const m = JSON.parse(body); resolve(m.app === 'lil-voice' ? cleanName(m.name) : null); }
        catch { resolve(null); }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

function cleanName(name) {
  return String(name || 'another computer').replace(/[^\w .\-']/g, '').slice(0, 40) || 'another computer';
}

function ui(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function sse(res, data) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function isLocal(req) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

// ---------- server: incoming calls + OBS pages ----------

const CORS = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
const SSE = { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' };

function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const route = req.method + ' ' + url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...CORS, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type' }).end();
      return;
    }

    if (route === 'GET /who') {
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ app: 'lil-voice', name: os.hostname(), busy }));
      return;
    }

    // Another LilVoice is calling us. The stream stays open for the whole call.
    if (route === 'GET /call') {
      res.writeHead(200, { ...CORS, ...SSE });
      if (busy) { sse(res, { type: 'busy' }); res.end(); return; }
      busy = true;
      const id = nextId++;
      streams.set(id, res);
      sse(res, { type: 'hello', id });
      ui('incoming', id, cleanName(url.searchParams.get('name')));
      if (win && !win.isFocused()) win.flashFrame(true);
      req.on('close', () => { streams.delete(id); ui('peer-gone', id); });
      return;
    }

    if (route === 'POST /signal') {
      const id = Number(url.searchParams.get('id'));
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
      req.on('end', () => {
        try {
          if (streams.has(id)) ui('signal-in', id, JSON.parse(body));
          res.writeHead(204, CORS).end();
        } catch {
          res.writeHead(400, CORS).end();
        }
      });
      return;
    }

    // Pages for OBS. Only this computer may load them, so nobody else can listen in.
    if (route === 'GET /obs/me' || route === 'GET /obs/them') {
      if (!isLocal(req)) { res.writeHead(403).end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      fs.createReadStream(path.join(__dirname, 'obs.html')).pipe(res);
      return;
    }

    if (route === 'GET /obs-events') {
      if (!isLocal(req)) { res.writeHead(403).end(); return; }
      const who = url.searchParams.get('who') === 'me' ? 'me' : 'them';
      res.writeHead(200, { ...SSE, 'Cache-Control': 'no-store' });
      const id = nextId++;
      streams.set(id, res);
      sse(res, { type: 'hello', id });
      ui('obs-join', id, who);
      req.on('close', () => { streams.delete(id); ui('obs-leave', id); });
      return;
    }

    res.writeHead(404).end();
  });

  setInterval(() => { for (const res of streams.values()) res.write(': ping\n\n'); }, 20000);

  return new Promise((resolve, reject) => {
    server.on('error', (e) => {
      if (e.code === 'EADDRINUSE' && port < BASE_PORT + PORT_SPAN - 1) { port++; server.listen(port, '0.0.0.0'); }
      else reject(e);
    });
    server.on('listening', resolve);
    server.listen(port, '0.0.0.0');
  });
}

// ---------- finding each other on the network ----------

function broadcastAddresses() {
  const out = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4') continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      out.add(ip.map((b, i) => b | (~mask[i] & 255)).join('.'));
    }
  }
  return [...out];
}

// Answer "is anyone there?" calls from another LilVoice, unless we are already busy.
function startBeacon() {
  const beacon = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  beacon.on('error', (e) => console.error('discovery:', e.message));
  beacon.on('message', (buf, from) => {
    let m;
    try { m = JSON.parse(buf); } catch { return; }
    if (!m || m.t !== 'lv-find' || m.id === instanceId || busy) return;
    const reply = JSON.stringify({ t: 'lv-here', id: instanceId, name: os.hostname(), port });
    beacon.send(reply, from.port, from.address, () => {});
  });
  beacon.bind(DISCOVERY_PORT);
}

function findHost() {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    let done = false;
    let repeat;
    const finish = (host) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      clearInterval(repeat);
      try { sock.close(); } catch {}
      resolve(host);
    };
    const timeout = setTimeout(() => finish(null), 2500);
    sock.on('error', () => finish(null));
    sock.on('message', (buf, from) => {
      try {
        const m = JSON.parse(buf);
        const p = Number(m.port);
        if (m.t !== 'lv-here' || m.id === instanceId || !(p > 0 && p < 65536)) return;
        finish({ name: cleanName(m.name), origin: `http://${from.address}:${p}` });
      } catch {}
    });
    sock.bind(0, () => {
      sock.setBroadcast(true);
      const ask = () => {
        const msg = JSON.stringify({ t: 'lv-find', id: instanceId });
        for (const addr of broadcastAddresses()) sock.send(msg, DISCOVERY_PORT, addr, () => {});
      };
      ask();
      repeat = setInterval(ask, 500);
    });
  });
}

// ---------- window + messages from the window ----------

ipcMain.handle('info', () => ({ name: os.hostname(), port, code: makeCode() }));
ipcMain.handle('find', () => findHost());
ipcMain.handle('resolve-code', async (_e, text) => {
  const origin = readCode(text);
  if (!origin) return { error: 'bad' };
  const name = await probe(origin);
  return name ? { name, origin } : { error: 'unreachable' };
});
ipcMain.on('copy', (_e, text) => clipboard.writeText(String(text)));
ipcMain.on('busy', (_e, value) => { busy = !!value; });
ipcMain.on('signal-out', (_e, id, data) => { const res = streams.get(id); if (res) sse(res, data); });
ipcMain.on('end-stream', (_e, id) => { const res = streams.get(id); if (res) res.end(); });

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  await startServer();
  startBeacon();
  win = new BrowserWindow({
    width: 400,
    height: 760,
    minWidth: 360,
    minHeight: 520,
    backgroundColor: '#1b1c20',
    title: 'LilVoice',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
  });
  win.on('focus', () => win.flashFrame(false));
  win.loadFile(path.join(__dirname, 'ui.html'));
});

app.on('window-all-closed', () => app.quit());
