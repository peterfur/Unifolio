/*
 * Panorama de Cartera — interfaz.
 *
 * Esta página solo PINTA y recoge lo que escribes. Todos los cálculos y el
 * guardado los hace el servidor local (server.js + lib/): aquí no se recalcula
 * ninguna cifra de la cartera.
 */
(async function(){
  "use strict";

  /* ---------------- comunicación con el servidor local ---------------- */
  async function api(method, url, body){
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      const err = new Error('No se puede contactar con la aplicación. ¿Sigue abierta la ventana del servidor?');
      err.code = 'server_down';
      throw err;
    }
    let json = null;
    try { json = await res.json(); } catch (e) { /* respuesta sin cuerpo */ }
    if (!res.ok){
      const info = (json && json.error) || {};
      // Una ruta que el servidor no conoce: está en marcha una versión anterior a los archivos de la carpeta.
      const stale = res.status === 404 && url.indexOf('/api/') === 0;
      const err = new Error(stale ? 'La aplicación que está en marcha es de una versión anterior. Cierra su ventana negra, vuelve a abrir iniciar.bat y recarga esta página.' : (info.message || ('Error ' + res.status)));
      err.code = info.code || 'http';
      err.field = info.field || null;
      throw err;
    }
    return json;
  }
  function esc(s){
    return String(s == null ? '' : s).replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  }
  function sg(v){ return v > 0 ? 'pos' : (v < 0 ? 'neg' : ''); }
  const MESES = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];
  /** AAAA-MM-DD -> "2 oct 2026" */
  function isoLabel(iso){
    if (!iso) return '—';
    const [y,m,d] = String(iso).slice(0,10).split('-').map(Number);
    return `${d} ${MESES[m-1]} ${y}`;
  }
  /** AAAA-MM o AAAA-MM-DD -> "oct 2026" */
  function isoMonthLabel(iso){
    const [y,m] = String(iso).split('-').map(Number);
    return `${MESES[m-1]} ${y}`;
  }
  function $(id){ return document.getElementById(id); }
  function localIso(d){
    if (!(d instanceof Date) || isNaN(d)) return '';
    const p = n => String(n).padStart(2,'0');
    return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}`;
  }

  /* ---------------- tema claro / oscuro ---------------- */
  const THEME_KEY = 'cartera:theme';
  const themeListeners = [];
  const ICON_SUN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>';
  const ICON_MOON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
  function isDarkTheme(){
    const attr = document.documentElement.dataset.theme;
    if (attr === 'dark') return true;
    if (attr === 'light') return false;
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }
  function syncThemeButton(){
    const btn = $('theme-toggle');
    if (!btn) return;
    const dark = isDarkTheme();
    btn.innerHTML = dark ? ICON_SUN : ICON_MOON;
    const lbl = dark ? 'Cambiar a tema claro' : 'Cambiar a tema oscuro';
    btn.setAttribute('aria-label', lbl);
    btn.title = lbl;
  }
  (function initTheme(){
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
    } catch (e) { /* sin almacenamiento */ }
    syncThemeButton();
    const btn = $('theme-toggle');
    if (btn){
      btn.addEventListener('click', ()=>{
        const next = isDarkTheme() ? 'light' : 'dark';
        document.documentElement.dataset.theme = next;
        try { localStorage.setItem(THEME_KEY, next); } catch (e) { /* da igual */ }
        syncThemeButton();
        themeListeners.forEach(fn=>fn());
      });
    }
    try {
      matchMedia('(prefers-color-scheme: dark)').addEventListener('change', ()=>{
        syncThemeButton();
        themeListeners.forEach(fn=>fn());
      });
    } catch (e) { /* navegador antiguo */ }
  })();

  let PAYLOAD;
  try {
    PAYLOAD = await api('GET', '/api/portfolio');
  } catch (err) {
    document.body.classList.remove('is-loading');
    const box = $('fatal');
    box.style.display = 'flex';
    box.innerHTML = `<div class="fatal-card"><h2>No se han podido cargar los datos</h2><p>${esc(err.message)}</p><p class="footnote">Arranca la aplicación con <span class="mono">npm start</span> y vuelve a cargar esta página.</p></div>`;
    return;
  }
  const DATA = PAYLOAD.data, CONFIG = PAYLOAD.config, STATUS = PAYLOAD.status;
  const CHECKS = PAYLOAD.checks, CHECKS_SUMMARY = PAYLOAD.checksSummary;
  const SOURCES = DATA.sources || {};
  const { ibkr, dividends, degiro_open_positions, degiro_realized, monthly, combined, behavior } = DATA;
  const EXTRA_BROKERS = Object.values(DATA.extra_brokers || {});
  const EXTRA_POSITIONS_ALL = EXTRA_BROKERS.flatMap(b => (b.positions || []).map(p => Object.assign({}, p, { broker_id: b.id, broker_name: b.name })));
  const ALL_REALIZED = degiro_realized.map(r => ({ account: 'DEGIRO', broker_id: 'degiro', name: r.name, isin: r.isin, pl: r.pl }))
    .concat(EXTRA_BROKERS.flatMap(b => (b.realized || []).map(r => ({ account: b.name, broker_id: b.id, name: r.name, isin: r.isin, pl: r.pl }))));

  function brokerStyle(idOrName){
    const k = String(idOrName || '').toLowerCase().trim();
    if (k === 'degiro' || k.startsWith('degiro')) return { chip: 'chip-degiro', color: 'var(--degiro)' };
    if (k === 'ibkr' || k.includes('interactive')) return { chip: 'chip-ibkr', color: 'var(--ibkr)' };
    if (k === 'trading212' || k.includes('trading 212') || k === 't212') return { chip: 'chip-t212', color: 'var(--t212)' };
    if (k === 'traderepublic' || k.includes('trade republic')) return { chip: 'chip-tr', color: 'var(--tr)' };
    if (k === 'myinvestor' || k.includes('myinvestor') || k.includes('inversis')) return { chip: 'chip-myinv', color: 'var(--myinv)' };
    return { chip: 'chip-other', color: 'var(--other-broker)' };
  }

  // Qué cuentas tienen datos: la aplicación sirve con cualquier combinación de brókers.
  const HAS = STATUS.brokers || { degiro:true, ibkr:true, extra:[] };
  const ACTIVE_COUNT = (HAS.degiro ? 1 : 0) + (HAS.ibkr ? 1 : 0) + EXTRA_BROKERS.length;
  const NONE = ACTIVE_COUNT === 0;
  const BOTH = HAS.degiro && HAS.ibkr && EXTRA_BROKERS.length === 0;
  const MULTI = ACTIVE_COUNT > 1;
  const HAS_MARKET_PRICED = HAS.degiro || EXTRA_POSITIONS_ALL.length > 0;

  /* ================= QUÉ SE ENSEÑA SEGÚN LAS CUENTAS CON DATOS ================= */
  (function(){
    const hide = (el)=>{ if (el) el.hidden = true; };
    document.querySelectorAll('[data-broker]').forEach(el=>{ if (!HAS[el.dataset.broker]) hide(el); });
    document.querySelectorAll('[data-needs-prices]').forEach(el=>{ if (!HAS_MARKET_PRICED) hide(el); });
    const nPositions = degiro_open_positions.length + ibkr.positions.length + EXTRA_POSITIONS_ALL.length;
    const empty = {
      distribucion: !nPositions, evolucion: NONE, accounts: NONE, contributions: monthly.length < 2, holdings: !nPositions,
      dividends: !dividends.length, realized: !ALL_REALIZED.length, behavior: !behavior.quarterly.length,
      irpf: NONE, checks: NONE, journal: NONE && !(DATA.journal || []).length,
    };
    Object.keys(empty).forEach(id=>{ if (empty[id]) hide(document.getElementById(id)); });
    document.querySelectorAll('.topnav-links a').forEach(a=>{
      const sec = document.getElementById(a.dataset.section);
      if (sec && sec.hidden) a.hidden = true;
    });
    const grid = document.querySelector('.accounts-grid');
    if (grid && ACTIVE_COUNT === 1) grid.classList.add('single');
    const accTitle = $('accounts-title');
    if (accTitle){
      accTitle.textContent = ACTIVE_COUNT === 1 ? 'Tu cuenta' : (ACTIVE_COUNT === 2 ? 'Las dos cuentas' : `Tus cuentas (${ACTIVE_COUNT})`);
    }
    if (NONE){
      // Instalación nueva: solo la bienvenida y el botón de importar.
      hide($('stat-row')); hide($('returns-row')); hide($('open-export-modal')); hide($('checks-pill')); hide($('topnav-checks'));
      document.querySelectorAll('.hero-link, .topnav-menu [data-open="open-export-modal"]').forEach(hide);
      $('welcome').hidden = false;
      $('welcome-import').addEventListener('click', ()=>$('open-import-modal').click());
    }
  })();

  /* ---------------- formatting helpers ---------------- */
  const nf2 = new Intl.NumberFormat('es-ES', { minimumFractionDigits:2, maximumFractionDigits:2, useGrouping:'always' });
  const nf0 = new Intl.NumberFormat('es-ES', { minimumFractionDigits:0, maximumFractionDigits:0, useGrouping:'always' });
  function eur(n, opts){
    if (n == null || !isFinite(n)) return '—';
    opts = opts || {};
    const sign = opts.forceSign && n > 0 ? '+' : '';
    return sign + nf2.format(n) + '\u00A0€';
  }
  function eurShort(n){
    const abs = Math.abs(n);
    if (abs >= 1000) return (n<0?'-':'') + nf0.format(Math.round(abs)) + '\u00A0€';
    return nf2.format(n) + '\u00A0€';
  }
  function num(n, d){ return new Intl.NumberFormat('es-ES', {minimumFractionDigits:d||0, maximumFractionDigits:d||0, useGrouping:'always'}).format(n); }
  function fmtQty(n){ return num(n, n % 1 ? 4 : 0); }
  function fmtPriceNum(n){
    if (n == null || !isFinite(n)) return '—';
    return new Intl.NumberFormat('es-ES', { minimumFractionDigits:2, maximumFractionDigits:4, useGrouping:'always' }).format(n);
  }
  const ISIN_LIKE_RE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
  function tickerFor(isin, fallbackSym){
    const raw = (isin && CONFIG.symbols && CONFIG.symbols[isin] && CONFIG.symbols[isin].symbol) || fallbackSym || '';
    const sym = String(raw).trim();
    if (!sym || sym === isin || ISIN_LIKE_RE.test(sym.toUpperCase())) return '';
    return sym;
  }
  function tickerBadge(isin, fallbackSym){
    const tk = tickerFor(isin, fallbackSym);
    return tk ? ` <span class="ticker-badge">${esc(tk)}</span>` : '';
  }
  function pct(n, d){ if (n == null || !isFinite(n)) return '—'; const sign = n>0?'+':''; return sign + n.toFixed(d==null?2:d).replace('.',',') + '\u00A0%'; }
  function monthLabel(m){
    const [y,mo] = m.split('-');
    const names = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];
    return names[parseInt(mo,10)-1] + ' ' + y.slice(2);
  }
  function el(tag, cls, html){
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }
  function fmtDateEs(iso){
    // iso like DD-MM-YYYY
    const [d,m,y] = iso.split('-');
    const names = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];
    return d + ' ' + names[parseInt(m,10)-1] + ' ' + y;
  }

  const tooltip = document.getElementById('tooltip');
  function showTooltip(clientX, clientY, html){
    tooltip.innerHTML = html;
    tooltip.style.opacity = '1';
    const margin = 10;
    const w = tooltip.offsetWidth || 180;
    const h = tooltip.offsetHeight || 48;
    let left = clientX - w / 2;
    left = Math.max(margin, Math.min(window.innerWidth - w - margin, left));
    let top = clientY - h - 14;
    if (top < margin) top = Math.min(window.innerHeight - h - margin, clientY + 16);
    tooltip.style.left = Math.round(left) + 'px';
    tooltip.style.top = Math.round(top) + 'px';
  }
  function hideTooltip(){ tooltip.style.opacity = '0'; }

  /* ================= HERO STAT ROW ================= */
  (function(){
    const row = document.getElementById('stat-row');
    const extraValTotal = EXTRA_BROKERS.reduce((a,b)=>a + (b.value_total || 0), 0);
    const extraDivGross = EXTRA_BROKERS.reduce((a,b)=>a + (b.div_gross || 0), 0);
    const extraDivTax = EXTRA_BROKERS.reduce((a,b)=>a + (b.div_tax || 0), 0);
    const totalPositionsVal = (HAS.degiro ? combined.degiro_value_total : 0) + (HAS.ibkr ? ibkr.stocks_value : 0) + extraValTotal;
    const valSub = BOTH
      ? `hoy · IBKR ${eurShort(ibkr.nav_final)} + DEGIRO ${eurShort(combined.degiro_value_total)} en posiciones`
      : (ACTIVE_COUNT > 2
        ? `${ACTIVE_COUNT} cuentas · ${eurShort(totalPositionsVal)} en posiciones`
        : (ACTIVE_COUNT === 2
          ? `2 cuentas · ${eurShort(totalPositionsVal)} en posiciones`
          : (HAS.degiro
            ? `hoy · ${eurShort(combined.degiro_value_total)} en posiciones y ${eurShort(combined.degiro_cash_wallet)} de efectivo`
            : (HAS.ibkr
              ? `al ${isoLabel(ibkr.period_end)}, fecha del último informe`
              : (EXTRA_BROKERS[0] ? `${EXTRA_BROKERS[0].name} · ${eurShort(EXTRA_BROKERS[0].value_total)} en posiciones` : '')))));
    const contribSub = BOTH
      ? `IBKR ${eurShort(combined.ibkr_contributions)} · DEGIRO ${eurShort(combined.degiro_contributions)}`
      : (ACTIVE_COUNT > 1 ? `ingresos menos retiradas · ${ACTIVE_COUNT} brókers` : 'ingresos menos retiradas');
    const tiles = [
      { label:'Valor total de la cartera', value: eur(combined.portfolio_value_total), sub: valSub },
      { label:'Aportaciones netas totales', value: eur(combined.total_contributions), sub: contribSub },
      { label:'Rendimiento total', value: eur(combined.portfolio_total_return,{forceSign:true}), sub: combined.portfolio_total_return_pct != null ? `${pct(combined.portfolio_total_return_pct,1)} sobre lo aportado` : 'capital recuperado (aportaciones netas ≤ 0)', pos: combined.portfolio_total_return>=0, neg: combined.portfolio_total_return<0 },
      { label:'Dividendos netos recibidos', value: eur(combined.total_div_net), custom:true },
    ];
    tiles.forEach((t)=>{
      const tile = el('div','stat-tile');
      tile.appendChild(el('div','stat-label', t.label));
      tile.appendChild(el('div','stat-value', t.value));
      if (t.custom){
        tile.appendChild(el('div','stat-sub', `bruto ${eurShort(ibkr.div_gross + combined.degiro_div_gross + extraDivGross)} · retención ${eurShort(ibkr.div_tax + combined.degiro_div_tax + extraDivTax)}`));
      } else {
        tile.appendChild(el('div','stat-sub' + (t.neg?' neg':'') + (t.pos?' pos':''), t.sub));
      }
      row.appendChild(tile);
    });

    // Segunda fila del resumen: métricas reales de rentabilidad (TTWROR acumulada YTD, TTWROR anualizada, TIR consolidada)
    const retRow = document.getElementById('returns-row');
    if (retRow && !NONE){
      const m = combined.metrics || {};
      const bp = PAYLOAD.benchmark && PAYLOAD.benchmark.portfolio;
      const valYear = String((bp && bp.date) || m.as_of_iso || STATUS.today || '').slice(0, 4);
      const jan1Iso = valYear ? `${valYear}-01-01` : '';
      const earliestKnown = [
        combined.degiro_date_min,
        ibkr && ibkr.period_start,
        PAYLOAD.benchmark && PAYLOAD.benchmark.start,
      ].concat(EXTRA_BROKERS.map(b => b.date_min)).filter(Boolean).sort()[0] || '';
      const existedBeforeJan1 = !!(jan1Iso && earliestKnown && earliestKnown < jan1Iso);

      let ytdPct = m.ttwror_ytd_pct;
      let ytdAnnPct = m.ttwror_ytd_ann_pct;
      let ytdStartIso = m.ttwror_ytd_start_iso;
      let ytdPartial = !!m.ttwror_ytd_partial;
      let ytdMissingJan1 = false;

      if (bp && (bp.ttwror_ytd_pct !== undefined || bp.ytd_reason)){
        ytdPct = bp.ttwror_ytd_pct;
        ytdAnnPct = bp.ttwror_ytd_ann_pct;
        ytdStartIso = bp.ttwror_ytd_start_iso;
        ytdPartial = !!bp.ttwror_ytd_partial;
        ytdMissingJan1 = bp.ytd_reason === 'sin_valoracion_enero';
      } else if (ytdPct != null && ytdPartial && existedBeforeJan1){
        ytdPct = null;
        ytdAnnPct = null;
        ytdStartIso = null;
        ytdPartial = false;
        ytdMissingJan1 = true;
      }

      const totPct = bp && bp.ttwror_total_pct != null ? bp.ttwror_total_pct : m.ttwror_total_pct;
      const totAnnPct = bp && bp.ttwror_total_ann_pct != null ? bp.ttwror_total_ann_pct : m.ttwror_total_ann_pct;
      const totStartIso = (bp && Array.isArray(bp.daily) && bp.daily.length ? bp.daily[0].date : null) || m.ttwror_total_start_iso;
      const asOfIso = (bp && bp.date) || m.as_of_iso || '';
      const daysBetweenIso = (a, b) => (a && b ? Math.max(0, Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000)) : 0);
      const totalDays = (bp && typeof bp.days === 'number' && bp.days > 0)
        ? bp.days
        : ((bp && Array.isArray(bp.daily) && bp.daily.length >= 2)
          ? daysBetweenIso(bp.daily[0].date, bp.daily[bp.daily.length - 1].date)
          : (m.ttwror_total_days || 0));
      const ytdDays = (ytdStartIso && asOfIso) ? daysBetweenIso(ytdStartIso, asOfIso) : (m.ttwror_ytd_days || 0);
      const spanLabel = (days) => (days >= 365 ? `${(days / 365.25).toFixed(1).replace('.', ',')} años` : `${days} días`);
      const hasMultiYear = totPct != null && totStartIso && totStartIso !== ytdStartIso;
      const ytdSub = ytdPct != null
        ? `${ytdPartial ? 'parcial desde ' : 'desde '}${isoLabel(ytdStartIso)}${hasMultiYear ? ` · total: ${pct(totPct, 2)}` : ''} · comparable con S&P 500 / MSCI World`
        : (ytdMissingJan1
          ? `Necesita valoración del 1 ene ${valYear} para comparar el año completo`
          : 'Se calcula a partir de las valoraciones diarias (necesita al menos 2)');

      let annVal = null, annSub = '';
      if (hasMultiYear && totAnnPct != null){
        annVal = totAnnPct;
        annSub = `histórico (${spanLabel(totalDays)})${ytdAnnPct != null ? ` · YTD anual.: ${pct(ytdAnnPct, 2)}` : ''}`;
      } else if (ytdAnnPct != null){
        annVal = ytdAnnPct;
        annSub = `ritmo anual equivalente · ${spanLabel(ytdDays)}`;
      } else if (totAnnPct != null){
        annVal = totAnnPct;
        annSub = `ritmo anual equivalente · ${spanLabel(totalDays)}`;
      } else if (ytdPct != null || totPct != null){
        const dMax = Math.max(ytdDays, totalDays);
        annSub = `Disponible a partir de 30 días de histórico (actual: ${dMax} días)`;
      } else {
        annSub = 'Se calcula a partir de los snapshots diarios (mínimo 30 días)';
      }

      const xirrSub = m.xirr_pct != null
        ? 'rentabilidad anual ponderada por dinero · todas las cuentas'
        : 'Se calcula con aportaciones y al menos 1 día de histórico';

      const needsHistorySync = !!(STATUS.hasYahoo && !PAYLOAD.market_history && (HAS.degiro || HAS.ibkr || HAS.extra));
      const metricTiles = [
        {
          label: 'TTWROR acumulada (YTD)',
          value: ytdPct != null ? pct(ytdPct, 2) : '—',
          cls: ytdPct != null ? sg(ytdPct) : '',
          sub: ytdSub,
          highlight: true,
          showSyncBtn: needsHistorySync && ytdPct == null,
          tip: ytdMissingJan1
            ? `No se muestra TTWROR YTD porque la cartera existía antes del 1 ene ${valYear} y falta la valoración de esa fecha (evita comparar un tramo parcial con el año completo del S&P 500).`
            : 'Rentabilidad ponderada por tiempo (Time-Weighted Rate of Return): mide el rendimiento real de tus inversiones eliminando el efecto de cuándo aportas o retiras capital. Es la métrica comparable directamente con índices como S&P 500 o MSCI World.',
        },
        {
          label: 'TTWROR anualizada',
          value: annVal != null ? pct(annVal, 2) : '—',
          cls: annVal != null ? sg(annVal) : '',
          sub: annSub,
          showSyncBtn: needsHistorySync && annVal == null,
          tip: 'TTWROR expresada como tasa anual equivalente ((1 + R)^(365/días) − 1). Solo se muestra cuando el periodo cubre al menos 30 días.',
        },
        {
          label: 'TIR consolidada (XIRR)',
          value: m.xirr_pct != null ? pct(m.xirr_pct, 2) : '—',
          cls: m.xirr_pct != null ? sg(m.xirr_pct) : '',
          sub: xirrSub,
          tip: 'Tasa Interna de Retorno (Money-Weighted Return) consolidada de toda la cartera: tiene en cuenta el importe y la fecha exacta de cada aportación y retirada en todos tus brókers.',
        },
      ];
      metricTiles.forEach((mt)=>{
        const tile = el('div', 'stat-tile' + (mt.highlight ? ' is-highlight' : ''));
        tile.title = mt.tip;
        tile.appendChild(el('div', 'stat-label-row', `<span class="stat-label">${esc(mt.label)}</span><span class="stat-tip" title="${esc(mt.tip)}" aria-label="${esc(mt.tip)}">?</span>`));
        tile.appendChild(el('div', 'stat-value' + (mt.cls ? ' ' + mt.cls : ''), mt.value));
        tile.appendChild(el('div', 'stat-sub', mt.sub));
        if (mt.showSyncBtn){
          const actionRow = el('div', 'stat-sub', '<button type="button" class="btn-mini btn-mini-primary ttwror-sync-btn" style="margin-top:6px;">↻ Sincronizar histórico Yahoo/BCE</button><span class="ttwror-sync-status" style="margin-left:8px;"></span>');
          const syncBtn = actionRow.querySelector('.ttwror-sync-btn');
          const syncSt = actionRow.querySelector('.ttwror-sync-status');
          syncBtn.addEventListener('click', async ()=>{
            retRow.querySelectorAll('.ttwror-sync-btn').forEach(b=>{ b.disabled = true; });
            syncSt.style.color = '';
            syncSt.textContent = 'Sincronizando…';
            try {
              const r = await api('POST', '/api/market-history/sync', {});
              const parts = [];
              if (r.ttwrorYtd != null && isFinite(r.ttwrorYtd)) parts.push(`TTWROR YTD ${pct(r.ttwrorYtd, 2)}`);
              reloadWithToast({ summary: `Histórico Yahoo/BCE sincronizado${parts.length ? ' (' + parts.join(' · ') + ')' : ''}` });
            } catch (err){
              syncSt.style.color = 'var(--critical)';
              syncSt.textContent = err.message;
              retRow.querySelectorAll('.ttwror-sync-btn').forEach(b=>{ b.disabled = false; });
            }
          });
          tile.appendChild(actionRow);
        }
        retRow.appendChild(tile);
      });
    }
  })();

  /* ================= ACCOUNT CARDS ================= */
  (function(){
    const c = document.getElementById('ibkr-card');
    const sts = ibkr.statements || [];
    const fromStatements = sts.length > 0; // datos reconstruidos desde los informes importados
    const head = `
      <div class="acct-head">
        <span class="acct-swatch" style="background:var(--ibkr)"></span>
        <div>
          <div class="acct-name">Interactive Brokers</div>
          <div class="acct-meta">Cuenta ${esc(ibkr.account)} · ${fromStatements ? `${sts.length} ${sts.length === 1 ? 'informe' : 'informes'} · ` : 'extracto '}${isoLabel(ibkr.period_start)} – ${isoLabel(ibkr.period_end)}</div>
        </div>
      </div>`;
    if (!fromStatements){
      c.innerHTML = head + `
      <div class="acct-body">
        <div class="kv-grid">
          <div><div class="kv-label">Valor de la cuenta</div><div class="kv-value">${eur(ibkr.nav_final)}</div></div>
          <div><div class="kv-label">TWR del extracto (IBKR)</div><div class="kv-value ${sg(ibkr.twr_pct)}">${pct(ibkr.twr_pct,2)}</div></div>
          <div><div class="kv-label">Aportaciones netas</div><div class="kv-value">${eur(ibkr.contributions)}</div></div>
          <div><div class="kv-label">Resultado del periodo</div><div class="kv-value ${sg(ibkr.mtm_pl)}">${eur(ibkr.mtm_pl, {forceSign:true})}</div></div>
          <div><div class="kv-label">Acciones: coste → valor</div><div class="kv-value"><span class="nowrap">${eur(ibkr.stocks_cost)}</span> → <span class="nowrap">${eur(ibkr.stocks_value)}</span></div></div>
          <div><div class="kv-label">Plusvalía no realizada</div><div class="kv-value ${sg(ibkr.stocks_pl)}">${eur(ibkr.stocks_pl,{forceSign:true})}</div></div>
          <div><div class="kv-label">Dividendos netos</div><div class="kv-value pos">${eur(ibkr.div_net)}</div></div>
          <div><div class="kv-label">Comisiones</div><div class="kv-value neg">${eur(ibkr.fees)}</div></div>
          <div><div class="kv-label">Efectivo en cuenta</div><div class="kv-value">${eur(ibkr.cash_final)}</div></div>
          <div><div class="kv-label">Dividendo devengado pendiente</div><div class="kv-value">${eur(ibkr.accrued_div)}</div></div>
        </div>
        <p class="footnote">Cifras tal y como las calcula Interactive Brokers en su propio extracto de actividad; ya vienen convertidas a euros. Efectivo: ${eur(ibkr.cash_eur)} en EUR + ${num(ibkr.cash_usd,2)} USD. Importa los informes de actividad en CSV con «Importar extractos» para ponerlas al día.</p>
      </div>`;
      return;
    }
    const cash = Object.keys(ibkr.cash_by_cur || {}).filter(k=>Math.abs(ibkr.cash_by_cur[k]) >= 0.005).map(k=>`${nf2.format(ibkr.cash_by_cur[k])} ${k}`).join(' + ') || '0 EUR';
    const twr = sts.filter(x=>x.twr_pct != null).map(x=>`${pct(x.twr_pct,2)} (${isoLabel(x.start)} – ${isoLabel(x.end)})`).join(', ');
    const actions = (ibkr.corporate_actions || []).map(a=>`${esc(a.desc.replace(/^[^)]*\)\s*/, '').replace(/\s*\(.*$/, ''))} de ${esc((a.desc.match(/^([^(]+)\(/) || [,''])[1])} el ${isoLabel(a.date)}`).join('; ');
    c.innerHTML = head + `
      <div class="acct-body">
        <div class="kv-grid">
          <div><div class="kv-label">Valor de la cuenta</div><div class="kv-value">${eur(ibkr.nav_final)}</div></div>
          <div><div class="kv-label">Rentabilidad anualizada (TIR)</div><div class="kv-value ${sg(ibkr.xirr_pct)}">${ibkr.xirr_pct != null ? pct(ibkr.xirr_pct,2) : '—'}</div></div>
          <div><div class="kv-label">Aportaciones netas</div><div class="kv-value">${eur(ibkr.contributions)}</div></div>
          <div><div class="kv-label">Resultado total (histórico)</div><div class="kv-value ${sg(ibkr.result)}">${eur(ibkr.result, {forceSign:true})}</div></div>
          <div><div class="kv-label">Acciones: coste → valor</div><div class="kv-value"><span class="nowrap">${eur(ibkr.stocks_cost)}</span> → <span class="nowrap">${eur(ibkr.stocks_value)}</span></div></div>
          <div><div class="kv-label">Plusvalía no realizada</div><div class="kv-value ${sg(ibkr.stocks_pl)}">${eur(ibkr.stocks_pl,{forceSign:true})}</div></div>
          <div><div class="kv-label">Dividendos netos</div><div class="kv-value ${sg(ibkr.div_net)}">${eur(ibkr.div_net)}</div></div>
          <div><div class="kv-label">Comisiones</div><div class="kv-value ${sg(ibkr.fees)}">${eur(ibkr.fees)}</div></div>
          <div><div class="kv-label">P/L realizado histórico</div><div class="kv-value ${sg(ibkr.realized_pl)}">${eur(ibkr.realized_pl,{forceSign:true})}</div></div>
          <div><div class="kv-label">Efectivo en cuenta</div><div class="kv-value">${eur(ibkr.cash_final)}</div></div>
        </div>
        <p class="footnote"><b>Valor al ${isoLabel(ibkr.period_end)}</b>, fecha en que termina el último informe importado: posiciones, precios y efectivo (${esc(cash)}${Math.abs(ibkr.accrued_div) >= 0.005 ? `, más ${eur(ibkr.accrued_div)} de dividendo devengado` : ''}) son los de ese informe. Aportaciones, dividendos, comisiones y resultado realizado se suman operación a operación entre todos los informes, sin repetir lo que se solapa. El resultado total es el valor de la cuenta menos lo aportado, así que incluye también el efecto del tipo de cambio.</p>
        <p class="footnote" style="margin-top:8px;">La TIR la calcula la aplicación con el mismo método que la de DEGIRO, para que las dos sean comparables.${twr ? ` Rentabilidad ponderada por tiempo que da IBKR en cada informe: ${twr}.` : ''}${actions ? ` Operaciones corporativas: ${actions}.` : ''}</p>
      </div>`;
    if (ACTIVE_COUNT >= 3){
      const body = c.querySelector('.acct-body');
      const notes = Array.from(body.querySelectorAll('.footnote'));
      if (notes.length){
        const det = el('details', 'acct-details', '<summary>Notas de cálculo</summary>');
        notes.forEach(n => det.appendChild(n));
        body.appendChild(det);
      }
    }
  })();

  (function(){
    const c = document.getElementById('degiro-card');
    const footnotes = `<p class="footnote"><b>Valor y rentabilidad al ${DATA.live_meta.fetched_date_long || DATA.live_meta.fetched_date}:</b> el extracto de DEGIRO no trae cotizaciones, así que el valor de las ${degiro_open_positions.length} posiciones se ha calculado con precios de mercado ${DATA.live_meta.manual ? 'introducidos manualmente por ti' : 'consultados en Alpha Vantage'} (detalle en la tabla de posiciones y al pie de página) — a diferencia del resto de la página, que sale íntegramente de tus documentos. La TIR es la rentabilidad anualizada equivalente considerando cuándo se hizo cada aportación (método TIR/XIRR)${ibkr.xirr_pct != null && (ibkr.statements || []).length ? ', el mismo método que en la tarjeta de Interactive Brokers' : ', la misma idea que la rentabilidad ponderada de IBKR pero con metodología distinta, así que no son directamente comparables cifra a cifra'}. Se recalcula cada vez que actualizas los precios o registras un movimiento, tomando como fecha de valoración el día de la última actualización de precios.</p>
        <p class="footnote" style="margin-top:8px;"><b>Efectivo en DEGIRO:</b> ${eur(combined.degiro_cash_wallet)} según el último saldo del extracto y los movimientos registrados después. ${combined.degiro_cash_wallet < -0.005 ? `Es un saldo deudor: se ha comprado por encima del efectivo disponible y DEGIRO cobra intereses por él (los ${eur(combined.degiro_interest)} de «Interés cuenta de efectivo»). El valor total de la cartera ya lo descuenta.` : 'El valor total de la cartera lo incluye.'}</p>`;
    c.innerHTML = `
      <div class="acct-head">
        <span class="acct-swatch" style="background:var(--degiro)"></span>
        <div>
          <div class="acct-name">DEGIRO</div>
          <div class="acct-meta">flatex Bank · historial ${isoLabel(combined.degiro_date_min)} – ${isoLabel(combined.degiro_date_max)}${combined.degiro_movements_count ? ` · ${num(combined.degiro_movements_count,0)} movimientos` : ''}</div>
        </div>
      </div>
      <div class="acct-body">
        <div class="kv-grid">
          <div><div class="kv-label">Valor de las posiciones <span class="approx-flag">hoy</span></div><div class="kv-value">${eur(combined.degiro_value_total)}</div></div>
          <div><div class="kv-label">Rentabilidad anualizada (TIR)</div><div class="kv-value ${sg(combined.degiro_xirr_pct)}">${pct(combined.degiro_xirr_pct,2)}</div></div>
          <div><div class="kv-label">Aportaciones netas</div><div class="kv-value">${eur(combined.degiro_contributions)}</div></div>
          <div><div class="kv-label">Resultado total (histórico)</div><div class="kv-value ${sg(combined.degiro_total_return)}">${eur(combined.degiro_total_return,{forceSign:true})}</div></div>
          <div><div class="kv-label">Posiciones: coste → valor</div><div class="kv-value"><span class="nowrap">${eur(combined.degiro_open_cost_total)}</span> → <span class="nowrap">${eur(combined.degiro_value_total)}</span></div></div>
          <div><div class="kv-label">Plusvalía no realizada</div><div class="kv-value ${sg(combined.degiro_unrealized_pl)}">${eur(combined.degiro_unrealized_pl,{forceSign:true})} <span class="approx-flag">(${pct(combined.degiro_unrealized_pct,1)})</span></div></div>
          <div><div class="kv-label">Dividendos netos</div><div class="kv-value ${sg(combined.degiro_div_net)}">${eur(combined.degiro_div_net)}${dividends.some(d=>d.account==='DEGIRO' && d.approx) ? ' <span class="approx-flag">≈</span>' : ''}</div></div>
          <div><div class="kv-label">Comisiones y costes</div><div class="kv-value neg">${eur(combined.degiro_fees)}</div></div>
          <div><div class="kv-label">P/L realizado histórico</div><div class="kv-value ${sg(combined.degiro_realized_total)}">${eur(combined.degiro_realized_total,{forceSign:true})}</div></div>
          <div><div class="kv-label">Interés cuenta de efectivo</div><div class="kv-value ${sg(combined.degiro_interest)}">${eur(combined.degiro_interest)}</div></div>
        </div>
        ${ACTIVE_COUNT >= 3 ? `<details class="acct-details"><summary>Notas de cálculo y efectivo</summary>${footnotes}</details>` : footnotes}
      </div>`;
  })();

  // Tarjetas para cuentas adicionales (Trading 212, Trade Republic, MyInvestor, genéricos…)
  (function(){
    const grid = $('accounts-grid');
    if (!grid || !EXTRA_BROKERS.length) return;
    EXTRA_BROKERS.forEach(b=>{
      const st = brokerStyle(b.id || b.name);
      const card = el('div', 'acct-card');
      const noteHtml = `<p class="footnote">Reconstruido desde tus extractos CSV (${num(b.movements_count,0)} movimientos del ${isoLabel(b.date_min)} al ${isoLabel(b.date_max)}). Las ${b.positions_count} posiciones abiertas se valoran con los últimos precios de mercado guardados (${esc(DATA.live_meta.fetched_date || 'última operación')}); puedes actualizarlos en «Actualizar precios».${b.cashflows_inferred ? ' Al no incluir filas de transferencias bancarias, las aportaciones se estiman según el capital invertido en compras.' : ''}</p>`;
      card.innerHTML = `
        <div class="acct-head">
          <span class="acct-swatch" style="background:${st.color}"></span>
          <div>
            <div class="acct-name">${esc(b.name)}</div>
            <div class="acct-meta">Historial ${isoLabel(b.date_min)} – ${isoLabel(b.date_max)} · ${num(b.movements_count,0)} movimientos</div>
          </div>
        </div>
        <div class="acct-body">
          <div class="kv-grid">
            <div><div class="kv-label">Valor de la cuenta</div><div class="kv-value">${eur(b.nav_total)}</div></div>
            <div><div class="kv-label">Rentabilidad anualizada (TIR)</div><div class="kv-value ${sg(b.xirr_pct)}">${b.xirr_pct != null ? pct(b.xirr_pct,2) : '—'}</div></div>
            <div><div class="kv-label">Aportaciones netas</div><div class="kv-value">${eur(b.contributions)}</div></div>
            <div><div class="kv-label">Resultado total (histórico)</div><div class="kv-value ${sg(b.total_return)}">${eur(b.total_return,{forceSign:true})}</div></div>
            <div><div class="kv-label">Posiciones: coste → valor</div><div class="kv-value"><span class="nowrap">${eur(b.cost_total)}</span> → <span class="nowrap">${eur(b.value_total)}</span></div></div>
            <div><div class="kv-label">Plusvalía no realizada</div><div class="kv-value ${sg(b.unrealized_pl)}">${eur(b.unrealized_pl,{forceSign:true})} <span class="approx-flag">(${pct(b.unrealized_pct,1)})</span></div></div>
            <div><div class="kv-label">Dividendos netos</div><div class="kv-value ${sg(b.div_net)}">${eur(b.div_net)}</div></div>
            <div><div class="kv-label">Comisiones y costes</div><div class="kv-value ${sg(b.fees)}">${eur(b.fees)}</div></div>
            <div><div class="kv-label">P/L realizado histórico</div><div class="kv-value ${sg(b.realized_total)}">${eur(b.realized_total,{forceSign:true})}</div></div>
            <div><div class="kv-label">Efectivo estimado</div><div class="kv-value">${eur(b.implied_cash)}</div></div>
          </div>
          ${ACTIVE_COUNT >= 3 ? `<details class="acct-details"><summary>Notas de cálculo</summary>${noteHtml}</details>` : noteHtml}
        </div>`;
      grid.appendChild(card);
    });
  })();

  /* ================= TABLES ================= */

  // IBKR positions
  (function(){
    const t = document.getElementById('ibkr-positions-table');
    let thead = `<thead><tr>
      <th>Valor</th><th class="num">Cantidad</th><th class="num">Coste/ud.</th><th class="num">Coste total</th>
      <th class="num">Precio</th><th class="num">Valor</th><th class="num">Rent.</th><th class="num">P/L (EUR)</th>
    </tr></thead>`;
    let rows = ibkr.positions.map(p=>{
      const posCls = p.ret_pct>=0?'pos-val':'neg-val';
      return `<tr>
        <td><div class="row-name">${esc(p.sym)}</div><div class="row-sub">${esc(p.name)}</div></td>
        <td class="num">${num(p.qty, p.qty % 1 ? 4 : 0)}</td>
        <td class="num">${num(p.cost_u,2)} ${p.cur}</td>
        <td class="num">${num(p.cost_tot,2)} ${p.cur}</td>
        <td class="num">${num(p.price,2)} ${p.cur}</td>
        <td class="num">${num(p.value,2)} ${p.cur}</td>
        <td class="num ${posCls}">${pct(p.ret_pct,2)}</td>
        <td class="num ${posCls}">${eur(p.pl_eur,{forceSign:true})}</td>
      </tr>`;
    }).join('');
    t.innerHTML = thead + `<tbody>${rows}</tbody>`;
  })();

  // DEGIRO positions
  (function(){
    const t = document.getElementById('degiro-positions-table');
    let thead = `<thead><tr>
      <th>Valor</th><th class="num">Cantidad</th><th class="num">Coste total</th>
      <th class="num">Precio hoy</th><th class="num">Valor hoy</th><th class="num">Rent.</th><th class="num">P/L (EUR)</th>
    </tr></thead>`;
    let rows = degiro_open_positions.slice().sort((a,b)=>(b.live_value_eur||0)-(a.live_value_eur||0)).map(p=>{
      const hasLive = p.live_price_eur != null;
      const posCls = hasLive ? (p.live_pl_pct>=0?'pos-val':'neg-val') : '';
      return `<tr>
        <td><div class="row-name">${esc(p.name)}${tickerBadge(p.isin)}</div><div class="row-sub">${esc(p.isin)} · última operación registrada: ${fmtPriceNum(p.last_price)} ${esc(p.last_price_cur)} (${fmtDateEs(p.last_price_date)})</div></td>
        <td class="num">${fmtQty(p.qty)}</td>
        <td class="num">${eur(p.cost_total)}</td>
        <td class="num">${hasLive ? `${num(p.live_price,2)} ${esc(p.live_price_cur)}` : '—'}</td>
        <td class="num">${hasLive ? eur(p.live_value_eur) : '—'}</td>
        <td class="num ${posCls}">${hasLive ? pct(p.live_pl_pct,1) : '—'}</td>
        <td class="num ${posCls}">${hasLive ? eur(p.live_pl_eur,{forceSign:true}) : '—'}</td>
      </tr>`;
    }).join('');
    t.innerHTML = thead + `<tbody>${rows}</tbody>`;
  })();

  // Posiciones de cuentas adicionales + pestañas limpias cuando hay más de 2 brókers o cuentas adicionales
  (function(){
    const extraWrap = $('holdings-extra');
    const tabsWrap = $('holdings-tabs');
    const allWrap = $('holdings-all');
    if (!extraWrap) return;

    // 1. Pintar bloque por cada bróker adicional con posiciones abiertas
    EXTRA_BROKERS.forEach(b=>{
      const pos = (b.positions || []).slice().sort((a,x)=>(x.live_value_eur||0)-(a.live_value_eur||0));
      if (!pos.length) return;
      const st = brokerStyle(b.id || b.name);
      const block = el('div', 'holdings-extra-block');
      block.dataset.holdingsBroker = b.id;
      const rows = pos.map(p=>{
        const hasLive = p.live_price_eur != null;
        const posCls = hasLive ? (p.live_pl_pct>=0?'pos-val':'neg-val') : '';
        return `<tr>
          <td><div class="row-name">${esc(p.name)}${tickerBadge(p.isin, p.ticker)}</div><div class="row-sub">${esc(p.isin || p.ticker || '')}${p.last_price_date ? ` · última operación: ${fmtPriceNum(p.last_price)} ${esc(p.last_price_cur)} (${fmtDateEs(p.last_price_date)})` : ''}</div></td>
          <td class="num">${fmtQty(p.qty)}</td>
          <td class="num">${eur(p.cost_total)}</td>
          <td class="num">${hasLive ? `${num(p.live_price,2)} ${esc(p.live_price_cur)}` : '—'}</td>
          <td class="num">${hasLive ? eur(p.live_value_eur) : '—'}</td>
          <td class="num ${posCls}">${hasLive ? pct(p.live_pl_pct,1) : '—'}</td>
          <td class="num ${posCls}">${hasLive ? eur(p.live_pl_eur,{forceSign:true}) : '—'}</td>
        </tr>`;
      }).join('');
      block.innerHTML = `
        <h3 class="holdings-broker-title"><span class="chip ${st.chip}">${esc(b.name)}</span> — coste invertido frente a valor de hoy</h3>
        <div class="card">
          <div class="table-scroll">
            <table>
              <thead><tr><th>Valor</th><th class="num">Cantidad</th><th class="num">Coste total</th><th class="num">Precio hoy</th><th class="num">Valor hoy</th><th class="num">Rent.</th><th class="num">P/L (EUR)</th></tr></thead>
              <tbody>${rows}</tbody>
            </table>
          </div>
          <p class="footnote">Valorado a precios de mercado guardados (${esc(DATA.live_meta.fetched_date || 'última operación')}); actualiza sus cotizaciones desde «Actualizar precios».</p>
        </div>`;
      extraWrap.appendChild(block);
    });

    // 2. Si hay cuentas adicionales y >= 2 brókers con posiciones, activar pestañas de filtro limpias
    const brokerTabs = [];
    if (ibkr.positions.length) brokerTabs.push({ id:'ibkr', label:`IBKR (${ibkr.positions.length})` });
    if (degiro_open_positions.length) brokerTabs.push({ id:'degiro', label:`DEGIRO (${degiro_open_positions.length})` });
    EXTRA_BROKERS.forEach(b=>{ if ((b.positions || []).length) brokerTabs.push({ id:b.id, label:`${b.name} (${b.positions.length})` }); });

    if (EXTRA_BROKERS.length && brokerTabs.length >= 2 && tabsWrap && allWrap){
      const fxMap = (DATA.live_meta && DATA.live_meta.fx) || {};
      const allRows = [];
      const ibRaw = ibkr.positions.map(p=>{
        let v = p.value_eur;
        if (v == null){ const r = p.cur === 'EUR' ? 1 : fxMap[p.cur]; v = r ? p.value / r : 0; }
        return { p, v, exact: p.value_eur != null };
      });
      const ibSum = ibRaw.reduce((a,x)=>a + x.v, 0);
      const ibScale = (!ibRaw.every(x=>x.exact) && ibSum > 0 && ibkr.stocks_value > 0) ? (ibkr.stocks_value / ibSum) : 1;
      ibRaw.forEach(({ p, v })=>{
        const val = v * ibScale;
        const cost = p.cost_eur != null ? p.cost_eur : (val - (p.pl_eur || 0));
        allRows.push({ account:'IBKR', brokerId:'ibkr', name:p.name, isin:p.isin, sym:p.sym, sub:p.isin || p.sym, qty:p.qty, cost, price:`${num(p.price,2)} ${p.cur}`, val, pl:p.pl_eur || 0, plPct:p.ret_pct });
      });
      degiro_open_positions.forEach(p=>{
        allRows.push({ account:'DEGIRO', brokerId:'degiro', name:p.name, isin:p.isin, sym:'', sub:p.isin, qty:p.qty, cost:p.cost_total, price:`${num(p.live_price,2)} ${p.live_price_cur}`, val:p.live_value_eur || 0, pl:p.live_pl_eur || 0, plPct:p.live_pl_pct });
      });
      EXTRA_POSITIONS_ALL.forEach(p=>{
        allRows.push({ account:p.broker_name, brokerId:p.broker_id, name:p.name, isin:p.isin, sym:p.ticker, sub:p.isin || p.ticker || '', qty:p.qty, cost:p.cost_total, price:`${num(p.live_price,2)} ${p.live_price_cur}`, val:p.live_value_eur || 0, pl:p.live_pl_eur || 0, plPct:p.live_pl_pct });
      });
      allRows.sort((a,b)=>b.val - a.val);

      allWrap.innerHTML = `<div class="card"><div class="table-scroll"><table>
        <thead><tr><th>Cuenta</th><th>Valor</th><th class="num">Cantidad</th><th class="num">Coste (EUR)</th><th class="num">Precio</th><th class="num">Valor (EUR)</th><th class="num">Rent.</th><th class="num">P/L (EUR)</th></tr></thead>
        <tbody>${allRows.map(r=>{
          const st = brokerStyle(r.brokerId || r.account);
          const posCls = r.plPct >= 0 ? 'pos-val' : 'neg-val';
          return `<tr>
            <td><span class="chip ${st.chip}">${esc(r.account)}</span></td>
            <td><div class="row-name">${esc(r.name)}${tickerBadge(r.isin, r.sym)}</div><div class="row-sub mono">${esc(r.sub)}</div></td>
            <td class="num">${fmtQty(r.qty)}</td>
            <td class="num">${eur(r.cost)}</td>
            <td class="num">${esc(r.price)}</td>
            <td class="num">${eur(r.val)}</td>
            <td class="num ${posCls}">${pct(r.plPct,1)}</td>
            <td class="num ${posCls}">${eur(r.pl,{forceSign:true})}</td>
          </tr>`;
        }).join('')}</tbody></table></div>
        <p class="footnote">Vista consolidada de las ${allRows.length} posiciones abiertas en tus ${brokerTabs.length} brókers. Pulsa una pestaña arriba para ver el detalle y gráfico de cada bróker por separado.</p></div>`;

      const tabs = [{ id:'all', label:`Todas (${allRows.length})` }].concat(brokerTabs);
      let activeTab = 'all';
      tabsWrap.hidden = false;
      tabsWrap.innerHTML = `<div class="type-tabs" role="tablist" aria-label="Filtrar posiciones por bróker">${
        tabs.map(tb=>`<button type="button" role="tab" class="type-tab${tb.id === activeTab ? ' active' : ''}" data-htab="${esc(tb.id)}" aria-selected="${tb.id === activeTab}">${esc(tb.label)}</button>`).join('')
      }</div>`;

      function applyTab(tabId){
        activeTab = tabId;
        tabsWrap.querySelectorAll('[data-htab]').forEach(btn=>{
          const on = btn.dataset.htab === tabId;
          btn.classList.toggle('active', on);
          btn.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        allWrap.hidden = tabId !== 'all';
        const ibEl = $('holdings-ibkr'), degEl = $('holdings-degiro');
        if (ibEl) ibEl.hidden = !(tabId === 'ibkr' && HAS.ibkr);
        if (degEl) degEl.hidden = !(tabId === 'degiro' && HAS.degiro);
        extraWrap.querySelectorAll('[data-holdings-broker]').forEach(bEl=>{
          bEl.hidden = tabId !== bEl.dataset.holdingsBroker;
        });
      }
      tabsWrap.addEventListener('click', (ev)=>{
        const btn = ev.target.closest('[data-htab]');
        if (btn) applyTab(btn.dataset.htab);
      });
      applyTab('all');
    }
  })();

  // Dividends
  (function(){
    const t = document.getElementById('dividends-table');
    let thead = `<thead><tr>
      <th>Cuenta</th><th>Valor</th><th class="num">Bruto</th><th class="num">Retención</th><th class="num">Neto</th>
    </tr></thead>`;
    let rows = dividends.map(d=>{
      const net = d.gross_eur + d.tax_eur;
      const st = brokerStyle(d.broker_id || d.account);
      return `<tr>
        <td><span class="chip ${st.chip}">${esc(d.account)}</span></td>
        <td class="row-name">${esc(d.name)}</td>
        <td class="num">${d.approx?'≈ ':''}${eur(d.gross_eur)}</td>
        <td class="num neg-val">${d.approx?'≈ ':''}${eur(d.tax_eur)}</td>
        <td class="num pos-val">${d.approx?'≈ ':''}${eur(net)}</td>
      </tr>`;
    }).join('');
    t.innerHTML = thead + `<tbody>${rows}</tbody>`;
    const leg = $('dividends-legend');
    if (leg && EXTRA_BROKERS.length){
      const accs = Array.from(new Set(dividends.map(d=>d.account)));
      leg.innerHTML = accs.map(acc=>{
        const st = brokerStyle(acc);
        return `<span class="legend-item"><span class="legend-swatch" style="background:${st.color}"></span>${esc(acc)}</span>`;
      }).join('');
    }
  })();

  // Realized
  (function(){
    const t = document.getElementById('realized-table');
    const multiRealized = EXTRA_BROKERS.some(b=>(b.realized || []).length > 0);
    const titleEl = $('realized-title');
    if (titleEl && multiRealized) titleEl.textContent = 'Resultado realizado — posiciones cerradas';
    const sorted = ALL_REALIZED.slice().sort((a,b)=>b.pl - a.pl);
    let thead = multiRealized
      ? `<thead><tr><th>Cuenta</th><th>Valor</th><th class="num">Resultado realizado</th></tr></thead>`
      : `<thead><tr><th>Valor</th><th class="num">Resultado realizado</th></tr></thead>`;
    let rows = sorted.map(r=>{
      const cls = r.pl>=0?'pos-val':'neg-val';
      const st = brokerStyle(r.broker_id || r.account);
      return multiRealized
        ? `<tr><td><span class="chip ${st.chip}">${esc(r.account)}</span></td><td class="row-name">${esc(r.name)}</td><td class="num ${cls}">${eur(r.pl,{forceSign:true})}</td></tr>`
        : `<tr><td class="row-name">${esc(r.name)}</td><td class="num ${cls}">${eur(r.pl,{forceSign:true})}</td></tr>`;
    }).join('');
    t.innerHTML = thead + `<tbody>${rows}</tbody>`;
  })();

  /* ================= PRICE SOURCES FOOTNOTE ================= */
  (function(){
    const lm = DATA.live_meta || {};
    const dateLong = lm.fetched_date_long || lm.fetched_date || '';
    const isManual = !!lm.manual;
    const pricedPositions = degiro_open_positions.concat(EXTRA_POSITIONS_ALL);

    const el2 = document.getElementById('price-sources');
    if (el2){
      el2.innerHTML = isManual
        ? `Precios introducidos manualmente por ti el ${esc(dateLong)}.`
        : (pricedPositions.length
          ? pricedPositions.map(p=>`${esc(p.name)} — ${esc(p.live_src||'—')}`).join('; ') + '.'
          : 'Sin posiciones abiertas con cotización externa.');
    }
    const fxText = Object.keys(lm.fx || {}).filter(k=>k!=='EUR').map(k=>`${new Intl.NumberFormat('es-ES',{minimumFractionDigits:2, maximumFractionDigits:4}).format(lm.fx[k])} ${k}`).join(' · ');
    const headingEl = document.getElementById('price-sources-heading');
    if (headingEl){
      const scopeLabel = HAS.degiro && EXTRA_POSITIONS_ALL.length
        ? 'DEGIRO y cuentas adicionales'
        : (HAS.degiro ? 'DEGIRO' : (EXTRA_POSITIONS_ALL.length ? 'cuentas adicionales' : 'mercado'));
      headingEl.textContent = `${isManual ? `Precios (${scopeLabel}) introducidos a mano` : `Fuentes de precios de mercado (${scopeLabel})`}${dateLong ? ` — ${dateLong}` : ''}`;
    }
    const fxNoteEl = document.getElementById('fx-note');
    if (fxNoteEl){
      if (fxText){
        fxNoteEl.hidden = false;
        fxNoteEl.textContent = `Tipos de cambio usados para pasar estos precios a euros (${dateLong}): 1 EUR = ${fxText}.`;
      } else {
        fxNoteEl.hidden = true;
      }
    }
    const closingEl = document.getElementById('footer-closing-note');
    if (closingEl){
      const dataParts = [];
      if (HAS.degiro && combined.degiro_date_max) dataParts.push(`Movimientos de DEGIRO registrados hasta el ${isoLabel(combined.degiro_date_max)}`);
      if (HAS.ibkr && ibkr.period_end) dataParts.push(`extracto de IBKR hasta el ${isoLabel(ibkr.period_end)}`);
      if (EXTRA_BROKERS.length){
        const extraMax = EXTRA_BROKERS.map(b=>b.date_max).filter(Boolean).sort().pop();
        dataParts.push(`${EXTRA_BROKERS.length === 1 ? EXTRA_BROKERS[0].name : `${EXTRA_BROKERS.length} cuentas adicionales`}${extraMax ? ` hasta el ${isoLabel(extraMax)}` : ''}`);
      }
      if (dateLong) dataParts.push(`precios de mercado del ${dateLong}`);
      const prefix = dataParts.length ? (dataParts.join('; ') + '. ') : '';
      closingEl.textContent = `${prefix}Los datos están en ${STATUS.dataFile} dentro de la carpeta de la aplicación: cada guardado deja una copia de seguridad y, si la carpeta es un repositorio git, un commit.`;
    }
    const tableNoteEl = document.getElementById('degiro-table-note');
    if (tableNoteEl){
      tableNoteEl.innerHTML = isManual
        ? `<b>El extracto de DEGIRO no incluye valoración de posiciones</b> — el coste sí es exacto (suma real de los flujos de caja en euros de cada compra, con comisiones), pero «Precio hoy» y «Valor hoy» son precios que introdujiste tú el ${dateLong} (ver «Precios de DEGIRO introducidos a mano» al pie de página), no datos de tu extracto. Por eso esta tabla mezcla dos procedencias: trátala como una foto de ese momento, no como parte del histórico documental del resto de la página.`
        : `<b>El extracto de DEGIRO no incluye valoración de posiciones</b> — el coste sí es exacto (suma real de los flujos de caja en euros de cada compra, con comisiones), pero «Precio hoy» y «Valor hoy» son cotizaciones de mercado consultadas el ${dateLong} en Alpha Vantage o introducidas a mano (ver «Fuentes de precios» al pie de página), no datos de tu extracto. Por eso esta tabla mezcla dos procedencias: trátala como una foto de ese momento, no como parte del histórico documental del resto de la página.`;
    }
  })();

  /* ================= CHARTS ================= */
  const NS = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs){
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }
  function cssVar(name){
    return getComputedStyle(document.body).getPropertyValue(name).trim();
  }

  /* ================= DISTRIBUCIÓN: rueda con el peso de cada valor ================= */
  // Una entrada por valor (ISIN), sumando las dos cuentas, todo en euros.
  function holdingsByIsin(){
    const fx = (DATA.live_meta && DATA.live_meta.fx) || {};
    const map = new Map();
    const add = (key, part) => {
      if (!map.has(key)){
        map.set(key, { key, isin: part.isin, name: part.name, cur: part.cur, value: 0, cost: 0, pl: 0, parts: [] });
      }
      const h = map.get(key);
      if (part.account === 'DEGIRO') h.name = part.name; // el nombre de DEGIRO es el más legible
      h.value += part.value; h.cost += part.cost; h.pl += part.pl;
      h.parts.push(part);
    };
    degiro_open_positions.forEach(p=>{
      add(p.isin, { account:'DEGIRO', isin:p.isin, name:p.name, qty:p.qty, price:p.live_price, cur:p.live_price_cur,
        value:p.live_value_eur || 0, cost:p.cost_total, pl:p.live_pl_eur || 0 });
    });
    // IBKR: valor en euros del propio informe; si no viene, con el tipo de cambio guardado y
    // ajustado para que la suma coincida con el valor de las acciones que da el informe.
    const ib = ibkr.positions.map(p=>{
      let value = p.value_eur;
      if (value == null){ const rate = p.cur === 'EUR' ? 1 : fx[p.cur]; value = rate ? p.value / rate : 0; }
      return { p, value };
    });
    const ibSum = ib.reduce((a,x)=>a + x.value, 0);
    const k = ibSum > 0 && ibkr.stocks_value > 0 && ib.some(x=>x.p.value_eur == null) ? ibkr.stocks_value / ibSum : 1;
    ib.forEach(({p, value})=>{
      const v = value * k;
      const pl = p.pl_eur || 0;
      add(p.isin || ('IBKR:' + p.sym), { account:'IBKR', isin:p.isin || p.sym, name:p.name, qty:p.qty, price:p.price, cur:p.cur,
        value:v, cost: p.cost_eur != null ? p.cost_eur : v - pl, pl });
    });
    EXTRA_POSITIONS_ALL.forEach(p=>{
      const kPos = p.isin || `${p.broker_id}:${p.ticker || p.name}`;
      add(kPos, { account:p.broker_name, isin:p.isin || p.ticker || '', name:p.name, qty:p.qty, price:p.live_price, cur:p.live_price_cur || p.last_price_cur,
        value:p.live_value_eur || 0, cost:p.cost_total, pl:p.live_pl_eur || 0 });
    });
    const list = Array.from(map.values()).filter(h=>h.value > 0).sort((a,b)=>b.value - a.value);
    const total = list.reduce((a,h)=>a + h.value, 0);
    list.forEach(h=>{ h.share = total ? h.value / total * 100 : 0; h.plPct = h.cost ? h.pl / h.cost * 100 : 0; });
    return { list, total };
  }

  (function(){
    const svgEl = document.getElementById('donut');
    const center = document.getElementById('donut-center');
    const listEl = document.getElementById('dist-list');
    if (!svgEl || !listEl) return;
    const { list, total } = holdingsByIsin();
    if (!list.length){
      document.getElementById('distribucion').querySelector('.dist-card').innerHTML = '<p class="footnote">No hay posiciones abiertas.</p>';
      return;
    }

    // Ocho colores fijos (paleta validada para daltonismo en claro y oscuro). Del noveno al
    // decimosexto valor se repiten esos colores con rayas, para que cada valor tenga su sector;
    // a partir del decimoséptimo se agrupan en «Otros», que sigue desglosado en la lista.
    const SOLID = 8, MAX = 16;
    const named = list.length > MAX + 1 ? list.slice(0, MAX) : list.slice(0, MAX + 1);
    const rest = list.slice(named.length);
    const slices = named.map((h,i)=>{
      const k = (i % SOLID) + 1, hatched = i >= SOLID;
      return { h, k, hatched, color: hatched ? `url(#hatch-${k})` : `var(--series-${k})`,
        swatch: hatched ? `repeating-linear-gradient(45deg, var(--series-${k}) 0 3px, var(--card-bg-raised) 3px 5px)` : `var(--series-${k})`,
        share:h.share, value:h.value };
    });
    if (list.length === MAX + 1) slices.pop();
    if (rest.length || list.length === MAX + 1){
      const others = list.slice(slices.length);
      const v = others.reduce((a,h)=>a + h.value, 0);
      slices.push({ other:others, color:'var(--series-other)', swatch:'var(--series-other)', share: v / total * 100, value: v });
    }
    list.forEach(h=>{ const s = slices.find(x=>x.h === h || (x.other && x.other.includes(h))); h.slice = s; });

    const nMulti = list.filter(h=>h.parts.length > 1);
    document.getElementById('note-distribution').textContent =
      `${list.length} valores · ${eur(total)} en posiciones`;
    document.getElementById('dist-footnote').innerHTML =
      `Peso de cada valor sobre el valor de todas las posiciones${MULTI ? ' de todas tus cuentas' : ''}, sin contar el efectivo. ` +
      (nMulti.length ? `${nMulti.map(h=>esc(h.name)).join(', ')} ${nMulti.length === 1 ? 'está' : 'están'} en varias cuentas y aparece${nMulti.length === 1 ? '' : 'n'} una sola vez, sumado. ` : '') +
      [HAS_MARKET_PRICED && DATA.live_meta.fetched_date ? `Precios de mercado del ${esc(DATA.live_meta.fetched_date)}` : '', HAS.ibkr ? `Interactive Brokers del ${isoLabel(ibkr.period_end)}` : ''].filter(Boolean).join('; ') + `. Pasa el ratón (o toca) por la rueda o por la lista para ver el detalle de cada valor.`;

    /* ---- geometría ---- */
    const C = 160, R = 150, r = 96;
    const pt = (rad, a) => [C + rad * Math.cos(a), C + rad * Math.sin(a)];
    function arcPath(a0, a1){
      if (a1 - a0 >= Math.PI * 2 - 1e-6){ // un solo valor: anillo completo en dos mitades
        const m = a0 + Math.PI;
        return arcPath(a0, m) + ' ' + arcPath(m, a1);
      }
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const [x0,y0] = pt(R,a0), [x1,y1] = pt(R,a1), [x2,y2] = pt(r,a1), [x3,y3] = pt(r,a0);
      return `M${x0.toFixed(2)},${y0.toFixed(2)} A${R},${R} 0 ${large} 1 ${x1.toFixed(2)},${y1.toFixed(2)} L${x2.toFixed(2)},${y2.toFixed(2)} A${r},${r} 0 ${large} 0 ${x3.toFixed(2)},${y3.toFixed(2)} Z`;
    }
    svgEl.innerHTML = '';
    svgEl.setAttribute('aria-label', 'Distribución de la cartera: ' + list.map(h=>`${h.name} ${nf2.format(h.share)} %`).join(', '));
    const defs = svg('defs', {});
    for (let k = 1; k <= SOLID; k++){
      const pat = svg('pattern', { id:`hatch-${k}`, patternUnits:'userSpaceOnUse', width:6, height:6, patternTransform:'rotate(45)' });
      pat.appendChild(svg('rect', { width:6, height:6, style:`fill:var(--series-${k})` }));
      pat.appendChild(svg('rect', { width:2.2, height:6, style:'fill:var(--card-bg-raised)' }));
      defs.appendChild(pat);
    }
    svgEl.appendChild(defs);
    const gSlices = svg('g', {});
    const gLabels = svg('g', { 'pointer-events':'none' });
    svgEl.appendChild(gSlices); svgEl.appendChild(gLabels);
    let a = -Math.PI / 2;
    slices.forEach((s)=>{
      const span = s.value / total * Math.PI * 2;
      s.a0 = a; s.a1 = a + span; s.mid = a + span / 2; a += span;
      s.path = svg('path', { d: arcPath(s.a0, s.a1), class:'donut-slice', style:`fill:${s.color}` });
      gSlices.appendChild(s.path);
      if (s.share >= 4.5 && !s.hatched && !s.other){
        const [lx, ly] = pt((R + r) / 2, s.mid);
        const t = svg('text', { x:lx.toFixed(1), y:ly.toFixed(1), class:'donut-pct', 'text-anchor':'middle', 'dominant-baseline':'central' });
        t.textContent = nf0.format(Math.round(s.share)) + ' %';
        s.label = t; gLabels.appendChild(t);
      }
    });
    // El texto de cada porcentaje, oscuro o blanco según el color real del sector (cambia en modo oscuro).
    function paintLabels(){
      slices.forEach(s=>{
        if (!s.label) return;
        const rgb = getComputedStyle(s.path).fill.match(/\d+(\.\d+)?/g);
        if (!rgb) return;
        const lin = rgb.slice(0,3).map(Number).map(v=>{ v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
        const L = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
        s.label.setAttribute('class', 'donut-pct ' + (L > 0.3 ? 'on-light' : 'on-dark'));
      });
    }
    paintLabels();
    themeListeners.push(paintLabels);

    /* ---- lista (hace de leyenda y de tabla) ---- */
    listEl.innerHTML = list.map((h,i)=>{
      const accounts = h.parts.map(p=>p.account).join(' + ');
      const qtyTxt = h.parts.length > 1
        ? h.parts.map(p=>`${num(p.qty, p.qty % 1 ? 4 : 0)} en ${p.account}`).join(' · ')
        : `${num(h.parts[0].qty, h.parts[0].qty % 1 ? 4 : 0)} títulos`;
      return `<li class="dist-row" tabindex="0" data-i="${i}">
        <span class="dist-swatch" style="background:${h.slice.swatch}"></span>
        <span class="dist-name"><span class="dist-title">${esc(h.name)}${tickerBadge(h.isin)}</span><span class="row-sub">${esc(accounts)} · ${qtyTxt}</span></span>
        <span class="dist-value">${eur(h.value)}</span>
        <span class="dist-share">${nf2.format(h.share)} %</span>
      </li>`;
    }).join('');
    const rows = Array.from(listEl.children);

    /* ---- centro y resaltado ---- */
    function centerDefault(){
      center.innerHTML = `<span class="dc-label">Valor de las posiciones</span><span class="dc-value">${eurShort(total)}</span><span class="dc-sub">${list.length} valores</span>`;
    }
    function centerFor(s){
      if (s.other){
        center.innerHTML = `<span class="dc-label">Otros ${s.other.length} valores</span><span class="dc-value">${nf2.format(s.share)} %</span><span class="dc-sub">${eurShort(s.value)}</span>`;
      } else {
        center.innerHTML = `<span class="dc-label">${esc(s.h.name)}</span><span class="dc-value">${nf2.format(s.share)} %</span><span class="dc-sub">${eurShort(s.value)}</span>`;
      }
    }
    function highlight(s, rowHolding){
      slices.forEach(x=>{
        const on = x === s;
        x.path.classList.toggle('is-dim', !!s && !on);
        x.path.classList.toggle('is-on', !!s && on);
        const off = on ? 7 : 0;
        x.path.setAttribute('transform', off ? `translate(${(Math.cos(x.mid) * off).toFixed(2)},${(Math.sin(x.mid) * off).toFixed(2)})` : '');
        if (x.label) x.label.setAttribute('transform', x.path.getAttribute('transform') || '');
      });
      rows.forEach((row,i)=>{
        const h = list[i];
        row.classList.toggle('is-on', !!s && (rowHolding ? h === rowHolding : h.slice === s));
      });
      if (s) centerFor(rowHolding ? { h: rowHolding, share: rowHolding.share, value: rowHolding.value } : s); else centerDefault();
    }

    function detailHtml(h){
      const lines = [`<b>${esc(h.name)}</b>`, `${nf2.format(h.share)} % de la cartera · ${eur(h.value)}`];
      h.parts.forEach(p=>{
        const pre = h.parts.length > 1 ? `${p.account}: ` : '';
        lines.push(`${pre}${num(p.qty, p.qty % 1 ? 4 : 0)} títulos a ${new Intl.NumberFormat('es-ES',{minimumFractionDigits:2, maximumFractionDigits:4}).format(p.price)} ${esc(p.cur)}${h.parts.length > 1 ? ` · ${eur(p.value)}` : ''}`);
      });
      lines.push(`Coste ${eur(h.cost)} · plusvalía ${eur(h.pl,{forceSign:true})} (${pct(h.plPct,1)})`);
      lines.push(`<span class="tt-sub">${esc(h.isin)}${h.parts.length === 1 ? ' · ' + h.parts[0].account : ''}</span>`);
      return lines.join('<br>');
    }
    function otherHtml(s){
      return [`<b>Otros ${s.other.length} valores</b>`, `${nf2.format(s.share)} % de la cartera · ${eur(s.value)}`]
        .concat(s.other.map(h=>`${esc(h.name)}: ${nf2.format(h.share)} %`)).join('<br>');
    }

    slices.forEach(s=>{
      s.path.addEventListener('mousemove', (ev)=>{
        highlight(s);
        showTooltip(ev.clientX, ev.clientY, s.other ? otherHtml(s) : detailHtml(s.h));
      });
      s.path.addEventListener('mouseleave', ()=>{ highlight(null); hideTooltip(); });
      // En pantallas táctiles no hay «ratón encima»: un toque muestra el detalle.
      s.path.addEventListener('click', (ev)=>{
        ev.stopPropagation();
        highlight(s);
        showTooltip(ev.clientX, ev.clientY, s.other ? otherHtml(s) : detailHtml(s.h));
      });
    });
    document.addEventListener('click', (ev)=>{ if (!svgEl.contains(ev.target)){ hideTooltip(); if (!listEl.contains(ev.target)) highlight(null); } });
    rows.forEach((row,i)=>{
      const h = list[i];
      const on = ()=>highlight(h.slice, h);
      row.addEventListener('mouseenter', on);
      row.addEventListener('focus', on);
      row.addEventListener('mouseleave', ()=>highlight(null));
      row.addEventListener('blur', ()=>highlight(null));
      row.title = '';
    });
    centerDefault();

    /* ---- exposición por divisa + sensibilidad -10% FX ---- */
    const distSection = document.getElementById('distribucion');
    const distFoot = document.getElementById('dist-footnote');
    let fxExposure = combined.metrics && Array.isArray(combined.metrics.currency_exposure) && combined.metrics.currency_exposure.length
      ? combined.metrics.currency_exposure
      : null;
    if (!fxExposure && list.length){
      const byCur = new Map();
      list.forEach(h=>{
        h.parts.forEach(p=>{
          const cur = String(p.cur || 'EUR').toUpperCase();
          byCur.set(cur, (byCur.get(cur) || 0) + (p.value || 0));
        });
      });
      const sumEur = Array.from(byCur.values()).reduce((a,b)=>a+b, 0);
      if (sumEur > 0){
        fxExposure = Array.from(byCur.entries()).map(([cur, value_eur])=>({
          cur,
          value_eur: Math.round(value_eur * 100) / 100,
          weight_pct: Math.round((value_eur / sumEur) * 10000) / 100,
          drop10_eur: cur === 'EUR' ? 0 : Math.round(-value_eur * 0.1 * 100) / 100,
        })).sort((a,b)=>b.value_eur - a.value_eur);
      }
    }
    if (distSection && fxExposure && fxExposure.length){
      const existing = document.getElementById('fx-exposure');
      if (existing) existing.remove();
      const fxCard = el('div', 'card fx-exposure-card');
      fxCard.id = 'fx-exposure';
      const hasForeign = fxExposure.some(x=>x.cur !== 'EUR' && x.value_eur > 0);
      const itemsHtml = fxExposure.map(x=>{
        const riskHtml = x.cur === 'EUR'
          ? '<span class="fx-exposure-risk muted">Moneda base (sin riesgo FX)</span>'
          : `<span class="fx-exposure-risk">si ${esc(x.cur)} cae 10 % ≈ <b>${eur(x.drop10_eur)}</b></span>`;
        return `<div class="fx-exposure-item">
          <div class="fx-exposure-top">
            <span class="fx-exposure-cur">${esc(x.cur)}</span>
            <span class="fx-exposure-pct">${nf2.format(x.weight_pct)} %</span>
          </div>
          <div class="fx-exposure-val">${eur(x.value_eur)}</div>
          ${riskHtml}
        </div>`;
      }).join('');
      fxCard.innerHTML = `
        <div class="fx-exposure-head">
          <span class="fx-exposure-title">Exposición por divisa</span>
          <span class="row-sub">${hasForeign ? 'Peso en cartera y sensibilidad ante una caída del 10 % frente al euro' : 'Toda la cartera cotiza en euros'}</span>
        </div>
        <div class="fx-exposure-grid">${itemsHtml}</div>`;
      if (distFoot) distSection.insertBefore(fxCard, distFoot);
      else distSection.appendChild(fxCard);
    }
  })();

  /* ================= EVOLUCIÓN FRENTE A LOS ÍNDICES ================= */
  (function(){
    const body = document.getElementById('bench-body');
    if (!body) return;
    const B = PAYLOAD.benchmark;
    const BENCHES = CONFIG.benchmarks || [];
    const names = BENCHES.map(b=>b.name).join(' y ') || 'los índices';
    // Colores que no se confunden con el de tu cartera (verde): violeta, ámbar, azul, rosa.
    const SERIES_COLORS = ['var(--series-7)', 'var(--series-4)', 'var(--series-1)', 'var(--series-5)'];
    // Tramos: la misma gráfica, con zoom a ese periodo.
    const RANGES = [
      { id:'1D', short:'1 D', long:'Último día', days:1 },
      { id:'1S', short:'1 S', long:'Última semana', days:7 },
      { id:'1M', short:'1 M', long:'Último mes', months:1 },
      { id:'3M', short:'3 M', long:'Últimos 3 meses', months:3 },
      { id:'6M', short:'6 M', long:'Últimos 6 meses', months:6 },
      { id:'YTD', short:'YTD', long:'Año en curso (desde 1 ene)', ytd:true },
      { id:'1A', short:'1 A', long:'Último año', months:12 },
      { id:'3A', short:'3 A', long:'Últimos 3 años', months:36 },
      { id:'TOTAL', short:'Total', long:'Desde la primera aportación' },
    ];
    const STORE_KEY = 'cartera:bench-range';
    const MODE_KEY = 'cartera:bench-mode';
    let current = 'TOTAL';
    let mode = 'VALUE';
    try { const v = localStorage.getItem(STORE_KEY); if (RANGES.some(r=>r.id === v)) current = v; } catch (e) { /* sin preferencia guardada */ }
    try { const m = localStorage.getItem(MODE_KEY); if (m === 'VALUE' || m === 'GAIN') mode = m; } catch (e) { /* sin preferencia guardada */ }

    function refreshButton(label){
      return `<button type="button" class="btn-secondary" id="bench-refresh">${label}</button>`;
    }
    function syncHistoryButton(){
      return `<button type="button" class="btn-secondary" id="bench-history-sync" title="Descarga cierres diarios de tus valores (Yahoo Finance) y tipos de cambio BCE (Frankfurter) de forma incremental, sin clave API">↻ Histórico Yahoo/BCE</button>`;
    }
    function wireRefresh(){
      const btn = document.getElementById('bench-refresh');
      if (btn){
        btn.addEventListener('click', async ()=>{
          const st = document.getElementById('bench-status');
          btn.disabled = true; st.style.color = ''; st.textContent = 'Descargando el histórico de los índices…';
          try {
            const r = await api('POST', '/api/indices/refresh', {});
            reloadWithToast(r.saved);
          } catch (err){
            st.textContent = err.message; st.style.color = 'var(--critical)'; btn.disabled = false;
          }
        });
      }
      const hbtn = document.getElementById('bench-history-sync');
      if (hbtn){
        hbtn.addEventListener('click', async ()=>{
          const st = document.getElementById('bench-status');
          hbtn.disabled = true;
          if (st){ st.style.color = ''; st.textContent = 'Sincronizando histórico diario (Yahoo/BCE)…'; }
          try {
            const r = await api('POST', '/api/market-history/sync', {});
            const nFetched = Array.isArray(r.fetchedSymbols) ? r.fetchedSymbols.length : 0;
            const nSkipped = Array.isArray(r.skippedSymbols) ? r.skippedSymbols.length : 0;
            const parts = [];
            if (nFetched) parts.push(`${nFetched} ${nFetched === 1 ? 'valor actualizado' : 'valores actualizados'}`);
            if (nSkipped) parts.push(`${nSkipped} al día`);
            if (r.fxFetched) parts.push('FX BCE');
            if (r.ttwrorYtd != null && isFinite(r.ttwrorYtd)) parts.push(`TTWROR YTD ${pct(r.ttwrorYtd, 2)}`);
            if (Array.isArray(r.errors) && r.errors.length) parts.push(`${r.errors.length} aviso${r.errors.length === 1 ? '' : 's'}`);
            const summary = `Histórico Yahoo/BCE sincronizado${parts.length ? ' (' + parts.join(' · ') + ')' : ''}`;
            reloadWithToast({ summary });
          } catch (err){
            if (st){ st.textContent = err.message; st.style.color = 'var(--critical)'; }
            hbtn.disabled = false;
          }
        });
      }
    }

    if (!B || B.error){
      body.innerHTML = `<div class="card bench-empty">
        <p>${B && B.error ? esc(B.error) : `Para comparar tu cartera con ${esc(names)} hace falta descargar una vez su histórico desde Yahoo Finance y el BCE (gratis y sin clave). Se guarda en tu carpeta y después funciona sin conexión.`}</p>
        <div class="bench-actions">
          ${(STATUS.hasYahoo || STATUS.hasApiKey) ? refreshButton('↻ Descargar datos de los índices') : '<span class="row-sub">Configura tu clave de Alpha Vantage en «Actualizar precios» para los índices.</span>'}
          ${syncHistoryButton()}
          <span class="modal-status" id="bench-status"></span>
        </div>
      </div>`;
      wireRefresh();
      return;
    }

    const P = B.portfolio;
    const hasDailyLine = Array.isArray(P.daily) && P.daily.length >= 2;
    const colorOf = (i)=>SERIES_COLORS[i % SERIES_COLORS.length];
    /* ---- tabla de comparación (siempre desde el principio) ---- */
    const round2c = (n)=>Math.round(n * 100) / 100;
    const rowFor = (label, swatch, v, gain, gainPct, ttw, x, diff, strong, ttwTitle) => `<tr${strong ? ' class="bench-me"' : ''}>
        <td><span class="bench-swatch" style="${swatch}"></span>${label}</td>
        <td class="num">${eur(v)}</td>
        <td class="num ${sg(gain)}">${eur(gain,{forceSign:true})}</td>
        <td class="num ${sg(gainPct)}">${gainPct == null ? '—' : pct(gainPct,1)}</td>
        <td class="num ${sg(ttw)}"${ttwTitle ? ` title="${esc(ttwTitle)}"` : ''}>${ttw == null ? '—' : pct(ttw,2)}</td>
        <td class="num ${sg(x)}">${x == null ? '—' : pct(x,1)}</td>
        <td class="num">${diff == null ? '<span class="row-sub">—</span>' : `<span class="${sg(diff)}">${eur(diff,{forceSign:true})}</span>`}</td>
      </tr>`;
    const meTtwTitle = P.ttwror_ytd_pct == null && P.ytd_reason === 'sin_valoracion_enero'
      ? `Requiere valoración al 1 ene ${String(P.date || '').slice(0, 4)} para calcular el TTWROR YTD exacto`
      : '';
    const meRow = rowFor('<b>Tu cartera</b>', 'background:var(--brand); border-radius:50%;', P.value, P.gain, P.gainPct, P.ttwror_ytd_pct, P.xirr, null, true, meTtwTitle);
    const bRows = B.series.map((s,i)=>rowFor(`${esc(s.name)} <span class="row-sub">(${esc(s.symbol)})</span>`, `background:${colorOf(i)}`,
      s.final, s.gain, s.gainPct, s.ttwror_ytd_pct, s.xirr, round2c(P.value - s.final), false)).join('');
    const verdict = B.series.map(s=>{
      const d = P.value - s.final;
      return Math.abs(d) < 0.5 ? `igual que ${esc(s.name)}` : `<b class="${sg(d)}">${eur(Math.abs(d))} ${d > 0 ? 'por delante' : 'por detrás'}</b> de ${esc(s.name)}`;
    });
    const verdictTxt = verdict.length > 1 ? verdict.slice(0, -1).join(', ') + ' y ' + verdict[verdict.length - 1] : verdict[0];

    body.innerHTML = `
      <div class="card bench-card">
        <p class="bench-verdict">Con las mismas aportaciones (${eur(P.contributed)} netos desde el ${isoLabel(B.start)}), tu cartera va ${verdictTxt}.</p>
        <div class="table-scroll"><table class="bench-table">
          <thead><tr><th></th><th class="num">Valor</th><th class="num">Ganancia</th><th class="num">Sobre lo aportado</th><th class="num" title="Rentabilidad acumulada ponderada por tiempo en EUR desde ${B.ytdStart ? esc(isoLabel(B.ytdStart)) : 'inicio de año'}">TTWROR YTD</th><th class="num">TIR anual</th><th class="num">Tu cartera frente al índice</th></tr></thead>
          <tbody>${meRow}${bRows}</tbody>
        </table></div>
      </div>
      <div class="chart-card" style="margin-top:14px;">
        <div class="bench-toolbar">
          <div class="bench-controls">
            <div class="type-tabs bench-tabs" role="group" aria-label="Periodo de la gráfica">
              ${RANGES.map(r=>`<button type="button" class="type-tab" data-range="${r.id}" title="${esc(r.long)}" aria-pressed="false">${r.short}</button>`).join('')}
            </div>
            <div class="type-tabs bench-mode-tabs" role="group" aria-label="Vista de la gráfica">
              <button type="button" class="type-tab" data-mode="VALUE" title="Valor acumulado en euros frente a los índices" aria-pressed="false">Valor (€)</button>
              <button type="button" class="type-tab" data-mode="GAIN" title="Ganancia desde el inicio del periodo sin contar lo aportado" aria-pressed="false">Ganancia (€)</button>
            </div>
          </div>
          <div class="chart-legend">
            <span class="legend-item">${hasDailyLine ? '<span class="legend-line" style="background:var(--brand)"></span>' : '<span class="legend-swatch" style="background:var(--brand); border-radius:50%; width:9px; height:9px;"></span>'}Tu cartera</span>
            ${B.series.map((s,i)=>`<span class="legend-item"><span class="legend-line" style="background:${colorOf(i)}"></span>${esc(s.name)}</span>`).join('')}
            <span class="legend-item legend-contrib"><span class="legend-line dashed"></span>Aportaciones netas</span>
          </div>
        </div>
        <p class="bench-range" id="bench-range"></p>
        <div class="chart-wrap" id="bench-chart"></div>
      </div>
      <div class="bench-foot">
        <span class="row-sub">Índices hasta el ${isoLabel(B.asOf)}${B.fetched ? ` · descargados el ${isoLabel(B.fetched)}` : ''}${PAYLOAD.market_history && PAYLOAD.market_history.updatedAt ? ` · histórico Yahoo/BCE: ${isoLabel(String(PAYLOAD.market_history.updatedAt).slice(0, 10))}` : ''}</span>
        <div class="bench-foot-actions">
          ${syncHistoryButton()}
          ${(STATUS.hasYahoo || STATUS.hasApiKey) ? refreshButton('↻ Actualizar índices') : ''}
          <span class="modal-status" id="bench-status"></span>
        </div>
      </div>
      <p class="footnote">Cada línea de índice es lo que valdría tu dinero si cada aportación (y cada retirada) se hubiera hecho ese mismo día en un fondo que replica el índice: ${B.series.map(s=>`${esc(s.symbol)} para el ${esc(s.name)}`).join(' y ')}, con los dividendos reinvertidos y pasado a euros con el tipo de cambio de cada día. No incluye comisiones ni impuestos. La TIR tiene en cuenta cuándo entró cada euro, así que es la cifra más justa para comparar. <b>Tu cartera</b> guarda un punto verde cada día que actualizas (y muestra la curva diaria si hay histórico descargado); el de hoy usa ${[HAS.degiro ? `los precios de DEGIRO del ${esc(DATA.live_meta.fetched_date)}` : '', HAS.ibkr ? `el último informe de IBKR (${isoLabel(ibkr.period_end)})` : ''].filter(Boolean).join(' y ')}. En vista <b>Valor (€)</b> haces zoom al periodo manteniendo tus puntos guardados frente a los índices; en <b>Ganancia (€)</b> todas las líneas parten de 0 € para comparar lo ganado en el periodo sin contar aportaciones. Para 1 D o 1 S hacen falta los cierres diarios de los índices, que llegan con «Actualizar precios» y «Actualizar índices».</p>`;
    wireRefresh();

    body.querySelectorAll('[data-range]').forEach(btn=>btn.addEventListener('click', ()=>{
      current = btn.dataset.range;
      try { localStorage.setItem(STORE_KEY, current); } catch (e) { /* da igual */ }
      draw();
    }));
    body.querySelectorAll('[data-mode]').forEach(btn=>btn.addEventListener('click', ()=>{
      mode = btn.dataset.mode;
      try { localStorage.setItem(MODE_KEY, mode); } catch (e) { /* da igual */ }
      draw();
    }));

    /* ---- datos de la gráfica ---- */
    const DAY = 86400000;
    const t = (iso)=>Date.parse(iso + 'T00:00:00Z');
    const dates = B.dates.map(t);
    const hist = (P.history || []).map(h=>({ t: t(h.date), date: h.date, value: h.value, contributions: h.contributions }));
    const daily = Array.isArray(P.daily) && P.daily.length
      ? P.daily.map(h=>({ t: t(h.date), date: h.date, value: h.value, contributions: h.contributions }))
      : null;
    const portCurve = daily || hist;
    const lastHistT = hist.length ? hist[hist.length - 1].t : 0;
    const lastDailyT = daily && daily.length ? daily[daily.length - 1].t : 0;
    const tFirst = dates[0];
    const tEnd = Math.max(dates[dates.length - 1], lastHistT, lastDailyT);

    // Valor de una serie en un instante (interpolando entre cierres) y aportado en ese instante (escalón).
    function interp(values, tt){
      if (tt <= dates[0]) return values[0];
      for (let i = 1; i < dates.length; i++){
        if (dates[i] >= tt){ const f = (tt - dates[i-1]) / (dates[i] - dates[i-1]); return values[i-1] + (values[i] - values[i-1]) * f; }
      }
      return values[values.length - 1];
    }
    function interpPts(arr, tt){
      if (!arr || !arr.length) return null;
      if (tt < arr[0].t || tt > arr[arr.length - 1].t) return null;
      if (tt === arr[0].t) return arr[0];
      for (let i = 1; i < arr.length; i++){
        if (arr[i].t >= tt){
          const a = arr[i - 1], b = arr[i];
          if (b.t === a.t) return b;
          const f = (tt - a.t) / (b.t - a.t);
          return {
            t: tt,
            date: new Date(tt).toISOString().slice(0, 10),
            value: a.value + (b.value - a.value) * f,
            contributions: a.contributions + (b.contributions - a.contributions) * f,
          };
        }
      }
      return arr[arr.length - 1];
    }
    function contribAt(tt){ let v = B.contributions[0]; dates.forEach((d,i)=>{ if (d <= tt) v = B.contributions[i]; }); return v; }
    function rangeStart(r){
      if (!r.days && !r.months && !r.ytd) return tFirst;
      if (r.ytd){ const e = new Date(tEnd); return Date.UTC(e.getUTCFullYear(), 0, 1); }
      if (r.id === '1D'){
        const prev = dates.filter(d=>d < dates[dates.length - 1]);
        return prev.length ? prev[prev.length - 1] : Math.max(tFirst, tEnd - DAY);
      }
      if (r.days) return tEnd - r.days * DAY;
      const e = new Date(tEnd), s = new Date(Date.UTC(e.getUTCFullYear(), e.getUTCMonth() - r.months, e.getUTCDate()));
      if (s.getUTCDate() !== e.getUTCDate()) s.setUTCDate(0);
      return s.getTime();
    }
    function niceStep(raw){
      if (!(raw > 0)) return 1;
      const mag = Math.pow(10, Math.floor(Math.log10(raw)));
      return [1, 2, 2.5, 5, 10].map(k=>k * mag).find(v=>v >= raw) || 10 * mag;
    }
    const money = (v, step)=> Math.abs(v) < 1e-9 ? '0 €' : step >= 1000 ? (v / 1000).toFixed(step >= 10000 || v % 1000 === 0 ? 0 : 1).replace('.',',') + 'k €' : Math.round(v).toLocaleString('es-ES') + ' €';

    function legendContrib(show){ const el = body.querySelector('.legend-contrib'); if (el) el.hidden = !show; }

    /**
     * Líneas de ganancia de un periodo: cada una empieza en 0 € en el inicio y suma lo que
     * gana o pierde, descontando lo que entra o sale como aportación. El % es la
     * rentabilidad del periodo (Dietz modificado: lo aportado a mitad de periodo pesa la
     * parte del periodo en que estuvo invertido).
     */
    function gainLines(R, ws, we){
      const dietz = (v0, flows, gain, startT, endT)=>{
        const span = Math.max(endT - startT, DAY);
        const denom = v0 + flows.reduce((a,[tt,f])=>a + f * Math.max(0, (endT - tt) / span), 0);
        return denom > 0 ? gain / denom * 100 : null;
      };
      const out = [];
      const c0 = contribAt(ws);
      B.series.forEach((s,i)=>{
        const v0 = interp(s.values, ws);
        const pts = [[ws, 0]];
        const flows = [];
        let prevC = c0;
        dates.forEach((d,k)=>{
          if (d <= ws || d > we) return;
          pts.push([d, s.values[k] - v0 - (B.contributions[k] - c0)]);
          if (B.contributions[k] !== prevC){ flows.push([d, B.contributions[k] - prevC]); prevC = B.contributions[k]; }
        });
        const gain = pts[pts.length - 1][1];
        out.push({ name: s.name, color: colorOf(i), pts, gain, pct: dietz(v0, flows, gain, ws, we) });
      });

      // Tu cartera: nunca pierde los puntos guardados dentro del periodo.
      // 1) Si la serie cruza ws, interpola el punto base exacto en ws.
      // 2) Si hay un punto previo cercano (fines de semana / huecos), ancla ahí.
      // 3) Si el histórico empieza dentro de [ws, we], parte del primer punto guardado del tramo con nota "(desde ...)".
      const src = portCurve;
      if (src.length){
        let anchor = null;
        let later = [];
        let note = '';
        const atWs = interpPts(src, ws);
        if (atWs){
          anchor = atWs;
          later = src.filter(h=>h.t > ws && h.t <= we);
        } else {
          const tol = (R.days ? 5 : 7) * DAY;
          const prev = src.filter(h=>h.t <= ws).pop();
          const inWinPts = src.filter(h=>h.t >= ws && h.t <= we);
          if (prev && ws - prev.t <= tol && inWinPts.length){
            anchor = prev;
            later = inWinPts;
            note = `(desde el ${isoLabel(prev.date)})`;
          } else if (inWinPts.length){
            anchor = inWinPts[0];
            later = inWinPts.slice(1);
            if (anchor.t > ws + DAY / 2) note = `(desde el ${isoLabel(anchor.date)})`;
          }
        }
        if (anchor){
          const pts = [[anchor.t, 0]].concat(later.map(h=>[h.t, h.value - anchor.value - (h.contributions - anchor.contributions)]));
          const flows = []; let prev = anchor;
          later.forEach(h=>{ if (h.contributions !== prev.contributions) flows.push([h.t, h.contributions - prev.contributions]); prev = h; });
          const gain = pts[pts.length - 1][1];
          const savedDots = hasDailyLine
            ? []
            : hist
              .filter(h=>h.t >= Math.min(ws, anchor.t) && h.t <= we && h.t >= anchor.t)
              .map(h=>({ t: h.t, date: h.date, gain: h.value - anchor.value - (h.contributions - anchor.contributions) }));
          out.unshift({
            name: 'Tu cartera', color: 'var(--brand)', me: true, pts, savedDots, gain,
            pct: later.length ? dietz(anchor.value, flows, gain, anchor.t, pts[pts.length - 1][0]) : 0,
            note,
          });
        }
      }
      return out;
    }

    function drawGains(container, lines, ws, we){
      const W = 1100, H = 340, padL = 70, padR = 200, padT = 16, padB = 30;
      const plotW = W - padL - padR, plotH = H - padT - padB;
      const all = lines.flatMap(l=>l.pts.filter(p=>p[0] >= ws - DAY && p[0] <= we).map(p=>p[1])).concat([0]);
      let lo = Math.min(...all), hi = Math.max(...all);
      const pad = Math.max((hi - lo) * 0.08, 10);
      lo -= pad; hi += pad;
      const step = niceStep((hi - lo) / 4);
      lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
      const x = v => padL + (we === ws ? 0 : (v - ws) / (we - ws)) * plotW;
      const y = v => padT + plotH - (v - lo) / (hi - lo) * plotH;
      const s = svg('svg', { viewBox:`0 0 ${W} ${H}`, class:'chart', preserveAspectRatio:'none' });
      container.appendChild(s);
      const defs = svg('defs', {}); const cp = svg('clipPath', { id:'bench-clip-g' });
      cp.appendChild(svg('rect', { x:padL, y:padT - 8, width:plotW, height:plotH + 16 }));
      defs.appendChild(cp); s.appendChild(defs);
      for (let v = lo; v <= hi + step / 2; v += step){
        const yy = y(v), zero = Math.abs(v) < step / 2;
        s.appendChild(svg('line', { x1:padL, x2:padL + plotW, y1:yy, y2:yy, class: zero ? 'baseline' : 'gridline' }));
        const lab = svg('text', { x:padL - 8, y:yy + 4, class:'axis-label', 'text-anchor':'end' });
        lab.textContent = zero ? '0 €' : (v > 0 ? '+' : '−') + money(Math.abs(v), step);
        s.appendChild(lab);
      }
      dateTicks(s, ws, we, x, H, padT + plotH);
      const plot = svg('g', { 'clip-path':'url(#bench-clip-g)' });
      // Primero los índices y al final tu cartera, para que quede encima.
      lines.slice().reverse().forEach(l=>{
        if (l.pts.length > 1){
          let d = '';
          l.pts.forEach((p,j)=>{ d += (j ? ' L' : 'M') + `${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`; });
          plot.appendChild(svg('path', { d, fill:'none', style:`stroke:${l.color}`, 'stroke-width': l.me ? 2.5 : 2, 'stroke-linejoin':'round', 'stroke-linecap':'round' }));
        }
        if (l.me){
          if (hasDailyLine){
            const endPt = l.pts[l.pts.length - 1];
            if (endPt && endPt[0] >= ws && endPt[0] <= we){
              plot.appendChild(svg('circle', {
                cx: x(endPt[0]), cy: y(endPt[1]), r: 5,
                class: 'bench-port-dot', 'data-date': new Date(endPt[0]).toISOString().slice(0, 10),
                style: 'fill:var(--brand); stroke:var(--card-bg-raised)', 'stroke-width': 2,
              }));
            }
          } else {
            const dotsToDraw = (l.savedDots && l.savedDots.length) ? l.savedDots : l.pts.map(p=>({ t:p[0], date:new Date(p[0]).toISOString().slice(0,10), gain:p[1] }));
            dotsToDraw.forEach((pt,j)=>{
              const isLast = j === dotsToDraw.length - 1;
              plot.appendChild(svg('circle', {
                cx: x(pt.t), cy: y(pt.gain), r: isLast ? 6 : 4,
                class: 'bench-port-dot', 'data-date': pt.date,
                style: 'fill:var(--brand); stroke:var(--card-bg-raised)', 'stroke-width': 2,
              }));
            });
          }
        }
      });
      s.appendChild(plot);
      const ends = lines.map(l=>({ y: y(l.gain), bold: !!l.me, text: `${l.name} · ${(l.gain >= 0 ? '+' : '−') + eurShort(Math.abs(l.gain))}${l.pct == null ? '' : ' (' + pct(l.pct,1) + ')'}` }));
      ends.forEach(e=>{ e.y = Math.max(padT, Math.min(padT + plotH, e.y)); });
      ends.sort((a,b)=>a.y - b.y);
      for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 15) ends[i].y = ends[i - 1].y + 15;
      const overflow = ends.length ? ends[ends.length - 1].y - (padT + plotH) : 0;
      if (overflow > 0) ends.forEach(e=>{ e.y -= overflow; });
      ends.forEach(e=>{
        const lab = svg('text', { x: padL + plotW + 10, y: e.y + 4, class:'bar-label' + (e.bold ? ' bench-end-me' : '') });
        lab.textContent = e.text;
        s.appendChild(lab);
      });
      // Lectura al pasar el ratón (unión de fechas de índices y puntos guardados).
      const grid = Array.from(new Set(
        lines.flatMap(l=>l.pts.map(p=>p[0]).concat((l.savedDots || []).map(p=>p.t))).filter(tt=>tt >= ws && tt <= we)
      )).sort((a,b)=>a - b);
      const at = (l, tt)=>{ let v = null; l.pts.forEach(p=>{ if (p[0] <= tt + DAY / 2) v = p; }); return v; };
      const hover = svg('line', { class:'hover-line', y1:padT, y2:padT + plotH });
      s.appendChild(hover);
      const dots = lines.map(l=>{ const c = svg('circle', { r:4, class:'hover-dot', style:`fill:${l.color}` }); s.appendChild(c); return c; });
      const hit = svg('rect', { x:padL, y:padT, width:plotW, height:plotH, fill:'transparent' });
      s.appendChild(hit);
      hit.addEventListener('mousemove', (ev)=>{
        if (!grid.length) return;
        const rect = s.getBoundingClientRect();
        const tt = ws + ((ev.clientX - rect.left) * (W / rect.width) - padL) / plotW * (we - ws);
        let best = grid[0];
        grid.forEach(g=>{ if (Math.abs(g - tt) < Math.abs(best - tt)) best = g; });
        const xx = x(best);
        hover.setAttribute('x1', xx); hover.setAttribute('x2', xx); hover.style.opacity = 1;
        const out = [`<b>${isoLabel(new Date(best).toISOString().slice(0,10))}</b> <span style="opacity:.7">· ganancia del periodo</span>`];
        lines.forEach((l,k)=>{
          const p = l.me
            ? (l.pts.find(q=>Math.abs(q[0] - best) <= DAY / 2) || (l.savedDots && l.savedDots.find(q=>Math.abs(q.t - best) <= DAY / 2) ? [best, l.savedDots.find(q=>Math.abs(q.t - best) <= DAY / 2).gain] : null))
            : at(l, best);
          if (!p){ dots[k].style.opacity = 0; return; }
          dots[k].setAttribute('cx', x(p[0])); dots[k].setAttribute('cy', y(p[1])); dots[k].style.opacity = 1;
          out.push(`${esc(l.name)}: ${eur(round2c(p[1]),{forceSign:true})}`);
        });
        showTooltip(ev.clientX, ev.clientY, out.join('<br>'));
      });
      hit.addEventListener('mouseleave', ()=>{ hover.style.opacity = 0; dots.forEach(c=>{ c.style.opacity = 0; }); hideTooltip(); });
    }

    // Fechas del eje, según la anchura del periodo.
    function dateTicks(s, ws, we, x, H, baseY){
      const spanDays = (we - ws) / DAY;
      const ticks = [];
      if (spanDays > 400){
        const d0 = new Date(ws), d1 = new Date(we);
        const months = spanDays > 1500 ? [0] : [0, 6];
        for (let yy = d0.getUTCFullYear(); yy <= d1.getUTCFullYear(); yy++) months.forEach(m=>{ const tt = Date.UTC(yy, m, 1); if (tt >= ws && tt <= we) ticks.push([tt, `${MESES[m]} ${String(yy).slice(2)}`]); });
      } else if (spanDays > 70){
        const d0 = new Date(ws);
        const every = spanDays > 200 ? 2 : 1;
        for (let k = 1; k <= 13; k++){ const tt = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth() + k, 1); if (tt > we) break; if ((k - 1) % every === 0){ const m = new Date(tt).getUTCMonth(); ticks.push([tt, `${MESES[m]}${m === 0 ? ' ' + String(new Date(tt).getUTCFullYear()).slice(2) : ''}`]); } }
      } else {
        const union = Array.from(new Set(dates.concat(hist.map(h=>h.t)).filter(d=>d >= ws && d <= we))).sort((a,b)=>a - b);
        const pick = union.length <= 8 ? union : [0,1,2,3,4].map(k=>union[Math.round(k * (union.length - 1) / 4)]);
        pick.forEach(tt=>{ const d = new Date(tt); ticks.push([tt, `${d.getUTCDate()} ${MESES[d.getUTCMonth()]}`]); });
      }
      ticks.forEach(([tt, txt])=>{
        const lab = svg('text', { x:x(tt), y:H - 8, class:'axis-label', 'text-anchor':'middle' });
        lab.textContent = txt;
        s.appendChild(lab);
        s.appendChild(svg('line', { x1:x(tt), x2:x(tt), y1:baseY, y2:baseY + 4, class:'baseline' }));
      });
    }

    function drawValues(container, R, ws, we){
      /* ---- escalas ---- */
      const W = 1100, H = 340, padL = 64, padR = 150, padT = 16, padB = 30;
      const plotW = W - padL - padR, plotH = H - padT - padB;
      const inWin = (tt)=>tt >= ws && tt <= we;
      const visible = [];
      B.series.forEach(ser=>{
        visible.push(interp(ser.values, ws));
        ser.values.forEach((v,i)=>{ if (inWin(dates[i])) visible.push(v); });
      });
      const portAtWs = interpPts(portCurve, ws);
      if (portAtWs) visible.push(portAtWs.value);
      portCurve.forEach(h=>{ if (inWin(h.t)) visible.push(h.value); });
      if (!hasDailyLine) hist.forEach(h=>{ if (inWin(h.t)) visible.push(h.value); });
      if (R.id === 'TOTAL'){
        visible.push(contribAt(ws));
        B.contributions.forEach((v,i)=>{ if (inWin(dates[i])) visible.push(v); });
      }

      let lo = 0;
      let hi = Math.max(...visible, 1);
      if (R.id === 'TOTAL'){
        hi = hi * 1.08;
        const step0 = niceStep((hi - lo) / 4);
        hi = Math.ceil(hi / step0) * step0;
      } else {
        const minV = Math.min(...visible);
        const maxV = Math.max(...visible);
        const pad = Math.max((maxV - minV) * 0.14, 50);
        const rawLo = Math.max(0, minV - pad);
        const rawHi = maxV + pad;
        const step0 = niceStep((rawHi - rawLo) / 4);
        lo = Math.max(0, Math.floor(rawLo / step0) * step0);
        hi = Math.ceil(rawHi / step0) * step0;
        if (hi <= lo) hi = lo + step0;
      }
      const step = niceStep((hi - lo) / 4);
      hi = Math.ceil(hi / step) * step;

      const x = v => padL + (we === ws ? 0 : (v - ws) / (we - ws)) * plotW;
      const y = v => padT + plotH - (v - lo) / (hi - lo) * plotH;
      const s = svg('svg', { viewBox:`0 0 ${W} ${H}`, class:'chart', preserveAspectRatio:'none' });
      container.appendChild(s);
      const clipId = 'bench-clip';
      const defs = svg('defs', {}); const cp = svg('clipPath', { id: clipId });
      cp.appendChild(svg('rect', { x:padL, y:padT - 8, width:plotW, height:plotH + 16 }));
      defs.appendChild(cp); s.appendChild(defs);
      const plot = svg('g', { 'clip-path':`url(#${clipId})` });

      for (let v = lo; v <= hi + step / 2; v += step){
        const yy = y(v);
        s.appendChild(svg('line', { x1:padL, x2:padL + plotW, y1:yy, y2:yy, class: v === lo ? 'baseline' : 'gridline' }));
        const lab = svg('text', { x:padL - 8, y:yy + 4, class:'axis-label', 'text-anchor':'end' });
        lab.textContent = money(v, step);
        s.appendChild(lab);
      }
      s.appendChild(svg('line', { x1:padL, x2:padL + plotW, y1:padT + plotH, y2:padT + plotH, class:'baseline' }));

      // Fechas del eje, según la anchura del periodo.
      const spanDays = (we - ws) / DAY;
      dateTicks(s, ws, we, x, H, padT + plotH);

      // Aportaciones (escalonada).
      let dC = '';
      B.contributions.forEach((v,i)=>{ dC += i === 0 ? `M${x(dates[0])},${y(v)}` : ` H${x(dates[i])} V${y(v)}`; });
      if (tEnd > dates[dates.length - 1]) dC += ` H${x(tEnd)}`;
      plot.appendChild(svg('path', { d:dC, fill:'none', style:'stroke:var(--ink-muted)', 'stroke-width':1.5, 'stroke-dasharray':'4 3' }));

      // Índices.
      const ends = [];
      B.series.forEach((ser,i)=>{
        let d = '';
        ser.values.forEach((v,j)=>{ d += (j ? ' L' : 'M') + `${x(dates[j]).toFixed(1)},${y(v).toFixed(1)}`; });
        plot.appendChild(svg('path', { d, fill:'none', style:`stroke:${colorOf(i)}`, 'stroke-width':2, 'stroke-linejoin':'round', 'stroke-linecap':'round' }));
        ends.push({ y: y(ser.final), text: `${ser.name} · ${eurShort(ser.final)}` });
      });

      // Tu cartera: curva diaria limpia con punto final (o puntos guardados si aún no hay histórico diario).
      if (portCurve.length > 1){
        let d = '';
        portCurve.forEach((h,j)=>{ d += (j ? ' L' : 'M') + `${x(h.t).toFixed(1)},${y(h.value).toFixed(1)}`; });
        plot.appendChild(svg('path', { d, fill:'none', style:'stroke:var(--brand)', 'stroke-width':2.5, 'stroke-linejoin':'round', 'stroke-linecap':'round' }));
      }
      if (hasDailyLine){
        const endH = portCurve[portCurve.length - 1];
        if (endH && inWin(endH.t)){
          plot.appendChild(svg('circle', {
            cx: x(endH.t), cy: y(endH.value), r: 5,
            class: 'bench-port-dot', 'data-date': endH.date,
            style: 'fill:var(--brand); stroke:var(--card-bg-raised)', 'stroke-width': 2,
          }));
        }
      } else {
        hist.forEach((h,j)=>{
          if (!inWin(h.t)) return;
          const last = j === hist.length - 1;
          plot.appendChild(svg('circle', {
            cx: x(h.t), cy: y(h.value), r: last ? 6 : 4,
            class: 'bench-port-dot', 'data-date': h.date,
            style: 'fill:var(--brand); stroke:var(--card-bg-raised)', 'stroke-width': 2,
          }));
        });
      }
      s.appendChild(plot);

      const lastP = portCurve[portCurve.length - 1] || hist[hist.length - 1];
      if (lastP) ends.push({ y: y(lastP.value), text: `Tu cartera · ${eurShort(lastP.value)}`, bold:true });
      const lastContrib = B.contributions[B.contributions.length - 1];
      if (lastContrib >= lo) ends.push({ y: y(lastContrib), text: `Aportado · ${eurShort(lastContrib)}` });
      ends.forEach(e=>{ e.y = Math.max(padT, Math.min(padT + plotH, e.y)); });
      ends.sort((a,b)=>a.y - b.y);
      for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 15) ends[i].y = ends[i - 1].y + 15;
      const overflow = ends.length ? ends[ends.length - 1].y - (padT + plotH) : 0;
      if (overflow > 0) ends.forEach(e=>{ e.y -= overflow; });
      ends.forEach(e=>{
        const lab = svg('text', { x: padL + plotW + 10, y: e.y + 4, class:'bar-label' + (e.bold ? ' bench-end-me' : '') });
        lab.textContent = e.text;
        s.appendChild(lab);
      });

      // Lectura al pasar el ratón: unión de cierres de índices + puntos guardados / diarios de cartera.
      const grid = Array.from(new Set(
        dates.filter(inWin)
          .concat(hist.map(h=>h.t).filter(inWin))
          .concat(daily ? daily.map(h=>h.t).filter(inWin) : [])
      )).sort((a,b)=>a - b);
      const hover = svg('line', { class:'hover-line', y1:padT, y2:padT + plotH });
      s.appendChild(hover);
      const dots = B.series.map((ser,i)=>{ const c = svg('circle', { r:4, class:'hover-dot', style:`fill:${colorOf(i)}` }); s.appendChild(c); return c; });
      const meDot = svg('circle', { r:5, class:'hover-dot', style:'fill:var(--brand); stroke:var(--card-bg-raised); stroke-width:1.5' });
      s.appendChild(meDot);
      const hit = svg('rect', { x:padL, y:padT, width:plotW, height:plotH, fill:'transparent' });
      s.appendChild(hit);
      hit.addEventListener('mousemove', (ev)=>{
        if (!grid.length) return;
        const rect = s.getBoundingClientRect();
        const tt = ws + ((ev.clientX - rect.left) * (W / rect.width) - padL) / plotW * (we - ws);
        let best = grid[0];
        grid.forEach(g=>{ if (Math.abs(g - tt) < Math.abs(best - tt)) best = g; });
        const xx = x(best);
        hover.setAttribute('x1', xx); hover.setAttribute('x2', xx); hover.style.opacity = 1;
        const bestIso = new Date(best).toISOString().slice(0, 10);
        const contribVal = contribAt(best);
        const lines = [`<b>${isoLabel(bestIso)}</b>`, `Aportado: ${eur(contribVal)}`];
        const idxClamped = best > dates[dates.length - 1];
        B.series.forEach((ser,k)=>{
          const v = interp(ser.values, best);
          dots[k].setAttribute('cx', x(Math.min(best, dates[dates.length - 1])));
          dots[k].setAttribute('cy', y(v));
          dots[k].style.opacity = 1;
          lines.push(`${esc(ser.name)}${idxClamped ? ` (${isoLabel(B.asOf)})` : ''}: ${eur(round2c(v))}${contribVal > 0 ? ` (${pct((v / contribVal - 1) * 100, 1)})` : ''}`);
        });
        const exactH = hist.find(h=>Math.abs(h.t - best) <= DAY / 2);
        const exactD = daily ? daily.find(h=>Math.abs(h.t - best) <= DAY / 2) : null;
        const nearH = hasDailyLine
          ? (exactD || interpPts(daily, best))
          : (exactH || hist.find(h=>Math.abs(h.t - best) <= (spanDays > 70 ? 3.5 : 0.5) * DAY));
        if (nearH){
          meDot.setAttribute('cx', x(nearH.t));
          meDot.setAttribute('cy', y(nearH.value));
          meDot.style.opacity = 1;
          lines.push(`Tu cartera (${isoLabel(nearH.date)}): ${eur(nearH.value)}`);
        } else {
          meDot.style.opacity = 0;
        }
        showTooltip(ev.clientX, ev.clientY, lines.join('<br>'));
      });
      hit.addEventListener('mouseleave', ()=>{ hover.style.opacity = 0; dots.forEach(c=>{ c.style.opacity = 0; }); meDot.style.opacity = 0; hideTooltip(); });
    }

    function draw(){
      body.querySelectorAll('[data-range]').forEach(b=>{
        const on = b.dataset.range === current;
        b.classList.toggle('active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      body.querySelectorAll('[data-mode]').forEach(b=>{
        const on = b.dataset.mode === mode;
        b.classList.toggle('active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      hideTooltip();
      const R = RANGES.find(r=>r.id === current) || RANGES[RANGES.length - 1];
      const container = document.getElementById('bench-chart');
      const info = document.getElementById('bench-range');
      container.innerHTML = '';
      let ws = Math.max(tFirst, rangeStart(R));
      const we = tEnd;
      const needsDaily = !!R.days;
      if (needsDaily && !(B.dailyFrom && t(B.dailyFrom) <= ws)){
        info.innerHTML = '';
        container.innerHTML = `<div class="bench-nodaily">Para ver ${R.id === '1D' ? 'un día' : 'una semana'} hacen falta los cierres diarios de los índices (hasta ahora solo hay semanales). Llegan solos con <b>Actualizar precios</b>, o pulsa <b>Actualizar índices</b> aquí abajo.</div>`;
        return;
      }

      const lines = gainLines(R, ws, we);
      const chip = (l)=>`<span class="bench-chip${l.me ? ' me' : ''}">${l.me ? '<span class="legend-swatch" style="background:var(--brand); border-radius:50%; width:9px; height:9px;"></span>' : `<span class="legend-line" style="background:${l.color}"></span>`}${esc(l.name)} <b class="${sg(l.gain)}">${eur(round2c(l.gain),{forceSign:true})}</b> <span class="${sg(l.pct)}">${l.pct == null ? '' : '(' + pct(l.pct,1) + ')'}</span>${l.note ? ` <span class="row-sub">${l.note}</span>` : ''}</span>`;

      if (mode === 'GAIN'){
        legendContrib(false);
        info.innerHTML = `<span class="bench-range-label">${esc(R.long)} · ${isoLabel(new Date(ws).toISOString().slice(0,10))} → ${isoLabel(new Date(we).toISOString().slice(0,10))} · ganancia del periodo sin contar lo aportado:</span>`
          + lines.map(chip).join('');
        drawGains(container, lines, ws, we);
        return;
      }

      // Vista Valor (€) (por defecto): mantiene tus puntos guardados frente a los índices en cualquier franja.
      legendContrib(true);
      if (R.id === 'TOTAL'){
        info.innerHTML = hist.length < 3 && !daily
          ? `<span class="bench-range-label">Tu cartera tiene ${hist.length === 1 ? 'solo el punto de hoy' : 'solo ' + hist.length + ' puntos'} (el círculo verde de la derecha): las líneas son los índices. La tuya se irá dibujando con cada actualización.</span>`
          : '';
      } else {
        info.innerHTML = `<span class="bench-range-label">${esc(R.long)} · ${isoLabel(new Date(ws).toISOString().slice(0,10))} → ${isoLabel(new Date(we).toISOString().slice(0,10))} · evolución en valor (€) y variación del periodo:</span>`
          + lines.map(chip).join('');
      }
      drawValues(container, R, ws, we);
    }
    draw();
  })();

  /* ---- Chart 1: cumulative contributions, stacked area (all active brokers) ---- */
  (function(){
    const container = document.getElementById('contrib-chart');
    container.innerHTML = '';
    if (monthly.length < 2) return;
    const layers = [];
    if (HAS.degiro) layers.push({ id:'degiro', label:'DEGIRO', color:'var(--degiro)', get:(m)=>m.cum_deg || 0 });
    if (HAS.ibkr) layers.push({ id:'ibkr', label:'Interactive Brokers', color:'var(--ibkr)', get:(m)=>m.cum_ibkr || 0 });
    EXTRA_BROKERS.forEach(b=>{
      const st = brokerStyle(b.id || b.name);
      layers.push({ id:b.id, label:b.name, color:st.color, get:(m)=>((m.cum_extra_by_broker && m.cum_extra_by_broker[b.id]) || 0) });
    });
    if (!layers.length) return;

    const leg = $('contrib-legend');
    if (leg && EXTRA_BROKERS.length){
      leg.innerHTML = layers.map(l=>`<span class="legend-item"><span class="legend-swatch" style="background:${l.color}"></span>${esc(l.label)}</span>`).join('');
    }

    // Valores apilados por capa para cada mes
    const stacked = monthly.map(m=>{
      let acc = 0;
      return layers.map(l=>{ acc += l.get(m); return acc; });
    });
    const W = 1100, H = 320, padL = 54, padR = 16, padT = 18, padB = 30;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const maxVal = Math.max(...stacked.map(row=>row[row.length - 1]), 1) * 1.08;
    const n = monthly.length;
    const x = i => padL + (i/(n-1)) * plotW;
    const y = v => padT + plotH - (v/maxVal) * plotH;

    const s = svg('svg', {viewBox:`0 0 ${W} ${H}`, class:'chart', preserveAspectRatio:'none'});
    container.appendChild(s);

    const gridSteps = 4;
    for (let i=0;i<=gridSteps;i++){
      const v = maxVal * i / gridSteps;
      const yy = y(v);
      s.appendChild(svg('line', {x1:padL, x2:W-padR, y1:yy, y2:yy, class:'gridline'}));
      const t = svg('text', {x:padL-8, y:yy+4, class:'axis-label', 'text-anchor':'end'});
      t.textContent = v>=1000 ? Math.round(v/1000)+'k €' : Math.round(v)+' €';
      s.appendChild(t);
    }
    s.appendChild(svg('line', {x1:padL, x2:W-padR, y1:padT+plotH, y2:padT+plotH, class:'baseline'}));

    monthly.forEach((m,i)=>{
      if (i% Math.ceil(n/8) === 0 || i===n-1){
        const t = svg('text', {x:x(i), y:H-8, class:'axis-label', 'text-anchor':'middle'});
        t.textContent = monthLabel(m.month);
        s.appendChild(t);
      }
    });

    function bandArea(k){
      let d = '';
      monthly.forEach((_,i)=>{ d += (i===0?'M':'L') + ` ${x(i)} ${y(stacked[i][k])}`; });
      for (let i = n - 1; i >= 0; i--){
        const base = k === 0 ? 0 : stacked[i][k - 1];
        d += ` L ${x(i)} ${y(base)}`;
      }
      return d + ' Z';
    }
    function linePath(k){
      let d = '';
      monthly.forEach((_,i)=> d += (i===0?'M':'L') + ` ${x(i)} ${y(stacked[i][k])}`);
      return d;
    }

    const lastI = n-1;
    layers.forEach((l,k)=>{
      s.appendChild(svg('path', {d:bandArea(k), style:`fill:${l.color}`, opacity:0.16}));
      s.appendChild(svg('path', {d:linePath(k), fill:'none', style:`stroke:${l.color}`, 'stroke-width':2, 'stroke-linejoin':'round', 'stroke-linecap':'round'}));
      s.appendChild(svg('circle', {cx:x(lastI), cy:y(stacked[lastI][k]), r:3.5, style:`fill:${l.color}`}));
    });

    const hoverLine = svg('line', {class:'hover-line', y1:padT, y2:padT+plotH});
    s.appendChild(hoverLine);
    const hoverDots = layers.map(l=>{ const c = svg('circle', {r:4, style:`fill:${l.color}`, class:'hover-dot'}); s.appendChild(c); return c; });

    const overlay = svg('rect', {x:padL, y:padT, width:plotW, height:plotH, fill:'transparent'});
    s.appendChild(overlay);
    overlay.addEventListener('mousemove', (ev)=>{
      const rect = s.getBoundingClientRect();
      const relX = (ev.clientX - rect.left) * (W/rect.width);
      let i = Math.round(((relX-padL)/plotW)*(n-1));
      i = Math.max(0, Math.min(n-1, i));
      const m = monthly[i];
      const tot = stacked[i][layers.length - 1];
      hoverLine.setAttribute('x1', x(i)); hoverLine.setAttribute('x2', x(i)); hoverLine.style.opacity=1;
      hoverDots.forEach((d,k)=>{ d.setAttribute('cx', x(i)); d.setAttribute('cy', y(stacked[i][k])); d.style.opacity=1; });
      const breakdown = layers.map(l=>`${esc(l.label)}: ${eur(l.get(m))}`).join('<br/>');
      showTooltip(ev.clientX, ev.clientY, `<b>${isoMonthLabel(m.month)}</b><br/>Total acumulado: ${eur(tot)}<br/>${breakdown}`);
    });
    overlay.addEventListener('mouseleave', ()=>{ hoverLine.style.opacity=0; hoverDots.forEach(d=>{ d.style.opacity=0; }); hideTooltip(); });
  })();

  /* ---- generic horizontal bar chart ---- */
  function renderHBarChart(container, items, opts){
    // items: [{label, value, sub, color}]
    opts = opts || {};
    container.innerHTML = ''; // defensive: never stack a second render on top of a prior one
    const rowH = opts.rowH || 24;
    const gap = opts.gap || 10;
    const W = 1100;
    const labelW = opts.labelW || 225;
    const padL = labelW + 12, padR = 130;
    const padT = 8, padB = 8;
    const n = items.length;
    const H = padT + padB + n*rowH + (n-1)*gap;
    const maxAbs = Math.max(...items.map(d=>Math.abs(d.value)), 1e-9);
    const zeroInData = opts.diverging;
    const s = svg('svg', {viewBox:`0 0 ${W} ${H}`, class:'chart'});
    container.appendChild(s);

    const plotW = W - padL - padR;
    const zeroX = zeroInData ? padL + plotW*0.5 : padL;
    const scale = zeroInData ? (plotW*0.5)/maxAbs : plotW/maxAbs;

    items.forEach((d,i)=>{
      const yy = padT + i*(rowH+gap);
      const barColor = d.color || 'var(--brand)';
      let bx, bw;
      if (zeroInData){
        bw = Math.abs(d.value)*scale;
        bx = d.value>=0 ? zeroX : zeroX - bw;
      } else {
        bx = padL; bw = Math.max(d.value*scale, 2);
      }
      const label = svg('text', {x: 4, y:yy+rowH/2+1, class:'bar-name', 'dominant-baseline':'middle'});
      label.textContent = d.label;
      s.appendChild(label);

      const rect = svg('rect', {x:bx, y:yy, width:Math.max(bw,2), height:rowH, rx:4, style:`fill:${barColor}`, opacity:0.88});
      s.appendChild(rect);

      const valText = svg('text', {x: W-padR+12, y:yy+rowH/2+1, class:'bar-label', 'dominant-baseline':'middle'});
      valText.textContent = d.valueLabel || eurShort(d.value);
      s.appendChild(valText);

      const hitArea = svg('rect', {x:0, y:yy - gap/2, width:W, height:rowH+gap, fill:'transparent'});
      s.appendChild(hitArea);
      hitArea.addEventListener('mousemove', (ev)=>{
        rect.setAttribute('opacity','1');
        showTooltip(ev.clientX, ev.clientY, `<b>${esc(d.fullLabel || d.label)}</b><br/>${d.tooltip || eur(d.value,{forceSign:zeroInData})}`);
      });
      hitArea.addEventListener('mouseleave', ()=>{ rect.setAttribute('opacity','0.88'); hideTooltip(); });
    });

    if (zeroInData){
      s.appendChild(svg('line', {x1:zeroX, x2:zeroX, y1:padT-4, y2:H-padB+4, class:'baseline'}));
    }
    return s;
  }

  /* ---- paired horizontal bar chart: cost vs current value ---- */
  function renderPairedBarChart(container, items, opts){
    opts = opts || {};
    container.innerHTML = ''; // defensive: never stack a second render on top of a prior one
    const barH = 11, barGap = 3, rowGap = 24;
    const rowH = barH*2 + barGap;
    const W = 1100, padL = 8, padR = 110, padT = 20, padB = 8;
    const n = items.length;
    const H = padT + padB + n*rowH + (n-1)*rowGap;
    const maxVal = Math.max(...items.map(d=>Math.max(d.cost, d.value||0)), 1e-9) * 1.05;
    const s = svg('svg', {viewBox:`0 0 ${W} ${H}`, class:'chart'});
    container.appendChild(s);
    const plotW = W - padL - padR;
    const scale = plotW/maxVal;
    const costColor = 'var(--hairline-strong)';
    const valColor = 'var(--degiro)';

    items.forEach((d,i)=>{
      const yy = padT + i*(rowH+rowGap);
      const label = svg('text', {x:padL, y:yy-6, class:'bar-name'});
      label.textContent = d.label;
      s.appendChild(label);

      const costW = Math.max(d.cost*scale, 2);
      s.appendChild(svg('rect', {x:padL, y:yy, width:costW, height:barH, rx:3, style:`fill:${costColor}`}));

      if (d.value != null){
        const valW = Math.max(d.value*scale, 2);
        const valColorFinal = d.value>=d.cost ? valColor : 'var(--critical)';
        s.appendChild(svg('rect', {x:padL, y:yy+barH+barGap, width:valW, height:barH, rx:3, style:`fill:${valColorFinal}`}));
      }

      const valText = svg('text', {x: W-padR+12, y:yy+barH+2, class:'bar-label', 'dominant-baseline':'middle'});
      valText.textContent = d.value!=null ? (d.value>=d.cost?'+':'') + pctStr((d.value-d.cost)/d.cost*100) : '—';
      s.appendChild(valText);

      const hitArea = svg('rect', {x:padL, y:yy-16, width:plotW+padR, height:rowH+18, fill:'transparent'});
      s.appendChild(hitArea);
      hitArea.addEventListener('mousemove', (ev)=>{
        showTooltip(ev.clientX, ev.clientY, d.tooltip);
      });
      hitArea.addEventListener('mouseleave', hideTooltip);
    });
    return s;
  }
  function pctStr(n){ return n.toFixed(1).replace('.',',') + '\u00A0%'; }

  /* ---- Chart 2: DEGIRO holdings, coste vs valor hoy ---- */
  (function(){
    const container = document.getElementById('degiro-holdings-chart');
    container.innerHTML = '';
    if (!degiro_open_positions.length){ container.innerHTML = '<p class="footnote">No hay posiciones abiertas en DEGIRO.</p>'; return; }
    const items = degiro_open_positions.slice().sort((a,b)=>(b.live_value_eur||b.cost_total)-(a.live_value_eur||a.cost_total)).map(p=>({
      label: p.name.length>48 ? p.name.slice(0,46)+'…' : p.name,
      cost: p.cost_total,
      value: p.live_value_eur!=null ? p.live_value_eur : null,
      tooltip: `<b>${esc(p.name)}</b><br/>Coste: ${eur(p.cost_total)}<br/>Valor hoy: ${p.live_value_eur!=null?eur(p.live_value_eur):'—'}${p.live_pl_pct!=null?` (${p.live_pl_pct>=0?'+':''}${nf2.format(p.live_pl_pct)}\u00A0%)`:''}`
    }));
    renderPairedBarChart(container, items);
  })();

  /* ---- Chart 3: dividends by holding (top 12) ---- */
  (function(){
    const container = document.getElementById('dividends-chart');
    container.innerHTML = '';
    if (!dividends.length) return;
    const top = dividends.slice(0, 12).map(d=>({
      label: d.name.length>28 ? d.name.slice(0,26)+'…' : d.name,
      fullLabel: d.name,
      value: d.gross_eur,
      color: brokerStyle(d.broker_id || d.account).color,
      valueLabel: (d.approx?'~':'') + eurShort(d.gross_eur),
      tooltip: `${esc(d.account)} · bruto ${d.approx?'≈ ':''}${eur(d.gross_eur)} · neto ${d.approx?'≈ ':''}${eur(d.gross_eur+d.tax_eur)}`
    }));
    renderHBarChart(container, top, {rowH:22, gap:9});
  })();

  /* ---- Chart 4: realized P&L diverging, top 14 by magnitude ---- */
  (function(){
    const container = document.getElementById('realized-chart');
    container.innerHTML = '';
    if (!ALL_REALIZED.length) return;
    const sorted = ALL_REALIZED.slice().sort((a,b)=>Math.abs(b.pl)-Math.abs(a.pl)).slice(0,14);
    sorted.sort((a,b)=>b.pl-a.pl);
    const items = sorted.map(r=>({
      label: r.name.length>28 ? r.name.slice(0,26)+'…' : r.name,
      fullLabel: `${r.name} (${r.account})`,
      value: r.pl,
      color: r.pl>=0 ? 'var(--good)' : 'var(--critical)',
      valueLabel: eur(r.pl, {forceSign:true}),
      tooltip: `${esc(r.account)} · resultado realizado: ${eur(r.pl,{forceSign:true})}`
    }));
    renderHBarChart(container, items, {rowH:22, gap:9, diverging:true});
  })();

  /* ---- Chart 5: trading frequency by quarter (bars) + avg buy ticket (line) ---- */
  (function(){
    const container = document.getElementById('quarterly-chart');
    if (!container || !behavior || !behavior.quarterly.length) return;
    container.innerHTML = '';
    const q = behavior.quarterly;
    const W = 1100, H = 300, padL = 44, padR = 64, padT = 18, padB = 34;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const n = q.length;
    const bw = plotW/n;
    const maxTrades = Math.max(...q.map(d=>d.n_trades), 1) * 1.15;
    const maxTicket = Math.max(...q.map(d=>d.avg_buy_size), 1) * 1.15;
    const x = i => padL + i*bw;
    const yBar = v => padT + plotH - (v/maxTrades)*plotH;
    const yLine = v => padT + plotH - (v/maxTicket)*plotH;

    const s = svg('svg', {viewBox:`0 0 ${W} ${H}`, class:'chart'});
    container.appendChild(s);

    const gridSteps = 4;
    for (let i=0;i<=gridSteps;i++){
      const v = maxTrades*i/gridSteps;
      const vt = maxTicket*i/gridSteps;
      const yy = yBar(v);
      s.appendChild(svg('line', {x1:padL, x2:W-padR, y1:yy, y2:yy, class:'gridline'}));
      const t = svg('text', {x:padL-8, y:yy+4, class:'axis-label', 'text-anchor':'end'});
      t.textContent = Math.round(v);
      s.appendChild(t);
      const tr = svg('text', {x:W-padR+8, y:yy+4, class:'axis-label', 'text-anchor':'start', style:'fill:var(--brand)'});
      tr.textContent = vt >= 1000 ? (vt/1000).toFixed(1).replace('.',',') + 'k €' : Math.round(vt) + ' €';
      s.appendChild(tr);
    }
    s.appendChild(svg('line', {x1:padL, x2:W-padR, y1:padT+plotH, y2:padT+plotH, class:'baseline'}));

    const degiroColor = 'var(--degiro)';
    const brandColor = 'var(--brand)';

    q.forEach((d,i)=>{
      const bh = plotH - (yBar(d.n_trades)-padT);
      const rect = svg('rect', {x:x(i)+bw*0.18, y:yBar(d.n_trades), width:bw*0.64, height:Math.max(bh,1), rx:3, style:`fill:${degiroColor}`, opacity:0.8});
      s.appendChild(rect);
      const lbl = svg('text', {x:x(i)+bw/2, y:H-16, class:'axis-label', 'text-anchor':'middle'});
      const [qy, qq] = d.quarter.split('-');
      lbl.textContent = qq + ' \'' + qy.slice(2);
      s.appendChild(lbl);

      const hit = svg('rect', {x:x(i), y:padT, width:bw, height:plotH, fill:'transparent'});
      s.appendChild(hit);
      hit.addEventListener('mousemove', (ev)=>{
        rect.setAttribute('opacity','1');
        showTooltip(ev.clientX, ev.clientY,
          `<b>${d.quarter}</b><br/>${d.n_trades} operaciones (${d.n_buys} compras / ${d.n_sells} ventas)<br/>${d.tickers} valores distintos<br/>Ticket medio de compra: ${eur(d.avg_buy_size)}<br/>Capital movido: ${eur(d.capital)}`);
      });
      hit.addEventListener('mouseleave', ()=>{ rect.setAttribute('opacity','0.8'); hideTooltip(); });
    });

    // avg buy ticket line (secondary scale)
    let linePath = '';
    q.forEach((d,i)=>{ linePath += (i===0?'M':'L') + ` ${x(i)+bw/2} ${yLine(d.avg_buy_size)}`; });
    s.appendChild(svg('path', {d:linePath, fill:'none', style:`stroke:${brandColor}`, 'stroke-width':2, 'stroke-linejoin':'round', 'stroke-linecap':'round', opacity:0.85}));
    q.forEach((d,i)=>{
      s.appendChild(svg('circle', {cx:x(i)+bw/2, cy:yLine(d.avg_buy_size), r:3, style:`fill:${brandColor}`}));
    });
  })();

  /* ---- Behavior comparison cards ---- */
  (function(){
    if (!behavior) return;
    const eps = behavior.episodes;
    function summarize(list){
      const wins = list.filter(e=>e.pnl>0).length;
      const net = list.reduce((a,e)=>a+e.pnl,0);
      return { n:list.length, wr: list.length? wins/list.length*100 : 0, net };
    }
    // Corte temporal dinámico: últimos 12 meses frente al periodo anterior (o punto medio si el historial es más corto).
    const sortedClose = eps.map(e=>e.close.slice(0,10)).sort();
    let cutoff = '';
    if (sortedClose.length){
      const firstMs = Date.parse(sortedClose[0] + 'T00:00:00Z');
      const lastMs = Date.parse(sortedClose[sortedClose.length - 1] + 'T00:00:00Z');
      const yearBack = new Date(lastMs);
      yearBack.setUTCFullYear(yearBack.getUTCFullYear() - 1);
      const cutMs = yearBack.getTime() > firstMs ? yearBack.getTime() : Math.round((firstMs + lastMs) / 2);
      const cutDate = new Date(cutMs);
      cutoff = `${cutDate.getUTCFullYear()}-${String(cutDate.getUTCMonth() + 1).padStart(2, '0')}-01`;
      const cutLabel = isoMonthLabel(cutoff);
      const et = $('cmp-early-title'), lt = $('cmp-late-title');
      if (et) et.textContent = `Antes de ${cutLabel}`;
      if (lt) lt.textContent = `Desde ${cutLabel}`;
    }
    const early = cutoff ? eps.filter(e=>e.close.slice(0,10) < cutoff) : [];
    const late = cutoff ? eps.filter(e=>e.close.slice(0,10) >= cutoff) : [];
    const fast = eps.filter(e=>e.holding_days<=14);
    const slow = eps.filter(e=>e.holding_days>14);

    function fill(prefix, stats){
      const nEl = document.getElementById(`cmp-${prefix}-n`);
      const wrEl = document.getElementById(`cmp-${prefix}-wr`);
      const netEl = document.getElementById(`cmp-${prefix}-net`);
      if (nEl) nEl.textContent = stats.n;
      if (wrEl) wrEl.textContent = num(stats.wr,0) + ' %';
      if (netEl){
        netEl.textContent = eur(stats.net,{forceSign:true});
        netEl.className = stats.net>=0 ? 'pos' : 'neg';
      }
    }
    fill('early', summarize(early));
    fill('late', summarize(late));
    fill('fast', summarize(fast));
    fill('slow', summarize(slow));
  })();

  /* ---- Chart 6: closed-episode scatter — holding days vs. close date ---- */
  (function(){
    const container = document.getElementById('episodes-chart');
    if (!container || !behavior || !behavior.episodes.length) return;
    container.innerHTML = '';
    const eps = behavior.episodes.slice().sort((a,b)=> a.close.localeCompare(b.close));
    const W = 1100, H = 340, padL = 50, padR = 20, padT = 16, padB = 30;
    const plotW = W-padL-padR, plotH = H-padT-padB;
    const dates = eps.map(e=>new Date(e.close).getTime());
    const minD = Math.min(...dates), maxD = Math.max(...dates);
    const spanD = maxD - minD;
    const maxHold = Math.max(...eps.map(e=>e.holding_days), 1) * 1.08;
    const maxAbsPnl = Math.max(...eps.map(e=>Math.abs(e.pnl)));
    const x = t => padL + (spanD ? ((t-minD)/spanD) : 0.5)*plotW;
    const y = v => padT + plotH - (v/maxHold)*plotH;

    const s = svg('svg', {viewBox:`0 0 ${W} ${H}`, class:'chart', preserveAspectRatio:'none'});
    container.appendChild(s);

    const gridSteps = 4;
    for (let i=0;i<=gridSteps;i++){
      const v = maxHold*i/gridSteps;
      const yy = y(v);
      s.appendChild(svg('line', {x1:padL, x2:W-padR, y1:yy, y2:yy, class:'gridline'}));
      const t = svg('text', {x:padL-8, y:yy+4, class:'axis-label', 'text-anchor':'end'});
      t.textContent = Math.round(v)+'d';
      s.appendChild(t);
    }
    s.appendChild(svg('line', {x1:padL, x2:W-padR, y1:padT+plotH, y2:padT+plotH, class:'baseline'}));

    // x axis year/quarter markers
    const shown = new Set();
    eps.forEach(e=>{
      const d = new Date(e.close);
      const key = d.getFullYear()+'-'+(d.getMonth()<6?'H1':'H2');
      if (!shown.has(key)){
        shown.add(key);
        const t = svg('text', {x:x(d.getTime()), y:H-10, class:'axis-label', 'text-anchor':'middle'});
        t.textContent = (d.getMonth()<6?'ene ':'jul ') + String(d.getFullYear()).slice(2);
        s.appendChild(t);
      }
    });

    const goodColor = 'var(--good)', critColor = 'var(--critical)';
    eps.forEach(e=>{
      const cx = x(new Date(e.close).getTime());
      const cy = y(e.holding_days);
      const r = 3 + Math.sqrt(Math.abs(e.pnl)/Math.max(maxAbsPnl,1e-9)) * 9;
      const color = e.pnl>=0 ? goodColor : critColor;
      const dot = svg('circle', {cx, cy, r, style:`fill:${color}; stroke:var(--card-bg-raised)`, opacity:0.75, 'stroke-width':1});
      s.appendChild(dot);
      dot.addEventListener('mousemove', (ev)=>{
        dot.setAttribute('opacity','1');
        showTooltip(ev.clientX, ev.clientY,
          `<b>${esc(e.name)}</b><br/>Abierta: ${e.open.slice(0,10)} · Cerrada: ${e.close.slice(0,10)}<br/>Duración: ${e.holding_days} días<br/>Resultado: ${eur(e.pnl,{forceSign:true})}`);
      });
      dot.addEventListener('mouseleave', ()=>{ dot.setAttribute('opacity','0.75'); hideTooltip(); });
    });
  })();

  /* ================= SIMULACIÓN FISCAL IRPF (ESPAÑA · FIFO Y REGLA 2 MESES) ================= */
  (function(){
    const body = $('irpf-body');
    if (!body) return;
    const IRPF = PAYLOAD.irpf;
    if (!IRPF || IRPF.error){
      body.innerHTML = `<div class="card"><p class="footnote" style="margin-top:0;">${esc((IRPF && IRPF.error) || 'No se ha podido calcular la simulación fiscal.')}</p></div>`;
      return;
    }
    if (!IRPF.hasData || (!IRPF.years.length && !(IRPF.openPositions && IRPF.openPositions.length))){
      body.innerHTML = `<div class="card"><p class="footnote" style="margin-top:0;">Importa los extractos CSV de DEGIRO y/o Interactive Brokers para calcular la simulación fiscal del IRPF (FIFO global por ISIN y regla antiaplicación de los 2 meses).</p></div>`;
      return;
    }

    // Precio orientativo actual en EUR por ISIN para pre-rellenar el simulador "¿Y si vendo hoy?".
    const livePriceEurByIsin = new Map();
    const fxMap = (DATA.live_meta && DATA.live_meta.fx) || {};
    degiro_open_positions.forEach(p=>{
      if (p.isin && p.live_price_eur > 0) livePriceEurByIsin.set(p.isin, p.live_price_eur);
    });
    EXTRA_POSITIONS_ALL.forEach(p=>{
      if (p.isin && p.live_price_eur > 0 && !livePriceEurByIsin.has(p.isin)) livePriceEurByIsin.set(p.isin, p.live_price_eur);
    });
    ibkr.positions.forEach(p=>{
      if (!p.isin || livePriceEurByIsin.has(p.isin)) return;
      if (p.value_eur > 0 && p.qty > 0) livePriceEurByIsin.set(p.isin, p.value_eur / p.qty);
      else if (p.price > 0){
        const r = p.cur === 'EUR' ? 1 : fxMap[p.cur];
        if (r > 0) livePriceEurByIsin.set(p.isin, p.price / r);
      }
    });

    const yearsDesc = IRPF.years.slice().reverse();
    const hasYears = yearsDesc.length > 0;
    let selectedYear = hasYears ? yearsDesc[0].year : null;

    const alertsHtml = [];
    if (IRPF.activeWindows && IRPF.activeWindows.length){
      alertsHtml.push(`<div class="notice warn"><b>Ventana activa de la regla de los 2 meses (art. 33.5.f LIRPF):</b> si compras alguno de estos valores antes de la fecha indicada (en cualquier bróker), bloquearás la deducción de su pérdida en este ejercicio:<ul>${
        IRPF.activeWindows.map(w=>`<li><b>${esc(w.name)}</b> (<span class="mono">${esc(w.isin)}</span>) — venta con pérdida de <span class="neg-val">${eur(w.unblockedLoss)}</span> el ${isoLabel(w.saleDate)} · no recomprar hasta el <b>${isoLabel(w.untilDate)}</b></li>`).join('')
      }</ul></div>`);
    }
    if (IRPF.pendingBlocked && IRPF.pendingBlocked.length){
      alertsHtml.push(`<div class="notice warn"><b>Pérdidas bloqueadas pendientes de liberar: ${eur(IRPF.pendingBlockedTotal)}</b> (retenidas en lotes abiertos; se integrarán en el IRPF cuando vendas esos títulos):<ul>${
        IRPF.pendingBlocked.map(p=>`<li><b>${esc(p.name)}</b> (<span class="mono">${esc(p.isin)}</span>): ${eur(p.amount)} de la venta del ${isoLabel(p.originDate)} bloqueados por ${num(p.qty, p.qty % 1 ? 4 : 0)} títulos comprados el ${isoLabel(p.buyDate)} (${esc(p.buyAccount)})</li>`).join('')
      }</ul></div>`);
    }
    if (IRPF.warnings && IRPF.warnings.length){
      alertsHtml.push(`<div class="notice warn"><b>Avisos del cálculo fiscal</b><ul>${IRPF.warnings.map(w=>`<li>${esc(w)}</li>`).join('')}</ul></div>`);
    }

    const openPos = IRPF.openPositions || [];
    const simCardHtml = openPos.length ? `
      <div class="card irpf-sim-card">
        <h3 class="irpf-sim-title">Simulador rápido: «¿Y si vendo hoy?»</h3>
        <p class="footnote" style="margin-top:0;">Calcula la ganancia o pérdida exacta por <b>FIFO global</b> (lotes más antiguos primero), avisa si saltaría la <b>regla de los 2 meses</b> por compras recientes en cualquier cuenta y estima el impacto en tu cuota del IRPF del ejercicio.</p>
        <form id="irpf-sim-form" class="irpf-sim-grid" novalidate>
          <div class="field irpf-sim-isin">
            <label for="irpf-sim-isin">Valor en cartera (lotes FIFO)</label>
            <select id="irpf-sim-isin" name="isin">${openPos.map(p=>`<option value="${esc(p.isin)}">${esc(p.name)} (${esc(p.isin)}) — ${num(p.qty, p.qty % 1 ? 4 : 0)} tít.</option>`).join('')}</select>
          </div>
          <div class="field">
            <label for="irpf-sim-qty">Títulos <button type="button" class="link-btn" id="irpf-sim-all" style="text-transform:none;letter-spacing:0;margin-left:4px;">Todos</button></label>
            <input type="text" inputmode="decimal" id="irpf-sim-qty" name="qty" autocomplete="off">
          </div>
          <div class="field">
            <label for="irpf-sim-price">Precio venta (€/ud.)</label>
            <input type="text" inputmode="decimal" id="irpf-sim-price" name="price" autocomplete="off">
          </div>
          <div class="field">
            <label for="irpf-sim-fee">Comisión (€)</label>
            <input type="text" inputmode="decimal" id="irpf-sim-fee" name="fee" value="0" autocomplete="off">
          </div>
          <div class="field">
            <label for="irpf-sim-date">Fecha venta</label>
            <input type="date" id="irpf-sim-date" name="date" value="${esc(STATUS.today)}">
          </div>
          <button type="submit" class="btn-primary" id="irpf-sim-btn">Simular</button>
        </form>
        <div id="irpf-sim-result" class="irpf-sim-result"></div>
        <details class="irpf-details">
          <summary><span>Lotes abiertos en FIFO (${openPos.length} valores · coste fiscal ${eur(openPos.reduce((a,p)=>a + p.costEur, 0))})</span></summary>
          <div class="table-scroll">
            <table>
              <thead><tr><th>Valor</th><th>ISIN</th><th class="num">Títulos</th><th class="num">Coste FIFO</th><th>Lotes de adquisición (orden de salida FIFO)</th></tr></thead>
              <tbody>${openPos.map(p=>`<tr>
                <td class="row-name">${esc(p.name)}</td>
                <td class="mono">${esc(p.isin)}</td>
                <td class="num">${num(p.qty, p.qty % 1 ? 4 : 0)}</td>
                <td class="num">${eur(p.costEur)}</td>
                <td class="row-sub">${p.lots.map(l=>`${isoLabel(l.date)} (${esc(l.account)}): ${num(l.qty, l.qty % 1 ? 4 : 0)} × ${eur(l.unitCostEur)}`).join(' · ')}</td>
              </tr>`).join('')}</tbody>
            </table>
          </div>
        </details>
      </div>` : '';

    const yearsCardHtml = hasYears ? `
      <div class="card">
        <div class="irpf-head">
          <div class="type-tabs" id="irpf-year-tabs" role="tablist" aria-label="Ejercicio fiscal">
            ${yearsDesc.map(y=>`<button type="button" role="tab" class="type-tab${y.year === selectedYear ? ' active' : ''}" data-year="${y.year}" aria-selected="${y.year === selectedYear}">${y.year}</button>`).join('')}
          </div>
          <span class="row-sub">${esc(IRPF.regime)}</span>
        </div>
        <div id="irpf-year-view"></div>
      </div>` : `
      <div class="card">
        <p class="footnote" style="margin-top:0;">Todavía no hay ventas ni dividendos registrados en ningún ejercicio fiscal. Abajo puedes consultar tus lotes FIFO abiertos y simular el impacto fiscal de una venta hoy.</p>
      </div>`;

    body.innerHTML = `
      ${alertsHtml.length ? `<div class="irpf-alerts">${alertsHtml.join('')}</div>` : ''}
      ${yearsCardHtml}
      ${simCardHtml}
      <p class="footnote"><b>Aviso orientativo (España · territorio común):</b> esta simulación aplica el método <b>FIFO global por ISIN</b> uniendo DEGIRO e Interactive Brokers (art. 37.2 LIRPF), la <b>regla antiaplicación de los 2 meses</b> sobre pérdidas (art. 33.5.f LIRPF), la compensación cruzada del <b>25 %</b> y el arrastre durante <b>4 ejercicios</b> (art. 49 LIRPF), y la escala del ahorro estatal + autonómica (2023–2024 hasta 28 %; desde 2025 hasta 30 %). Los intereses pagados por saldo deudor no son deducibles. No incluye rentas del ahorro externas a esta cartera ni normativa foral (País Vasco y Navarra) y no sustituye el asesoramiento fiscal ni los datos oficiales de la AEAT.</p>`;

    function renderYear(year){
      const y = IRPF.years.find(x=>x.year === year);
      const view = $('irpf-year-view');
      if (!y || !view) return;
      const topBracketNote = y.year >= 2025 ? 'Escala 2025+ (19 % – 30 %)' : 'Escala 2023–2024 (19 % – 28 %)';
      const carryNote = y.carryRemainingTotal > 0
        ? `Quedan ${eur(y.carryRemainingTotal)} de saldo negativo a compensar en los 4 ejercicios siguientes`
        : (y.carryUsedOnGpp + y.carryUsedOnRcm > 0 ? `Aplicados ${eur(y.carryUsedOnGpp + y.carryUsedOnRcm)} de pérdidas de años anteriores` : topBracketNote);

      const salesTable = y.sales.length ? `
        <div class="table-scroll">
          <table>
            <thead><tr>
              <th>Fecha</th><th>Cuenta</th><th>Valor</th><th class="num">Títulos</th>
              <th class="num">Transmisión</th><th class="num">Coste FIFO</th>
              <th class="num">Resultado FIFO</th><th>Regla 2 meses</th><th class="num">Computable</th>
            </tr></thead>
            <tbody>${y.sales.map(s=>{
              let badge = '<span class="irpf-badge ok">Computable</span>';
              if (s.blockedQty > 0){
                const detail = s.triggers.map(tr=>`${tr.relation} ${isoLabel(tr.date)} (${num(tr.qty, tr.qty % 1 ? 4 : 0)} tít.)`).join(', ');
                badge = `<span class="irpf-badge warn" title="${esc(detail)}">Bloqueada (${num(s.blockedQty, s.blockedQty % 1 ? 4 : 0)} tít.)</span><div class="row-sub">${esc(detail)}</div>`;
              } else if (s.gain >= 0){
                badge = '<span class="irpf-badge muted">Ganancia</span>';
              }
              return `<tr>
                <td class="num" style="text-align:left;">${isoLabel(s.date)}</td>
                <td><span class="chip ${brokerStyle(s.account).chip}">${esc(s.account)}</span></td>
                <td><div class="row-name">${esc(s.name)}</div><div class="row-sub mono">${esc(s.isin)}</div></td>
                <td class="num">${num(s.qty, s.qty % 1 ? 4 : 0)}</td>
                <td class="num">${s.approx ? '≈ ' : ''}${eur(s.txEur)}</td>
                <td class="num">${s.approx ? '≈ ' : ''}${eur(s.costEur)}</td>
                <td class="num ${sg(s.gain) ? sg(s.gain) + '-val' : ''}">${eur(s.gain, {forceSign:true})}</td>
                <td>${badge}</td>
                <td class="num ${sg(s.computableGain) ? sg(s.computableGain) + '-val' : ''}">${eur(s.computableGain, {forceSign:true})}</td>
              </tr>`;
            }).join('')}</tbody>
          </table>
        </div>` : '<p class="footnote">No hay ventas registradas en este ejercicio.</p>';

      const libsBlock = y.liberations.length ? `
        <p class="footnote" style="margin-top:6px;"><b>Pérdidas diferidas liberadas en ${y.year} (${eur(y.lossesLiberated)}):</b> al vender los títulos que originaron el bloqueo, estas pérdidas pasan a ser computables en este ejercicio.</p>
        <div class="table-scroll">
          <table>
            <thead><tr><th>Valor</th><th>Venta origen</th><th>Compra bloqueante</th><th>Venta liberadora</th><th class="num">Títulos</th><th class="num">Pérdida liberada</th></tr></thead>
            <tbody>${y.liberations.map(l=>`<tr>
              <td class="row-name">${esc(l.name)}</td>
              <td>${isoLabel(l.originDate)}</td>
              <td>${isoLabel(l.buyDate)} (${esc(l.buyAccount)})</td>
              <td>${isoLabel(l.releaseDate)}</td>
              <td class="num">${num(l.qty, l.qty % 1 ? 4 : 0)}</td>
              <td class="num neg-val">${eur(l.amount)}</td>
            </tr>`).join('')}</tbody>
          </table>
        </div>` : '';

      const bracketsTable = `
        <div class="table-scroll">
          <table>
            <thead><tr><th>Tramo Base del Ahorro (${y.year})</th><th class="num">Base en tramo</th><th class="num">Tipo</th><th class="num">Cuota</th></tr></thead>
            <tbody>${y.brackets.map(b=>`<tr>
              <td>${esc(b.label)}</td>
              <td class="num">${eur(b.base)}</td>
              <td class="num">${b.ratePct}\u00A0%</td>
              <td class="num">${eur(b.tax)}</td>
            </tr>`).join('')}</tbody>
          </table>
        </div>`;

      const divsTable = y.dividends.length ? `
        <div class="table-scroll">
          <table>
            <thead><tr><th>Cuenta</th><th>Valor</th><th class="num">Dividendo bruto</th><th class="num">Retención origen</th></tr></thead>
            <tbody>${y.dividends.map(d=>`<tr>
              <td><span class="chip ${brokerStyle(d.account).chip}">${esc(d.account)}</span></td>
              <td class="row-name">${esc(d.name)}</td>
              <td class="num">${d.approx ? '≈ ' : ''}${eur(d.gross_eur)}</td>
              <td class="num neg-val">${eur(d.tax_eur)}</td>
            </tr>`).join('')}</tbody>
          </table>
        </div>` : '';

      view.innerHTML = `
        <div class="irpf-kpis">
          <div class="irpf-kpi">
            <div class="irpf-kpi-label">Saldo GPP (FIFO · ${y.year})</div>
            <div class="irpf-kpi-val ${sg(y.gppYear)}">${eur(y.gppYear, {forceSign:true})}</div>
            <div class="irpf-kpi-sub">${y.salesCount} ${y.salesCount === 1 ? 'venta' : 'ventas'}${y.lossesBlocked ? ` · bloqueado 2m: ${eur(y.lossesBlocked)}` : ''}${y.lossesLiberated ? ` · liberado: ${eur(y.lossesLiberated)}` : ''}</div>
          </div>
          <div class="irpf-kpi">
            <div class="irpf-kpi-label">Rend. capital mobiliario</div>
            <div class="irpf-kpi-val">${eur(y.rcmNet)}</div>
            <div class="irpf-kpi-sub">Dividendos ${eur(y.divGross)}${y.interestIncome ? ` + int. ${eur(y.interestIncome)}` : ''} · ret. origen ${eur(y.divTaxForeign)}</div>
          </div>
          <div class="irpf-kpi">
            <div class="irpf-kpi-label">Base imponible del ahorro</div>
            <div class="irpf-kpi-val">${eur(y.baseAhorro)}</div>
            <div class="irpf-kpi-sub">${carryNote}</div>
          </div>
          <div class="irpf-kpi">
            <div class="irpf-kpi-label">Cuota estimada IRPF</div>
            <div class="irpf-kpi-val">${eur(y.cuotaNetaEst)}</div>
            <div class="irpf-kpi-sub">Íntegra ${eur(y.cuotaIntegra)} (${pct(y.effectivePct, 1).replace(/^\+/,'')}) · DDI est. −${eur(y.ddiEstimated)}</div>
          </div>
        </div>

        <div class="table-scroll">
          <table class="irpf-summary-table">
            <tbody>
              <tr><td>Ganancias patrimoniales (ventas con beneficio, FIFO)</td><td class="num pos-val">${eur(y.gains, {forceSign:true})}</td></tr>
              <tr><td>Pérdidas patrimoniales brutas (ventas con pérdida, FIFO)</td><td class="num ${y.lossesGross < 0 ? 'neg-val' : ''}">${eur(y.lossesGross, {forceSign:true})}</td></tr>
              ${y.lossesBlocked ? `<tr><td>Pérdidas diferidas por regla de los 2 meses (art. 33.5.f)</td><td class="num">${eur(-y.lossesBlocked, {forceSign:true})}</td></tr>` : ''}
              ${y.lossesLiberated ? `<tr><td>Pérdidas diferidas liberadas en ${y.year}</td><td class="num neg-val">${eur(y.lossesLiberated, {forceSign:true})}</td></tr>` : ''}
              <tr><td><b>Saldo neto de ganancias y pérdidas patrimoniales (GPP)</b></td><td class="num ${sg(y.gppYear) ? sg(y.gppYear) + '-val' : ''}"><b>${eur(y.gppYear, {forceSign:true})}</b></td></tr>
              ${y.carryAvailableStart ? `<tr class="irpf-sub"><td>Pérdidas pendientes de los 4 ejercicios anteriores (aplicadas: ${eur(y.carryUsedOnGpp + y.carryUsedOnRcm)})</td><td class="num">−${eur(y.carryUsedOnGpp + y.carryUsedOnRcm)}</td></tr>` : ''}
              <tr><td>Rendimientos del capital mobiliario (dividendos brutos${y.interestIncome ? ' + intereses cobrados' : ''})</td><td class="num">${eur(y.rcmNet)}</td></tr>
              ${y.crossOffset ? `<tr class="irpf-sub"><td>Compensación cruzada con saldo negativo de GPP (límite 25 % RCM, art. 49)</td><td class="num">−${eur(y.crossOffset)}</td></tr>` : ''}
              <tr class="irpf-total"><td>Base imponible del ahorro (${y.year})</td><td class="num">${eur(y.baseAhorro)}</td></tr>
              <tr><td>Cuota íntegra del ahorro (${topBracketNote} · tipo marginal ${y.marginalPct}\u00A0%)</td><td class="num">${eur(y.cuotaIntegra)}</td></tr>
              <tr class="irpf-sub"><td>Deducción orientativa por doble imposición internacional (art. 80 · tope estándar 15 % sobre ${eur(y.divTaxForeign)} retenidos)</td><td class="num">−${eur(y.ddiEstimated)}</td></tr>
              <tr class="irpf-total"><td>Cuota neta estimada a pagar en IRPF</td><td class="num">${eur(y.cuotaNetaEst)}</td></tr>
              ${y.carryRemainingTotal ? `<tr class="irpf-sub"><td>Saldo negativo de GPP pendiente para compensar en los 4 ejercicios siguientes (${y.carryRemainingEnd.map(c=>`${c.originYear}: ${eur(c.amount)} hasta ${c.expiresYear}`).join(' · ')})</td><td class="num">${eur(y.carryRemainingTotal)}</td></tr>` : ''}
              ${y.interestPaid < 0 ? `<tr class="irpf-sub"><td>Intereses pagados por saldo deudor (informativo: no deducibles en el IRPF español)</td><td class="num">${eur(y.interestPaid)}</td></tr>` : ''}
            </tbody>
          </table>
        </div>

        <details class="irpf-details" ${y.sales.some(s=>s.blockedQty > 0) ? 'open' : ''}>
          <summary><span>Detalle de ventas FIFO y regla de los 2 meses (${y.salesCount} ${y.salesCount === 1 ? 'venta' : 'ventas'})</span></summary>
          ${salesTable}
          ${libsBlock}
        </details>

        <details class="irpf-details">
          <summary><span>Tramos de la Base del Ahorro y dividendos del ejercicio (${y.year})</span></summary>
          ${bracketsTable}
          ${divsTable}
        </details>`;
    }

    if (hasYears){
      const tabsEl = $('irpf-year-tabs');
      if (tabsEl){
        tabsEl.addEventListener('click', (ev)=>{
          const btn = ev.target.closest('[data-year]');
          if (!btn) return;
          selectedYear = Number(btn.dataset.year);
          tabsEl.querySelectorAll('[data-year]').forEach(b=>{
            const on = Number(b.dataset.year) === selectedYear;
            b.classList.toggle('active', on);
            b.setAttribute('aria-selected', on ? 'true' : 'false');
          });
          renderYear(selectedYear);
        });
      }
      renderYear(selectedYear);
    }

    // Simulador interactivo "¿Y si vendo hoy?"
    const simForm = $('irpf-sim-form');
    if (simForm){
      const isinSel = $('irpf-sim-isin');
      const qtyInp = $('irpf-sim-qty');
      const priceInp = $('irpf-sim-price');
      const feeInp = $('irpf-sim-fee');
      const dateInp = $('irpf-sim-date');
      const resBox = $('irpf-sim-result');
      const fmtIn = (n, d) => (isFinite(n) ? String(Math.round(n * Math.pow(10, d)) / Math.pow(10, d)).replace('.', ',') : '');

      function fillDefaults(){
        const p = openPos.find(x=>x.isin === isinSel.value);
        if (!p) return;
        qtyInp.value = fmtIn(p.qty, p.qty % 1 ? 4 : 0);
        const curPrice = livePriceEurByIsin.get(p.isin) || (p.costEur / p.qty);
        priceInp.value = fmtIn(curPrice, 2);
        resBox.innerHTML = '';
      }
      isinSel.addEventListener('change', fillDefaults);
      $('irpf-sim-all').addEventListener('click', ()=>{
        const p = openPos.find(x=>x.isin === isinSel.value);
        if (p) qtyInp.value = fmtIn(p.qty, p.qty % 1 ? 4 : 0);
      });
      fillDefaults();

      simForm.addEventListener('submit', async (ev)=>{
        ev.preventDefault();
        resBox.innerHTML = '<span class="row-sub">Calculando simulación FIFO…</span>';
        try {
          const qs = new URLSearchParams({
            isin: isinSel.value,
            qty: qtyInp.value.trim(),
            price_eur: priceInp.value.trim(),
            fee_eur: feeInp.value.trim() || '0',
            date: dateInp.value || STATUS.today,
          }).toString();
          const r = await api('GET', '/api/irpf/simulate?' + qs);
          const warn2m = r.blockedQty > 0
            ? `<div class="notice warn"><b>Saltaría la regla de los 2 meses:</b> ${num(r.blockedQty, r.blockedQty % 1 ? 4 : 0)} títulos quedarían bloqueados (${eur(r.blockedLoss)}) por compras recientes (${r.triggers.map(tr=>`${isoLabel(tr.date)} en ${esc(tr.account)}`).join(', ')}). Solo serían computables ahora <b>${eur(r.computableGain)}</b>.</div>`
            : (r.gain < 0 ? `<div class="notice ok"><b>Sin bloqueo actual por regla de los 2 meses:</b> la pérdida de ${eur(r.gain)} sería computable en ${r.year}, siempre que no recompres ${esc(r.name)} en los 2 meses siguientes.</div>` : '');
          const libMsg = r.liberatedNow < -0.005
            ? `<div class="notice ok"><b>Además liberarías ${eur(r.liberatedNow)}</b> de pérdidas diferidas retenidas en esos lotes.</div>` : '';
          resBox.innerHTML = `
            <div class="irpf-sim-box">
              <div class="irpf-sim-metrics">
                <div><div class="irpf-kpi-label">Transmisión neta</div><div class="irpf-kpi-val">${eur(r.txEur)}</div></div>
                <div><div class="irpf-kpi-label">Coste FIFO</div><div class="irpf-kpi-val">${eur(r.costEur)}</div></div>
                <div><div class="irpf-kpi-label">Resultado FIFO</div><div class="irpf-kpi-val ${sg(r.gain)}">${eur(r.gain, {forceSign:true})}</div></div>
                <div><div class="irpf-kpi-label">Impacto cuota ${r.year}</div><div class="irpf-kpi-val ${r.deltaCuotaNeta > 0 ? 'neg' : (r.deltaCuotaNeta < 0 ? 'pos' : '')}">${eur(r.deltaCuotaNeta, {forceSign:true})}</div><div class="irpf-kpi-sub">Base ahorro: ${eur(r.before.baseAhorro)} → ${eur(r.after.baseAhorro)}</div></div>
              </div>
              ${warn2m}${libMsg}
              <div class="row-sub" style="margin-top:8px;"><b>Lotes FIFO que saldrían:</b></div>
              <ul class="irpf-lots-list">${r.slices.map(sl=>`<li>${isoLabel(sl.buyDate)} (${esc(sl.buyAccount)}): ${num(sl.qty, sl.qty % 1 ? 4 : 0)} títulos · coste ${eur(sl.costEur)}</li>`).join('')}</ul>
            </div>`;
        } catch (err){
          resBox.innerHTML = `<div class="notice bad">${esc(err.message)}</div>`;
        }
      });
    }
  })();

  /* ================= TEXTOS QUE DEPENDEN DE LOS DATOS ================= */
  (function(){
    if (CONFIG.titular) $('eyebrow-text').textContent = `${CONFIG.titular} · Cartera personal`;
    const nTrades = behavior.quarterly.reduce((a,q)=>a+q.n_trades, 0);
    const lastClose = behavior.episodes.map(e=>e.close).sort().pop();
    if (monthly.length) $('note-contrib').textContent = `${isoMonthLabel(monthly[0].month)} – ${isoMonthLabel(monthly[monthly.length - 1].month)} · suma de depósitos menos retiradas, mes a mes`;
    const posParts = [];
    if (HAS.ibkr && ibkr.positions.length) posParts.push(`${ibkr.positions.length} en Interactive Brokers`);
    if (HAS.degiro && degiro_open_positions.length) posParts.push(`${degiro_open_positions.length} en DEGIRO`);
    EXTRA_BROKERS.forEach(b=>{ if (b.positions_count) posParts.push(`${b.positions_count} en ${b.name}`); });
    $('note-holdings').textContent = posParts.length > 1 ? `${combined.open_positions_count} posiciones · ${posParts.join(', ')}` : `${combined.open_positions_count} posiciones`;

    const activeLabels = [];
    if (HAS.ibkr) activeLabels.push('Interactive Brokers');
    if (HAS.degiro) activeLabels.push('DEGIRO');
    EXTRA_BROKERS.forEach(b=>activeLabels.push(b.name));
    if (activeLabels.length === 1){
      $('subtitle-brokers').innerHTML = `Vista de tu cuenta de <b>${esc(activeLabels[0])}</b>`;
    } else if (activeLabels.length > 1){
      const bolds = activeLabels.map(x=>`<b>${esc(x)}</b>`);
      const joined = bolds.length > 2 ? bolds.slice(0, -1).join(', ') + ' y ' + bolds[bolds.length - 1] : bolds.join(' y ');
      $('subtitle-brokers').innerHTML = `Vista consolidada de tus cuentas de inversión — ${joined} —`;
    }

    const multiRealized = EXTRA_BROKERS.some(b=>(b.realized || []).length > 0);
    $('note-realized').textContent = multiRealized
      ? `${ALL_REALIZED.length} valores con resultado realizado entre tus cuentas`
      : `${degiro_realized.length} valores con resultado realizado, de ${combined.degiro_date_min ? isoMonthLabel(combined.degiro_date_min) : '—'} a ${lastClose ? isoMonthLabel(lastClose) : '—'}`;
    if (behavior.quarterly.length) $('note-behavior').textContent = `Solo DEGIRO · ${nTrades} operaciones, ${behavior.episodes.length} posiciones cerradas, ${isoMonthLabel(combined.degiro_date_min)} – ${isoMonthLabel(combined.degiro_date_max)}`;
    $('sources-text').innerHTML =
      (HAS.ibkr ? `<b>Interactive Brokers</b> — ${(ibkr.statements || []).length > 1 ? `${ibkr.statements.length} informes de actividad` : 'informe de actividad'} de la cuenta ${esc(ibkr.account)}, del ${isoLabel(ibkr.period_start)} al ${isoLabel(ibkr.period_end)}${ibkr.statement_generated ? `, generado el ${isoLabel(ibkr.statement_generated)}` : ''}.<br>` : '') +
      (HAS.degiro ? `<b>DEGIRO</b> — estado de cuenta, del ${isoLabel(combined.degiro_date_min)} al ${isoLabel(combined.degiro_date_max)}${combined.degiro_movements_count ? ` (${num(combined.degiro_movements_count,0)} movimientos)` : ''}.<br>` : '') +
      EXTRA_BROKERS.map(b=>`<b>${esc(b.name)}</b> — extracto CSV, del ${isoLabel(b.date_min)} al ${isoLabel(b.date_max)} (${num(b.movements_count,0)} movimientos).<br>`).join('') +
      (SOURCES.degiro || SOURCES.ibkr || SOURCES.extra ? `Los extractos importados se guardan, ya sin repetidos, en <span class="mono">data/</span>; todas las cifras se recalculan desde ellos.` : '');
  })();

  /* ================= ESTADO DE LA APLICACIÓN ================= */
  (function(){
    const git = STATUS.git || {};
    const parts = [];
    parts.push(`Datos en <span class="mono">${esc(STATUS.dataFile)}</span>`);
    if (HAS.degiro) parts.push(`DEGIRO hasta el ${isoLabel(combined.degiro_date_max)}`);
    if (HAS.ibkr) parts.push(`IBKR hasta el ${isoLabel(ibkr.period_end)}`);
    EXTRA_BROKERS.forEach(b=>parts.push(`${esc(b.name)} hasta el ${isoLabel(b.date_max)}`));
    if (HAS_MARKET_PRICED && DATA.live_meta.fetched_date) parts.push(`precios del ${esc(DATA.live_meta.fetched_date)}`);
    if (git.repo){
      parts.push(git.hash
        ? `git <span class="mono">${esc(git.hash)}</span>${git.pending ? ' · cambios sin confirmar' : ''}${git.hasRemote ? '' : ' · sin remoto'}`
        : 'git: repositorio sin commits todavía');
    } else {
      parts.push('sin repositorio git (los cambios solo dejan copia de seguridad)');
    }
    parts.push(STATUS.hasYahoo ? 'Cotizaciones: Yahoo Finance + BCE' : (STATUS.hasApiKey ? 'Alpha Vantage: clave configurada' : 'Sin fuente automática — precios a mano'));
    $('app-status').innerHTML = parts.join(' <span class="sep">·</span> ');
    // Posiciones valoradas aún al precio de su última operación (DEGIRO o brókers adicionales).
    const provisional = degiro_open_positions.concat(EXTRA_POSITIONS_ALL).filter(p=>/^Precio de (la última operación|compra del )/.test(p.live_src || ''));
    if (provisional.length){
      const n = $('price-notice');
      n.hidden = false;
      n.innerHTML = `<b>${provisional.length === 1 ? 'Una posición está valorada' : provisional.length + ' posiciones están valoradas'} al precio de su última compra o venta</b>, no al de hoy (los CSV de movimientos no traen cotizaciones en vivo): el valor y la rentabilidad no son reales hasta que pulses «Actualizar precios».`;
    }

    const pill = $('checks-pill');
    const navPill = $('topnav-checks');
    const s = CHECKS_SUMMARY;
    if (s.errors){
      pill.className = 'status-pill bad';
      pill.textContent = `✗ ${s.errors} ${s.errors === 1 ? 'comprobación falla' : 'comprobaciones fallan'}`;
      if (navPill){ navPill.className = 'topnav-pill bad'; navPill.textContent = `✗ ${s.errors}`; navPill.title = pill.textContent; }
    } else if (s.warnings){
      pill.className = 'status-pill warn';
      pill.textContent = `⚠ ${s.passed} de ${s.total} comprobaciones · ${s.warnings} ${s.warnings === 1 ? 'aviso' : 'avisos'}`;
      if (navPill){ navPill.className = 'topnav-pill warn'; navPill.textContent = `⚠ ${s.warnings}`; navPill.title = pill.textContent; }
    } else {
      pill.className = 'status-pill ok';
      pill.textContent = `✓ ${s.total} comprobaciones correctas`;
      if (navPill){ navPill.className = 'topnav-pill ok'; navPill.textContent = `✓ ${s.total}`; navPill.title = pill.textContent; }
    }
  })();

  /* ================= COMPROBACIONES ================= */
  (function(){
    const s = CHECKS_SUMMARY;
    $('note-checks').textContent = s.errors
      ? `${s.errors} de ${s.total} no cuadran`
      : `${s.passed} de ${s.total} correctas${s.warnings ? ` · ${s.warnings} ${s.warnings === 1 ? 'aviso' : 'avisos'}` : ''}`;
    const groups = [];
    CHECKS.forEach(k=>{
      let g = groups.find(x=>x.name === k.group);
      if (!g){ g = { name:k.group, items:[] }; groups.push(g); }
      g.items.push(k);
    });
    function fmtVal(v, unit){
      if (v == null || !isFinite(v)) return '—';
      return unit === '%' ? nf2.format(v) + ' %' : nf2.format(v) + ' €';
    }
    const html = groups.map(g=>{
      const bad = g.items.filter(k=>!k.ok).length;
      const errs = g.items.filter(k=>!k.ok && k.level === 'error').length;
      const badgeCls = errs ? 'bad' : (bad ? 'warn' : 'ok');
      const rows = g.items.map(k=>{
        const state = k.ok ? 'ok' : (k.level === 'error' ? 'bad' : 'warn');
        const icon = k.ok ? '✓' : (k.level === 'error' ? '✗' : '⚠');
        let right = '';
        if (k.expected != null){
          right = k.ok
            ? `<span class="check-val">${fmtVal(k.actual, k.unit)}</span>`
            : `<span class="check-val">guardado ${fmtVal(k.actual, k.unit)} · recalculado ${fmtVal(k.expected, k.unit)} · diferencia ${fmtVal(k.diff, k.unit)}</span>`;
        }
        const note = (k.note && (!k.ok || k.level !== 'error')) ? `<div class="check-note">${esc(k.note)}</div>` : '';
        const detail = k.detail ? `<div class="check-note">${esc(k.detail)}</div>` : '';
        return `<li class="check ${state}"><span class="check-icon">${icon}</span><div class="check-text"><div>${esc(k.label)}</div>${detail}${note}</div>${right}</li>`;
      }).join('');
      return `<details class="check-group" ${bad ? 'open' : ''}><summary><span class="check-group-name">${esc(g.name)}</span><span class="check-group-count ${badgeCls}">${g.items.length - bad}/${g.items.length}</span></summary><ul>${rows}</ul></details>`;
    }).join('');
    $('checks-list').innerHTML = html;
  })();

  /* ================= HISTORIAL Y DESHACER ================= */
  (function(){
    const journal = (DATA.journal || []).slice().reverse();
    const KIND = { precios:'Precios', movimiento:'Movimiento', importacion:'Extractos' };
    $('note-journal').textContent = journal.length ? `${journal.length} ${journal.length === 1 ? 'cambio registrado' : 'cambios registrados'} desde esta aplicación` : 'Todavía no hay cambios hechos desde esta aplicación';
    const t = $('journal-table');
    if (!journal.length){
      t.innerHTML = `<tbody><tr><td class="row-sub">Aquí aparecerá cada actualización de precios y cada movimiento que registres, con su fecha.</td></tr></tbody>`;
    } else {
      const rows = journal.slice(0, 40).map(j=>{
        const when = new Date(j.ts);
        const whenTxt = isNaN(when) ? '' : when.toLocaleString('es-ES', { day:'numeric', month:'short', year:'numeric', hour:'2-digit', minute:'2-digit' });
        const tipo = j.kind === 'movimiento' ? (CONFIG.movementTypes[j.type] || 'Movimiento') : (KIND[j.kind] || j.kind);
        let chipCls = 'chip-other';
        if (j.kind === 'movimiento'){
          chipCls = j.account ? brokerStyle(j.account).chip : 'chip-degiro';
        } else if (j.kind === 'importacion' && Array.isArray(j.files) && j.files.length){
          const brokers = Array.from(new Set(j.files.map(f=>f.brokerId || f.broker || '').filter(Boolean)));
          if (brokers.length === 1) chipCls = brokerStyle(brokers[0]).chip;
        }
        return `<tr><td class="num" style="text-align:left;">${esc(whenTxt)}</td><td><span class="chip ${chipCls}">${esc(tipo)}</span></td><td>${esc(j.summary)}${j.date && j.date !== localIso(when) ? ` <span class="row-sub">· con fecha ${isoLabel(j.date)}</span>` : ''}${j.superseded ? ` <span class="row-sub">· sustituido por el extracto importado después</span>` : ''}</td></tr>`;
      }).join('');
      t.innerHTML = `<thead><tr><th>Guardado</th><th>Tipo</th><th>Detalle</th></tr></thead><tbody>${rows}</tbody>`;
    }
    $('journal-note').innerHTML = `Cada guardado deja una copia del estado anterior en <span class="mono">data/backups/</span>${STATUS.git && STATUS.git.repo && STATUS.autoCommit ? ' y un commit en git con este mismo texto, así que el historial completo también está en <span class="mono">git log</span>' : ''}. «Deshacer» devuelve los datos al estado inmediatamente anterior al último guardado.`;

    const btn = $('undo-btn'), st = $('undo-status');
    if (!STATUS.canUndo){ btn.disabled = true; btn.title = 'No hay ningún cambio que deshacer'; }
    let armed = false, timer = null;
    btn.addEventListener('click', async ()=>{
      if (!armed){
        armed = true;
        btn.textContent = '¿Seguro? Pulsa otra vez para deshacer';
        timer = setTimeout(()=>{ armed = false; btn.textContent = '↶ Deshacer el último cambio'; }, 5000);
        return;
      }
      clearTimeout(timer);
      btn.disabled = true; st.textContent = 'Deshaciendo…'; st.style.color = '';
      try {
        const r = await api('POST', '/api/undo', {});
        reloadWithToast(r.saved);
      } catch (err){
        st.textContent = err.message; st.style.color = 'var(--critical)';
        btn.disabled = false; armed = false; btn.textContent = '↶ Deshacer el último cambio';
      }
    });
  })();

  /* ================= AVISO TRAS GUARDAR ================= */
  function reloadWithToast(saved){
    let msg = saved && saved.summary ? saved.summary : 'Guardado';
    const c = saved && saved.commit;
    if (c && c.done) msg += ` · commit ${c.hash}${c.pushed ? ' (subido a GitHub)' : ''}${c.pushError ? ' (no se pudo subir: ' + c.pushError + ')' : ''}`;
    try { sessionStorage.setItem('cartera:toast', msg); } catch (e) { /* sin almacenamiento: se recarga sin aviso */ }
    location.reload();
  }
  (function(){
    let msg = null;
    try { msg = sessionStorage.getItem('cartera:toast'); sessionStorage.removeItem('cartera:toast'); } catch (e) { /* nada */ }
    if (!msg) return;
    const t = $('toast');
    t.textContent = '✓ ' + msg;
    t.classList.add('show');
    setTimeout(()=>t.classList.remove('show'), 7000);
  })();

  function parseNum(str){
    if (typeof str === 'number') return isFinite(str) ? str : NaN;
    if (str == null) return NaN;
    let s = String(str).trim().replace(/[\s\u00A0]+/g, '');
    if (!s) return NaN;
    let sign = 1;
    if (s.startsWith('-')) { sign = -1; s = s.slice(1); }
    else if (s.startsWith('+')) { s = s.slice(1); }
    if (!/^\d[\d.,]*$/.test(s) || /[.,]{2}|[.,]$/.test(s)) return NaN;

    const hasComma = s.includes(',');
    const hasDot = s.includes('.');
    if (hasComma && hasDot){
      if (s.lastIndexOf(',') > s.lastIndexOf('.')){
        const parts = s.split(',');
        if (parts.length !== 2 || !/^\d{1,3}(\.\d{3})+$/.test(parts[0])) return NaN;
        s = parts[0].replace(/\./g, '') + '.' + parts[1];
      } else {
        const parts = s.split('.');
        if (parts.length !== 2 || !/^\d{1,3}(,\d{3})+$/.test(parts[0])) return NaN;
        s = parts[0].replace(/,/g, '') + '.' + parts[1];
      }
    } else if (hasComma){
      const parts = s.split(',');
      if (parts.length === 2){
        s = parts[0] + '.' + parts[1];
      } else if (/^\d{1,3}(,\d{3})+$/.test(s)){
        s = s.replace(/,/g, '');
      } else {
        return NaN;
      }
    } else if (hasDot){
      const parts = s.split('.');
      if (parts.length > 2){
        if (!/^\d{1,3}(\.\d{3})+$/.test(s)) return NaN;
        s = s.replace(/\./g, '');
      } else if (parts[1] === '000' && parts[0] !== '0' && parts[0].length <= 3){
        s = parts[0] + parts[1];
      }
    }
    const n = Number(s);
    return isFinite(n) ? sign * n : NaN;
  }
  function sleep(ms){ return new Promise(r=>setTimeout(r, ms)); }
  function bindModal(overlay, closeFn){
    let lastFocus = null;
    const origClose = closeFn;
    const wrappedClose = () => {
      origClose();
      if (lastFocus && typeof lastFocus.focus === 'function'){ try { lastFocus.focus(); } catch (e) { /* ya no existe */ } }
      lastFocus = null;
    };
    const obs = new MutationObserver(()=>{
      if (overlay.style.display !== 'none' && !lastFocus) lastFocus = document.activeElement;
    });
    obs.observe(overlay, { attributes:true, attributeFilter:['style'] });
    overlay.addEventListener('mousedown', (ev)=>{ if (ev.target === overlay) wrappedClose(); });
    document.addEventListener('keydown', (ev)=>{ if (ev.key === 'Escape' && overlay.style.display !== 'none') wrappedClose(); });
  }

  /* ================= ACTUALIZAR PRECIOS (Alpha Vantage con tu clave + entrada manual) ================= */
  (function(){
    const overlay = $('price-modal-overlay');
    const openBtn = $('open-price-modal');
    const saveBtn = $('modal-save');
    const retryBtn = $('modal-retry');
    const statusEl = $('modal-status');
    const fxWrap = $('fx-inputs');
    const degWrap = $('degiro-price-inputs');
    const degSec = $('degiro-price-section');
    const extraPriceWrap = $('extra-price-sections');

    // Lista unificada de posiciones que requieren precio de mercado (DEGIRO + brókers adicionales)
    const MARKET_POS = degiro_open_positions.map((p)=>({ broker:'degiro', brokerName:'DEGIRO', p }))
      .concat(EXTRA_BROKERS.flatMap(b=>(b.positions || []).map(p=>({ broker:b.id, brokerName:b.name, p }))));
    if (EXTRA_POSITIONS_ALL.length && $('price-modal-title')){
      $('price-modal-title').textContent = 'Actualizar precios de mercado';
    }

    const avMap = () => CONFIG.symbols || {};
    const canAuto = !!(STATUS.hasYahoo || STATUS.hasApiKey);
    const fxStored = DATA.live_meta.fx || {};
    function posSymKey(p){ return (p && (p.isin || p.ticker)) || ''; }
    function rowCur(p){ const k = posSymKey(p); const av = canAuto && k ? avMap()[k] : null; return av ? av.cur : (p.live_price_cur || p.last_price_cur); }
    function getFxCurrencies(){
      return Array.from(new Set(Object.keys(fxStored).concat(MARKET_POS.map(it=>rowCur(it.p)))))
        .filter(c=>c && c !== 'EUR').sort();
    }
    function getAutoFx(){
      if (!canAuto) return [];
      const active = new Set(MARKET_POS.map(it=>rowCur(it.p)).concat(CONFIG.autoFx || []));
      return getFxCurrencies().filter(c=>active.has(c));
    }

    function updateIntro(){
      const map = avMap();
      const manualNames = MARKET_POS.filter(it=>!map[posSymKey(it.p)]).map(it=>it.p.name);
      $('price-modal-intro').innerHTML = canAuto
        ? `Los extractos de movimientos no traen cotizaciones en vivo, así que al abrir esta ventana la aplicación las busca automáticamente en ${STATUS.hasYahoo ? 'Yahoo Finance y el BCE (sin clave)' : 'Alpha Vantage'} (marcadas <span class="auto-badge">auto</span>).${manualNames.length ? ` Sin símbolo configurado y, por tanto, a mano (puedes usar «Buscar» junto a cada posición): <b>${manualNames.slice(0, 8).map(esc).join(', ')}${manualNames.length > 8 ? '…' : ''}</b>.` : ''} Al guardar se recalculan el valor, las plusvalías, los totales y la TIR. No afecta a Interactive Brokers.`
        : `No hay clave de Alpha Vantage configurada, así que los precios se introducen a mano: escribe la última cotización de cada valor en la divisa indicada y revisa los tipos de cambio. Al guardar se recalculan el valor, las plusvalías, los totales y la TIR. No afecta a Interactive Brokers.
         <span class="key-box"><b>¿Quieres que los busque sola?</b> Pide una clave gratuita en alphavantage.co/support/#api-key y pégala aquí. Se guarda solo en este ordenador (archivo <span class="mono">.env</span>, que no se sube a GitHub).
         <span class="key-row"><input type="password" id="av-key-input" placeholder="Clave de Alpha Vantage" autocomplete="off" spellcheck="false" aria-label="Clave de Alpha Vantage"><button type="button" class="btn-secondary" id="av-key-save">Guardar clave</button></span><span id="av-key-status" class="key-status"></span></span>`;
      const keyBtn = $('av-key-save');
      if (keyBtn){
        keyBtn.addEventListener('click', async ()=>{
          const st = $('av-key-status');
          st.style.color = ''; st.textContent = 'Guardando…'; keyBtn.disabled = true;
          try {
            await api('POST', '/api/apikey', { key: $('av-key-input').value.trim() });
            try { sessionStorage.setItem('cartera:toast', 'Clave guardada: pulsa «Actualizar precios» para buscarlos automáticamente'); } catch (e) { /* sin aviso */ }
            location.reload();
          } catch (err){
            st.textContent = err.message; st.style.color = 'var(--critical)'; keyBtn.disabled = false;
          }
        });
      }
    }
    updateIntro();

    let autoFetchedIdx = new Set();
    let autoFetchedFx = new Set();
    let fetchInFlight = false;
    let runId = 0;

    function captureDrafts(){
      const fxVals = new Map();
      const fxStatuses = new Map();
      fxWrap.querySelectorAll('input[data-fx]').forEach(inp=>{
        if (inp.value !== '') fxVals.set(inp.dataset.fx, inp.value);
      });
      fxWrap.querySelectorAll('[data-fx-status]').forEach(st=>{
        fxStatuses.set(st.dataset.fxStatus, { text: st.textContent, color: st.style.color, title: st.title });
      });
      const posVals = new Map();
      const posStatuses = new Map();
      overlay.querySelectorAll('input[data-pos-idx]').forEach(inp=>{
        posVals.set(Number(inp.dataset.posIdx), { val: inp.value, cur: inp.dataset.cur, disabled: inp.disabled });
      });
      overlay.querySelectorAll('[data-pos-status]').forEach(st=>{
        posStatuses.set(Number(st.dataset.posStatus), { text: st.textContent, color: st.style.color, title: st.title });
      });
      return { fxVals, fxStatuses, posVals, posStatuses };
    }

    function openSymEditor(idx, message, isError){
      const symBox = overlay.querySelector(`[data-pos-symbox="${idx}"]`);
      const editBtn = overlay.querySelector(`[data-pos-edit="${idx}"]`);
      if (!symBox) return;
      symBox.hidden = false;
      if (editBtn) editBtn.setAttribute('aria-expanded', 'true');
      const st = symBox.querySelector('.av-sym-status');
      if (st && message){
        st.textContent = message;
        st.style.color = isError ? 'var(--critical)' : '';
      }
    }

    function buildInputs(opts){
      opts = opts || {};
      const drafts = opts.drafts || null;
      const fxList = getFxCurrencies();
      const autoFxList = getAutoFx();
      const map = avMap();
      fxWrap.innerHTML = '';
      fxList.forEach(cur=>{
        const auto = autoFxList.includes(cur);
        const row = document.createElement('div');
        row.className = 'fx-row';
        row.innerHTML = `<label for="fx-${cur}">${cur}${auto ? ' <span class="auto-badge">auto</span>' : ''}</label>`;
        const inp = document.createElement('input');
        inp.type = 'number'; inp.step = '0.0001'; inp.min = '0'; inp.id = 'fx-' + cur;
        inp.dataset.fx = cur;
        const draftVal = drafts && drafts.fxVals.has(cur) ? drafts.fxVals.get(cur) : null;
        inp.value = draftVal != null ? draftVal : (fxStored[cur] != null ? fxStored[cur] : '');
        if (auto && !(drafts && !autoFetchedFx.has(cur) && draftVal != null)) inp.disabled = true;
        row.appendChild(inp);
        if (auto){
          const st = document.createElement('span');
          st.className = 'fetch-status'; st.dataset.fxStatus = cur;
          const prevSt = drafts && drafts.fxStatuses.get(cur);
          if (prevSt){ st.textContent = prevSt.text; st.style.color = prevSt.color; st.title = prevSt.title; }
          row.appendChild(st);
        }
        fxWrap.appendChild(row);
      });

      function renderPosRow(target, it, idx){
        const p = it.p;
        const symKey = posSymKey(p);
        const savedSym = symKey ? map[symKey] : null;
        const avInfo = canAuto ? savedSym : null;
        const hasSymbol = !!savedSym;
        const knownCur = p.live_price_cur || p.last_price_cur;
        const cur = rowCur(p);
        const price = (p.live_price != null ? p.live_price : p.last_price);
        const prefill = cur === knownCur ? price : null;
        const draft = drafts && drafts.posVals.get(idx);
        const row = document.createElement('div');
        row.className = 'price-row';
        const badgeHtml = hasSymbol
          ? ` <span class="auto-badge">${canAuto ? 'auto · ' : ''}${esc(savedSym.label || savedSym.symbol)}</span><button type="button" class="av-edit-btn" data-pos-edit="${idx}" title="Cambiar o quitar el ticker" aria-expanded="false">✎ Cambiar</button>`
          : '';
        row.innerHTML = `<div class="price-row-name">${esc(p.name)} <span class="row-sub">${esc(cur)}</span>${badgeHtml}</div>`;
        const inputsWrap = document.createElement('div');
        inputsWrap.className = 'price-row-inputs';
        const inp = document.createElement('input');
        inp.type = 'number'; inp.step = '0.0001'; inp.min = '0';
        inp.setAttribute('aria-label', `Precio de ${p.name} en ${cur}`);
        inp.dataset.posIdx = idx;
        inp.dataset.cur = cur;
        if (opts.quoteOverride && opts.quoteOverride.idx === idx){
          inp.value = opts.quoteOverride.price;
        } else if (draft && draft.cur === cur && draft.val !== ''){
          inp.value = draft.val;
        } else {
          inp.value = prefill != null ? prefill : '';
        }
        if (avInfo){
          if (opts.enableManualIdx === idx) inp.disabled = false;
          else if (draft && draft.cur === cur && !draft.disabled && !autoFetchedIdx.has(idx) && !(opts.quoteOverride && opts.quoteOverride.idx === idx)) inp.disabled = false;
          else inp.disabled = true;
        }
        inputsWrap.appendChild(inp);
        if (avInfo){
          const st = document.createElement('span');
          st.className = 'fetch-status'; st.dataset.posStatus = idx;
          if (opts.quoteOverride && opts.quoteOverride.idx === idx){
            st.textContent = '✓'; st.style.color = 'var(--good)'; st.title = '';
          } else if (drafts && drafts.posStatuses.has(idx)){
            const prevSt = drafts.posStatuses.get(idx);
            st.textContent = prevSt.text; st.style.color = prevSt.color; st.title = prevSt.title;
          }
          inputsWrap.appendChild(st);
        }
        row.appendChild(inputsWrap);

        if (symKey){
          const symBox = document.createElement('div');
          symBox.className = 'av-sym-box';
          symBox.dataset.posSymbox = idx;
          symBox.hidden = hasSymbol && opts.openEditorIdx !== idx;
          const initSym = savedSym ? savedSym.symbol : '';
          const initCur = (savedSym && savedSym.cur) || cur;
          symBox.innerHTML = `
            <div class="av-sym-controls">
              <input type="text" class="av-sym-input" value="${esc(initSym)}" placeholder="${STATUS.hasYahoo ? 'Ticker Yahoo Finance (ej. MSFT, ASML.AS)' : 'Ticker Alpha Vantage (ej. VRT)'}" maxlength="15" autocomplete="off" spellcheck="false" aria-label="Ticker para ${esc(p.name)}">
              <input type="text" class="av-cur-input" value="${esc(initCur)}" maxlength="3" autocomplete="off" spellcheck="false" aria-label="Divisa del ticker">
              <button type="button" class="btn-mini av-detect-btn">Autodetectar</button>
              <button type="button" class="btn-mini btn-mini-primary av-save-btn">Guardar</button>
              ${hasSymbol ? '<button type="button" class="btn-mini btn-mini-danger av-remove-btn">Quitar (manual)</button>' : ''}
              <span class="av-sym-status"></span>
            </div>
            <div class="av-candidates" hidden></div>`;
          const symInp = symBox.querySelector('.av-sym-input');
          const curInp = symBox.querySelector('.av-cur-input');
          const detectBtn = symBox.querySelector('.av-detect-btn');
          const saveSymBtn = symBox.querySelector('.av-save-btn');
          const removeSymBtn = symBox.querySelector('.av-remove-btn');
          const symStatus = symBox.querySelector('.av-sym-status');
          const candWrap = symBox.querySelector('.av-candidates');
          const editBtn = row.querySelector('.av-edit-btn');

          if (editBtn){
            if (!symBox.hidden) editBtn.setAttribute('aria-expanded', 'true');
            editBtn.addEventListener('click', ()=>{
              const nextOpen = symBox.hidden;
              symBox.hidden = !nextOpen;
              editBtn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
              if (nextOpen) symInp.focus();
            });
          }

          detectBtn.addEventListener('click', async ()=>{
            detectBtn.disabled = true;
            symStatus.style.color = '';
            symStatus.textContent = 'Buscando…';
            candWrap.innerHTML = '';
            candWrap.hidden = true;
            try {
              const r = await api('GET', '/api/symbol-search?q=' + encodeURIComponent(p.name) + '&cur=' + encodeURIComponent(cur) + (p.isin ? '&isin=' + encodeURIComponent(p.isin) : ''));
              if (r.best){
                symInp.value = r.best.symbol;
                if (r.best.currency) curInp.value = r.best.currency;
                symStatus.style.color = 'var(--good)';
                symStatus.textContent = `Sugerido: ${r.best.symbol} (${r.best.currency || cur})`;
              } else {
                symStatus.textContent = STATUS.hasYahoo ? 'Sin resultados en Yahoo Finance' : 'Sin resultados en Alpha Vantage';
              }
              if (Array.isArray(r.matches) && r.matches.length > 1){
                r.matches.slice(0, 5).forEach(m=>{
                  const b = document.createElement('button');
                  b.type = 'button';
                  b.className = 'av-cand-btn';
                  b.textContent = `${m.symbol} · ${m.currency || '?'} · ${m.name}`;
                  b.addEventListener('click', ()=>{
                    symInp.value = m.symbol;
                    if (m.currency) curInp.value = m.currency;
                    symStatus.style.color = '';
                    symStatus.textContent = `Seleccionado: ${m.symbol}`;
                  });
                  candWrap.appendChild(b);
                });
                candWrap.hidden = false;
              }
            } catch (err){
              symStatus.style.color = 'var(--critical)';
              symStatus.textContent = err.message;
            } finally {
              detectBtn.disabled = false;
            }
          });

          saveSymBtn.addEventListener('click', async ()=>{
            const sym = symInp.value.trim().toUpperCase();
            const symCur = (curInp.value.trim() || cur).toUpperCase();
            if (!sym){
              symStatus.style.color = 'var(--critical)';
              symStatus.textContent = 'Escribe un ticker primero.';
              symInp.focus();
              return;
            }
            saveSymBtn.disabled = true;
            if (removeSymBtn) removeSymBtn.disabled = true;
            symStatus.style.color = '';
            symStatus.textContent = canAuto ? (STATUS.hasYahoo ? 'Comprobando en Yahoo Finance…' : 'Comprobando en Alpha Vantage…') : 'Guardando…';
            try {
              const payload = p.isin
                ? { isin: p.isin, symbol: sym, cur: symCur, label: sym }
                : { key: symKey, symbol: sym, cur: symCur, label: sym };
              const r = await api('POST', '/api/symbols', payload);
              CONFIG.symbols = r.symbols;
              if (symCur !== 'EUR' && Array.isArray(CONFIG.autoFx) && !CONFIG.autoFx.includes(symCur)){
                CONFIG.autoFx.push(symCur);
              }
              const prevDrafts = captureDrafts();
              updateIntro();
              if (r.quote && r.quote.price > 0){
                autoFetchedIdx.add(idx);
                buildInputs({ drafts: prevDrafts, quoteOverride: { idx, price: r.quote.price } });
                statusEl.style.color = 'var(--good)';
                statusEl.textContent = `Símbolo ${r.symbol} guardado y cotización actualizada (${r.quote.price} ${r.cur}).`;
                // Si la divisa del símbolo es nueva y aún no tiene FX, la consultamos sin repetir todo.
                if (canAuto && symCur !== 'EUR' && !autoFetchedFx.has(symCur)){
                  const fxInp = fxWrap.querySelector(`input[data-fx="${symCur}"]`);
                  const fxSt = fxWrap.querySelector(`[data-fx-status="${symCur}"]`);
                  if (fxInp && (!fxInp.value || fxInp.disabled)){
                    if (fxSt){ fxSt.textContent = '⏳'; fxSt.style.color = ''; }
                    try {
                      const fxRes = await api('GET', '/api/fx?currency=' + encodeURIComponent(symCur));
                      fxInp.value = fxRes.rate;
                      autoFetchedFx.add(symCur);
                      if (fxSt){ fxSt.textContent = '✓'; fxSt.style.color = 'var(--good)'; fxSt.title = ''; }
                    } catch (fxErr){
                      if (fxSt){ fxSt.textContent = '✗'; fxSt.style.color = 'var(--critical)'; fxSt.title = fxErr.message; }
                      enableManual(fxInp);
                    }
                  }
                }
              } else {
                autoFetchedIdx.delete(idx);
                buildInputs({ drafts: prevDrafts, enableManualIdx: idx });
                if (r.warning){
                  statusEl.style.color = 'var(--degiro)';
                  statusEl.textContent = `Símbolo ${r.symbol} guardado (aviso: ${r.warning}). Puedes introducir el precio a mano o reintentar más tarde.`;
                } else {
                  statusEl.style.color = 'var(--good)';
                  statusEl.textContent = `Símbolo ${r.symbol} guardado.`;
                }
              }
            } catch (err){
              symStatus.style.color = 'var(--critical)';
              symStatus.textContent = err.message;
              saveSymBtn.disabled = false;
              if (removeSymBtn) removeSymBtn.disabled = false;
            }
          });

          if (removeSymBtn){
            removeSymBtn.addEventListener('click', async ()=>{
              removeSymBtn.disabled = true;
              saveSymBtn.disabled = true;
              symStatus.style.color = '';
              symStatus.textContent = 'Quitando símbolo…';
              try {
                const delPayload = p.isin ? { isin: p.isin } : { key: symKey };
                const r = await api('DELETE', '/api/symbols', delPayload);
                CONFIG.symbols = r.symbols;
                autoFetchedIdx.delete(idx);
                const prevDrafts = captureDrafts();
                prevDrafts.posStatuses.delete(idx);
                updateIntro();
                buildInputs({ drafts: prevDrafts, enableManualIdx: idx });
                statusEl.style.color = '';
                statusEl.textContent = `${p.name}: símbolo quitado; el precio pasa a introducirse a mano.`;
              } catch (err){
                symStatus.style.color = 'var(--critical)';
                symStatus.textContent = err.message;
                removeSymBtn.disabled = false;
                saveSymBtn.disabled = false;
              }
            });
          }

          row.appendChild(symBox);
        }

        target.appendChild(row);
      }

      degWrap.innerHTML = '';
      if (degSec) degSec.hidden = !degiro_open_positions.length;
      if (extraPriceWrap) extraPriceWrap.innerHTML = '';
      const extraContainers = new Map();
      MARKET_POS.forEach((it, idx)=>{
        if (it.broker === 'degiro'){
          renderPosRow(degWrap, it, idx);
        } else if (extraPriceWrap){
          let grid = extraContainers.get(it.broker);
          if (!grid){
            const sec = el('div', 'modal-section');
            sec.innerHTML = `<h4>Posiciones ${esc(it.brokerName)}</h4>`;
            grid = el('div', 'price-input-grid');
            sec.appendChild(grid);
            extraPriceWrap.appendChild(sec);
            extraContainers.set(it.broker, grid);
          }
          renderPosRow(grid, it, idx);
        }
      });
    }

    // Índices de referencia: se consulta su último cierre para que la gráfica de comparación
    // tenga los mismos días que tus valores. Solo se muestran; no entran en el guardado.
    const benchWrap = $('bench-price-inputs');
    const BENCH_LIST = canAuto ? (CONFIG.benchmarks || []) : [];
    function buildBenchRows(){
      benchWrap.innerHTML = '';
      $('bench-price-section').hidden = !BENCH_LIST.length;
      BENCH_LIST.forEach((b,i)=>{
        const row = document.createElement('div');
        row.className = 'price-row';
        row.innerHTML = `<div class="price-row-name">${esc(b.name)} <span class="row-sub">${esc(b.cur)}</span> <span class="auto-badge">auto · ${esc(b.symbol)}</span></div>
          <div class="price-row-inputs"><input type="number" disabled data-bench-idx="${i}" aria-label="Último cierre de ${esc(b.name)}"><span class="fetch-status" data-bench-status="${i}"></span></div>`;
        benchWrap.appendChild(row);
      });
    }

    function enableManual(inp){ if (inp && inp.dataset.benchIdx == null) inp.disabled = false; }
    function enableAllManual(){
      overlay.querySelectorAll('input[data-pos-idx]').forEach(enableManual);
      fxWrap.querySelectorAll('input').forEach(enableManual);
    }

    function classifyError(err){
      const code = err && err.code;
      const msg = (err && err.message) || 'error desconocido';
      if (code === 'network') return { abort:true, hint:msg, banner:'Sin conexión a internet — completa los precios a mano o pulsa «Reintentar automático» cuando vuelvas a tener conexión.' };
      if (code === 'rate_limited') return { abort:true, hint:msg, banner:'Se alcanzó el límite de consultas gratuitas de Alpha Vantage — completa a mano o reintenta más tarde.' };
      if (code === 'bad_key' || code === 'no_api_key') return { abort:true, hint:msg, banner:'Alpha Vantage no acepta la clave — revisa ALPHAVANTAGE_API_KEY en el archivo .env. Mientras tanto puedes completar a mano.' };
      if (code === 'server_down') return { abort:true, hint:msg, banner:msg };
      return { abort:false, hint:msg, banner:null };
    }

    function buildQueue(){
      const q = [];
      const map = avMap();
      getAutoFx().forEach(cur=>{
        q.push({
          statusEl: () => fxWrap.querySelector(`[data-fx-status="${cur}"]`),
          inputEl: () => fxWrap.querySelector(`input[data-fx="${cur}"]`),
          run: async () => { const r = await api('GET', '/api/fx?currency=' + encodeURIComponent(cur)); return { value:r.rate, cached:!!r.cached }; },
          onSuccess: () => autoFetchedFx.add(cur),
        });
      });
      MARKET_POS.forEach((it,i)=>{
        const avInfo = map[posSymKey(it.p)];
        if (!avInfo) return;
        q.push({
          posIdx: i,
          statusEl: () => overlay.querySelector(`[data-pos-status="${i}"]`),
          inputEl: () => overlay.querySelector(`input[data-pos-idx="${i}"]`),
          run: async () => { const r = await api('GET', '/api/quote?symbol=' + encodeURIComponent(avInfo.symbol)); return { value:r.price, cached:!!r.cached }; },
          onSuccess: () => autoFetchedIdx.add(i),
        });
      });
      BENCH_LIST.forEach((b,i)=>{
        q.push({
          optional: true,
          statusEl: () => benchWrap.querySelector(`[data-bench-status="${i}"]`),
          inputEl: () => benchWrap.querySelector(`input[data-bench-idx="${i}"]`),
          run: async () => { const r = await api('GET', '/api/indices/daily?symbol=' + encodeURIComponent(b.symbol)); return { value:r.price, cached:!!r.cached }; },
          onSuccess: () => {},
        });
      });
      return q;
    }

    async function runAutoFetch(){
      if (fetchInFlight) return;
      autoFetchedIdx = new Set();
      autoFetchedFx = new Set();
      statusEl.style.color = '';
      if (!canAuto){
        statusEl.textContent = 'Sin clave de Alpha Vantage: introduce los precios a mano.';
        retryBtn.style.display = 'none';
        return;
      }
      fetchInFlight = true;
      retryBtn.disabled = true;
      const myRun = ++runId;
      const missingSyms = STATUS.hasYahoo && MARKET_POS.some(it=>{ const k = posSymKey(it.p); return k && !avMap()[k]; });
      if (missingSyms){
        statusEl.textContent = 'Detectando tickers en Yahoo Finance…';
        try {
          const det = await api('POST', '/api/symbols/autodetect', {});
          if (myRun !== runId) { fetchInFlight = false; retryBtn.disabled = false; return; }
          if (det && det.symbols && Object.keys(det.detected || {}).length){
            CONFIG.symbols = det.symbols;
            buildInputs({ preserveDrafts: true });
          }
        } catch (_) { /* continuar con los que ya tengan ticker */ }
      }
      statusEl.textContent = 'Buscando precios y tipos de cambio…';
      const queue = buildQueue();
      const needed = queue.filter(it=>!it.optional).length;
      let ok = 0, fail = 0, optFail = 0, aborted = false, abortBanner = '';

      for (const item of queue){
        if (myRun !== runId) break; // la ventana se cerró y se volvió a abrir
        const st = item.statusEl();
        const inp = item.inputEl();
        if (aborted){
          if (st){ st.textContent = '—'; st.title = 'Omitido'; }
          enableManual(inp);
          continue;
        }
        if (st){ st.textContent = '⏳'; st.style.color = ''; }
        let cached = false;
        try {
          const r = await item.run();
          if (myRun !== runId) break;
          inp.value = r.value;
          cached = r.cached;
          item.onSuccess();
          if (st){ st.textContent = '✓'; st.style.color = 'var(--good)'; st.title = ''; }
          if (!item.optional) ok++;
        } catch(err){
          const c = classifyError(err);
          if (st){ st.textContent = '✗'; st.style.color = 'var(--critical)'; st.title = c.hint; }
          enableManual(inp);
          if (item.posIdx != null && !c.abort){
            openSymEditor(item.posIdx, `${c.hint} Cambia el ticker o pulsa «Quitar (manual)».`, true);
          }
          if (item.optional){ optFail++; if (c.abort) aborted = true; }
          else { fail++; if (c.abort){ aborted = true; abortBanner = c.banner; } }
        }
        if (!cached && !aborted) await sleep(STATUS.hasYahoo ? 150 : (CONFIG.delayMs || 1300));
      }
      if (myRun !== runId) return;

      const benchNote = optFail ? ' (Los índices de referencia no se han podido consultar: la gráfica de comparación se queda con sus últimos datos.)' : '';
      if (abortBanner){
        statusEl.textContent = `${abortBanner} (${ok} de ${needed} obtenidos automáticamente.)`;
        statusEl.style.color = 'var(--critical)';
      } else if (fail > 0){
        statusEl.textContent = `${ok} de ${needed} obtenidos automáticamente; ${fail} sin datos — complétalos a mano o reintenta.${benchNote}`;
      } else {
        statusEl.textContent = `${ok} precios y tipos de cambio obtenidos automáticamente. Revisa y pulsa «Recalcular y guardar».${benchNote}`;
        statusEl.style.color = 'var(--good)';
      }
      fetchInFlight = false;
      retryBtn.disabled = false;
    }

    function openModal(){
      buildInputs();
      buildBenchRows();
      statusEl.textContent = '';
      saveBtn.disabled = false;
      overlay.style.display = 'flex';
      runAutoFetch();
    }
    function closeModal(){ overlay.style.display = 'none'; runId++; fetchInFlight = false; retryBtn.disabled = false; }

    openBtn.addEventListener('click', openModal);
    $('modal-close').addEventListener('click', closeModal);
    $('modal-cancel').addEventListener('click', closeModal);
    retryBtn.addEventListener('click', runAutoFetch);
    bindModal(overlay, closeModal);

    saveBtn.addEventListener('click', async ()=>{
      const fx = {}, fxAuto = {};
      let hasError = false;
      fxWrap.querySelectorAll('input').forEach(inp=>{
        const v = parseNum(inp.value);
        if (!isFinite(v) || v <= 0){ hasError = true; inp.style.borderColor = 'var(--critical)'; }
        else { fx[inp.dataset.fx] = v; fxAuto[inp.dataset.fx] = autoFetchedFx.has(inp.dataset.fx); inp.style.borderColor = ''; }
      });
      const prices = [];
      overlay.querySelectorAll('input[data-pos-idx]').forEach(inp=>{
        const v = parseNum(inp.value);
        if (!isFinite(v) || v <= 0){ hasError = true; inp.style.borderColor = 'var(--critical)'; return; }
        inp.style.borderColor = '';
        const idx = parseInt(inp.dataset.posIdx, 10);
        const it = MARKET_POS[idx];
        const p = it.p;
        const auto = autoFetchedIdx.has(idx);
        prices.push({ broker:it.broker, id:p.id, isin:p.isin, price:v, cur:inp.dataset.cur, auto, symbol: auto ? (avMap()[posSymKey(p)] || {}).symbol : undefined });
      });
      if (hasError){
        statusEl.textContent = 'Revisa las casillas en rojo: deben ser números mayores que 0.';
        statusEl.style.color = 'var(--critical)';
        enableAllManual();
        return;
      }
      saveBtn.disabled = true;
      statusEl.style.color = '';
      statusEl.textContent = 'Guardando…';
      try {
        const r = await api('POST', '/api/prices', { fx, fx_auto: fxAuto, prices });
        reloadWithToast(r.saved);
      } catch (err){
        statusEl.textContent = 'No se pudo guardar: ' + err.message;
        statusEl.style.color = 'var(--critical)';
        saveBtn.disabled = false;
      }
    });
  })();

  /* ================= REGISTRAR MOVIMIENTO ================= */
  (function(){
    const overlay = $('mov-modal-overlay');
    const form = $('mov-form');
    const tabs = $('mov-types');
    const fieldsEl = $('mov-fields');
    const helpEl = $('mov-help');
    const previewEl = $('mov-preview');
    const statusEl = $('mov-status');
    const saveBtn = $('mov-save');
    const fx = DATA.live_meta.fx || {};
    const positions = degiro_open_positions.slice().sort((a,b)=>a.name.localeCompare(b.name));
    const NEW = '__nuevo__', OTHER = '__otro__';

    const TYPES = Object.keys(CONFIG.movementTypes).map(k=>[k, CONFIG.movementTypes[k]]);
    const HELP = {
      compra: 'Copia los datos de la operación tal como salen en el extracto de DEGIRO. El <b>importe en EUR</b> es lo que realmente salió de tu cuenta por los títulos, sin la comisión: si el valor cotiza en otra divisa, usa el importe ya convertido que muestra DEGIRO.',
      venta: 'El resultado se calcula por coste medio, igual que el resto del panel. El <b>importe en EUR</b> es lo que entró en tu cuenta por los títulos, antes de restar la comisión.',
      dividendo: 'Indica el bruto y la retención en euros tal como quedan tras la conversión de divisa del extracto. Si el valor ya tenía dividendos, se suma a su fila.',
      aportacion: 'Dinero que ingresas en DEGIRO desde tu banco. Cuenta para las aportaciones netas y para la TIR. Los traspasos internos entre DEGIRO y la cuenta de efectivo de flatex no son aportaciones.',
      retirada: 'Dinero que sacas de DEGIRO hacia tu banco. Resta de las aportaciones netas y cuenta para la TIR.',
      comision: 'Costes que no son de compraventa: conectividad con mercados, comisiones de ADR, depósitos instantáneos… Las comisiones de una compra o una venta se indican en la propia operación, no aquí.',
      interes: 'Intereses de la cuenta de efectivo: normalmente un cargo por saldo negativo.',
    };
    let current = TYPES[0][0];

    function input(name, label, o){
      o = o || {};
      const cls = 'field' + (o.full ? ' full' : '') + (o.cls ? ' ' + o.cls : '');
      let control;
      if (o.options){
        control = `<select name="${name}" id="mov-${name}">${o.options.map(([v,t])=>`<option value="${esc(v)}"${String(o.value) === String(v) ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
      } else if (o.type === 'date'){
        control = `<input type="date" name="${name}" id="mov-${name}" value="${esc(o.value || '')}" max="${esc(STATUS.today)}"${coveredTo && name === 'fecha' ? ` min="${esc(coveredTo)}"` : ''}>`;
      } else if (o.type === 'text'){
        control = `<input type="text" name="${name}" id="mov-${name}" value="${esc(o.value || '')}" placeholder="${esc(o.placeholder || '')}" autocomplete="off"${o.maxlength ? ` maxlength="${o.maxlength}"` : ''}>`;
      } else {
        control = `<input type="text" inputmode="decimal" name="${name}" id="mov-${name}" value="${esc(o.value == null ? '' : o.value)}" placeholder="${esc(o.placeholder || '')}" autocomplete="off">`;
      }
      return `<div class="${cls}" data-field="${name}"><label for="mov-${name}">${label}</label>${control}${o.hint ? `<div class="field-hint">${o.hint}</div>` : ''}</div>`;
    }
    const get = (name) => { const e = form.elements[name]; return e ? e.value.trim() : ''; };
    const set = (name, v) => { const e = form.elements[name]; if (e) e.value = v; };
    const show = (name, on) => { const e = fieldsEl.querySelector(`[data-field="${name}"]`); if (e) e.style.display = on ? '' : 'none'; };
    const pkey = (p) => p.id || p.isin;
    const posByIsin = (code) => degiro_open_positions.find(p=>pkey(p) === code);
    const coveredTo = SOURCES.degiro ? SOURCES.degiro.date_max : null;
    const fmtInput = (n, d) => (isFinite(n) ? String(Math.round(n * Math.pow(10,d)) / Math.pow(10,d)).replace('.', ',') : '');

    function divNames(){
      const seen = new Map();
      positions.forEach(p=>seen.set(p.name.toLowerCase(), p.name));
      dividends.filter(d=>d.account === 'DEGIRO').forEach(d=>{ if (!seen.has(d.name.toLowerCase())) seen.set(d.name.toLowerCase(), d.name); });
      return Array.from(seen.values()).sort((a,b)=>a.localeCompare(b));
    }

    function renderFields(){
      const today = STATUS.today;
      const repeated = new Set(positions.map(p=>p.isin).filter((x,i,a)=>a.indexOf(x) !== i));
      const posOpts = positions.map(p=>[pkey(p), `${p.name}${repeated.has(p.isin) ? ` (línea en ${p.last_price_cur})` : ''} — ${num(p.qty, p.qty % 1 ? 4 : 0)} títulos`]);
      let h = '';
      if (current === 'compra'){
        h += input('fecha', 'Fecha de la operación', { type:'date', value:today });
        h += input('isin_sel', 'Valor', { options: posOpts.concat([[NEW, '＋ Valor nuevo…']]) });
        h += input('nombre', 'Nombre del valor', { type:'text', cls:'only-new', placeholder:'p. ej. Microsoft Corporation', maxlength:80 });
        h += input('isin', 'ISIN', { type:'text', cls:'only-new', placeholder:'12 caracteres', maxlength:12 });
        h += input('cantidad', 'Cantidad de títulos');
        h += input('precio', 'Precio por título');
        h += input('divisa', 'Divisa del precio', { type:'text', maxlength:3, placeholder:'EUR' });
        h += input('comision_eur', 'Comisión en EUR', { value:'0' });
        h += input('importe_eur', 'Importe en EUR (sin comisión)', { full:true, hint:'<span id="mov-importe-hint"></span>' });
        h += input('av_symbol', 'Símbolo en Alpha Vantage (opcional)', { type:'text', cls:'only-new', placeholder:'p. ej. MSFT', maxlength:15, hint:'<button type="button" class="link-btn" id="mov-av-detect">Autodetectar</button> <span id="mov-av-status" class="av-sym-status"></span><div id="mov-av-cands" class="av-candidates" hidden></div>Para que su precio se actualice solo. Si lo dejas vacío, se introduce a mano.' });
        h += input('av_cur', 'Divisa de ese símbolo', { type:'text', cls:'only-new', maxlength:3, placeholder:'USD' });
      } else if (current === 'venta'){
        if (!positions.length){ fieldsEl.innerHTML = '<p class="footnote">No hay posiciones abiertas que vender.</p>'; return; }
        h += input('fecha', 'Fecha de la operación', { type:'date', value:today });
        h += input('isin_sel', 'Valor', { options: posOpts });
        h += input('cantidad', 'Cantidad de títulos', { hint:'<button type="button" class="link-btn" id="mov-sell-all">Vender toda la posición</button>' });
        h += input('precio', 'Precio por título');
        h += input('divisa', 'Divisa del precio', { type:'text', maxlength:3 });
        h += input('importe_eur', 'Importe en EUR (antes de comisión)', { hint:'<span id="mov-importe-hint"></span>' });
        h += input('comision_eur', 'Comisión en EUR', { value:'0' });
        h += input('fecha_apertura', 'Fecha en que abriste la posición', { type:'date', hint:'Hace falta para el gráfico de días en cartera: el extracto original no guardó esta fecha.' });
      } else if (current === 'dividendo'){
        h += input('fecha', 'Fecha de pago', { type:'date', value:today });
        h += input('nombre_sel', 'Valor', { options: divNames().map(n=>[n,n]).concat([[OTHER, 'Otro valor…']]) });
        h += input('nombre_otro', 'Nombre del valor', { type:'text', maxlength:80 });
        h += input('divisa', 'Divisa del dividendo', { type:'text', maxlength:3 });
        h += input('bruto_nativo', 'Bruto en la divisa original');
        h += input('bruto_eur', 'Bruto en EUR', { hint:'<span id="mov-importe-hint"></span>' });
        h += input('retencion_eur', 'Retención en EUR', { value:'0' });
      } else if (current === 'aportacion' || current === 'retirada'){
        h += input('fecha', 'Fecha', { type:'date', value:today });
        h += input('importe', 'Importe en EUR');
      } else if (current === 'comision'){
        const cats = Object.keys(CONFIG.feeCategories).filter(k=>k !== 'trade').map(k=>[k, CONFIG.feeCategories[k]]);
        h += input('fecha', 'Fecha', { type:'date', value:today });
        h += input('categoria', 'Tipo de comisión', { options: cats });
        h += input('importe', 'Importe en EUR', { hint:'En positivo: se resta solo.' });
      } else if (current === 'interes'){
        h += input('fecha', 'Fecha', { type:'date', value:today });
        h += input('sentido', 'Sentido', { options: [['pagado','Pagado (cargo)'],['cobrado','Cobrado (abono)']] });
        h += input('importe', 'Importe en EUR', { hint:'En positivo.' });
      }
      fieldsEl.innerHTML = h;
      touched = {};
      syncSelection(true);
      update();
    }

    let touched = {};
    /** Ajusta lo que depende del valor elegido (campos visibles, divisa por defecto). */
    function syncSelection(resetCurrency){
      if (current === 'compra'){
        const isNew = get('isin_sel') === NEW;
        fieldsEl.querySelectorAll('.only-new').forEach(e=>{ e.style.display = isNew ? '' : 'none'; });
        if (resetCurrency){ const p = posByIsin(get('isin_sel')); set('divisa', isNew ? '' : (p ? p.last_price_cur : '')); }
      } else if (current === 'venta'){
        const p = posByIsin(get('isin_sel'));
        if (resetCurrency && p) set('divisa', p.last_price_cur);
      } else if (current === 'dividendo'){
        const other = get('nombre_sel') === OTHER;
        show('nombre_otro', other);
        if (resetCurrency){
          const name = get('nombre_sel').toLowerCase();
          const row = dividends.find(d=>d.account === 'DEGIRO' && d.name.toLowerCase() === name);
          const p = positions.find(x=>x.name.toLowerCase() === name);
          set('divisa', other ? '' : (row ? row.cur : (p ? p.last_price_cur : 'EUR')));
        }
      }
    }

    /** Sugerencias automáticas y vista previa. Solo orientativo: quien calcula es el servidor. */
    function update(){
      const cur = get('divisa').toUpperCase();
      const rate = cur === 'EUR' ? 1 : fx[cur];
      const hint = $('mov-importe-hint');
      let preview = '';

      if (current === 'compra' || current === 'venta'){
        const qty = parseNum(get('cantidad')), price = parseNum(get('precio'));
        if (!touched.importe_eur){
          set('importe_eur', (qty > 0 && price > 0 && rate > 0) ? fmtInput(qty * price / rate, 2) : '');
        }
        if (hint){
          const estimated = !touched.importe_eur && qty > 0 && price > 0;
          hint.textContent = !estimated || !cur || cur === 'EUR' ? ''
            : (rate > 0 ? `Estimado con 1 EUR = ${String(rate).replace('.', ',')} ${cur}: sustitúyelo por el importe real del extracto.`
            : `No hay tipo de cambio guardado para ${cur}: escribe el importe del extracto.`);
        }
        const importe = parseNum(get('importe_eur')), fee = parseNum(get('comision_eur')) || 0;
        const p = posByIsin(get('isin_sel'));
        if (current === 'compra' && importe > 0 && qty > 0){
          const newQty = (p ? p.qty : 0) + qty, newCost = (p ? p.cost_total : 0) + importe + fee;
          preview = `Coste de la operación <b>${eur(importe + fee)}</b> · la posición quedará en <b>${num(newQty, newQty % 1 ? 4 : 0)} títulos</b> con coste medio de <b>${eur(newCost / newQty)}</b> por título.`;
        }
        if (current === 'venta' && p){
          const full = qty > 0 && Math.abs(qty - p.qty) < 1e-9;
          show('fecha_apertura', full && !p.opened);
          if (importe > 0 && qty > 0 && qty <= p.qty + 1e-9){
            const pl = importe - fee - (full ? p.cost_total : p.cost_total * qty / p.qty);
            preview = `Resultado realizado <b class="${sg(pl)}">${eur(pl, {forceSign:true})}</b> sobre un coste medio de ${eur(p.cost_total / p.qty)} por título${full ? ' · <b>la posición queda cerrada</b>' : ` · quedarán ${num(p.qty - qty, (p.qty - qty) % 1 ? 4 : 0)} títulos`}.`;
          } else if (qty > p.qty + 1e-9){
            preview = `<span class="neg">Solo tienes ${num(p.qty, p.qty % 1 ? 4 : 0)} títulos.</span>`;
          }
        }
      } else if (current === 'dividendo'){
        const foreign = !!cur && cur !== 'EUR';
        show('bruto_nativo', foreign);
        const native = parseNum(get('bruto_nativo'));
        if (foreign && !touched.bruto_eur){
          set('bruto_eur', (native > 0 && rate > 0) ? fmtInput(native / rate, 2) : '');
        }
        if (hint){
          hint.textContent = (foreign && !touched.bruto_eur && rate > 0 && native > 0) ? `Estimado con 1 EUR = ${String(rate).replace('.', ',')} ${cur}: sustitúyelo por el importe convertido del extracto.` : '';
        }
        const gross = parseNum(get('bruto_eur')), tax = Math.abs(parseNum(get('retencion_eur')) || 0);
        if (gross > 0) preview = `Neto <b>${eur(gross - tax)}</b>${tax ? ` (retención del ${num(tax / gross * 100, 1)} %)` : ''}.`;
      } else if (current === 'aportacion' || current === 'retirada'){
        const v = parseNum(get('importe'));
        if (v > 0){
          const after = combined.degiro_contributions + (current === 'aportacion' ? v : -v);
          preview = `Aportaciones netas en DEGIRO: ${eur(combined.degiro_contributions)} → <b>${eur(after)}</b>.`;
        }
      }
      previewEl.innerHTML = preview;
      previewEl.style.display = preview ? '' : 'none';
    }

    function buildPayload(){
      const base = { tipo: current, fecha: get('fecha') };
      if (current === 'compra'){
        const isNew = get('isin_sel') === NEW;
        const p = { ...base, isin: isNew ? get('isin').toUpperCase() : get('isin_sel'), cantidad:get('cantidad'), precio:get('precio'), divisa:get('divisa').toUpperCase(), importe_eur:get('importe_eur'), comision_eur:get('comision_eur') };
        if (isNew){ p.nombre = get('nombre'); if (get('av_symbol')){ p.av_symbol = get('av_symbol').toUpperCase(); p.av_cur = (get('av_cur') || get('divisa')).toUpperCase(); } }
        return p;
      }
      if (current === 'venta'){
        const p = { ...base, isin:get('isin_sel'), cantidad:get('cantidad'), precio:get('precio'), divisa:get('divisa').toUpperCase(), importe_eur:get('importe_eur'), comision_eur:get('comision_eur') };
        if (get('fecha_apertura')) p.fecha_apertura = get('fecha_apertura');
        return p;
      }
      if (current === 'dividendo'){
        return { ...base, nombre: get('nombre_sel') === OTHER ? get('nombre_otro') : get('nombre_sel'), divisa:get('divisa').toUpperCase(), bruto_nativo:get('bruto_nativo'), bruto_eur:get('bruto_eur'), retencion_eur:get('retencion_eur') };
      }
      if (current === 'comision') return { ...base, categoria:get('categoria'), importe:get('importe') };
      if (current === 'interes') return { ...base, sentido:get('sentido'), importe:get('importe') };
      return { ...base, importe:get('importe') };
    }

    function renderTabs(){
      tabs.innerHTML = TYPES.map(([k,t])=>`<button type="button" role="tab" class="type-tab${k === current ? ' active' : ''}" data-type="${k}" aria-selected="${k === current}">${esc(t)}</button>`).join('');
      helpEl.innerHTML = (HELP[current] || '') + (coveredTo ? ` <b>Los extractos importados cubren hasta el ${isoLabel(coveredTo)}:</b> registra aquí solo lo posterior. Cuando importes un extracto que ya lo incluya, este apunte a mano se sustituye solo por el del extracto, sin duplicarse.` : '');
    }
    function markError(field){
      fieldsEl.querySelectorAll('.field.error').forEach(e=>e.classList.remove('error'));
      if (!field) return;
      const alias = { isin: get('isin_sel') === NEW ? 'isin' : 'isin_sel', nombre: current === 'dividendo' ? (get('nombre_sel') === OTHER ? 'nombre_otro' : 'nombre_sel') : 'nombre' };
      const e = fieldsEl.querySelector(`[data-field="${alias[field] || field}"]`);
      if (e){ e.classList.add('error'); const c = e.querySelector('input,select'); if (c) c.focus(); }
    }

    tabs.addEventListener('click', (ev)=>{
      const b = ev.target.closest('[data-type]');
      if (!b) return;
      current = b.dataset.type;
      statusEl.textContent = '';
      renderTabs(); renderFields();
    });
    fieldsEl.addEventListener('input', (ev)=>{
      const n = ev.target.name;
      if (n === 'importe_eur' || n === 'bruto_eur') touched[n] = ev.target.value.trim() !== '';
      if (!saveBtn.disabled && statusEl.textContent){ statusEl.textContent = ''; markError(null); }
      if (n === 'isin_sel' || n === 'nombre_sel') syncSelection(true);
      update();
    });
    fieldsEl.addEventListener('change', (ev)=>{ if (ev.target.name === 'isin_sel' || ev.target.name === 'nombre_sel'){ syncSelection(true); update(); } });
    fieldsEl.addEventListener('click', async (ev)=>{
      if (ev.target.id === 'mov-sell-all'){
        const p = posByIsin(get('isin_sel'));
        if (p){ set('cantidad', String(p.qty).replace('.', ',')); update(); }
        return;
      }
      if (ev.target.id === 'mov-av-detect'){
        const btn = ev.target;
        const st = $('mov-av-status');
        const cands = $('mov-av-cands');
        const nombre = get('nombre');
        const cur = get('divisa').toUpperCase();
        if (!nombre){
          if (st){ st.style.color = 'var(--critical)'; st.textContent = 'Escribe primero el nombre del valor.'; }
          return;
        }
        btn.disabled = true;
        if (st){ st.style.color = ''; st.textContent = 'Buscando…'; }
        if (cands){ cands.innerHTML = ''; cands.hidden = true; }
        try {
          const qs = 'q=' + encodeURIComponent(nombre) + (cur ? '&cur=' + encodeURIComponent(cur) : '');
          const r = await api('GET', '/api/symbol-search?' + qs);
          if (r.best){
            set('av_symbol', r.best.symbol);
            if (r.best.currency) set('av_cur', r.best.currency);
            if (st){ st.style.color = 'var(--good)'; st.textContent = `Sugerido: ${r.best.symbol} (${r.best.currency || cur || '?'})`; }
          } else if (st){
            st.textContent = 'Sin resultados en Alpha Vantage';
          }
          if (cands && Array.isArray(r.matches) && r.matches.length > 1){
            r.matches.slice(0, 5).forEach(m=>{
              const b = document.createElement('button');
              b.type = 'button';
              b.className = 'av-cand-btn';
              b.textContent = `${m.symbol} · ${m.currency || '?'} · ${m.name}`;
              b.addEventListener('click', ()=>{
                set('av_symbol', m.symbol);
                if (m.currency) set('av_cur', m.currency);
                if (st){ st.style.color = ''; st.textContent = `Seleccionado: ${m.symbol}`; }
              });
              cands.appendChild(b);
            });
            cands.hidden = false;
          }
        } catch (err){
          if (st){ st.style.color = 'var(--critical)'; st.textContent = err.message; }
        } finally {
          btn.disabled = false;
        }
      }
    });

    form.addEventListener('submit', async (ev)=>{
      ev.preventDefault();
      if (saveBtn.disabled) return;
      markError(null);
      saveBtn.disabled = true;
      statusEl.style.color = ''; statusEl.textContent = 'Guardando…';
      try {
        const r = await api('POST', '/api/movements', buildPayload());
        reloadWithToast(r.saved);
      } catch (err){
        statusEl.textContent = err.message;
        statusEl.style.color = 'var(--critical)';
        markError(err.field);
        saveBtn.disabled = false;
      }
    });

    function openModal(){
      statusEl.textContent = ''; saveBtn.disabled = false;
      renderTabs(); renderFields();
      overlay.style.display = 'flex';
      const first = fieldsEl.querySelector('input,select'); if (first) first.focus();
    }
    function closeModal(){ overlay.style.display = 'none'; }
    $('open-mov-modal').addEventListener('click', openModal);
    $('mov-close').addEventListener('click', closeModal);
    $('mov-cancel').addEventListener('click', closeModal);
    bindModal(overlay, closeModal);
  })();

  /* ================= IMPORTAR EXTRACTOS (MULTIBRÓKER + SMART MAPPING) ================= */
  (function(){
    const overlay = $('import-modal-overlay');
    const input = $('import-files');
    const drop = $('import-drop');
    const previewEl = $('import-preview');
    const statusEl = $('import-status');
    const saveBtn = $('import-save');
    let files = [];     // [{ name, content }]
    let mappings = {};  // { [fileIndex]: { brokerName, columns: { date, type, ... } } }
    let busy = false;

    const MAP_FIELDS = [
      ['date', 'Fecha *'],
      ['type', 'Tipo / Acción *'],
      ['isin', 'ISIN'],
      ['ticker', 'Ticker / Símbolo'],
      ['name', 'Nombre / Descripción'],
      ['qty', 'Cantidad / Títulos'],
      ['price', 'Precio'],
      ['total_eur', 'Importe total (EUR)'],
      ['cur', 'Divisa'],
      ['fee', 'Comisión'],
      ['tax', 'Retención / Impuesto'],
    ];

    function fmtRange(a, b){ return a === b ? isoLabel(a) : `${isoLabel(a)} – ${isoLabel(b)}`; }
    function delta(f){
      const d = f.after - f.before;
      if (Math.abs(d) < 0.005) return '<span class="row-sub">sin cambios</span>';
      return `<span class="${sg(d)}">${eur(d, {forceSign:true})}</span>`;
    }

    function renderSmartMapping(p){
      let h = `<div class="notice warn"><b>Formato personalizado detectado (Smart Mapping):</b> confirma qué columna corresponde a cada campo y pulsa «Aplicar mapeo y previsualizar».</div>`;
      (p.unmappedFiles || []).forEach(uf=>{
        const idx = uf.fileIndex;
        const curMap = mappings[idx] || {};
        const cols = curMap.columns || uf.suggestedMapping || {};
        const brokerVal = curMap.brokerName || uf.suggestedBrokerName || 'Otro bróker';
        const colOpts = (selected) => `<option value="">— No usar —</option>` +
          (uf.headers || []).map((hdr, ci)=>`<option value="${ci}"${selected != null && String(selected) === String(ci) ? ' selected' : ''}>${esc(hdr || ('Columna ' + (ci + 1)))}</option>`).join('');
        const sampleHead = (uf.headers || []).map(hdr=>`<th>${esc(hdr)}</th>`).join('');
        const sampleBody = (uf.sampleRows || []).map(row=>`<tr>${row.map(cell=>`<td>${esc(String(cell || '').slice(0, 36))}</td>`).join('')}</tr>`).join('');

        h += `<div class="smart-map-card" data-map-idx="${idx}">
          <div class="smart-map-head">
            <span class="smart-map-title">${esc(uf.name)} <span class="row-sub">(${num(uf.rowCount || 0, 0)} filas · separador «${esc(uf.delimiter === '\t' ? 'TAB' : uf.delimiter)}»)</span></span>
          </div>
          <div class="smart-map-grid">
            <div class="field"><label for="sm-broker-${idx}">Nombre del bróker *</label><input type="text" id="sm-broker-${idx}" data-sm-broker="${idx}" value="${esc(brokerVal)}" maxlength="48"></div>
            ${MAP_FIELDS.map(([fk, flabel])=>`<div class="field"><label for="sm-${idx}-${fk}">${flabel}</label><select id="sm-${idx}-${fk}" data-sm-col="${fk}">${colOpts(cols[fk])}</select></div>`).join('')}
          </div>
          ${sampleBody ? `<div class="smart-sample"><table><thead><tr>${sampleHead}</tr></thead><tbody>${sampleBody}</tbody></table></div>` : ''}
        </div>`;
      });
      h += `<div class="smart-map-actions">
        <span class="row-sub">Los campos con * son obligatorios; si falta Importe total, se calcula con Cantidad × Precio.</span>
        <button type="button" class="btn-primary" id="apply-smart-map">Aplicar mapeo y previsualizar</button>
      </div>`;
      previewEl.innerHTML = h;
      saveBtn.disabled = true;

      const applyBtn = $('apply-smart-map');
      if (applyBtn){
        applyBtn.addEventListener('click', ()=>{
          previewEl.querySelectorAll('.smart-map-card').forEach(card=>{
            const idx = card.dataset.mapIdx;
            const bInp = card.querySelector(`[data-sm-broker="${idx}"]`);
            const columns = {};
            card.querySelectorAll('select[data-sm-col]').forEach(sel=>{
              if (sel.value !== '') columns[sel.dataset.smCol] = Number(sel.value);
            });
            mappings[idx] = { brokerName: (bInp && bInp.value.trim()) || 'Otro bróker', columns };
          });
          preview();
        });
      }
    }

    function render(p){
      if (p.needsMapping){ renderSmartMapping(p); return; }
      const fileRows = p.files.map(f=>{
        const st = brokerStyle(f.brokerId || f.broker);
        const nuevo = f.added ? `<b>${f.added}</b> ${f.added === 1 ? 'apunte nuevo' : 'apuntes nuevos'}` : 'nada nuevo';
        const dup = f.duplicates ? ` · ${f.duplicates} ya ${f.duplicates === 1 ? 'estaba' : 'estaban'}` : '';
        return `<tr><td><span class="chip ${st.chip}">${esc(f.broker)}</span></td><td><div class="row-name">${esc(f.name)}</div><div class="row-sub">${fmtRange(f.from, f.to)}</div></td><td>${nuevo}<span class="row-sub">${dup}</span></td></tr>`;
      }).join('');
      let h = `<div class="table-scroll"><table class="import-table"><thead><tr><th>Bróker</th><th>Archivo</th><th>Contenido</th></tr></thead><tbody>${fileRows}</tbody></table></div>`;

      if (p.blocking.length){
        h += `<div class="notice bad"><b>No se puede importar todavía.</b><ul>${p.blocking.map(b=>`<li>${esc(b)}</li>`).join('')}</ul></div>`;
      } else if (p.nothingNew){
        h += `<div class="notice ok">Todo lo que traen estos archivos ya estaba importado: no hay nada que añadir.</div>`;
      }
      if (p.warnings.length){
        h += `<div class="notice warn"><b>Avisos</b><ul>${p.warnings.map(w=>`<li>${esc(w)}</li>`).join('')}</ul></div>`;
      }
      if (p.superseded.length){
        h += `<div class="notice warn"><b>${p.superseded.length === 1 ? 'Un movimiento registrado a mano queda' : p.superseded.length + ' movimientos registrados a mano quedan'} sustituido${p.superseded.length === 1 ? '' : 's'} por el extracto</b> (ya están dentro de sus fechas, así que no se duplican):<ul>${p.superseded.map(m=>`<li>${isoLabel(m.date)} — ${esc(m.summary)}</li>`).join('')}</ul></div>`;
      }
      if (!p.blocking.length && !p.nothingNew){
        const cover = [];
        if (p.degiro) cover.push(`DEGIRO del ${isoLabel(p.degiro.from)} al ${isoLabel(p.degiro.to)} (${num(p.degiro.rows,0)} movimientos)`);
        if (p.ibkr) cover.push(`IBKR del ${isoLabel(p.ibkr.from)} al ${isoLabel(p.ibkr.to)} (${p.ibkr.statements} ${p.ibkr.statements === 1 ? 'informe' : 'informes'})`);
        if (p.extra){
          Object.values(p.extra).forEach(ex=>cover.push(`${ex.name} del ${isoLabel(ex.date_min)} al ${isoLabel(ex.date_max)} (${num(ex.rows,0)} apuntes)`));
        }
        const posStat = p.totalPositions || p.positions;
        h += `<h4 class="import-h">Cómo quedan las cifras</h4><div class="table-scroll"><table class="import-table"><thead><tr><th></th><th class="num">Ahora</th><th class="num">Tras importar</th><th class="num">Cambio</th></tr></thead><tbody>` +
          p.figures.filter(f=>Math.abs(f.before) > 0.005 || Math.abs(f.after) > 0.005 || f.id === 'portfolio_value_total' || f.id === 'total_contributions').map(f=>`<tr><td>${esc(f.label)}</td><td class="num">${eur(f.before)}</td><td class="num">${eur(f.after)}</td><td class="num">${delta(f)}</td></tr>`).join('') +
          `<tr><td>Posiciones abiertas totales</td><td class="num">${posStat.before}</td><td class="num">${posStat.after}</td><td class="num">${posStat.after === posStat.before ? '<span class="row-sub">sin cambios</span>' : (posStat.after > posStat.before ? '+' : '') + (posStat.after - posStat.before)}</td></tr>` +
          `</tbody></table></div><p class="footnote">Quedará cubierto: ${esc(cover.join(' · '))}. Los precios de mercado de los extractos de movimientos no vienen en vivo: se conservan los guardados (${esc(DATA.live_meta.fetched_date || 'última operación')}); actualízalos después si quieres el valor al día.</p>`;
      }
      previewEl.innerHTML = h;
      saveBtn.disabled = !!(p.blocking.length || p.nothingNew);
    }

    async function preview(){
      if (!files.length || busy) return;
      busy = true; saveBtn.disabled = true;
      statusEl.style.color = ''; statusEl.textContent = 'Analizando los archivos CSV…';
      previewEl.innerHTML = '';
      try {
        const p = await api('POST', '/api/import/preview', { files, mappings });
        render(p);
        statusEl.textContent = '';
      } catch (err){
        statusEl.textContent = err.message; statusEl.style.color = 'var(--critical)';
      }
      busy = false;
    }

    async function take(list){
      const picked = Array.from(list || []);
      if (!picked.length) return;
      const tooBig = picked.find(f=>f.size > 8 * 1024 * 1024);
      if (tooBig){ statusEl.textContent = `${tooBig.name} es demasiado grande para ser un extracto.`; statusEl.style.color = 'var(--critical)'; return; }
      files = await Promise.all(picked.map(async f=>({ name: f.name, content: await f.text() })));
      mappings = {};
      drop.querySelector('.drop-title').textContent = files.length === 1 ? files[0].name : `${files.length} archivos elegidos`;
      drop.querySelector('.drop-sub').textContent = 'haz clic o arrastra otros archivos para sustituirlos';
      preview();
    }

    input.addEventListener('change', ()=>take(input.files));
    ['dragenter','dragover'].forEach(t=>drop.addEventListener(t, (ev)=>{ ev.preventDefault(); drop.classList.add('over'); }));
    ['dragleave','drop'].forEach(t=>drop.addEventListener(t, (ev)=>{ ev.preventDefault(); drop.classList.remove('over'); }));
    drop.addEventListener('drop', (ev)=>take(ev.dataTransfer && ev.dataTransfer.files));

    saveBtn.addEventListener('click', async ()=>{
      if (busy || !files.length) return;
      busy = true; saveBtn.disabled = true;
      statusEl.style.color = ''; statusEl.textContent = 'Importando…';
      try {
        const r = await api('POST', '/api/import', { files, mappings });
        const saved = Object.assign({}, r.saved);
        const autoList = r.autoSymbols ? Object.values(r.autoSymbols).map(s=>s.symbol).filter(Boolean) : [];
        if (autoList.length) saved.summary = `${saved.summary} · Alpha Vantage autodetectado: ${autoList.join(', ')}`;
        reloadWithToast(saved);
      } catch (err){
        statusEl.textContent = err.message; statusEl.style.color = 'var(--critical)';
        busy = false; saveBtn.disabled = false;
      }
    });

    function openModal(){
      files = []; mappings = {}; input.value = ''; previewEl.innerHTML = ''; statusEl.textContent = ''; saveBtn.disabled = true;
      const guide = overlay.querySelector('.import-guide'); if (guide) guide.open = false;
      drop.querySelector('.drop-title').textContent = 'Arrastra aquí cualquier CSV de tus brókers';
      drop.querySelector('.drop-sub').textContent = 'o haz clic para elegir uno o varios archivos · los apuntes repetidos se detectan y no se duplican';
      overlay.style.display = 'flex';
    }
    function closeModal(){ overlay.style.display = 'none'; }
    $('open-import-modal').addEventListener('click', openModal);
    $('import-close').addEventListener('click', closeModal);
    $('import-cancel').addEventListener('click', closeModal);
    bindModal(overlay, closeModal);
  })();

  /* ================= EXPORTAR INFORME (HTML, PDF por impresión y texto) ================= */
  (function(){
    const overlay = $('export-modal-overlay');
    const statusEl = $('export-status');
    function reportUrl(format, download){
      return `/api/report?format=${format}&anon=${$('export-anon').checked ? 1 : 0}&trades=${$('export-trades').checked ? 1 : 0}${download ? '&download=1' : ''}`;
    }
    function say(text, bad){ statusEl.textContent = text; statusEl.style.color = bad ? 'var(--critical)' : ''; }
    function download(format){
      const a = document.createElement('a');
      a.href = reportUrl(format, true);
      a.download = '';
      document.body.appendChild(a); a.click(); a.remove();
      say('Descargado: mira en tu carpeta de descargas.');
    }
    $('export-html').addEventListener('click', ()=>download('html'));
    $('export-md').addEventListener('click', ()=>download('md'));
    $('export-pdf').addEventListener('click', ()=>{
      // Se abre en una pestaña nueva y se lanza el cuadro de imprimir del navegador.
      const w = window.open(reportUrl('html', false), '_blank');
      if (!w){ say('El navegador ha bloqueado la pestaña nueva: permite las ventanas emergentes para esta página.', true); return; }
      w.addEventListener('load', ()=>{ try { w.focus(); w.print(); } catch (e) { /* se imprime a mano con Ctrl+P */ } });
      say('Informe abierto en otra pestaña: en el cuadro de imprimir elige «Guardar como PDF».');
    });
    $('export-copy').addEventListener('click', async ()=>{
      say('Copiando…');
      try {
        const res = await fetch(reportUrl('md', false));
        if (!res.ok) throw new Error(res.status === 404 ? 'La aplicación que está en marcha es de una versión anterior. Cierra su ventana negra y vuelve a abrir iniciar.bat.' : 'No se ha podido generar el informe.');
        const text = await res.text();
        await navigator.clipboard.writeText(text);
        say(`Copiado (${num(text.length, 0)} caracteres): pégalo en el chat de la IA.`);
      } catch (err){
        say(err && err.name === 'NotAllowedError' ? 'El navegador no deja copiar: usa «Descargar».' : (err.message || 'No se ha podido copiar.'), true);
      }
    });
    function openModal(){ say(''); overlay.style.display = 'flex'; }
    function closeModal(){ overlay.style.display = 'none'; }
    $('open-export-modal').addEventListener('click', openModal);
    $('export-close').addEventListener('click', closeModal);
    $('export-cancel').addEventListener('click', closeModal);
    bindModal(overlay, closeModal);
  })();

  /* ================= MENÚ DE NAVEGACIÓN ================= */
  (function(){
    const nav = $('topnav');
    if (!nav) return;
    const links = Array.from(nav.querySelectorAll('.topnav-links a'));
    const navPill = $('topnav-checks');
    const bar = $('topnav-links');
    const jump = $('topnav-jump');
    const jumpLabel = $('topnav-jump-label');
    const jumpMenu = $('topnav-jump-menu');

    // Orden real de las secciones visibles en el documento (incluye Comprobaciones en la pastilla fija).
    const ORDER = [
      ['resumen', 'Resumen'], ['distribucion', 'Distribución'], ['evolucion', 'Evolución'],
      ['accounts', 'Cuentas'], ['contributions', 'Aportaciones'], ['holdings', 'Posiciones'],
      ['dividends', 'Dividendos'], ['realized', 'Realizado'], ['behavior', 'Operativa'],
      ['irpf', 'IRPF'], ['checks', 'Comprobaciones'], ['journal', 'Historial'],
    ];
    const entries = ORDER
      .map(([id, label])=>({ id, label, el: document.getElementById(id) }))
      .filter(s=>s.el && !s.el.hidden);

    if (jumpMenu){
      jumpMenu.innerHTML = entries.map(s=>`<a href="#${s.id}" role="menuitem" data-section="${s.id}">${esc(s.label)}</a>`).join('');
      jumpMenu.querySelectorAll('a').forEach(a=>a.addEventListener('click', ()=>{ if (jump) jump.open = false; }));
    }
    const jumpLinks = jumpMenu ? Array.from(jumpMenu.querySelectorAll('a')) : [];
    const allNavItems = links.concat(navPill ? [navPill] : [], jumpLinks);

    let current = null;
    function setActive(entry){
      if (!entry || entry === current) return;
      current = entry;
      if (jumpLabel) jumpLabel.textContent = entry.label;
      allNavItems.forEach(a=>{
        const on = a.dataset.section === entry.id;
        a.classList.toggle('is-active', on);
        if (on){
          a.setAttribute('aria-current', 'true');
          if (bar && bar.contains(a)){
            const l = a.offsetLeft - bar.offsetLeft, w = a.offsetWidth;
            if (l < bar.scrollLeft || l + w > bar.scrollLeft + bar.clientWidth) bar.scrollTo({ left: Math.max(0, l - 24) });
          }
        } else a.removeAttribute('aria-current');
      });
    }
    function update(){
      if (!entries.length) return;
      const offset = nav.offsetHeight + 48;
      let active = entries[0];
      entries.forEach(s=>{ if (s.el.getBoundingClientRect().top - offset <= 0) active = s; });
      // Al llegar al final de la página, la última sección.
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) active = entries[entries.length - 1];
      setActive(active);
    }
    let ticking = false;
    window.addEventListener('scroll', ()=>{ if (!ticking){ ticking = true; requestAnimationFrame(()=>{ ticking = false; update(); }); } }, { passive:true });
    window.addEventListener('resize', update);
    update();
    // Si la página se abre con un enlace a una sección (#dividends…), ir a ella una vez pintado todo.
    if (location.hash){
      const target = document.getElementById(location.hash.slice(1));
      if (target) requestAnimationFrame(()=>{ target.scrollIntoView({ behavior:'instant', block:'start' }); update(); });
    }
    links.forEach(a=>a.addEventListener('click', ()=>{
      const hit = entries.find(s=>s.id === a.dataset.section);
      if (hit) setActive(hit);
    }));

    // Menú de acciones: abre las mismas ventanas que los botones de la cabecera.
    const actions = $('topnav-actions');
    actions.querySelectorAll('[data-open]').forEach(b=>b.addEventListener('click', ()=>{
      actions.open = false;
      const target = $(b.dataset.open);
      if (target) target.click();
    }));
    document.addEventListener('click', (ev)=>{
      if (actions.open && !actions.contains(ev.target)) actions.open = false;
      if (jump && jump.open && !jump.contains(ev.target)) jump.open = false;
    });
    document.addEventListener('keydown', (ev)=>{
      if (ev.key === 'Escape'){
        if (actions.open){ actions.open = false; actions.querySelector('summary').focus(); }
        if (jump && jump.open){ jump.open = false; jump.querySelector('summary').focus(); }
      }
    });
  })();

  document.body.classList.remove('is-loading');

})();
