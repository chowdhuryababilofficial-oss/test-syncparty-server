-- SyncParty Scrapbook — durable pre-qualification watch evidence
-- Additive, safe to re-run. Does not create or mutate visible memories.

create table if not exists public.scrapbook_pending_watch (
  sitting_id text primary key,
  user_id text not null references public.users(id) on delete cascade,
  source_key text not null,
  identity_key text not null,
  content_type text not null check (content_type in ('movie','series','anime')),
  parent_provider text not null default '',
  parent_id text not null default '',
  parent_title text not null default '',
  room_id text,
  chapter_id text,
  destination text check (destination is null or destination in ('PERSONAL','SHARED')),
  co_sitting_id text,
  seq integer not null default 0 check (seq >= 0),
  watch_sec_cum bigint not null default 0 check (watch_sec_cum >= 0),
  together_sec_cum bigint not null default 0 check (together_sec_cum >= 0),
  interval_start bigint not null,
  interval_end bigint not null,
  entry jsonb not null,
  first_seen_at bigint not null,
  last_seen_at bigint not null,
  promoted_target_id text,
  promoted_destination text check (promoted_destination is null or promoted_destination in ('PERSONAL','SHARED')),
  promoted_at bigint,
  terminal_reason text
);

create index if not exists scrapbook_pending_watch_identity_idx
  on public.scrapbook_pending_watch (identity_key, last_seen_at desc);
create index if not exists scrapbook_pending_watch_user_idx
  on public.scrapbook_pending_watch (user_id, identity_key, last_seen_at desc);
create index if not exists scrapbook_pending_watch_chapter_idx
  on public.scrapbook_pending_watch (chapter_id, identity_key, last_seen_at desc)
  where chapter_id is not null;

alter table public.scrapbook_pending_watch enable row level security;
revoke all on public.scrapbook_pending_watch from anon, authenticated;
grant all on public.scrapbook_pending_watch to service_role;


-- Preserve historical pending-sitting intervals when replaying them into the V2 ledger.
-- Ordinary saves omit these JSON keys and retain the original derived interval behavior.
create or replace function public.sp_scrapbook_save_ledger(p_row jsonb, p_seq integer, p_now bigint, p_grace_ms bigint, p_fences jsonb default null)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  d public.sitting_decisions%rowtype;
  ch public.story_chapters%rowtype;
  l public.sitting_ledger%rowtype;
  has_l boolean;
  v_now bigint := greatest(coalesce(p_now, 0), public.sp_now_ms());
  v_target text := p_row->>'target_id';
  v_space text; v_jk text; v_gen integer; v_removed boolean;
  w bigint; tg bigint; v_status text;
  in_w bigint := greatest(0, coalesce((p_row->>'watch_cum')::bigint, 0));
  in_t bigint := greatest(0, coalesce((p_row->>'together_cum')::bigint, 0));
  v_interval_start bigint := coalesce(nullif(p_row->>'interval_start', '')::bigint, p_now - in_w * 1000);
  v_interval_end bigint := coalesce(nullif(p_row->>'interval_end', '')::bigint, p_now);
begin
  perform public.sp_scrapbook_check_fences(p_fences);
  select * into d from public.sitting_decisions where sitting_id = p_row->>'sitting_id';
  if not found or d.user_id <> p_row->>'user_id' then
    raise exception 'SP_INVALID: sitting % has no decision for this user', p_row->>'sitting_id' using errcode = 'SPV01';
  end if;
  if d.destination = 'SHARED' then
    select * into ch from public.story_chapters where id = d.chapter_id for share;
    if not found then return jsonb_build_object('status', 'chapter_missing'); end if;
    if ch.ended_at is not null and (d.decided_at > ch.ended_at or v_now > ch.ended_at + p_grace_ms) then
      return jsonb_build_object('status', 'chapter_closed');
    end if;
    select m.journey_key, m.journey_version into v_jk, v_gen from public.shared_memories m
      where m.id = v_target and m.chapter_id = d.chapter_id and m.source_key = d.source_key;
    if not found then raise exception 'SP_INVALID: target is not this sitting''s shared memory' using errcode = 'SPV01'; end if;
    v_space := 'c:' || d.chapter_id;
  else
    perform 1 from public.scrapbook_entries e where e.id = v_target and e.user_id = d.user_id and e.source_key = d.source_key;
    if not found then raise exception 'SP_INVALID: target is not this sitting''s scrapbook row' using errcode = 'SPV01'; end if;
    v_jk := p_row->>'journey_key';
    v_gen := coalesce((p_row->>'generation')::integer, 1);
    v_space := 'u:' || d.user_id;
  end if;
  select * into l from public.sitting_ledger where sitting_id = d.sitting_id for update;
  has_l := found;
  if has_l and p_seq <= l.last_seq then return jsonb_build_object('status', 'duplicate', 'ledger', to_jsonb(l)); end if;
  if has_l and l.target_id <> v_target then raise exception 'SP_INVALID: ledger target mismatch' using errcode = 'SPV01'; end if;
  -- FOR SHARE: a concurrent remove / restore of this generation serialises with this save.
  perform 1 from public.journey_state s where s.space = v_space and s.journey_key = v_jk and s.generation = v_gen for share;
  select exists (select 1 from public.journey_state s where s.space = v_space and s.journey_key = v_jk and s.removed_at is not null
                 and (s.generation = v_gen or s.removed_at >= d.decided_at)) into v_removed;
  if v_removed then return jsonb_build_object('status', 'removed'); end if;
  if not has_l then
    if p_row ? 'max_age_ms' and d.decided_at < v_now - (p_row->>'max_age_ms')::bigint then
      return jsonb_build_object('status', 'expired');
    end if;
    w := in_w; tg := least(in_t, w);
    insert into public.sitting_ledger (sitting_id, user_id, destination, target_id, co_sitting_id, last_seq, watch_sec_cum, together_sec_cum,
                                       interval_start, interval_end, applied_watch_sec, applied_together_sec, applied_sessions, updated_at)
    values (d.sitting_id, d.user_id, d.destination, v_target, d.co_sitting_id, p_seq, w, tg, v_interval_start, v_interval_end, 0, 0, 0, p_now)
    on conflict (sitting_id) do nothing
    returning * into l;
    if found then
      v_status := 'inserted';
    else
      select * into l from public.sitting_ledger where sitting_id = d.sitting_id for update;
      if p_seq <= l.last_seq then return jsonb_build_object('status', 'duplicate', 'ledger', to_jsonb(l)); end if;
    end if;
  end if;
  if v_status is null then
    w := greatest(l.watch_sec_cum, in_w);
    tg := greatest(l.together_sec_cum, least(in_t, w));
    update public.sitting_ledger set last_seq = p_seq, watch_sec_cum = w, together_sec_cum = tg,
      interval_start = least(l.interval_start, v_interval_start), interval_end = greatest(l.interval_end, v_interval_end), updated_at = p_now
    where sitting_id = d.sitting_id
    returning * into l;
    v_status := 'advanced';
  end if;
  update public.sitting_decisions set last_active_at = greatest(last_active_at, p_now) where sitting_id = d.sitting_id;
  return jsonb_build_object('status', v_status, 'ledger', to_jsonb(l));
end $$;

revoke execute on function public.sp_scrapbook_save_ledger(jsonb, integer, bigint, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.sp_scrapbook_save_ledger(jsonb, integer, bigint, bigint, jsonb) to service_role;
