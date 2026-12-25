-- Кипу — схема Supabase (Postgres).
-- Данные хранятся построчно, деревья собираются на клиенте по parent_id.
-- RLS включён везде: каждый пользователь видит только свои списки
-- и те, куда его пригласили (shares).

create table if not exists users_meta (
  user_id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default ''
);

create table if not exists lists (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  kind text not null default 'check' check (kind in ('tasks','check')),
  position int not null default 0,
  is_shared boolean not null default false,  -- общий (в т.ч. «Покупки»)
  updated_at timestamptz not null default now()
);

create table if not exists items (
  id uuid primary key default gen_random_uuid(),
  list_id uuid not null references lists(id) on delete cascade,
  parent_id uuid references items(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  text text not null default '',
  note text,
  due date,
  done boolean not null default false,
  position int not null default 0,
  linked uuid,                -- ссылка пункт-чеклиста → задача
  deleted boolean not null default false,   -- мягкое удаление для офлайн-синхро
  updated_at timestamptz not null default now()
);

-- Совместные списки: приглашение по коду из ссылки (?invite=CODE).
create table if not exists shares (
  list_id uuid not null references lists(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'edit' check (role in ('view','edit')),
  created_at timestamptz not null default now(),
  primary key (list_id, user_id)
);

create table if not exists invites (
  code text primary key,
  list_id uuid not null references lists(id) on delete cascade,
  role text not null default 'edit',
  created_at timestamptz not null default now()
);

create index if not exists items_list_idx on items(list_id);
create index if not exists items_parent_idx on items(parent_id);
create index if not exists shares_user_idx on shares(user_id);

-- updated_at триггер
create or replace function touch_updated_at() returns trigger as $$
begin new.updated_at = now(); return new; end $$ language plpgsql;
drop trigger if exists lists_touch on lists;
create trigger lists_touch before update on lists
  for each row execute function touch_updated_at();
drop trigger if exists items_touch on items;
create trigger items_touch before update on items
  for each row execute function touch_updated_at();

-- ============ этап 2: трекер таблеток ============
create table if not exists meds (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  text text not null default '',
  rule text not null default 'daily' check (rule in ('daily','alternate')),
  hint text,
  position int not null default 0,
  updated_at timestamptz not null default now()
);
create table if not exists med_logs (
  id uuid primary key default gen_random_uuid(),
  med uuid not null references meds(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  date date not null,
  created_at timestamptz not null default now(),
  unique (med, date)
);
create index if not exists med_logs_owner_idx on med_logs(owner_id);
alter table meds     enable row level security;
alter table med_logs enable row level security;
create policy "own meds"     on meds     for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());
create policy "own medlogs"  on med_logs for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());

-- ============ RLS ============
alter table lists  enable row level security;
alter table items  enable row level security;
alter table shares enable row level security;
alter table invites enable row level security;
alter table users_meta enable row level security;

-- читатель списка (владелец или приглашённый)
create or replace function can_read(list uuid) returns boolean as $$
  select exists (
    select 1 from lists l
    where l.id = list
      and (l.owner_id = auth.uid()
           or exists (select 1 from shares s
                      where s.list_id = list and s.user_id = auth.uid()))
  );
$$ language sql stable security definer;

create or replace function can_write(list uuid) returns boolean as $$
  select exists (
    select 1 from lists l
    where l.id = list
      and (l.owner_id = auth.uid()
           or exists (select 1 from shares s
                      where s.list_id = list and s.user_id = auth.uid()
                        and s.role = 'edit'))
  );
$$ language sql stable security definer;

create policy "own lists" on lists for all
  using (owner_id = auth.uid()
         or exists (select 1 from shares where shares.list_id = id
                    and shares.user_id = auth.uid()))
  with check (owner_id = auth.uid());

create policy "items read"  on items for select using (can_read(list_id));
create policy "items write" on items for insert with check (can_write(list_id) and owner_id = auth.uid());
create policy "items edit"  on items for update using (can_write(list_id));
create policy "items del"   on items for delete using (can_write(list_id));

create policy "shares read" on shares for select
  using (user_id = auth.uid()
         or exists (select 1 from lists where lists.id = list_id
                    and lists.owner_id = auth.uid()));

create policy "invites read" on invites for select
  using (exists (select 1 from lists where lists.id = list_id
                 and lists.owner_id = auth.uid())
         -- код из ссылки даёт право узнать, куда приглашают
         or true);

-- ============ realtime ============
-- Публикация таблиц для supabase_realtime:
do $$ begin
  alter publication supabase_realtime add table items;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table lists;
exception when duplicate_object then null; end $$;

-- RLS-фильтр realtime: событие придёт только тем, кто видит список
-- (включить настройку «Enable Realtime» для items и lists в дашборде).
