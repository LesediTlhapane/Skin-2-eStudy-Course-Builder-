-- ============================================================================
-- eStudy Master Course Builder — Migration 007: Shared AI Provider State
-- ============================================================================
-- Persists global AI provider and model health, cooldown windows, quota
-- observations, and last success/failure telemetry across Vercel serverless
-- instances so separate lambdas do not repeatedly hammer exhausted providers.
--
-- Security:
--   - RLS enabled; direct access revoked from anon and authenticated roles.
--   - Backend accesses strictly via service_role RPC functions.
--   - Never stores API keys, secrets, or tenant-private course content.
-- ============================================================================

create table if not exists public.ai_provider_state (
  state_key text primary key,
  provider text not null check (provider in ('gemini', 'groq', 'openai')),
  model_id text not null default '__provider__',
  health_state text not null default 'AVAILABLE' check (
    health_state in (
      'AVAILABLE',
      'RATE_LIMITED',
      'DAILY_QUOTA_EXHAUSTED',
      'BILLING_LIMIT_REACHED',
      'AUTHENTICATION_FAILED',
      'MODEL_UNAVAILABLE',
      'TEMPORARILY_UNAVAILABLE',
      'CONFIGURATION_ERROR'
    )
  ),
  quota_status text not null default 'UNKNOWN' check (
    quota_status in ('AVAILABLE', 'EXHAUSTED', 'UNKNOWN')
  ),
  cooldown_until timestamptz null,
  reset_at timestamptz null,
  reset_evidence text not null default 'unknown' check (
    reset_evidence in ('provider_header', 'provider_error', 'unknown')
  ),
  last_success_at timestamptz null,
  last_failure_at timestamptz null,
  last_failure_reason text null,
  last_failure_category text null,
  requests_remaining integer null,
  requests_limit integer null,
  tokens_remaining integer null,
  tokens_limit integer null,
  consecutive_failures integer not null default 0 check (consecutive_failures >= 0),
  updated_at timestamptz not null default now()
);

create index if not exists idx_ai_provider_state_provider
  on public.ai_provider_state (provider, model_id);

create index if not exists idx_ai_provider_state_cooldown
  on public.ai_provider_state (cooldown_until);

alter table public.ai_provider_state enable row level security;

revoke all on table public.ai_provider_state from anon, authenticated;

create or replace function public.upsert_ai_provider_state(
  p_state_key text,
  p_provider text,
  p_model_id text,
  p_health_state text,
  p_quota_status text,
  p_cooldown_until timestamptz,
  p_reset_at timestamptz,
  p_reset_evidence text,
  p_is_success boolean,
  p_failure_reason text,
  p_failure_category text,
  p_requests_remaining integer,
  p_requests_limit integer,
  p_tokens_remaining integer,
  p_tokens_limit integer
)
returns public.ai_provider_state
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_row public.ai_provider_state;
begin
  insert into public.ai_provider_state (
    state_key,
    provider,
    model_id,
    health_state,
    quota_status,
    cooldown_until,
    reset_at,
    reset_evidence,
    last_success_at,
    last_failure_at,
    last_failure_reason,
    last_failure_category,
    requests_remaining,
    requests_limit,
    tokens_remaining,
    tokens_limit,
    consecutive_failures,
    updated_at
  )
  values (
    p_state_key,
    p_provider,
    coalesce(nullif(trim(p_model_id), ''), '__provider__'),
    p_health_state,
    p_quota_status,
    p_cooldown_until,
    p_reset_at,
    coalesce(nullif(trim(p_reset_evidence), ''), 'unknown'),
    case when p_is_success then v_now else null end,
    case when p_is_success then null else v_now end,
    case when p_is_success then null else left(coalesce(p_failure_reason, ''), 240) end,
    case when p_is_success then null else p_failure_category end,
    p_requests_remaining,
    p_requests_limit,
    p_tokens_remaining,
    p_tokens_limit,
    case when p_is_success then 0 else 1 end,
    v_now
  )
  on conflict (state_key) do update
    set health_state = excluded.health_state,
        quota_status = case
          when excluded.quota_status = 'UNKNOWN' and not p_is_success and public.ai_provider_state.quota_status = 'EXHAUSTED'
            then public.ai_provider_state.quota_status
          else excluded.quota_status
        end,
        cooldown_until = case
          when p_is_success then null
          when public.ai_provider_state.cooldown_until is not null and excluded.cooldown_until is not null
            then greatest(public.ai_provider_state.cooldown_until, excluded.cooldown_until)
          else excluded.cooldown_until
        end,
        reset_at = case
          when p_is_success then excluded.reset_at
          else coalesce(excluded.reset_at, public.ai_provider_state.reset_at)
        end,
        reset_evidence = case
          when p_is_success then excluded.reset_evidence
          when excluded.reset_at is not null then excluded.reset_evidence
          else public.ai_provider_state.reset_evidence
        end,
        last_success_at = case
          when p_is_success then v_now
          else public.ai_provider_state.last_success_at
        end,
        last_failure_at = case
          when p_is_success then public.ai_provider_state.last_failure_at
          else v_now
        end,
        last_failure_reason = case
          when p_is_success then public.ai_provider_state.last_failure_reason
          else left(coalesce(p_failure_reason, ''), 240)
        end,
        last_failure_category = case
          when p_is_success then public.ai_provider_state.last_failure_category
          else p_failure_category
        end,
        requests_remaining = coalesce(excluded.requests_remaining, public.ai_provider_state.requests_remaining),
        requests_limit = coalesce(excluded.requests_limit, public.ai_provider_state.requests_limit),
        tokens_remaining = coalesce(excluded.tokens_remaining, public.ai_provider_state.tokens_remaining),
        tokens_limit = coalesce(excluded.tokens_limit, public.ai_provider_state.tokens_limit),
        consecutive_failures = case
          when p_is_success then 0
          else public.ai_provider_state.consecutive_failures + 1
        end,
        updated_at = v_now
  returning * into v_row;

  return v_row;
end;
$$;

create or replace function public.get_ai_provider_states()
returns setof public.ai_provider_state
language sql
security definer
set search_path = public
as $$
  select * from public.ai_provider_state;
$$;

revoke all on function public.upsert_ai_provider_state(
  text, text, text, text, text, timestamptz, timestamptz, text, boolean, text, text, integer, integer, integer, integer
) from public, anon, authenticated;
grant execute on function public.upsert_ai_provider_state(
  text, text, text, text, text, timestamptz, timestamptz, text, boolean, text, text, integer, integer, integer, integer
) to service_role;

revoke all on function public.get_ai_provider_states() from public, anon, authenticated;
grant execute on function public.get_ai_provider_states() to service_role;

notify pgrst, 'reload schema';
