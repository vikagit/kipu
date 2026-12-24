-- Кипу: исправление рекурсии RLS (данные не заливались из-за цикла lists↔shares)

create or replace function is_list_owner(list uuid) returns boolean as $$
  select exists (select 1 from lists l where l.id = list and l.owner_id = auth.uid());
$$ language sql stable security definer;

drop policy if exists "own lists" on lists;
create policy "own lists" on lists for all
  using (owner_id = auth.uid() or can_read(id))
  with check (owner_id = auth.uid() or can_write(id));

drop policy if exists "shares read" on shares;
create policy "shares read" on shares for select
  using (user_id = auth.uid() or is_list_owner(list_id));

drop policy if exists "invites read" on invites;
create policy "invites read" on invites for select
  using (is_list_owner(list_id));
