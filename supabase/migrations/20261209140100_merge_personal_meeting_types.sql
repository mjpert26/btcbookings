-- Merges the personal copies of the same meeting type into shared meeting types
-- (docs/superpowers/specs/2026-12-09-shared-meeting-types-design.md, "The merge").
--
-- Input: personal event types (owner_user_id set) that are not merged yet, are not a language
-- variant and have no variants.
-- 1. Group by normalised name, language, sorted durations and default duration.
-- 2. Within a group, copies with the same settings signature (location, questions, reminders,
--    Salesforce settings, availability settings) become one shared type. Copies whose
--    signature differs are split into their own shared type; they are never merged into
--    another copy's settings. Larger sets of copies are created first (across all groups), so
--    the most used pages keep their slug; a slug already taken gets -2, -3, ...
-- 3. The source copy of a signature (whose settings, questions and Salesforce settings are
--    copied) is the active one, then the one with most bookings, then the most recently
--    updated, then the lowest id. The slug is the one most copies use.
-- 4. Each copy's owner is assigned (on when the copy was on; import_ready when the copy was
--    active in Calendly), the copy is marked merged and turned off, and the merge is logged in
--    app.event_type_merges with the copy's previous state.
--
-- Idempotent: only unmerged rows are read, and a signature that already has a shared type
-- (event_types.merge_key) is reused. app.bookings is never written.

set local lock_timeout = '3s';

create or replace function app.event_type_merge_group_key(p_id uuid) returns text
language sql stable set search_path = app, pg_temp as $$
  select lower(regexp_replace(btrim(e.name), '\s+', ' ', 'g'))
         || '|' || e.language
         || '|' || array_to_string(array(select d from unnest(e.durations) d order by d), ',')
         || '|' || e.default_duration
  from app.event_types e where e.id = p_id
$$;

create or replace function app.event_type_merge_signature(p_id uuid) returns text
language sql stable set search_path = app, pg_temp as $$
  select md5(jsonb_build_object(
    'location_type', e.location_type,
    'location_detail', coalesce(btrim(e.location_detail), ''),
    'reminders', to_jsonb(array(select x from unnest(e.reminder_offsets_min) x order by x desc)),
    'merchant_channels', to_jsonb(array(select x from unnest(e.merchant_reminder_channels) x order by x)),
    'agent_channels', to_jsonb(array(select x from unnest(e.agent_reminder_channels) x order by x)),
    'agent_offsets', to_jsonb(array(select x from unnest(e.agent_reminder_offsets_min) x order by x desc)),
    'schedule_id', e.schedule_id,
    'buffer_before', e.buffer_before_min,
    'buffer_after', e.buffer_after_min,
    'min_notice', e.min_notice_min,
    'max_per_day', e.max_per_day,
    'window', e.booking_window_days,
    'interval', e.slot_interval_min,
    'questions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', q.key,
        'type', q.type,
        'required', q.required,
        'label', coalesce((select jsonb_object_agg(k, lower(regexp_replace(btrim(v), '\s+', ' ', 'g'))) from jsonb_each_text(q.label) as l(k, v)), '{}'::jsonb),
        'options', q.options
      ) order by q.key)
      from app.event_type_questions q where q.event_type_id = e.id
    ), '[]'::jsonb),
    'salesforce', (
      select to_jsonb(s) - 'event_type_id' - 'updated_by' - 'updated_at' - 'created_at'
      from app.event_type_sf_settings s where s.event_type_id = e.id
    )
  )::text)
  from app.event_types e where e.id = p_id
$$;

do $$
declare
  g record;
  src record;
  new_id uuid;
  base_slug text;
  cand text;
  n int;
  created int := 0;
  merged int := 0;
begin
  create temp table merge_src on commit drop as
  select e.id, e.owner_user_id, e.slug, e.language, e.is_active, e.updated_at,
         coalesce((e.import_meta ->> 'active')::boolean, false) as import_ready,
         app.event_type_merge_group_key(e.id) as group_key,
         app.event_type_merge_group_key(e.id) || '#' || app.event_type_merge_signature(e.id) as merge_key,
         (select count(*) from app.bookings b where b.event_type_id = e.id) as bookings
  from app.event_types e
  where e.owner_user_id is not null
    and e.merged_into_event_type_id is null
    and e.parent_event_type_id is null
    and not exists (select 1 from app.event_types c where c.parent_event_type_id = e.id);

  for g in
    select merge_key, group_key, count(*) as copies
    from merge_src group by merge_key, group_key
    order by count(*) desc, group_key, merge_key
  loop
    select e.id into new_id from app.event_types e
    where e.merge_key = g.merge_key and e.owner_user_id is null and e.team_id is null;

    if new_id is null then
      select * into src from merge_src s where s.merge_key = g.merge_key
      order by s.is_active desc, s.bookings desc, s.updated_at desc, s.id limit 1;
      select s.slug into base_slug from merge_src s where s.merge_key = g.merge_key
      group by s.slug order by count(*) desc, (s.slug = src.slug) desc, s.slug limit 1;
      cand := base_slug;
      n := 1;
      while exists (
        select 1 from app.event_types e
        where e.owner_user_id is null and e.team_id is null and e.slug = cand and e.language = src.language
      ) loop
        n := n + 1;
        cand := left(base_slug, 60) || '-' || n;
      end loop;

      new_id := gen_random_uuid();
      insert into app.event_types
      select (jsonb_populate_record(null::app.event_types, to_jsonb(e) || jsonb_build_object(
        'id', new_id, 'owner_user_id', null, 'team_id', null, 'slug', cand, 'name', btrim(e.name),
        'is_active', true, 'parent_event_type_id', null, 'overrides', '{}'::text[],
        'import_source', null, 'import_ref', null, 'import_meta', null,
        'merge_key', g.merge_key, 'merged_into_event_type_id', null, 'merged_at', null,
        'created_at', now(), 'updated_at', now()
      ))).*
      from app.event_types e where e.id = src.id;

      insert into app.event_type_questions
      select (jsonb_populate_record(null::app.event_type_questions, to_jsonb(q) || jsonb_build_object(
        'id', gen_random_uuid(), 'event_type_id', new_id
      ))).*
      from app.event_type_questions q where q.event_type_id = src.id;

      insert into app.event_type_sf_settings
      select (jsonb_populate_record(null::app.event_type_sf_settings, to_jsonb(s) || jsonb_build_object(
        'event_type_id', new_id, 'updated_at', now()
      ))).*
      from app.event_type_sf_settings s where s.event_type_id = src.id;

      created := created + 1;
    end if;

    insert into app.event_type_assignments (event_type_id, user_id, is_active, import_ready)
    select new_id, s.owner_user_id, bool_or(s.is_active), bool_or(s.import_ready)
    from merge_src s where s.merge_key = g.merge_key
    group by s.owner_user_id
    on conflict (event_type_id, user_id) do update
      set is_active = app.event_type_assignments.is_active or excluded.is_active,
          import_ready = app.event_type_assignments.import_ready or excluded.import_ready;

    insert into app.event_type_merges (old_event_type_id, shared_event_type_id, owner_user_id, was_active, old_slug, merge_key)
    select s.id, new_id, s.owner_user_id, s.is_active, s.slug, g.merge_key
    from merge_src s where s.merge_key = g.merge_key
    on conflict (old_event_type_id) do nothing;

    update app.event_types e
    set merged_into_event_type_id = new_id, merged_at = now(), is_active = false, updated_at = now()
    from merge_src s
    where s.merge_key = g.merge_key and e.id = s.id;

    merged := merged + g.copies;
  end loop;

  raise notice 'merge_personal_meeting_types: % shared types created, % personal pages merged', created, merged;
end
$$;
