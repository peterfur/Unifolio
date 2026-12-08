'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { freshData, tempProject, near } = require('./helpers');
const { sampleDegiro, sampleIbkr, ibkrCsv } = require('./extractos');
const degiro = require('../lib/degiro');
const ibkr = require('../lib/ibkr');
const { rebuild } = require('../lib/rebuild');
const { applyMovement } = require('../lib/movements');
const { runChecks } = require('../lib/checks');

/* ============ DEGIRO ============ */

test('DEGIRO: lectura del CSV, con filas de continuación y cantidades con punto de millar', () => {
  const b = sampleDegiro();
  let csv = b.csv();
  // DEGIRO parte en dos filas las descripciones largas: se simula con la compra de Gamma.
  assert.ok(csv.includes('"Compra 1.000 Gamma PLC@0,3 EUR (GB0000000003)"'));
  csv = csv.replace(/^(.*)"Compra 1\.000 Gamma PLC@0,3 EUR \(GB0000000003\)"(.*)$/m, '$1"Compra 1.000 Gamma PLC@0,3 EUR"$2\n,,,,,(GB0000000003),,,,,,');
  const rows = degiro.parseDegiroCsv('﻿' + csv.replace(/\n/g, '\r\n'));
  assert.equal(rows.length, b.rows.length);
  assert.ok(rows.some((r) => r[5] === 'Compra 1.000 Gamma PLC@0,3 EUR (GB0000000003)'));
  assert.equal(rows[0][0], '10-04-2024', 'la primera fila es la más reciente');
  assert.throws(() => degiro.parseDegiroCsv('a,b,c\n1,2,3\n'), /Estado de cuenta/);
  assert.equal(degiro.looksLikeDegiro(csv), true);
  assert.equal(degiro.looksLikeDegiro('Statement,Header,x'), false);
});

test('DEGIRO: reconstrucción completa desde el extracto', () => {
  const rows = degiro.parseDegiroCsv(sampleDegiro().csv());
  const d = degiro.deriveDegiro(rows, null);
  assert.deepEqual(d.warnings, []);
  assert.equal(d.unknownCount, 0);
  const c = d.combined;
  assert.equal(c.degiro_deposits_gross, 1500);
  assert.equal(c.degiro_withdrawals, -200);
  assert.deepEqual(c.degiro_fees_breakdown, { trade: -8, market_conn: -2.5, adr: 0, trustly: -1, fr_tax: 0 });
  assert.equal(c.degiro_interest, -1.1);
  assert.equal(c.degiro_div_gross, 4);
  assert.equal(c.degiro_div_tax, -0.6);
  assert.equal(c.degiro_cash_wallet, 940.8);
  assert.equal(c.degiro_date_min, '2024-01-10');
  assert.equal(c.degiro_date_max, '2024-04-10');
  // Posiciones: quedan 6 Acme (coste medio 20,20 con comisión) y 1000 Gamma.
  assert.deepEqual(d.positions.map((p) => [p.id, p.name, p.qty, p.cost_total, p.cost_avg, p.last_price, p.last_price_cur, p.last_price_date, p.opened]), [
    ['GB0000000003:EUR', 'Gamma Plc', 1000, 302, 0.302, 0.3, 'EUR', '03-04-2024', '2024-04-03'],
    ['NL0000000001:EUR', 'Acme Nv', 6, 121.2, 20.2, 25, 'EUR', '01-03-2024', '2024-01-10'],
  ]);
  // Realizado: Acme 4 × 25 − 2 − 4 × 20,20 = 17,20 ; Beta 250 − 1 − 201 = 48.
  assert.deepEqual(d.realized.map((r) => [r.isin, r.pl]).sort(), [['NL0000000001', 17.2], ['US0000000002', 48]]);
  assert.deepEqual(d.behavior.episodes, [{ isin: 'US0000000002', name: 'BETA INC', open: '2024-01-15T00:00:00', close: '2024-03-05T00:00:00', holding_days: 50, pnl: 48 }]);
  assert.deepEqual(d.dividends, [{ account: 'DEGIRO', name: 'Beta Inc', isin: 'US0000000002', cur: 'USD', gross_native: 5, gross_eur: 4, tax_eur: -0.6, approx: false }]);
  assert.deepEqual(d.cashflows, [['2024-01-10', -1000], ['2024-04-02', -500], ['2024-04-10', 200]]);
  assert.deepEqual(d.monthly, [{ month: '2024-01', degiro: 1000 }, { month: '2024-04', degiro: 300 }]);
  assert.deepEqual(d.behavior.quarterly.map((q) => [q.quarter, q.n_trades, q.n_buys, q.n_sells, q.tickers, q.capital, q.avg_buy_size]), [
    ['2024-Q1', 5, 3, 2, 2, 403, 134.33], // la compra de Beta se ejecutó en dos tramos
    ['2024-Q2', 1, 1, 0, 1, 302, 302],
  ]);
  // El efectivo reconstruido coincide con el saldo que da el propio extracto.
  const implied = 1300 + 65.2 + 3.4 - 1.1 - 3.5 - 423.2;
  assert.ok(near(implied, c.degiro_cash_wallet));
  assert.deepEqual(degiro.balanceGaps(rows), []);
  assert.equal(degiro.openingBalance(rows), 0);
});

test('DEGIRO: extractos con fechas solapadas no duplican nada, se importen en el orden que sea', () => {
  const b = sampleDegiro();
  const full = degiro.parseDegiroCsv(b.csv());
  const early = degiro.parseDegiroCsv(b.csv((d) => d <= '2024-03-01'));
  const late = degiro.parseDegiroCsv(b.csv((d) => d >= '2024-02-10'));
  assert.ok(early.length + late.length > full.length, 'los dos trozos comparten filas');

  const m1 = degiro.mergeLedger([], early);
  assert.equal(m1.added, early.length);
  const m2 = degiro.mergeLedger(m1.rows, late);
  assert.equal(m2.added, full.length - early.length);
  assert.equal(m2.duplicates, early.length + late.length - full.length);
  assert.deepEqual(m2.rows, full, 'unidos dan exactamente el extracto completo');

  const reverse = degiro.mergeLedger(degiro.mergeLedger([], late).rows, early);
  assert.deepEqual(reverse.rows, full, 'en orden inverso, lo mismo');

  const again = degiro.mergeLedger(m2.rows, full);
  assert.equal(again.added, 0);
  assert.equal(again.duplicates, full.length);
  assert.deepEqual(again.rows, full, 'volver a importar todo no cambia nada');
  assert.deepEqual(degiro.deriveDegiro(m2.rows, null), degiro.deriveDegiro(full, null));
  assert.deepEqual(degiro.parseLedger(degiro.serializeLedger(full)), full, 'el libro se guarda y se vuelve a leer igual');
});

test('DEGIRO: una empresa que cambia de nombre entre dos exportaciones no se duplica', () => {
  const b = sampleDegiro();
  const before = degiro.parseDegiroCsv(b.csv());
  const renamed = degiro.parseDegiroCsv(b.csv().replace(/ACME NV/g, 'ACME HOLDING NV').replace(/Acme NV@/g, 'Acme Holding NV@'));
  const m = degiro.mergeLedger(before, renamed);
  assert.equal(m.added, 0);
  assert.equal(m.rows.length, before.length);
});

test('DEGIRO: si falta un tramo de fechas se detecta por el salto en el saldo', () => {
  const b = sampleDegiro();
  const early = degiro.parseDegiroCsv(b.csv((d) => d <= '2024-02-10'));
  const late = degiro.parseDegiroCsv(b.csv((d) => d >= '2024-03-31'));
  const merged = degiro.mergeLedger(early, late).rows;
  const gaps = degiro.balanceGaps(merged);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].after, '2024-02-10');
  assert.equal(gaps[0].before, '2024-03-31');
  // Un extracto que no empieza al abrir la cuenta: el saldo de partida no es cero.
  assert.equal(degiro.openingBalance(late), 944.9);
  // Y una venta sin sus compras no se puede reconstruir.
  assert.throws(() => degiro.deriveDegiro(degiro.parseDegiroCsv(b.csv((d) => d >= '2024-03-01')), null), /sin sus compras anteriores/);
});

test('DEGIRO: un dividendo en divisa aún sin convertir se estima y se marca como aproximado', () => {
  const b = sampleDegiro().dividend('2024-04-20', '09:00', 'BETA INC', 'US0000000002', 'USD', 10, 1.5);
  const d = degiro.deriveDegiro(degiro.parseDegiroCsv(b.csv()), null);
  assert.equal(d.warnings.length, 1);
  assert.match(d.warnings[0], /aún no ha convertido/);
  const row = d.dividends[0];
  assert.equal(row.approx, true);
  assert.ok(near(row.gross_eur, 4 + 10 / 1.2)); // último tipo de cambio visto en USD: 1,20
});

test('DEGIRO: el mismo valor en dos líneas de cotización son dos posiciones', () => {
  const b = sampleDegiro()
    .deposit('2024-05-01', '09:00', 2000)
    .trade('2024-05-02', '10:00', 'Compra', 'ACME NV', 'NL0000000001', 'Acme NV', 'USD', [[5, 30]], 1, 'o-6', 1.2);
  const d = degiro.deriveDegiro(degiro.parseDegiroCsv(b.csv()), null);
  assert.deepEqual(d.positions.map((p) => [p.id, p.qty, p.cost_total]).sort(), [['GB0000000003:EUR', 1000, 302], ['NL0000000001:EUR', 6, 121.2], ['NL0000000001:USD', 5, 126]]);
});

/* ============ Interactive Brokers ============ */

test('IBKR: lectura de un informe de actividad', () => {
  const { first } = sampleIbkr();
  const p = ibkr.parseIbkrCsv(first, 'uno.csv');
  assert.deepEqual([p.statement.start, p.statement.end, p.statement.account, p.statement.twr_pct, p.statement.nav_start, p.statement.nav_end], ['2024-01-01', '2024-06-30', 'U0000001', 12.5, 0, 1081]);
  assert.equal(p.statement.commissions_ok, true);
  assert.deepEqual(p.statement.positions, [{ sym: 'DLT', name: 'Delta Corp', isin: 'US0000000009', qty: 10, cur: 'USD', cost_u: 100.1, cost_tot: 1001, price: 110, value: 1100, pl_eur: 89.1, ret_pct: 9.89, value_eur: 990, cost_eur: 900.9 }]);
  assert.equal(p.events.trades.length, 1);
  assert.ok(near(p.events.trades[0].fee_eur, -0.9));
  assert.deepEqual(p.events.deposits.map((d) => [d.date, d.eur]), [['2024-01-02', 1000]]);
  assert.ok(near(p.events.dividends[0].eur, 9));
  assert.ok(near(p.events.withholding[0].eur, -1.35));
  assert.throws(() => ibkr.parseIbkrCsv('Statement,Header,Field Name,Field Value\nStatement,Data,Title,Activity Statement\n'), /español/);
  assert.throws(() => ibkr.parseIbkrCsv('hola'), /Interactive Brokers/);
});

test('IBKR: dos informes que comparten un día se unen sin repetir, en cualquier orden', () => {
  const { first, second } = sampleIbkr();
  const a = ibkr.parseIbkrCsv(first, 'uno.csv'), b = ibkr.parseIbkrCsv(second, 'dos.csv');
  const m1 = ibkr.mergeIbkr(ibkr.emptyLedger(), a);
  const m2 = ibkr.mergeIbkr(m1.ledger, b);
  assert.equal(m2.duplicates, 2, 'el dividendo del 30 de junio y su retención vienen en los dos');
  const d = ibkr.deriveIbkr(m2.ledger);
  const x = d.ibkr;
  assert.deepEqual([x.period_start, x.period_end, x.nav_initial, x.nav_final], ['2024-01-01', '2024-12-31', 0, 1760]);
  assert.equal(x.contributions, 1500);
  assert.deepEqual(x.contribution_events, [['2024-01-02', 1000], ['2024-09-01', 600], ['2024-12-20', -100]]);
  assert.equal(x.result, 260);
  assert.equal(x.div_gross, 22.5); // 9 + 13,50: el del 30 de junio cuenta una sola vez
  assert.equal(x.div_tax, -3.51);
  assert.equal(x.fees, -1.85);
  assert.deepEqual([x.stocks_cost, x.stocks_value, x.stocks_pl], [1521.9, 1710, 188.1]);
  assert.deepEqual(x.positions.map((p) => [p.sym, p.qty, p.value]), [['DLT', 15, 1800]], 'las posiciones son las del informe más reciente');
  assert.deepEqual(x.coverage_gaps, []);
  assert.deepEqual(d.dividendRows, [{ account: 'IBKR', name: 'DLT · Delta Corp', isin: 'US0000000009', cur: 'USD', gross_native: 25, gross_eur: 22.5, tax_eur: -3.51, approx: false }]);
  assert.deepEqual(d.warnings, []);

  const reverse = ibkr.mergeIbkr(ibkr.mergeIbkr(ibkr.emptyLedger(), b).ledger, a);
  assert.deepEqual(reverse.ledger, m2.ledger, 'importados al revés, el libro es idéntico');
  const again = ibkr.mergeIbkr(m2.ledger, a);
  assert.equal(again.added, 0);
  assert.equal(again.replaced, true);
  assert.deepEqual(again.ledger, m2.ledger);
});

test('IBKR: hueco entre informes y primer informe que no arranca de cero', () => {
  const { first } = sampleIbkr();
  const later = ibkrCsv({ start: '2024-08-01', end: '2024-12-31', navStart: 1100, cash: 50, twr: 1, positions: [], trades: [], deposits: [], dividends: [] });
  const L = ibkr.mergeIbkr(ibkr.mergeIbkr(ibkr.emptyLedger(), ibkr.parseIbkrCsv(first)).ledger, ibkr.parseIbkrCsv(later)).ledger;
  assert.deepEqual(ibkr.deriveIbkr(L).ibkr.coverage_gaps, [{ from: '2024-07-01', to: '2024-07-31' }]);
  const alone = ibkr.deriveIbkr(ibkr.mergeIbkr(ibkr.emptyLedger(), ibkr.parseIbkrCsv(later)).ledger);
  assert.equal(alone.ibkr.contributions, 1100, 'lo que ya había cuenta como aportación inicial');
  assert.match(alone.warnings[0], /no empieza con la cuenta vacía/);
  const other = ibkrCsv({ account: 'U9999999', start: '2025-01-01', end: '2025-02-01', navStart: 0, cash: 1, twr: 0, positions: [], trades: [], deposits: [], dividends: [] });
  assert.throws(() => ibkr.mergeIbkr(L, ibkr.parseIbkrCsv(other)), /cuenta U9999999/);
});

/* ============ Reconstrucción de los datos del panel ============ */

test('reconstruir desde los dos libros: todo cuadra y los precios guardados se conservan', () => {
  const base = freshData();
  base.live_meta.fx.GBP = 0.85;
  const rows = degiro.parseDegiroCsv(sampleDegiro().csv());
  const { first, second } = sampleIbkr();
  let L = ibkr.emptyLedger();
  [first, second].forEach((t) => { L = ibkr.mergeIbkr(L, ibkr.parseIbkrCsv(t)).ledger; });
  const r = rebuild(base, { degiroRows: rows, ibkrLedger: L }, applyMovement);
  const d = r.data, c = d.combined;
  assert.deepEqual(runChecks(d).filter((k) => !k.ok).map((k) => k.label), []);
  assert.equal(c.degiro_contributions, 1300);
  assert.equal(c.ibkr_contributions, 1500);
  assert.equal(c.total_contributions, 2800);
  assert.equal(c.degiro_open_cost_total, 423.2);
  assert.equal(c.degiro_realized_total, 65.2);
  assert.equal(c.degiro_implied_cash, 940.8);
  assert.equal(c.degiro_cash_wallet, 940.8);
  assert.equal(c.degiro_value_total, 450, 'sin precio guardado, cada posición vale su último precio de operación: 6 × 25 + 1000 × 0,30');
  assert.equal(c.degiro_total_return, 90.8); // 65,20 realizado + 26,80 no realizado + 3,40 dividendos − 1,10 interés − 3,50 comisiones
  assert.equal(c.portfolio_total_return, 350.8);
  assert.equal(c.portfolio_value_total, 3150.8);
  assert.equal(c.total_div_net, 22.39); // 18,99 de IBKR + 3,40 de DEGIRO
  assert.deepEqual(d.monthly.map((m) => [m.month, m.ibkr, m.degiro, m.cum_total]), [
    ['2024-01', 1000, 1000, 2000], ['2024-04', 0, 300, 2300], ['2024-09', 600, 0, 2900], ['2024-12', -100, 0, 2800],
  ]);
  assert.equal(d.dividends[0].account, 'IBKR', 'la tabla de dividendos queda ordenada por importe');
  assert.ok(d.ibkr.xirr_pct > 0 && c.degiro_xirr_pct > 0);
  assert.deepEqual(d.sources.degiro, { rows: rows.length, date_min: '2024-01-10', date_max: '2024-04-10', balance_gaps: [], opening_balance: 0, unknown_rows: 0 });

  // Un precio de mercado guardado se conserva al volver a reconstruir.
  d.degiro_open_positions.find((p) => p.isin === 'NL0000000001').live_price = 30;
  const again = rebuild(d, { degiroRows: rows, ibkrLedger: L }, applyMovement).data;
  assert.equal(again.degiro_open_positions.find((p) => p.isin === 'NL0000000001').live_value_eur, 180);
  assert.equal(again.combined.degiro_value_total, 480);
});

test('un movimiento a mano posterior al extracto se mantiene; cuando llega el extracto que lo incluye, se sustituye sin duplicarse', () => {
  const b = sampleDegiro();
  const base = freshData();
  const upTo = (date) => degiro.parseDegiroCsv(b.csv((d) => d <= date));
  // 1. Se importa el extracto hasta el 2 de abril y la compra de Gamma del día 3 se apunta a mano.
  let data = rebuild(base, { degiroRows: upTo('2024-04-02'), ibkrLedger: null }, applyMovement).data;
  const manual = { tipo: 'compra', fecha: '2024-04-03', isin: 'GB0000000003', nombre: 'Gamma Plc', cantidad: 1000, precio: 0.3, divisa: 'EUR', importe_eur: 300, comision_eur: 2 };
  applyMovement(data, manual);
  data.journal.push({ id: 1, kind: 'movimiento', type: 'compra', date: '2024-04-03', summary: 'Compra de Gamma', payload: manual });
  assert.equal(data.combined.degiro_open_cost_total, 423.2);
  // 2. Reconstruir sin extracto nuevo vuelve a aplicar el apunte a mano encima.
  data = rebuild(data, { degiroRows: upTo('2024-04-02'), ibkrLedger: null }, applyMovement).data;
  assert.equal(data.combined.degiro_open_cost_total, 423.2);
  assert.equal(data.degiro_open_positions.length, 2);
  // 3. Llega el extracto completo: el apunte a mano se marca como sustituido y Gamma no se cuenta dos veces.
  data.journal[0].superseded = true;
  const final = rebuild(data, { degiroRows: degiro.parseDegiroCsv(b.csv()), ibkrLedger: null }, applyMovement).data;
  assert.equal(final.degiro_open_positions.find((p) => p.isin === 'GB0000000003').qty, 1000);
  assert.equal(final.combined.degiro_open_cost_total, 423.2);
  assert.equal(final.combined.degiro_fees_breakdown.trade, -8);
  assert.deepEqual(runChecks(final).filter((k) => !k.ok && k.level === 'error').map((k) => k.label), []);
});

/* ============ Importación a través del servidor ============ */

const { listen, close, raw } = require('./helpers');
const { createApp } = require('../server');

test('servidor: vista previa, importación, repetición, deshacer y commit de los extractos', async (t) => {
  const dir = tempProject();
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.name', 'Prueba'); git('config', 'user.email', 'prueba@example.invalid'); git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.env\ndata/backups/\n');
  git('add', '.gitignore', 'config.json', 'data/portfolio.json'); git('commit', '-q', '-m', 'inicial');
  delete process.env.ALPHAVANTAGE_API_KEY;
  const { server } = createApp(dir, { quiet: true, yfinanceClient: null });
  const port = await listen(server);
  t.after(() => close(server));
  const dataFile = path.join(dir, 'data', 'portfolio.json');
  const ledgerFile = path.join(dir, 'data', 'degiro-movimientos.csv');
  const ibkrFile = path.join(dir, 'data', 'ibkr-extractos.json');
  const original = fs.readFileSync(dataFile, 'utf8');
  const b = sampleDegiro();
  const { first, second } = sampleIbkr();
  const post = (url, body) => raw(port, 'POST', url, { body });

  await t.test('archivos que no son extractos se rechazan diciendo cuál', async () => {
    const r = await post('/api/import/preview', { files: [{ name: 'notas.csv', content: 'a,b\n1,2\n' }] });
    assert.equal(r.status, 400);
    assert.match(r.json.error.message, /^notas\.csv: no se reconoce/);
    assert.equal((await post('/api/import/preview', { files: [] })).status, 400);
  });

  await t.test('un extracto de DEGIRO que no empieza al abrir la cuenta no se puede importar', async () => {
    const files = [{ name: 'tarde.csv', content: b.csv((d) => d >= '2024-03-31') }];
    const p = await post('/api/import/preview', { files });
    assert.equal(p.status, 200);
    assert.match(p.json.blocking[0], /no empieza al abrir la cuenta/);
    const r = await post('/api/import', { files });
    assert.equal(r.status, 400);
    assert.equal(fs.readFileSync(dataFile, 'utf8'), original);
    assert.equal(fs.existsSync(ledgerFile), false);
  });

  await t.test('la vista previa no guarda nada y enseña qué cambia', async () => {
    const files = [{ name: 'degiro.csv', content: b.csv() }, { name: 'ib-1.csv', content: first }, { name: 'ib-2.csv', content: second }];
    const p = (await post('/api/import/preview', { files })).json;
    assert.deepEqual(p.blocking, []);
    assert.deepEqual(p.files.map((f) => [f.name, f.broker, f.from, f.to, f.added, f.duplicates]), [
      ['degiro.csv', 'DEGIRO', '2024-01-10', '2024-04-10', b.rows.length, 0],
      ['ib-1.csv', 'IBKR', '2024-01-01', '2024-06-30', 4, 0],
      ['ib-2.csv', 'IBKR', '2024-06-30', '2024-12-31', 5, 2],
    ]);
    const fig = Object.fromEntries(p.figures.map((f) => [f.id, f.after]));
    assert.equal(fig.total_contributions, 2800);
    assert.equal(fig.ibkr_nav, 1760);
    assert.equal(p.positions.after, 2);
    assert.equal(p.nothingNew, false);
    assert.equal(fs.readFileSync(dataFile, 'utf8'), original);
    assert.equal(fs.existsSync(ledgerFile), false);
  });

  await t.test('importar guarda los datos, los dos libros, el historial y un commit', async () => {
    const files = [{ name: 'degiro.csv', content: b.csv((d) => d <= '2024-04-02') }, { name: 'ib-1.csv', content: first }];
    const r = await post('/api/import', { files });
    assert.equal(r.status, 200);
    assert.equal(r.json.checksSummary.errors, 0);
    assert.equal(r.json.data.combined.degiro_contributions, 1500);
    assert.equal(r.json.data.sources.degiro.date_max, '2024-04-02');
    assert.equal(r.json.data.journal[0].kind, 'importacion');
    assert.equal(degiro.parseLedger(fs.readFileSync(ledgerFile, 'utf8')).length, b.rows.filter((x) => x[0].split('-').reverse().join('-') <= '2024-04-02').length);
    assert.equal(JSON.parse(fs.readFileSync(ibkrFile, 'utf8')).statements.length, 1);
    assert.equal(r.json.saved.commit.done, true);
    assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['data/degiro-movimientos.csv', 'data/ibkr-extractos.json', 'data/portfolio.json']);
    assert.match(git('log', '-1', '--format=%s'), /^importación: degiro\.csv, ib-1\.csv$/);
  });

  await t.test('volver a subir lo mismo no cambia nada', async () => {
    const files = [{ name: 'degiro.csv', content: b.csv((d) => d <= '2024-04-02') }, { name: 'ib-1.csv', content: first }];
    const p = (await post('/api/import/preview', { files })).json;
    assert.equal(p.nothingNew, true);
    assert.equal(p.added, 0);
    assert.ok(p.figures.every((f) => f.before === f.after));
  });

  await t.test('con extractos importados, un movimiento a mano anterior a lo ya cubierto se rechaza', async () => {
    const r = await post('/api/movements', { tipo: 'aportacion', fecha: '2024-03-01', importe: 50 });
    assert.equal(r.status, 400);
    assert.equal(r.json.error.field, 'fecha');
    assert.match(r.json.error.message, /ya cubren hasta el 2 abr 2024/);
  });

  await t.test('un movimiento a mano posterior se acepta y el extracto que lo incluye lo sustituye', async () => {
    const m = await post('/api/movements', { tipo: 'compra', fecha: '2024-04-03', isin: 'GB0000000003', nombre: 'Gamma Plc', cantidad: 1000, precio: '0,3', divisa: 'EUR', importe_eur: 300, comision_eur: 2 });
    assert.equal(m.status, 200);
    assert.equal(m.json.data.combined.degiro_open_cost_total, 423.2);
    // Extracto completo de DEGIRO (se solapa con el anterior) y segundo informe de IBKR (se solapa un día).
    const files = [{ name: 'degiro-todo.csv', content: b.csv() }, { name: 'ib-2.csv', content: second }];
    const p = (await post('/api/import/preview', { files })).json;
    assert.deepEqual(p.superseded.map((x) => x.date), ['2024-04-03']);
    assert.equal(p.files[0].added, 3, 'solo son nuevas la compra de Gamma, su comisión y la retirada');
    const r = await post('/api/import', { files });
    assert.equal(r.status, 200);
    const d = r.json.data;
    assert.equal(d.combined.degiro_open_cost_total, 423.2, 'Gamma no se cuenta dos veces');
    assert.equal(d.degiro_open_positions.find((x) => x.isin === 'GB0000000003').qty, 1000);
    assert.equal(d.combined.degiro_contributions, 1300);
    assert.equal(d.combined.total_contributions, 2800);
    assert.equal(d.ibkr.div_gross, 22.5);
    assert.equal(d.journal.find((j) => j.kind === 'movimiento').superseded, true);
    assert.equal(r.json.checksSummary.errors, 0);
    assert.ok(r.json.checks.some((k) => /^DEGIRO: \d+ movimientos .* sin saltos en el saldo$/.test(k.label) && k.ok));
    assert.ok(r.json.checks.some((k) => /^IBKR: 2 informes .* sin huecos entre periodos$/.test(k.label) && k.ok));
  });

  await t.test('un extracto que deja un hueco de fechas con lo ya importado se bloquea', async () => {
    const more = sampleDegiro().deposit('2024-05-01', '09:00', 100).deposit('2024-06-01', '09:00', 100).deposit('2024-07-01', '09:00', 100);
    const p = (await post('/api/import/preview', { files: [{ name: 'julio.csv', content: more.csv((d) => d >= '2024-06-01') }] })).json;
    assert.match(p.blocking[0], /Faltan movimientos de DEGIRO entre el 10 abr 2024 y el 1 jun 2024/);
    const ok = (await post('/api/import/preview', { files: [{ name: 'mayo-julio.csv', content: more.csv((d) => d >= '2024-04-01') }] })).json;
    assert.deepEqual(ok.blocking, []);
    assert.equal(ok.files[0].added, 3);
  });

  await t.test('deshacer la importación devuelve también los libros a como estaban', async () => {
    const before = JSON.parse(fs.readFileSync(ibkrFile, 'utf8')).statements.length;
    assert.equal(before, 2);
    const u = await post('/api/undo', {});
    assert.equal(u.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(ibkrFile, 'utf8')).statements.length, 1);
    assert.equal(u.json.data.sources.degiro.date_max, '2024-04-02');
    assert.equal(u.json.data.journal.find((j) => j.kind === 'movimiento').superseded, undefined, 'el apunte a mano vuelve a contar');
    await post('/api/undo', {}); // el movimiento a mano
    await post('/api/undo', {}); // la primera importación
    assert.equal(fs.readFileSync(dataFile, 'utf8'), original);
    assert.equal(fs.existsSync(ledgerFile), false, 'antes de la primera importación no había libro');
    assert.equal(fs.existsSync(ibkrFile), false);
    assert.equal(git('status', '--porcelain', '--', 'data', 'config.json'), '', 'y el borrado queda confirmado en git');
    assert.equal(git('diff', git('rev-list', '--max-parents=0', 'HEAD'), 'HEAD', '--', 'data'), '');
  });
});
