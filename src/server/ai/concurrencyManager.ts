import crypto from 'node:crypto';
import type { AiConcurrencySnapshot } from '../../types.js';
import {
  recordAiDiagnosticEvent,
  recordStaleLockRecovery,
} from './usageTelemetry.js';

export interface ActiveAiSlotLease {
  requestId: string;
  userId: string;
  companyId: string;
  userKey: string;
  companyKey: string;
  endpoint: string;
  operation: string;
  acquiredAt: number;
  expiresAt: number;
}

interface ActiveQaLockLease {
  qaKey: string;
  requestId: string;
  companyId: string;
  userId: string;
  courseId: string;
  endpoint: string;
  operation: string;
  acquiredAt: number;
  expiresAt: number;
}

export interface AcquireSlotResult {
  allowed: boolean;
  requestId: string;
  scope?: 'user' | 'company';
  limit?: number;
  userActiveCount: number;
  companyActiveCount: number;
  staleLocksRecovered: number;
  release?: (reason: 'handler_finally' | 'response_finish' | 'client_close' | 'route_error' | 'qa_duplicate_reject' | 'timeout') => void;
}

export interface AcquireQaLockResult {
  allowed: boolean;
  existingRequestId?: string;
  staleLocksRecovered: number;
  release?: (reason: 'handler_finally' | 'response_finish' | 'client_close' | 'timeout') => void;
}

export interface AiConcurrencyManagerOptions {
  maxPerUser?: number;
  maxPerCompany?: number;
  /** Lease TTL in ms after which orphaned locks (e.g. serverless freeze/kill) auto-expire. Default: 65s. */
  leaseMs?: number;
  /** Optional clock override for deterministic unit testing */
  now?: () => number;
}

export function generateAiRequestId(): string {
  return `ai-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

export class AiConcurrencyManager {
  public readonly maxPerUser: number;
  public readonly maxPerCompany: number;
  public readonly leaseMs: number;
  private readonly now: () => number;
  private readonly activeSlots = new Map<string, ActiveAiSlotLease>();
  private readonly qaLocks = new Map<string, ActiveQaLockLease>();
  private totalStaleLocksRecovered = 0;

  constructor(options?: AiConcurrencyManagerOptions) {
    const envUser = Number(process.env.MAX_CONCURRENT_AI_PER_USER);
    const envCompany = Number(process.env.MAX_CONCURRENT_AI_PER_COMPANY);
    const envLease = Number(process.env.AI_CONCURRENCY_LEASE_MS);

    this.maxPerUser =
      options?.maxPerUser ||
      Math.min(10, Math.max(1, Number.isFinite(envUser) && envUser > 0 ? Math.round(envUser) : 2));
    this.maxPerCompany =
      options?.maxPerCompany ||
      Math.min(
        25,
        Math.max(
          this.maxPerUser,
          Number.isFinite(envCompany) && envCompany > 0 ? Math.round(envCompany) : 5
        )
      );
    this.leaseMs =
      typeof options?.leaseMs === 'number' && options.leaseMs > 0
        ? options.leaseMs
        : Number.isFinite(envLease) && envLease >= 5_000
        ? Math.min(Math.round(envLease), 180_000)
        : 65_000;
    this.now = options?.now || (() => Date.now());
  }

  public pruneExpiredLeases(): number {
    const current = this.now();
    let recovered = 0;

    for (const [reqId, slot] of this.activeSlots.entries()) {
      if (current >= slot.expiresAt) {
        this.activeSlots.delete(reqId);
        recovered += 1;
        this.totalStaleLocksRecovered += 1;
        recordStaleLockRecovery(slot.companyId);
        recordAiDiagnosticEvent({
          requestId: slot.requestId,
          companyId: slot.companyId,
          userId: slot.userId,
          event: 'lock_lease_expired',
          endpoint: slot.endpoint,
          operation: slot.operation,
          startedAt: new Date(slot.acquiredAt).toISOString(),
          completedAt: new Date(current).toISOString(),
          durationMs: Math.max(0, current - slot.acquiredAt),
          userActiveCount: this.countForUser(slot.userKey),
          companyActiveCount: this.countForCompany(slot.companyKey),
          reason: `Lease expired after ${this.leaseMs}ms without clean completion`,
        });
      }
    }

    for (const [qaKey, lock] of this.qaLocks.entries()) {
      if (current >= lock.expiresAt) {
        this.qaLocks.delete(qaKey);
        recovered += 1;
        this.totalStaleLocksRecovered += 1;
        recordStaleLockRecovery(lock.companyId);
        recordAiDiagnosticEvent({
          requestId: lock.requestId,
          companyId: lock.companyId,
          userId: lock.userId,
          event: 'lock_lease_expired',
          endpoint: lock.endpoint,
          operation: lock.operation,
          startedAt: new Date(lock.acquiredAt).toISOString(),
          completedAt: new Date(current).toISOString(),
          durationMs: Math.max(0, current - lock.acquiredAt),
          reason: `QA duplicate lock expired after ${this.leaseMs}ms`,
        });
      }
    }

    return recovered;
  }

  private countForUser(userKey: string): number {
    let count = 0;
    for (const slot of this.activeSlots.values()) {
      if (slot.userKey === userKey) count += 1;
    }
    return count;
  }

  private countForCompany(companyKey: string): number {
    let count = 0;
    for (const slot of this.activeSlots.values()) {
      if (slot.companyKey === companyKey) count += 1;
    }
    return count;
  }

  public hasActiveQaLock(qaKey: string): boolean {
    this.pruneExpiredLeases();
    return this.qaLocks.has(qaKey);
  }

  public acquireQaLock(params: {
    qaKey: string;
    requestId: string;
    companyId: string;
    userId: string;
    courseId: string;
    endpoint?: string;
    operation?: string;
    leaseMs?: number;
  }): AcquireQaLockResult {
    const endpoint = params.endpoint || '/v2/qa/evaluate';
    const operation = params.operation || 'qa.evaluate';
    const staleLocksRecovered = this.pruneExpiredLeases();
    const existing = this.qaLocks.get(params.qaKey);
    if (existing) {
      recordAiDiagnosticEvent({
        requestId: params.requestId,
        companyId: params.companyId,
        userId: params.userId,
        event: 'duplicate_detected',
        endpoint,
        operation,
        userActiveCount: this.countForUser(`${params.companyId}:${params.userId}`),
        companyActiveCount: this.countForCompany(params.companyId),
        reason: `Duplicate ${operation} request rejected while ${existing.requestId} is active`,
      });
      return {
        allowed: false,
        existingRequestId: existing.requestId,
        staleLocksRecovered,
      };
    }

    const acquiredAt = this.now();
    const ttl = typeof params.leaseMs === 'number' && params.leaseMs > 0 ? params.leaseMs : this.leaseMs;
    this.qaLocks.set(params.qaKey, {
      qaKey: params.qaKey,
      requestId: params.requestId,
      companyId: params.companyId,
      userId: params.userId,
      courseId: params.courseId,
      endpoint,
      operation,
      acquiredAt,
      expiresAt: acquiredAt + ttl,
    });

    let released = false;
    const release = (
      _reason: 'handler_finally' | 'response_finish' | 'client_close' | 'timeout'
    ) => {
      if (released) return;
      released = true;
      const current = this.qaLocks.get(params.qaKey);
      if (current && current.requestId === params.requestId) {
        this.qaLocks.delete(params.qaKey);
      }
    };

    return {
      allowed: true,
      staleLocksRecovered,
      release,
    };
  }

  public acquireSlot(params: {
    requestId?: string;
    companyId: string;
    userId: string;
    endpoint: string;
    operation: string;
    leaseMs?: number;
  }): AcquireSlotResult {
    const staleLocksRecovered = this.pruneExpiredLeases();
    const requestId = params.requestId || generateAiRequestId();
    const userKey = `${params.companyId}:${params.userId}`;
    const companyKey = params.companyId;
    const currentUser = this.countForUser(userKey);
    const currentCompany = this.countForCompany(companyKey);

    if (currentUser >= this.maxPerUser) {
      recordAiDiagnosticEvent({
        requestId,
        companyId: params.companyId,
        userId: params.userId,
        event: 'lock_rejected',
        endpoint: params.endpoint,
        operation: params.operation,
        userActiveCount: currentUser,
        companyActiveCount: currentCompany,
        code: 'AI_CONCURRENCY_LIMIT',
        reason: `User concurrency limit reached (${currentUser}/${this.maxPerUser})`,
      });
      return {
        allowed: false,
        requestId,
        scope: 'user',
        limit: this.maxPerUser,
        userActiveCount: currentUser,
        companyActiveCount: currentCompany,
        staleLocksRecovered,
      };
    }

    if (currentCompany >= this.maxPerCompany) {
      recordAiDiagnosticEvent({
        requestId,
        companyId: params.companyId,
        userId: params.userId,
        event: 'lock_rejected',
        endpoint: params.endpoint,
        operation: params.operation,
        userActiveCount: currentUser,
        companyActiveCount: currentCompany,
        code: 'AI_CONCURRENCY_LIMIT',
        reason: `Company concurrency limit reached (${currentCompany}/${this.maxPerCompany})`,
      });
      return {
        allowed: false,
        requestId,
        scope: 'company',
        limit: this.maxPerCompany,
        userActiveCount: currentUser,
        companyActiveCount: currentCompany,
        staleLocksRecovered,
      };
    }

    const acquiredAt = this.now();
    const ttl = typeof params.leaseMs === 'number' && params.leaseMs > 0 ? params.leaseMs : this.leaseMs;
    const lease: ActiveAiSlotLease = {
      requestId,
      userId: params.userId,
      companyId: params.companyId,
      userKey,
      companyKey,
      endpoint: params.endpoint,
      operation: params.operation,
      acquiredAt,
      expiresAt: acquiredAt + ttl,
    };
    this.activeSlots.set(requestId, lease);

    const newUserCount = currentUser + 1;
    const newCompanyCount = currentCompany + 1;

    recordAiDiagnosticEvent({
      requestId,
      companyId: params.companyId,
      userId: params.userId,
      event: 'lock_acquired',
      endpoint: params.endpoint,
      operation: params.operation,
      startedAt: new Date(acquiredAt).toISOString(),
      userActiveCount: newUserCount,
      companyActiveCount: newCompanyCount,
    });

    let released = false;
    const release = (
      reason:
        | 'handler_finally'
        | 'response_finish'
        | 'client_close'
        | 'route_error'
        | 'qa_duplicate_reject'
        | 'timeout'
    ) => {
      if (released) return;
      released = true;
      const existed = this.activeSlots.delete(requestId);
      if (!existed) return;
      const completedAt = this.now();
      recordAiDiagnosticEvent({
        requestId,
        companyId: params.companyId,
        userId: params.userId,
        event: 'lock_released',
        endpoint: params.endpoint,
        operation: params.operation,
        startedAt: new Date(acquiredAt).toISOString(),
        completedAt: new Date(completedAt).toISOString(),
        durationMs: Math.max(0, completedAt - acquiredAt),
        userActiveCount: this.countForUser(userKey),
        companyActiveCount: this.countForCompany(companyKey),
        reason,
      });
    };

    return {
      allowed: true,
      requestId,
      userActiveCount: newUserCount,
      companyActiveCount: newCompanyCount,
      staleLocksRecovered,
      release,
    };
  }

  public getSnapshot(companyId?: string, userId?: string): AiConcurrencySnapshot {
    this.pruneExpiredLeases();
    const companyKey = companyId || '';
    const userKey = companyId && userId ? `${companyId}:${userId}` : '';
    const activeRequests: AiConcurrencySnapshot['activeRequests'] = [];

    for (const slot of this.activeSlots.values()) {
      if (companyKey && slot.companyKey !== companyKey) continue;
      activeRequests.push({
        requestId: slot.requestId,
        endpoint: slot.endpoint,
        operation: slot.operation,
        startedAt: new Date(slot.acquiredAt).toISOString(),
        ageMs: Math.max(0, this.now() - slot.acquiredAt),
      });
    }

    return {
      maxPerUser: this.maxPerUser,
      maxPerCompany: this.maxPerCompany,
      leaseMs: this.leaseMs,
      userActive: userKey ? this.countForUser(userKey) : 0,
      companyActive: companyKey ? this.countForCompany(companyKey) : this.activeSlots.size,
      qaLocksActive: companyKey
        ? Array.from(this.qaLocks.values()).filter(l => l.companyId === companyKey).length
        : this.qaLocks.size,
      staleLocksRecoveredTotal: this.totalStaleLocksRecovered,
      activeRequests,
    };
  }

  public clearForTest(): void {
    this.activeSlots.clear();
    this.qaLocks.clear();
    this.totalStaleLocksRecovered = 0;
  }
}
