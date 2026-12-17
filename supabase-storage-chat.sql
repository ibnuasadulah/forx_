-- Jalankan sekali di Supabase: Dashboard > SQL Editor > New query > tempel > Run.
-- Memindahkan chat komunitas, foto profil, gambar chat, dan log admin dari folder data/ ke Supabase.
-- Aman dijalankan ulang (if not exists / on conflict).

-- 1) Pesan chat komunitas (tambah/hapus per baris; dimuat 2000 terakhir ke memori server saat start)
create table if not exists public.chat_messages (
  id         text        primary key,
  a          text        not null,          -- pengirim (email, atau '#bot')
  b          text        not null,          -- tujuan ('#group')
  body       text        not null default '',
  img        text,                          -- id gambar (24 hex) bila ada
  t          bigint      not null,          -- waktu kirim (ms epoch), dipakai urutan & tanda dibaca
  tg         text,                          -- email yang di-tag bot sambutan
  tn         text,                          -- nama yang di-tag
  created_at timestamptz not null default now()
);
create index if not exists chat_messages_t_idx on public.chat_messages (t desc);

-- 2) Status kecil chat (tanda dibaca, metadata gambar & foto profil, daftar yang sudah disambut bot)
create table if not exists public.app_kv (
  key        text        primary key,
  value      jsonb       not null,
  updated_at timestamptz not null default now()
);

-- 3) Log tindakan admin: hanya boleh ditambah, tidak boleh diubah atau dihapus
create table if not exists public.admin_log (
  id     bigint generated always as identity primary key,
  t      timestamptz not null default now(),
  admin  text        not null,
  action text        not null,
  target text,
  ip     text,
  extra  jsonb
);
create index if not exists admin_log_t_idx on public.admin_log (t desc);

create or replace function public.admin_log_append_only() returns trigger
language plpgsql as $$ begin raise exception 'admin_log bersifat append-only'; end $$;
drop trigger if exists admin_log_no_change on public.admin_log;
create trigger admin_log_no_change before update or delete on public.admin_log
  for each row execute function public.admin_log_append_only();

-- 4) RLS aktif TANPA policy: browser (kunci publishable) tidak bisa membaca/menulis.
--    Hanya server website (SUPABASE_SECRET_KEY / service_role) yang bisa mengakses.
alter table public.chat_messages enable row level security;
alter table public.app_kv        enable row level security;
alter table public.admin_log     enable row level security;

grant usage on schema public to service_role;
grant all on table public.chat_messages, public.app_kv, public.admin_log to service_role;
grant usage, select on all sequences in schema public to service_role;
revoke all on table public.chat_messages, public.app_kv, public.admin_log from anon, authenticated;

-- 5) Bucket privat untuk gambar chat dan foto profil (tidak ada URL publik; server yang menyajikan setelah cek login)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('chat-images', 'chat-images', false, 3145728, array['image/png','image/jpeg','image/gif','image/webp']),
  ('avatars',     'avatars',     false,  409600, array['image/png','image/jpeg','image/webp'])
on conflict (id) do update set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;
