-- ============================================================================
-- eStudy Master Course Builder V2 — Creator Self-Review & Single-Reviewer QA Sign-Off
-- ============================================================================
-- Additive, non-breaking migration:
-- 1. Ensures course_approvals tracking columns exist even if migration 005
--    was skipped or partially applied.
-- 2. Drops the legacy uq_course_approvals_three_person_rule unique index so
--    course creators (author / reviewer / company_admin) can sign off all
--    Stage 6 QA checks themselves without requiring 3 separate accounts.
-- 3. Aligns course_approvals RLS policies and public.has_governance_role()
--    to include author, reviewer, and company_admin while keeping viewer
--    strictly read-only and preserving reviewer_id = auth.uid() binding.
-- ============================================================================

alter table public.course_approvals
  add column if not exists governance_role text,
  add column if not exists active boolean not null default true,
  add column if not exists revoked_at timestamptz,
  add column if not exists revoked_by uuid references public.user_profiles(id) on delete set null;

create index if not exists idx_course_approvals_active_lookup
  on public.course_approvals (company_id, course_id, stage, active, created_at desc);

-- Allow one user to approve multiple Stage 6 checks on the same course
drop index if exists public.uq_course_approvals_three_person_rule;

-- Keep one active approved record per governance role on a course
create unique index if not exists uq_course_approvals_active_role
  on public.course_approvals (company_id, course_id, role_key)
  where stage = 6 and decision = 'approved' and active = true;

create or replace function public.has_governance_role(target_company_id uuid, required_gov_role text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.company_memberships cm
    where cm.company_id = target_company_id
      and cm.user_id = auth.uid()
      and cm.membership_status = 'active'
      and cm.role in ('company_admin', 'author', 'reviewer')
  );
$$;

grant execute on function public.has_governance_role(uuid, text) to authenticated, service_role;

drop policy if exists "course_approvals_insert_reviewer" on public.course_approvals;
create policy "course_approvals_insert_reviewer"
  on public.course_approvals for insert
  to authenticated
  with check (
    public.has_company_role(company_id, array['company_admin', 'author', 'reviewer'])
    and reviewer_id is not null
    and reviewer_id = auth.uid()
  );

drop policy if exists "course_approvals_update_own_uncompleted" on public.course_approvals;
create policy "course_approvals_update_own_uncompleted"
  on public.course_approvals for update
  to authenticated
  using (
    public.has_company_role(company_id, array['company_admin', 'author', 'reviewer'])
    and reviewer_id = auth.uid()
    and not exists (
      select 1
      from public.courses c
      where c.id = course_approvals.course_id
        and c.company_id = course_approvals.company_id
        and c.lifecycle_status = 'completed'
    )
  )
  with check (
    reviewer_id = auth.uid()
  );

notify pgrst, 'reload schema';
