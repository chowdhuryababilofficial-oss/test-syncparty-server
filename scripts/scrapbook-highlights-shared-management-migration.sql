-- SyncParty Highlights shared-management support (additive migration).
-- Apply only after reviewing against the target project's migration state.
-- Does not alter existing Highlight rows or captured message/playback data.

create table if not exists public.scrapbook_highlight_hidden (
  highlight_id text not null references public.scrapbook_highlights(id) on delete cascade,
  user_id text not null references public.users(id) on delete cascade,
  hidden_at bigint not null,
  primary key (highlight_id, user_id)
);
create index if not exists scrapbook_highlight_hidden_user_idx
  on public.scrapbook_highlight_hidden(user_id, hidden_at desc);

create table if not exists public.scrapbook_highlight_removal_requests (
  highlight_id text primary key references public.scrapbook_highlights(id) on delete cascade,
  requester_id text not null references public.users(id) on delete cascade,
  recipient_id text not null references public.users(id) on delete cascade,
  status text not null check (status in ('pending','approved','declined','cancelled')),
  created_at bigint not null,
  updated_at bigint not null,
  constraint scrapbook_highlight_removal_distinct_members check (requester_id <> recipient_id)
);
create index if not exists scrapbook_highlight_removal_recipient_idx
  on public.scrapbook_highlight_removal_requests(recipient_id, status, updated_at desc);

alter table public.scrapbook_highlight_hidden enable row level security;
alter table public.scrapbook_highlight_removal_requests enable row level security;
revoke all on table public.scrapbook_highlight_hidden from public, anon, authenticated;
revoke all on table public.scrapbook_highlight_removal_requests from public, anon, authenticated;
grant all on table public.scrapbook_highlight_hidden to service_role;
grant all on table public.scrapbook_highlight_removal_requests to service_role;

-- Atomic partner approval: request status and Highlight removal commit or roll
-- back together. The function is callable only by the relay service role.
create or replace function public.sp_approve_shared_highlight_removal(
  p_highlight_id text,
  p_user_id text
) returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_now bigint := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
  v_request_id text;
begin
  -- Re-check both relationship members inside the same transaction; the
  -- service-layer membership check is not the database authorization boundary.
  if not exists (
    select 1
      from public.scrapbook_highlight_removal_requests rr
      join public.scrapbook_highlights h on h.id = rr.highlight_id
      join public.relations r on r.id = h.relation_id
     where rr.highlight_id = p_highlight_id
       and rr.recipient_id = p_user_id
       and rr.status = 'pending'
       and h.scope = 'shared'
       and h.deleted_at is null
       and ((r.user1_id = rr.requester_id and r.user2_id = rr.recipient_id)
         or (r.user2_id = rr.requester_id and r.user1_id = rr.recipient_id))
  ) then return false; end if;

  update public.scrapbook_highlight_removal_requests
     set status = 'approved', updated_at = v_now
   where highlight_id = p_highlight_id
     and recipient_id = p_user_id
     and status = 'pending'
  returning highlight_id into v_request_id;
  if v_request_id is null then return false; end if;

  update public.scrapbook_highlights
     set deleted_at = v_now, updated_at = v_now
   where id = p_highlight_id
     and scope = 'shared'
     and deleted_at is null;
  if not found then
    raise exception 'Shared Highlight is no longer available';
  end if;
  return true;
end;
$$;
revoke all on function public.sp_approve_shared_highlight_removal(text,text) from public, anon, authenticated;
grant execute on function public.sp_approve_shared_highlight_removal(text,text) to service_role;
