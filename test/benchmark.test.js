'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { freshData, tempProject, listen, close, raw, near } = require('./helpers');
const { priceAt, eurPoints, withDaily, compare, recordSnapshot, contributionFlows } = require('../lib/benchmark');
const { createApp } = require('../server');

/** Cartera mínima con las aportaciones dadas ([fecha, importe], positivo = entra dinero). */
function dataWith(flows, value, valuation) {
  const d = freshData();
  d.degiro_cashflow_events = flows.map(([f, a]) => [f, -a]);
  d.ibkr.contribution_events = [];
  const total = flows.reduce((a, [, x]) => a + x, 0);
  d.combined.portfolio_value_total = value;
  d.combined.total_contributions = total;
  d.live_meta.valuation_iso = valuation;
  d.history = [];
  return d;
}
const cacheOf = (points, cur, fx) => ({ fetched: '2025-01-10', series: { IDX: { cur: cur || 'EUR', points } }, fx: fx ? { USD: fx } : {} });
const BM = [{ id: 'x', name: 'Índice', symbol: 'IDX', cur: 'EUR' }];

test('índices: precio en una fecha por interpolación entre semanas', () => {
  const pts = [['2024-01-05', 100], ['2024-01-12', 170]];
  assert.equal(priceAt(pts, '2024-01-05'), 100);
  assert.equal(priceAt(pts, '2024-01-08'), 130);
  assert.equal(priceAt(pts, '2023-12-01'), 100, 'antes del primer dato: el primero');
  assert.equal(priceAt(pts, '2024-02-01'), 170, 'después del último: el último');
  assert.ok(near(eurPoints({ cur: 'USD', points: [['2024-01-05', 110]] }, [['2024-01-05', 1.1]])[0][1], 100, 1e-9));
});

test('índices: con el precio quieto el índice vale lo aportado', () => {
  const d = dataWith([['2024-01-05', 1000], ['2024-03-01', 500]], 1600, '2024-06-28');
  const pts = []; for (let t = Date.UTC(2024, 0, 5); t <= Date.UTC(2024, 5, 28); t += 7 * 86400000) pts.push([new Date(t).toISOString().slice(0, 10), 50]);
  const r = compare(d, cacheOf(pts), BM);
  const s = r.series[0];
  assert.equal(s.final, 1500);
  assert.equal(s.gain, 0);
  assert.ok(Math.abs(s.xirr) < 0.01);
  assert.equal(r.portfolio.gain, 100);
  assert.equal(r.contributions[r.contributions.length - 1], 1500);
  assert.equal(r.dates[0], '2024-01-05');
});

test('índices: compra participaciones el día de cada aportación y vende en las retiradas', () => {
  // 100 € el día 0 a precio 10 (10 participaciones); 200 € cuando vale 20 (10 más);
  // retirada de 150 € cuando vale 30 (5 menos). Al final, 15 participaciones a 40 = 600 €.
  const d = dataWith([['2024-01-05', 100], ['2024-01-12', 200], ['2024-01-19', -150]], 700, '2024-01-26');
  const pts = [['2024-01-05', 10], ['2024-01-12', 20], ['2024-01-19', 30], ['2024-01-26', 40]];
  const r = compare(d, cacheOf(pts), BM);
  assert.deepEqual(r.series[0].values, [100, 400, 450, 600]);
  assert.deepEqual(r.contributions, [100, 300, 150, 150]);
  assert.equal(r.series[0].gain, 450);
  assert.equal(r.portfolio.gain, 550);
});

test('índices: un fondo en dólares se pasa a euros con el cambio de cada semana', () => {
  const d = dataWith([['2024-01-05', 1000]], 1000, '2024-01-12');
  const usd = [['2024-01-05', 110], ['2024-01-12', 110]];
  const fx = [['2024-01-05', 1.1], ['2024-01-12', 1.0]]; // el dólar se aprecia: el mismo fondo vale más en euros
  const r = compare(d, cacheOf(usd, 'USD', fx), [{ id: 'x', name: 'Índice', symbol: 'IDX', cur: 'USD' }]);
  assert.ok(near(r.series[0].final, 1100, 0.01));
});

test('índices: sin datos, o si no llegan a la primera aportación, no hay comparación', () => {
  const d = dataWith([['2024-01-05', 1000]], 1000, '2024-03-01');
  assert.equal(compare(d, null, BM), null);
  assert.match(compare(d, cacheOf([['2024-06-07', 10], ['2024-06-14', 11]]), BM).error, /no llegan hasta la primera aportación/);
});

test('índices: las aportaciones de las dos cuentas cuentan, con su signo', () => {
  const d = freshData();
  const flows = contributionFlows(d);
  const total = flows.reduce((a, f) => a + f.amount, 0);
  assert.ok(near(total, d.combined.total_contributions, 0.011));
  assert.ok(flows.every((f, i) => i === 0 || flows[i - 1].date <= f.date));
});

test('fotos de la cartera: una por día, la última manda', () => {
  const d = freshData();
  recordSnapshot(d, '2026-11-20');
  d.combined.portfolio_value_total = 1;
  recordSnapshot(d, '2026-11-20');
  recordSnapshot(d, '2026-11-18');
  assert.deepEqual(d.history.map((h) => [h.date, h.value]), [['2026-11-18', 1], ['2026-11-20', 1]]);
});

/* ---------- a través del servidor ---------- */

test('índices: los cierres diarios siguen su forma dentro de la semana pero pasan por los semanales ajustados', () => {
  const W = [['2026-11-06', 100], ['2026-11-13', 110], ['2026-11-20', 120]];
  const D = [['2026-11-06', 50], ['2026-11-10', 60], ['2026-11-13', 55], ['2026-11-17', 57], ['2026-11-20', 60], ['2026-11-21', 63]];
  const m = new Map(withDaily(W, D, 'EUR', null, null));
  assert.equal(m.get('2026-11-13'), 110, 'el cierre semanal (con dividendos) manda');
  assert.ok(near(m.get('2026-11-10'), 120, 1e-9)); // 105,71 × 60 / 52,86
  assert.ok(near(m.get('2026-11-21'), 126, 1e-9), 'después del último semanal, se mueve como el diario');
  // En dólares: el diario se pasa a euros con el cambio de cada día.
  const fxD = [['2026-11-20', 1.0], ['2026-11-21', 1.05]];
  const u = new Map(withDaily(W, D, 'USD', fxD, [['2026-11-06', 1], ['2026-11-20', 1]]));
  assert.ok(near(u.get('2026-11-21'), 120 * (63 / 1.05) / 60, 1e-9));
});

test('índices: con cierres diarios la comparación tiene un punto por día', () => {
  const d = dataWith([['2026-10-01', 1000]], 1100, '2026-11-21');
  const cache = cacheOf([['2026-09-25', 100], ['2026-10-02', 100], ['2026-11-20', 110]]);
  cache.daily = { IDX: [['2026-11-18', 50], ['2026-11-19', 51], ['2026-11-20', 55], ['2026-11-21', 56]] };
  const r = compare(d, cache, BM);
  assert.deepEqual(r.dates.slice(-4), ['2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21']);
  assert.equal(r.asOf, '2026-11-21');
  assert.equal(r.dailyFrom, '2026-11-18');
  assert.equal(compare(d, cacheOf([['2026-09-25', 100], ['2026-11-20', 110]]), BM).dailyFrom, null);
});

test('índices: cartera con solo IBKR usa period_end como valoración y tramos de 0 días dan TIR null', () => {
  const { emptyPortfolio } = require('../lib/empty');
  const d = emptyPortfolio();
  d.ibkr.period_start = '2024-01-05';
  d.ibkr.period_end = '2024-06-28';
  d.ibkr.contributions = 1000;
  d.ibkr.nav_final = 1100;
  d.ibkr.contribution_events = [['2024-01-05', 1000]];
  d.combined.total_contributions = 1000;
  d.combined.portfolio_value_total = 1100;
  const pts = [['2024-01-05', 50], ['2024-06-28', 55]];
  const r = compare(d, cacheOf(pts), BM);
  assert.equal(r.portfolio.date, '2024-06-28');
  assert.ok(isFinite(r.portfolio.xirr));

  const d0 = dataWith([['2024-01-05', 1000]], 1000, '2024-01-05');
  const r0 = compare(d0, cacheOf([['2024-01-05', 50]]), BM);
  assert.equal(r0.portfolio.xirr, null);
});

test('índices: TIR conjunta valora cada bróker en su propia fecha sin penalizar una cuenta sin actualizar', () => {
  // DEGIRO: 1.000 € el 1 ene 2024 -> 1.210 € el 1 ene 2026 (10 % anual exacto durante 2 años).
  // IBKR:   1.000 € el 1 ene 2024 -> 1.100 € el 1 ene 2025 (10 % anual exacto en su último informe, hace 1 año).
  // Si ambos ganaron exactamente un 10 % anual en sus respectivos periodos, la TIR conjunta debe ser ~10 %
  // (no ~7,5 % como ocurriría si se asumiera que IBKR no ganó nada durante 2025).
  const { emptyPortfolio } = require('../lib/empty');
  const d = emptyPortfolio();
  d.degiro_cashflow_events = [['2024-01-01', -1000]];
  d.combined.degiro_contributions = 1000;
  d.combined.degiro_total_return = 210;
  d.live_meta.valuation_iso = '2026-01-01';
  d.ibkr.period_start = '2024-01-01';
  d.ibkr.period_end = '2025-01-01';
  d.ibkr.contributions = 1000;
  d.ibkr.nav_final = 1100;
  d.ibkr.contribution_events = [['2024-01-01', 1000]];
  d.combined.total_contributions = 2000;
  d.combined.portfolio_value_total = 2310;
  const pts = [['2024-01-01', 100], ['2025-01-01', 110], ['2026-01-01', 121]];
  const r = compare(d, cacheOf(pts), BM);
  assert.ok(near(r.portfolio.xirr, 10, 0.1), `esperado ~10 %, obtenido ${r.portfolio.xirr}`);
});

test('índices: TTWROR YTD de índices en EUR usa la misma fecha de inicio YTD que la cartera', () => {
  const d = dataWith([['2025-06-01', 1000], ['2026-03-01', 5000]], 6600, '2026-07-01');
  // Snapshots de la cartera: 2026-01-01 (1100 €) -> 2026-03-01 (1100 + 5000 = 6100 €, 0 % en tramo 1) -> 2026-07-01 (6600 €)
  // Cartera YTD empieza el 2026-01-01 (181 días hasta 2026-07-01)
  d.history = [
    { date: '2025-06-01', value: 1000, contributions: 1000 },
    { date: '2026-01-01', value: 1100, contributions: 1000 },
    { date: '2026-03-01', value: 6100, contributions: 6000 },
  ];
  // Índice en USD: pasa de 100 USD (FX 1.0 -> 100 EUR) el 2026-01-01 a 132 USD (FX 1.1 -> 120 EUR) el 2026-07-01 => +20 % exacto en EUR
  const usd = [['2025-05-30', 90], ['2026-01-01', 100], ['2026-07-01', 132]];
  const fx = [['2025-05-30', 1.0], ['2026-01-01', 1.0], ['2026-07-01', 1.1]];
  const r = compare(d, cacheOf(usd, 'USD', fx), [{ id: 'sp500', name: 'S&P 500', symbol: 'IDX', cur: 'USD' }]);
  assert.equal(r.ytdStart, '2026-01-01');
  assert.equal(r.series[0].ttwror_ytd_pct, 20);
  assert.ok(r.series[0].ttwror_ytd_ann_pct > 40);
  // Cartera: (6100 - 1100 - 5000)/1100 = 0 %, luego (6600 - 6100)/6100 = +8.20 %
  assert.ok(near(r.portfolio.ttwror_ytd_pct, 8.20, 0.02));
  assert.ok(r.portfolio.ttwror_ytd_ann_pct > 16);

  // Con menos de 30 días YTD, ttwror_ytd_ann_pct del índice debe ser null
  const dShort = dataWith([['2026-01-01', 1000]], 1050, '2026-01-20');
  dShort.history = [{ date: '2026-01-01', value: 1000, contributions: 1000 }];
  const ptsShort = [['2026-01-01', 100], ['2026-01-20', 105]];
  const rShort = compare(dShort, cacheOf(ptsShort), BM);
  assert.equal(rShort.series[0].ttwror_ytd_pct, 5);
  assert.equal(rShort.series[0].ttwror_ytd_ann_pct, null);
});

function fakeDays() {
  const days = [];
  for (let t = Date.UTC(2026, 10, 20); days.length < 100; t -= 86400000) { const wd = new Date(t).getUTCDay(); if (wd && wd < 6) days.unshift(new Date(t).toISOString().slice(0, 10)); }
  return days;
}
function fakeAv(calls) {
  const weeks = [];
  for (let t = Date.UTC(2023, 9, 6); t <= Date.UTC(2026, 10, 20); t += 7 * 86400000) weeks.push(new Date(t).toISOString().slice(0, 10));
  const days = []; // 100 sesiones (días laborables) hasta el 20 nov 2026
  for (let t = Date.UTC(2026, 10, 20); days.length < 100; t -= 86400000) { const wd = new Date(t).getUTCDay(); if (wd && wd < 6) days.unshift(new Date(t).toISOString().slice(0, 10)); }
  return http.createServer((req, res) => {
    const q = Object.fromEntries(new URL(req.url, 'http://x').searchParams);
    calls.push(q.function + ':' + (q.symbol || q.from_symbol + q.to_symbol));
    let out;
    if (q.function === 'TIME_SERIES_WEEKLY_ADJUSTED') {
      const ts = {}; weeks.forEach((w, i) => { ts[w] = { '5. adjusted close': String(100 + i) }; });
      out = { 'Weekly Adjusted Time Series': ts };
    } else if (q.function === 'FX_WEEKLY') {
      const ts = {}; weeks.forEach((w) => { ts[w] = { '4. close': '1.10000' }; });
      out = { 'Time Series FX (Weekly)': ts };
    } else if (q.function === 'TIME_SERIES_DAILY') {
      const ts = {}; days.forEach((d, i) => { ts[d] = { '4. close': String(200 + i) }; });
      out = { 'Time Series (Daily)': ts };
    } else if (q.function === 'FX_DAILY') {
      const ts = {}; days.forEach((d) => { ts[d] = { '4. close': '1.10000' }; });
      out = { 'Time Series FX (Daily)': ts };
    } else out = { 'Error Message': 'Invalid API call.' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  });
}

test('servidor: descarga los índices una vez, los guarda, hace commit solo de ese archivo y luego funciona sin conexión', async (t) => {
  const dir = tempProject();
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.name', 'Prueba'); git('config', 'user.email', 'prueba@example.invalid'); git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.env\ndata/backups/\n');
  git('add', '.gitignore', 'config.json', 'data/portfolio.json'); git('commit', '-q', '-m', 'inicial');
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')); cfg.alphaVantage.delayMs = 5;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg, null, 2)); git('commit', '-qam', 'config');
  const calls = [];
  const fake = fakeAv(calls);
  const days = fakeDays();
  const avPort = await listen(fake);
  fs.writeFileSync(path.join(dir, '.env'), `ALPHAVANTAGE_API_KEY=K\nALPHAVANTAGE_BASE_URL=http://127.0.0.1:${avPort}\n`);
  delete process.env.ALPHAVANTAGE_API_KEY; delete process.env.ALPHAVANTAGE_BASE_URL;
  const { server } = createApp(dir, { quiet: true });
  const port = await listen(server);
  t.after(async () => { await close(server); if (fake.listening) await close(fake); });

  assert.equal((await raw(port, 'GET', '/api/portfolio')).json.benchmark, null, 'sin datos todavía');
  const r = await raw(port, 'POST', '/api/indices/refresh', { body: {} });
  assert.equal(r.status, 200);
  assert.deepEqual(calls, ['TIME_SERIES_WEEKLY_ADJUSTED:SPY', 'TIME_SERIES_WEEKLY_ADJUSTED:QQQ', 'FX_WEEKLY:EURUSD', 'TIME_SERIES_DAILY:SPY', 'TIME_SERIES_DAILY:QQQ', 'FX_DAILY:EURUSD']);
  assert.match(r.json.saved.summary, /^Índices actualizados hasta el 20 nov 2026$/);
  assert.equal(r.json.saved.commit.done, true);
  assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD').split('\n'), ['data/indices.json']);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'indices.json'), 'utf8'));
  assert.equal(saved.daily.SPY.length, 100);
  assert.equal(saved.fxDaily.USD.length, 100);
  assert.equal(r.json.benchmark.dailyFrom, days[0]);
  assert.ok(r.json.benchmark.dates.includes('2026-11-19'), 'un punto por día donde hay diarios');

  // El último cierre de un índice (desde la ventana de precios) también acumula diarios.
  const q = await raw(port, 'GET', '/api/indices/daily?symbol=SPY');
  assert.equal(q.status, 200);
  assert.equal(q.json.symbol, 'SPY'); assert.equal(q.json.day, '2026-11-20'); assert.equal(q.json.cached, true);
  assert.equal((await raw(port, 'GET', '/api/indices/daily?symbol=ROL')).status, 400, 'solo índices de referencia');

  // Repetirla enseguida no gasta cupo: lo ya descargado sale de la memoria.
  calls.length = 0;
  await raw(port, 'POST', '/api/indices/refresh', { body: {} });
  assert.deepEqual(calls, []);
  const b = r.json.benchmark;
  assert.deepEqual(b.series.map((s) => s.symbol), ['SPY', 'QQQ']);
  assert.equal(b.asOf, '2026-11-20');
  assert.ok(b.series.every((s) => s.final > 0 && s.values.length === b.dates.length));
  assert.ok(near(b.contributions[b.contributions.length - 1], r.json.data.combined.total_contributions, 0.011));
  const cache = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'indices.json'), 'utf8'));
  assert.ok(cache.series.SPY.points[0][0] >= '2023-09-01', 'solo guarda desde poco antes de la primera aportación');

  // Un guardado normal deja una foto del valor de la cartera.
  const m = await raw(port, 'POST', '/api/movements', { body: { tipo: 'aportacion', fecha: '2026-10-05', importe: 10 } });
  assert.equal(m.status, 200);
  assert.equal(m.json.data.history.length, 1);
  assert.equal(m.json.benchmark.portfolio.history.length, 1);

  // Sin conexión: la comparación y el informe siguen saliendo de la caché.
  await close(fake);
  const again = (await raw(port, 'GET', '/api/portfolio')).json;
  assert.equal(again.benchmark.series.length, 2);
  const md = (await raw(port, 'GET', '/api/report?format=md')).text;
  assert.match(md, /## Comparación con índices \(mismo dinero, mismas fechas\)/);
  assert.match(md, /\| S&P 500 \(SPY\) \|/);
  assert.ok(!/undefined|NaN|null|Infinity/.test(md));
});

test('índices: TTWROR YTD estricto devuelve null si la cartera existía antes del 1 ene y no hay valoración de enero', () => {
  // Cartera existente desde 2023-11-08, con fotos guardadas solo desde 2026-11-21 hasta 2026-12-03
  const d = dataWith([['2023-11-08', 1000], ['2025-05-01', 2000]], 3600, '2026-12-03');
  d.history = [
    { date: '2026-11-21', value: 3333.64, contributions: 3000 },
    { date: '2026-11-25', value: 3420, contributions: 3000 },
    { date: '2026-12-01', value: 3510, contributions: 3000 },
    { date: '2026-12-03', value: 3600, contributions: 3000 },
  ];
  const pts = [
    ['2023-11-03', 100],
    ['2025-05-02', 110],
    ['2026-01-01', 120],
    ['2026-11-20', 130],
    ['2026-12-02', 138],
  ];
  const r = compare(d, cacheOf(pts), BM);
  assert.equal(r.portfolio.ytd, null, 'no debe devolver un +7,99 % parcial como YTD');
  assert.equal(r.portfolio.ttwror_ytd_pct, null);
  assert.equal(r.portfolio.ttwror_ytd_ann_pct, null);
  assert.equal(r.portfolio.ytd_reason, 'sin_valoracion_enero');
  assert.equal(r.ytdStart, '2026-01-01', 'el índice sí se calcula desde el 1 de enero');
  assert.equal(r.series[0].ttwror_ytd_pct, 15, '138/120 - 1 = +15 % exacto en el año');
  assert.equal(r.portfolio.daily, null);
  assert.equal(r.portfolio.history.length, 4);
});

test('índices: opts.dailySeries calcula TTWROR YTD y Total encadenado por flujos desde el 1 ene y expone portfolio.daily', () => {
  // Cartera desde 2025-06-01:
  // - 2025-06-01: aporta 1000 € -> valor 1000 €
  // - 2025-12-31 (dentro de ±5d del 1 ene 2026): valor 1200 € (+20 % en 2025)
  // - 2026-03-01: aporta 1000 € -> valor al cierre 2320 € (subperiodo 1 YTD: (2320 - 1200 - 1000)/1200 = +10 %)
  // - 2026-07-01: valor 2552 € (subperiodo 2 YTD: (2552 - 2320)/2320 = +10 %)
  // TTWROR YTD encadenado: 1.10 * 1.10 - 1 = +21.00 % exacto
  // TTWROR Total encadenado: 1.20 * 1.10 * 1.10 - 1 = +45.20 % exacto
  const d = dataWith([['2025-06-01', 1000], ['2026-03-01', 1000]], 2552, '2026-07-01');
  d.history = [{ date: '2026-06-25', value: 2500, contributions: 2000 }];
  const dailySeries = [
    { date: '2025-06-01', value: 1000, contributions: 1000 },
    { date: '2025-12-31', value: 1200, contributions: 1000 },
    { date: '2026-03-01', value: 2320, contributions: 2000 },
    { date: '2026-07-01', value: 2552, contributions: 2000 },
  ];
  const pts = [['2025-05-30', 100], ['2025-12-31', 110], ['2026-03-01', 115], ['2026-07-01', 121]];
  const r = compare(d, cacheOf(pts), { benchmarks: BM, dailySeries });
  assert.equal(r.portfolio.ytd_reason, null);
  assert.equal(r.ytdStart, '2025-12-31');
  assert.ok(near(r.portfolio.ttwror_ytd_pct, 21.0, 0.02), `esperado 21 %, obtenido ${r.portfolio.ttwror_ytd_pct}`);
  assert.ok(near(r.portfolio.ytd, 21.0, 0.02));
  assert.ok(near(r.portfolio.ttwror_total_pct, 45.2, 0.02), `esperado 45.2 %, obtenido ${r.portfolio.ttwror_total_pct}`);
  assert.equal(r.portfolio.daily.length, 4);
  assert.equal(r.portfolio.history.length, 2, 'mantiene aparte las fotos guardadas del usuario');
});

test('índices: compare() conserva fotos guardadas con fecha posterior a valuation_iso', () => {
  const d = dataWith([['2026-01-05', 1000]], 1150, '2026-11-13');
  d.history = [
    { date: '2026-11-10', value: 1080, contributions: 1000 },
    { date: '2026-11-25', value: 1120, contributions: 1000 },
    { date: '2026-12-03', value: 1150, contributions: 1000 },
  ];
  const pts = [['2026-01-02', 100], ['2026-12-02', 110]];
  const r = compare(d, cacheOf(pts), BM);
  assert.ok(r.portfolio.history.some((h) => h.date === '2026-11-10'));
  assert.ok(r.portfolio.history.some((h) => h.date === '2026-11-25'), 'debe conservar snapshot posterior a valuation_iso');
  assert.ok(r.portfolio.history.some((h) => h.date === '2026-12-03'), 'debe conservar snapshot más reciente');
});

test('UI evolución: los puntos guardados de Tu cartera se mantienen visibles en TODAS las franjas de tiempo (Valor y Ganancia)', () => {
  const vm = require('vm');
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const startMarker = '  /* ================= EVOLUCIÓN FRENTE A LOS ÍNDICES ================= */';
  const endMarker = '  /* ---- Chart 1: cumulative contributions, stacked area (all active brokers) ---- */';
  const i0 = appSrc.indexOf(startMarker);
  const i1 = appSrc.indexOf(endMarker);
  assert.ok(i0 > 0 && i1 > i0, 'debe localizar el bloque de evolución en public/app.js');
  const benchBlock = appSrc.slice(i0, i1);

  // DOM ligero para ejercitar draw(), drawValues(), drawGains() y los botones [data-range]/[data-mode].
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.attrs = {};
      this.dataset = {};
      this.children = [];
      this.listeners = {};
      this.style = {};
      this.classList = {
        set: new Set(),
        toggle: (c, on) => { if (on) this.classList.set.add(c); else this.classList.set.delete(c); },
      };
      this._innerHTML = '';
      this.textContent = '';
      this.hidden = false;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[key] = String(v);
      }
    }
    getAttribute(k) { return this.attrs[k]; }
    appendChild(ch) { this.children.push(ch); return ch; }
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
    click() { (this.listeners.click || []).forEach((fn) => fn({ target: this })); }
    getBoundingClientRect() { return { left: 0, width: 1100, top: 0, height: 340 }; }
    set innerHTML(html) {
      this._innerHTML = String(html || '');
      this.children = [];
      // Parse buttons with data-range or data-mode and key ids (#bench-range, #bench-chart)
      const btnRe = /<button[^>]*data-(range|mode)="([^"]+)"[^>]*>/g;
      let m;
      while ((m = btnRe.exec(this._innerHTML))) {
        const b = new FakeEl('button');
        b.setAttribute('data-' + m[1], m[2]);
        this.children.push(b);
      }
      if (this._innerHTML.includes('id="bench-range"')) {
        const p = new FakeEl('p'); p.id = 'bench-range'; this.children.push(p);
      }
      if (this._innerHTML.includes('id="bench-chart"')) {
        const d = new FakeEl('div'); d.id = 'bench-chart'; this.children.push(d);
      }
      if (this._innerHTML.includes('legend-contrib')) {
        const sp = new FakeEl('span'); sp.setAttribute('class', 'legend-item legend-contrib'); this.children.push(sp);
      }
    }
    get innerHTML() { return this._innerHTML; }
    findAll(pred) {
      const out = [];
      const walk = (n) => {
        if (pred(n)) out.push(n);
        (n.children || []).forEach(walk);
      };
      walk(this);
      return out;
    }
    querySelectorAll(sel) {
      if (sel === '[data-range]') return this.findAll((n) => n.dataset.range != null);
      if (sel === '[data-mode]') return this.findAll((n) => n.dataset.mode != null);
      return [];
    }
    querySelector(sel) {
      if (sel === '.legend-contrib') return this.findAll((n) => (n.attrs.class || '').includes('legend-contrib'))[0] || null;
      return null;
    }
  }

  // Construir benchmark con 5 puntos guardados (2026-11-21..2026-12-03) e índices con diarios desde julio 2026
  const d = dataWith([['2023-11-08', 10000], ['2025-04-01', 20000], ['2026-03-30', 9226.8]], 56743.44, '2026-12-03');
  d.history = [
    { date: '2026-11-21', value: 52544.17, contributions: 39226.8 },
    { date: '2026-11-25', value: 53819.77, contributions: 39226.8 },
    { date: '2026-11-27', value: 53915.93, contributions: 39226.8 },
    { date: '2026-12-01', value: 55271.23, contributions: 39226.8 },
    { date: '2026-12-03', value: 56743.44, contributions: 39226.8 },
  ];
  const weekly = [];
  for (let t = Date.UTC(2023, 10, 3); t <= Date.UTC(2026, 11, 2); t += 7 * 86400000) {
    weekly.push([new Date(t).toISOString().slice(0, 10), 400 + (t - Date.UTC(2023, 10, 3)) / (86400000 * 10)]);
  }
  const daily = [];
  for (let t = Date.UTC(2026, 6, 10); t <= Date.UTC(2026, 11, 2); t += 86400000) {
    const wd = new Date(t).getUTCDay();
    if (wd && wd < 6) daily.push([new Date(t).toISOString().slice(0, 10), 500 + (t - Date.UTC(2026, 6, 10)) / (86400000 * 5)]);
  }
  const cache = { fetched: '2026-12-03', series: { SPY: { cur: 'EUR', points: weekly } }, fx: {}, daily: { SPY: daily }, fxDaily: {} };
  const B = compare(d, cache, [{ id: 'sp500', name: 'S&P 500', symbol: 'SPY', cur: 'EUR' }]);

  const bodyEl = new FakeEl('div');
  bodyEl.id = 'bench-body';
  const doc = {
    getElementById(id) {
      if (id === 'bench-body') return bodyEl;
      return bodyEl.findAll((n) => n.id === id)[0] || null;
    },
  };
  const svg = (tag, attrs) => {
    const el = new FakeEl(tag);
    Object.keys(attrs || {}).forEach((k) => el.setAttribute(k, attrs[k]));
    return el;
  };
  const store = new Map();
  const sandbox = {
    document: doc,
    localStorage: { getItem: (k) => store.get(k) || null, setItem: (k, v) => store.set(k, String(v)) },
    PAYLOAD: { benchmark: B },
    CONFIG: { benchmarks: [{ id: 'sp500', name: 'S&P 500', symbol: 'SPY', cur: 'EUR' }] },
    STATUS: { hasApiKey: false },
    HAS: { degiro: true, ibkr: true },
    DATA: { live_meta: { fetched_date: '3 dic 2026' } },
    ibkr: { period_end: '2026-11-13' },
    MESES: ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'],
    esc: (s) => String(s == null ? '' : s),
    sg: (v) => (v > 0 ? 'pos' : (v < 0 ? 'neg' : '')),
    eur: (n) => `${n} €`,
    eurShort: (n) => `${n} €`,
    pct: (n) => `${n} %`,
    isoLabel: (iso) => String(iso),
    svg,
    showTooltip: () => {},
    hideTooltip: () => {},
    api: async () => ({}),
    reloadWithToast: () => {},
    Math, Date, Number, String, Array, Object, Set, Map,
  };
  vm.runInNewContext(benchBlock, sandbox);

  // Verifica que TTWROR YTD de Tu cartera muestra "—" (no +7,99 %)
  assert.match(bodyEl.innerHTML, /class="bench-me"[\s\S]*?>—<\/td>/);

  const rangeBtns = bodyEl.querySelectorAll('[data-range]');
  const modeBtns = bodyEl.querySelectorAll('[data-mode]');
  const allRanges = ['TOTAL', '3A', '1A', 'YTD', '6M', '3M', '1M', '1S', '1D'];

  for (const modeId of ['VALUE', 'GAIN']) {
    modeBtns.find((b) => b.dataset.mode === modeId).click();
    for (const rid of allRanges) {
      rangeBtns.find((b) => b.dataset.range === rid).click();
      const chart = doc.getElementById('bench-chart');
      const circles = chart.findAll((n) => n.tagName === 'CIRCLE' && (n.attrs.class || '').includes('bench-port-dot'));
      assert.ok(circles.length >= 1, `mode=${modeId} range=${rid} debe dibujar puntos guardados de Tu cartera`);
      if (['TOTAL', '3A', '1A', 'YTD', '6M', '3M', '1M'].includes(rid)) {
        assert.equal(circles.length, 5, `mode=${modeId} range=${rid} debe mostrar los 5 puntos guardados`);
      }
      if (rid === '1S') {
        assert.ok(circles.length >= 3, `mode=${modeId} range=1S debe mostrar los puntos de la última semana`);
      }
    }
  }
});

test('UI evolución: con serie diaria continua (portfolio.daily) dibuja curva lineal y solo 1 punto final (sin puntos flotantes intermedios)', () => {
  const vm = require('vm');
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const startMarker = '  /* ================= EVOLUCIÓN FRENTE A LOS ÍNDICES ================= */';
  const endMarker = '  /* ---- Chart 1: cumulative contributions, stacked area (all active brokers) ---- */';
  const benchBlock = appSrc.slice(appSrc.indexOf(startMarker), appSrc.indexOf(endMarker));

  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.attrs = {};
      this.dataset = {};
      this.children = [];
      this.listeners = {};
      this.style = {};
      this.classList = {
        set: new Set(),
        toggle: (c, on) => { if (on) this.classList.set.add(c); else this.classList.set.delete(c); },
      };
      this._innerHTML = '';
      this.textContent = '';
      this.hidden = false;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[key] = String(v);
      }
    }
    getAttribute(k) { return this.attrs[k]; }
    appendChild(ch) { this.children.push(ch); return ch; }
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
    click() { (this.listeners.click || []).forEach((fn) => fn({ target: this })); }
    getBoundingClientRect() { return { left: 0, width: 1100, top: 0, height: 340 }; }
    set innerHTML(html) {
      this._innerHTML = String(html || '');
      this.children = [];
      const btnRe = /<button[^>]*data-(range|mode)="([^"]+)"[^>]*>/g;
      let m;
      while ((m = btnRe.exec(this._innerHTML))) {
        const b = new FakeEl('button');
        b.setAttribute('data-' + m[1], m[2]);
        this.children.push(b);
      }
      if (this._innerHTML.includes('id="bench-range"')) {
        const p = new FakeEl('p'); p.id = 'bench-range'; this.children.push(p);
      }
      if (this._innerHTML.includes('id="bench-chart"')) {
        const d = new FakeEl('div'); d.id = 'bench-chart'; this.children.push(d);
      }
      if (this._innerHTML.includes('legend-contrib')) {
        const sp = new FakeEl('span'); sp.setAttribute('class', 'legend-item legend-contrib'); this.children.push(sp);
      }
    }
    get innerHTML() { return this._innerHTML; }
    findAll(pred) {
      const out = [];
      const walk = (n) => {
        if (pred(n)) out.push(n);
        (n.children || []).forEach(walk);
      };
      walk(this);
      return out;
    }
    querySelectorAll(sel) {
      if (sel === '[data-range]') return this.findAll((n) => n.dataset.range != null);
      if (sel === '[data-mode]') return this.findAll((n) => n.dataset.mode != null);
      return [];
    }
    querySelector(sel) {
      if (sel === '.legend-contrib') return this.findAll((n) => (n.attrs.class || '').includes('legend-contrib'))[0] || null;
      return null;
    }
  }

  const d = dataWith([['2025-01-03', 10000], ['2026-03-30', 29226.8]], 56743.44, '2026-12-03');
  d.history = [
    { date: '2026-11-21', value: 52544.17, contributions: 39226.8 },
    { date: '2026-11-25', value: 53819.77, contributions: 39226.8 },
    { date: '2026-11-27', value: 53915.93, contributions: 39226.8 },
    { date: '2026-12-01', value: 55271.23, contributions: 39226.8 },
    { date: '2026-12-03', value: 56743.44, contributions: 39226.8 },
  ];
  const weekly = [];
  for (let t = Date.UTC(2025, 0, 3); t <= Date.UTC(2026, 11, 2); t += 7 * 86400000) {
    weekly.push([new Date(t).toISOString().slice(0, 10), 400 + (t - Date.UTC(2025, 0, 3)) / (86400000 * 10)]);
  }
  const dailyIdx = [];
  const dailyPort = [];
  for (let t = Date.UTC(2026, 6, 10); t <= Date.UTC(2026, 11, 2); t += 86400000) {
    const iso = new Date(t).toISOString().slice(0, 10);
    const wd = new Date(t).getUTCDay();
    if (wd && wd < 6) dailyIdx.push([iso, 500 + (t - Date.UTC(2026, 6, 10)) / (86400000 * 5)]);
    dailyPort.push({ date: iso, value: 48000 + (t - Date.UTC(2026, 6, 10)) / 86400000 * 60, contributions: 39226.8 });
  }
  dailyPort.push({ date: '2026-12-03', value: 56743.44, contributions: 39226.8 });
  const cache = { fetched: '2026-12-03', series: { SPY: { cur: 'EUR', points: weekly } }, fx: {}, daily: { SPY: dailyIdx }, fxDaily: {} };
  const B = compare(d, cache, { benchmarks: [{ id: 'sp500', name: 'S&P 500', symbol: 'SPY', cur: 'EUR' }], dailySeries: dailyPort });

  const bodyEl = new FakeEl('div');
  bodyEl.id = 'bench-body';
  const doc = {
    getElementById(id) {
      if (id === 'bench-body') return bodyEl;
      return bodyEl.findAll((n) => n.id === id)[0] || null;
    },
  };
  const svg = (tag, attrs) => {
    const el = new FakeEl(tag);
    Object.keys(attrs || {}).forEach((k) => el.setAttribute(k, attrs[k]));
    return el;
  };
  const store = new Map();
  const sandbox = {
    document: doc,
    localStorage: { getItem: (k) => store.get(k) || null, setItem: (k, v) => store.set(k, String(v)) },
    PAYLOAD: { benchmark: B },
    CONFIG: { benchmarks: [{ id: 'sp500', name: 'S&P 500', symbol: 'SPY', cur: 'EUR' }] },
    STATUS: { hasApiKey: false },
    HAS: { degiro: true, ibkr: true },
    DATA: { live_meta: { fetched_date: '3 dic 2026' } },
    ibkr: { period_end: '2026-11-13' },
    MESES: ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'],
    esc: (s) => String(s == null ? '' : s),
    sg: (v) => (v > 0 ? 'pos' : (v < 0 ? 'neg' : '')),
    eur: (n) => `${n} €`,
    eurShort: (n) => `${n} €`,
    pct: (n) => `${n} %`,
    isoLabel: (iso) => String(iso),
    svg,
    showTooltip: () => {},
    hideTooltip: () => {},
    api: async () => ({}),
    reloadWithToast: () => {},
    Math, Date, Number, String, Array, Object, Set, Map,
  };
  vm.runInNewContext(benchBlock, sandbox);

  // La leyenda de Tu cartera debe usar línea continua (legend-line) en lugar de punto
  assert.match(bodyEl.innerHTML, /<span class="legend-line" style="background:var\(--brand\)"><\/span>Tu cartera/);

  const rangeBtns = bodyEl.querySelectorAll('[data-range]');
  const modeBtns = bodyEl.querySelectorAll('[data-mode]');
  for (const modeId of ['VALUE', 'GAIN']) {
    modeBtns.find((b) => b.dataset.mode === modeId).click();
    for (const rid of ['TOTAL', '3M', '1M', '1S', '1D']) {
      rangeBtns.find((b) => b.dataset.range === rid).click();
      const chart = doc.getElementById('bench-chart');
      const brandPaths = chart.findAll((n) => n.tagName === 'PATH' && (n.attrs.style || '').includes('stroke:var(--brand)'));
      const circles = chart.findAll((n) => n.tagName === 'CIRCLE' && (n.attrs.class || '').includes('bench-port-dot'));
      assert.equal(brandPaths.length, 1, `mode=${modeId} range=${rid} debe dibujar la curva continua verde`);
      assert.equal(circles.length, 1, `mode=${modeId} range=${rid} debe mostrar solo 1 punto final (sin puntos intermedios)`);
    }
  }
});
