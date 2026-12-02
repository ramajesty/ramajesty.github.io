-- Outline Todo: 通知(プッシュ通知)の準備
-- Edge Function「notify」を作ったあとで、SQL Editor に全文を貼り付けて Run してください。
-- 何度実行しても同じ状態になるように書いてあります。

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- 通知を受け取る端末(ブラウザ)ごとの登録
create table if not exists public.push_subscriptions (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  endpoint   text not null unique,
  p256dh     text not null,
  auth       text not null,
  app_url    text not null default '',
  label      text not null default '',
  created_at timestamptz not null default now()
);
alter table public.push_subscriptions enable row level security;

-- 通知の設定(1人1行)
create table if not exists public.notify_settings (
  user_id         uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  morning_enabled boolean not null default true,
  morning_time    text not null default '08:00',
  weekdays_only   boolean not null default false,
  remind_enabled  boolean not null default true,
  remind_before   int not null default 15,
  tz              text not null default 'Asia/Tokyo',
  last_morning    text,
  updated_at      timestamptz not null default now()
);
alter table public.notify_settings enable row level security;

-- 送った通知の記録(同じ通知を2回送らないため。アプリからは見えない)
create table if not exists public.notify_log (
  user_id uuid not null references auth.users(id) on delete cascade,
  node_id uuid not null,
  kind    text not null,
  due_at  timestamptz not null,
  sent_at timestamptz not null default now(),
  primary key (node_id, kind, due_at)
);
alter table public.notify_log enable row level security;

-- 送信用の鍵など(アプリからは見えない。鍵は Edge Function が初回に自動で作る)
create table if not exists public.notify_private (
  id            int primary key default 1 check (id = 1),
  cron_secret   text not null,
  vapid_public  text,
  vapid_private text
);
alter table public.notify_private enable row level security;
insert into public.notify_private (id, cron_secret)
values (1, replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (id) do nothing;

drop policy if exists "own rows" on public.push_subscriptions;
drop policy if exists "own rows" on public.notify_settings;
create policy "own rows" on public.push_subscriptions for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "own rows" on public.notify_settings for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

revoke all on public.push_subscriptions, public.notify_settings, public.notify_log, public.notify_private from anon, authenticated;
grant select, insert, update, delete on public.push_subscriptions, public.notify_settings to authenticated;
grant select, insert, update, delete
  on public.push_subscriptions, public.notify_settings, public.notify_log, public.notify_private to service_role;

drop trigger if exists notify_settings_updated_at on public.notify_settings;
create trigger notify_settings_updated_at before update on public.notify_settings
  for each row execute function public.set_updated_at();

-- 5分ごとに Edge Function を呼ぶ(同じ名前なら上書き)
select cron.schedule(
  'outline-todo-notify',
  '*/5 * * * *',
  'select net.http_post(
     url := ''https://mvugwrdbbusoosssapll.supabase.co/functions/v1/notify'',
     headers := jsonb_build_object(''Content-Type'', ''application/json'', ''x-cron-secret'', (select cron_secret from public.notify_private where id = 1)),
     body := ''{"action":"run"}''::jsonb,
     timeout_milliseconds := 30000
   )'
);

-- 完了確認用: 4行(notify_log, notify_private, notify_settings, push_subscriptions)と、
-- 最後に「定期実行: 1」と表示されれば成功
select table_name::text from information_schema.tables
where table_schema = 'public' and table_name in ('push_subscriptions', 'notify_settings', 'notify_log', 'notify_private')
union all
select '定期実行: ' || count(*) from cron.job where jobname = 'outline-todo-notify'
order by 1;
