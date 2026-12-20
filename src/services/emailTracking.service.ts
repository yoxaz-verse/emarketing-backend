import { createHash } from 'crypto';
import { supabase } from '../supabase.js';
import { ingestInboundReply } from './replyIngestService.js';

type NormalizedEmailEvent = {
  event_type: 'open' | 'reply' | 'delivered' | 'bounced_hard' | 'bounced_soft';
  provider_name: string | null;
  provider_message_id: string;
  from_email: string | null;
  to_email: string | null;
  event_at: string;
  message: string | null;
  raw_payload: Record<string, unknown>;
  source?: 'provider_webhook' | 'pixel_fallback';
  confidence?: 'high' | 'medium' | 'low';
};

const DELIVERED_EVENT_HINTS = [
  'deliver',
  'sent',
  'accept',
  'processed',
  'success',
  'ok',
];

const HARD_BOUNCE_HINT_REGEX = /hard|permanent|5\.\d\.\d|invalid|rejected|does not exist|not found/;

export function classifyTrackingEventType(eventTypeRaw: unknown, bounceHintRaw?: unknown): NormalizedEmailEvent['event_type'] | null {
  const eventType = String(eventTypeRaw ?? '').trim().toLowerCase();
  const bounceHint = String(bounceHintRaw ?? '').trim().toLowerCase();

  if (eventType.includes('reply')) return 'reply';
  if (eventType.includes('open')) return 'open';
  if (DELIVERED_EVENT_HINTS.some((hint) => eventType.includes(hint))) return 'delivered';
  if (eventType.includes('bounce') || bounceHint.length > 0) {
    return HARD_BOUNCE_HINT_REGEX.test(bounceHint) ? 'bounced_hard' : 'bounced_soft';
  }
  return null;
}

export function buildEffectiveDeliveredSets(input: {
  sentLeadIds: string[];
  confirmedDeliveredLeadIds: string[];
  hardBouncedLeadIds: string[];
  softBouncedLeadIds: string[];
}) {
  const sentSet = new Set(input.sentLeadIds.filter(Boolean));
  const confirmedDeliveredSet = new Set(
    input.confirmedDeliveredLeadIds.filter((id) => Boolean(id) && sentSet.has(id))
  );
  const bouncedSet = new Set([
    ...input.hardBouncedLeadIds.filter(Boolean),
    ...input.softBouncedLeadIds.filter(Boolean),
  ]);
  const inferredDeliveredSet = new Set<string>();
  for (const leadId of sentSet) {
    if (!confirmedDeliveredSet.has(leadId) && !bouncedSet.has(leadId)) {
      inferredDeliveredSet.add(leadId);
    }
  }
  const effectiveDeliveredSet = new Set<string>([
    ...confirmedDeliveredSet,
    ...inferredDeliveredSet,
  ]);

  return {
    confirmedDeliveredSet,
    inferredDeliveredSet,
    effectiveDeliveredSet,
    bouncedSet,
  };
}

export function buildEffectiveReplyCounts(input: {
  sentLeadIds: string[];
  strictReplyLeadIds: string[];
  inferredReplyLeadIds: string[];
}) {
  const sentSet = new Set(input.sentLeadIds.filter(Boolean));
  const strictSet = new Set(input.strictReplyLeadIds.filter((id) => Boolean(id) && sentSet.has(id)));
  const inferredOnlySet = new Set(
    input.inferredReplyLeadIds.filter((id) => Boolean(id) && sentSet.has(id) && !strictSet.has(id))
  );
  const effectiveSet = new Set<string>([...strictSet, ...inferredOnlySet]);
  return {
    strictSet,
    inferredOnlySet,
    effectiveSet,
    strictCount: strictSet.size,
    inferredOnlyCount: inferredOnlySet.size,
    effectiveCount: effectiveSet.size,
  };
}

export function applyDeliveredEvidenceInvariant(input: {
  sentLeadIds: string[];
  effectiveDeliveredLeadIds: string[];
  openedLeadIds: string[];
  repliedLeadIds: string[];
  bouncedLeadIds: string[];
}) {
  const sentSet = new Set(input.sentLeadIds.filter(Boolean));
  const bouncedSet = new Set(input.bouncedLeadIds.filter(Boolean));
  const baseDeliveredSet = new Set(
    input.effectiveDeliveredLeadIds.filter((id) => Boolean(id) && sentSet.has(id) && !bouncedSet.has(id))
  );
  const promotedByOpenOrReplySet = new Set<string>();
  const openOrReplyEvidenceSet = new Set([
    ...input.openedLeadIds.filter(Boolean),
    ...input.repliedLeadIds.filter(Boolean),
  ]);
  for (const leadId of openOrReplyEvidenceSet) {
    if (!sentSet.has(leadId) || bouncedSet.has(leadId)) continue;
    if (!baseDeliveredSet.has(leadId)) {
      promotedByOpenOrReplySet.add(leadId);
      baseDeliveredSet.add(leadId);
    }
  }

  return {
    effectiveDeliveredSet: baseDeliveredSet,
    promotedByOpenOrReplySet,
    deliveryInvariantApplied: promotedByOpenOrReplySet.size > 0,
  };
}

function readPath(input: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.');
  let current: any = input;
  for (const part of parts) {
    if (!current || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

function firstDefined(input: Record<string, unknown>, paths: string[]): unknown {
  for (const path of paths) {
    const value = readPath(input, path);
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return value;
    }
  }
  return undefined;
}

function cleanEmail(value: unknown): string | null {
  const v = String(value ?? '').trim().toLowerCase();
  return v.length > 0 ? v : null;
}

function normalizeMessageId(value: unknown): string {
  return String(value ?? '').trim().replace(/[<>]/g, '').toLowerCase();
}

function toIso(value: unknown): string {
  const dt = new Date(String(value ?? ''));
  if (Number.isNaN(dt.getTime())) return new Date().toISOString();
  return dt.toISOString();
}

function dedupeKeyForEvent(evt: NormalizedEmailEvent): string {
  const base = [
    evt.event_type,
    evt.provider_name ?? '',
    evt.provider_message_id,
    evt.from_email ?? '',
    evt.to_email ?? '',
    evt.event_at.slice(0, 19),
  ].join('|');
  return createHash('sha256').update(base).digest('hex');
}

export function normalizeProviderEmailEvent(input: Record<string, unknown>) {
  const eventTypeRaw = String(
    firstDefined(input, [
      'event_type',
      'eventType',
      'type',
      'event',
      'notification_type',
      'notificationType',
      'mail.eventType',
      'data.eventType',
    ]) ?? ''
  )
    .trim()
    .toLowerCase();

  const bounceHint = String(
    firstDefined(input, [
      'bounce_type',
      'bounceType',
      'bounceKind',
      'severity',
      'subtype',
      'reason',
      'diagnostic',
      'bounce.bounceType',
      'bounce.bounceSubType',
      'mail.bounceType',
      'data.reason',
    ]) ?? ''
  ).toLowerCase();

  const event_type = classifyTrackingEventType(eventTypeRaw, bounceHint);

  const provider_message_id = normalizeMessageId(
    firstDefined(input, [
      'message_id',
      'messageId',
      'provider_message_id',
      'providerMessageId',
      'Message-Id',
      'message-id',
      'mail.messageId',
      'mail.message_id',
      'data.message_id',
      'data.messageId',
      'headers.message-id',
    ])
  );

  if (!event_type || !provider_message_id) {
    return null;
  }

  return {
    event_type,
    provider_name: String(
      firstDefined(input, ['provider', 'provider_name', 'providerName', 'source', 'mail.provider']) ?? ''
    ).trim() || null,
    provider_message_id,
    from_email: cleanEmail(firstDefined(input, ['from_email', 'fromEmail', 'from', 'mail.from', 'sender'])),
    to_email: cleanEmail(firstDefined(input, ['to_email', 'toEmail', 'recipient', 'to', 'mail.to', 'mail.recipient'])),
    event_at: toIso(firstDefined(input, ['event_at', 'eventAt', 'timestamp', 'received_at', 'date', 'mail.timestamp'])),
    message: typeof firstDefined(input, ['message', 'text', 'mail.message']) === 'string'
      ? String(firstDefined(input, ['message', 'text', 'mail.message']))
      : null,
    raw_payload: input,
  } as NormalizedEmailEvent;
}

async function resolveCorrelation(evt: NormalizedEmailEvent) {
  const { data } = await supabase
    .from('email_logs')
    .select('campaign_lead_id,campaign_id,lead_id,inbox_id,to_email')
    .eq('provider_message_id', evt.provider_message_id)
    .order('sent_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (data) {
    return {
      campaign_lead_id: (data as any)?.campaign_lead_id ?? null,
      campaign_id: (data as any)?.campaign_id ?? null,
      lead_id: (data as any)?.lead_id ?? null,
      inbox_id: (data as any)?.inbox_id ?? null,
      to_email: evt.to_email ?? (data as any)?.to_email ?? null,
      matched_by: 'message_id' as const,
      confidence: 'high' as const,
    };
  }

  const toEmail = cleanEmail(evt.to_email);
  const eventAt = new Date(evt.event_at);
  const sentWindowStart = new Date(eventAt.getTime() - (48 * 60 * 60 * 1000)).toISOString();
  const sentWindowEnd = new Date(eventAt.getTime() + (24 * 60 * 60 * 1000)).toISOString();

  if (toEmail) {
    const { data: fallbackByRecipient } = await supabase
      .from('email_logs')
      .select('campaign_lead_id,campaign_id,lead_id,inbox_id,to_email,sent_at')
      .eq('to_email', toEmail)
      .gte('sent_at', sentWindowStart)
      .lte('sent_at', sentWindowEnd)
      .order('sent_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (fallbackByRecipient) {
      return {
        campaign_lead_id: (fallbackByRecipient as any)?.campaign_lead_id ?? null,
        campaign_id: (fallbackByRecipient as any)?.campaign_id ?? null,
        lead_id: (fallbackByRecipient as any)?.lead_id ?? null,
        inbox_id: (fallbackByRecipient as any)?.inbox_id ?? null,
        to_email: toEmail,
        matched_by: 'recipient_window' as const,
        confidence: 'medium' as const,
      };
    }
  }

  return {
    campaign_lead_id: null,
    campaign_id: null,
    lead_id: null,
    inbox_id: null,
    to_email: evt.to_email ?? null,
    matched_by: null,
    confidence: 'low' as const,
  };
}

export async function ingestProviderEmailEvent(input: Record<string, unknown>) {
  const normalized = normalizeProviderEmailEvent(input);
  if (!normalized) {
    return { success: false, error: 'Unsupported payload. event_type and message_id are required.' };
  }

  const correlation = await resolveCorrelation(normalized);
  const dedupe_key = dedupeKeyForEvent(normalized);

  const { error: insertErr } = await supabase.from('email_tracking_events').insert({
    dedupe_key,
    event_type: normalized.event_type,
    provider_name: normalized.provider_name,
    provider_message_id: normalized.provider_message_id,
    campaign_id: correlation.campaign_id,
    campaign_lead_id: correlation.campaign_lead_id,
    lead_id: correlation.lead_id,
    inbox_id: correlation.inbox_id,
    from_email: normalized.from_email,
    to_email: correlation.to_email,
    event_at: normalized.event_at,
    matched: Boolean(correlation.campaign_lead_id || correlation.lead_id),
    raw_payload: {
      ...normalized.raw_payload,
      source: 'provider_webhook',
      matched_by: correlation.matched_by,
      correlation_confidence: correlation.confidence,
    },
  });

  if (insertErr) {
    if (String((insertErr as any)?.code ?? '') === '23505') {
      // Tracking persistence may have succeeded while reply projection failed.
      // Always resume the idempotent reply projector on webhook retries.
      if (normalized.event_type === 'reply') {
        const replyResult = await ingestInboundReply({
          from_email: normalized.from_email ?? undefined,
          message: normalized.message ?? undefined,
          message_id: normalized.provider_message_id,
          received_at: normalized.event_at,
          leadId: correlation.lead_id ? String(correlation.lead_id) : undefined,
          campaignLeadId: correlation.campaign_lead_id ? String(correlation.campaign_lead_id) : undefined,
          campaignId: correlation.campaign_id ? String(correlation.campaign_id) : undefined,
          source: 'provider_webhook',
          skipTrackingEvent: true,
        });
        return {
          success: true,
          deduped: true,
          matched: Boolean(correlation.campaign_lead_id || correlation.lead_id),
          event_type: normalized.event_type,
          campaign_lead_id: correlation.campaign_lead_id,
          reply: replyResult,
          confidence: correlation.confidence,
        };
      }
      return {
        success: true,
        deduped: true,
      matched: Boolean(correlation.campaign_lead_id || correlation.lead_id),
      event_type: normalized.event_type,
      campaign_lead_id: correlation.campaign_lead_id,
      confidence: correlation.confidence,
    };
  }
    throw insertErr;
  }

  if (normalized.event_type === 'reply') {
    const replyResult = await ingestInboundReply({
      from_email: normalized.from_email ?? undefined,
      message: normalized.message ?? undefined,
      message_id: normalized.provider_message_id,
      received_at: normalized.event_at,
      leadId: correlation.lead_id ? String(correlation.lead_id) : undefined,
      campaignLeadId: correlation.campaign_lead_id ? String(correlation.campaign_lead_id) : undefined,
      campaignId: correlation.campaign_id ? String(correlation.campaign_id) : undefined,
      source: 'provider_webhook',
      skipTrackingEvent: true,
    });

    return {
      success: true,
      deduped: false,
      matched: Boolean(correlation.campaign_lead_id || correlation.lead_id),
      event_type: normalized.event_type,
      campaign_lead_id: correlation.campaign_lead_id,
      lead_id: correlation.lead_id,
      reply: replyResult,
      confidence: correlation.confidence,
    };
  }

  return {
    success: true,
    deduped: false,
    matched: Boolean(correlation.campaign_lead_id || correlation.lead_id),
    event_type: normalized.event_type,
    campaign_lead_id: correlation.campaign_lead_id,
    lead_id: correlation.lead_id,
    to_email: correlation.to_email,
    provider_message_id: normalized.provider_message_id,
    confidence: correlation.confidence,
  };
}

function pixelTokenSecret(): string {
  return String(process.env.TRACKING_PIXEL_SECRET || process.env.JWT_SECRET || 'obaol-pixel-secret');
}

function signPixelPayload(raw: string): string {
  return createHash('sha256').update(`${raw}|${pixelTokenSecret()}`).digest('hex').slice(0, 20);
}

export function makePixelToken(payload: { campaignLeadId: string; campaignId: string; leadId: string; toEmail: string; sentAtIso: string }) {
  const raw = [
    payload.campaignLeadId,
    payload.campaignId,
    payload.leadId,
    payload.toEmail.toLowerCase(),
    payload.sentAtIso,
  ].join('|');
  const sig = signPixelPayload(raw);
  return Buffer.from(`${raw}|${sig}`).toString('base64url');
}

function clickTokenSecret(): string {
  return String(process.env.TRACKING_CLICK_SECRET || process.env.JWT_SECRET || 'obaol-click-secret');
}

function signClickPayload(raw: string): string {
  return createHash('sha256').update(`${raw}|${clickTokenSecret()}`).digest('hex').slice(0, 20);
}

export function makeClickToken(payload: {
  campaignLeadId: string;
  campaignId: string;
  leadId: string;
  toEmail: string;
  sentAtIso: string;
  redirectUrl: string;
}) {
  const raw = [
    payload.campaignLeadId,
    payload.campaignId,
    payload.leadId,
    payload.toEmail.toLowerCase(),
    payload.sentAtIso,
    payload.redirectUrl,
  ].join('|');
  const sig = signClickPayload(raw);
  return Buffer.from(`${raw}|${sig}`).toString('base64url');
}

function decodeClickToken(token: string) {
  const decoded = Buffer.from(token, 'base64url').toString('utf8');
  const [campaignLeadId, campaignId, leadId, toEmail, sentAtIso, redirectUrl, sig] = decoded.split('|');
  if (!campaignLeadId || !campaignId || !leadId || !toEmail || !sentAtIso || !redirectUrl || !sig) return null;
  const raw = [campaignLeadId, campaignId, leadId, toEmail, sentAtIso, redirectUrl].join('|');
  if (signClickPayload(raw) !== sig) return null;
  return {
    campaign_lead_id: campaignLeadId,
    campaign_id: campaignId,
    lead_id: leadId,
    to_email: toEmail.toLowerCase(),
    sent_at_iso: sentAtIso,
    redirect_url: redirectUrl,
  };
}

function decodePixelToken(token: string) {
  const decoded = Buffer.from(token, 'base64url').toString('utf8');
  const [campaignLeadId, campaignId, leadId, toEmail, sentAtIso, sig] = decoded.split('|');
  if (!campaignLeadId || !campaignId || !leadId || !toEmail || !sentAtIso || !sig) return null;
  const raw = [campaignLeadId, campaignId, leadId, toEmail, sentAtIso].join('|');
  if (signPixelPayload(raw) !== sig) return null;
  return {
    campaign_lead_id: campaignLeadId,
    campaign_id: campaignId,
    lead_id: leadId,
    to_email: toEmail.toLowerCase(),
    sent_at_iso: sentAtIso,
  };
}

export async function ingestPixelOpenEvent(token: string) {
  const decoded = decodePixelToken(String(token ?? ''));
  if (!decoded) {
    return { success: false, error: 'invalid_pixel_token' };
  }

  const eventAt = new Date().toISOString();
  const dedupe_key = createHash('sha256')
    .update(`pixel_open|${decoded.campaign_lead_id}|${eventAt.slice(0, 16)}`)
    .digest('hex');

  const { error } = await supabase.from('email_tracking_events').insert({
    dedupe_key,
    event_type: 'open',
    provider_name: 'pixel',
    provider_message_id: null,
    campaign_id: decoded.campaign_id,
    campaign_lead_id: decoded.campaign_lead_id,
    lead_id: decoded.lead_id,
    inbox_id: null,
    from_email: null,
    to_email: decoded.to_email,
    event_at: eventAt,
    matched: true,
    raw_payload: {
      source: 'pixel_fallback',
      confidence: 'medium',
      token_sent_at: decoded.sent_at_iso,
    },
  });

  if (error && String((error as any)?.code ?? '') !== '23505') {
    throw error;
  }

  return { success: true, deduped: String((error as any)?.code ?? '') === '23505' };
}

export async function ingestClickProxyOpen(token: string) {
  const decoded = decodeClickToken(String(token ?? ''));
  if (!decoded) {
    return { success: false, error: 'invalid_click_token', redirect_url: null };
  }

  const eventAt = new Date().toISOString();
  const dedupe_key = createHash('sha256')
    .update(`click_proxy_open|${decoded.campaign_lead_id}|${eventAt.slice(0, 16)}`)
    .digest('hex');

  // Do not downgrade confidence if we already have high-confidence open.
  const { data: existingOpenRows } = await supabase
    .from('email_tracking_events')
    .select('id,provider_name,raw_payload')
    .eq('event_type', 'open')
    .eq('campaign_lead_id', decoded.campaign_lead_id)
    .order('event_at', { ascending: false })
    .limit(20);

  const existingHigh = (existingOpenRows ?? []).some((row: any) => {
    const providerName = String(row?.provider_name ?? '').toLowerCase();
    const source = String((row?.raw_payload as any)?.source ?? '').toLowerCase();
    const conf = String((row?.raw_payload as any)?.correlation_confidence ?? (row?.raw_payload as any)?.confidence ?? '').toLowerCase();
    return providerName === 'webhook' || source === 'provider_webhook' || conf === 'high';
  });

  if (!existingHigh) {
    const { error } = await supabase.from('email_tracking_events').insert({
      dedupe_key,
      event_type: 'open',
      provider_name: 'click_proxy',
      provider_message_id: null,
      campaign_id: decoded.campaign_id,
      campaign_lead_id: decoded.campaign_lead_id,
      lead_id: decoded.lead_id,
      inbox_id: null,
      from_email: null,
      to_email: decoded.to_email,
      event_at: eventAt,
      matched: true,
      raw_payload: {
        source: 'click_proxy',
        confidence: 'medium',
        token_sent_at: decoded.sent_at_iso,
        redirect_url: decoded.redirect_url,
      },
    });
    if (error && String((error as any)?.code ?? '') !== '23505') {
      throw error;
    }
  }

  return { success: true, redirect_url: decoded.redirect_url };
}

export async function getCampaignReplyOpenAnalytics(campaignId: string) {
  const ANALYTICS_VERSION = 'delivery_invariant_v2';
  const [{ data: campaignLeads }, { data: emailLogRows }] = await Promise.all([
    supabase
      .from('campaign_leads')
      .select('id,status,status_reason,lead_id,leads:lead_id(email)')
      .eq('campaign_id', campaignId),
    supabase
      .from('email_logs')
      .select('campaign_lead_id,campaign_id,lead_id,inbox_id,to_email,provider_message_id,sent_at')
      .eq('campaign_id', campaignId)
      .eq('status', 'sent')
  ]);

  const sentRows = (emailLogRows ?? []) as any[];
  const campaignMessageIds = [...new Set(
    sentRows
      .map((row: any) => String(row?.provider_message_id ?? '').trim().toLowerCase())
      .filter(Boolean)
  )];
  const campaignRecipientEmails = [...new Set(
    sentRows
      .map((row: any) => cleanEmail(row?.to_email))
      .filter(Boolean)
  )] as string[];

  const [{ data: scopedEventRows }, { data: orphanEventRows }] = await Promise.all([
    supabase
      .from('email_tracking_events')
      .select('id,campaign_lead_id,event_type,event_at,provider_message_id,raw_payload,matched,campaign_id,to_email,lead_id,inbox_id')
      .eq('campaign_id', campaignId),
    supabase
      .from('email_tracking_events')
      .select('id,campaign_lead_id,event_type,event_at,provider_message_id,raw_payload,matched,campaign_id,to_email,lead_id,inbox_id')
      .is('campaign_id', null)
      .order('event_at', { ascending: false })
      .limit(2000)
  ]);

  const sentByMessageId = new Map<string, any>();
  for (const row of sentRows) {
    const messageId = String(row?.provider_message_id ?? '').trim().toLowerCase();
    if (messageId) sentByMessageId.set(messageId, row);
  }
  const sentByRecipient = new Map<string, any[]>();
  for (const row of sentRows) {
    const toEmail = cleanEmail(row?.to_email);
    if (!toEmail) continue;
    const list = sentByRecipient.get(toEmail) ?? [];
    list.push(row);
    sentByRecipient.set(toEmail, list);
  }
  for (const list of sentByRecipient.values()) {
    list.sort((a: any, b: any) => new Date(String(b?.sent_at ?? '')).getTime() - new Date(String(a?.sent_at ?? '')).getTime());
  }

  const mappedOrphanRows: any[] = [];
  for (const rawRow of (orphanEventRows ?? []) as any[]) {
    const row = { ...rawRow };
    const messageId = String(row?.provider_message_id ?? '').trim().toLowerCase();
    const eventToEmail = cleanEmail(row?.to_email);
    const shouldConsiderByMessageId = Boolean(messageId) && campaignMessageIds.includes(messageId);
    const shouldConsiderByRecipient = Boolean(eventToEmail) && campaignRecipientEmails.includes(eventToEmail as string);
    if (!shouldConsiderByMessageId && !shouldConsiderByRecipient) continue;

    let matchedSent: any | null = null;
    let matchedBy: 'message_id' | 'recipient_window' | null = null;
    let confidence: 'high' | 'medium' = 'medium';

    if (shouldConsiderByMessageId && messageId) {
      matchedSent = sentByMessageId.get(messageId) ?? null;
      if (matchedSent) {
        matchedBy = 'message_id';
        confidence = 'high';
      }
    }

    if (!matchedSent && shouldConsiderByRecipient && eventToEmail) {
      const candidates = sentByRecipient.get(eventToEmail as string) ?? [];
      const eventAtMs = new Date(String(row?.event_at ?? '')).getTime();
      for (const candidate of candidates) {
        const sentMs = new Date(String(candidate?.sent_at ?? '')).getTime();
        if (!Number.isFinite(eventAtMs) || !Number.isFinite(sentMs)) continue;
        const deltaMs = eventAtMs - sentMs;
        if (deltaMs >= -(48 * 60 * 60 * 1000) && deltaMs <= (24 * 60 * 60 * 1000)) {
          matchedSent = candidate;
          matchedBy = 'recipient_window';
          confidence = 'medium';
          break;
        }
      }
    }

    if (!matchedSent) continue;

    row.campaign_id = matchedSent.campaign_id ?? campaignId;
    row.campaign_lead_id = matchedSent.campaign_lead_id ?? row.campaign_lead_id ?? null;
    row.lead_id = matchedSent.lead_id ?? row.lead_id ?? null;
    row.inbox_id = matchedSent.inbox_id ?? row.inbox_id ?? null;
    row.to_email = cleanEmail(row.to_email) ?? cleanEmail(matchedSent.to_email);
    row.matched = Boolean(row.campaign_lead_id || row.lead_id);
    row.raw_payload = {
      ...(row.raw_payload ?? {}),
      analytics_backfill: true,
      matched_by: matchedBy,
      correlation_confidence: confidence,
    };
    mappedOrphanRows.push(row);

  }

  const eventRows = [...((scopedEventRows ?? []) as any[]), ...mappedOrphanRows];

  const total = (campaignLeads ?? []).length;
  const sentLeadSet = new Set(sentRows.map((r: any) => String(r.campaign_lead_id ?? '')).filter(Boolean));
  const latestSentByLead = new Map<string, { sent_at: string | null; inbox_id: string | null }>();
  for (const sentRow of sentRows ?? []) {
    const campaignLeadId = String((sentRow as any)?.campaign_lead_id ?? '').trim();
    if (!campaignLeadId) continue;
    const sentAt = String((sentRow as any)?.sent_at ?? '').trim() || null;
    const inboxId = String((sentRow as any)?.inbox_id ?? '').trim() || null;
    const existing = latestSentByLead.get(campaignLeadId);
    if (!existing || (sentAt && sentAt > String(existing.sent_at ?? ''))) {
      latestSentByLead.set(campaignLeadId, {
        sent_at: sentAt,
        inbox_id: inboxId,
      });
    }
  }
  const latestInboxIds = Array.from(
    new Set(
      [...latestSentByLead.values()]
        .map((row) => String(row?.inbox_id ?? '').trim())
        .filter(Boolean)
    )
  );
  const inboxEmailById = new Map<string, string>();
  if (latestInboxIds.length > 0) {
    const { data: inboxRows } = await supabase
      .from('inboxes')
      .select('id,email_address')
      .in('id', latestInboxIds);
    for (const inboxRow of inboxRows ?? []) {
      const inboxId = String((inboxRow as any)?.id ?? '').trim();
      if (!inboxId) continue;
      inboxEmailById.set(inboxId, String((inboxRow as any)?.email_address ?? '').trim());
    }
  }
  const confirmedDeliveredSet = new Set<string>();
  const openedSet = new Set<string>();
  const repliedSet = new Set<string>();
  const hardBounceSet = new Set<string>();
  const softBounceSet = new Set<string>();
  const lastEventByLead = new Map<string, any>();

  for (const row of eventRows ?? []) {
    const leadId = String((row as any)?.campaign_lead_id ?? '');
    if (!leadId) continue;
    const eventTypeRaw = String((row as any)?.event_type ?? '').toLowerCase();
    const eventType = classifyTrackingEventType(
      eventTypeRaw,
      String((row as any)?.raw_payload?.reason ?? (row as any)?.raw_payload?.diagnostic ?? '').toLowerCase()
    );
    const eventAt = String((row as any)?.event_at ?? '');
    const prev = lastEventByLead.get(leadId);
    if (!prev || eventAt > String(prev.event_at ?? '')) {
      lastEventByLead.set(leadId, row);
    }
    if (eventType === 'delivered') confirmedDeliveredSet.add(leadId);
    else if (eventType === 'open') openedSet.add(leadId);
    else if (eventType === 'reply') repliedSet.add(leadId);
    else if (eventType === 'bounced_hard') hardBounceSet.add(leadId);
    else if (eventType === 'bounced_soft') softBounceSet.add(leadId);
  }

  const inferredRepliedSet = new Set<string>(
    (campaignLeads ?? [])
      .filter((row: any) => String(row?.status ?? '').toLowerCase() === 'replied')
      .map((row: any) => String(row?.id ?? ''))
      .filter(Boolean)
  );
  const inferredOnlyRepliedSet = new Set<string>(
    [...inferredRepliedSet].filter((id) => !repliedSet.has(id))
  );

  const {
    confirmedDeliveredSet: confirmedDeliveredForSentSet,
    inferredDeliveredSet,
    effectiveDeliveredSet: baseEffectiveDeliveredSet,
    bouncedSet,
  } = buildEffectiveDeliveredSets({
    sentLeadIds: [...sentLeadSet],
    confirmedDeliveredLeadIds: [...confirmedDeliveredSet],
    hardBouncedLeadIds: [...hardBounceSet],
    softBouncedLeadIds: [...softBounceSet],
  });
  const {
    effectiveDeliveredSet,
    promotedByOpenOrReplySet,
    deliveryInvariantApplied,
  } = applyDeliveredEvidenceInvariant({
    sentLeadIds: [...sentLeadSet],
    effectiveDeliveredLeadIds: [...baseEffectiveDeliveredSet],
    openedLeadIds: [...openedSet],
    repliedLeadIds: [...repliedSet],
    bouncedLeadIds: [...bouncedSet],
  });
  const failedDeliveryByStatusSet = new Set<string>(
    (campaignLeads ?? [])
      .filter((r: any) => String(r?.status ?? '').toLowerCase() === 'failed')
      .map((r: any) => String(r?.id ?? ''))
      .filter(Boolean)
  );
  const deliveryFailedSet = new Set<string>([...hardBounceSet, ...failedDeliveryByStatusSet]);
  const sent = sentLeadSet.size;
  const delivered = effectiveDeliveredSet.size;
  const opened = [...openedSet].filter((id) => sentLeadSet.has(id)).length;
  const replyCounts = buildEffectiveReplyCounts({
    sentLeadIds: [...sentLeadSet],
    strictReplyLeadIds: [...repliedSet],
    inferredReplyLeadIds: [...inferredOnlyRepliedSet],
  });
  const strict_replied = replyCounts.strictCount;
  const inferred_replied_count = replyCounts.inferredOnlyCount;
  const effective_replied = replyCounts.effectiveCount;
  const bounced_hard = hardBounceSet.size;
  const bounced_soft = softBounceSet.size;
  const bounced_total = bouncedSet.size;
  const delivery_failed = deliveryFailedSet.size;
  const not_opened = Math.max(sent - opened, 0);
  const not_replied = Math.max(sent - strict_replied, 0);
  const pending_outcome = Math.max(sent - delivered - bounced_total, 0);
  const unmatchedEventRows = (eventRows ?? []).filter((row: any) => {
    const matched = row?.matched;
    const hasCampaignLead = Boolean(String(row?.campaign_lead_id ?? ''));
    return matched === false || !hasCampaignLead;
  });
  const unmatched_events_count = unmatchedEventRows.length;
  const confirmedOpenEvents = eventRows.filter((row: any) => {
    const type = String(row?.event_type ?? '').toLowerCase();
    if (type !== 'open') return false;
    const source = String((row as any)?.raw_payload?.source ?? '');
    return source === 'pixel_fallback' || source === 'provider_webhook' || source === 'click_proxy';
  }).length;
  const open_rate_visible = confirmedOpenEvents > 0;
  const open_rate_visibility_reason = open_rate_visible
    ? null
    : 'Open rate hidden until pixel/webhook-confirmed opens are captured.';
  const outcome_vs_step_mismatch = (campaignLeads ?? []).filter((lead: any) => {
    const clid = String(lead?.id ?? '');
    const stepStatus = String(lead?.status ?? '').toLowerCase();
    const stepSaysSent = stepStatus === 'completed' || stepStatus === 'replied';
    const realDelivered = effectiveDeliveredSet.has(clid);
    const realBounced = bouncedSet.has(clid);
    return stepSaysSent && !realDelivered && !realBounced;
  }).length;

  const outcome_rows = (campaignLeads ?? []).map((lead: any) => {
    const clid = String(lead?.id ?? '');
    const latestSent = latestSentByLead.get(clid);
    const senderInboxId = String(latestSent?.inbox_id ?? '').trim() || null;
    const senderInboxEmail = senderInboxId
      ? (inboxEmailById.get(senderInboxId) ?? null)
      : null;
    const lastEvent = lastEventByLead.get(clid);
    const eventType = String(lastEvent?.event_type ?? '').toLowerCase();
    let outcome = 'Not Sent';
    let source = 'none';
    let confidence: 'high' | 'medium' | 'low' = 'low';
    if (repliedSet.has(clid)) outcome = 'Replied';
    else if (inferredOnlyRepliedSet.has(clid)) outcome = 'Replied';
    else if (hardBounceSet.has(clid)) outcome = 'Hard Bounce';
    else if (softBounceSet.has(clid)) outcome = 'Soft Bounce';
    else if (openedSet.has(clid)) outcome = 'Opened';
    else if (effectiveDeliveredSet.has(clid)) outcome = 'Delivered';
    else if (sentLeadSet.has(clid)) outcome = 'Pending Outcome';
    if (lastEvent?.raw_payload?.source) source = String(lastEvent.raw_payload.source);
    const confRaw = String(lastEvent?.raw_payload?.correlation_confidence ?? lastEvent?.raw_payload?.confidence ?? '');
    if (confRaw === 'high' || confRaw === 'medium' || confRaw === 'low') confidence = confRaw;
    if (inferredOnlyRepliedSet.has(clid)) {
      source = 'campaign_status_fallback';
      confidence = 'low';
    }
    if (outcome === 'Pending Outcome' && source === 'none') confidence = 'low';

    return {
      campaign_lead_id: clid,
      lead_id: String(lead?.lead_id ?? ''),
      lead_email: String(lead?.leads?.email ?? ''),
      outcome,
      last_event_type: eventType || null,
      last_event_at: lastEvent?.event_at ?? null,
      provider_message_id: lastEvent?.provider_message_id ?? null,
      bounce_reason: lastEvent?.raw_payload?.reason ?? null,
      source,
      confidence,
      last_sent_at: latestSent?.sent_at ?? null,
      sender_inbox_id: senderInboxId,
      sender_inbox_email: senderInboxEmail,
    };
  });

  const spam_hints: string[] = [];
  if (bounce_rate(sent, bounced_total) >= 5) {
    spam_hints.push('Bounce rate is elevated; verify list quality and sender reputation.');
  }
  if (pending_outcome > 0 && delivered === 0 && sent > 0) {
    spam_hints.push('No delivery evidence yet; verify send pipeline/webhook coverage and inbox placement.');
  } else if (sent > 0 && confirmedDeliveredForSentSet.size === 0 && inferredDeliveredSet.size > 0) {
    spam_hints.push('Delivery is inferred from successful sends (and no bounce) because provider delivery webhooks are missing.');
  }
  if (outcome_vs_step_mismatch > 0) {
    spam_hints.push('Some leads are step-completed but missing delivery/bounce events.');
  }
  if (unmatched_events_count > 0) {
    spam_hints.push(`Tracking correlation warning: ${unmatched_events_count} event(s) could not be mapped to a campaign lead.`);
  }
  if (!open_rate_visible) {
    spam_hints.push('Open tracking is currently unconfirmed for this campaign (no pixel/webhook open events yet).');
  }

  const lowConfidenceCount = outcome_rows.filter((row: any) => row.confidence === 'low').length;
  const trackedOutcomeCount = outcome_rows.filter((row: any) => String(row.outcome ?? '') !== 'Not Sent').length;
  const open_confidence: 'high' | 'medium' | 'low' = trackedOutcomeCount === 0 || sent === 0
    ? 'low'
    : !open_rate_visible
    ? 'low'
    : (lowConfidenceCount > 0 ? 'medium' : 'high');

  return {
    analytics_version: ANALYTICS_VERSION,
    campaign_id: campaignId,
    total,
    sent,
    delivered,
    opened,
    not_opened,
    replied: effective_replied,
    not_replied,
    bounced_hard,
    bounced_soft,
    bounced_total,
    delivery_failed,
    pending_outcome,
    outcome_vs_step_mismatch,
    delivery_rate: sent > 0 ? Number(((delivered / sent) * 100).toFixed(2)) : 0,
    bounce_rate: sent > 0 ? Number(((bounced_total / sent) * 100).toFixed(2)) : 0,
    open_rate: sent > 0 ? Number(((opened / sent) * 100).toFixed(2)) : 0,
    open_rate_visible,
    open_rate_visibility_reason,
    open_confidence,
    metrics_data_freshness: new Date().toISOString(),
    reply_rate: sent > 0 ? Number(((effective_replied / sent) * 100).toFixed(2)) : 0,
    strict_replied_count: strict_replied,
    effective_replied_count: effective_replied,
    inferred_replied_count,
    response_provenance: {
      mode: 'hybrid',
      replied_source: 'deduplicated_tracking_and_status',
      fallback_enabled: true,
      strict_replied_count: strict_replied,
      effective_replied_count: effective_replied,
      inferred_replied_count,
    },
    source_breakdown: {
      webhook: eventRows.filter((row: any) =>
        String(row?.event_type ?? '').toLowerCase() === 'open'
        && String((row?.raw_payload as any)?.source ?? '') === 'provider_webhook'
      ).length,
      pixel: eventRows.filter((row: any) =>
        String(row?.event_type ?? '').toLowerCase() === 'open'
        && String((row?.raw_payload as any)?.source ?? '') === 'pixel_fallback'
      ).length,
      click_proxy: eventRows.filter((row: any) =>
        String(row?.event_type ?? '').toLowerCase() === 'open'
        && String((row?.raw_payload as any)?.source ?? '') === 'click_proxy'
      ).length,
    },
    diagnostics: {
      unmatched_events_count,
      confirmed_delivered_count: confirmedDeliveredForSentSet.size,
      inferred_delivered_count: inferredDeliveredSet.size,
      delivered_confirmed: confirmedDeliveredForSentSet.size,
      delivered_inferred: inferredDeliveredSet.size,
      delivered_promoted_from_open_reply: promotedByOpenOrReplySet.size,
      delivery_invariant_applied: deliveryInvariantApplied,
      delivery_mode: 'confirmed_plus_inferred',
      unmatched_sample: unmatchedEventRows.slice(0, 5).map((row: any) => ({
        event_type: String(row?.event_type ?? ''),
        provider_message_id: String(row?.provider_message_id ?? ''),
        source: String((row?.raw_payload as any)?.source ?? 'provider_webhook'),
        correlation_confidence: String((row?.raw_payload as any)?.correlation_confidence ?? 'low'),
      })),
    },
    outcome_rows,
    spam_hints,
  };
}

function bounce_rate(sent: number, bounced: number): number {
  if (!sent) return 0;
  return Number(((bounced / sent) * 100).toFixed(2));
}

export type CampaignEngagementStatus = 'opened' | 'replied' | 'bounced' | 'all';

type EngagementTimelineEvent = {
  id: string;
  type: 'sent' | 'opened' | 'replied' | 'bounced';
  occurred_at: string;
  sender_inbox_email: string | null;
  source: string;
  detail: string | null;
};

type EngagementContact = {
  campaign_lead_id: string;
  lead_id: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  timeline: EngagementTimelineEvent[];
};

export function groupCampaignEngagement(input: {
  contacts: EngagementContact[];
  status: CampaignEngagementStatus;
  query?: string | null;
  page: number;
  pageSize: number;
}) {
  const query = String(input.query ?? '').trim().toLowerCase();
  const matchesStatus = (contact: EngagementContact) => {
    if (input.status === 'all') return contact.timeline.length > 0;
    const expected = input.status === 'opened'
      ? 'opened'
      : input.status === 'replied'
      ? 'replied'
      : 'bounced';
    return contact.timeline.some((event) => event.type === expected);
  };

  const groups = new Map<string, { company: string; contacts: EngagementContact[] }>();
  for (const contact of input.contacts) {
    if (!matchesStatus(contact)) continue;
    const company = String(contact.company ?? '').trim() || 'Unknown company';
    const searchable = `${company} ${contact.email} ${contact.first_name ?? ''} ${contact.last_name ?? ''}`.toLowerCase();
    if (query && !searchable.includes(query)) continue;
    const key = company.toLowerCase();
    const group = groups.get(key) ?? { company, contacts: [] };
    group.contacts.push(contact);
    groups.set(key, group);
  }

  const rows = [...groups.values()].map((group) => {
    const events = group.contacts.flatMap((contact) => contact.timeline);
    const latestActivityAt = events.reduce<string | null>((latest, event) => (
      !latest || event.occurred_at > latest ? event.occurred_at : latest
    ), null);
    const eventCount = (type: EngagementTimelineEvent['type']) => events.filter((event) => event.type === type).length;
    return {
      company: group.company,
      contact_count: group.contacts.length,
      opens: eventCount('opened'),
      replies: eventCount('replied'),
      bounces: eventCount('bounced'),
      latest_activity_at: latestActivityAt,
      contacts: group.contacts
        .map((contact) => ({
          ...contact,
          timeline: [...contact.timeline].sort((a, b) => b.occurred_at.localeCompare(a.occurred_at)),
        }))
        .sort((a, b) => (b.timeline[0]?.occurred_at ?? '').localeCompare(a.timeline[0]?.occurred_at ?? '')),
    };
  }).sort((a, b) => (b.latest_activity_at ?? '').localeCompare(a.latest_activity_at ?? ''));

  const start = (input.page - 1) * input.pageSize;
  return {
    rows: rows.slice(start, start + input.pageSize),
    total: rows.length,
    page: input.page,
    page_size: input.pageSize,
    status: input.status,
  };
}

export async function getCampaignEngagement(input: {
  campaignId: string;
  status: CampaignEngagementStatus;
  query?: string | null;
  page: number;
  pageSize: number;
}) {
  const [{ data: campaignLeads, error: leadError }, { data: sentRows, error: sentError }, { data: eventRows, error: eventError }] = await Promise.all([
    supabase
      .from('campaign_leads')
      .select('id,lead_id,status,leads:lead_id(id,email,first_name,last_name,company,replied_at,reply_message)')
      .eq('campaign_id', input.campaignId),
    supabase
      .from('email_logs')
      .select('id,campaign_lead_id,lead_id,inbox_id,to_email,sent_at')
      .eq('campaign_id', input.campaignId)
      .eq('status', 'sent'),
    supabase
      .from('email_tracking_events')
      .select('id,campaign_lead_id,event_type,event_at,inbox_id,raw_payload')
      .eq('campaign_id', input.campaignId),
  ]);
  const firstError = leadError ?? sentError ?? eventError;
  if (firstError) throw firstError;

  const inboxIds = [...new Set([
    ...(sentRows ?? []).map((row: any) => String(row?.inbox_id ?? '').trim()),
    ...(eventRows ?? []).map((row: any) => String(row?.inbox_id ?? '').trim()),
  ].filter(Boolean))];
  const { data: inboxRows, error: inboxError } = inboxIds.length
    ? await supabase.from('inboxes').select('id,email_address').in('id', inboxIds)
    : { data: [] as any[], error: null };
  if (inboxError) throw inboxError;
  const inboxEmailById = new Map<string, string>((inboxRows ?? []).map((row: any) => [String(row.id), String(row.email_address ?? '')]));

  const sentByLead = new Map<string, any[]>();
  for (const row of sentRows ?? []) {
    const key = String((row as any)?.campaign_lead_id ?? '');
    if (!key) continue;
    sentByLead.set(key, [...(sentByLead.get(key) ?? []), row]);
  }
  const eventsByLead = new Map<string, any[]>();
  for (const row of eventRows ?? []) {
    const key = String((row as any)?.campaign_lead_id ?? '');
    if (!key) continue;
    eventsByLead.set(key, [...(eventsByLead.get(key) ?? []), row]);
  }

  const contacts: EngagementContact[] = (campaignLeads ?? []).map((row: any) => {
    const campaignLeadId = String(row?.id ?? '');
    const lead = Array.isArray(row?.leads) ? row.leads[0] : row?.leads;
    const sends = sentByLead.get(campaignLeadId) ?? [];
    const tracked = eventsByLead.get(campaignLeadId) ?? [];
    const timeline: EngagementTimelineEvent[] = sends.flatMap((sent: any) => {
      const occurredAt = String(sent?.sent_at ?? '').trim();
      if (!occurredAt) return [];
      return [{
        id: `sent:${String(sent?.id ?? occurredAt)}`,
        type: 'sent' as const,
        occurred_at: occurredAt,
        sender_inbox_email: inboxEmailById.get(String(sent?.inbox_id ?? '')) || null,
        source: 'email_log',
        detail: null,
      }];
    });

    for (const event of tracked) {
      const raw = (event?.raw_payload ?? {}) as Record<string, any>;
      const classified = classifyTrackingEventType(event?.event_type, raw.reason ?? raw.diagnostic);
      if (!classified || classified === 'delivered') continue;
      const type: EngagementTimelineEvent['type'] = classified === 'open'
        ? 'opened'
        : classified === 'reply'
        ? 'replied'
        : 'bounced';
      timeline.push({
        id: `event:${String(event?.id ?? `${type}:${event?.event_at}`)}`,
        type,
        occurred_at: String(event?.event_at ?? ''),
        sender_inbox_email: inboxEmailById.get(String(event?.inbox_id ?? '')) || null,
        source: String(raw.source ?? 'provider_webhook'),
        detail: type === 'bounced'
          ? String(raw.reason ?? raw.diagnostic ?? '').trim() || null
          : type === 'replied'
          ? String(lead?.reply_message ?? raw.message ?? '').trim() || null
          : null,
      });
    }

    if (String(row?.status ?? '').toLowerCase() === 'replied' && !timeline.some((event) => event.type === 'replied')) {
      const occurredAt = String(lead?.replied_at ?? '').trim();
      if (occurredAt) timeline.push({
        id: `reply-fallback:${campaignLeadId}`,
        type: 'replied',
        occurred_at: occurredAt,
        sender_inbox_email: null,
        source: 'campaign_status_fallback',
        detail: String(lead?.reply_message ?? '').trim() || null,
      });
    }

    return {
      campaign_lead_id: campaignLeadId,
      lead_id: String(lead?.id ?? row?.lead_id ?? ''),
      email: String(lead?.email ?? sends[0]?.to_email ?? ''),
      first_name: String(lead?.first_name ?? '').trim() || null,
      last_name: String(lead?.last_name ?? '').trim() || null,
      company: String(lead?.company ?? '').trim() || null,
      timeline,
    };
  });

  return groupCampaignEngagement({
    contacts,
    status: input.status,
    query: input.query,
    page: input.page,
    pageSize: input.pageSize,
  });
}

export async function getCampaignRepliesFeed(campaignId: string) {
  const { data } = await supabase
    .from('campaign_leads')
    .select(`
      id,
      campaign_id,
      lead_id,
      assigned_inbox_id,
      leads:lead_id (
        id,
        email,
        first_name,
        company,
        replied_at,
        reply_message,
        interest_status
      ),
      inboxes:assigned_inbox_id (
        email_address
      ),
      campaigns:campaign_id (
        id,
        name
      )
    `)
    .eq('campaign_id', campaignId)
    .eq('status', 'replied')
    .order('id', { ascending: false });

  const campaignLeadIds = (data ?? []).map((row: any) => String(row?.id ?? '')).filter(Boolean);
  const { data: trackingRows } = campaignLeadIds.length > 0
    ? await supabase
        .from('email_tracking_events')
        .select('campaign_lead_id,event_at,raw_payload')
        .eq('event_type', 'reply')
        .in('campaign_lead_id', campaignLeadIds)
        .order('event_at', { ascending: false })
    : { data: [] as any[] };
  const trackingByCampaignLead = new Map<string, any>();
  for (const trackingRow of trackingRows ?? []) {
    const key = String((trackingRow as any)?.campaign_lead_id ?? '');
    if (!key || trackingByCampaignLead.has(key)) continue;
    trackingByCampaignLead.set(key, trackingRow);
  }

  return (data ?? []).map((row: any) => {
    const campaignLeadId = String(row.id ?? '');
    const tracking = trackingByCampaignLead.get(campaignLeadId);
    const trackingSource = String((tracking as any)?.raw_payload?.source ?? '').trim();
    const trackingConfidence = String((tracking as any)?.raw_payload?.correlation_confidence ?? '').trim();
    const hasStrictTracking = Boolean(tracking);
    return {
    campaign_lead_id: row.id,
    campaign_id: row.campaign_id,
    campaign_name: row.campaigns?.name ?? null,
    lead_id: row.leads?.id ?? row.lead_id,
    email: row.leads?.email ?? null,
    first_name: row.leads?.first_name ?? null,
    company: row.leads?.company ?? null,
    replied_at: tracking?.event_at ?? row.leads?.replied_at ?? null,
    reply_message: row.leads?.reply_message ?? null,
    interest_status: row.leads?.interest_status ?? 'unreviewed',
    inbox_email: row.inboxes?.email_address ?? null,
    tracking_source: hasStrictTracking ? (trackingSource || 'reply_tracking') : 'campaign_status_fallback',
    tracking_confidence: hasStrictTracking ? (trackingConfidence || 'high') : 'low',
    tracking_mode: hasStrictTracking ? 'strict' : 'fallback',
  };
  });
}
