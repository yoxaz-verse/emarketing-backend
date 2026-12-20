begin;

alter table public.reply_ingest_events
  add column if not exists campaign_id uuid references public.campaigns(id) on delete set null,
  add column if not exists campaign_lead_id uuid references public.campaign_leads(id) on delete set null,
  add column if not exists match_source text,
  add column if not exists match_confidence text;

create index if not exists reply_ingest_events_campaign_idx
  on public.reply_ingest_events (campaign_id, received_at desc);

create index if not exists reply_ingest_events_campaign_lead_idx
  on public.reply_ingest_events (campaign_lead_id, received_at desc);

commit;
