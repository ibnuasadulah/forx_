-- Jalankan sekali di Supabase: Dashboard > SQL Editor > New query > tempel > Run.
-- Menyimpan pesan dari formulir "Hubungi Kami" (kontak.html).

create table if not exists public.contact_messages (
  id         uuid        primary key default gen_random_uuid(),
  name       text        not null,
  email      text        not null,
  topic      text        not null default '',
  message    text        not null,
  ip         text,
  is_read    boolean     not null default false,
  created_at timestamptz not null default now()
);

create index if not exists contact_messages_created_idx on public.contact_messages (created_at desc);

-- RLS aktif TANPA policy: browser (kunci publishable) tidak bisa membaca/menulis.
-- Hanya server website (SUPABASE_SECRET_KEY) yang bisa mengakses tabel ini.
alter table public.contact_messages enable row level security;

-- Hak akses untuk server website (role service_role). Tanpa ini muncul "permission denied for table contact_messages".
grant usage on schema public to service_role;
grant all on table public.contact_messages to service_role;
