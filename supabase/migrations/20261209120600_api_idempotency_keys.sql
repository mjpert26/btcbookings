-- Launch APIs: idempotency keys for REST and MCP writes that create a resource (spec section 5).
--
-- The key is scoped to the caller exactly as apiIdempotencyKey() scopes booking keys:
-- "api_" + hex SHA-256 of "<caller user id>:<key>", so two admins or automations using the
-- same key do not collide. A row stays after its resource is deleted (a tombstone), so a
-- replay never recreates a deleted resource. The maintenance cron deletes rows older than 30
-- days. The API is admin-only, so select and insert are limited to admins.

create table if not exists app.api_idempotency_keys (
  key text primary key check (key ~ '^api_[0-9a-f]{64}$'),
  kind text not null check (char_length(kind) between 1 and 50),
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  resource_id uuid,
  created_at timestamptz not null default now()
);
create index if not exists api_idempotency_keys_created_idx on app.api_idempotency_keys (created_at);

alter table app.api_idempotency_keys enable row level security;
grant select, insert on app.api_idempotency_keys to app_user;
drop policy if exists api_idempotency_keys_select on app.api_idempotency_keys;
create policy api_idempotency_keys_select on app.api_idempotency_keys for select to app_user
  using (app.is_admin());
drop policy if exists api_idempotency_keys_insert on app.api_idempotency_keys;
create policy api_idempotency_keys_insert on app.api_idempotency_keys for insert to app_user
  with check (app.is_admin());
