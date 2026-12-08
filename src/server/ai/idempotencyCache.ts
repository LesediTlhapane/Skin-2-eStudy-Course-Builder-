import type { Request } from 'express';
import {
  recordDisconnectRecovery499,
  recordIdempotencyCacheHit,
} from './usageTelemetry.js';

interface CachedCompletedEntry<T> {
  result: T;
  completedAt: number;
  expiresAt: number;
  wasClientDisconnected: boolean;
}

const DEFAULT_TTL_MS = 10 * 60_000;
const MAX_CACHE_ENTRIES = 240;

const inFlightMap = new Map<string, Promise<any>>();
const completedMap = new Map<string, CachedCompletedEntry<any>>();

function fnv1aHash(str: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function buildIdempotencyKey(params: {
  companyId?: string;
  userId?: string;
  operation: string;
  headerKey?: string;
  payload?: unknown;
}): string {
  const cid = params.companyId || 'local';
  const uid = params.userId || 'anon';
  const cleanHeader = String(params.headerKey || '').trim();
  if (cleanHeader) {
    return `${cid}::${uid}::${params.operation}::hdr:${cleanHeader}`;
  }
  const serialized = JSON.stringify(params.payload ?? {});
  return `${cid}::${uid}::${params.operation}::hash:${fnv1aHash(serialized)}`;
}

function pruneExpired(): void {
  const now = Date.now();
  for (const [k, entry] of completedMap.entries()) {
    if (entry.expiresAt <= now) {
      completedMap.delete(k);
    }
  }
  while (completedMap.size > MAX_CACHE_ENTRIES) {
    const oldest = completedMap.keys().next().value;
    if (!oldest) break;
    completedMap.delete(oldest);
  }
}

export async function runIdempotentAiOperation<T>(params: {
  companyId?: string;
  userId?: string;
  operation: string;
  headerKey?: string;
  payload?: unknown;
  ttlMs?: number;
  req?: Request;
  shouldCache?: (result: T) => boolean;
  handler: () => Promise<T>;
}): Promise<{
  result: T;
  fromCache: boolean;
  coalesced: boolean;
  recoveredFromDisconnect: boolean;
}> {
  pruneExpired();
  const key = buildIdempotencyKey({
    companyId: params.companyId,
    userId: params.userId,
    operation: params.operation,
    headerKey: params.headerKey,
    payload: params.payload,
  });

  const cached = completedMap.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    recordIdempotencyCacheHit(params.companyId);
    return {
      result: cached.result as T,
      fromCache: true,
      coalesced: false,
      recoveredFromDisconnect: cached.wasClientDisconnected,
    };
  }

  const existingInFlight = inFlightMap.get(key);
  if (existingInFlight) {
    const result = (await existingInFlight) as T;
    return {
      result,
      fromCache: false,
      coalesced: true,
      recoveredFromDisconnect: false,
    };
  }

  let clientDisconnected = false;
  const onClose = () => {
    clientDisconnected = true;
  };
  if (params.req && typeof params.req.on === 'function') {
    params.req.on('aborted', onClose);
  }

  const executionPromise = (async () => {
    try {
      const result = await params.handler();
      const now = Date.now();
      const ttl = params.ttlMs ?? DEFAULT_TTL_MS;
      const cacheable = params.shouldCache ? params.shouldCache(result) : true;
      if (cacheable) {
        if (clientDisconnected) {
          recordDisconnectRecovery499(params.companyId);
        }
        completedMap.set(key, {
          result,
          completedAt: now,
          expiresAt: now + ttl,
          wasClientDisconnected: clientDisconnected,
        });
      }
      return result;
    } finally {
      inFlightMap.delete(key);
      if (params.req && typeof params.req.off === 'function') {
        params.req.off('aborted', onClose);
      }
    }
  })();

  inFlightMap.set(key, executionPromise);
  const result = (await executionPromise) as T;
  return {
    result,
    fromCache: false,
    coalesced: false,
    recoveredFromDisconnect: false,
  };
}

export function clearIdempotencyCacheForTest(): void {
  inFlightMap.clear();
  completedMap.clear();
}
