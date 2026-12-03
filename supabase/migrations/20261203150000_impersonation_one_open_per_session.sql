-- Admin "Sign in as": at most one open impersonation per admin session.
--
-- startImpersonation() (src/server/auth/impersonation.ts) locks the admin's session row before
-- it ends the session's open rows as 'replaced' and inserts the new one, so starts in one
-- session run one at a time. This index is the database guard for that rule.
--
-- Before the index is built, any older open row of a session that has a newer open row is
-- ended as 'replaced', which is what a serialized start would have done. There are none unless
-- two starts in one session raced before this change.

update app.impersonations i
set ended_at = now(), end_reason = 'replaced'
where i.ended_at is null
  and exists (
    select 1 from app.impersonations j
    where j.admin_session_id = i.admin_session_id
      and j.ended_at is null
      and (j.started_at, j.id) > (i.started_at, i.id)
  );

create unique index impersonations_one_open_per_session
  on app.impersonations (admin_session_id)
  where ended_at is null;
