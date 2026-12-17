'use strict';
/* Pengiriman sinyal ke channel Telegram dan Discord (dipakai Panel Admin > Sinyal VIP).
   - Telegram: Bot API (api.telegram.org), pesan teks biasa, mendukung topik grup (message_thread_id) dan balasan.
   - Discord : Webhook (discord.com/api/webhooks/...), hanya host discord.com / discordapp.com yang diterima.
   Token bot dan URL webhook hanya ada di server; browser hanya menerima versi tersamar (lihat publicChannel). */

const TG = 'https://api.telegram.org';
const TIMEOUT = 12000;
const DC_HOST = /^(?:ptb\.|canary\.)?(?:discord|discordapp)\.com$/i;

const clean = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);

/* ---------- validasi channel ---------- */
function parseDiscordUrl(u) {
  let x; try { x = new URL(String(u || '').trim()); } catch (e) { return null; }
  if (x.protocol !== 'https:' || !DC_HOST.test(x.hostname)) return null;
  const m = /^\/api(?:\/v\d+)?\/webhooks\/(\d{5,25})\/([\w-]{20,120})\/?$/.exec(x.pathname);
  return m ? 'https://discord.com/api/webhooks/' + m[1] + '/' + m[2] : null;
}
function parseChannel(b) {
  const kind = b.kind === 'discord' ? 'discord' : b.kind === 'telegram' ? 'telegram' : '';
  if (!kind) return { error: 'Pilih platform Telegram atau Discord.' };
  const name = clean(b.name, 60);
  if (kind === 'discord') {
    const url = parseDiscordUrl(b.target);
    if (!url) return { error: 'URL webhook Discord tidak valid (format: https://discord.com/api/webhooks/ID/TOKEN).' };
    return { v: { kind, name, token: '', target: url, topic: '' } };
  }
  const target = clean(b.target, 80);
  if (!/^(-?\d{5,20}|@[A-Za-z][\w]{4,31})$/.test(target)) return { error: 'Chat ID Telegram tidak valid (contoh: -1001234567890 atau @namachannel).' };
  const topic = clean(b.topic, 12);
  if (topic && !/^\d{1,10}$/.test(topic)) return { error: 'ID topik harus berupa angka.' };
  const token = String(b.token || '').trim();
  if (token && !/^\d{5,15}:[\w-]{30,60}$/.test(token)) return { error: 'Token bot Telegram tidak valid (contoh: 123456789:AAE...).' };
  return { v: { kind, name, token, target, topic } };
}
/* versi aman untuk browser: tanpa token/URL lengkap */
function publicChannel(c) {
  const hint = c.kind === 'discord' ? 'Webhook …' + String(c.target).slice(-6) : (c.target + (c.topic ? ' · topik ' + c.topic : ''));
  return { id: c.id, kind: c.kind, name: c.name, topic: c.topic || '', hint };
}
/* nama tampilan, seperti "Nama [topic:3]" */
const label = c => c.name + (c.kind === 'telegram' && c.topic ? ' [topic:' + c.topic + ']' : '');

/* ---------- HTTP ---------- */
async function call(url, opt) {
  let r, text = '';
  try {
    r = await fetch(url, { ...opt, signal: AbortSignal.timeout(TIMEOUT) });
    text = await r.text();
  } catch (e) {
    return { ok: false, error: e && e.name === 'TimeoutError' ? 'Waktu habis.' : 'Tidak bisa terhubung.' };
  }
  let j = null; try { j = text ? JSON.parse(text) : null; } catch (e) { }
  if (!r.ok) {
    let msg = (j && (j.description || j.message)) || ('HTTP ' + r.status);
    if (j && j.retry_after) msg += ' (coba lagi ' + j.retry_after + ' dtk)';
    return { ok: false, error: String(msg).replace(/bot\d+:[\w-]+/g, 'bot***').slice(0, 160), status: r.status, body: j };
  }
  return { ok: true, body: j };
}
const jsonPost = (url, obj, method) => call(url, { method: method || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });

/* ---------- kirim satu pesan ----------
   kembalikan {ok, mid?, error?}. replyTo = id pesan yang dibalas (untuk update hasil). */
async function sendOne(ch, text, replyTo) {
  const msg = String(text || '').trim();
  if (!msg) return { ok: false, error: 'Pesan kosong.' };
  if (ch.kind === 'discord') {
    const r = await jsonPost(ch.target + '?wait=true', { content: msg.slice(0, 2000), allowed_mentions: { parse: [] } });
    return r.ok ? { ok: true, mid: String(r.body && r.body.id || '') } : { ok: false, error: r.error };
  }
  const body = { chat_id: /^-?\d+$/.test(ch.target) ? Number(ch.target) : ch.target, text: msg.slice(0, 4096), disable_web_page_preview: true };
  if (ch.topic) body.message_thread_id = Number(ch.topic);
  if (replyTo) body.reply_parameters = { message_id: Number(replyTo), allow_sending_without_reply: true };
  const r = await jsonPost(TG + '/bot' + ch.token + '/sendMessage', body);
  return r.ok ? { ok: true, mid: String(r.body && r.body.result && r.body.result.message_id || '') } : { ok: false, error: r.error };
}

/* hapus pesan yang pernah dikirim (Telegram: hanya < 48 jam; Discord: lewat webhook yang sama) */
async function deleteOne(ch, mid) {
  if (!mid) return { ok: false, error: 'Tidak ada ID pesan.' };
  if (ch.kind === 'discord') {
    const r = await call(ch.target + '/messages/' + encodeURIComponent(mid), { method: 'DELETE' });
    return r.ok || r.status === 404 ? { ok: true } : { ok: false, error: r.error };
  }
  const r = await jsonPost(TG + '/bot' + ch.token + '/deleteMessage', { chat_id: /^-?\d+$/.test(ch.target) ? Number(ch.target) : ch.target, message_id: Number(mid) });
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

/* uji koneksi saat channel ditambahkan; kembalikan nama otomatis bila ada */
async function verify(ch) {
  if (ch.kind === 'discord') {
    const r = await call(ch.target, { method: 'GET' });
    return r.ok ? { ok: true, title: clean(r.body && r.body.name, 60) } : { ok: false, error: r.status === 404 ? 'Webhook tidak ditemukan atau sudah dihapus.' : r.error };
  }
  const me = await call(TG + '/bot' + ch.token + '/getMe');
  if (!me.ok) return { ok: false, error: me.status === 401 ? 'Token bot ditolak Telegram.' : me.error };
  const chat = await jsonPost(TG + '/bot' + ch.token + '/getChat', { chat_id: /^-?\d+$/.test(ch.target) ? Number(ch.target) : ch.target });
  if (!chat.ok) return { ok: false, error: 'Bot belum bisa mengakses chat ini. Pastikan bot sudah ditambahkan sebagai admin. (' + chat.error + ')' };
  const c = chat.body.result || {};
  return { ok: true, title: clean(c.title || c.username || c.first_name, 60) };
}

/* ---------- kirim ke banyak channel (paralel, maks. 4 sekaligus) ----------
   hasil per channel: {id, kind, name, ok, mid, error, t}. reply = {channelId: messageId} */
async function fanOut(channels, text, reply) {
  const out = new Array(channels.length);
  let i = 0;
  const worker = async () => {
    while (i < channels.length) {
      const k = i++, ch = channels[k];
      const r = await sendOne(ch, text, reply && reply[ch.id]).catch(e => ({ ok: false, error: String(e && e.message || e).slice(0, 120) }));
      out[k] = { id: ch.id, kind: ch.kind, name: label(ch), ok: !!r.ok, mid: r.mid || '', error: r.ok ? '' : (r.error || 'Gagal.'), t: new Date().toISOString() };
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, channels.length) }, worker));
  return out;
}

module.exports = { parseChannel, publicChannel, parseDiscordUrl, label, sendOne, deleteOne, verify, fanOut };
