'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');

const FIXTURE = path.join(__dirname, 'fixtures', 'portfolio.json');

/**
 * Datos de partida de las pruebas: una foto fija de la cartera (test/fixtures),
 * NO el archivo real data/portfolio.json, que cambia cada vez que usas la aplicación.
 */
function freshData() {
  return JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
}

/** Carpeta temporal con una copia mínima de la aplicación (datos + config + public). */
function tempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cartera-test-'));
  fs.mkdirSync(path.join(dir, 'data'));
  fs.copyFileSync(FIXTURE, path.join(dir, 'data', 'portfolio.json'));
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'config.json'), path.join(dir, 'config.json'));
  fs.cpSync(path.join(ROOT, 'public'), path.join(dir, 'public'), { recursive: true });
  return dir;
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}
function close(server) { return new Promise((resolve) => server.close(resolve)); }

/** Petición HTTP "a mano" para poder falsear cabeceras como Host u Origin. */
function raw(port, method, urlPath, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const body = opts.body === undefined ? null : (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body));
    const headers = Object.assign({ Host: `localhost:${port}` }, body != null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}, opts.headers || {});
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch (e) { /* no es JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

const clone = (x) => JSON.parse(JSON.stringify(x));
const near = (a, b, tol) => Math.abs(a - b) <= (tol == null ? 0.011 : tol);

module.exports = { ROOT, freshData, tempProject, clone, near, listen, close, raw };
