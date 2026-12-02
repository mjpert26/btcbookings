-- Offboarding: end every way a user can act in the app.
--
-- app.revoke_user_access(p_user_id) deletes the user's web sessions and unused OAuth
-- authorization codes, and revokes their unexpired API keys and OAuth access and refresh
-- tokens. It returns how many sessions, API keys and OAuth tokens it ended. Only the service
-- connection calls it directly (for example when Entra reports the account disabled).
--
-- app.admin_revoke_user_access(p_user_id) is the same for admins under RLS. app_user has no
-- grant on app.sessions or app.oauth_codes, so deactivating a user from Admin > Users calls
-- this inside the transaction that sets is_active = false and writes the audit entry.
--
-- No new tables; RLS is unchanged.

create or replace function app.revoke_user_access(p_user_id uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  n_sessions int;
  n_api_keys int;
  n_oauth int;
begin
  delete from app.sessions where user_id = p_user_id;
  get diagnostics n_sessions = row_count;
  delete from app.oauth_codes where user_id = p_user_id and used_at is null;
  with revoked as (
    update app.api_tokens set revoked_at = now()
    where user_id = p_user_id and revoked_at is null and (expires_at is null or expires_at > now())
    returning kind
  )
  select count(*) filter (where kind = 'api_key'), count(*) filter (where kind <> 'api_key')
  into n_api_keys, n_oauth
  from revoked;
  return jsonb_build_object('sessions', n_sessions, 'apiKeys', n_api_keys, 'oauthTokens', n_oauth);
end;
$$;

revoke all on function app.revoke_user_access(uuid) from public;

create or replace function app.admin_revoke_user_access(p_user_id uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp as $$
begin
  if not app.is_admin() then
    raise exception 'admin role required' using errcode = '42501';
  end if;
  return app.revoke_user_access(p_user_id);
end;
$$;

revoke all on function app.admin_revoke_user_access(uuid) from public;
grant execute on function app.admin_revoke_user_access(uuid) to app_user;
