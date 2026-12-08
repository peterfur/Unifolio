'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');
const { tempProject, listen, close, raw } = require('./helpers');
const { degiroBuilder } = require('./extractos');
const { createApp } = require('../server');

/** Alpha Vantage de mentira, para probar sin gastar cupo ni depender de internet. */
function fakeAlphaVantage() {
  const state = { calls: [], mode: 'ok' };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const q = Object.fromEntries(u.searchParams);
    state.calls.push(q);
    let out;
    if (state.mode === 'limit') out = { Information: 'Thank you for using Alpha Vantage! Our standard API rate limit is 25 requests per day. Please subscribe to any of the premium plans.' };
    else if (q.apikey !== 'CLAVE-BUENA') out = { Information: 'The **demo** API key is for demo purposes only. Please claim your free API key.' };
    else if (q.function === 'GLOBAL_QUOTE') out = q.symbol === 'NADA' ? { 'Global Quote': {} } : { 'Global Quote': { '01. symbol': q.symbol, '05. price': '123.4500', '07. latest trading day': '2026-11-13' } };
    else if (q.function === 'CURRENCY_EXCHANGE_RATE') out = { 'Realtime Currency Exchange Rate': { '1. From_Currency Code': q.from_currency, '3. To_Currency Code': 'EUR', '5. Exchange Rate': '0.88000000' } };
    else if (q.function === 'SYMBOL_SEARCH') {
      const kw = String(q.keywords || '').toLowerCase();
      if (kw.includes('vertiv')) {
        out = {
          bestMatches: [
            { '1. symbol': 'VRT.DEX', '2. name': 'Vertiv Holdings Co', '3. type': 'Equity', '4. region': 'XETRA', '8. currency': 'EUR', '9. matchScore': '0.7500' },
            { '1. symbol': 'VRT', '2. name': 'Vertiv Holdings Co', '3. type': 'Equity', '4. region': 'United States', '8. currency': 'USD', '9. matchScore': '0.8889' },
          ],
        };
      } else {
        out = { bestMatches: [] };
      }
    }
    else out = { 'Error Message': 'Invalid API call.' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  });
  return { server, state };
}

test('servidor: lectura, guardado, copia de seguridad, deshacer y protecciones', async (t) => {
  const dir = tempProject();
  delete process.env.ALPHAVANTAGE_API_KEY;
  delete process.env.ALPHAVANTAGE_BASE_URL;
  const { server } = createApp(dir, { quiet: true, yfinanceClient: null });
  const port = await listen(server);
  t.after(() => close(server));
  const dataFile = path.join(dir, 'data', 'portfolio.json');
  const original = fs.readFileSync(dataFile, 'utf8');

  await t.test('sirve la página y los datos', async () => {
    const page = await raw(port, 'GET', '/');
    assert.equal(page.status, 200);
    assert.match(page.text, /Panorama de cartera/);
    assert.match(page.headers['content-security-policy'], /default-src 'self'/);
    for (const f of ['/app.js', '/styles.css', '/fonts/fraunces-latin-600-normal.woff2']) assert.equal((await raw(port, 'GET', f)).status, 200, f);
    const r = await raw(port, 'GET', '/api/portfolio');
    assert.equal(r.status, 200);
    assert.equal(r.json.checksSummary.errors, 0);
    assert.equal(r.json.status.hasApiKey, false);
    assert.equal(r.json.status.canUndo, false);
    assert.equal(r.json.data.combined.portfolio_value_total, JSON.parse(original).combined.portfolio_value_total);
    assert.ok(!JSON.stringify(r.json).includes('ALPHAVANTAGE'), 'nunca se envía nada de .env al navegador');
  });

  await t.test('no deja salir de la carpeta public', async () => {
    for (const p of ['/../config.json', '/..%2Fconfig.json', '/%2e%2e/data/portfolio.json', '/../.env']) {
      const r = await raw(port, 'GET', p);
      assert.ok(r.status === 403 || r.status === 404, `${p} -> ${r.status}`);
      assert.ok(!r.text.includes('alphaVantage') && !r.text.includes('schema_version'));
    }
    const bad = await raw(port, 'GET', '/%E0%A4%A');
    assert.equal(bad.status, 400, 'codificación URL malformada devuelve 400 sin caer el servidor');
    const apiRes = await raw(port, 'GET', '/api/portfolio');
    assert.equal(apiRes.headers['referrer-policy'], 'no-referrer');
    assert.match(apiRes.headers['content-security-policy'], /frame-ancestors 'none'/);
  });

  await t.test('rechaza peticiones que no vienen de la propia página', async () => {
    const mov = { tipo: 'aportacion', fecha: '2026-10-20', importe: 100 };
    assert.equal((await raw(port, 'GET', '/api/portfolio', { headers: { Host: 'evil.example' } })).status, 403);
    assert.equal((await raw(port, 'POST', '/api/movements', { body: mov, headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await raw(port, 'POST', '/api/movements', { body: mov, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await raw(port, 'POST', '/api/movements', { body: JSON.stringify(mov), headers: { 'Content-Type': 'text/plain' } })).status, 403);
    assert.equal(fs.readFileSync(dataFile, 'utf8'), original, 'nada de lo anterior ha tocado los datos');
  });

  await t.test('un movimiento inválido no guarda nada', async () => {
    const r = await raw(port, 'POST', '/api/movements', { body: { tipo: 'venta', fecha: '2026-10-20', isin: 'GR0000000009', cantidad: 999, precio: 1, divisa: 'EUR', importe_eur: 999 } });
    assert.equal(r.status, 400);
    assert.equal(r.json.error.field, 'cantidad');
    assert.equal(fs.readFileSync(dataFile, 'utf8'), original);
    assert.equal((await raw(port, 'POST', '/api/movements', { body: '{no es json' })).status, 400);
  });

  await t.test('sin clave, las cotizaciones dicen claramente que falta la clave', async () => {
    const r = await raw(port, 'GET', '/api/quote?symbol=ROL');
    assert.equal(r.status, 502);
    assert.equal(r.json.error.code, 'no_api_key');
    assert.equal((await raw(port, 'GET', '/api/quote?symbol=..%2F')).status, 400);
    assert.equal((await raw(port, 'GET', '/api/fx?currency=EUR')).status, 400);
  });

  await t.test('guardar la clave desde la página: va a .env y nunca vuelve al navegador', async () => {
    assert.equal((await raw(port, 'POST', '/api/apikey', { body: { key: 'con espacios no' } })).status, 400);
    assert.equal(fs.existsSync(path.join(dir, '.env')), false);
    fs.writeFileSync(path.join(dir, '.env'), '# mis ajustes\nPORT=8765\n');
    const r = await raw(port, 'POST', '/api/apikey', { body: { key: ' DEMOKEY11111 ' } });
    assert.deepEqual(r.json, { ok: true, hasApiKey: true });
    assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), '# mis ajustes\nPORT=8765\nALPHAVANTAGE_API_KEY=DEMOKEY11111\n');
    await raw(port, 'POST', '/api/apikey', { body: { key: 'ZZZ999YYY888' } });
    assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), '# mis ajustes\nPORT=8765\nALPHAVANTAGE_API_KEY=ZZZ999YYY888\n', 'sustituye, no duplica');
    const state = await raw(port, 'GET', '/api/portfolio');
    assert.equal(state.json.status.hasApiKey, true);
    assert.ok(!state.text.includes('ZZZ999YYY888'));
    assert.equal((await raw(port, 'GET', '/.env')).status, 404);
    fs.unlinkSync(path.join(dir, '.env'));
  });

  await t.test('registrar un movimiento guarda, deja copia y anota el historial', async () => {
    const r = await raw(port, 'POST', '/api/movements', { body: { tipo: 'aportacion', fecha: '2026-10-20', importe: '250,50' } });
    assert.equal(r.status, 200);
    assert.match(r.json.saved.summary, /Aportación de 250,50 €/);
    const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    assert.equal(saved.combined.degiro_contributions, JSON.parse(original).combined.degiro_contributions + 250.5);
    assert.equal(saved.journal.length, 1);
    assert.deepEqual({ id: saved.journal[0].id, kind: saved.journal[0].kind, type: saved.journal[0].type, date: saved.journal[0].date }, { id: 1, kind: 'movimiento', type: 'aportacion', date: '2026-10-20' });
    const backups = fs.readdirSync(path.join(dir, 'data', 'backups'));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, 'data', 'backups', backups[0], 'portfolio.json'), 'utf8'), original, 'la copia es el estado anterior exacto');
    assert.equal(r.json.status.canUndo, true);
    assert.equal(r.json.checksSummary.errors, 0);
  });

  await t.test('actualizar precios a mano', async () => {
    const cur = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    const prices = cur.degiro_open_positions.map((p) => ({ isin: p.isin, price: p.live_price, cur: p.live_price_cur }));
    const r = await raw(port, 'POST', '/api/prices', { body: { fx: cur.live_meta.fx, prices } });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.live_meta.manual, true);
    assert.equal(r.json.data.live_meta.valuation_iso, r.json.status.today);
    assert.equal(r.json.data.combined.degiro_value_total, cur.combined.degiro_value_total, 'mismos precios, mismo valor');
    assert.equal(r.json.data.journal.length, 2);
  });

  await t.test('deshacer vuelve exactamente al estado anterior, paso a paso', async () => {
    assert.equal((await raw(port, 'POST', '/api/undo', { body: {} })).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(dataFile, 'utf8')).journal.length, 1);
    const r = await raw(port, 'POST', '/api/undo', { body: {} });
    assert.equal(r.status, 200);
    assert.equal(fs.readFileSync(dataFile, 'utf8'), original);
    assert.equal(r.json.status.canUndo, false);
    assert.equal((await raw(port, 'POST', '/api/undo', { body: {} })).status, 400);
  });

  await t.test('dos guardados a la vez no se pisan', async () => {
    const send = (n) => raw(port, 'POST', '/api/movements', { body: { tipo: 'aportacion', fecha: '2026-10-21', importe: n } });
    const rs = await Promise.all([send(10), send(20), send(30)]);
    assert.deepEqual(rs.map((r) => r.status), [200, 200, 200]);
    const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    assert.equal(saved.combined.degiro_contributions, JSON.parse(original).combined.degiro_contributions + 60);
    assert.equal(saved.journal.length, 3);
  });
});

test('servidor: Alpha Vantage con clave (servicio simulado)', async (t) => {
  const dir = tempProject();
  const fake = fakeAlphaVantage();
  const avPort = await listen(fake.server);
  fs.writeFileSync(path.join(dir, '.env'), `# prueba\nALPHAVANTAGE_API_KEY=CLAVE-BUENA\nALPHAVANTAGE_BASE_URL=http://127.0.0.1:${avPort}\n`);
  delete process.env.ALPHAVANTAGE_API_KEY;
  delete process.env.ALPHAVANTAGE_BASE_URL;
  const { server } = createApp(dir, { quiet: true, yfinanceClient: null });
  const port = await listen(server);
  t.after(async () => { await close(server); await close(fake.server); });

  await t.test('cotización y tipo de cambio', async () => {
    assert.equal((await raw(port, 'GET', '/api/portfolio')).json.status.hasApiKey, true);
    const q = await raw(port, 'GET', '/api/quote?symbol=rol');
    assert.equal(q.status, 200);
    assert.deepEqual(q.json, { symbol: 'ROL', price: 123.45, day: '2026-11-13' });
    const fx = await raw(port, 'GET', '/api/fx?currency=USD');
    assert.deepEqual(fx.json, { currency: 'USD', rate: 1.1364 }); // 1 / 0,88
    assert.equal(fake.state.calls[0].apikey, 'CLAVE-BUENA');
  });

  await t.test('repetir la consulta no gasta cupo', async () => {
    const before = fake.state.calls.length;
    const q = await raw(port, 'GET', '/api/quote?symbol=ROL');
    assert.equal(q.json.cached, true);
    assert.equal(q.json.price, 123.45);
    assert.equal(fake.state.calls.length, before);
  });

  await t.test('símbolo sin datos y límite de consultas', async () => {
    const none = await raw(port, 'GET', '/api/quote?symbol=NADA');
    assert.equal(none.json.error.code, 'no_data');
    fake.state.mode = 'limit';
    const lim = await raw(port, 'GET', '/api/quote?symbol=META');
    assert.equal(lim.json.error.code, 'rate_limited');
    fake.state.mode = 'ok';
  });

  await t.test('búsqueda de símbolos (GET /api/symbol-search) y guardado (POST /api/symbols)', async () => {
    const s = await raw(port, 'GET', '/api/symbol-search?q=Vertiv+Holdings+Co+Class+A&cur=USD');
    assert.equal(s.status, 200);
    assert.equal(s.json.query, 'Vertiv');
    assert.equal(s.json.matches.length, 2);
    assert.equal(s.json.best.symbol, 'VRT');
    assert.equal(s.json.best.currency, 'USD');

    assert.equal((await raw(port, 'GET', '/api/symbol-search')).status, 400);

    // Validación de POST /api/symbols
    assert.equal((await raw(port, 'POST', '/api/symbols', { body: { isin: 'MAL', symbol: 'VRT', cur: 'USD' } })).status, 400);
    assert.equal((await raw(port, 'POST', '/api/symbols', { body: { isin: 'US92537N1081', symbol: '???', cur: 'USD' } })).status, 400);
    assert.equal((await raw(port, 'POST', '/api/symbols', { body: { isin: 'US92537N1081', symbol: 'VRT', cur: 'EURO' } })).status, 400);

    // Rechaza ISIN como símbolo (caso Vitec / Tasmea) sin tocar config.json
    const isinAsSym = await raw(port, 'POST', '/api/symbols', { body: { isin: 'SE0007871363', symbol: 'SE0007871363', cur: 'SEK' } });
    assert.equal(isinAsSym.status, 400);
    assert.equal(isinAsSym.json.error.field, 'symbol');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).alphaVantage.symbols.SE0007871363, undefined);

    // Rechaza símbolo no reconocido por Alpha Vantage (no_data) sin guardarlo en config.json
    const unknownSym = await raw(port, 'POST', '/api/symbols', { body: { isin: 'AU0000326191', symbol: 'NADA', cur: 'AUD' } });
    assert.equal(unknownSym.status, 400);
    assert.equal(unknownSym.json.error.field, 'symbol');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).alphaVantage.symbols.AU0000326191, undefined);

    // Símbolo válido: guarda, devuelve quote y añade divisa no-EUR a autoFx
    const saved = await raw(port, 'POST', '/api/symbols', {
      body: { isin: 'US92537N1081', symbol: 'vrt', cur: 'usd', label: 'NYSE: VRT' },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.ok, true);
    assert.equal(saved.json.isin, 'US92537N1081');
    assert.equal(saved.json.symbol, 'VRT');
    assert.equal(saved.json.cur, 'USD');
    assert.equal(saved.json.quote.price, 123.45);
    assert.deepEqual(saved.json.entry, { symbol: 'VRT', cur: 'USD', label: 'NYSE: VRT' });
    assert.equal(saved.json.symbols.US92537N1081.symbol, 'VRT');

    const savedSek = await raw(port, 'POST', '/api/symbols', {
      body: { isin: 'SE0007871363', symbol: 'VITB.FRK', cur: 'SEK' },
    });
    assert.equal(savedSek.status, 200);
    const cfgAfterSek = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.ok(cfgAfterSek.alphaVantage.autoFx.includes('SEK'), 'autoFx debe añadir la divisa extranjera nueva');

    // Con límite de consultas (rate_limited), permite guardar devolviendo warning
    fake.state.mode = 'limit';
    const savedLim = await raw(port, 'POST', '/api/symbols', {
      body: { isin: 'AU0000326191', symbol: 'TEA.FRK', cur: 'AUD' },
    });
    fake.state.mode = 'ok';
    assert.equal(savedLim.status, 200);
    assert.ok(savedLim.json.warning, 'debe informar con warning si AV estaba en rate limit');

    // Eliminar símbolo vía DELETE /api/symbols y vía POST con symbol vacío
    const del1 = await raw(port, 'DELETE', '/api/symbols?isin=SE0007871363', { body: {} });
    assert.equal(del1.status, 200);
    assert.equal(del1.json.removed, true);
    assert.equal(del1.json.symbols.SE0007871363, undefined);

    const del2 = await raw(port, 'POST', '/api/symbols', { body: { isin: 'AU0000326191', symbol: '' } });
    assert.equal(del2.status, 200);
    assert.equal(del2.json.removed, true);
    assert.equal(del2.json.symbols.AU0000326191, undefined);

    // Soporte para clave de ticker de bróker adicional (body.key)
    const extraSym = await raw(port, 'POST', '/api/symbols', { body: { key: 'AAPL', symbol: 'AAPL', cur: 'USD' } });
    assert.equal(extraSym.status, 200);
    assert.equal(extraSym.json.symbols.AAPL.symbol, 'AAPL');
    const delExtra = await raw(port, 'DELETE', '/api/symbols', { body: { key: 'AAPL' } });
    assert.equal(delExtra.status, 200);
    assert.equal(delExtra.json.symbols.AAPL, undefined);

    const cfgDisk = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.deepEqual(cfgDisk.alphaVantage.symbols.US92537N1081, { symbol: 'VRT', cur: 'USD', label: 'NYSE: VRT' });

    const portfolio = await raw(port, 'GET', '/api/portfolio');
    assert.equal(portfolio.json.config.symbols.US92537N1081.symbol, 'VRT');
    assert.equal(portfolio.json.config.symbols.SE0007871363, undefined);
  });

  await t.test('POST /api/movements autodetecta símbolo si falta av_symbol, y aparece en GET /api/report y /api/irpf/simulate', async () => {
    const dir3 = tempProject();
    const cfg3 = JSON.parse(fs.readFileSync(path.join(dir3, 'config.json'), 'utf8'));
    delete cfg3.alphaVantage.symbols.US92537N1081;
    cfg3.alphaVantage.delayMs = 0;
    fs.writeFileSync(path.join(dir3, 'config.json'), JSON.stringify(cfg3, null, 2));
    fs.writeFileSync(path.join(dir3, '.env'), `ALPHAVANTAGE_API_KEY=CLAVE-BUENA\nALPHAVANTAGE_BASE_URL=http://127.0.0.1:${avPort}\n`);

    const app3 = createApp(dir3, { quiet: true, yfinanceClient: null });
    const port3 = await listen(app3.server);
    try {
      const buy = await raw(port3, 'POST', '/api/movements', {
        body: {
          tipo: 'compra', fecha: '2026-11-25', isin: 'US92537N1081', nombre: 'Vertiv Holdings Co Class A',
          cantidad: '30', precio: '161,195', divisa: 'USD', importe_eur: '4428,18', comision_eur: '2',
        },
      });
      assert.equal(buy.status, 200, JSON.stringify(buy.json));
      assert.ok(buy.json.autoSymbols && buy.json.autoSymbols.US92537N1081, 'debe autodetectar VRT en compra manual');
      assert.equal(buy.json.autoSymbols.US92537N1081.symbol, 'VRT');
      assert.equal(buy.json.config.symbols.US92537N1081.symbol, 'VRT');

      // La compra manual aparece en GET /api/report?format=md
      const rep = await raw(port3, 'GET', '/api/report?format=md');
      assert.equal(rep.status, 200);
      assert.match(rep.text, /Todas las operaciones/);
      assert.match(rep.text, /Vertiv Holdings Co Class A/);
      assert.match(rep.text, /US92537N1081/);

      // /api/irpf/simulate acepta miles españoles ("1.207,60") y rechaza basura ("10abc")
      const simOk = await raw(port3, 'GET', '/api/irpf/simulate?isin=US92537N1081&qty=10&price_eur=1.207,60&fee_eur=2,50&date=2026-12-03');
      assert.equal(simOk.status, 200, JSON.stringify(simOk.json));
      assert.equal(simOk.json.txEur, 12073.5);
      const simBad = await raw(port3, 'GET', '/api/irpf/simulate?isin=US92537N1081&qty=10abc&price_eur=200&date=2026-12-03');
      assert.equal(simBad.status, 400);
    } finally {
      await close(app3.server);
    }
  });

  await t.test('POST /api/import autodetecta símbolos de posiciones nuevas y guarda en config.json', async () => {
    const dir2 = tempProject();
    // Empezar con cartera vacía y sin US92537N1081 en config.json
    fs.unlinkSync(path.join(dir2, 'data', 'portfolio.json'));
    const cfg2 = JSON.parse(fs.readFileSync(path.join(dir2, 'config.json'), 'utf8'));
    delete cfg2.alphaVantage.symbols.US92537N1081;
    cfg2.alphaVantage.delayMs = 0;
    fs.writeFileSync(path.join(dir2, 'config.json'), JSON.stringify(cfg2, null, 2));
    fs.writeFileSync(path.join(dir2, '.env'), `ALPHAVANTAGE_API_KEY=CLAVE-BUENA\nALPHAVANTAGE_BASE_URL=http://127.0.0.1:${avPort}\n`);

    const app2 = createApp(dir2, { quiet: true, yfinanceClient: null });
    const port2 = await listen(app2.server);
    try {
      const degiroCsv = degiroBuilder()
        .deposit('2026-11-24', '10:00', 5000)
        .trade('2026-11-25', '15:46', 'Compra', 'VERTIV HOLDINGS CO CLASS A', 'US92537N1081', 'Vertiv Holdings Co Class A', 'USD', [[10, 160]], 2, 'ord-1', 1.09)
        .csv();

      const imp = await raw(port2, 'POST', '/api/import', {
        body: { files: [{ name: 'degiro.csv', content: degiroCsv }] },
      });
      assert.equal(imp.status, 200, JSON.stringify(imp.json));
      assert.ok(imp.json.autoSymbols && imp.json.autoSymbols.US92537N1081, 'debe devolver autoSymbols con Vertiv');
      assert.equal(imp.json.autoSymbols.US92537N1081.symbol, 'VRT');
      assert.equal(imp.json.config.symbols.US92537N1081.symbol, 'VRT');
      const savedCfg = JSON.parse(fs.readFileSync(path.join(dir2, 'config.json'), 'utf8'));
      assert.equal(savedCfg.alphaVantage.symbols.US92537N1081.symbol, 'VRT');
    } finally {
      await close(app2.server);
    }
  });

  await t.test('clave rechazada', async () => {
    fs.writeFileSync(path.join(dir, '.env'), `ALPHAVANTAGE_API_KEY=otra\nALPHAVANTAGE_BASE_URL=http://127.0.0.1:${avPort}\n`);
    const r = await raw(port, 'GET', '/api/quote?symbol=GOOGL');
    assert.equal(r.json.error.code, 'bad_key');
  });

  await t.test('sin conexión', async () => {
    fs.writeFileSync(path.join(dir, '.env'), 'ALPHAVANTAGE_API_KEY=CLAVE-BUENA\nALPHAVANTAGE_BASE_URL=http://127.0.0.1:9\n');
    const r = await raw(port, 'GET', '/api/quote?symbol=ASML');
    assert.equal(r.status, 503);
    assert.equal(r.json.error.code, 'network');
  });
});

test('servidor: cada guardado hace un commit si la carpeta es un repositorio git', async (t) => {
  let hasGit = true;
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch (e) { hasGit = false; }
  if (!hasGit) return t.skip('git no está instalado');
  const dir = tempProject();
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Prueba'); git('config', 'user.email', 'prueba@example.invalid'); git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.env\ndata/backups/\n');
  fs.writeFileSync(path.join(dir, 'notas.txt'), 'archivo ajeno a los datos\n');
  git('add', '.gitignore', 'config.json', 'data/portfolio.json', 'public'); git('commit', '-q', '-m', 'inicial');
  delete process.env.ALPHAVANTAGE_API_KEY;
  const { server } = createApp(dir, { quiet: true, yfinanceClient: null });
  const port = await listen(server);
  t.after(() => close(server));

  const r = await raw(port, 'POST', '/api/movements', { body: { tipo: 'compra', fecha: '2026-10-20', isin: 'US5949181045', nombre: 'Microsoft Corporation', cantidad: 1, precio: 500, divisa: 'USD', importe_eur: 444, comision_eur: 2, av_symbol: 'MSFT', av_cur: 'USD' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.saved.commit.done, true);
  assert.match(git('log', '-1', '--format=%s'), /^movimiento: Compra de 1 × Microsoft Corporation/);
  assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['config.json', 'data/portfolio.json']);
  assert.match(git('status', '--porcelain'), /^\?\? notas\.txt$/, 'no arrastra otros archivos al commit');
  assert.equal(r.json.config.symbols.US5949181045.symbol, 'MSFT', 'el símbolo nuevo queda en config.json');
  assert.equal(r.json.status.git.hash, git('log', '-1', '--format=%h'));

  const u = await raw(port, 'POST', '/api/undo', { body: {} });
  assert.equal(u.json.saved.commit.done, true);
  assert.match(git('log', '-1', '--format=%s'), /^deshacer: Compra de 1 × Microsoft/);
  assert.equal(git('rev-list', '--count', 'HEAD'), '3');
  assert.equal(git('diff', 'HEAD~2', 'HEAD', '--', 'data/portfolio.json'), '', 'tras deshacer, los datos vuelven a ser los del commit inicial');
});

test('importar desde el HTML del panel antiguo', () => {
  const dir = tempProject();
  const data = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'portfolio.json'), 'utf8'));
  // Se reconstruye un HTML como el del artefacto: mismos datos, sin los campos que añade la aplicación.
  const old = JSON.parse(JSON.stringify(data));
  delete old.schema_version; delete old.journal; delete old.live_meta.valuation_iso; delete old.combined.degiro_movements_count;
  old.combined.degiro_interest = -90; old.combined.degiro_total_return = Math.round((data.combined.degiro_total_return - 3.54) * 100) / 100;
  const html = `<html><body><script id="portfolio-data" type="application/json">${JSON.stringify(old)}</script></body></html>`;
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.copyFileSync(path.join(__dirname, '..', 'scripts/importar-artefacto.js'), path.join(dir, 'scripts/importar-artefacto.js'));
  fs.cpSync(path.join(__dirname, '..', 'lib'), path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'panel.html'), html);
  // Datos que no cuadran: no importa nada.
  assert.throws(() => execFileSync(process.execPath, [path.join(dir, 'scripts/importar-artefacto.js'), path.join(dir, 'panel.html')], { stdio: 'pipe' }), /no cuadran/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'portfolio.json'), 'utf8')).combined.degiro_interest, data.combined.degiro_interest);
  // Datos coherentes: importa y recupera la fecha de valoración a partir de "2 oct 2026".
  old.combined.degiro_interest = data.combined.degiro_interest; old.combined.degiro_total_return = data.combined.degiro_total_return;
  old.combined.degiro_cash_wallet = -4000;
  fs.writeFileSync(path.join(dir, 'panel.html'), html.replace(/<script id[\s\S]*<\/script>/, `<script id="portfolio-data" type="application/json">${JSON.stringify(old)}</script>`));
  const out = execFileSync(process.execPath, [path.join(dir, 'scripts/importar-artefacto.js'), path.join(dir, 'panel.html')], { encoding: 'utf8' });
  assert.match(out, /Importado: 11 posiciones/);
  const now = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'portfolio.json'), 'utf8'));
  assert.equal(now.combined.degiro_cash_wallet, -4000);
  assert.equal(now.live_meta.valuation_iso, '2026-10-02');
  assert.equal(now.combined.degiro_movements_count, 1239);
  assert.deepEqual(now.journal, []);
  assert.equal(fs.readdirSync(path.join(dir, 'data', 'backups')).length, 1);
});

test('servidor: Yahoo Finance + Frankfurter + market-history.json + POST /api/market-history/sync', async (t) => {
  const dir = tempProject();
  delete process.env.ALPHAVANTAGE_API_KEY;
  delete process.env.ALPHAVANTAGE_BASE_URL;

  const yfinance = require('../lib/yfinance');
  const marketHistoryPath = path.join(dir, 'data', 'market-history.json');
  const mockYfCalls = { quotes: [], fx: [], search: [], sync: 0 };

  const mockFetchFn = async (url) => {
    if (url.includes('frankfurter.dev')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            base: 'EUR',
            rates: {
              '2025-12-01': { USD: 1.05, SEK: 11.2, AUD: 1.62, CAD: 1.50 },
              '2025-12-31': { USD: 1.06, SEK: 11.1, AUD: 1.63, CAD: 1.51 },
              '2026-10-02': { USD: 1.08, SEK: 11.0, AUD: 1.64, CAD: 1.52 },
            },
          };
        },
      };
    }
    if (url.includes('finance.yahoo.com/v8/finance/chart/')) {
      const m = /\/chart\/([^?]+)/.exec(url);
      const sym = decodeURIComponent(m ? m[1] : 'TEST');
      const base = sym === 'ASML.AS' ? 800 : 100;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            chart: {
              result: [{
                meta: { symbol: sym, currency: sym === 'ASML.AS' ? 'EUR' : 'USD', gmtoffset: 0, regularMarketPrice: base * 1.25 },
                timestamp: [
                  Math.floor(new Date('2023-11-01T12:00:00Z').getTime() / 1000),
                  Math.floor(new Date('2025-12-01T12:00:00Z').getTime() / 1000),
                  Math.floor(new Date('2025-12-31T12:00:00Z').getTime() / 1000),
                  Math.floor(new Date('2026-10-02T12:00:00Z').getTime() / 1000),
                ],
                indicators: { quote: [{ close: [base * 0.8, base, base * 1.1, base * 1.25] }] },
              }],
              error: null,
            },
          };
        },
      };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };

  const mockYfClient = {
    toYahooSymbol: yfinance.toYahooSymbol,
    loadCache: yfinance.loadCache,
    reconstructPortfolioHistory: yfinance.reconstructPortfolioHistory,
    async fetchDailyHistory(sym, opts) {
      return yfinance.fetchDailyHistory(sym, Object.assign({}, opts, { fetchFn: mockFetchFn }));
    },
    async quote(sym) {
      mockYfCalls.quotes.push(sym);
      if (sym === 'INVALID_TICKER') throw new Error('404');
      if (sym === 'VIT-B.ST') return { symbol: 'VIT-B.ST', price: 296.8, currency: 'SEK', date: '2026-10-02' };
      if (sym === 'TEA.AX') return { symbol: 'TEA.AX', price: 9.15, currency: 'AUD', date: '2026-10-02' };
      return { symbol: sym, price: 205.54, currency: 'USD', date: '2026-10-02' };
    },
    async searchSymbol(q) {
      mockYfCalls.search.push(q);
      return [
        { symbol: 'VIT-B.ST', name: 'Vitec Software Group AB', exchange: 'STO', type: 'EQUITY', currency: 'SEK' },
      ];
    },
    async fetchFrankfurterFx(curs) {
      mockYfCalls.fx.push(curs);
      return {
        ratesByCur: {
          SEK: { '2026-10-02': 11.1028 },
          USD: { '2026-10-02': 1.0816 },
        },
        lastDate: '2026-10-02',
        source: 'https://api.frankfurter.dev/v1',
      };
    },
    async syncMarketHistory(opts) {
      mockYfCalls.sync++;
      return yfinance.syncMarketHistory(Object.assign({}, opts, {
        fetchFn: mockFetchFn,
        fromDate: '2025-12-01',
        toDate: '2026-10-02',
        today: '2026-10-02',
        delayMs: 0,
      }));
    },
  };

  // Añadir extracto mínimo DEGIRO para poder reconstruir serie diaria desde 2025-12-01
  const csv = [
    'Fecha,Hora,Fecha valor,Producto,ISIN,Descripción,Tipo,Variación,,Saldo,,ID Orden',
    '01-12-2025,10:05,01-12-2025,MICROSOFT CORP,US5949181045,Compra 5 MSFT@800 EUR (US5949181045),,EUR,"-4000,00",EUR,"0,00",ord-1',
    '01-12-2025,09:00,01-12-2025,,,flatex Deposit,,EUR,"4000,00",EUR,"4000,00",',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'data', 'degiro-movimientos.csv'), csv, 'utf8');

  // Guardar también data/indices.json mínimo para comprobar benchmark.portfolio.daily + strict YTD
  fs.writeFileSync(path.join(dir, 'data', 'indices.json'), JSON.stringify({
    fetched: '2026-10-02',
    series: {
      SPY: { cur: 'USD', points: [['2023-11-01', 420], ['2025-12-31', 580], ['2026-10-02', 640]] },
    },
    fx: {
      USD: [['2023-11-01', 1.06], ['2025-12-31', 1.06], ['2026-10-02', 1.08]],
    },
  }), 'utf8');

  const { server } = createApp(dir, { quiet: true, yfinanceClient: mockYfClient, marketHistoryPath });
  const port = await listen(server);
  t.after(() => close(server));

  await t.test('sin market-history.json, /api/portfolio degrada limpiamente', async () => {
    const r = await raw(port, 'GET', '/api/portfolio');
    assert.equal(r.status, 200);
    assert.equal(r.json.status.hasYahoo, true);
    assert.equal(r.json.status.hasApiKey, false);
    assert.equal(r.json.market_history, null);
    assert.equal(r.json.benchmark.portfolio.ytd, null);
    assert.equal(r.json.benchmark.portfolio.ytd_reason, 'sin_valoracion_enero');
  });

  await t.test('sin clave AV, /api/quote, /api/fx, /api/symbol-search y /api/symbols usan Yahoo/Frankfurter gratis', async () => {
    const q = await raw(port, 'GET', '/api/quote?symbol=VIT-B.ST');
    assert.equal(q.status, 200);
    assert.equal(q.json.price, 296.8);
    assert.equal(q.json.source, 'yahoo');

    const fx = await raw(port, 'GET', '/api/fx?currency=SEK');
    assert.equal(fx.status, 200);
    assert.equal(fx.json.rate, 11.1028);
    assert.equal(fx.json.source, 'frankfurter');

    const s = await raw(port, 'GET', '/api/symbol-search?q=Vitec&cur=SEK');
    assert.equal(s.status, 200);
    assert.equal(s.json.best.symbol, 'VIT-B.ST');

    const saveOk = await raw(port, 'POST', '/api/symbols', {
      body: { isin: 'SE0007871363', symbol: 'VIT-B.ST', cur: 'SEK', label: 'Nasdaq Stockholm: VIT-B' },
    });
    assert.equal(saveOk.status, 200);
    assert.equal(saveOk.json.quote.source, 'yahoo');

    const saveBad = await raw(port, 'POST', '/api/symbols', {
      body: { isin: 'SE0007871363', symbol: 'INVALID_TICKER', cur: 'SEK' },
    });
    assert.equal(saveBad.status, 400);
    assert.equal(saveBad.json.error.field, 'symbol');

    // Índices de referencia (SPY y QQQ) en «Actualizar precios» y refresh sin clave AV
    const spyDaily = await raw(port, 'GET', '/api/indices/daily?symbol=SPY');
    assert.equal(spyDaily.status, 200, JSON.stringify(spyDaily.json));
    assert.equal(spyDaily.json.symbol, 'SPY');
    assert.equal(spyDaily.json.price, 125);
    assert.equal(spyDaily.json.source, 'yahoo');

    const qqqDaily = await raw(port, 'GET', '/api/indices/daily?symbol=QQQ');
    assert.equal(qqqDaily.status, 200, JSON.stringify(qqqDaily.json));
    assert.equal(qqqDaily.json.symbol, 'QQQ');
    assert.equal(qqqDaily.json.price, 125);
    assert.equal(qqqDaily.json.source, 'yahoo');

    const refRes = await raw(port, 'POST', '/api/indices/refresh', { body: {} });
    assert.equal(refRes.status, 200, JSON.stringify(refRes.json));
    const idxSaved = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'indices.json'), 'utf8'));
    assert.ok(idxSaved.series.SPY && idxSaved.series.SPY.points.length > 0);
    assert.ok(idxSaved.series.QQQ && idxSaved.series.QQQ.points.length > 0);
    assert.ok(idxSaved.daily.SPY && idxSaved.daily.SPY.length > 0);
    assert.ok(idxSaved.fx.USD && idxSaved.fx.USD.length > 0);
  });

  await t.test('POST /api/market-history/sync persiste caché y /api/portfolio expone daily + TTWROR YTD real', async () => {
    const sync1 = await raw(port, 'POST', '/api/market-history/sync', { body: {} });
    assert.equal(sync1.status, 200, JSON.stringify(sync1.json));
    assert.equal(sync1.json.ok, true);
    assert.ok(sync1.json.fetchedSymbols.length > 0);
    assert.equal(sync1.json.fxFetched, true);
    assert.equal(sync1.json.ytdStartDate, '2026-01-01');
    assert.equal(typeof sync1.json.ttwrorYtd, 'number');
    assert.ok(fs.existsSync(marketHistoryPath));

    // Segunda sincronización: todo saltado (incremental)
    const sync2 = await raw(port, 'POST', '/api/market-history/sync', { body: {} });
    assert.equal(sync2.status, 200);
    assert.equal(sync2.json.fetchedSymbols.length, 0);
    assert.ok(sync2.json.skippedSymbols.length > 0);
    assert.equal(sync2.json.fxFetched, false);

    // Ahora /api/portfolio incluye market_history, portfolio.daily y TTWROR YTD real (no null)
    const p = await raw(port, 'GET', '/api/portfolio');
    assert.equal(p.status, 200);
    assert.ok(p.json.market_history && p.json.market_history.symbols > 0);
    assert.equal(p.json.market_history.ytdStartDate, '2026-01-01');
    assert.ok(Array.isArray(p.json.benchmark.portfolio.daily) && p.json.benchmark.portfolio.daily.length > 10);
    assert.equal(typeof p.json.benchmark.portfolio.ytd, 'number');
    assert.equal(p.json.benchmark.portfolio.ytd_reason, null);
    assert.equal(typeof p.json.data.combined.metrics.ttwror_ytd_pct, 'number');
    assert.equal(p.json.data.combined.metrics.ttwror_ytd_partial, false);
  });
});
