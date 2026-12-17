'use strict';
/* Penyimpanan data per akun (akun demo trading, jurnal, saldo, garis gambar, indikator, favorit)
   supaya sama di semua perangkat. Dipakai server.js lewat GET/POST /api/state.

   Penyimpanan:
   - Bila SUPABASE_URL dan SUPABASE_SECRET_KEY terisi  -> tabel "user_state" di Supabase (lihat supabase-user-state.sql).
   - Bila tidak                                         -> file data/user-state.json (cukup untuk uji coba lokal).
   Kunci rahasia Supabase hanya dipakai di server dan tidak pernah dikirim ke browser. */
const fs = require('fs'), path = require('path');

const FILE = path.join(__dirname, 'data', 'user-state.json');
const KEY_OK = /^(demo|journal|balance|xtDraw|xtInd|xtFav):[^\s]{1,120}$/;   /* hanya kunci ini yang boleh disimpan */
const MAX_KEYS = 20, MAX_VALUE = 400 * 1024;
const DEMO_START = 10000;   /* saldo awal akun demo; harus sama dengan START di public/js/trading.js */

/* ---------- Supabase (opsional) ---------- */
let _sb;
function supa() {
  if (_sb !== undefined) return _sb;
  const url = String(process.env.SUPABASE_URL || '').replace(/\/rest\/v1\/?$/, '').replace(/\/+$/, '');   /* supabase-js butuh URL dasar, tanpa /rest/v1 */
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) return (_sb = null);
  try {
    _sb = require('@supabase/supabase-js').createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  } catch (e) { console.error('[user-state] Supabase tidak bisa dipakai:', e.message); _sb = null; }
  return _sb;
}

/* ---------- file JSON (cadangan) ---------- */
let mem = null;
function fileLoad() {
  if (mem) return mem;
  try { mem = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { mem = {}; }
  return mem;
}
function fileSave() {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const t = FILE + '.tmp';
  fs.writeFileSync(t, JSON.stringify(mem));
  fs.renameSync(t, FILE);
}

const backend = () => (supa() ? 'supabase' : 'file');

/* Mengembalikan { kunci: { v: string, t: ms } } milik satu akun. */
async function get(email) {
  email = String(email).toLowerCase();
  const sb = supa();
  if (sb) {
    const { data, error } = await sb.from('user_state').select('key,value,updated_at').eq('email', email);
    if (error) throw new Error(error.message);
    const out = {};
    for (const r of data || []) out[r.key] = { v: r.value, t: Number(r.updated_at) };
    return out;
  }
  return { ...(fileLoad()[email] || {}) };
}

/* Membaca nilai + waktu simpan untuk beberapa kunci milik satu akun: { kunci: { v, t } }. */
async function getKeys(email, keys) {
  const sb = supa();
  if (sb) {
    const { data, error } = await sb.from('user_state').select('key,value,updated_at').eq('email', email).in('key', keys);
    if (error) throw new Error(error.message);
    const out = {};
    for (const r of data || []) out[r.key] = { v: r.value, t: Number(r.updated_at) };
    return out;
  }
  const mine = fileLoad()[email] || {}, out = {};
  for (const k of keys) if (mine[k]) out[k] = mine[k];
  return out;
}

/* Menulis baris { key, value } dan menghapus kunci di del. Mengembalikan { kunci: waktu simpan }. */
async function write(email, rows, del) {
  const now = Date.now(), saved = {}, sb = supa();
  for (const r of rows) saved[r.key] = now;
  for (const k of del) saved[k] = now;
  if (sb) {
    if (rows.length) { const { error } = await sb.from('user_state').upsert(rows.map((r) => ({ email, key: r.key, value: r.value, updated_at: now })), { onConflict: 'email,key' }); if (error) throw new Error(error.message); }
    if (del.length) { const { error } = await sb.from('user_state').delete().eq('email', email).in('key', del); if (error) throw new Error(error.message); }
    return saved;
  }
  const all = fileLoad(), mine = all[email] || (all[email] = {});
  for (const r of rows) mine[r.key] = { v: r.value, t: now };
  for (const k of del) delete mine[k];
  fileSave();
  return saved;
}

/* ---------- aturan perlindungan data (berlaku untuk perubahan dari browser pengguna) ----------
   - journal:  hanya bisa DITAMBAH. Transaksi yang sudah tersimpan tidak bisa dihapus atau diubah oleh pengguna.
   - balance:  saldo awal jurnal. Tidak bisa diubah/dihapus pengguna (nilai awal selalu DEMO_START).
   - demo:     akun demo tidak bisa dihapus/di-reset oleh pengguna: riwayat tidak boleh menyusut, dan saldo hanya
               boleh berubah sebesar P/L transaksi yang baru ditutup.
   Reset hanya lewat adminReset() (panel admin). Perubahan yang melanggar ditolak (rejected) atau digabung (merged). */
const parse = (s) => { try { return JSON.parse(s); } catch (e) { return undefined; } };
const okEntry = (e) => e && typeof e === 'object' && (typeof e.id === 'string' || typeof e.id === 'number') && Number.isFinite(+e.r);

function guard(k, v, curV) {
  const kind = k.slice(0, k.indexOf(':'));
  if (kind === 'journal') {
    if (v === null) return { reject: true };
    const inc = parse(v);
    if (!Array.isArray(inc)) return { reject: true };
    const old = curV === undefined ? [] : (parse(curV) || []);
    const out = Array.isArray(old) ? old.slice() : [], seen = new Set(out.map((e) => e && e.id));
    for (const e of inc) if (okEntry(e) && !seen.has(e.id)) { out.push(e); seen.add(e.id); }
    return { v: JSON.stringify(out) };
  }
  if (kind === 'balance') {
    if (v === null) return { reject: true };
    return { v: curV !== undefined && parseFloat(curV) > 0 ? curV : String(DEMO_START) };   /* belum pernah diatur (kosong/0) -> saldo awal demo */
  }
  if (kind === 'demo') {
    if (v === null) return { reject: true };
    const n = parse(v);
    if (!n || typeof n !== 'object' || !Number.isFinite(n.bal) || !Array.isArray(n.hist)) return { reject: true };
    const o = curV === undefined ? null : parse(curV);
    if (o && typeof o === 'object' && Number.isFinite(o.bal)) {
      const oh = Array.isArray(o.hist) ? o.hist : [], ids = new Set(oh.map((h) => h && h.id));
      if (n.hist.length < oh.length) return { reject: true };                         /* riwayat dikosongkan = reset */
      const fresh = n.hist.filter((h) => h && !ids.has(h.id));
      const sum = fresh.reduce((a, h) => a + (+h.r || 0), 0);
      if (Math.abs((n.bal - o.bal) - sum) > 0.02 * fresh.length + 0.02) return { reject: true };   /* saldo berubah tanpa transaksi */
    }
    return { v };
  }
  return { v };
}

/* items: { kunci: string | null }  (null = hapus).  base: { kunci: waktu server yang terakhir dilihat perangkat }.
   Bila data di server lebih baru daripada base (perangkat lain sudah menyimpan), tidak ada yang ditulis dan
   kunci yang bentrok dikembalikan di conflicts, supaya perangkat dengan halaman usang tidak menimpa data baru.
   (Jurnal dikecualikan: selalu digabung, jadi transaksi dari dua perangkat tidak saling menimpa.)
   Hasil: { saved, merged } | { conflicts: [kunci] } | { rejected: [kunci] }.
   merged = nilai akhir di server untuk kunci yang isinya berbeda dari kiriman perangkat. */
async function put(email, items, base) {
  email = String(email).toLowerCase();
  base = base && typeof base === 'object' ? base : {};
  const keys = Object.keys(items || {});
  if (!keys.length || keys.length > MAX_KEYS) throw Object.assign(new Error('Jumlah data tidak valid.'), { code: 400 });
  for (const k of keys) {
    const v = items[k];
    if (!KEY_OK.test(k)) throw Object.assign(new Error('Kunci data tidak diizinkan.'), { code: 400 });
    if (v !== null && (typeof v !== 'string' || v.length > MAX_VALUE)) throw Object.assign(new Error('Data terlalu besar.'), { code: 413 });
  }
  const cur = await getKeys(email, keys);
  const conflicts = keys.filter((k) => !k.startsWith('journal:') && cur[k] && cur[k].t > (+base[k] || 0));
  if (conflicts.length) return { conflicts };
  const rows = [], del = [], rejected = [], merged = {};
  for (const k of keys) {
    const g = guard(k, items[k], cur[k] && cur[k].v);
    if (g.reject) { rejected.push(k); continue; }
    if (g.v === null || g.v === undefined) { del.push(k); continue; }
    if (g.v.length > MAX_VALUE) throw Object.assign(new Error('Data terlalu besar.'), { code: 413 });
    rows.push({ key: k, value: g.v });
    if (g.v !== items[k]) merged[k] = g.v;
  }
  if (rejected.length) return { rejected };
  return { saved: await write(email, rows, del), merged };
}

/* Reset akun demo satu pengguna (dipanggil dari panel admin): saldo kembali ke DEMO_START, posisi, order tertunda, dan riwayat kosong.
   clearJournal = true  -> jurnal trading ikut dikosongkan, saldo awal jurnal = DEMO_START.
   clearJournal = false -> jurnal dipertahankan; saldo awal jurnal disesuaikan supaya Equity di dashboard = saldo demo baru. */
async function adminReset(email, opts) {
  email = String(email).toLowerCase();
  const clearJournal = !!(opts && opts.clearJournal);
  const dk = 'demo:' + email, jk = 'journal:' + email, bk = 'balance:' + email;
  const cur = await getKeys(email, [dk, jk, bk]);
  let d = cur[dk] ? parse(cur[dk].v) : null;
  if (!d || typeof d !== 'object' || Array.isArray(d)) d = {};
  d.bal = DEMO_START; d.pos = []; d.pend = []; d.hist = [];
  const rows = [{ key: dk, value: JSON.stringify(d) }];
  let base = DEMO_START;
  if (clearJournal) rows.push({ key: jk, value: '[]' });
  else {
    const a = cur[jk] ? parse(cur[jk].v) : [];
    if (Array.isArray(a)) base = Math.round((DEMO_START - a.reduce((s, e) => s + (okEntry(e) ? +e.r : 0), 0)) * 100) / 100;
  }
  rows.push({ key: bk, value: String(base) });
  await write(email, rows, []);
  return { balance: DEMO_START, journalCleared: clearJournal };
}

module.exports = { get, put, adminReset, backend, DEMO_START };
