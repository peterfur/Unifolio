'use strict';
/*
 * Extractos INVENTADOS para las pruebas, con el mismo formato que exportan
 * DEGIRO e Interactive Brokers. No contienen datos reales.
 */
const { toCsv } = require('../lib/csv');
const { HEADER } = require('../lib/degiro');

const es = (n, d) => n.toFixed(d == null ? 2 : d).replace('.', ',');
const dmy = (iso) => iso.split('-').reverse().join('-');

/**
 * Construye un «Estado de cuenta» de DEGIRO llevando el saldo como lo lleva el
 * bróker. Devuelve las filas en orden cronológico; csv() las escribe como DEGIRO
 * (de la más reciente a la más antigua).
 */
function degiroBuilder() {
  const rows = [];
  const bal = { EUR: 0 };
  const push = (iso, time, product, isin, desc, fx, cur, amount, order, vdate) => {
    bal[cur] = Math.round(((bal[cur] || 0) + amount) * 100) / 100;
    rows.push([dmy(iso), time, dmy(vdate || iso), product, isin, desc, fx ? es(fx, 4) : '', cur, es(amount), cur, es(bal[cur]), order || '']);
  };
  const api = {
    rows,
    deposit(iso, time, amount, desc) { push(iso, time, '', '', desc || 'flatex Deposit', null, 'EUR', amount); return api; },
    plain(iso, time, desc, amount, product, isin) { push(iso, time, product || '', isin || '', desc, null, 'EUR', amount); return api; },
    /** Traspaso interno con la cuenta de efectivo: una fila sin importe que mueve el saldo y otra que lo devuelve. */
    sweep(iso, time, amount) {
      bal.EUR = Math.round((bal.EUR - amount) * 100) / 100;
      rows.push([dmy(iso), time, dmy(iso), '', '', `Transferir a su Cuenta de Efectivo en flatexDEGIRO Bank: ${es(amount)} EUR`, '', '', '', 'EUR', es(bal.EUR), '']);
      push(iso, time, '', '', 'Degiro Cash Sweep Transfer', null, 'EUR', amount);
      return api;
    },
    /** fills: [[cantidad, precio, cantidadComoLaEscribeDegiro?]] ; side: 'Compra' | 'Venta' ; en divisa lleva sus filas de conversión. */
    trade(iso, time, side, product, isin, label, cur, fills, fee, order, rate) {
      const sign = side === 'Compra' ? -1 : 1;
      fills.forEach(([q, p, qText]) => {
        const native = Math.round(q * p * 100) / 100;
        push(iso, time, product, isin, `${side} ${qText || q} ${label}@${String(p).replace('.', ',')} ${cur} (${isin})`, null, cur, sign * native, order);
        if (cur !== 'EUR') {
          const eur = Math.round(native / rate * 100) / 100;
          push(iso, time, product, isin, sign < 0 ? 'Ingreso Cambio de Divisa' : 'Retirada Cambio de Divisa', rate, cur, -sign * native, order);
          push(iso, time, product, isin, sign < 0 ? 'Retirada Cambio de Divisa' : 'Ingreso Cambio de Divisa', null, 'EUR', sign * eur, order);
        }
      });
      if (fee) push(iso, time, product, isin, 'Costes de transacción y/o externos de DEGIRO', null, 'EUR', -fee, order);
      return api;
    },
    dividend(iso, time, product, isin, cur, gross, tax) {
      push(iso, time, product, isin, 'Dividendo', null, cur, gross);
      if (tax) push(iso, time, product, isin, 'Retención del dividendo', null, cur, -tax);
      return api;
    },
    /** Conversión a euros de todo el saldo que haya en esa divisa. */
    convert(iso, time, cur, rate) {
      const native = bal[cur];
      push(iso, time, '', '', 'Retirada Cambio de Divisa', rate, cur, -native);
      push(iso, time, '', '', 'Ingreso Cambio de Divisa', null, 'EUR', Math.round(native / rate * 100) / 100);
      return api;
    },
    csv(filter) {
      const list = (filter ? rows.filter((r) => filter(r[0].split('-').reverse().join('-'))) : rows).slice().reverse();
      return toCsv([HEADER].concat(list));
    },
  };
  return api;
}

/** Cartera de ejemplo: ver los importes esperados en import.test.js. */
function sampleDegiro() {
  return degiroBuilder()
    .deposit('2024-01-10', '10:00', 1000)
    .trade('2024-01-10', '10:05', 'Compra', 'ACME NV', 'NL0000000001', 'Acme NV', 'EUR', [[10, 20]], 2, 'o-1')
    .trade('2024-01-15', '15:30', 'Compra', 'BETA INC', 'US0000000002', 'Beta Inc', 'USD', [[3, 50], [2, 50]], 1, 'o-2', 1.25)
    .dividend('2024-02-01', '09:00', 'BETA INC', 'US0000000002', 'USD', 5, 0.75)
    .convert('2024-02-02', '06:30', 'USD', 1.25)
    .plain('2024-02-10', '12:00', 'Comisión de conectividad con el mercado 2024 (Nasdaq - NDQ)', -2.5)
    .trade('2024-03-01', '11:00', 'Venta', 'ACME NV', 'NL0000000001', 'Acme NV', 'EUR', [[4, 25]], 2, 'o-3')
    .trade('2024-03-05', '16:00', 'Venta', 'BETA INC', 'US0000000002', 'Beta Inc', 'USD', [[5, 60]], 1, 'o-4', 1.2)
    .plain('2024-03-31', '08:00', 'Interés', -1.1)
    .deposit('2024-04-02', '09:00', 500, 'Flatex Instant Deposit')
    .plain('2024-04-02', '09:00', 'Comisión por transferencia Trustly/Sofort', -1)
    .sweep('2024-04-02', '20:00', 300)
    .trade('2024-04-03', '10:00', 'Compra', 'GAMMA PLC', 'GB0000000003', 'Gamma PLC', 'EUR', [[1000, 0.3, '1.000']], 2, 'o-5')
    .plain('2024-04-10', '13:00', 'flatex Withdrawal', -200);
}

/* ---------- Interactive Brokers ---------- */

const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const esLong = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${MESES[m - 1]} ${d}, ${y}`; };

/**
 * Informe de actividad mínimo. spec = { start, end, navStart, cash, positions:[{sym,isin,name,cur,qty,cost,price,eurRate,unrealEur}],
 *   trades:[{sym,cur,dt,qty,price,fee,realized,eurRate}], deposits:[[fecha, importe]], dividends:[{cur,date,sym,isin,amount,tax,eurRate}], twr }
 */
function ibkrCsv(spec) {
  const L = [];
  const add = (...cells) => L.push(cells);
  add('Statement', 'Header', 'Nombre del campo', 'Valor del campo');
  add('Statement', 'Data', 'BrokerName', 'Interactive Brokers Ireland Limited');
  add('Statement', 'Data', 'Title', 'Informe de actividad');
  add('Statement', 'Data', 'Period', `${esLong(spec.start)} - ${esLong(spec.end)}`);
  add('Statement', 'Data', 'WhenGenerated', `${spec.generated || '2025-01-05'}, 07:00:00 EST`);
  add('Información sobre la cuenta', 'Header', 'Nombre del campo', 'Valor del campo');
  add('Información sobre la cuenta', 'Data', 'Cuenta', spec.account || 'U0000001');
  add('Información sobre la cuenta', 'Data', 'Divisa base', 'EUR');

  const stocksEur = spec.positions.reduce((a, p) => a + p.qty * p.price * p.eurRate, 0);
  const costEur = spec.positions.reduce((a, p) => a + p.cost * p.eurRate, 0);
  const navEnd = spec.cash + stocksEur;
  add('Valor liquidativo', 'Header', 'Clase de activo', 'Total previo', 'Actual (largo)', 'Actual (corto)', 'Actual (total)', 'Cambio');
  add('Valor liquidativo', 'Data', 'Efectivo', '0', String(spec.cash), '0', String(spec.cash), '0');
  add('Valor liquidativo', 'Data', 'Acción', '0', String(stocksEur), '0', String(stocksEur), '0');
  add('Valor liquidativo', 'Data', 'Total', String(spec.navStart), String(navEnd), '0', String(navEnd), '0');
  add('Valor liquidativo', 'Header', 'Tasa de rendimiento ponderada por tiempo');
  add('Valor liquidativo', 'Data', `${spec.twr}%`);

  const feeEur = spec.trades.reduce((a, t) => a + t.fee * t.eurRate, 0);
  add('Cambio en NAV', 'Header', 'Nombre del campo', 'Valor del campo');
  add('Cambio en NAV', 'Data', 'Valor inicial', String(spec.navStart));
  add('Cambio en NAV', 'Data', 'Comisiones', String(feeEur));
  add('Cambio en NAV', 'Data', 'Valor final', String(navEnd));

  add('Resumen del rendimiento realizado y no realizado', 'Header', 'Categoría de activo', 'Símbolo', 'Coste adj.', 'Realizada Total', 'No realiz. Total', 'Total', 'Código');
  spec.positions.forEach((p) => add('Resumen del rendimiento realizado y no realizado', 'Data', 'Acciones', p.sym, '0', '0', String(p.unrealEur), String(p.unrealEur), ''));

  add('Informe de efectivo', 'Header', 'Resumen de divisa', 'Divisa', 'Total', 'Valores', 'Futuros');
  add('Informe de efectivo', 'Data', 'Efectivo final', 'Resumen de la divisa base', String(spec.cash), String(spec.cash), '0');
  add('Informe de efectivo', 'Data', 'Efectivo final', 'EUR', String(spec.cash), String(spec.cash), '0');

  add('Posiciones abiertas', 'Header', 'DataDiscriminator', 'Categoría de activo', 'Divisa', 'Símbolo', 'Cantidad', 'Mult.', 'Precio de coste', 'Base de coste', 'Precio de cierre', 'Valor', 'PyG no realizadas', 'Código');
  spec.positions.forEach((p) => {
    const value = p.qty * p.price;
    add('Posiciones abiertas', 'Data', 'Summary', 'Acciones', p.cur, p.sym, String(p.qty), '1', String(p.cost / p.qty), String(p.cost), String(p.price), String(value), String(value - p.cost), '');
    add('Posiciones abiertas', 'Total', '', 'Acciones', p.cur, '', '', '', '', String(p.cost), '', String(value), String(value - p.cost), '');
    add('Posiciones abiertas', 'Total', '', 'Acciones', 'EUR', '', '', '', '', String(p.cost * p.eurRate), '', String(value * p.eurRate), String((value - p.cost) * p.eurRate), '');
  });
  add('Posiciones abiertas', 'Total', '', 'Acciones', 'EUR', '', '', '', '', String(costEur), '', String(stocksEur), String(stocksEur - costEur), '');

  add('Operaciones', 'Header', 'DataDiscriminator', 'Categoría de activo', 'Divisa', 'Símbolo', 'Fecha/Hora', 'Cantidad', 'Precio trans.', 'Precio de cier.', 'Productos', 'Tarifa/com.', 'Básico', 'PyG realizadas', 'MTM P/G', 'Código');
  const curs = Array.from(new Set(spec.trades.map((t) => t.cur)));
  curs.forEach((cur) => {
    const list = spec.trades.filter((t) => t.cur === cur);
    list.forEach((t) => add('Operaciones', 'Data', 'Order', 'Acciones', cur, t.sym, t.dt, String(t.qty), String(t.price), String(t.price), String(-t.qty * t.price), String(t.fee), '0', String(t.realized || 0), '0', 'O'));
    const sum = (f) => list.reduce((a, t) => a + f(t), 0);
    add('Operaciones', 'Total', '', 'Acciones', cur, '', '', '', '', '', String(sum((t) => -t.qty * t.price)), String(sum((t) => t.fee)), '0', String(sum((t) => t.realized || 0)), '0', '');
    add('Operaciones', 'Total', '', 'Acciones', 'EUR', '', '', '', '', '', String(sum((t) => -t.qty * t.price * t.eurRate)), String(sum((t) => t.fee * t.eurRate)), '0', String(sum((t) => (t.realized || 0) * t.eurRate)), '0', '');
  });

  add('Depósitos y retiradas', 'Header', 'Divisa', 'Fecha de liquidación', 'Descripción', 'Cantidad');
  spec.deposits.forEach(([d, v]) => add('Depósitos y retiradas', 'Data', 'EUR', d, 'Transferencia de Fondos Electrónica', String(v)));
  add('Depósitos y retiradas', 'Data', 'Total', '', '', String(spec.deposits.reduce((a, x) => a + x[1], 0)));

  const section = (name, pick, suffix) => {
    add(name, 'Header', 'Divisa', 'Fecha', 'Descripción', 'Cantidad');
    Array.from(new Set(spec.dividends.map((d) => d.cur))).forEach((cur) => {
      const list = spec.dividends.filter((d) => d.cur === cur);
      list.forEach((d) => add(name, 'Data', cur, d.date, `${d.sym}(${d.isin}) Dividendo en efectivo ${cur} 1.00 por acción${suffix}`, String(pick(d))));
      add(name, 'Data', 'Total', '', '', String(list.reduce((a, d) => a + pick(d), 0)));
      if (cur !== 'EUR') add(name, 'Data', 'Total en EUR', '', '', String(list.reduce((a, d) => a + pick(d) * d.eurRate, 0)));
    });
  };
  section('Dividendos', (d) => d.amount, ' (Dividendo ordinario)');
  section('Retención de impuestos', (d) => -d.tax, ' - US Impuestos');

  add('Información de instrumento financiero', 'Header', 'Categoría de activo', 'Símbolo', 'Descripción', 'Conid', 'Id. de seguridad', 'Underlying', 'Merc. de cotización', 'Multiplicador', 'Tipo', 'Código');
  const seen = new Set();
  spec.positions.concat(spec.trades).forEach((x) => {
    if (seen.has(x.sym) || !x.isin) return; seen.add(x.sym);
    add('Información de instrumento financiero', 'Data', 'Acciones', x.sym, x.name, '1', x.isin, x.under || x.sym, 'NYSE', '1', 'COMMON', '');
  });
  return '﻿' + toCsv(L);
}

const DELTA = { sym: 'DLT', isin: 'US0000000009', name: 'DELTA CORP', cur: 'USD' };

/** Dos informes consecutivos que comparten el día 30 de junio de 2024. */
function sampleIbkr() {
  const first = ibkrCsv({
    start: '2024-01-01', end: '2024-06-30', navStart: 0, cash: 91, twr: 12.5,
    positions: [Object.assign({ qty: 10, cost: 1001, price: 110, eurRate: 0.9, unrealEur: 89.1 }, DELTA)],
    trades: [Object.assign({ dt: '2024-01-05, 10:00:00', qty: 10, price: 100, fee: -1, eurRate: 0.9 }, DELTA)],
    deposits: [['2024-01-02', 1000]],
    dividends: [Object.assign({ date: '2024-06-30', amount: 10, tax: 1.5, eurRate: 0.9 }, DELTA)],
  });
  const second = ibkrCsv({
    start: '2024-06-30', end: '2024-12-31', navStart: 1081, cash: 50, twr: 4, generated: '2025-01-06',
    positions: [Object.assign({ qty: 15, cost: 1602, price: 120, eurRate: 0.95, unrealEur: 188.1 }, DELTA)],
    trades: [Object.assign({ dt: '2024-09-10, 11:00:00', qty: 5, price: 120, fee: -1, eurRate: 0.95 }, DELTA)],
    deposits: [['2024-09-01', 600], ['2024-12-20', -100]],
    // el dividendo del 30 de junio vuelve a aparecer: es el día que comparten los dos informes
    dividends: [Object.assign({ date: '2024-06-30', amount: 10, tax: 1.5, eurRate: 0.9 }, DELTA), Object.assign({ date: '2024-12-15', amount: 15, tax: 2.4, eurRate: 0.9 }, DELTA)],
  });
  return { first, second };
}

module.exports = { degiroBuilder, sampleDegiro, ibkrCsv, sampleIbkr };
