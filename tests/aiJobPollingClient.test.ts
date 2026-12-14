import { describe, expect, it } from 'vitest';
import { submitAiJobAndWait } from '../src/utils/apiClient.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('asynchronous AI job client', () => {
  it('reuses one secure idempotency key when the initial submission is retried after a network error', async () => {
    const submissionKeys: string[] = [];
    let submitAttempts = 0;
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/api/v2/ai/jobs')) {
        submitAttempts += 1;
        submissionKeys.push(new Headers(init?.headers).get('X-Idempotency-Key') || '');
        if (submitAttempts === 1) throw new TypeError('Network interrupted');
        return jsonResponse({
          success: true,
          status: 'completed',
          result: { summary: 'Complete.' },
        });
      }
      throw new Error('Polling should not be needed for a completed submission.');
    };

    const result = await submitAiJobAndWait<{ summary: string }>(
      { operation: 'brief.analyse', input: { brief: { title: 'Retry' } } },
      { fetchImpl }
    );

    expect(result.result.summary).toBe('Complete.');
    expect(submissionKeys).toHaveLength(2);
    expect(submissionKeys[0]).toMatch(/^ai-[0-9a-f-]{36}$/);
    expect(submissionKeys[1]).toBe(submissionKeys[0]);
  });

  it('generates a different key for each intentional submission', async () => {
    const submissionKeys: string[] = [];
    const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit) => {
      submissionKeys.push(new Headers(init?.headers).get('X-Idempotency-Key') || '');
      return jsonResponse({
        success: true,
        status: 'completed',
        result: { summary: 'Complete.' },
      });
    };
    const params = {
      operation: 'brief.analyse' as const,
      input: { brief: { title: 'Same content, new submission' } },
    };

    await submitAiJobAndWait(params, { fetchImpl });
    await submitAiJobAndWait(params, { fetchImpl });

    expect(submissionKeys[0]).toMatch(/^ai-[0-9a-f-]{36}$/);
    expect(submissionKeys[1]).toMatch(/^ai-[0-9a-f-]{36}$/);
    expect(submissionKeys[0]).not.toBe(submissionKeys[1]);
  });

  it('polls an already-completed idempotent job to retrieve its result', async () => {
    const fetchImpl = async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/v2/ai/jobs')) {
        return jsonResponse({ success: true, jobId: 'job-complete', status: 'completed' }, 202);
      }
      return jsonResponse({
        success: true,
        jobId: 'job-complete',
        status: 'completed',
        result: { summary: 'Previously completed.' },
      });
    };

    const result = await submitAiJobAndWait<{ summary: string }>(
      { operation: 'brief.analyse', input: { brief: { title: 'Retry completed job' } } },
      { fetchImpl, pollIntervalMs: 0, maxWaitMs: 1000 }
    );

    expect(result).toMatchObject({
      jobId: 'job-complete',
      result: { summary: 'Previously completed.' },
    });
  });

  it('reuses the idempotency key and returns a completed result after a transient polling interruption', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let pollAttempts = 0;
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith('/api/v2/ai/jobs')) {
        return jsonResponse({ success: true, jobId: 'job-1', status: 'queued' }, 202);
      }
      pollAttempts += 1;
      if (pollAttempts === 1) throw new TypeError('Network interrupted');
      return jsonResponse({
        success: true,
        jobId: 'job-1',
        status: 'completed',
        result: { summary: 'Complete.' },
      });
    };

    const result = await submitAiJobAndWait<{ summary: string }>(
      {
        operation: 'brief.analyse',
        input: { brief: { title: 'Test' } },
      },
      {
        fetchImpl,
        idempotencyKey: 'stable-key',
        pollIntervalMs: 0,
        maxWaitMs: 1000,
      }
    );

    expect(result).toMatchObject({ jobId: 'job-1', result: { summary: 'Complete.' } });
    expect(calls[0].init?.headers).toMatchObject({ 'X-Idempotency-Key': 'stable-key' });
    expect(calls.filter(call => call.url.endsWith('/api/v2/ai/jobs'))).toHaveLength(1);
    expect(pollAttempts).toBe(2);
  });

  it('surfaces terminal worker failures to the caller', async () => {
    const fetchImpl = async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/v2/ai/jobs')) {
        return jsonResponse({ success: true, jobId: 'job-2', status: 'queued' }, 202);
      }
      return jsonResponse({
        success: true,
        jobId: 'job-2',
        status: 'failed',
        error: 'Worker reached its retry limit.',
      });
    };

    await expect(
      submitAiJobAndWait(
        { operation: 'copilot.chat', input: { userMessage: 'Help' } },
        { fetchImpl, pollIntervalMs: 0, maxWaitMs: 1000 }
      )
    ).rejects.toThrow('Worker reached its retry limit.');
  });
});
