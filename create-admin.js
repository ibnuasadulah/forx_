'use strict';
/* Membuat akun admin pertama (atau menaikkan akun yang sudah ada menjadi admin).

   Cara biasa (interaktif):   npm run create-admin
   Tanpa terminal interaktif: ADMIN_EMAIL=anda@email.com ADMIN_PASSWORD='sandi-panjang' ADMIN_NAME='Nama' npm run create-admin

   Aman dijalankan saat server sedang hidup: server membaca ulang data/users.json bila isinya berubah. */
const fs = require('fs'), path = require('path'), crypto = require('crypto'), readline = require('readline');
require('dotenv').config();
const DATA = path.join(__dirname, 'data'), FU = path.join(DATA, 'users.json');

fs.mkdirSync(DATA, { recursive: true });
let users = {};
try { users = JSON.parse(fs.readFileSync(FU, 'utf8')); } catch (e) { if (fs.existsSync(FU)) { console.error('data/users.json rusak atau tidak terbaca. Perbaiki dulu sebelum melanjutkan.'); process.exit(1); } }

const save = () => { const t = FU + '.tmp'; fs.writeFileSync(t, JSON.stringify(users)); fs.renameSync(t, FU); };
const hash = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');   /* sama dengan server.js */

const env = process.env, auto = !!(env.ADMIN_EMAIL && env.ADMIN_PASSWORD);
let rl, muted = false;
if (!auto) {
  rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
  const w = rl._writeToOutput;
  rl._writeToOutput = function (s) { if (muted && process.stdin.isTTY) { if (/[\r\n]/.test(s)) process.stdout.write('\n'); else if (s) process.stdout.write('*'); } else w.call(rl, s); };
}
const ask = (q, hidden) => new Promise(r => { process.stdout.write(q); muted = !!hidden; rl.question('', a => { muted = false; r(a.trim()); }); });

(async () => {
  const email = (auto ? env.ADMIN_EMAIL : await ask('Email admin: ')).trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 254) { console.error('Alamat email tidak valid.'); process.exit(1); }
  const existing = users[email];
  let pw = null, name = existing ? existing.name : null;

  if (existing) {
    console.log(`Akun ${email} sudah ada${existing.role === 'admin' ? ' dan sudah menjadi admin' : ''}.`);
    if (auto) pw = env.ADMIN_PASSWORD;
    else if (/^y/i.test(await ask('Ganti kata sandinya juga? (y/N): '))) pw = await ask('Kata sandi baru (min. 8 karakter): ', true);
  } else {
    name = (auto ? (env.ADMIN_NAME || 'Admin') : (await ask('Nama (Enter = Admin): ') || 'Admin')).slice(0, 60);
    pw = auto ? env.ADMIN_PASSWORD : await ask('Kata sandi (min. 8 karakter): ', true);
    if (!auto && pw !== await ask('Ulangi kata sandi: ', true)) { console.error('Kata sandi tidak sama.'); process.exit(1); }
  }
  if (pw !== null && (pw.length < 8 || pw.length > 128)) { console.error('Kata sandi harus 8 sampai 128 karakter.'); process.exit(1); }

  if (existing) {
    existing.role = 'admin';
    if (pw !== null) { existing.salt = crypto.randomBytes(16).toString('hex'); existing.hash = hash(pw, existing.salt); }
  } else {
    const salt = crypto.randomBytes(16).toString('hex');
    users[email] = { name, phone: '', salt, hash: hash(pw, salt), role: 'admin', created: new Date().toISOString() };
  }
  save();
  // Jika akun sudah ada di Supabase Auth, sinkronkan role profilnya juga.
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY) {
    try {
      const { createClient } = require('@supabase/supabase-js');
      const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
      let authUser = null;
      for (let page = 1; page <= 20 && !authUser; page++) {
        const { data, error } = await sb.auth.admin.listUsers({ page, perPage: 500 });
        if (error) throw error;
        authUser = (data.users || []).find(u => String(u.email || '').toLowerCase() === email) || null;
        if (!data.users || data.users.length < 500) break;
      }
      if (authUser) {
        const profile = { id: authUser.id, name: users[email].name || 'Admin', full_name: users[email].name || 'Admin', phone: users[email].phone || null, role: 'admin', updated_at: new Date().toISOString() };
        const { error } = await sb.from('profiles').upsert(profile, { onConflict: 'id' });
        if (error) throw error;
        console.log('Role admin juga sudah disinkronkan ke Supabase profiles.');
      } else {
        console.log('Akun belum ada di Supabase Auth; role akan ikut saat akun lama pertama kali login.');
      }
    } catch (e) {
      console.error('PERINGATAN: role lokal tersimpan, tetapi sinkronisasi Supabase gagal:', e.message);
      process.exitCode = 2;
    }
  }
  console.log(`Selesai. ${email} sekarang admin. Masuk lewat halaman masuk.html, lalu buka /admin.html.`);
  if (rl) rl.close();
})().catch(e => { console.error('Gagal:', e.message); process.exit(1); });
