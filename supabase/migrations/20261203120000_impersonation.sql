-- Admin "Sign in as" (docs/superpowers/specs/2026-12-03-admin-sign-in-as-design.md).
--
-- 1. app.impersonations: one row per "sign in as". The id is the SHA-256 hex of the random
--    token in the impersonation cookie. A row is bound to the admin's own session and is
--    valid for at most 60 minutes. Written only by the service connection
--    (src/server/auth/impersonation.ts); admins may read it.
-- 2. app.audit_log.impersonator_user_id: the admin who was signed in as the actor. withUser()
--    sets app.impersonator_id for its transaction, so every entry written in it is stamped by
--    the column default. writeAudit() also sets it from the audit context for entries written
--    on the service connection.

create table app.impersonations (
  id text primary key,
  admin_user_id uuid not null references app.users (id) on delete cascade,
  admin_session_id text not null references app.sessions (id) on delete cascade,
  target_user_id uuid not null references app.users (id) on delete cascade,
  started_at timestamptz not null default now(),
  expires_at timestamptz not null,
  ended_at timestamptz,
  end_reason text check (end_reason in ('returned', 'signed_out', 'expired', 'replaced', 'invalid')),
  ip_hash text,
  user_agent text,
  check (admin_user_id <> target_user_id),
  check (expires_at <= started_at + interval '60 minutes')
);
create index impersonations_admin_idx on app.impersonations (admin_user_id, started_at desc);
create index impersonations_target_idx on app.impersonations (target_user_id, started_at desc);
create index impersonations_session_idx on app.impersonations (admin_session_id);
alter table app.impersonations enable row level security;
-- Admins may read the history; app_user never writes.
grant select on app.impersonations to app_user;
create policy impersonations_admin_select on app.impersonations for select to app_user using (app.is_admin());

alter table app.audit_log
  add column impersonator_user_id uuid
    default nullif(current_setting('app.impersonator_id', true), '')::uuid
    references app.users (id) on delete set null;

-- For the foreign key (users are rarely deleted) and for "who acted as whom" queries.
create index audit_log_impersonator_idx on app.audit_log (impersonator_user_id) where impersonator_user_id is not null;
