import { Router } from 'express';
import { requireAuth } from '../middleware/requireAuth';
import { requireModuleAccess } from '../auth/moduleAccess';
import {

  handleBounce,
  completeCampaignIfDone,
  getNextCampaignExecutions,
  sendCampaignEmail,
  markCampaignLeadSent,
  resetInboxCounters,
  markCampaignLeadFailed,
  requeueRiskyPausedLeads,
  requeueStaleProcessingLeads,
  getCampaignExecutionWakeState,
  getCampaignExecutionDiagnostics,
  runCampaignExecutionBatch,
  requeueProviderSafeAuthPausedLeads,
  repairCampaignStateNow,
  unsubscribeCampaignLead,
} from '../services/execution.service';
import { getCampaignExecutionRunnerHealth } from '../worker/campaignExecutionRunner';
import { supabase } from '../supabase';
import { ingestInboundReply } from '../services/replyIngestService.js';
import { initiateCampaignVoiceCall } from '../services/voice/voiceExecution.service';
import { getReplyCaptureHealthSnapshot } from '../worker/replyCapture.worker.js';

const router = Router();

// Unsubscribe links are intentionally public and protected by their signed token.
router.get('/unsubscribe', async (req, res) => {
  try {
    const token = String(req.query.token ?? '').trim();
    if (!token) return res.status(400).send('<h1>Invalid unsubscribe link</h1>');
    await unsubscribeCampaignLead(token);
    return res.status(200).type('html').send('<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;padding:24px"><h1>Unsubscribed</h1><p>You will not receive future campaign emails from OBAOL.</p></body></html>');
  } catch {
    return res.status(400).type('html').send('<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;padding:24px"><h1>Unsubscribe failed</h1><p>This unsubscribe link is invalid or expired.</p></body></html>');
  }
});

router.post('/unsubscribe', async (req, res) => {
  try {
    const token = String(req.body?.token ?? '').trim();
    if (!token) return res.status(400).json({ error: 'token is required' });
    return res.json(await unsubscribeCampaignLead(token));
  } catch {
    return res.status(400).json({ error: 'Unsubscribe link is invalid or expired' });
  }
});

// All execution, diagnostics, recovery, and voice actions below require an app/service JWT.
router.use(requireAuth('user'));
router.use(requireModuleAccess('marketing'));


// Campaign Step 6
// Campaign Step 6 (CORRECTED)
router.get('/campaigns/:id/next-executions', async (req, res) => {
  try {
    const { id: campaignId } = req.params;
    const batchSize = Number(req.query.batch_size ?? 10);

    const claim = await getNextCampaignExecutions(
      campaignId,
      batchSize
    );

    const claimedCount = Number(claim?.meta?.claimed_count ?? 0);
    const reason = String(claim?.meta?.reason ?? '');
    const shouldSend = claimedCount > 0;
    res.json({
      executions: claim.executions,
      meta: claim.meta,
      runner: {
        should_send: shouldSend,
        requested_batch_size: Number(claim?.meta?.requested_batch_size ?? batchSize),
        effective_batch_size: Number(claim?.meta?.effective_batch_size ?? 1),
        claimed_count: claimedCount,
        reason: reason || null,
        queue_snapshot: {
          queued_count: Number(claim?.meta?.queued_count ?? 0),
          processing_count: Number(claim?.meta?.processing_count ?? 0),
          paused_count: Number(claim?.meta?.paused_count ?? 0),
          pending_count: Number(claim?.meta?.pending_count ?? 0),
        },
      },
    });
  } catch (err: any) {
    console.error('[NEXT EXECUTIONS ERROR]', err);
    res.status(400).json({ error: err.message });
  }
});

// Backend-orchestrated batch runner (new primary path).
router.post('/campaigns/:id/run-batch', async (req, res) => {
  try {
    const { id: campaignId } = req.params;
    const batchSize = Number(req.query.batch_size ?? req.body?.batch_size ?? 10);

    const summary = await runCampaignExecutionBatch(campaignId, batchSize);
    const statusCode = summary.fatal_error ? 500 : 200;
    res.status(statusCode).json({
      ...summary,
      requested_batch_size: Number(summary?.requested_batch_size ?? batchSize),
      effective_batch_size: Number(summary?.effective_batch_size ?? 1),
    });
  } catch (err: any) {
    console.error('[RUN BATCH ERROR]', err);
    res.status(400).json({ error: err.message ?? 'Failed to run campaign batch' });
  }
});

router.post('/campaigns/:id/requeue-provider-safe-auth-paused', async (req, res) => {
  try {
    const { id: campaignId } = req.params;
    const applyRaw = req.query.apply ?? req.body?.apply ?? 'true';
    const apply = String(applyRaw).toLowerCase() !== 'false';
    const summary = await requeueProviderSafeAuthPausedLeads(campaignId, apply);
    res.json(summary);
  } catch (err: any) {
    console.error('[REQUEUE PROVIDER SAFE AUTH PAUSED ERROR]', err);
    res.status(400).json({ error: err.message ?? 'Failed to requeue provider-safe auth paused leads' });
  }
});

router.get('/campaigns/:id/diagnostics', async (req, res) => {
  try {
    const { id: campaignId } = req.params;
    const diagnostics = await getCampaignExecutionDiagnostics(campaignId);
    res.json(diagnostics);
  } catch (err: any) {
    console.error('[EXECUTION DIAGNOSTICS ERROR]', err);
    res.status(400).json({ error: err.message ?? 'Failed to read execution diagnostics' });
  }
});

router.post('/campaigns/:id/repair-state', async (req, res) => {
  try {
    const { id: campaignId } = req.params;
    const apply = String(req.query.apply ?? req.body?.apply ?? 'false').toLowerCase() === 'true';
    const summary = await repairCampaignStateNow(campaignId, apply);
    res.json(summary);
  } catch (err: any) {
    console.error('[REPAIR CAMPAIGN STATE ERROR]', err);
    res.status(400).json({ error: err.message ?? 'Failed to repair campaign state' });
  }
});

// Campaign Phase 7 — Send Email (BACKEND ONLY)
router.post('/send-email', async (req, res) => {
  try {
    const { campaign_lead_id } = req.body;

    if (!campaign_lead_id) {
      return res.status(400).json({ error: 'campaign_lead_id is required' });
    }

    const result = await sendCampaignEmail(campaign_lead_id);

    res.json({ success: true, result });
  } catch (err: any) {
    console.error('[SEND EMAIL ERROR]', err);
    res.status(400).json({ error: err.message });
  }
});

/** * STEP SUCCESS */

// Campaign Step 8 - Sucess Sent
router.post('/campaign-leads/:id/sent', async (req, res) => {
  try {
    const { id } = req.params;

    await markCampaignLeadSent(id);

    res.json({ success: true });
  } catch (err: any) {
    console.error('[MARK SENT ERROR]', err);
    res.status(400).json({ error: err.message });
  }
});


/**
 * STEP FAILURE
 */
// Campaign Phase 8 — Failed
router.post('/campaign-leads/:id/failed', async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    if (!reason) {
      return res.status(400).json({ error: 'Failure reason is required' });
    }

    await markCampaignLeadFailed(id, reason);

    res.json({ success: true });
  } catch (err: any) {
    console.error('[MARK FAILED ERROR]', err);
    res.status(400).json({ error: err.message });
  }
});


// Campaign Phase 9 — Complete Step / Campaign Completion
router.post('/campaigns/:id/complete-step', async (req, res) => {
  try {
    const { id: campaignId } = req.params;

    const completed = await completeCampaignIfDone(campaignId);

    res.json({ completed });
  } catch (err: any) {
    console.error('[COMPLETE STEP ERROR]', err);
    res.status(400).json({ error: err.message });
  }
});

// Campaign Phase 10 — Reset
// POST /system/reset-inbox-counters
router.post('/system/reset-inbox-counters', async (req, res) => {
  const { resetHourly, resetDaily } = req.body;

  if (!resetHourly && !resetDaily) {
    return res.status(400).json({ error: 'Nothing to reset' });
  }

  await resetInboxCounters(resetHourly, resetDaily);

  res.json({ success: true });
});

router.post('/system/requeue-risky-paused', async (_req, res) => {
  try {
    const result = await requeueRiskyPausedLeads();
    res.json({ success: true, ...result });
  } catch (err: any) {
    console.error('[REQUEUE RISKY PAUSED ERROR]', err);
    res.status(400).json({ error: err.message ?? 'Failed to requeue risky paused leads' });
  }
});

router.post('/system/requeue-stale-processing', async (req, res) => {
  try {
    const campaignIdRaw = req.body?.campaign_id;
    const campaignId = typeof campaignIdRaw === 'string' && campaignIdRaw.trim().length > 0
      ? campaignIdRaw.trim()
      : undefined;
    const olderThanRaw = req.body?.older_than_minutes;
    const olderThanMinutes = Number.isFinite(Number(olderThanRaw))
      ? Number(olderThanRaw)
      : undefined;

    const result = await requeueStaleProcessingLeads({
      campaignId,
      olderThanMinutes,
    });

    res.json({ success: true, ...result });
  } catch (err: any) {
    console.error('[REQUEUE STALE PROCESSING ERROR]', err);
    res.status(400).json({ error: err.message ?? 'Failed to requeue stale processing leads' });
  }
});

router.get('/system/wake-check', async (req, res) => {
  try {
    const lastSeenVersion = typeof req.query.last_seen_version === 'string'
      ? req.query.last_seen_version
      : undefined;
    const wake = await getCampaignExecutionWakeState(lastSeenVersion);
    res.json(wake);
  } catch (err: any) {
    console.error('[WAKE CHECK ERROR]', err);
    const statusCode = Number(err?.statusCode ?? 400);
    res.status(statusCode).json({ error: err.message ?? 'Failed to read wake-check state' });
  }
});

router.get('/system/campaign-runner-health', (_req, res) => {
  res.json(getCampaignExecutionRunnerHealth());
});

router.get('/system/reply-capture-health', async (_req, res) => {
  try {
    const health = await getReplyCaptureHealthSnapshot();
    return res.json(health);
  } catch (err: any) {
    return res.status(500).json({ error: err?.message ?? 'Failed to read reply capture health' });
  }
});


// Campaign Step 11 - Bounces
router.post('/bounce', async (req, res) => {
  const { email, type, reason } = req.body;
  await handleBounce(email, type, reason);
  res.json({ success: true });
});

// Campaign Step 12 - Bounces 
router.post('/reply', async (req, res) => {
  const result = await ingestInboundReply({
    from_email: req.body?.from_email ?? req.body?.from,
    message: req.body?.message,
    inbox_email: req.body?.inbox_email,
    message_id: req.body?.message_id,
    received_at: req.body?.received_at,
    leadId: req.body?.leadId,
    source: 'manual_api',
  });
  res.json(result);
});

// Campaign Phase 13 - Voice Call Initiation
router.post('/start-voice-call', async (req, res) => {
  try {
    const { campaign_lead_id } = req.body;
    if (!campaign_lead_id) {
      return res.status(400).json({ error: 'campaign_lead_id is required' });
    }

    const result = await initiateCampaignVoiceCall(campaign_lead_id);
    res.json(result);
  } catch (err: any) {
    console.error('[START VOICE CALL ERROR]', err);
    res.status(400).json({ error: err.message });
  }
});




export default router;
