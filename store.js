'use strict';
/* Penyimpanan chat, gambar, foto profil, dan log admin di Supabase (aktif bila CHAT_STORE=supabase).
   Tabel & bucket: supabase-storage-chat.sql. Menerima klien Supabase (admin/service role) agar mudah diuji. */
const MSG_LOAD = 2000;        // jumlah pesan terakhir yang dimuat ke memori saat server start
const STATE_KEY = 'chat_state';

module.exports = function makeStore(sb) {
  const fail = (what, error) => { throw new Error(what + ': ' + (error && error.message || error)); };
  let timer = null, dirty = null, saving = Promise.resolve();

  const toRow = m => ({ id: m.id, a: m.a, b: m.b, body: m.text || '', img: m.img || null, t: m.t, tg: m.tg || null, tn: m.tn || null });
  const fromRow = r => { const m = { id: r.id, a: r.a, b: r.b, text: r.body || '', img: r.img || null, t: Number(r.t) };
    if (r.tg) m.tg = r.tg; if (r.tn) m.tn = r.tn; return m; };

  return {
    /* Dipanggil sekali saat start. Gagal jelas bila tabel/bucket belum dibuat. */
    async load() {
      const { data: rows, error } = await sb.from('chat_messages').select('*').order('t', { ascending: false }).limit(MSG_LOAD);
      if (error) fail('Tabel chat_messages tidak bisa dibaca (sudah menjalankan supabase-storage-chat.sql?)', error);
      const { data: kv, error: e2 } = await sb.from('app_kv').select('value').eq('key', STATE_KEY).maybeSingle();
      if (e2) fail('Tabel app_kv tidak bisa dibaca', e2);
      const { error: e3 } = await sb.from('admin_log').select('id').limit(1);
      if (e3) fail('Tabel admin_log tidak bisa dibaca', e3);
      const { error: e4 } = await sb.storage.from('chat-images').list('', { limit: 1 });
      if (e4) fail('Bucket chat-images tidak bisa diakses', e4);
      const { error: e5 } = await sb.storage.from('avatars').list('', { limit: 1 });
      if (e5) fail('Bucket avatars tidak bisa diakses', e5);
      return { msgs: (rows || []).reverse().map(fromRow), state: (kv && kv.value) || {} };
    },
    async insertMsg(m) { const { error } = await sb.from('chat_messages').insert(toRow(m)); if (error) fail('insert chat', error); },
    async deleteMsg(id) { const { error } = await sb.from('chat_messages').delete().eq('id', id); if (error) fail('hapus chat', error); },

    /* Status kecil disimpan tertunda (maks. 1 tulis per ~1,5 dtk) agar tidak membanjiri database. */
    saveState(state) {
      dirty = state;
      if (timer) return;
      timer = setTimeout(() => { timer = null; this.flush().catch(e => console.error('[store] status chat gagal disimpan:', e.message)); }, 1500);
      timer.unref && timer.unref();
    },
    flush() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!dirty) return saving;
      const value = JSON.parse(JSON.stringify(dirty)); dirty = null;
      saving = saving.then(async () => {
        const { error } = await sb.from('app_kv').upsert({ key: STATE_KEY, value, updated_at: new Date().toISOString() }, { onConflict: 'key' });
        if (error) { dirty = dirty || value; fail('simpan status chat', error); }
      });
      return saving;
    },

    async putFile(bucket, name, buf, contentType) {
      const { error } = await sb.storage.from(bucket).upload(name, buf, { contentType, upsert: true, cacheControl: '3600' });
      if (error) fail('unggah ' + bucket, error);
    },
    async getFile(bucket, name) {
      const { data, error } = await sb.storage.from(bucket).download(name);
      if (error || !data) return null;
      return Buffer.from(await data.arrayBuffer());
    },
    async delFile(bucket, name) { const { error } = await sb.storage.from(bucket).remove([name]); if (error) console.error('[store] hapus file gagal:', error.message); },

    async logAdmin(e) {
      const { error } = await sb.from('admin_log').insert({ t: e.t, admin: e.admin, action: e.action, target: e.target || null, ip: e.ip || null, extra: e.extra && Object.keys(e.extra).length ? e.extra : null });
      if (error) console.error('[store] log admin gagal ditulis:', error.message);
    },
    async readLog(n) {
      const { data, error } = await sb.from('admin_log').select('*').order('t', { ascending: false }).limit(n);
      if (error) { console.error('[store] log admin gagal dibaca:', error.message); return []; }
      return (data || []).map(r => ({ t: new Date(r.t).toISOString(), admin: r.admin, action: r.action, target: r.target, ip: r.ip, ...(r.extra || {}) }));
    }
  };
};
