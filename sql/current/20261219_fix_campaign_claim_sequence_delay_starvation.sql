-- Prevent a delay-blocked follow-up from starving eligible campaign leads.
-- Safe to run repeatedly. Exact sequence delays remain elapsed 24-hour periods.

drop function if exists public.claim_campaign_executions(text, integer);
drop function if exists public.claim_campaign_executions(uuid, integer);
drop function if exists public.claim_campaign_executions_fallback(text, integer);
drop function if exists public.claim_campaign_executions_fallback(uuid, integer);

create or replace function public.claim_campaign_executions(p_campaign_id uuid, p_limit integer)
returns table (id text, campaign_lead_id text, execution_id text)
language plpgsql
as $$
declare
  v_limit integer := greatest(coalesce(p_limit, 0), 0);
begin
  if v_limit = 0 then return; end if;
  return query
  with locked as (
    select cl.id
    from public.campaign_leads cl
    join public.campaigns c on c.id = cl.campaign_id
    where cl.campaign_id = p_campaign_id
      and c.status = 'running'
      and cl.status = 'queued'
      and (
        cl.next_retry_at is null
        or cl.next_retry_at <= now()
      )
      and (
        coalesce(cl.current_step, 1) <= 1
        or (
          cl.last_sent_at is not null
          and cl.last_sent_at + (
            greatest(coalesce((
              select max(coalesce(ss.delay_days, 0))
              from public.sequence_steps ss
              where ss.sequence_id = c.sequence_id
                and ss.step_number = cl.current_step
            ), 0), 0) * interval '1 day'
          ) <= now()
        )
      )
    order by cl.created_at asc
    for update of cl skip locked
    limit v_limit
  ), updated as (
    update public.campaign_leads cl
    set status = 'processing', processing_at = now(),
        execution_id = md5(random()::text || clock_timestamp()::text || cl.id::text)
    where cl.id in (select locked.id from locked)
    returning cl.id, cl.execution_id
  )
  select updated.id::text, updated.id::text, updated.execution_id::text from updated;
end;
$$;

create or replace function public.claim_campaign_executions_fallback(p_campaign_id uuid, p_limit integer)
returns table (id text, campaign_lead_id text, execution_id text)
language plpgsql
as $$
declare
  v_limit integer := greatest(coalesce(p_limit, 0), 0);
begin
  if v_limit = 0 then return; end if;
  return query
  with locked as (
    select cl.id
    from public.campaign_leads cl
    join public.campaigns c on c.id = cl.campaign_id
    where cl.campaign_id = p_campaign_id
      and c.status = 'running'
      and cl.status = 'queued'
      and (
        cl.next_retry_at is null
        or cl.next_retry_at <= now()
      )
      and (
        coalesce(cl.current_step, 1) <= 1
        or (
          cl.last_sent_at is not null
          and cl.last_sent_at + (
            greatest(coalesce((
              select max(coalesce(ss.delay_days, 0))
              from public.sequence_steps ss
              where ss.sequence_id = c.sequence_id
                and ss.step_number = cl.current_step
            ), 0), 0) * interval '1 day'
          ) <= now()
        )
      )
    order by cl.created_at asc
    for update of cl skip locked
    limit v_limit
  ), updated as (
    update public.campaign_leads cl
    set status = 'processing', processing_at = now(),
        execution_id = md5(random()::text || clock_timestamp()::text || cl.id::text)
    where cl.id in (select locked.id from locked)
    returning cl.id, cl.execution_id
  )
  select updated.id::text, updated.id::text, updated.execution_id::text from updated;
end;
$$;

notify pgrst, 'reload schema';
