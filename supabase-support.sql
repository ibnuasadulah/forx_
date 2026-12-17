-- Jalankan sekali di Supabase: SQL Editor > New query > tempel > Run.
-- Chat bantuan pribadi antara member dan admin (halaman Hubungi Kami -> dashboard "Bantuan").

create table if not exists public.support_messages (
  id           uuid        primary key default gen_random_uuid(),
  user_email   text        not null,                       -- member pemilik percakapan (huruf kecil)
  sender       text        not null check (sender in ('user','admin')),
  author_email text        not null,                       -- email yang menulis pesan
  text         text        not null,
  is_read      boolean     not null default false,         -- sudah dibaca oleh pihak penerima
  created_at   timestamptz not null default now()
);
create index if not exists support_messages_user_idx on public.support_messages (user_email, created_at);
create index if not exists support_messages_created_idx on public.support_messages (created_at desc);

-- RLS aktif TANPA policy: browser tidak bisa mengakses; hanya server (service_role).
alter table public.support_messages enable row level security;
grant usage on schema public to service_role;
grant all on table public.support_messages to service_role;
