import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import type {
  CompanyMembership,
  CompanyRole,
  CompanyWorkspace,
  GovernanceRole,
  UserProfile,
} from '../types';
import {
  bootstrapSupabaseSession,
  clearCorruptSupabaseStorage,
  clearLocalSupabaseSession,
  getSupabaseClient,
  isInvalidRefreshTokenError,
  isSupabaseClientConfigured,
} from '../lib/supabaseClient';
import { parseApiJson, setApiAuthContext } from '../utils/apiClient';
import {
  applyBrandThemeToDocument,
  clampBackgroundOpacity,
  getStoredBackgroundSettings,
  getStoredSurfaceMode,
  saveStoredBackgroundSettings,
  saveStoredSurfaceMode,
  type BrandSurfaceMode,
  type WorkspaceBackgroundSettings,
} from '../utils/brandTheme';

const ACTIVE_COMPANY_STORAGE_KEY = 'estudy_active_company_id';
const LAST_AUTH_USER_KEY = 'estudy_last_auth_user_id';

function readJwtSub(token: string | null | undefined): string | null {
  if (!token) return null;
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const decoded = JSON.parse(atob(padded));
    return typeof decoded?.sub === 'string' && decoded.sub ? decoded.sub : null;
  } catch {
    return null;
  }
}

interface TenantContextValue {
  isClientSupabaseConfigured: boolean;
  isServerSupabaseConfigured: boolean | null;
  isInitializing: boolean;
  isTenantLoading: boolean;
  hasLoadedTenantContext: boolean;
  session: Session | null;
  accessToken: string | null;
  profile: UserProfile | null;
  memberships: CompanyMembership[];
  activeCompany: CompanyWorkspace | null;
  activeRole: CompanyRole | null;
  activeGovernanceRoles: GovernanceRole[];
  isPasswordRecoveryMode: boolean;
  isPasswordSetupMode: boolean;
  authError: string | null;
  workspaceNotice: string | null;
  setWorkspaceNotice: (msg: string | null) => void;
  surfaceMode: BrandSurfaceMode;
  setSurfaceMode: (mode: BrandSurfaceMode) => void;
  previewTheme: (primaryColour: string, secondaryColour: string, mode?: BrandSurfaceMode) => void;
  resetThemePreview: () => void;
  backgroundSettings: WorkspaceBackgroundSettings;
  savedBackgroundSettings: WorkspaceBackgroundSettings;
  setBackgroundSettings: (settings: WorkspaceBackgroundSettings) => void;
  previewBackground: (settings: WorkspaceBackgroundSettings) => void;
  resetBackgroundPreview: () => void;
  setActiveCompanyId: (companyId: string) => Promise<void>;
  refreshTenantContext: (overrideToken?: string, preferredCompanyId?: string) => Promise<void>;
  acceptPendingInvitations: (overrideToken?: string, inviteCode?: string) => Promise<number>;
  signInWithPassword: (
    email: string,
    password: string,
    options?: { skipRefresh?: boolean }
  ) => Promise<string>;
  sendPasswordResetEmail: (email: string) => Promise<void>;
  updatePassword: (newPassword: string) => Promise<void>;
  clearPasswordRecoveryMode: () => void;
  clearPasswordSetupMode: () => void;
  signOut: () => Promise<void>;
  updateLocalActiveCompany: (company: CompanyWorkspace) => void;
}

const TenantContext = createContext<TenantContextValue | undefined>(undefined);

export const TenantProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const isClientConfigured = isSupabaseClientConfigured();
  const [isServerConfigured, setIsServerConfigured] = useState<boolean | null>(null);
  const [isInitializing, setIsInitializing] = useState<boolean>(true);
  const [isTenantLoading, setIsTenantLoading] = useState<boolean>(false);
  const [hasLoadedTenantContext, setHasLoadedTenantContext] = useState<boolean>(false);
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [memberships, setMemberships] = useState<CompanyMembership[]>([]);
  const [activeCompany, setActiveCompany] = useState<CompanyWorkspace | null>(null);
  const [activeRole, setActiveRole] = useState<CompanyRole | null>(null);
  const [activeGovernanceRoles, setActiveGovernanceRoles] = useState<GovernanceRole[]>([]);
  const [isPasswordRecoveryMode, setIsPasswordRecoveryMode] = useState(false);
  const [isPasswordSetupMode, setIsPasswordSetupMode] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [workspaceNotice, setWorkspaceNotice] = useState<string | null>(null);
  const [surfaceMode, setSurfaceModeState] = useState<BrandSurfaceMode>(() =>
    getStoredSurfaceMode(null)
  );
  const [savedBackgroundSettings, setSavedBackgroundSettings] =
    useState<WorkspaceBackgroundSettings>(() => getStoredBackgroundSettings(null));
  const [previewBackgroundSettings, setPreviewBackgroundSettings] =
    useState<WorkspaceBackgroundSettings | null>(null);

  const tokenRef = useRef<string | null>(null);
  const companyIdRef = useRef<string | null>(null);
  const refreshSeqRef = useRef<number>(0);
  const inFlightRefreshRef = useRef<{ key: string; promise: Promise<void> } | null>(null);
  const manualSignOutRef = useRef<boolean>(false);
  const skipAutoRefreshForTokenRef = useRef<string | null>(null);

  // Sync synchronously during render so child effects (e.g. useV2Store) never observe stale headers
  tokenRef.current = session?.access_token || null;
  companyIdRef.current = activeCompany?.id || null;

  useEffect(() => {
    setApiAuthContext({
      getAccessToken: () => tokenRef.current,
      getCompanyId: () => companyIdRef.current,
    });
  }, []);

  // Load saved surface mode and background preference whenever activeCompany switches
  useEffect(() => {
    if (activeCompany?.id) {
      setSurfaceModeState(getStoredSurfaceMode(activeCompany.id));
      setSavedBackgroundSettings(getStoredBackgroundSettings(activeCompany.id));
      setPreviewBackgroundSettings(null);
    }
  }, [activeCompany?.id]);

  // Apply official eStudy identity on public auth/recovery/invite screens; apply company branding once inside a workspace
  useEffect(() => {
    if (!activeCompany || isPasswordRecoveryMode || isPasswordSetupMode) {
      applyBrandThemeToDocument('#052B66', '#45CC42', 'vibrant');
      return;
    }
    const primary = activeCompany.primaryColour || '#052B66';
    const secondary = activeCompany.secondaryColour || '#45CC42';
    applyBrandThemeToDocument(primary, secondary, surfaceMode);
  }, [activeCompany, isPasswordRecoveryMode, isPasswordSetupMode, surfaceMode]);

  const setSurfaceMode = useCallback(
    (mode: BrandSurfaceMode) => {
      setSurfaceModeState(mode);
      saveStoredSurfaceMode(activeCompany?.id, mode);
    },
    [activeCompany?.id]
  );

  const previewTheme = useCallback(
    (primaryColour: string, secondaryColour: string, mode?: BrandSurfaceMode) => {
      applyBrandThemeToDocument(primaryColour, secondaryColour, mode ?? surfaceMode);
    },
    [surfaceMode]
  );

  const resetThemePreview = useCallback(() => {
    if (!activeCompany || isPasswordRecoveryMode || isPasswordSetupMode) {
      applyBrandThemeToDocument('#052B66', '#45CC42', 'vibrant');
      return;
    }
    const primary = activeCompany.primaryColour || '#052B66';
    const secondary = activeCompany.secondaryColour || '#45CC42';
    applyBrandThemeToDocument(primary, secondary, surfaceMode);
  }, [activeCompany, isPasswordRecoveryMode, isPasswordSetupMode, surfaceMode]);

  const setBackgroundSettings = useCallback(
    (settings: WorkspaceBackgroundSettings) => {
      const normalized: WorkspaceBackgroundSettings = {
        imageId: settings.imageId,
        opacity: clampBackgroundOpacity(settings.opacity),
        autoRotate: settings.autoRotate !== false,
      };
      setSavedBackgroundSettings(normalized);
      setPreviewBackgroundSettings(null);
      saveStoredBackgroundSettings(activeCompany?.id, normalized);
    },
    [activeCompany?.id]
  );

  const previewBackground = useCallback((settings: WorkspaceBackgroundSettings) => {
    setPreviewBackgroundSettings({
      imageId: settings.imageId,
      opacity: clampBackgroundOpacity(settings.opacity),
      autoRotate: settings.autoRotate !== false,
    });
  }, []);

  const resetBackgroundPreview = useCallback(() => {
    setPreviewBackgroundSettings(null);
  }, []);

  // Query backend health once for server Supabase status
  useEffect(() => {
    fetch('/api/health')
      .then(r => parseApiJson<any>(r))
      .then(data => {
        if (typeof data?.supabaseConfigured === 'boolean') {
          setIsServerConfigured(data.supabaseConfigured);
        }
      })
      .catch(() => {});
  }, []);

  const clearActiveCompanyStorage = useCallback(() => {
    try {
      localStorage.removeItem(ACTIVE_COMPANY_STORAGE_KEY);
      localStorage.removeItem(LAST_AUTH_USER_KEY);
    } catch {
      /* ignore storage unavailable */
    }
  }, []);

  const resetUnauthenticatedState = useCallback(
    (message?: string | null) => {
      refreshSeqRef.current++;
      inFlightRefreshRef.current = null;
      skipAutoRefreshForTokenRef.current = null;
      tokenRef.current = null;
      companyIdRef.current = null;
      setIsTenantLoading(false);
      setHasLoadedTenantContext(false);
      setSession(null);
      setProfile(null);
      setMemberships([]);
      setActiveCompany(null);
      setActiveRole(null);
      setActiveGovernanceRoles([]);
      setIsPasswordRecoveryMode(false);
      setIsPasswordSetupMode(false);
      if (message !== undefined) {
        setAuthError(message);
      }
    },
    []
  );

  const refreshTenantContext = useCallback(
    async (overrideToken?: string, preferredCompanyId?: string) => {
      const token = overrideToken || tokenRef.current;
      if (!token) {
        resetUnauthenticatedState();
        return;
      }

      const tokenUserId = readJwtSub(token);
      let storedCompanyId: string | undefined;
      try {
        const lastUserId = localStorage.getItem(LAST_AUTH_USER_KEY);
        if (lastUserId && tokenUserId && lastUserId !== tokenUserId) {
          // Different user signed in on the same browser: never inherit the previous user's active company
          localStorage.removeItem(ACTIVE_COMPANY_STORAGE_KEY);
        } else {
          storedCompanyId = localStorage.getItem(ACTIVE_COMPANY_STORAGE_KEY) || undefined;
        }
      } catch {
        storedCompanyId = undefined;
      }

      const savedCompanyId =
        preferredCompanyId ||
        companyIdRef.current ||
        storedCompanyId;

      const dedupeKey = `${token}::${savedCompanyId || ''}`;
      if (inFlightRefreshRef.current && inFlightRefreshRef.current.key === dedupeKey) {
        return inFlightRefreshRef.current.promise;
      }

      const run = (async () => {
        const seq = ++refreshSeqRef.current;
        setIsTenantLoading(true);
        setAuthError(null);

        try {
          const headers: Record<string, string> = {
            Authorization: `Bearer ${token}`,
          };
          if (savedCompanyId) {
            headers['X-Company-Id'] = savedCompanyId;
          }

          let res = await fetch('/api/v2/tenant/me', { headers });
          if (seq !== refreshSeqRef.current) return;

          if (res.status === 403 && savedCompanyId) {
            // Stored company may belong to another previous user; clear and retry cleanly
            clearActiveCompanyStorage();
            res = await fetch('/api/v2/tenant/me', {
              headers: { Authorization: `Bearer ${token}` },
            });
            if (seq !== refreshSeqRef.current) return;
          }

          const data = await parseApiJson<any>(res);
          if (seq !== refreshSeqRef.current) return;

          if (res.status === 403 && data?.code === 'EMAIL_NOT_VERIFIED') {
            const msg =
              data.error ||
              'Please verify your email address via the confirmation link sent to your inbox before signing in.';
            setAuthError(msg);
            const err: any = new Error(msg);
            err.status = 403;
            err.code = 'EMAIL_NOT_VERIFIED';
            throw err;
          }
          if (!res.ok || !data.success) {
            const err: any = new Error(data.error || 'Failed to load tenant workspace profile.');
            err.status = res.status;
            err.code = data?.code;
            throw err;
          }

          const nextMemberships: CompanyMembership[] = Array.isArray(data.memberships)
            ? data.memberships
            : [];
          const nextCompany: CompanyWorkspace | null = data.activeCompany || null;
          const nextRole: CompanyRole | null = data.activeRole || null;
          const nextGovernanceRoles: GovernanceRole[] = Array.isArray(data.activeGovernanceRoles)
            ? data.activeGovernanceRoles
            : [];

          // Commit companyIdRef synchronously before React state update so children never see mismatched IDs
          tokenRef.current = token;
          companyIdRef.current = nextCompany?.id || null;

          setProfile(data.profile || null);
          setMemberships(nextMemberships);
          setActiveCompany(nextCompany);
          setActiveRole(nextRole);
          setActiveGovernanceRoles(nextGovernanceRoles);
          setHasLoadedTenantContext(true);

          try {
            const effectiveUserId = data.profile?.id || tokenUserId;
            if (effectiveUserId) {
              localStorage.setItem(LAST_AUTH_USER_KEY, String(effectiveUserId));
            }
            if (nextCompany?.id) {
              localStorage.setItem(ACTIVE_COMPANY_STORAGE_KEY, nextCompany.id);
            } else {
              localStorage.removeItem(ACTIVE_COMPANY_STORAGE_KEY);
            }
          } catch {
            /* ignore storage unavailable */
          }
        } finally {
          if (seq === refreshSeqRef.current) {
            setIsTenantLoading(false);
          }
        }
      })();

      inFlightRefreshRef.current = { key: dedupeKey, promise: run };
      try {
        await run;
      } finally {
        if (inFlightRefreshRef.current?.promise === run) {
          inFlightRefreshRef.current = null;
        }
      }
    },
    [clearActiveCompanyStorage, resetUnauthenticatedState]
  );

  const acceptPendingInvitations = useCallback(
    async (overrideToken?: string, inviteCode?: string): Promise<number> => {
      const token = overrideToken || tokenRef.current;
      if (!token) return 0;
      const trimmedCode = String(inviteCode || '').trim();
      const res = await fetch('/api/v2/tenant/invitations/accept', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        ...(trimmedCode ? { body: JSON.stringify({ inviteCode: trimmedCode }) } : {}),
      });
      const data = await parseApiJson<any>(res);
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Could not accept pending invitations.');
      }
      await refreshTenantContext(token, data.joinedCompanyId || undefined);
      return Number(data.activatedMembershipsCount || 0);
    },
    [refreshTenantContext]
  );

  // Initialize Supabase session once & listen for auth changes (including password recovery and team invitations)
  useEffect(() => {
    const client = getSupabaseClient();
    if (!client) {
      setIsInitializing(false);
      return;
    }

    if (typeof window !== 'undefined') {
      const urlSignal = `${window.location.hash}&${window.location.search}`;
      if (urlSignal.includes('type=recovery')) {
        setIsPasswordRecoveryMode(true);
      }
      if (urlSignal.includes('type=invite')) {
        setIsPasswordSetupMode(true);
      }
    }

    let mounted = true;
    let bootstrapDone = false;

    (async () => {
      try {
        const result = await bootstrapSupabaseSession({
          client,
          loadTenantContext: accessToken => refreshTenantContext(accessToken),
          clearActiveCompanyStorage,
        });
        if (!mounted) return;
        if (result.status === 'restored' && result.session) {
          setSession(result.session);
          tokenRef.current = result.session.access_token;
        } else if (result.status === 'cleared_invalid_session') {
          resetUnauthenticatedState(result.notice || 'Your session expired. Please sign in again.');
        } else if (result.status === 'transient_error') {
          setSession(result.session);
          tokenRef.current = result.session?.access_token || null;
          setAuthError((result.error as any)?.message || 'Could not restore authentication session.');
        } else {
          setSession(null);
          tokenRef.current = null;
        }
      } catch (err: any) {
        if (mounted) {
          setAuthError(err?.message || 'Could not restore authentication session.');
        }
      } finally {
        bootstrapDone = true;
        if (mounted) setIsInitializing(false);
      }
    })();

    const { data: subscription } = client.auth.onAuthStateChange((event, nextSession) => {
      if (!mounted) return;
      if (event === 'PASSWORD_RECOVERY') {
        setIsPasswordRecoveryMode(true);
      }
      if (
        event === 'SIGNED_IN' &&
        typeof window !== 'undefined' &&
        `${window.location.hash}&${window.location.search}`.includes('type=invite')
      ) {
        setIsPasswordSetupMode(true);
      }

      // Skip INITIAL_SESSION duplicate so getSession() handles initial hydration + error cleanup once
      if (event === 'INITIAL_SESSION') {
        return;
      }

      if (event === 'SIGNED_OUT' || !nextSession) {
        const wasSignedIn = Boolean(tokenRef.current);
        const wasManual = manualSignOutRef.current;
        manualSignOutRef.current = false;
        clearCorruptSupabaseStorage();
        if (wasSignedIn && !wasManual) {
          clearActiveCompanyStorage();
          resetUnauthenticatedState('Your session expired. Please sign in again.');
        } else {
          resetUnauthenticatedState();
        }
        return;
      }

      const nextToken = nextSession.access_token || null;
      const previousToken = tokenRef.current;
      const isBackgroundTokenRefresh =
        event === 'TOKEN_REFRESHED' && Boolean(companyIdRef.current) && Boolean(previousToken);
      if (nextToken && !isBackgroundTokenRefresh) {
        setIsTenantLoading(true);
        if (nextToken !== previousToken) {
          setHasLoadedTenantContext(false);
        }
      }
      setSession(nextSession);
      tokenRef.current = nextToken;

      if (nextToken) {
        if (isBackgroundTokenRefresh) {
          return;
        }
        if (skipAutoRefreshForTokenRef.current === nextToken) {
          skipAutoRefreshForTokenRef.current = null;
          return;
        }
        if (!bootstrapDone && nextToken === previousToken) {
          return;
        }
        void refreshTenantContext(nextToken, companyIdRef.current || undefined).catch(async err => {
          if (!mounted) return;
          if (err?.status === 401 || isInvalidRefreshTokenError(err)) {
            await clearLocalSupabaseSession(client);
            clearActiveCompanyStorage();
            if (mounted) {
              resetUnauthenticatedState('Your session expired or is no longer valid. Please sign in again.');
            }
            return;
          }
          setAuthError(err?.message || 'Unable to load workspace profile.');
        });
      }
    });

    return () => {
      mounted = false;
      subscription?.subscription.unsubscribe();
    };
  }, [clearActiveCompanyStorage, refreshTenantContext, resetUnauthenticatedState]);

  const setActiveCompanyId = useCallback(
    async (companyId: string) => {
      if (!tokenRef.current) return;
      await refreshTenantContext(tokenRef.current, companyId);
    },
    [refreshTenantContext]
  );

  const signInWithPassword = useCallback(
    async (
      email: string,
      password: string,
      options?: { skipRefresh?: boolean }
    ): Promise<string> => {
      const client = getSupabaseClient();
      if (!client) {
        throw new Error('Supabase client is not configured (missing VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY).');
      }
      setAuthError(null);
      const { data, error } = await client.auth.signInWithPassword({
        email: email.trim().toLowerCase(),
        password,
      });
      if (error || !data.session) {
        throw new Error(error?.message || 'Invalid email or password.');
      }
      if (options?.skipRefresh) {
        skipAutoRefreshForTokenRef.current = data.session.access_token;
      }
      setIsTenantLoading(true);
      setHasLoadedTenantContext(false);
      setSession(data.session);
      tokenRef.current = data.session.access_token;
      if (!options?.skipRefresh) {
        await refreshTenantContext(data.session.access_token);
      }
      return data.session.access_token;
    },
    [refreshTenantContext]
  );

  const sendPasswordResetEmail = useCallback(async (email: string) => {
    const client = getSupabaseClient();
    if (!client) {
      throw new Error('Supabase client is not configured.');
    }
    const redirectTo = typeof window !== 'undefined' ? window.location.origin : undefined;
    const { error } = await client.auth.resetPasswordForEmail(email.trim().toLowerCase(), {
      redirectTo,
    });
    if (error) {
      throw new Error(error.message);
    }
  }, []);

  const updatePassword = useCallback(
    async (newPassword: string) => {
      const client = getSupabaseClient();
      if (!client) {
        throw new Error('Supabase client is not configured.');
      }
      const { data, error } = await client.auth.updateUser({ password: newPassword });
      if (error) {
        throw new Error(error.message);
      }
      const wasInviteSetup = isPasswordSetupMode;
      setIsPasswordRecoveryMode(false);
      setIsPasswordSetupMode(false);
      if (
        typeof window !== 'undefined' &&
        (window.location.hash.includes('type=recovery') ||
          window.location.hash.includes('type=invite'))
      ) {
        window.history.replaceState(null, '', window.location.pathname);
      }
      const latestSession = await client.auth.getSession();
      const token = latestSession.data?.session?.access_token || tokenRef.current;
      if (token && (wasInviteSetup || data?.user)) {
        await acceptPendingInvitations(token).catch(async () => {
          await refreshTenantContext(token);
        });
      }
    },
    [acceptPendingInvitations, isPasswordSetupMode, refreshTenantContext]
  );

  const signOut = useCallback(async () => {
    manualSignOutRef.current = true;
    const client = getSupabaseClient();
    await clearLocalSupabaseSession(client);
    clearActiveCompanyStorage();
    resetUnauthenticatedState(null);
  }, [clearActiveCompanyStorage, resetUnauthenticatedState]);

  const updateLocalActiveCompany = useCallback((company: CompanyWorkspace) => {
    companyIdRef.current = company.id;
    setActiveCompany(company);
    setMemberships(prev =>
      prev.map(m => (m.companyId === company.id ? { ...m, company } : m))
    );
  }, []);

  return (
    <TenantContext.Provider
      value={{
        isClientSupabaseConfigured: isClientConfigured,
        isServerSupabaseConfigured: isServerConfigured,
        isInitializing,
        isTenantLoading,
        hasLoadedTenantContext,
        session,
        accessToken: session?.access_token || null,
        profile,
        memberships,
        activeCompany,
        activeRole,
        activeGovernanceRoles,
        isPasswordRecoveryMode,
        isPasswordSetupMode,
        authError,
        workspaceNotice,
        setWorkspaceNotice,
        surfaceMode,
        setSurfaceMode,
        previewTheme,
        resetThemePreview,
        backgroundSettings: previewBackgroundSettings || savedBackgroundSettings,
        savedBackgroundSettings,
        setBackgroundSettings,
        previewBackground,
        resetBackgroundPreview,
        setActiveCompanyId,
        refreshTenantContext,
        acceptPendingInvitations,
        signInWithPassword,
        sendPasswordResetEmail,
        updatePassword,
        clearPasswordRecoveryMode: () => setIsPasswordRecoveryMode(false),
        clearPasswordSetupMode: () => setIsPasswordSetupMode(false),
        signOut,
        updateLocalActiveCompany,
      }}
    >
      {children}
    </TenantContext.Provider>
  );
};

export function useTenant(): TenantContextValue {
  const ctx = useContext(TenantContext);
  if (!ctx) {
    throw new Error('useTenant must be used within TenantProvider');
  }
  return ctx;
}
