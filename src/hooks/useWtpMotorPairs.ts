import { useEffect, useReducer } from 'react';
import type { TagData } from '@/contexts/ScadaContext';
import { TELEMETRY_LIVE_MS } from '@/lib/telemetryQuality';
import { readWtpMotorState, readWtpTelemetry } from '@/lib/wtpProcessActivity';
import { isPairedWtpRunTag, wtpMotorFeedback } from '../../supabase/functions/_shared/wtpEquipment';

const motors = wtpMotorFeedback.filter(motor => isPairedWtpRunTag(motor.runTag));

// Analytics may stay open when telemetry stops. Expire the first aging bit
// without polling the historian or waiting for a new packet.
export function useWtpMotorPairs(tags?: readonly TagData[]) {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  let expires = Infinity;
  const now = Date.now();
  const pairs = (tags ? motors : []).flatMap(motor => {
    const run = tags.find(tag => tag.id === motor.runTag);
    if (!run || run.notInstalled) return [];
    const trip = tags.find(tag => tag.id === motor.tripTag);
    for (const tag of [run, trip]) {
      if (!tag?.lastDataTime) continue;
      const expiry = tag.lastDataTime.getTime() + TELEMETRY_LIVE_MS + 1;
      if (expiry > now) expires = Math.min(expires, expiry);
    }
    return [{
      ...motor, state: readWtpMotorState(run, trip),
      run: readWtpTelemetry(run).value, trip: readWtpTelemetry(trip).value,
    }];
  });
  useEffect(() => {
    if (!Number.isFinite(expires)) return;
    const timer = window.setTimeout(refresh, Math.max(0, expires - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expires]);
  return pairs;
}
