import { supabase } from '../supabase';
import { runCampaignExecutionBatch } from '../services/execution.service';
import {
  getSendingLimitsConfig,
  isNowWithinSendingSchedule,
} from '../services/sendingLimitsConfig.service';

const DEFAULT_INTERVAL_MS = 60_000;

type RunnerOutcome = 'never_run' | 'outside_window' | 'completed' | 'failed' | 'overlap_skipped';

export type CampaignExecutionRunnerHealth = {
  enabled: boolean;
  running: boolean;
  interval_ms: number;
  last_tick_started_at: string | null;
  last_tick_finished_at: string | null;
  last_outcome: RunnerOutcome;
  last_error: string | null;
  last_campaign_count: number;
  last_batch_success_count: number;
  last_batch_failure_count: number;
  schedule_allowed: boolean | null;
  schedule_reason: string | null;
};

export type CampaignExecutionRunnerDependencies = {
  now: () => Date;
  loadSchedule: typeof getSendingLimitsConfig;
  listRunningCampaignIds: () => Promise<string[]>;
  runBatch: (campaignId: string) => Promise<unknown>;
};

const runnerEnabled = String(process.env.CAMPAIGN_EXECUTION_RUNNER_ENABLED ?? 'true').toLowerCase() === 'true';
const configuredIntervalMs = Number(process.env.CAMPAIGN_EXECUTION_RUNNER_INTERVAL_MS ?? DEFAULT_INTERVAL_MS);
const runnerIntervalMs = Number.isFinite(configuredIntervalMs) && configuredIntervalMs >= 10_000
  ? Math.floor(configuredIntervalMs)
  : DEFAULT_INTERVAL_MS;

let tickRunning = false;
let timer: NodeJS.Timeout | null = null;
const health: CampaignExecutionRunnerHealth = {
  enabled: runnerEnabled,
  running: false,
  interval_ms: runnerIntervalMs,
  last_tick_started_at: null,
  last_tick_finished_at: null,
  last_outcome: 'never_run',
  last_error: null,
  last_campaign_count: 0,
  last_batch_success_count: 0,
  last_batch_failure_count: 0,
  schedule_allowed: null,
  schedule_reason: null,
};

async function listRunningCampaignIds(): Promise<string[]> {
  const { data, error } = await supabase
    .from('campaigns')
    .select('id')
    .eq('status', 'running');
  if (error) throw error;
  return (data ?? []).map((row: any) => String(row?.id ?? '').trim()).filter(Boolean);
}

const defaultDependencies: CampaignExecutionRunnerDependencies = {
  now: () => new Date(),
  loadSchedule: getSendingLimitsConfig,
  listRunningCampaignIds,
  runBatch: (campaignId) => runCampaignExecutionBatch(campaignId, 1),
};

export function getCampaignExecutionRunnerHealth(): CampaignExecutionRunnerHealth {
  return { ...health };
}

export async function runCampaignExecutionRunnerTick(
  dependencies: CampaignExecutionRunnerDependencies = defaultDependencies
): Promise<CampaignExecutionRunnerHealth> {
  if (tickRunning) {
    health.last_outcome = 'overlap_skipped';
    return getCampaignExecutionRunnerHealth();
  }

  tickRunning = true;
  health.running = true;
  health.last_tick_started_at = dependencies.now().toISOString();
  health.last_error = null;
  health.last_campaign_count = 0;
  health.last_batch_success_count = 0;
  health.last_batch_failure_count = 0;

  try {
    const config = await dependencies.loadSchedule();
    const schedule = isNowWithinSendingSchedule(config, dependencies.now());
    health.schedule_allowed = schedule.allowed;
    health.schedule_reason = schedule.reason ?? null;

    if (!schedule.allowed) {
      health.last_outcome = 'outside_window';
      return getCampaignExecutionRunnerHealth();
    }

    const campaignIds = await dependencies.listRunningCampaignIds();
    health.last_campaign_count = campaignIds.length;

    const failures: string[] = [];
    // Deliberately sequential: campaign execution is a low-frequency control loop,
    // and avoiding a fan-out spike is kinder to Postgres, Redis, and SMTP providers.
    for (const campaignId of campaignIds) {
      try {
        await dependencies.runBatch(campaignId);
        health.last_batch_success_count += 1;
      } catch (error: any) {
        health.last_batch_failure_count += 1;
        failures.push(String(error?.message ?? error ?? 'unknown_error'));
      }
    }
    health.last_outcome = health.last_batch_failure_count > 0 ? 'failed' : 'completed';
    if (health.last_batch_failure_count > 0) {
      health.last_error = failures.join('; ');
    }
  } catch (error: any) {
    health.last_outcome = 'failed';
    health.last_error = String(error?.message ?? error ?? 'unknown_error');
    console.error('[CAMPAIGN_EXECUTION_RUNNER_TICK_ERROR]', error);
  } finally {
    tickRunning = false;
    health.running = false;
    health.last_tick_finished_at = dependencies.now().toISOString();
  }

  return getCampaignExecutionRunnerHealth();
}

export function startCampaignExecutionRunner(): void {
  if (!runnerEnabled) {
    console.info('[CAMPAIGN_EXECUTION_RUNNER_DISABLED]');
    return;
  }
  if (timer) return;

  console.info('[CAMPAIGN_EXECUTION_RUNNER_STARTED]', { interval_ms: runnerIntervalMs });
  void runCampaignExecutionRunnerTick();
  timer = setInterval(() => {
    void runCampaignExecutionRunnerTick();
  }, runnerIntervalMs);
  timer.unref?.();
}

