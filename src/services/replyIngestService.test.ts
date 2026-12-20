import assert from 'node:assert/strict';
import test from 'node:test';

import { selectUniqueCampaignContext } from './replyIngestService';

test('selects the only plausible campaign context', () => {
  const candidate = { id: 'campaign-lead-1' };
  assert.deepEqual(selectUniqueCampaignContext([candidate]), {
    candidate,
    ambiguous: false,
  });
});

test('keeps multi-campaign sender matches ambiguous for review', () => {
  assert.deepEqual(selectUniqueCampaignContext([{ id: 'one' }, { id: 'two' }]), {
    candidate: null,
    ambiguous: true,
  });
});

test('does not invent campaign context when no candidate exists', () => {
  assert.deepEqual(selectUniqueCampaignContext([]), {
    candidate: null,
    ambiguous: false,
  });
});
