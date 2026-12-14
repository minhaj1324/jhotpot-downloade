-- Log of download requests made through the "grab" Edge Function.
-- RLS is on with no policies: only the Edge Function (service role / secret key) can read or write.
create table public.downloads (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  platform text not null,
  mode text not null check (mode in ('video', 'audio')),
  engine text,
  ok boolean not null default true,
  error text,
  source_url text,
  title text
);

alter table public.downloads enable row level security;

create index downloads_created_at_idx on public.downloads (created_at desc);

comment on table public.downloads is 'Jhotpot downloader request log. source_url is kept only for failed requests (for debugging).';
