'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { freshData, clone, near } = require('./helpers');
const calc = require('../lib/calc');
const { runChecks, summarize } = require('../lib/checks');

test('los datos guardados pasan todas las comprobaciones', () => {
  const checks = runChecks(freshData());
  const failed = checks.filter((k) => !k.ok);
  assert.deepEqual(failed.map((k) => k.label), []);
  assert.ok(checks.length >= 40);
});

test('recalcular no cambia ninguna cifra de los datos guardados (salvo la TIR, por el día de valoración)', () => {
  const before = freshData();
  const after = calc.recomputeDerived(clone(before));
  assert.ok(near(after.combined.degiro_xirr_pct, before.combined.degiro_xirr_pct, 0.1));
  after.combined.degiro_xirr_pct = before.combined.degiro_xirr_pct;
  // Lo único que se añade son el resultado y la TIR de IBKR y las métricas consolidadas (TTWROR + TIR), que antes no se calculaban.
  assert.equal(after.ibkr.result, 738.01);
  assert.ok(after.ibkr.xirr_pct > 0);
  assert.ok(after.combined.metrics && after.combined.metrics.xirr_pct > 0);
  delete before.ibkr.result; delete before.ibkr.xirr_pct; delete before.combined.metrics;
  delete after.ibkr.result; delete after.ibkr.xirr_pct; delete after.combined.metrics;
  assert.deepEqual(after, before);
});

test('recalcular dos veces da lo mismo que una', () => {
  const once = calc.recomputeDerived(freshData());
  const twice = calc.recomputeDerived(clone(once));
  assert.deepEqual(twice, once);
});

test('XIRR: 1000 € que se convierten en 1100 € al cabo de un año son un 10 %', () => {
  const t0 = Date.UTC(2025, 0, 1), t1 = Date.UTC(2026, 0, 1);
  assert.ok(near(calc.xirr([[t0, -1000], [t1, 1100]]), 0.10, 1e-6));
});

test('XIRR: dos aportaciones y un valor final', () => {
  // -1000 el día 0, -1000 a mitad de año, 2200 al año: la solución exacta cumple VAN = 0.
  const t0 = Date.UTC(2025, 0, 1);
  const cfs = [[t0, -1000], [t0 + 182.5 * calc.DAY_MS, -1000], [t0 + 365 * calc.DAY_MS, 2200]];
  const r = calc.xirr(cfs);
  assert.ok(Math.abs(calc.xnpv(r, cfs, t0)) < 1e-6);
  assert.ok(r > 0.12 && r < 0.14);
});

test('un precio que sube un 10 % sube el valor de esa posición un 10 % y nada más', () => {
  const d = freshData();
  const p = d.degiro_open_positions.find((x) => x.live_price_cur === 'EUR');
  const others = d.combined.degiro_value_total - p.live_value_eur;
  const oldValue = p.live_value_eur;
  p.live_price = calc.round4(p.live_price * 1.1);
  calc.recomputeDerived(d);
  assert.ok(near(p.live_value_eur, oldValue * 1.1, 0.02));
  assert.ok(near(d.combined.degiro_value_total - p.live_value_eur, others));
  assert.equal(summarize(runChecks(d)).errors, 0);
});

test('sin tipo de cambio para una divisa en uso se rechaza con un mensaje claro', () => {
  const d = freshData();
  delete d.live_meta.fx.USD;
  assert.throws(() => calc.recomputeDerived(d), /tipo de cambio EUR\/USD/);
});

test('las comprobaciones detectan una cifra manipulada', () => {
  const d = freshData();
  d.degiro_open_positions[0].cost_total += 100;
  const s = summarize(runChecks(d));
  assert.ok(s.errors >= 2);
});

test('fechas: validación y trimestre', () => {
  assert.equal(calc.isIsoDate('2026-02-29'), false);
  assert.equal(calc.isIsoDate('2024-02-29'), true);
  assert.equal(calc.isIsoDate('29-02-2024'), false);
  assert.equal(calc.quarterOf('2026-10-02'), '2026-Q4');
  assert.equal(calc.quarterOf('2026-03-31'), '2026-Q1');
  assert.equal(calc.isoToDmy('2026-10-02'), '02-10-2026');
  assert.equal(calc.dateLabels('2026-10-02').long, '2 de octubre de 2026');
});

test('préstamo de valores cuenta en rendimiento y cuadra con el efectivo implícito', () => {
  const d = freshData();
  const baseReturn = d.combined.degiro_total_return;
  d.combined.degiro_sec_lending = 50.01;
  calc.recomputeDerived(d);
  assert.ok(near(d.combined.degiro_total_return, baseReturn + 50));
  assert.ok(near(d.combined.degiro_contributions + d.combined.degiro_total_return, d.combined.degiro_value_total + d.combined.degiro_implied_cash));
  assert.equal(summarize(runChecks(d)).errors, 0);
});

test('XIRR devuelve null en tramos menores de un día o sin cambio de signo', () => {
  const t0 = Date.UTC(2026, 0, 1);
  assert.equal(calc.xirr([[t0, -1000], [t0 + calc.DAY_MS * 365, -500]]), null);
  const d = freshData();
  d.degiro_cashflow_events = [['2026-10-02', -1000]];
  d.live_meta.valuation_iso = '2026-10-02';
  assert.equal(calc.degiroXirrPct(d), null);
});

test('con aportaciones netas <= 0 el % sobre lo aportado es null y las comprobaciones pasan', () => {
  const d = freshData();
  // Retira más capital del ingresado (se queda con beneficios invertidos)
  const extra = 20000;
  d.combined.degiro_withdrawals -= extra;
  d.degiro_cashflow_events.push(['2026-10-02', extra]);
  d.combined.degiro_cash_wallet -= extra;
  d.monthly[d.monthly.length - 1].degiro -= extra;
  calc.recomputeDerived(d);
  assert.ok(d.combined.degiro_contributions < 0);
  assert.equal(d.combined.degiro_total_return_pct, null);
  assert.equal(summarize(runChecks(d)).errors, 0);
});

test('TTWROR: en un mercado plano, aportar y retirar dinero produce exactamente 0 %', () => {
  const snaps = [
    { date: '2026-01-01', value: 1000 },
    { date: '2026-02-01', value: 6000 }, // +5000 aportados, sin ganancia de mercado
    { date: '2026-03-01', value: 4000 }, // -2000 retirados, sin ganancia de mercado
    { date: '2026-04-01', value: 4500 }, // +500 aportados a mitad de mes, sin ganancia
  ];
  const flows = [
    { date: '2026-02-01', amount: 5000 },
    { date: '2026-03-01', amount: -2000 },
    { date: '2026-03-15', amount: 500 },
  ];
  const r = calc.computeTtwror(snaps, flows);
  assert.equal(r.pct, 0);
  assert.equal(r.ann_pct, 0);
  assert.equal(r.start_iso, '2026-01-01');
  assert.equal(r.end_iso, '2026-04-01');
});

test('TTWROR: dos subperiodos de +10 % con una gran aportación intermedia producen exactamente +21 %', () => {
  const snaps = [
    { date: '2026-01-01', value: 1000 },
    { date: '2026-02-01', value: 11100 }, // +10 % sobre 1000 = 1100, más aportación de 10.000 el 1 feb
    { date: '2026-03-01', value: 12210 }, // +10 % sobre 11.100 = 12.210
  ];
  const flows = [
    { date: '2026-02-01', amount: 10000 },
  ];
  const r = calc.computeTtwror(snaps, flows);
  assert.equal(r.pct, 21);
  assert.equal(r.subperiods, 2);
});

test('TTWROR anualizada: calcula ((1 + R)^(365/días) - 1) * 100 y devuelve null con menos de 30 días', () => {
  // 29 días -> anualizada null, acumulada +10 %
  const shortRes = calc.computeTtwror(
    [{ date: '2026-01-01', value: 1000 }, { date: '2026-01-30', value: 1100 }],
    []
  );
  assert.equal(shortRes.pct, 10);
  assert.equal(shortRes.days, 29);
  assert.equal(shortRes.ann_pct, null);

  // 365 días exactos -> anualizada igual a acumulada (+10 %)
  const yearRes = calc.computeTtwror(
    [{ date: '2025-01-01', value: 1000 }, { date: '2026-01-01', value: 1100 }],
    []
  );
  assert.equal(yearRes.pct, 10);
  assert.equal(yearRes.days, 365);
  assert.equal(yearRes.ann_pct, 10);

  // Medio año (182.5 -> 182 días) con +10 % -> ~21 % anualizado
  const halfRes = calc.computeTtwror(
    [{ date: '2026-01-01', value: 1000 }, { date: '2026-07-02', value: 1100 }],
    []
  );
  assert.equal(halfRes.pct, 10);
  assert.equal(halfRes.days, 182);
  assert.ok(near(halfRes.ann_pct, 21.07, 0.05));
});

test('TTWROR YTD vs total y detección de YTD parcial en computePortfolioMetrics', () => {
  const { emptyPortfolio } = require('../lib/empty');
  // Caso 1: histórico multi-año con cierre a 31 dic 2025 -> YTD completo desde 2025-12-31, total desde 2025-01-01
  const d = emptyPortfolio();
  d.degiro_cashflow_events = [['2025-01-01', -1000]];
  d.combined.degiro_contributions = 1000;
  d.combined.total_contributions = 1000;
  d.combined.portfolio_value_total = 1320; // +20 % en 2025 (1000->1200) y +10 % en 2026 (1200->1320) => total +32 %
  d.live_meta.valuation_iso = '2026-07-01';
  d.history = [
    { date: '2025-01-01', value: 1000, contributions: 1000 },
    { date: '2025-12-31', value: 1200, contributions: 1000 },
  ];
  const m = calc.computePortfolioMetrics(d);
  assert.equal(m.ttwror_ytd_pct, 10);
  assert.equal(m.ttwror_ytd_start_iso, '2025-12-31');
  assert.equal(m.ttwror_ytd_partial, false);
  assert.ok(m.ttwror_ytd_ann_pct > 20);
  assert.equal(m.ttwror_total_pct, 32);
  assert.equal(m.ttwror_total_start_iso, '2025-01-01');
  assert.ok(m.ttwror_total_ann_pct > 18 && m.ttwror_total_ann_pct < 22);

  // Caso 2: primer snapshot posterior al 1 de enero -> YTD parcial
  const d2 = emptyPortfolio();
  d2.degiro_cashflow_events = [['2026-03-01', -1000]];
  d2.combined.total_contributions = 1000;
  d2.combined.portfolio_value_total = 1050;
  d2.live_meta.valuation_iso = '2026-03-20';
  d2.history = [{ date: '2026-03-01', value: 1000, contributions: 1000 }];
  const m2 = calc.computePortfolioMetrics(d2);
  assert.equal(m2.ttwror_ytd_pct, 5);
  assert.equal(m2.ttwror_ytd_start_iso, '2026-03-01');
  assert.equal(m2.ttwror_ytd_partial, true);
  assert.equal(m2.ttwror_ytd_days, 19);
  assert.equal(m2.ttwror_ytd_ann_pct, null);
});

test('TIR consolidada (xirr_pct) en calc.recomputeDerived sin depender de indices.json', () => {
  const { emptyPortfolio } = require('../lib/empty');
  const d = emptyPortfolio();
  d.degiro_cashflow_events = [['2024-01-01', -1000]];
  d.combined.degiro_deposits_gross = 1000;
  d.combined.degiro_realized_total = 210;
  d.degiro_realized = [{ name: 'A', isin: 'X', pl: 210 }];
  d.live_meta.valuation_iso = '2026-01-01';
  d.ibkr.period_start = '2024-01-01';
  d.ibkr.period_end = '2025-01-01';
  d.ibkr.contributions = 1000;
  d.ibkr.nav_final = 1100;
  d.ibkr.cash_final = 1100;
  d.ibkr.contribution_events = [['2024-01-01', 1000]];
  calc.recomputeDerived(d);
  assert.ok(near(d.combined.metrics.xirr_pct, 10, 0.1), `esperado ~10 %, obtenido ${d.combined.metrics.xirr_pct}`);
  // Sin histórico de snapshots previos (< 2 puntos), TTWROR es null pero xirr_pct sigue calculada
  assert.equal(d.combined.metrics.ttwror_ytd_pct, null);
  assert.equal(d.combined.metrics.ttwror_total_pct, null);
});

test('parseUserNumber: formato español con puntos de millar, decimales y rechazo de texto extra', () => {
  assert.equal(calc.parseUserNumber('4.428,18'), 4428.18);
  assert.equal(calc.parseUserNumber('1.000'), 1000);
  assert.equal(calc.parseUserNumber('10.000'), 10000);
  assert.equal(calc.parseUserNumber('1.234.567,89'), 1234567.89);
  assert.equal(calc.parseUserNumber('161,195'), 161.195);
  assert.equal(calc.parseUserNumber('161.195'), 161.195);
  assert.equal(calc.parseUserNumber('1,234.56'), 1234.56);
  assert.equal(calc.parseUserNumber('-1.250,50'), -1250.5);
  assert.equal(calc.parseUserNumber(42.5), 42.5);
  assert.ok(Number.isNaN(calc.parseUserNumber('10abc')));
  assert.ok(Number.isNaN(calc.parseUserNumber('')));
  assert.ok(Number.isNaN(calc.parseUserNumber('1..2')));
});

test('portfolioValuationDate avanza con flujos/snapshots posteriores a valuation_iso sin distorsionar TTWROR', () => {
  const { emptyPortfolio } = require('../lib/empty');
  const d = emptyPortfolio();
  d.degiro_cashflow_events = [['2026-11-20', -1000], ['2026-12-05', -500]];
  d.combined.total_contributions = 1500;
  d.combined.portfolio_value_total = 1500; // mercado plano: +500 € aportados, 0 % rentabilidad
  d.live_meta.valuation_iso = '2026-12-03';
  d.history = [
    { date: '2026-11-20', value: 1000, contributions: 1000 },
    { date: '2026-12-03', value: 1000, contributions: 1000 },
    { date: '2026-12-05', value: 1500, contributions: 1500 },
  ];
  assert.equal(calc.portfolioValuationDate(d), '2026-12-05');
  const m = calc.computePortfolioMetrics(d);
  assert.equal(m.as_of_iso, '2026-12-05');
  assert.equal(m.ttwror_total_pct, 0);
  assert.equal(m.ttwror_ytd_pct, 0);
});

test('currency_exposure en computePortfolioMetrics agrupa por divisa y calcula impacto -10 %', () => {
  const d = calc.recomputeDerived(freshData());
  const exp = d.combined.metrics.currency_exposure;
  assert.ok(Array.isArray(exp) && exp.length >= 2);
  // Ordenado de mayor a menor valor en EUR y pesos suman ~100 %
  assert.ok(exp.every((x, i) => i === 0 || exp[i - 1].value_eur >= x.value_eur));
  const weightSum = exp.reduce((a, x) => a + x.weight_pct, 0);
  assert.ok(Math.abs(weightSum - 100) < 0.15, `peso total ${weightSum}`);
  const eurRow = exp.find((x) => x.cur === 'EUR');
  const usdRow = exp.find((x) => x.cur === 'USD');
  assert.ok(eurRow && eurRow.drop10_eur === 0);
  assert.ok(usdRow && near(usdRow.drop10_eur, calc.round2(usdRow.value_eur * 0.10), 0.01));
});
