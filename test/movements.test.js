'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { freshData, clone, near } = require('./helpers');
const { applyMovement, applyPrices } = require('../lib/movements');
const { runChecks, summarize } = require('../lib/checks');
const { round2 } = require('../lib/calc');

const DEMO_USD = 'US0000000001';
const DEMO_EUR = 'GR0000000009';
const FECHA = '2026-10-20';

function assertHealthy(d) {
  const failed = runChecks(d).filter((k) => !k.ok && k.level === 'error').map((k) => k.label);
  assert.deepEqual(failed, []);
}
/** El monedero y el efectivo implícito tienen que moverse siempre lo mismo. */
function cashGap(d) { return round2(d.combined.degiro_cash_wallet - d.combined.degiro_implied_cash); }

test('compra de un valor que ya está en cartera', () => {
  const d = freshData(), b = clone(d);
  const p0 = b.degiro_open_positions.find((p) => p.isin === DEMO_USD);
  const r = applyMovement(d, { tipo: 'compra', fecha: FECHA, isin: DEMO_USD, cantidad: 10, precio: 31, divisa: 'USD', importe_eur: '275,40', comision_eur: 2 });
  const p = d.degiro_open_positions.find((x) => x.isin === DEMO_USD);
  assert.equal(p.qty, p0.qty + 10);
  assert.ok(near(p.cost_total, p0.cost_total + 277.40));
  assert.ok(near(p.cost_avg, p.cost_total / p.qty, 0.0001));
  assert.equal(p.last_price, 31);
  assert.equal(p.last_price_date, '20-10-2026');
  assert.equal(p.live_price, p0.live_price, 'una compra no cambia el precio de mercado guardado');
  assert.ok(near(d.combined.degiro_fees_breakdown.trade, b.combined.degiro_fees_breakdown.trade - 2));
  assert.ok(near(d.combined.degiro_cash_wallet, b.combined.degiro_cash_wallet - 277.40));
  assert.ok(near(d.combined.degiro_open_cost_total, b.combined.degiro_open_cost_total + 277.40));
  assert.equal(d.combined.degiro_contributions, b.combined.degiro_contributions, 'comprar no es aportar');
  assert.equal(d.combined.degiro_non_trade_fees, b.combined.degiro_non_trade_fees);
  const q = d.behavior.quarterly.find((x) => x.quarter === '2026-Q4');
  assert.deepEqual({ n: q.n_trades, b: q.n_buys, s: q.n_sells, t: q.tickers, c: q.capital, a: q.avg_buy_size }, { n: 1, b: 1, s: 0, t: 1, c: 275.40, a: 275.40 });
  assert.equal(d.combined.degiro_date_max, FECHA);
  assert.equal(d.combined.degiro_movements_count, b.combined.degiro_movements_count + 1);
  assert.equal(cashGap(d), cashGap(b));
  assert.match(r.summary, /Compra de 10 × Empresa Demo/);
  assertHealthy(d);
});

test('compra de un valor nuevo en una divisa nueva', () => {
  const d = freshData(), b = clone(d);
  const r = applyMovement(d, { tipo: 'compra', fecha: FECHA, isin: 'GB0009895292', nombre: 'AstraZeneca PLC', cantidad: 5, precio: 120, divisa: 'GBP', importe_eur: 700, comision_eur: 4.9, av_symbol: 'azn.lon', av_cur: 'GBP' });
  const p = d.degiro_open_positions.find((x) => x.isin === 'GB0009895292');
  assert.ok(p);
  assert.equal(p.opened, FECHA);
  assert.ok(near(p.cost_total, 704.9));
  assert.ok(near(d.live_meta.fx.GBP, 600 / 700, 0.0001), 'tipo de cambio implícito de la operación');
  assert.ok(near(p.live_value_eur, 700, 0.05), 'recién comprada vale lo que costó sin comisión');
  assert.equal(d.combined.degiro_positions_count, b.combined.degiro_positions_count + 1);
  assert.equal(d.combined.open_positions_count, b.combined.open_positions_count + 1);
  assert.equal(d.live_meta.sources.length, d.degiro_open_positions.length);
  assert.deepEqual(r.newSymbols, { GB0009895292: { symbol: 'AZN.LON', cur: 'GBP', label: 'AZN.LON' } });
  assert.equal(cashGap(d), cashGap(b));
  assertHealthy(d);
});

test('venta parcial: resultado por coste medio', () => {
  const d = freshData(), b = clone(d);
  const p0 = b.degiro_open_positions.find((p) => p.isin === DEMO_EUR); // 73 títulos
  applyMovement(d, { tipo: 'venta', fecha: FECHA, isin: DEMO_EUR, cantidad: 23, precio: 31, divisa: 'EUR', importe_eur: 713, comision_eur: 3 });
  const p = d.degiro_open_positions.find((x) => x.isin === DEMO_EUR);
  const costRemoved = round2(p0.cost_total * 23 / 73);
  const pl = round2(713 - 3 - costRemoved);
  assert.equal(p.qty, 50);
  assert.ok(near(p.cost_total, p0.cost_total - costRemoved));
  assert.ok(near(p.cost_avg, p0.cost_avg, 0.0002), 'vender no cambia el coste medio');
  assert.equal(p.episode_realized, pl);
  const row = d.degiro_realized.find((x) => x.isin === DEMO_EUR);
  assert.equal(row.pl, pl);
  assert.ok(near(d.combined.degiro_realized_total, b.combined.degiro_realized_total + pl));
  assert.equal(d.behavior.episodes.length, b.behavior.episodes.length, 'parcial: no cierra episodio');
  assert.ok(near(d.combined.degiro_cash_wallet, b.combined.degiro_cash_wallet + 710));
  assert.equal(cashGap(d), cashGap(b));
  assertHealthy(d);
});

test('venta total: cierra la posición y deja el episodio', () => {
  const d = freshData(), b = clone(d);
  const p0 = b.degiro_open_positions.find((p) => p.isin === DEMO_EUR);
  const base = { tipo: 'venta', fecha: FECHA, isin: DEMO_EUR, cantidad: 73, precio: 32, divisa: 'EUR', importe_eur: 2336, comision_eur: 3 };
  assert.throws(() => applyMovement(clone(d), base), /Fecha de apertura/);
  assert.throws(() => applyMovement(clone(d), { ...base, fecha_apertura: '2026-11-30' }), /apertura|futuro/);
  const r = applyMovement(d, { ...base, fecha_apertura: '2025-04-17' });
  const pl = round2(2336 - 3 - p0.cost_total);
  assert.equal(d.degiro_open_positions.find((x) => x.isin === DEMO_EUR), undefined);
  assert.equal(d.combined.degiro_positions_count, b.combined.degiro_positions_count - 1);
  const ep = d.behavior.episodes[d.behavior.episodes.length - 1];
  assert.deepEqual(ep, { isin: DEMO_EUR, name: p0.name.toUpperCase(), open: '2025-04-17T00:00:00', close: FECHA + 'T00:00:00', holding_days: 551, pnl: pl });
  assert.equal(d.degiro_realized.find((x) => x.isin === DEMO_EUR).pl, pl);
  assert.equal(d.combined.degiro_realized_count, b.combined.degiro_realized_count + 1);
  assert.ok(near(d.combined.degiro_open_cost_total, b.combined.degiro_open_cost_total - p0.cost_total));
  // El rendimiento total cambia solo por la diferencia entre el precio de venta y el precio guardado (y la comisión).
  assert.ok(near(d.combined.degiro_total_return, b.combined.degiro_total_return + (2336 - 3) - p0.live_value_eur, 0.02));
  assert.equal(cashGap(d), cashGap(b));
  assert.match(r.summary, /posición cerrada/);
  assertHealthy(d);
});

test('venta sobre un valor que ya tenía resultado realizado: se suma a su fila', () => {
  const d = freshData(), b = clone(d);
  const DEMO_REAL = 'US0000000002';
  const prev = b.degiro_realized.find((x) => x.isin === DEMO_REAL).pl;
  applyMovement(d, { tipo: 'venta', fecha: FECHA, isin: DEMO_REAL, cantidad: 1, precio: 600, divisa: 'USD', importe_eur: 532.5, comision_eur: 2 });
  const p0 = b.degiro_open_positions.find((p) => p.isin === DEMO_REAL);
  const pl = round2(532.5 - 2 - round2(p0.cost_total / p0.qty));
  assert.equal(d.degiro_realized.filter((x) => x.isin === DEMO_REAL).length, 1);
  assert.ok(near(d.degiro_realized.find((x) => x.isin === DEMO_REAL).pl, prev + pl));
  assert.equal(d.combined.degiro_realized_count, b.combined.degiro_realized_count);
  assertHealthy(d);
});

test('ventas imposibles se rechazan', () => {
  const d = freshData();
  assert.throws(() => applyMovement(clone(d), { tipo: 'venta', fecha: FECHA, isin: DEMO_EUR, cantidad: 74, precio: 30, divisa: 'EUR', importe_eur: 2220 }), /solo tienes 73/);
  assert.throws(() => applyMovement(clone(d), { tipo: 'venta', fecha: FECHA, isin: 'US0378331005', cantidad: 1, precio: 30, divisa: 'USD', importe_eur: 30 }), /ninguna posición abierta/);
});

test('comprar y vender lo mismo al mismo precio y sin comisión deja el resultado como estaba', () => {
  const d = freshData(), b = clone(d);
  applyMovement(d, { tipo: 'compra', fecha: FECHA, isin: 'US0378331005', nombre: 'Apple Inc', cantidad: 4, precio: 200, divisa: 'USD', importe_eur: 710.35, comision_eur: 0 });
  applyMovement(d, { tipo: 'venta', fecha: FECHA, isin: 'US0378331005', cantidad: 4, precio: 200, divisa: 'USD', importe_eur: 710.35, comision_eur: 0 });
  assert.equal(d.combined.degiro_total_return, b.combined.degiro_total_return);
  assert.equal(d.combined.degiro_open_cost_total, b.combined.degiro_open_cost_total);
  assert.equal(d.combined.degiro_cash_wallet, b.combined.degiro_cash_wallet);
  assert.equal(d.combined.portfolio_value_total, b.combined.portfolio_value_total);
  assert.equal(d.degiro_realized.find((x) => x.isin === 'US0378331005').pl, 0);
  assert.equal(d.behavior.episodes[d.behavior.episodes.length - 1].holding_days, 0);
  assertHealthy(d);
});

test('dividendo de un valor que ya había pagado: se suma a su fila y se reordena', () => {
  const d = freshData(), b = clone(d);
  const row0 = b.dividends.find((x) => x.account === 'DEGIRO' && x.cur === 'USD');
  applyMovement(d, { tipo: 'dividendo', fecha: FECHA, nombre: row0.name.toLowerCase(), divisa: 'USD', bruto_nativo: 120, bruto_eur: '106,55', retencion_eur: 15.98 });
  const row = d.dividends.find((x) => x.name === row0.name);
  assert.equal(d.dividends.length, b.dividends.length);
  assert.ok(near(row.gross_eur, row0.gross_eur + 106.55));
  assert.ok(near(row.gross_native, row0.gross_native + 120));
  assert.ok(near(row.tax_eur, row0.tax_eur - 15.98));
  assert.equal(d.dividends[0].name, row0.name, 'pasa a ser el mayor: la lista se reordena');
  assert.ok(near(d.combined.degiro_div_gross, b.combined.degiro_div_gross + 106.55));
  assert.ok(near(d.combined.degiro_div_net, b.combined.degiro_div_net + 90.57));
  assert.ok(near(d.combined.total_div_net, b.combined.total_div_net + 90.57));
  assert.ok(near(d.combined.degiro_total_return, b.combined.degiro_total_return + 90.57));
  assert.equal(cashGap(d), cashGap(b));
  assertHealthy(d);
});

test('dividendo en euros de un valor nuevo', () => {
  const d = freshData(), b = clone(d);
  applyMovement(d, { tipo: 'dividendo', fecha: FECHA, nombre: 'Inditex S.A.', divisa: 'EUR', bruto_eur: 10, retencion_eur: -1.9 });
  const row = d.dividends.find((x) => x.name === 'Inditex S.A.');
  assert.deepEqual(row, { account: 'DEGIRO', name: 'Inditex S.A.', cur: 'EUR', gross_native: 10, gross_eur: 10, tax_eur: -1.9, approx: false });
  assert.equal(d.dividends.length, b.dividends.length + 1);
  assert.throws(() => applyMovement(clone(d), { tipo: 'dividendo', fecha: FECHA, nombre: 'X', divisa: 'EUR', bruto_eur: 10, retencion_eur: 11 }), /retención/);
  assertHealthy(d);
});

test('aportación: cuenta en aportaciones, gráfico mensual y TIR; no es rendimiento', () => {
  const d = freshData(), b = clone(d);
  applyMovement(d, { tipo: 'aportacion', fecha: FECHA, importe: 500 });
  assert.equal(d.combined.degiro_contributions, b.combined.degiro_contributions + 500);
  assert.equal(d.combined.total_contributions, b.combined.total_contributions + 500);
  assert.equal(d.combined.degiro_total_return, b.combined.degiro_total_return);
  assert.equal(d.combined.portfolio_value_total, round2(b.combined.portfolio_value_total + 500));
  assert.deepEqual(d.degiro_cashflow_events[d.degiro_cashflow_events.length - 1], [FECHA, -500]);
  const m = d.monthly[d.monthly.length - 1];
  assert.equal(m.month, '2026-10');
  assert.equal(m.degiro, 500);
  assert.equal(m.cum_deg, b.monthly[b.monthly.length - 1].cum_deg + 500);
  assert.equal(m.cum_ibkr, b.monthly[b.monthly.length - 1].cum_ibkr);
  assert.notEqual(d.combined.degiro_xirr_pct, b.combined.degiro_xirr_pct);
  assert.equal(cashGap(d), cashGap(b));
  assertHealthy(d);
});

test('aportación con fecha antigua: se inserta en su mes y recalcula los acumulados', () => {
  const d = freshData(), b = clone(d);
  applyMovement(d, { tipo: 'aportacion', fecha: '2026-08-03', importe: 100 });
  const before = b.monthly.find((x) => x.month === '2026-08'), after = d.monthly.find((x) => x.month === '2026-08');
  assert.equal(after.degiro, before.degiro + 100);
  assert.equal(d.monthly.length, b.monthly.length);
  assert.equal(d.monthly[d.monthly.length - 1].cum_deg, b.monthly[b.monthly.length - 1].cum_deg + 100);
  assert.equal(d.combined.degiro_date_max, b.combined.degiro_date_max);
  assert.ok(d.degiro_cashflow_events.every((e, i, a) => i === 0 || a[i - 1][0] <= e[0]));
  assertHealthy(d);
});

test('retirada', () => {
  const d = freshData(), b = clone(d);
  applyMovement(d, { tipo: 'retirada', fecha: FECHA, importe: 1000 });
  assert.equal(d.combined.degiro_withdrawals, b.combined.degiro_withdrawals - 1000);
  assert.equal(d.combined.degiro_contributions, b.combined.degiro_contributions - 1000);
  assert.deepEqual(d.degiro_cashflow_events[d.degiro_cashflow_events.length - 1], [FECHA, 1000]);
  assert.equal(d.combined.degiro_total_return, b.combined.degiro_total_return);
  assert.equal(cashGap(d), cashGap(b));
  assertHealthy(d);
});

test('comisión de conectividad e interés: restan del rendimiento', () => {
  const d = freshData(), b = clone(d);
  applyMovement(d, { tipo: 'comision', fecha: FECHA, categoria: 'market_conn', importe: 2.5 });
  assert.ok(near(d.combined.degiro_fees_breakdown.market_conn, b.combined.degiro_fees_breakdown.market_conn - 2.5));
  assert.ok(near(d.combined.degiro_non_trade_fees, b.combined.degiro_non_trade_fees - 2.5));
  assert.ok(near(d.combined.degiro_fees, b.combined.degiro_fees - 2.5));
  assert.ok(near(d.combined.degiro_total_return, b.combined.degiro_total_return - 2.5));
  applyMovement(d, { tipo: 'interes', fecha: FECHA, sentido: 'pagado', importe: 1.2 });
  assert.ok(near(d.combined.degiro_interest, b.combined.degiro_interest - 1.2));
  assert.ok(near(d.combined.degiro_total_return, b.combined.degiro_total_return - 3.7));
  applyMovement(d, { tipo: 'comision', fecha: FECHA, categoria: 'other', importe: 1 });
  assert.equal(d.combined.degiro_fees_breakdown.other, -1);
  assert.throws(() => applyMovement(clone(d), { tipo: 'comision', fecha: FECHA, categoria: 'trade', importe: 1 }), /tipo de comisión/);
  assert.equal(cashGap(d), cashGap(b));
  assertHealthy(d);
});

test('datos mal escritos se rechazan con el campo que falla', () => {
  const d = freshData();
  const bad = (mov, field) => {
    try { applyMovement(clone(d), mov); assert.fail('debería haber fallado'); }
    catch (e) { assert.equal(e.name, 'UserError', e.message); assert.equal(e.field, field); }
  };
  bad({ tipo: 'aportacion', fecha: '2026-13-01', importe: 10 }, 'fecha');
  bad({ tipo: 'aportacion', fecha: '2099-01-01', importe: 10 }, 'fecha');
  bad({ tipo: 'aportacion', fecha: FECHA, importe: -5 }, 'importe');
  bad({ tipo: 'aportacion', fecha: FECHA, importe: 'abc' }, 'importe');
  bad({ tipo: 'compra', fecha: FECHA, isin: 'XX', cantidad: 1, precio: 1, divisa: 'EUR', importe_eur: 1 }, 'isin');
  bad({ tipo: 'compra', fecha: FECHA, isin: DEMO_USD, cantidad: 0, precio: 1, divisa: 'USD', importe_eur: 1 }, 'cantidad');
  bad({ tipo: 'compra', fecha: FECHA, isin: DEMO_USD, cantidad: 1, precio: 1, divisa: 'dólares', importe_eur: 1 }, 'divisa');
  bad({ tipo: 'compra', fecha: FECHA, isin: 'US0378331005', cantidad: 1, precio: 1, divisa: 'USD', importe_eur: 1 }, 'nombre');
  bad({ tipo: 'otra cosa' }, 'tipo');
});

test('actualización de precios', () => {
  const d = freshData(), b = clone(d);
  const prices = d.degiro_open_positions.map((p) => ({ isin: p.isin, price: p.live_price * 1.05, cur: p.live_price_cur, auto: p.isin === DEMO_USD, symbol: 'DEM1' }));
  const r = applyPrices(d, { fx: { USD: 1.13, SEK: '11,10', AUD: 1.62, CAD: 1.6 }, prices }, '2026-11-16');
  assert.equal(d.live_meta.valuation_iso, '2026-11-16');
  assert.equal(d.live_meta.fetched_date, '16 nov 2026');
  assert.equal(d.live_meta.manual, false);
  assert.equal(d.live_meta.fx.SEK, 11.1);
  assert.equal(d.live_meta.fx.EUR, 1);
  assert.match(d.degiro_open_positions.find((p) => p.isin === DEMO_USD).live_src, /^Alpha Vantage \(DEM1\), 16 nov 2026$/);
  assert.match(d.degiro_open_positions.find((p) => p.isin === DEMO_EUR).live_src, /manualmente el 16 nov 2026/);
  const kk = d.degiro_open_positions.find((p) => p.isin === DEMO_EUR), kk0 = b.degiro_open_positions.find((p) => p.isin === DEMO_EUR);
  assert.ok(near(kk.live_value_eur, kk0.live_value_eur * 1.05, 0.02));
  assert.equal(d.combined.degiro_open_cost_total, b.combined.degiro_open_cost_total);
  assert.equal(d.combined.degiro_realized_total, b.combined.degiro_realized_total);
  assert.match(r.summary, /Precios actualizados/);
  assertHealthy(d);

  const d2 = freshData();
  const manual = d2.degiro_open_positions.map((p) => ({ isin: p.isin, price: p.live_price, cur: p.live_price_cur }));
  applyPrices(d2, { fx: {}, prices: manual }, '2026-11-16');
  assert.equal(d2.live_meta.manual, true);
  assert.throws(() => applyPrices(freshData(), { fx: {}, prices: manual.slice(1) }, '2026-11-16'), /Falta el precio/);
  assert.throws(() => applyPrices(freshData(), { fx: { USD: 0 }, prices: manual }, '2026-11-16'), /USD/);
  assert.throws(() => applyPrices(freshData(), { fx: {}, prices: manual.map((x, i) => (i ? x : { ...x, cur: 'JPY' })) }, '2026-11-16'), /JPY/);
});

test('una secuencia larga de movimientos mantiene todo cuadrado', () => {
  const d = freshData(), b = clone(d);
  const seq = [
    { tipo: 'aportacion', fecha: '2026-10-05', importe: 800 },
    { tipo: 'compra', fecha: '2026-10-06', isin: DEMO_USD, cantidad: 12, precio: 30.9, divisa: 'USD', importe_eur: 329.25, comision_eur: 2 },
    { tipo: 'compra', fecha: '2026-10-07', isin: 'US5949181045', nombre: 'Microsoft Corporation', cantidad: 2, precio: 510, divisa: 'USD', importe_eur: 905.7, comision_eur: 2 },
    { tipo: 'dividendo', fecha: '2026-10-10', nombre: 'Microsoft Corporation', divisa: 'USD', bruto_nativo: 1.82, bruto_eur: 1.62, retencion_eur: 0.24 },
    { tipo: 'comision', fecha: '2026-10-31', categoria: 'market_conn', importe: 2.5 },
    { tipo: 'interes', fecha: '2026-10-31', sentido: 'pagado', importe: 3.11 },
    { tipo: 'venta', fecha: '2026-11-03', isin: 'US5949181045', cantidad: 1, precio: 530, divisa: 'USD', importe_eur: 470.6, comision_eur: 2 },
    { tipo: 'venta', fecha: '2026-11-10', isin: 'US5949181045', cantidad: 1, precio: 495, divisa: 'USD', importe_eur: 439.5, comision_eur: 2 },
    { tipo: 'retirada', fecha: '2026-11-12', importe: 300 },
  ];
  seq.forEach((m) => { applyMovement(d, m); assertHealthy(d); assert.equal(cashGap(d), cashGap(b)); });
  const ep = d.behavior.episodes[d.behavior.episodes.length - 1];
  const totalPl = round2((470.6 - 2 - round2(907.7 / 2)) + (439.5 - 2 - (907.7 - round2(907.7 / 2))));
  assert.equal(ep.pnl, totalPl, 'el episodio suma las dos ventas');
  assert.equal(ep.holding_days, 34);
  const prevMsftRow = b.degiro_realized.find((x) => x.isin === 'US5949181045');
  const prevMsft = prevMsftRow ? prevMsftRow.pl : 0;
  assert.equal(d.degiro_realized.find((x) => x.isin === 'US5949181045').pl, round2(prevMsft + totalPl));
  assert.equal(d.combined.degiro_contributions, b.combined.degiro_contributions + 500);
  const q = d.behavior.quarterly.find((x) => x.quarter === '2026-Q4');
  assert.deepEqual({ n: q.n_trades, b: q.n_buys, s: q.n_sells, t: q.tickers }, { n: 4, b: 2, s: 2, t: 2 });
  assert.equal(d.combined.degiro_movements_count, b.combined.degiro_movements_count + seq.length);
  assert.equal(summarize(runChecks(d)).errors, 0);
});

test('compra manual del mismo ISIN en otra divisa crea una posición separada', () => {
  const d = freshData();
  // DEMO_USD está abierta en USD; comprar el mismo ISIN en EUR abre otra línea de cotización.
  const beforeCount = d.degiro_open_positions.length;
  applyMovement(d, { tipo: 'compra', fecha: FECHA, isin: DEMO_USD, nombre: 'Empresa Demo (EUR)', cantidad: 2, precio: 28, divisa: 'EUR', importe_eur: 56, comision_eur: 1 });
  assert.equal(d.degiro_open_positions.length, beforeCount + 1);
  assert.ok(d.degiro_open_positions.find((p) => p.id === `${DEMO_USD}:EUR`));
  assertHealthy(d);
});

test('compra manual: formato español con miles, av_cur sin FX previo y rechazo de ISIN como av_symbol', () => {
  const d = freshData();
  // Importe "4.428,18" y precio "161,195" (como Vertiv) + av_cur en GBP sin FX previo en live_meta.fx
  const r = applyMovement(d, {
    tipo: 'compra', fecha: FECHA, isin: 'US92537N1081', nombre: 'Vertiv Holdings Co Class A',
    cantidad: '30', precio: '161,195', divisa: 'USD', importe_eur: '4.428,18', comision_eur: '2,00',
    av_symbol: 'VRT', av_cur: 'GBP',
  });
  const p = d.degiro_open_positions.find((x) => x.isin === 'US92537N1081');
  assert.ok(p);
  assert.ok(near(p.cost_total, 4430.18));
  assert.equal(p.last_price, 161.195);
  assert.deepEqual(r.newSymbols, { US92537N1081: { symbol: 'VRT', cur: 'GBP', label: 'VRT' } });
  assertHealthy(d);

  // Rechaza ISIN como av_symbol y rechaza basura en números
  assert.throws(() => applyMovement(clone(d), {
    tipo: 'compra', fecha: FECHA, isin: 'GB0009895292', nombre: 'AstraZeneca',
    cantidad: 1, precio: 100, divisa: 'EUR', importe_eur: 100, av_symbol: 'GB0009895292',
  }), /ISIN/);
  assert.throws(() => applyMovement(clone(d), {
    tipo: 'aportacion', fecha: FECHA, importe: '10abc',
  }), /número válido/);
});

test('dividendo manual de un valor en cartera hereda ISIN y marca approx: false', () => {
  const d = freshData();
  // Añadimos Vertiv y registramos su primer dividendo en USD con bruto EUR explícito
  applyMovement(d, {
    tipo: 'compra', fecha: FECHA, isin: 'US92537N1081', nombre: 'Vertiv Holdings Co Class A',
    cantidad: 30, precio: 161.195, divisa: 'USD', importe_eur: 4428.18, comision_eur: 2,
  });
  applyMovement(d, {
    tipo: 'dividendo', fecha: FECHA, nombre: 'Vertiv Holdings Co Class A',
    divisa: 'USD', bruto_nativo: '15,00', bruto_eur: '13,50', retencion_eur: '2,02',
  });
  const row = d.dividends.find((x) => x.name === 'Vertiv Holdings Co Class A');
  assert.ok(row);
  assert.equal(row.isin, 'US92537N1081');
  assert.equal(row.approx, false);
  assertHealthy(d);
});
