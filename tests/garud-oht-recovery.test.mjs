import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { screeningMax } from '../supabase/functions/_shared/measurement.ts';

test('Garud OHT recovery and the hourly sender accept the same non-negative flow and pressure ranges', () => {
  const prior = readFileSync('supabase/migrations/20261128021000_recover_garud_oht_delivery.sql', 'utf8');
  const migration = readFileSync('supabase/migrations/20261224130500_align_garud_oht_recovery.sql', 'utf8');
  const before = migration.split('$old$')[1];
  const after = migration.split('$new$')[1];
  assert.ok(prior.includes(before));
  assert.equal(after, `('-PT', 0, ${screeningMax.pt}), ('-PT2', 0, ${screeningMax.pt}), ('-LT', 0, 102), ('-Flow', 0, ${screeningMax.flow})`);
  const updated = prior.replace(before, after);
  assert.match(updated, /t.quality = 'good'/);
  assert.match(updated, /interval '15 minutes'/);
  assert.match(updated, /NOT EXISTS[\s\S]+interval '1 hour'[\s\S]+log.success/);
});
