'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { execFile } = require('node:child_process');

const HOST = '127.0.0.1';
const PORT = 18766;
const HOME = process.env.HOME || os.homedir();
const PREFIX = process.env.PREFIX || '/data/data/com.termux/files/usr';
const HELPER = path.join(HOME, '.local/bin/trident-adb-reconnect');
const TOKEN_FILE = path.join(HOME, '.config/trident-adb-smart/control-token');
let TOKEN = '';
try { TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch (_) {}
if (!/^[A-Za-z0-9_-]{32,128}$/.test(TOKEN)) {
  process.stderr.write('Missing or invalid local Trident control token. Build the companion first.\n');
  process.exit(2);
}
let busy = false;

function send(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    'Connection': 'close'
  });
  res.end(payload);
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    return send(res, 200, { ok: true, service: 'trident-adb-control' });
  }

  if (req.method !== 'POST' || req.url !== '/reconnect') {
    return send(res, 404, { ok: false, connected: false, message: 'Not found' });
  }

  const suppliedToken = Buffer.from(String(req.headers['x-trident-token'] || ''));
  const expectedToken = Buffer.from(TOKEN);
  if (suppliedToken.length !== expectedToken.length || !crypto.timingSafeEqual(suppliedToken, expectedToken)) {
    return send(res, 403, { ok: false, connected: false, message: 'Unauthorized local caller' });
  }

  if (busy) {
    return send(res, 409, { ok: false, connected: false, message: 'Reconnect already running' });
  }

  let body = '';
  req.on('data', chunk => {
    body += chunk;
    if (body.length > 4096) {
      req.destroy();
    }
  });

  req.on('end', () => {
    try {
      JSON.parse(body || '{}');
    } catch (_) {
      return send(res, 400, { ok: false, connected: false, message: 'Invalid JSON request' });
    }

    busy = true;
    const env = {
      ...process.env,
      HOME,
      PREFIX,
      PATH: PREFIX + '/bin:/system/bin:/system/xbin',
      TMPDIR: PREFIX + '/tmp',
      LANG: 'en_US.UTF-8'
    };

    execFile(HELPER, [], {
      cwd: HOME,
      env,
      timeout: 14500,
      maxBuffer: 64 * 1024,
      encoding: 'utf8'
    }, (error, stdout, stderr) => {
      busy = false;
      let result = {};
      try {
        result = JSON.parse((stdout || '').trim());
      } catch (_) {}

      const connected = !error && result.connected === true;
      if (connected) {
        return send(res, 200, {
          ok: true,
          connected: true,
          endpoint: result.endpoint || '',
          message: result.message || 'Connected'
        });
      }

      const details = (result.message || stderr || (error && error.message) || 'ADB did not connect')
        .toString().trim().slice(0, 240);
      return send(res, 503, {
        ok: false,
        connected: false,
        endpoint: '',
        message: details
      });
    });
  });
});

server.on('clientError', (_error, socket) => {
  try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch (_) {}
});

server.listen(PORT, HOST, () => {
  process.stdout.write('trident-adb-control listening on ' + HOST + ':' + PORT + '\n');
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
