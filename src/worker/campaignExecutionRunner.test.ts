import assert from 'node:assert/strict';
import test from 'node:test';
import type { SendingLimitsConfig } from '../services/sendingLimitsConfig.service';
import {
  runCampaignExecutionRunnerTick,
  type CampaignExecutionRunnerDependencies,
} from './campaignExecutionRunner';

const schedule: SendingLimitsConfig = {
  min_inbox_health_score: 60,
  min_domain_health_score: 60,
  warmup_advance_min_health_score: 70,
  warmup_advance_max_consecutive_failures: 2,
  risky_daily_percent_limit: 20,
  schedule_enabled: true,
  schedule_timezone: 'UTC',
  allowed_weekdays: [0, 1, 2, 3, 4, 5, 6],
  send_window_start: '09:00',
  send_window_end: '19:00',
  warmup_steps: [{ day: 1, daily_limit: 20, hourly_limit: 5 }],
};

function deps(input: Partial<CampaignExecutionRunnerDependencies>): CampaignExecutionRunnerDependencies {
  return {
    now: () => new Date('2026-12-18T10:00:00.000Z'),
    loadSchedule: async () => schedule,
    listRunningCampaignIds: async () => [],
    runBatch: async () => undefined,
    ...input,
  };
}

test('runner does not query campaigns or execute batches outside the configured window', async () => {
  let listed = false;
  let executed = false;
  const result = await runCampaignExecutionRunnerTick(deps({
    now: () => new Date('2026-12-18T20:00:00.000Z'),
    listRunningCampaignIds: async () => { listed = true; return ['campaign-1']; },
    runBatch: async () => { executed = true; },
  }));

  assert.equal(result.last_outcome, 'outside_window');
  assert.equal(listed, false);
  assert.equal(executed, false);
});

test('runner executes one batch for every running campaign inside the window', async () => {
  const executed: string[] = [];
  const result = await runCampaignExecutionRunnerTick(deps({
    listRunningCampaignIds: async () => ['campaign-1', 'campaign-2'],
    runBatch: async (campaignId) => { executed.push(campaignId); },
  }));

  assert.deepEqual(executed.sort(), ['campaign-1', 'campaign-2']);
  assert.equal(result.last_outcome, 'completed');
  assert.equal(result.last_campaign_count, 2);
  assert.equal(result.last_batch_success_count, 2);
  assert.equal(result.last_batch_failure_count, 0);
});

test('runner reports individual batch failures without stopping other campaigns', async () => {
  const executed: string[] = [];
  const result = await runCampaignExecutionRunnerTick(deps({
    listRunningCampaignIds: async () => ['campaign-1', 'campaign-2'],
    runBatch: async (campaignId) => {
      executed.push(campaignId);
      if (campaignId === 'campaign-1') throw new Error('batch failed');
    },
  }));

  assert.deepEqual(executed.sort(), ['campaign-1', 'campaign-2']);
  assert.equal(result.last_outcome, 'failed');
  assert.equal(result.last_batch_success_count, 1);
  assert.equal(result.last_batch_failure_count, 1);
  assert.match(result.last_error ?? '', /batch failed/);
});

