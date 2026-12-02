import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';

const PLACEHOLDER_CLIENT_VALUES = new Set([
  '',
  'https://YOUR_PROJECT_REF.supabase.co',
  'YOUR_SUPABASE_ANON_KEY',
]);

export function resolveSupabaseClientEnv(): {
  url: string;
  anonKey: string;
  configured: boolean;
} {
  const url = String(import.meta.env.VITE_SUPABASE_URL || '').trim();
  const anonKey = String(import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();

  const configured =
    url.startsWith('https://') &&
    !PLACEHOLDER_CLIENT_VALUES.has(url) &&
    !url.includes('YOUR_PROJECT_REF') &&
    anonKey.length > 20 &&
    !PLACEHOLDER_CLIENT_VALUES.has(anonKey) &&
    !anonKey.includes('YOUR_SUPABASE');

  return { url, anonKey, configured };
}

export function isSupabaseClientConfigured(): boolean {
  return resolveSupabaseClientEnv().configured;
}

export interface StorageLike {
  length: number;
  key(index: number): string | null;
  removeItem(key: string): void;
}

export interface SupabaseAuthLike {
  auth: {
    getSession: () => Promise<{ data: { session: Session | null }; error: any }>;
    signOut: (options?: { scope?: 'global' | 'local' | 'others' }) => Promise<{ error: any }>;
  };
}

export function isInvalidRefreshTokenError(error: unknown): boolean {
  if (!error) return false;
  const errObj = error as { message?: unknown; error_description?: unknown; code?: unknown; status?: unknown };
  const text = `${String(errObj?.message || '')} ${String(errObj?.error_description || '')} ${String(errObj?.code || '')} ${String(error)}`.toLowerCase();
  return (
    text.includes('invalid refresh token') ||
    text.includes('refresh token not found') ||
    text.includes('refresh_token_not_found') ||
    text.includes('already used') ||
    text.includes('invalid_grant') ||
    text.includes('session_not_found') ||
    text.includes('session from session_id claim in jwt does not exist')
  );
}

export function clearCorruptSupabaseStorage(storage?: StorageLike | null): string[] {
  const targetStorage =
    storage ?? (typeof window !== 'undefined' && window.localStorage ? window.localStorage : null);
  if (!targetStorage) return [];
  const removed: string[] = [];
  try {
    const keysToDelete: string[] = [];
    for (let i = 0; i < targetStorage.length; i++) {
      const k = targetStorage.key(i);
      if (k && /^(?:sb-[^-]+-auth-token.*|supabase\.auth\.token)$/i.test(k)) {
        keysToDelete.push(k);
      }
    }
    for (const key of keysToDelete) {
      targetStorage.removeItem(key);
      removed.push(key);
    }
  } catch {
    /* ignore storage unavailability */
  }
  return removed;
}

export async function clearLocalSupabaseSession(
  client?: SupabaseAuthLike | null,
  storage?: StorageLike | null
): Promise<void> {
  if (client?.auth?.signOut) {
    try {
      await client.auth.signOut({ scope: 'local' });
    } catch {
      /* ignore signOut errors during corrupt token cleanup */
    }
  }
  clearCorruptSupabaseStorage(storage);
}

export interface BootstrapSessionResult {
  status: 'restored' | 'signed_out' | 'cleared_invalid_session' | 'transient_error';
  session: Session | null;
  notice?: string;
  error?: unknown;
}

export async function bootstrapSupabaseSession(params: {
  client: SupabaseAuthLike;
  loadTenantContext: (accessToken: string) => Promise<void>;
  storage?: StorageLike | null;
  clearActiveCompanyStorage?: () => void;
}): Promise<BootstrapSessionResult> {
  const { client, loadTenantContext, storage, clearActiveCompanyStorage } = params;
  let sessionResult: { data: { session: Session | null }; error: any };
  try {
    sessionResult = await client.auth.getSession();
  } catch (err) {
    if (isInvalidRefreshTokenError(err)) {
      await clearLocalSupabaseSession(client, storage);
      clearActiveCompanyStorage?.();
      return {
        status: 'cleared_invalid_session',
        session: null,
        notice: 'Your session expired. Please sign in again.',
      };
    }
    return {
      status: 'transient_error',
      session: null,
      error: err,
    };
  }

  const { data, error } = sessionResult;
  if (error) {
    if (isInvalidRefreshTokenError(error)) {
      await clearLocalSupabaseSession(client, storage);
      clearActiveCompanyStorage?.();
      return {
        status: 'cleared_invalid_session',
        session: null,
        notice: 'Your session expired. Please sign in again.',
      };
    }
    if (!data?.session) {
      return {
        status: 'transient_error',
        session: null,
        error,
      };
    }
  }

  const currentSession = data?.session || null;
  if (!currentSession?.access_token) {
    return { status: 'signed_out', session: null };
  }

  try {
    await loadTenantContext(currentSession.access_token);
    return { status: 'restored', session: currentSession };
  } catch (err: any) {
    const status = typeof err?.status === 'number' ? err.status : 0;
    if (status === 401 || isInvalidRefreshTokenError(err)) {
      await clearLocalSupabaseSession(client, storage);
      clearActiveCompanyStorage?.();
      return {
        status: 'cleared_invalid_session',
        session: null,
        notice: 'Your session expired or is no longer valid. Please sign in again.',
      };
    }
    return {
      status: 'transient_error',
      session: currentSession,
      error: err,
    };
  }
}

let cachedBrowserClient: SupabaseClient | null = null;

export function getSupabaseClient(): SupabaseClient | null {
  const env = resolveSupabaseClientEnv();
  if (!env.configured) return null;
  if (!cachedBrowserClient) {
    cachedBrowserClient = createClient(env.url, env.anonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    });
  }
  return cachedBrowserClient;
}
