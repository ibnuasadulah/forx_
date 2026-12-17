/* Data pasar nyata untuk Terminal Trading FOR-X.
   - Kripto  : Binance (API publik, tanpa kunci)
   - Forex, logam, energi, indeks : OANDA akun practice/demo (butuh OANDA_API_TOKEN di .env, gratis, tanpa batas kredit)
   - Yahoo Finance (API tidak resmi, tanpa kunci, hidup secara bawaan; matikan dengan USE_YAHOO=0): forex, logam, energi, indeks, saham AS.
     Dipakai bila OANDA tidak diatur. Harga bisa tertunda ~15-20 dtk (beberapa indeks/saham bisa lebih lama).
   - Saham AS : Twelve Data (opsional, USE_TWELVEDATA=1 + TWELVEDATA_API_KEY)
   - Instrumen tanpa sumber (OANDA belum diatur / saham tanpa Twelve Data) -> tetap simulasi di browser.
   Kunci API hanya ada di server; browser memanggil /api/market/* milik situs sendiri.
   Paket gratis Twelve Data dibatasi 8 kredit/menit, jadi semua hasil di-cache dan dibagi ke semua pengguna. */

const TD_KEY = () => process.env.USE_TWELVEDATA === '1' ? (process.env.TWELVEDATA_API_KEY || '') : '';   /* Twelve Data nonaktif kecuali USE_TWELVEDATA=1 di .env */
const TD_BUDGET = +process.env.TWELVEDATA_CREDITS_PER_MIN || 7;   /* sisakan 1 dari 8 */
const TD_QUOTE_MS = +process.env.TWELVEDATA_QUOTE_MS || 15000;   /* jeda minimal pembaruan harga per simbol */
const TD_RESERVE = +process.env.TWELVEDATA_CANDLE_RESERVE || 2;   /* kredit/menit yang dicadangkan untuk candle */

/* ---------- peta simbol terminal -> penyedia ---------- */
const BN = { BTCUSD:'BTCUSDT', ETHUSD:'ETHUSDT', LTCUSD:'LTCUSDT', XRPUSD:'XRPUSDT', SOLUSD:'SOLUSDT', BNBUSD:'BNBUSDT',
  ADAUSD:'ADAUSDT', DOGEUSD:'DOGEUSDT', DOTUSD:'DOTUSDT', LINKUSD:'LINKUSDT', AVAXUSD:'AVAXUSDT', BCHUSD:'BCHUSDT' };
const FX = 'EURUSD GBPUSD USDJPY AUDUSD USDCAD USDCHF NZDUSD EURGBP EURJPY EURCHF EURAUD EURCAD EURNZD GBPJPY GBPCHF GBPAUD GBPCAD GBPNZD AUDJPY AUDCAD AUDCHF AUDNZD CADJPY CADCHF CHFJPY NZDJPY NZDCAD NZDCHF USDSGD USDMXN USDZAR USDTRY USDNOK USDSEK USDCNH'.split(' ');
const TD = {};
FX.forEach(k => { TD[k] = k.slice(0, 3) + '/' + k.slice(3) });
Object.assign(TD, { XAUUSD:'XAU/USD', XAGUSD:'XAG/USD', XPTUSD:'XPT/USD', XPDUSD:'XPD/USD' });
'AAPL MSFT NVDA TSLA AMZN GOOGL META NFLX AMD DIS JPM KO'.split(' ').forEach(k => { TD[k] = k });

/* OANDA v20 (akun practice): simbol terminal -> nama instrumen OANDA. Hanya yang benar-benar ada di akun yang dipakai (dicek saat start). */
const OA = {};
FX.forEach(k => { OA[k] = k.slice(0, 3) + '_' + k.slice(3) });
Object.assign(OA, { XAUUSD:'XAU_USD', XAGUSD:'XAG_USD', XPTUSD:'XPT_USD', XPDUSD:'XPD_USD',
  USOIL:'WTICO_USD', UKOIL:'BCO_USD', XNGUSD:'NATGAS_USD',
  US30:'US30_USD', US500:'SPX500_USD', USTEC:'NAS100_USD', DE40:'DE30_EUR', UK100:'UK100_GBP', FR40:'FR40_EUR', EU50:'EU50_EUR',
  JP225:'JP225_USD', HK50:'HK33_HKD', AUS200:'AU200_AUD' });
const OA_IV = { 60:'M1', 300:'M5', 900:'M15', 1800:'M30', 3600:'H1', 14400:'H4', 86400:'D' };
const OA_TOKEN = () => process.env.OANDA_API_TOKEN || '';
const OA_HOST = () => (process.env.OANDA_HOST || 'https://api-fxpractice.oanda.com').replace(/\/+$/, '');
let OA_OK = new Set(), OA_ID = '', oaT = 0, oaErr = '', oaBusy = null;

/* Yahoo Finance: simbol terminal -> simbol Yahoo (larik = kandidat berurutan; yang pertama berhasil dipakai terus). */
const YH = {};
FX.forEach(k => { YH[k] = [k + '=X'] });
Object.assign(YH, { XAUUSD:['XAUUSD=X', 'GC=F'], XAGUSD:['XAGUSD=X', 'SI=F'], XPTUSD:['PL=F'], XPDUSD:['PA=F'],
  USOIL:['CL=F'], UKOIL:['BZ=F'], XNGUSD:['NG=F'],
  US30:['^DJI'], US500:['^GSPC'], USTEC:['^NDX'], DE40:['^GDAXI'], UK100:['^FTSE'], FR40:['^FCHI'], EU50:['^STOXX50E'],
  JP225:['^N225'], HK50:['^HSI'], AUS200:['^AXJO'] });
'AAPL MSFT NVDA TSLA AMZN GOOGL META NFLX AMD DIS JPM KO'.split(' ').forEach(k => { YH[k] = [k] });
const YH_ON = () => process.env.USE_YAHOO !== '0';
const hasYH = k => YH_ON() && !!YH[k];
const YH_HOSTS = () => process.env.YAHOO_HOST ? [process.env.YAHOO_HOST.replace(/\/+$/, '')] : ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
const YH_HDR = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9' };
const YH_IV = { 60:['1m', '5d'], 300:['5m', '1mo'], 900:['15m', '1mo'], 1800:['30m', '1mo'], 3600:['1h', '6mo'], 14400:['1h', '1y'], 86400:['1d', '2y'] };   /* 4h dirakit dari 1h */
const YH_QUOTE_MS = +process.env.YAHOO_QUOTE_MS || 10000;
const yhPick = {};

const BN_IV = { 60:'1m', 300:'5m', 900:'15m', 1800:'30m', 3600:'1h', 14400:'4h', 86400:'1d' };
const TD_IV = { 60:'1min', 300:'5min', 900:'15min', 1800:'30min', 3600:'1h', 14400:'4h', 86400:'1day' };

/* ---------- cache & pembatas kredit ---------- */
const quoteC = {};      /* sym -> {p, t(ms), src} */
const candleC = {};     /* sym|tf -> {t, data} */
const failC = {};       /* sym -> waktu (ms) boleh dicoba lagi */
const wanted = {};      /* sym -> terakhir diminta klien (ms) */
let spent = [];         /* cap waktu pemakaian kredit Twelve Data (1 menit terakhir) */
const credits = () => { const now = Date.now(); spent = spent.filter(t => now - t < 60000); return spent.length };
const canSpend = n => credits() + n <= TD_BUDGET;
const spend = n => { for (let i = 0; i < n; i++) spent.push(Date.now()) };

const jget = async (url, ms = 8000, hdr = {}) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { Accept: 'application/json', ...hdr } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
};

/* ---------- Binance ---------- */
const BN_HOSTS = ['https://api.binance.com', 'https://data-api.binance.vision'];
async function bnGet(path) {
  let err;
  for (const h of BN_HOSTS) { try { return await jget(h + path) } catch (e) { err = e } }
  throw err;
}
let bnBusy = null;
async function bnRefreshAll() {
  if (bnBusy) return bnBusy;
  bnBusy = (async () => {
    try {
      const list = encodeURIComponent(JSON.stringify(Object.values(BN)));
      const rows = await bnGet('/api/v3/ticker/price?symbols=' + list), now = Date.now();
      const rev = Object.fromEntries(Object.entries(BN).map(([k, v]) => [v, k]));
      rows.forEach(r => { const k = rev[r.symbol], p = parseFloat(r.price); if (k && p > 0) quoteC[k] = { p, t: now, src: 'Binance' } });
    } catch (e) { /* biarkan cache lama */ } finally { bnBusy = null }
  })();
  return bnBusy;
}

/* ---------- OANDA (akun practice) ---------- */
const oaGet = path => jget(OA_HOST() + path, 8000, { Authorization: 'Bearer ' + OA_TOKEN(), 'Accept-Datetime-Format': 'UNIX' });
/* cari akun & daftar instrumen yang tersedia; hasil disimpan (6 jam), bila gagal dicoba lagi tiap 1 menit */
async function oaInit() {
  if (!OA_TOKEN()) return OA_OK;
  const now = Date.now();
  if (oaT && now - oaT < (OA_OK.size ? 6 * 3600e3 : 60e3)) return OA_OK;
  if (oaBusy) return oaBusy;
  oaBusy = (async () => {
    try {
      let id = process.env.OANDA_ACCOUNT_ID || '';
      if (!id) {
        const a = await oaGet('/v3/accounts');
        id = a.accounts && a.accounts[0] && a.accounts[0].id;
        if (!id) throw new Error('Akun OANDA tidak ditemukan untuk token ini.');
      }
      const ins = await oaGet('/v3/accounts/' + encodeURIComponent(id) + '/instruments');
      const have = new Set((ins.instruments || []).map(i => i.name));
      const ok = new Set(Object.keys(OA).filter(k => have.has(OA[k])));
      if (!ok.size) throw new Error('Tidak ada instrumen yang cocok di akun OANDA ini.');
      OA_ID = id; OA_OK = ok; oaErr = '';
    } catch (e) {
      oaErr = String(e.message || e).slice(0, 120);
      console.error('[OANDA]', oaErr, /401|403/.test(oaErr) ? '(periksa OANDA_API_TOKEN; token practice hanya untuk api-fxpractice.oanda.com)' : '');
    } finally { oaT = Date.now(); oaBusy = null }
    return OA_OK;
  })();
  return oaBusy;
}
let oaQBusy = null;
async function oaRefreshAll() {   /* satu panggilan untuk semua instrumen OANDA, dipakai bersama semua pengguna */
  if (oaQBusy) return oaQBusy;
  oaQBusy = (async () => {
    try {
      const rev = {}; OA_OK.forEach(k => { rev[OA[k]] = k });
      const d = await oaGet('/v3/accounts/' + encodeURIComponent(OA_ID) + '/pricing?instruments=' + encodeURIComponent(Object.keys(rev).join(',')));
      const now = Date.now();
      (d.prices || []).forEach(r => {
        const k = rev[r.instrument];
        const b = parseFloat(r.bids && r.bids[0] && r.bids[0].price), a = parseFloat(r.asks && r.asks[0] && r.asks[0].price);
        if (k && b > 0 && a > 0) quoteC[k] = { p: (a + b) / 2, t: now, src: r.tradeable === false ? 'OANDA (pasar tutup)' : 'OANDA' };
      });
    } catch (e) { /* biarkan cache lama */ } finally { oaQBusy = null }
  })();
  return oaQBusy;
}

/* ---------- Yahoo Finance (tidak resmi) ---------- */
async function yhChart(sym, interval, range) {
  const cand = YH[sym], start = yhPick[sym] || 0;
  let err;
  for (let n = 0; n < cand.length; n++) {
    const ci = (start + n) % cand.length;
    for (const h of YH_HOSTS()) {
      try {
        const d = await jget(h + '/v8/finance/chart/' + encodeURIComponent(cand[ci]) + '?interval=' + interval + '&range=' + range, 8000, YH_HDR);
        const r = d && d.chart && d.chart.result && d.chart.result[0];
        if (!r) throw new Error((d && d.chart && d.chart.error && d.chart.error.description) || 'Data kosong');
        yhPick[sym] = ci; return r;
      } catch (e) { err = e }
    }
  }
  throw err;
}
function yhRows(r) {
  const q = r.indicators && r.indicators.quote && r.indicators.quote[0], ts = r.timestamp || [], out = [];
  if (!q) return out;
  for (let i = 0; i < ts.length; i++) {
    const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i];
    if (o > 0 && h > 0 && l > 0 && c > 0 && h >= l) out.push({ time: ts[i], open: o, high: h, low: l, close: c });
  }
  return out;
}
function aggCandles(c, step) {
  const out = [];
  for (const x of c) {
    const t = Math.floor(x.time / step) * step, l = out[out.length - 1];
    if (l && l.time === t) { l.high = Math.max(l.high, x.high); l.low = Math.min(l.low, x.low); l.close = x.close }
    else out.push({ time: t, open: x.open, high: x.high, low: x.low, close: x.close });
  }
  return out;
}
async function yhRefresh(syms) {   /* satu permintaan per simbol, paralel; hasil di-cache dan dibagi ke semua pengguna */
  await Promise.all(syms.map(async k => {
    try {
      const r = await yhChart(k, '1m', '1d'), now = Date.now(), m = r.meta || {};
      let p = parseFloat(m.regularMarketPrice);
      if (!(p > 0)) { const rows = yhRows(r); p = rows.length ? rows[rows.length - 1].close : 0 }
      if (!(p > 0)) throw new Error('Harga kosong');
      const t = (m.regularMarketTime || 0) * 1000;
      quoteC[k] = { p, t: now, src: t && now - t > 30 * 60000 ? 'Yahoo (pasar tutup)' : 'Yahoo' };
    } catch (e) { failC[k] = Date.now() + 60000 }
  }));
}

/* ---------- Twelve Data ---------- */
async function tdRefresh(syms) {
  if (!TD_KEY() || !syms.length) return;
  /* harga terkini hanya boleh memakai sebagian kredit; sisanya (TD_RESERVE) dicadangkan untuk memuat candle saat ganti simbol/timeframe */
  const QB = Math.max(1, TD_BUDGET - TD_RESERVE);
  syms = syms.slice(0, QB);
  if (credits() + syms.length > QB) syms = syms.slice(0, Math.max(0, QB - credits()));
  if (!syms.length) return;
  spend(syms.length);
  try {
    const q = syms.map(k => TD[k]).join(',');
    const d = await jget('https://api.twelvedata.com/price?symbol=' + encodeURIComponent(q) + '&apikey=' + TD_KEY());
    const now = Date.now();
    syms.forEach(k => {
      const o = syms.length === 1 ? d : d[TD[k]];
      const p = o && parseFloat(o.price);
      if (p > 0) quoteC[k] = { p, t: now, src: 'Twelve Data' };
      else if (!(o && o.code === 429)) failC[k] = now + 30 * 60000;   /* tidak didukung paket ini: jangan coba lagi 30 menit */
    });
  } catch (e) { /* abaikan, pakai cache */ }
}

/* ---------- harga terkini ---------- */
async function quotes(list) {
  const now = Date.now(), out = {};
  await oaInit();
  const bn = list.filter(k => BN[k]), oa = list.filter(k => OA_OK.has(k)), yh = list.filter(k => hasYH(k) && !BN[k] && !OA_OK.has(k));
  const td = list.filter(k => TD[k] && !OA_OK.has(k) && !hasYH(k));
  list.forEach(k => { wanted[k] = now });
  if (oa.length && !(quoteC[oa[0]] && now - quoteC[oa[0]].t < 1500)) await oaRefreshAll();
  if (bn.length && !(quoteC[bn[0]] && now - quoteC[bn[0]].t < 1500)) await bnRefreshAll();
  const dueY = yh.filter(k => !(failC[k] > now) && (!quoteC[k] || now - quoteC[k].t > YH_QUOTE_MS)).slice(0, 12);
  if (dueY.length) await yhRefresh(dueY);
  /* Twelve Data: yang paling lama tidak diperbarui didahulukan, tiap simbol maksimal ~1x per 40 dtk */
  const due = td.filter(k => !(failC[k] > now) && (!quoteC[k] || now - quoteC[k].t > TD_QUOTE_MS))
    .sort((a, b) => ((quoteC[a] || { t: 0 }).t) - ((quoteC[b] || { t: 0 }).t));
  if (due.length) await tdRefresh(due);
  list.forEach(k => { const c = quoteC[k]; if (c) out[k] = { p: c.p, age: Math.round((now - c.t) / 1000), src: c.src } });
  return out;
}

/* ---------- candle historis ---------- */
async function candles(sym, tf, n) {
  const key = sym + '|' + tf, now = Date.now(), hit = candleC[key];
  await oaInit();
  /* Binance & OANDA gratis tanpa kredit -> cache pendek agar candle terakhir tidak tertinggal; Twelve Data memakai kredit -> cache 10 menit */
  if (hit && now - hit.t < (BN[sym] || OA_OK.has(sym) ? 20000 : hasYH(sym) ? 30000 : 10 * 60000)) return hit.data;
  let data = null;
  if (BN[sym] && BN_IV[tf]) {
    const rows = await bnGet('/api/v3/klines?symbol=' + BN[sym] + '&interval=' + BN_IV[tf] + '&limit=' + n);
    data = rows.map(r => ({ time: Math.floor(r[0] / 1000), open: +r[1], high: +r[2], low: +r[3], close: +r[4] }));
  } else if (OA_OK.has(sym) && OA_IV[tf]) {
    const d = await oaGet('/v3/instruments/' + OA[sym] + '/candles?granularity=' + OA_IV[tf] + '&count=' + Math.min(n, 5000) + '&price=M');
    data = (d.candles || []).filter(c => c.mid).map(c => ({ time: Math.floor(parseFloat(c.time)), open: +c.mid.o, high: +c.mid.h, low: +c.mid.l, close: +c.mid.c }))
      .filter(c => c.time > 0 && c.open > 0 && c.high >= c.low);
  } else if (hasYH(sym) && YH_IV[tf] && !(failC[sym] > now)) {
    let rows;
    try { rows = yhRows(await yhChart(sym, YH_IV[tf][0], YH_IV[tf][1])) } catch (e) { failC[sym] = Date.now() + 60000; throw e }
    data = (tf === 14400 ? aggCandles(rows, 14400) : rows).slice(-n);
  } else if (TD[sym] && TD_IV[tf] && TD_KEY() && !(failC[sym] > now)) {
    if (!canSpend(1)) { if (hit) return hit.data; throw new Error('Batas kredit Twelve Data tercapai, coba lagi sebentar.') }
    spend(1);
    const d = await jget('https://api.twelvedata.com/time_series?symbol=' + encodeURIComponent(TD[sym]) + '&interval=' + TD_IV[tf]
      + '&outputsize=' + n + '&order=asc&timezone=UTC&apikey=' + TD_KEY());
    if (d.status === 'error' || !Array.isArray(d.values)) { failC[sym] = now + 30 * 60000; throw new Error(d.message || 'Data tidak tersedia') }
    data = d.values.map(v => ({ time: Math.floor(Date.parse(v.datetime.replace(' ', 'T') + 'Z') / 1000), open: +v.open, high: +v.high, low: +v.low, close: +v.close }))
      .filter(c => c.time > 0 && c.high >= c.low);
  } else throw new Error('Simbol ini tidak punya sumber data nyata.');
  if (!data.length) throw new Error('Data kosong.');
  candleC[key] = { t: now, data };
  return data;
}

/* ---------- handler HTTP ---------- */
async function handle(ep, url, json, res) {
  try {
    if (ep === '/api/market/status') {
      const oa = await oaInit();
      return json(res, 200, { ok: true, binance: Object.keys(BN), oanda: [...oa],
        oanda_status: !OA_TOKEN() ? 'belum diatur' : oa.size ? 'aktif' : (oaErr || 'gagal'),
        yahoo: YH_ON() ? Object.keys(YH).filter(k => !BN[k] && !oa.has(k)) : [],
        twelvedata: TD_KEY() ? Object.keys(TD).filter(k => !oa.has(k) && !hasYH(k)) : [], credits_used_1m: credits() });
    }
    if (ep === '/api/market/quotes') {
      const list = String(url.searchParams.get('s') || '').split(',').map(s => s.trim().toUpperCase())
        .filter((s, i, a) => (BN[s] || OA_OK.has(s) || hasYH(s) || TD[s]) && a.indexOf(s) === i).slice(0, 100);
      return json(res, 200, { ok: true, q: await quotes(list) });
    }
    if (ep === '/api/market/candles') {
      const s = String(url.searchParams.get('s') || '').toUpperCase(), tf = +url.searchParams.get('tf') || 60;
      await oaInit();
      if (!BN[s] && !OA_OK.has(s) && !hasYH(s) && !TD[s]) return json(res, 404, { ok: false, error: 'Tidak ada sumber data nyata.' });
      if (!BN_IV[tf]) return json(res, 400, { ok: false, error: 'Timeframe tidak didukung.' });
      return json(res, 200, { ok: true, c: await candles(s, tf, 1000) });
    }
    return json(res, 404, { ok: false, error: 'Tidak ditemukan.' });
  } catch (e) {
    return json(res, 502, { ok: false, error: String(e.message || e).slice(0, 160) });
  }
}

module.exports = { handle };
