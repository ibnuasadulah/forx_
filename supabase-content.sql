-- FOR-X: tabel sinyal trading dan event/webinar.
-- Jalankan sekali di Supabase SQL Editor. Aman diulang (IF NOT EXISTS).
-- RLS aktif tanpa policy untuk anon/authenticated: akses dilakukan dari Node.js server
-- menggunakan SUPABASE_SECRET_KEY, bukan langsung dari browser.

create table if not exists public.signals (
  id text primary key,
  pair text not null,
  side text not null check (side in ('BUY', 'SELL')),
  tf text not null default '',
  entry text not null,
  sl text not null,
  tps jsonb not null default '[]'::jsonb,
  note text not null default '',
  status text not null default 'aktif' check (status in ('aktif', 'tp', 'sl', 'batal')),
  created timestamptz not null default now(),
  updated timestamptz not null default now(),
  created_by text
);
create index if not exists signals_created_idx on public.signals (created desc);
create index if not exists signals_status_idx on public.signals (status);
alter table public.signals enable row level security;

create table if not exists public.events (
  id text primary key,
  title text not null,
  type text not null check (type in ('webinar', 'event')),
  description text not null default '',
  speaker text not null default '',
  place text not null default '',
  link text not null default '',
  start_at timestamptz not null,
  end_at timestamptz,
  status text not null default 'jadwal' check (status in ('jadwal', 'batal')),
  created timestamptz not null default now(),
  updated timestamptz not null default now(),
  created_by text
);
create index if not exists events_start_idx on public.events (start_at);
create index if not exists events_status_idx on public.events (status);
alter table public.events enable row level security;

-- Fitur kirim sinyal ke Telegram/Discord: jalankan juga supabase-signal-channels.sql

-- Tidak membuat policy browser. Node.js menggunakan secret key di server.
