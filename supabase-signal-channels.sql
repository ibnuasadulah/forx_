-- FOR-X: kirim sinyal ke channel Telegram/Discord dari Panel Admin > Sinyal VIP.
-- Jalankan sekali di Supabase SQL Editor (setelah supabase-content.sql). Aman diulang.
-- RLS aktif tanpa policy: tabel hanya diakses Node.js dengan SUPABASE_SECRET_KEY (token bot tidak pernah dikirim ke browser).

-- Tujuan kirim: 1 baris = 1 channel/grup/topik
create table if not exists public.signal_channels (
  id text primary key,
  kind text not null check (kind in ('telegram', 'discord')),
  name text not null,
  token text not null default '',      -- token bot Telegram (kosong untuk Discord)
  target text not null,                -- Telegram: chat id / @username; Discord: URL webhook
  topic text not null default '',      -- Telegram: ID topik (message_thread_id), opsional
  created timestamptz not null default now(),
  created_by text
);
create index if not exists signal_channels_created_idx on public.signal_channels (created);
alter table public.signal_channels enable row level security;

-- Tambahan kolom di tabel sinyal
alter table public.signals add column if not exists entry_to text;                          -- batas kedua zona entry (opsional)
alter table public.signals add column if not exists message text not null default '';       -- teks pesan yang dikirim ke channel
alter table public.signals add column if not exists sent jsonb not null default '[]'::jsonb; -- hasil kirim per channel: [{id,kind,name,ok,mid,error,t}]

-- Izin untuk server (secret/service_role key). Aman diulang.
grant usage on schema public to service_role;
grant all on public.signal_channels to service_role;
grant all on public.signals to service_role;
