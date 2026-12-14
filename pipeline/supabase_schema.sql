-- 在 Supabase SQL Editor 执行。前端只需 Project URL 与 anon public key。
create extension if not exists pgcrypto;

create table if not exists public.admin_members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.prediction_snapshots (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  dedup_key text not null,
  match_key text not null,
  source text not null,
  source_match_id text,
  league text,
  match_date date,
  kickoff timestamptz,
  home_name text not null,
  away_name text not null,
  odds jsonb,
  odds_hash text not null,
  model_release text not null,
  prediction jsonb not null,
  captured_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique(user_id, dedup_key)
);

create table if not exists public.question_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  question text not null,
  answer text not null,
  match_key text,
  model_release text,
  snapshot_id uuid references public.prediction_snapshots(id) on delete set null,
  source text not null default 'chat',
  created_at timestamptz not null default now()
);

create index if not exists prediction_user_created_idx on public.prediction_snapshots(user_id, created_at desc);
create index if not exists prediction_match_idx on public.prediction_snapshots(match_key, match_date);
create index if not exists prediction_release_idx on public.prediction_snapshots(model_release);
create index if not exists question_user_created_idx on public.question_logs(user_id, created_at desc);
create index if not exists question_created_idx on public.question_logs(created_at desc);

alter table public.admin_members enable row level security;
alter table public.prediction_snapshots enable row level security;
alter table public.question_logs enable row level security;

create policy "admin read own membership" on public.admin_members
  for select to authenticated using (user_id = auth.uid());
create policy "snapshot read own or admin" on public.prediction_snapshots
  for select to authenticated using (
    user_id = auth.uid() or exists (select 1 from public.admin_members a where a.user_id = auth.uid())
  );
create policy "snapshot insert own" on public.prediction_snapshots
  for insert to authenticated with check (user_id = auth.uid());
create policy "snapshot delete own" on public.prediction_snapshots
  for delete to authenticated using (user_id = auth.uid());
create policy "question read own or admin" on public.question_logs
  for select to authenticated using (
    user_id = auth.uid() or exists (select 1 from public.admin_members a where a.user_id = auth.uid())
  );
create policy "question insert own" on public.question_logs
  for insert to authenticated with check (user_id = auth.uid());
create policy "question delete own" on public.question_logs
  for delete to authenticated using (user_id = auth.uid());

-- 首次登录后，把返回的账号 UUID 替换到下方并在 SQL Editor 单独执行：
-- insert into public.admin_members(user_id) values ('你的账号UUID') on conflict do nothing;
