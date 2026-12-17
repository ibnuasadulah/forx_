-- Jalankan sekali di Supabase: Dashboard > SQL Editor > New query > tempel > Run.
-- Tabel ini menyimpan data per akun (akun demo trading, jurnal, saldo, garis gambar, indikator, favorit)
-- supaya sama di HP dan PC.

create table if not exists public.user_state (
  email      text   not null,          -- email akun di website (huruf kecil)
  key        text   not null,          -- mis. demo:email@contoh.com, journal:email@contoh.com
  value      text   not null,          -- isi data (JSON sebagai teks)
  updated_at bigint not null,          -- waktu simpan di server (milidetik)
  primary key (email, key)
);

-- Aktifkan RLS TANPA policy: browser (kunci publishable) tidak bisa membaca/menulis tabel ini sama sekali.
-- Hanya server website (memakai SUPABASE_SECRET_KEY) yang bisa mengaksesnya.
alter table public.user_state enable row level security;
