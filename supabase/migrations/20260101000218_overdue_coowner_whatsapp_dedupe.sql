-- Audit follow-up 2026-11-22 (docs/WHATSAPP_AI_AUDIT.md): three verified defects, fixed together because each is a
-- small, additive change and none depends on the AI assistant.
--
-- 1. DATA-01 (High): rent is never marked "overdue" by date.
--    recompute_rent_schedule_status() (159) is the one place a schedule's status is computed and it DOES return
--    'overdue' for an unpaid schedule whose due date has passed -- but it only runs when a payment is recorded,
--    reversed or matched. An invoiced schedule nobody pays therefore stays 'invoiced' forever, so
--    rent_schedules_overdue_unreminded() (106) never returns it, the overdue WhatsApp notice never fires and every
--    report that counts status = 'overdue' under-counts. Verified on p0 by pgTAP (overdue_and_coowner.test.sql).
--    Fix: mark_overdue_rent_schedules() re-runs that same function for every invoiced schedule that is past due, so
--    there is still exactly one formula. The daily job calls it before the reminder sweep. Partial payments keep
--    'partial' (recompute's own rule) -- unchanged.
--
-- 2. Co-owner access survives removal (High, access control).
--    sync_owner_property_access() (083) grants an 'owner' property_access row when a share is inserted, and an
--    'owner' grant alone is enough to read the property, its units, leases, documents and expenses (072). Nothing
--    removed it when the share was deleted (properties/[id]/owners/[ownerId] DELETE), when the owner record was
--    deleted, or when the owner's login was unlinked. Verified on p0 by pgTAP: after the DELETE the removed co-owner
--    could still select the property.
--    Fix: triggers that remove the 'owner' grant once the user holds no remaining share in that property, plus a
--    one-off clean-up of grants that are already stale. Only property_role = 'owner' rows are touched: staff roles
--    (administrator, property_manager, ...) are never assigned 'owner' (STAFF_PROPERTY_ROLES) and are left alone.
--
-- 3. WA-03 follow-up: concurrent duplicate WhatsApp sends.
--    dispatchWhatsApp() records the row before calling Meta and treats a unique violation as "already sent", but
--    without a unique index two concurrent runs could both pass the check. This adds the index. If duplicates
--    already exist the migration stops with a clear message instead of guessing which row to keep.
--
-- Additive except for (2)'s clean-up, which deletes only stale 'owner' grants. Rollback:
-- supabase/rollback/20260101000218_down.sql (drops the functions, triggers and index; every grant removed by the
-- clean-up or the triggers is written to audit_events as 'property_access.owner_revoked' and is not recreated).

-- ---------------------------------------------------------------------------------------------------------------
-- 1. DATA-01
-- ---------------------------------------------------------------------------------------------------------------
create or replace function public.mark_overdue_rent_schedules()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
  v_count integer := 0;
  v_status public.rent_schedule_status;
begin
  for v_id in
    select rs.id from public.rent_schedules rs
    where rs.status = 'invoiced' and rs.due_date < current_date
    order by rs.due_date, rs.id
  loop
    perform public.recompute_rent_schedule_status(v_id);
    select status into v_status from public.rent_schedules where id = v_id;
    if v_status = 'overdue' then
      v_count := v_count + 1;
    end if;
  end loop;
  return v_count;
end;
$$;

comment on function public.mark_overdue_rent_schedules() is
  'DATA-01 fix (218). Re-runs recompute_rent_schedule_status() -- the single status formula -- for every invoiced
   schedule whose due date has passed, so unpaid rent becomes overdue by date and not only when a payment event
   happens. Returns how many schedules are now overdue. Service role only (daily job).';

revoke execute on function public.mark_overdue_rent_schedules() from public, anon, authenticated;
grant execute on function public.mark_overdue_rent_schedules() to service_role;

-- ---------------------------------------------------------------------------------------------------------------
-- 2. Co-owner access revocation
-- ---------------------------------------------------------------------------------------------------------------
create or replace function public.revoke_owner_property_access_if_unlinked(p_property_id uuid, p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  with removed as (
    delete from public.property_access pa
    where pa.property_id = p_property_id
      and pa.user_id = p_user_id
      and pa.property_role = 'owner'
      and not exists (
        select 1
        from public.property_owners po
        join public.owners o on o.id = po.owner_id
        where po.property_id = p_property_id and o.user_id = p_user_id
      )
    returning pa.id, pa.property_id, pa.user_id
  )
  insert into public.audit_events (org_id, actor_type, actor_user_id, action, entity_type, entity_id, before)
  select p.org_id, 'system', auth.uid(), 'property_access.owner_revoked', 'property_access', r.id,
         jsonb_build_object('propertyId', r.property_id, 'userId', r.user_id, 'propertyRole', 'owner')
  from removed r join public.properties p on p.id = r.property_id;
end;
$$;

comment on function public.revoke_owner_property_access_if_unlinked(uuid, uuid) is
  'Removes a user''s owner-role property_access on one property once they hold no share in it through any linked
   owners row. Never touches staff roles. Called by the property_owners / owners triggers (218).';

revoke execute on function public.revoke_owner_property_access_if_unlinked(uuid, uuid) from public, anon, authenticated;
grant execute on function public.revoke_owner_property_access_if_unlinked(uuid, uuid) to service_role;

create or replace function public.revoke_owner_access_on_share_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid;
begin
  if tg_op = 'DELETE'
     or (tg_op = 'UPDATE' and (new.property_id <> old.property_id or new.owner_id <> old.owner_id)) then
    select user_id into v_user_id from public.owners where id = old.owner_id;
    if v_user_id is not null then
      perform public.revoke_owner_property_access_if_unlinked(old.property_id, v_user_id);
    end if;
  end if;
  if tg_op = 'UPDATE' and (new.property_id <> old.property_id or new.owner_id <> old.owner_id) then
    -- The share moved: the new holder gets the same grant an insert would give (083's sync rule).
    select user_id into v_user_id from public.owners where id = new.owner_id;
    if v_user_id is not null then
      insert into public.property_access (property_id, user_id, property_role, granted_by)
      values (new.property_id, v_user_id, 'owner', coalesce(auth.uid(), v_user_id))
      on conflict (property_id, user_id) do nothing;
    end if;
  end if;
  return null;
end;
$$;

create trigger revoke_owner_access_on_share_change_trigger
  after delete or update of property_id, owner_id on public.property_owners
  for each row execute function public.revoke_owner_access_on_share_change();

create or replace function public.revoke_owner_access_on_unlink()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_property_id uuid;
begin
  if old.user_id is not null and (tg_op = 'DELETE' or new.user_id is distinct from old.user_id) then
    -- On DELETE the owner's property_owners rows are removed first by their own cascade, and the share trigger
    -- above already ran for each; this pass covers unlinking a login (user_id cleared or changed).
    for v_property_id in
      select pa.property_id from public.property_access pa
      where pa.user_id = old.user_id and pa.property_role = 'owner'
    loop
      perform public.revoke_owner_property_access_if_unlinked(v_property_id, old.user_id);
    end loop;
  end if;
  return null;
end;
$$;

create trigger revoke_owner_access_on_unlink_trigger
  after delete or update of user_id on public.owners
  for each row execute function public.revoke_owner_access_on_unlink();

revoke execute on function public.revoke_owner_access_on_share_change() from public, anon, authenticated;
revoke execute on function public.revoke_owner_access_on_unlink() from public, anon, authenticated;

-- One-off clean-up: owner grants whose holder no longer has any share in that property (each removal is written to
-- audit_events by the function).
select public.revoke_owner_property_access_if_unlinked(pa.property_id, pa.user_id)
from public.property_access pa
where pa.property_role = 'owner'
  and not exists (
    select 1
    from public.property_owners po
    join public.owners o on o.id = po.owner_id
    where po.property_id = pa.property_id and o.user_id = pa.user_id
  );

-- ---------------------------------------------------------------------------------------------------------------
-- 3. One live outbound WhatsApp message per (entity, template)
-- ---------------------------------------------------------------------------------------------------------------
do $$
declare
  v_dupes integer;
begin
  select count(*) into v_dupes from (
    select 1 from public.whatsapp_messages
    where direction = 'outbound' and status <> 'failed'
      and related_entity_type is not null and related_entity_id is not null and template_name is not null
    group by related_entity_type, related_entity_id, template_name
    having count(*) > 1
  ) d;
  if v_dupes > 0 then
    raise exception 'whatsapp_messages has % duplicated outbound (entity, template) groups; review them before applying 218', v_dupes;
  end if;
end;
$$;

create unique index whatsapp_messages_outbound_once_idx
  on public.whatsapp_messages (related_entity_type, related_entity_id, template_name)
  where direction = 'outbound' and status <> 'failed'
    and related_entity_type is not null and related_entity_id is not null and template_name is not null;
