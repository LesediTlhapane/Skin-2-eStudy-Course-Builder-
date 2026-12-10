import { createHash } from 'crypto';
import type { Request } from 'express';
import { getOperationRoutingPolicy } from './taskRouting.js';
import {
  recordDisconnectRecovery499,
  recordIdempotencyCacheHit,
  recordResponseCacheHit,
} from './usageTelemetry.js';

interface CachedCompletedEntry<T> {
  result: T;
  completedAt: number;
  expiresAt: number;
  wasClientDisconnected: boolean;
}

const DEFAULT_TTL_MS = 10 * 60_000;
const MAX_CACHE_ENTRIES = 320;

const inFlightMap = new Map<string, Promise<any>>();
const completedMap = new Map<string, CachedCompletedEntry<any>>();

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(v => canonicalStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter(k => obj[k] !== undefined)
    .sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(',')}}`;
}

export function computeContentCacheHash(payload: unknown): string {
  const serialized = canonicalStringify(payload ?? {});
  return createHash('sha256').update(serialized).digest('hex').slice(0, 24);
}

export function buildIdempotencyKey(params: {
  companyId?: string;
  userId?: string;
  operation: string;
  headerKey?: string;
  payload?: unknown;
  cacheScope?: string;
}): string {
  const scope = params.cacheScope ? `${params.cacheScope}::` : '';
  const cid = params.companyId || 'local';
  const uid = params.userId || 'anon';
  const cleanHeader = String(params.headerKey || '').trim();
  if (cleanHeader) {
    return `${scope}${cid}::${uid}::${params.operation}::hdr:${cleanHeader}`;
  }
  return `${scope}${cid}::${uid}::${params.operation}::hash:${computeContentCacheHash(params.payload)}`;
}

export function buildContentCacheKey(params: {
  companyId?: string;
  operation: string;
  payload?: unknown;
  promptVersion?: string;
  cacheScope?: string;
}): string {
  const scope = params.cacheScope ? `${params.cacheScope}::` : '';
  const cid = params.companyId || 'local';
  const policy = getOperationRoutingPolicy(params.operation);
  const version = params.promptVersion || policy.promptVersion;
  return `${scope}${cid}::${params.operation}::v:${version}::content:${computeContentCacheHash(params.payload)}`;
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
  promptVersion?: string;
  cacheScope?: string;
  enableContentCache?: boolean;
  bypassCache?: boolean;
  req?: Request;
  shouldCache?: (result: T) => boolean;
  handler: () => Promise<T>;
}): Promise<{
  result: T;
  fromCache: boolean;
  cacheSource?: 'idempotency' | 'content';
  coalesced: boolean;
  recoveredFromDisconnect: boolean;
}> {
  pruneExpired();
  const policy = getOperationRoutingPolicy(params.operation);
  const hasPayload = params.payload !== undefined;
  const contentCacheEnabled =
    (params.enableContentCache ?? policy.cacheable) && hasPayload;

  const headerLookupKey = String(params.headerKey || '').trim()
    ? buildIdempotencyKey({
        companyId: params.companyId,
        userId: params.userId,
        operation: params.operation,
        headerKey: params.headerKey,
        payload: params.payload,
        cacheScope: params.cacheScope,
      })
    : null;

  const contentLookupKey = hasPayload
    ? buildContentCacheKey({
        companyId: params.companyId,
        operation: params.operation,
        payload: params.payload,
        promptVersion: params.promptVersion,
        cacheScope: params.cacheScope,
      })
    : null;

  const primaryKey =
    headerLookupKey ||
    contentLookupKey ||
    buildIdempotencyKey({
      companyId: params.companyId,
      userId: params.userId,
      operation: params.operation,
      payload: params.payload,
      cacheScope: params.cacheScope,
    });

  const now = Date.now();

  // 1. Exact idempotency header match (supports 499 disconnect recovery & retry safety)
  if (headerLookupKey) {
    const cachedHdr = completedMap.get(headerLookupKey);
    if (cachedHdr && cachedHdr.expiresAt > now) {
      recordIdempotencyCacheHit(params.companyId);
      return {
        result: cachedHdr.result as T,
        fromCache: true,
        cacheSource: 'idempotency',
        coalesced: false,
        recoveredFromDisconnect: cachedHdr.wasClientDisconnected,
      };
    }
  }

  // 2. Content-hash cache lookup (reuses verified outputs when inputs have not changed)
  if (contentCacheEnabled && !params.bypassCache && contentLookupKey) {
    const cachedContent = completedMap.get(contentLookupKey);
    if (cachedContent && cachedContent.expiresAt > now) {
      recordResponseCacheHit(params.companyId);
      return {
        result: cachedContent.result as T,
        fromCache: true,
        cacheSource: 'content',
        coalesced: false,
        recoveredFromDisconnect: cachedContent.wasClientDisconnected,
      };
    }
  }

  // 3. In-flight coalescing across BOTH exact idempotency key AND identical content-hash key
  const existingInFlight =
    (headerLookupKey ? inFlightMap.get(headerLookupKey) : undefined) ||
    (!params.bypassCache && contentLookupKey ? inFlightMap.get(contentLookupKey) : undefined) ||
    inFlightMap.get(primaryKey);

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

  const trackedKeys = Array.from(
    new Set(
      [
        primaryKey,
        headerLookupKey,
        !params.bypassCache ? contentLookupKey : null,
      ].filter((k): k is string => Boolean(k))
    )
  );

  const executionPromise = (async () => {
    try {
      const result = await params.handler();
      const finishedAt = Date.now();
      const ttl = params.ttlMs ?? policy.cacheTtlMs ?? DEFAULT_TTL_MS;
      const cacheable = params.shouldCache ? params.shouldCache(result) : true;
      if (cacheable) {
        if (clientDisconnected) {
          recordDisconnectRecovery499(params.companyId);
        }
        const entry: CachedCompletedEntry<T> = {
          result,
          completedAt: finishedAt,
          expiresAt: finishedAt + ttl,
          wasClientDisconnected: clientDisconnected,
        };
        if (headerLookupKey) {
          completedMap.set(headerLookupKey, entry);
        }
        if (contentCacheEnabled && contentLookupKey) {
          completedMap.set(contentLookupKey, entry);
        } else if (!headerLookupKey) {
          completedMap.set(primaryKey, entry);
        }
      }
      return result;
    } finally {
      for (const k of trackedKeys) {
        inFlightMap.delete(k);
      }
      if (params.req && typeof params.req.off === 'function') {
        params.req.off('aborted', onClose);
      }
    }
  })();

  for (const k of trackedKeys) {
    inFlightMap.set(k, executionPromise);
  }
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
