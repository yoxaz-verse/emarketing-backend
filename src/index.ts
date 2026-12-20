import communicationsRoutes from './routes/communications.routes';
import { startCommunicationRunner } from './services/communications/projector';
import express from 'express';
import crypto from 'crypto';
import cors from 'cors';
import dotenv from 'dotenv';
import dns from 'dns/promises';
import statsRoutes from './routes/stats.routes';
import adminRoutes from './routes/admin.routes';
import replyRoutes from './routes/reply.routes';
import sequencesRoutes from './routes/sequences.routes';
import agentsRoutes from './routes/agents.routes';
import operatorRoutes from './routes/operator.routes';
import authRoutes from './routes/auth.routes';
import usersRoutes from './routes/users.routes';
import crudRoutes from './routes/crud.routes';
import campaignRoutes from './routes/campaign.routes';
import campaignInboxRoutes from './routes/campaign.inboxes.routes';
import validationRoutes from './routes/validation.routes';
import executionRoutes from './routes/execution.routes';
import leadFoldersRoutes from './routes/lead.folders.routes';
import leadsRoutes from './routes/leads.routes';
import webhookRoutes from './routes/webhook.routes';
import newsletterRoutes from './routes/newsletter.routes';
import marketplacesRoutes from './routes/marketplaces.routes';
import socialRoutes from './routes/social.routes';
import socialAuthRoutes from './routes/social.auth.routes';
import { getPendingOAuthStateContext, handlePlatformCallback } from './services/social/socialAuth.service';
import {
  classifySocialOAuthError,
  isSocialOAuthRedirectConfigured,
  socialOAuthErrorUrl,
  socialOAuthSuccessUrl,
} from './services/social/oauthRedirect';
import blogsRoutes from './routes/blogs.routes';
import eventsRoutes from './routes/events.routes';
import communitiesRoutes from './routes/communities.routes';
import inquiriesRoutes from './routes/inquiries.routes';
import quotesRoutes from './routes/quotes.routes';
import industryIntelligenceRoutes from './routes/industry-intelligence.routes';
import developerKeysRoutes from './routes/developer-keys.routes';
import publicV1Routes from './routes/public-v1.routes';
import { startSequenceRunner } from './worker/sequenceRunner';
import { startAgentMissionRunner } from './worker/agentMissionRunner';
import { startSocialPublishRunner } from './worker/socialPublishRunner';
import { startEventIngestionRunner } from './worker/eventIngestionRunner';
import { startIndustryIntelligenceRunner } from './worker/industryIntelligenceRunner';
import { startReplyCaptureWorker } from './worker/replyCapture.worker';
import { startCampaignExecutionRunner } from './worker/campaignExecutionRunner';
import {
  getEmailValidationWorkerHealth,
  startEmailValidationQueueWorker,
} from './worker/email/eligibility.bullmq.worker';
import { supabase } from './supabase';
import { supabaseAdmin } from './utils/supabaseAdmin';
import { securityHeaders } from './middleware/security';
import { formatUnknownError, isConnectivityError, isSchemaDriftError, isSupabaseAuthConfigError } from './utils/errorFormat';
import { assertSupportedLinkedInApiVersion, linkedInApiVersion } from './services/social/linkedin.client';

dotenv.config();

function maskSupabaseProjectRef(rawUrl?: string): string {
  if (!rawUrl) return 'missing';
  try {
    const hostname = new URL(rawUrl).hostname;
    const projectRef = hostname.split('.')[0] ?? '';
    if (!projectRef) return 'unknown';
    if (projectRef.length <= 8) return `${projectRef.slice(0, 3)}***`;
    return `${projectRef.slice(0, 4)}***${projectRef.slice(-4)}`;
  } catch {
    return 'invalid';
  }
}

process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED_REJECTION]', reason);
});

process.on('uncaughtException', (error) => {
  console.error('[UNCAUGHT_EXCEPTION]', error);
});

const app = express();
const entrypoint = process.argv[1] ?? 'unknown';
const runtimeMode = entrypoint.includes('/dist/') ? 'compiled-js' : 'typescript-source';
const schemaGuardVersion = 'attach-schema-guard-v1';
const socialOAuthContextVersion = 'operator-context-actor-urn-v2';
const deploymentVersion = process.env.DEPLOYMENT_VERSION ?? process.env.CAPROVER_GIT_COMMIT_SHA ?? 'unset';
const linkedinApiVersion = linkedInApiVersion();
const bootFingerprint = {
  startedAt: new Date().toISOString(),
  node: process.version,
  pid: process.pid,
  entrypoint,
  runtimeMode,
  schemaGuardVersion,
  authGuardMode: 'role-hierarchy-v1',
  operatorRouteGuard: "requireAuth('viewer')",
  socialOAuthRedirectConfigured: isSocialOAuthRedirectConfigured(),
  socialOAuthContextVersion,
  deploymentVersion,
  linkedinApiVersion,
};

console.info('[BACKEND_RUNTIME]', {
  ...bootFingerprint,
  sourceOfTruth: 'ts',
  smtpValidationFlow: 'deterministic-root-cause-v1',
  inboxUniquenessFlow: 'normalize-check-plus-db-unique-v1',
  supabaseProjectRef: maskSupabaseProjectRef(process.env.SUPABASE_URL),
});

console.info('[EMAIL_VALIDATION_RUNTIME]', {
  queueMode: process.env.EMAIL_VALIDATION_QUEUE_MODE ?? 'legacy',
  executionMode: process.env.EMAIL_VALIDATION_QUEUE_MODE === 'bullmq' ? 'bullmq_async' : 'inline_sync',
  redisRequired: process.env.EMAIL_VALIDATION_QUEUE_MODE === 'bullmq',
  redisConfigured: Boolean(process.env.REDIS_URL),
  staleMinutes: Number(process.env.EMAIL_VALIDATION_STALE_MINUTES ?? 10),
  workerHealth: getEmailValidationWorkerHealth(),
});

const allowedBrowserOrigins = [
  'http://localhost:3000', 'http://localhost:3001',
  'https://emarketing.obaol.com', 'https://www.emarketing.obaol.com',
  ...(process.env.PUBLIC_API_CORS_ORIGINS ?? '').split(',').map((item) => item.trim()).filter(Boolean),
];
app.use(cors({
  origin: allowedBrowserOrigins,
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key', 'Idempotency-Key'],
  exposedHeaders: ['X-Request-Id', 'RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset', 'Retry-After'],
}));
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(securityHeaders);

app.use((req, res, next) => {
  const startedAt = performance.now();
  res.on('finish', () => {
    const durationMs = Math.round(performance.now() - startedAt);
    if (durationMs >= 750) {
      console.warn('[HTTP_SLOW]', {
        method: req.method,
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        durationMs,
        payloadBytes: Number(res.getHeader('content-length') ?? 0),
      });
    }
  });
  next();
});

app.get('/ping', (_req, res) => {
  res.json({
    ok: true,
    runtimeMode,
    schemaGuardVersion,
    entrypoint,
    startedAt: bootFingerprint.startedAt,
    pid: process.pid,
    socialOAuthRedirectConfigured: isSocialOAuthRedirectConfigured(),
    deploymentVersion,
    linkedinApiVersion,
  });
});

async function getSupabaseAuthReadiness() {
  const projectRef = maskSupabaseProjectRef(process.env.SUPABASE_URL);
  const startedAt = performance.now();

  if (projectRef === 'missing' || projectRef === 'invalid') {
    return {
      ok: false,
      status: 'misconfigured',
      code: 'SUPABASE_URL_INVALID',
      projectRef,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  try {
    const { error } = await supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1 });
    if (!error) {
      return {
        ok: true,
        status: 'ready',
        code: null,
        projectRef,
        durationMs: Math.round(performance.now() - startedAt),
      };
    }

    const formatted = formatUnknownError(error);
    const misconfigured = isSupabaseAuthConfigError(error);
    const unavailable = isConnectivityError(error) || Number(formatted.status ?? 0) >= 500;
    return {
      ok: false,
      status: misconfigured ? 'misconfigured' : unavailable ? 'unavailable' : 'failed',
      code: misconfigured
        ? 'AUTH_SERVICE_MISCONFIGURED'
        : unavailable
          ? 'AUTH_SERVICE_UNAVAILABLE'
          : 'AUTH_READINESS_FAILED',
      projectRef,
      durationMs: Math.round(performance.now() - startedAt),
      error: {
        message: misconfigured
          ? 'Supabase rejected the backend API key or project configuration.'
          : unavailable
            ? 'Supabase auth service is unreachable or unavailable.'
            : formatted.message,
        code: formatted.code,
        status: formatted.status,
      },
    };
  } catch (error) {
    const formatted = formatUnknownError(error);
    const misconfigured = isSupabaseAuthConfigError(error);
    return {
      ok: false,
      status: misconfigured ? 'misconfigured' : 'unavailable',
      code: misconfigured ? 'AUTH_SERVICE_MISCONFIGURED' : 'AUTH_SERVICE_UNAVAILABLE',
      projectRef,
      durationMs: Math.round(performance.now() - startedAt),
      error: {
        message: misconfigured
          ? 'Supabase rejected the backend API key or project configuration.'
          : 'Supabase auth readiness check failed.',
        code: formatted.code,
        status: formatted.status,
      },
    };
  }
}

app.get('/ping/auth-readiness', async (_req, res) => {
  const readiness = await getSupabaseAuthReadiness();
  res.status(readiness.ok ? 200 : 503).json(readiness);
});

async function handlePublicSocialOAuthCallback(req: any, res: any, platformInput?: string) {
  const platform = String(platformInput ?? req.params?.platform ?? req.query?.platform ?? 'linkedin');
  let callbackContext: { operatorId?: string | null; requestedPlatform?: string | null } | null = null;
  const providerError =
    String(req.query?.error_message ?? '').trim() ||
    String(req.query?.error_description ?? '').trim() ||
    String(req.query?.error ?? '').trim();

  try {
    if (providerError) {
      try {
        callbackContext = await getPendingOAuthStateContext({
          platform,
          state: String(req.query?.state ?? ''),
        });
      } catch (contextErr: any) {
        console.warn('[SOCIAL CONNECT CALLBACK CONTEXT LOOKUP WARN]', contextErr?.message ?? contextErr);
      }
      const err = new Error(providerError);
      if (callbackContext) (err as any).socialOAuthContext = callbackContext;
      throw err;
    }

    const result = await handlePlatformCallback({
      platform,
      code: String(req.query?.code ?? ''),
      state: String(req.query?.state ?? ''),
    });
    callbackContext = { operatorId: result.context.operatorId, requestedPlatform: result.context.requestedPlatform };

    res.redirect(socialOAuthSuccessUrl(result.context.requestedPlatform || platform, process.env, callbackContext));
  } catch (err: any) {
    const message = err?.message ?? 'connect_failed';
    const operatorId = String(err?.socialOAuthContext?.operatorId ?? callbackContext?.operatorId ?? '').trim();
    const requestedPlatform = String(err?.socialOAuthContext?.requestedPlatform ?? callbackContext?.requestedPlatform ?? platform).trim();
    console.error('[SOCIAL CONNECT PUBLIC CALLBACK ERROR]', message);
    res.redirect(socialOAuthErrorUrl(message, process.env, classifySocialOAuthError(message), { operatorId, platform: requestedPlatform }));
  }
}

app.use(express.json({
  limit: process.env.REQUEST_BODY_LIMIT || '1mb',
  verify: (req, _res, buffer) => {
    (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
  },
}));
app.use(((error, req, res, next) => {
  if (!req.path.startsWith('/v1')) return next(error);
  const requestId = crypto.randomUUID();
  const status = error?.type === 'entity.too.large' ? 413 : 400;
  res.setHeader('X-Request-Id', requestId);
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json({ error: { code: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON', message: status === 413 ? 'Request body is too large.' : 'Malformed JSON body.' }, request_id: requestId });
}) as express.ErrorRequestHandler);
app.use('/validate', validationRoutes);
app.use('/auth', authRoutes);
app.use('/campaigns', campaignRoutes);
app.use('/crud', crudRoutes);
app.use('/developer-keys', developerKeysRoutes);
app.use('/v1', publicV1Routes);
app.use('/users', usersRoutes);
app.use('/execution', executionRoutes);
app.use('/operator', operatorRoutes);
app.use('/lead-folders', leadFoldersRoutes);
app.use('/leads', leadsRoutes);
app.use('/sequences', sequencesRoutes);
app.use('/agents', agentsRoutes);
app.use('/reply', replyRoutes);
app.use('/stats', statsRoutes);
app.use('/communications', communicationsRoutes);
app.use('/admin', adminRoutes);
app.use('/newsletter', newsletterRoutes);
app.use('/marketplaces', marketplacesRoutes);
app.get('/social/oauth2-credential/callback', (req, res) => {
  return handlePublicSocialOAuthCallback(req, res, String(req.query?.platform ?? 'linkedin'));
});
app.get('/oauth2-credential/callback', (req, res) => {
  return handlePublicSocialOAuthCallback(req, res, String(req.query?.platform ?? 'linkedin'));
});
app.get('/rest/oauth2-credential/callback', (req, res) => {
  return handlePublicSocialOAuthCallback(req, res, String(req.query?.platform ?? 'linkedin'));
});
app.get('/social/callback/:platform', (req, res) => {
  return handlePublicSocialOAuthCallback(req, res, String(req.params.platform ?? ''));
});
app.get('/api/auth/:platform/callback', (req, res) => {
  return handlePublicSocialOAuthCallback(req, res, String(req.params.platform ?? ''));
});
app.use('/social', socialAuthRoutes);
app.use('/social', socialRoutes);
app.use('/blogs', blogsRoutes);
app.use('/events', eventsRoutes);
app.use('/communities', communitiesRoutes);
app.use('/inquiries', inquiriesRoutes);
app.use('/quotes', quotesRoutes);
app.use('/industry-intelligence', industryIntelligenceRoutes);
app.use('/', webhookRoutes);

app.get('/ping/routes', (_req, res) => {
  res.json({
    ok: true,
    routes: [
      '/inquiries/sources',
      '/inquiries/fetch-runs',
      '/inquiries/connector-runs',
      '/inquiries/webhook/:sourceCode',
      '/quotes',
      '/events',
      '/events/sources',
      '/events/ingest/run',
      '/industry-intelligence/sources',
      '/industry-intelligence/summary',
      '/industry-intelligence/fetch-runs',
      '/industry-intelligence/opportunities',
    ],
  });
});

const PORT = Number(process.env.PORT) || 3000;

async function checkSupabaseConnectivity() {
  const rawUrl = String(process.env.SUPABASE_URL ?? '').trim();
  if (!rawUrl) {
    console.error('[SUPABASE_CONNECTIVITY_CHECK_FAILED]', {
      message: 'SUPABASE_URL is missing',
    });
    return;
  }

  let hostname: string;
  try {
    hostname = new URL(rawUrl).hostname;
  } catch (error) {
    console.error('[SUPABASE_CONNECTIVITY_CHECK_FAILED]', {
      message: 'SUPABASE_URL is not a valid URL',
      error: formatUnknownError(error),
    });
    return;
  }

  try {
    const addresses = await dns.lookup(hostname, { all: true });
    console.info('[SUPABASE_CONNECTIVITY_CHECK_OK]', {
      hostname,
      addressCount: addresses.length,
      families: [...new Set(addresses.map((address) => address.family))],
    });
  } catch (error) {
    console.error('[SUPABASE_CONNECTIVITY_CHECK_FAILED]', {
      hostname,
      error: formatUnknownError(error),
      note: 'Backend will continue booting so /ping can report service availability.',
    });
  }
}

function listenForRequests(bootState: 'ready' | 'degraded_auth'): Promise<void> {
  return new Promise((resolve) => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Server running on port ${PORT}`);
      console.info('[BACKEND_BOOT_OK]', {
        port: PORT,
        bindHost: '0.0.0.0',
        expectedApiBase: process.env.NEXT_PUBLIC_API_BASE_URL ?? 'unset',
        runtimeMode,
        entrypoint,
        schemaGuardVersion,
        bootState,
      });
      console.info('[INQUIRY_ROUTE_HEALTH]', {
        fetchRunsEndpoint: '/inquiries/fetch-runs',
        sourcesEndpoint: '/inquiries/sources',
        connectorRunsEndpoint: '/inquiries/connector-runs',
        quotesEndpoint: '/quotes',
        note: 'If UI shows Cannot POST /inquiries/fetch-runs, verify this process is the active runtime and restarted after deploy.',
      });
      console.info('[INDUSTRY_INTELLIGENCE_ROUTE_HEALTH]', {
        sourcesEndpoint: '/industry-intelligence/sources',
        summaryEndpoint: '/industry-intelligence/summary',
        fetchRunsEndpoint: '/industry-intelligence/fetch-runs',
        opportunitiesEndpoint: '/industry-intelligence/opportunities',
        exportEndpoint: '/industry-intelligence/export',
      });
      console.info('[SOCIAL_APPS_ROUTE_HEALTH]', {
        getCanonical: '/admin/social-apps/:platform?operator_id=...',
        putCanonical: '/admin/social-apps/:platform',
        getCompatAlias: '/admin/social-apps?platform=...&operator_id=...',
        putCompatAlias: '/admin/social-apps with body.platform',
      });
      console.info('[EVENTS_ROUTE_HEALTH]', {
        eventsEndpoint: '/events',
        sourcesEndpoint: '/events/sources',
        ingestEndpoint: '/events/ingest/run',
      });
      resolve();
    });
  });
}

function startBackgroundRunners() {
  try {
    startCampaignExecutionRunner();
  } catch (error) {
    console.error('[CAMPAIGN_EXECUTION_RUNNER_BOOT_ERROR]', formatUnknownError(error));
  }

  try {
    startSequenceRunner();
  } catch (error) {
    console.error('[SEQUENCE_RUNNER_BOOT_ERROR]', formatUnknownError(error));
  }

  try {
    startAgentMissionRunner();
  } catch (error) {
    console.error('[AGENT_MISSION_RUNNER_BOOT_ERROR]', formatUnknownError(error));
  }

  try {
    startSocialPublishRunner();
  } catch (error) {
    console.error('[SOCIAL_PUBLISH_RUNNER_BOOT_ERROR]', formatUnknownError(error));
  }

  try {
    startEventIngestionRunner();
  } catch (error) {
    console.error('[EVENT_INGESTION_RUNNER_BOOT_ERROR]', formatUnknownError(error));
  }

  try {
    startIndustryIntelligenceRunner();
  } catch (error) {
    console.error('[INDUSTRY_INTELLIGENCE_RUNNER_BOOT_ERROR]', formatUnknownError(error));
  }

  try {
    startReplyCaptureWorker();
    startCommunicationRunner();
  } catch (error) {
    console.error('[REPLY_CAPTURE_WORKER_BOOT_ERROR]', formatUnknownError(error));
  }

  try {
    startEmailValidationQueueWorker();
    console.info('[EMAIL_VALIDATION_WORKER_BOOT]', {
      queueMode: process.env.EMAIL_VALIDATION_QUEUE_MODE ?? 'legacy',
      redisConfigured: Boolean(process.env.REDIS_URL),
      workerHealth: getEmailValidationWorkerHealth(),
    });
  } catch (error) {
    console.error('[EMAIL_VALIDATION_WORKER_BOOT_ERROR]', formatUnknownError(error));
  }
}

async function assertAttachLeadSchema() {
  const { error } = await supabase
    .from('leads')
    .select('id,email_eligibility,permanently_failed,is_used,is_suppressed,suppression_reason')
    .limit(1);

  if (!error) return;

  if (!isSchemaDriftError(error)) {
    console.warn('[ATTACH_SCHEMA_CHECK_WARN]', {
      error: formatUnknownError(error),
      note: 'Backend will continue booting so health checks can report service availability.',
    });
    return;
  }

  throw new Error(
    `Attach schema guard failed: leads table missing required validation/suppression columns. Apply 20260629_separate_lead_suppression_from_validation.sql. code=${error?.code ?? ''} message=${error?.message ?? ''}`
  );
}

async function checkSendingLimitsScheduleSchema() {
  const { error } = await supabase
    .from('sending_limits_config')
    .select('schedule_enabled,schedule_timezone,allowed_weekdays,send_window_start,send_window_end')
    .limit(1);

  if (!error) {
    console.info('[SENDING_LIMITS_SCHEMA_CHECK_OK]', {
      table: 'sending_limits_config',
      requiredScheduleColumns: true,
    });
    return;
  }

  const message = String(error?.message ?? '');
  const code = String(error?.code ?? '');
  if (
    message.toLowerCase().includes('column') ||
    message.toLowerCase().includes('does not exist')
  ) {
    console.error('[SENDING_LIMITS_SCHEMA_CHECK_FAILED]', {
      code,
      message,
      fix: 'Apply migration 20260511_add_send_schedule_to_sending_limits_config.sql and restart backend.',
    });
    return;
  }

  console.warn('[SENDING_LIMITS_SCHEMA_CHECK_WARN]', { code, message });
}

async function checkOperatorsSchemaReadiness() {
  const { error, count } = await supabase
    .from('operators')
    .select('id', { count: 'exact', head: true })
    .limit(1);

  if (!error) {
    console.info('[OPERATORS_SCHEMA_CHECK_OK]', {
      table: 'operators',
      reachable: true,
      countEstimate: Number(count ?? 0),
    });
    return;
  }

  const message = String(error?.message ?? '');
  const code = String(error?.code ?? '');
  if (
    code === '42P01' ||
    message.toLowerCase().includes('does not exist') ||
    message.toLowerCase().includes('could not find the table')
  ) {
    console.error('[OPERATORS_SCHEMA_CHECK_FAILED]', {
      code,
      message,
      fix: 'Ensure operators table exists in active database and backend points to correct Supabase project.',
    });
    return;
  }

  console.warn('[OPERATORS_SCHEMA_CHECK_WARN]', { code, message });
}

async function checkSocialAppsSchemaReadiness() {
  const logSocialSchemaCheck = (
    label: string,
    table: string,
    columns: string[],
    error: any,
    extra: Record<string, unknown> = {}
  ) => {
    if (!error) {
      console.info(`[${label}_OK]`, {
        table,
        requiredColumns: columns,
        ...extra,
      });
      return;
    }

    const message = String(error?.message ?? '');
    const code = String(error?.code ?? '');
    if (
      code === '42P01' ||
      code === '42703' ||
      message.toLowerCase().includes('does not exist') ||
      message.toLowerCase().includes('schema cache')
    ) {
      console.error(`[${label}_FAILED]`, {
        table,
        code,
        message,
        fix: 'Follow Backend/sql/README.md to apply the current social schema migrations, then restart backend.',
      });
      return;
    }

    console.warn(`[${label}_WARN]`, { table, code, message });
  };

  const operatorColumns = ['operator_id', 'platform_code', 'client_secret_encrypted', 'metadata'];
  const operatorCheck = await supabase
    .from('social_operator_oauth_apps')
    .select('operator_id,platform_code,client_id,client_secret_encrypted,redirect_uri,scopes,metadata,active')
    .limit(1);
  logSocialSchemaCheck(
    'SOCIAL_APPS_SCHEMA_CHECK',
    'social_operator_oauth_apps',
    operatorColumns,
    operatorCheck.error,
    { endpoints: ['/admin/social-apps/:platform', '/admin/social-apps'] }
  );

  const globalCheck = await supabase
    .from('social_global_oauth_apps')
    .select('platform_code,client_id,client_secret_encrypted,redirect_uri,scopes,metadata,active')
    .limit(1);
  logSocialSchemaCheck(
    'SOCIAL_GLOBAL_APPS_SCHEMA_CHECK',
    'social_global_oauth_apps',
    ['platform_code', 'client_secret_encrypted', 'metadata'],
    globalCheck.error
  );

  const stateCheck = await supabase
    .from('social_oauth_states')
    .select('state_hash,platform_code,user_id,operator_id,expires_at')
    .limit(1);
  logSocialSchemaCheck(
    'SOCIAL_OAUTH_STATES_SCHEMA_CHECK',
    'social_oauth_states',
    ['state_hash', 'platform_code', 'user_id', 'operator_id', 'expires_at'],
    stateCheck.error
  );

  const connCheck = await supabase
    .from('social_oauth_connections')
    .select('platform_code,user_id,operator_id,access_token_encrypted,refresh_token_encrypted,expires_at,scopes,metadata,status,last_error')
    .limit(1);
  logSocialSchemaCheck(
    'SOCIAL_OAUTH_CONNECTIONS_SCHEMA_CHECK',
    'social_oauth_connections',
    ['platform_code', 'user_id', 'operator_id', 'access_token_encrypted', 'scopes', 'metadata'],
    connCheck.error
  );

  const jobsCheck = await supabase
    .from('social_publish_jobs')
    .select('request_id,platform_code,operator_id,scheduled_at,status,phase,attempts,created_by,updated_at')
    .limit(1);
  logSocialSchemaCheck(
    'SOCIAL_PUBLISH_JOBS_SCHEMA_CHECK',
    'social_publish_jobs',
    ['request_id', 'platform_code', 'operator_id', 'scheduled_at', 'status', 'phase', 'attempts', 'created_by', 'updated_at'],
    jobsCheck.error,
    { endpoints: ['/social/publish-jobs', '/social/publish-requests/:id'] }
  );
}

async function checkInquirySchemaReadiness() {
  const tables = ['inquiry_sources', 'inquiry_fetch_runs', 'buyer_inquiries', 'inquiry_quotes'];
  for (const table of tables) {
    const { error } = await supabase.from(table).select('*').limit(1);
    if (!error) continue;

    const message = String(error?.message ?? '');
    const code = String(error?.code ?? '');
    if (
      code === '42P01' ||
      code === 'PGRST205' ||
      message.toLowerCase().includes('schema cache') ||
      message.toLowerCase().includes('does not exist')
    ) {
      console.error('[INQUIRY_SCHEMA_CHECK_FAILED]', {
        table,
        code,
        message,
        fix: 'Apply inquiry migrations (create inquiry pipeline + expand inquiry sources and quotes), then restart backend.',
      });
      return;
    }
    console.warn('[INQUIRY_SCHEMA_CHECK_WARN]', { table, code, message });
  }

  console.info('[INQUIRY_SCHEMA_CHECK_OK]', {
    tables,
    endpoints: ['/inquiries/fetch-runs', '/inquiries/sources', '/quotes'],
  });
}

async function checkIndustryIntelligenceSchemaReadiness() {
  const tables = [
    'industry_intelligence_sources',
    'industry_intelligence_fetch_runs',
    'industry_intelligence_opportunities',
  ];
  for (const table of tables) {
    const { error } = await supabase.from(table).select('*').limit(1);
    if (!error) continue;

    const message = String(error?.message ?? '');
    const code = String(error?.code ?? '');
    if (
      code === '42P01' ||
      code === 'PGRST205' ||
      message.toLowerCase().includes('schema cache') ||
      message.toLowerCase().includes('does not exist')
    ) {
      console.error('[INDUSTRY_INTELLIGENCE_SCHEMA_CHECK_FAILED]', {
        table,
        code,
        message,
        fix: 'Apply 20260712_create_industry_intelligence.sql and restart backend.',
      });
      return;
    }
    console.warn('[INDUSTRY_INTELLIGENCE_SCHEMA_CHECK_WARN]', { table, code, message });
  }

  console.info('[INDUSTRY_INTELLIGENCE_SCHEMA_CHECK_OK]', {
    tables,
    endpoints: ['/industry-intelligence/sources', '/industry-intelligence/fetch-runs', '/industry-intelligence/opportunities'],
  });
}

async function checkReplyTrackingSchemaReadiness() {
  const checks: Array<{
    table: string;
    columns: string[];
    fix: string;
  }> = [
    {
      table: 'reply_ingest_events',
      columns: ['dedupe_key', 'matched', 'from_email', 'inbox_email', 'message_id', 'message', 'received_at', 'lead_id', 'campaign_id', 'campaign_lead_id', 'match_source', 'match_confidence', 'processed_at'],
      fix: 'Apply Backend/sql/current/20261220_reply_capture_attribution.sql and restart backend.',
    },
    {
      table: 'email_tracking_events',
      columns: ['dedupe_key', 'event_type', 'provider_message_id', 'campaign_id', 'campaign_lead_id', 'lead_id', 'event_at', 'matched', 'raw_payload'],
      fix: 'Apply Backend/sql/20260522_reply_open_tracking_recovery.sql and restart backend.',
    },
    {
      table: 'email_logs',
      columns: ['provider_name', 'provider_message_id', 'campaign_id', 'campaign_lead_id', 'to_email'],
      fix: 'Apply Backend/sql/20260522_reply_open_tracking_recovery.sql and restart backend.',
    },
    {
      table: 'leads',
      columns: ['interest_status', 'interest_note', 'interest_reviewed_at', 'interest_reviewed_by'],
      fix: 'Apply Backend/sql/20260522_reply_open_tracking_recovery.sql and restart backend.',
    },
  ];

  for (const check of checks) {
    const { error } = await supabase.from(check.table).select(check.columns.join(',')).limit(1);
    if (!error) continue;

    const message = String(error?.message ?? '');
    const code = String(error?.code ?? '');
    if (
      code === '42P01' ||
      code === '42703' ||
      code === 'PGRST205' ||
      message.toLowerCase().includes('does not exist') ||
      message.toLowerCase().includes('schema cache')
    ) {
      console.error('[REPLY_TRACKING_SCHEMA_CHECK_FAILED]', {
        table: check.table,
        requiredColumns: check.columns,
        code,
        message,
        fix: check.fix,
      });
      return;
    }
    console.warn('[REPLY_TRACKING_SCHEMA_CHECK_WARN]', {
      table: check.table,
      requiredColumns: check.columns,
      code,
      message,
    });
  }

  console.info('[REPLY_TRACKING_SCHEMA_CHECK_OK]', {
    tables: checks.map((c) => c.table),
    endpoints: ['/operator/replies', '/execution/system/reply-capture-health', '/campaigns/:id/reply-open-analytics'],
  });
}

async function boot() {
  assertSupportedLinkedInApiVersion();
  await checkSupabaseConnectivity();
  const authReadiness = await getSupabaseAuthReadiness();
  if (!authReadiness.ok) {
    console.error('[BACKEND_BOOT_AUTH_NOT_READY]', {
      code: authReadiness.code,
      status: authReadiness.status,
      projectRef: authReadiness.projectRef,
      durationMs: authReadiness.durationMs,
      error: authReadiness.error ?? null,
      workersStarted: false,
      note: 'HTTP health endpoints remain available; scheduled workers are disabled until Supabase auth configuration is fixed and the backend is restarted.',
    });
    await listenForRequests('degraded_auth');
    return;
  }

  await assertAttachLeadSchema();
  await checkSendingLimitsScheduleSchema();
  await checkOperatorsSchemaReadiness();
  await checkSocialAppsSchemaReadiness();
  await checkInquirySchemaReadiness();
  await checkIndustryIntelligenceSchemaReadiness();
  await checkReplyTrackingSchemaReadiness();

  await listenForRequests('ready');
  startBackgroundRunners();
}

void boot().catch((error) => {
  console.error('[BACKEND_BOOT_FATAL]', formatUnknownError(error));
  process.exit(1);
});
