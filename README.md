# FOR-X

Situs FOR-X: halaman statis (`public/`) + server kecil (`server.js`) untuk daftar, masuk, dasbor anggota, dan panel admin.
Butuh Node.js 22 atau lebih baru. Dependensi (`@supabase/supabase-js`, `dotenv`) dipasang dengan `npm install`.

## Menjalankan

```bash
npm start            # http://localhost:3000  (ubah port dengan PORT=8080)
```

Data pengguna dan sesi disimpan sebagai file JSON di folder `data/` (dibuat otomatis).
**Backup folder `data/` secara rutin.** Folder ini harus berada di disk permanen pada hosting.
Untuk hosting tanpa disk permanen, pindahkan chat/gambar/foto/log admin ke Supabase: lihat `docs/PINDAH-CHAT-KE-SUPABASE.md` (`CHAT_STORE=supabase`).

## Variabel lingkungan

Server membaca variabel dari file `.env` (lewat `dotenv`) maupun dari lingkungan hosting.
Di hosting, cukup atur lewat panel hosting. File `.env` jangan ikut di-commit atau dibagikan (sudah ada di `.gitignore`).

| Variabel | Fungsi |
|---|---|
| `PORT` | Port server (bawaan 3000). |
| `COOKIE_SECURE=1` | Wajib saat situs memakai HTTPS: cookie login hanya dikirim lewat HTTPS. |
| `TRUST_PROXY=1` | Aktifkan bila server berada di belakang Nginx/Cloudflare agar IP asli pengunjung terbaca. |

## Panel admin

Alamat: `/admin.html`. Fitur: ringkasan pendaftar, cari pengguna, reset kata sandi (sandi sementara, tampil sekali),
ubah peran, aktivasi VIP manual, hapus akun, lihat dan cabut sesi login, serta riwayat tindakan admin (`data/admin-log.jsonl`).

**Catatan:** VIP kini gratis untuk semua anggota (`vipOn` di `server.js` selalu bernilai true), jadi aktivasi manual di bawah tidak lagi diperlukan.

**Aktivasi VIP manual** (tidak terpakai saat VIP gratis): di tab Pengguna, tombol **Beri VIP** / **Kelola VIP** pada tiap baris.
Pilih tanggal berakhir (atau tombol cepat +30/+90/+180/+365 hari), lalu **Aktifkan VIP** atau **Perpanjang**; **Cabut VIP** menghentikan VIP seketika.
VIP berlaku sampai pukul 23.59 WIB pada tanggal berakhir dan kedaluwarsa otomatis. Datanya disimpan di `data/users.json` (kolom `vipUntil`),
dan setiap tindakan masuk ke riwayat admin. Status tampil ke pengguna lewat `/api/me` (`vip_active`, `vip_until`).

**Membuat admin pertama** (jalankan di server; boleh saat server sedang hidup):

```bash
npm run create-admin
```

Tanpa terminal interaktif (misalnya hosting yang hanya menyediakan variabel lingkungan):

```bash
ADMIN_EMAIL=anda@email.com ADMIN_PASSWORD='sandi-panjang-anda' ADMIN_NAME='Nama Anda' npm run create-admin
```

Skrip yang sama bisa dipakai untuk menaikkan akun yang sudah ada menjadi admin, atau mengganti kata sandi admin yang lupa.

**Cara masuk:** login dulu lewat `masuk.html` dengan akun admin, lalu buka `/admin.html`.
Bagi siapa pun yang bukan admin, `/admin.html` dan `/api/admin/*` tampak tidak ada (404).

Pengamanan yang aktif: pengecekan peran di server, pembatasan permintaan, pengecekan `Origin` pada setiap tindakan,
konfirmasi sebelum menghapus, admin tidak bisa mengubah atau menghapus akunnya sendiri, dan halaman tidak di-cache
serta tidak diindeks mesin pencari. Bila memakai Nginx/Cloudflare, teruskan header `Host` asli ke server
(`proxy_set_header Host $host;`) agar pengecekan `Origin` berjalan benar.

## Forum Komunitas (pesan antar member)

Menu **Forum Komunitas** di dasbor: semua member yang sudah masuk bisa mencari member lain, mengirim pesan pribadi, dan melampirkan gambar
(JPG/PNG/WEBP/GIF, maks 3 MB; gambar besar dikecilkan otomatis di browser). Pesan disimpan di `data/chat.json`, gambar di `data/chat-images/`
(tidak publik, hanya bisa dibuka oleh pengirim dan penerima). Email dan nomor telepon member tidak pernah ditampilkan ke member lain.
Foto profil member diunggah dari halaman Profil Saya ke `data/avatars/` (maks 400 KB, hanya bisa dilihat member yang sudah login) dan tampil di samping pesan mereka; tanpa foto, yang tampil adalah huruf inisial.
Batas: 40 pesan per menit per akun. **Ikut backup folder `data/`** agar riwayat chat tidak hilang.

## Kalender Ekonomi

Dashboard memakai data Forex Factory lewat feed JSON publiknya: `https://nfs.faireconomy.media/ff_calendar_thisweek.json`,
diambil server lewat `/api/calendar` (hanya untuk pengguna yang sudah masuk) dan di-cache 30 menit. Server butuh akses internet keluar.
Feed gratis itu hanya memuat minggu berjalan dan tanpa nilai "actual". Kolom **Actual** diambil dari actor Apify
`pintostudio/trader-calendar-forexfactory-com` (berbayar per hasil, sekitar $10 per 1.000 hasil; cek harga terbaru di halaman actor).
Isi di `.env`:

```
APIFY_TOKEN=apify_api_xxxxxxxxxxxx
# opsional (nilai bawaan di kanan)
APIFY_CAL_MIN_MINUTES=20          # jeda minimum antar panggilan
APIFY_CAL_MAX_RUNS_PER_DAY=8      # batas panggilan per hari (UTC); 0 = matikan actual
APIFY_CAL_IMPACTS=high,medium     # impact yang dicari actual-nya
APIFY_CAL_CURRENCIES=USD           # mata uang yang dicari actual-nya (bawaan USD; ALL = semua, lebih mahal)
```

Server hanya memanggil Apify saat ada berita Sedang/Tinggi yang sudah rilis tetapi belum punya actual, dan hanya bila ada
pengguna yang membuka kalender. Hasil disimpan di `data/cal-actual.json`. Tanpa `APIFY_TOKEN` kolom Actual disembunyikan.
Pasang juga batas pengeluaran bulanan di akun Apify.

## Keamanan umum

- Kata sandi disimpan sebagai hash scrypt dengan salt; sesi disimpan sebagai hash token.
- Cookie `sid`: HttpOnly, SameSite=Lax, dan Secure bila `COOKIE_SECURE=1`.
- Percobaan daftar dan masuk dibatasi per IP.
- Pasang HTTPS di hosting produksi.

## Struktur

```
server.js            server (file statis + API)
user-state.js        data akun demo/jurnal per akun (/api/state)
market.js            harga pasar nyata untuk terminal
mailer.js            email reset kata sandi
create-admin.js      pembuat admin pertama (npm run create-admin)
supabase-*.sql       skema tabel Supabase (jalankan di SQL Editor)
scripts/             skrip migrasi sekali jalan ke Supabase
docs/                catatan fitur & panduan setup
public/              situs (HTML, CSS, JS, gambar)
  admin.html         panel admin
data/                dibuat otomatis: users.json, sessions.json, admin-log.jsonl, dll.
```

## Data akun yang sama di semua perangkat (akun demo, jurnal, dll.)

Akun demo di Terminal Trading, jurnal, saldo, garis gambar, indikator, dan favorit kini disimpan di server per akun
(`GET/POST /api/state`, kode di `user-state.js`), bukan hanya di browser. Jadi login dari HP dan PC menampilkan data yang sama.
Di browser, `public/js/cloud.js` mengambil data saat halaman dibuka dan mengirim perubahan ke server.

- **Tanpa Supabase** (uji lokal): data tersimpan di `data/user-state.json`.
- **Dengan Supabase** (disarankan untuk hosting gratis, karena file lokal bisa terhapus saat deploy ulang):
  1. Jalankan isi `supabase-user-state.sql` di Supabase (SQL Editor).
  2. Isi variabel lingkungan `SUPABASE_URL` (alamat dasar, mis. `https://xxxx.supabase.co`; akhiran `/rest/v1/` dibuang otomatis)
     dan `SUPABASE_SECRET_KEY` (kunci rahasia/service role). Kunci ini hanya untuk server: jangan taruh di folder `public/`, di `.env.example`, atau di zip yang dibagikan.
- Bila dua perangkat menyimpan bergantian, halaman yang usang tidak akan menimpa data yang lebih baru: halaman itu
  otomatis dimuat ulang dengan data terbaru dari server. Harga simulasi (bukan transaksi) dikirim paling cepat tiap 60 detik.
- Data lama yang hanya ada di satu perangkat diunggah otomatis saat perangkat itu membuka dashboard/terminal pertama kali setelah pembaruan. Buka dulu di perangkat yang transaksinya ingin dipertahankan.
