import { createHash } from 'node:crypto';
import type { BridgeJob, JobSource } from './job.types';

type RequestPayload = Pick<BridgeJob,
  'prompt' | 'executionMode' | 'cwd' | 'notifyUrl' | 'originRoutingKey' | 'sourceName' | 'metadata' | 'approvedInput'
> & { source?: JobSource | 'synapse' };

export function requestFingerprint(input: RequestPayload, format: 'current' | 'pre-mode' = 'current'): string {
  const fields = {
    prompt: input.prompt,
    ...(format === 'current' ? { executionMode: input.executionMode ?? 'exec' } : {}),
    cwd: input.cwd,
    notifyUrl: input.notifyUrl,
    originRoutingKey: input.originRoutingKey,
    source: input.source,
    sourceName: input.sourceName,
    metadata: input.metadata,
    approvedInput: input.approvedInput,
  };
  return createHash('sha256').update(stableStringify(fields)).digest('hex');
}

// Old queues may have no fingerprint. When one is present, it must be
// explained by the stored submission before the job can inform a lookup.
export function hasConsistentRequestFingerprint(job: BridgeJob): boolean {
  const stored = job.requestFingerprint;
  if (stored === undefined) return true;
  if (!job.requestId) return false;
  const matches = (payload: RequestPayload): boolean =>
    stored === requestFingerprint(payload) ||
    (!payload.approvedInput && (payload.executionMode ?? 'exec') === 'exec' &&
      stored === requestFingerprint(payload, 'pre-mode'));
  if (matches(job)) return true;
  if (job.source !== 'channel' || job.approvedInput) return false;

  // A lifecycle save can persist the canonical source and default name while
  // keeping the fingerprint created from the original synapse payload.
  const legacy = { ...job, source: 'synapse' as const };
  return matches(legacy) ||
    (job.sourceName === 'claude-synapse' && matches({ ...legacy, sourceName: undefined }));
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
