import type express from 'express';
import type {
  CompanyMembership,
  CompanyRole,
  CompanyWorkspace,
  GovernanceRole,
  UserProfile,
} from '../types.js';
import {
  getSupabaseAdminClient,
  isSupabaseServerConfigured,
  isValidUuid,
} from './supabaseAdmin.js';
import { normalizeGovernanceRoles } from '../utils/rbac.js';

let warnedMissingGovernanceRolesCol = false;

export function isMissingSchemaColumnError(
  error: { code?: string; message?: string; details?: string } | null | undefined,
  columnName: string
): boolean {
  if (!error) return false;
  const code = String(error.code || '').trim().toUpperCase();
  const text = `${error.message || ''} ${error.details || ''}`.toLowerCase();
  const col = columnName.toLowerCase();
  return (
    (code === '42703' || code === 'PGRST204' || text.includes('does not exist') || text.includes('schema cache')) &&
    text.includes(col)
  );
}

export interface VerifiedTenantContext {
  userId: string;
  email: string;
  fullName: string;
  companyId: string;
  role: CompanyRole;
  governanceRoles: GovernanceRole[];
  company: CompanyWorkspace;
  memberships: CompanyMembership[];
}

export interface VerifiedUserSession {
  userId: string;
  email: string;
  emailVerified?: boolean;
  profile: UserProfile;
  memberships: CompanyMembership[];
}

export interface TenantAuthVerifier {
  verifyAccessToken(token: string): Promise<VerifiedUserSession | null>;
}

export interface AuthenticatedRequest extends express.Request {
  tenantAuth?: VerifiedTenantContext;
  userSession?: VerifiedUserSession;
}

function mapCompanyRow(row: any): CompanyWorkspace {
  return {
    id: String(row.id),
    companyName: String(row.company_name || 'Company Workspace'),
    companySlug: String(row.company_slug || ''),
    logoUrl: row.logo_url ?? null,
    primaryColour: String(row.primary_colour || '#052B66'),
    secondaryColour: String(row.secondary_colour || '#45CC42'),
    subscriptionStatus: String(row.subscription_status || 'trialing'),
    createdAt: String(row.created_at || new Date().toISOString()),
    updatedAt: String(row.updated_at || new Date().toISOString()),
  };
}

export class AuthServiceUnavailableError extends Error {
  constructor(message = 'Authentication service temporarily unavailable. Please retry shortly.') {
    super(message);
    this.name = 'AuthServiceUnavailableError';
  }
}

export function isTransientAuthError(err: any): boolean {
  if (!err) return false;
  if (err instanceof AuthServiceUnavailableError) return true;
  const status = typeof err?.status === 'number' ? err.status : 0;
  if (status >= 500) return true;
  const code = String(err?.code || '').toUpperCase();
  if (['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) {
    return true;
  }
  const msg = `${err?.name || ''} ${err?.message || ''}`.toLowerCase();
  if (
    msg.includes('invalid jwt') ||
    msg.includes('jwt expired') ||
    msg.includes('bad_jwt') ||
    msg.includes('token is expired') ||
    msg.includes('invalid claim') ||
    msg.includes('session_not_found') ||
    msg.includes('user not found') ||
    msg.includes('authsessionmissingerror')
  ) {
    return false;
  }
  return (
    msg.includes('supabase_not_configured') ||
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('econnreset') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('service unavailable') ||
    msg.includes('temporarily unavailable') ||
    msg.includes('bad gateway') ||
    msg.includes('gateway timeout') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504') ||
    msg.includes('socket hang up')
  );
}

class SupabaseTenantVerifier implements TenantAuthVerifier {
  async verifyAccessToken(token: string): Promise<VerifiedUserSession | null> {
    if (!isSupabaseServerConfigured()) {
      throw new AuthServiceUnavailableError(
        'Multi-tenant Supabase authentication is not configured on this server (missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY).'
      );
    }
    const admin = getSupabaseAdminClient();
    let userResult: any;
    let userError: any;
    try {
      const response = await admin.auth.getUser(token);
      userResult = response.data;
      userError = response.error;
    } catch (err: any) {
      if (isTransientAuthError(err)) {
        throw new AuthServiceUnavailableError(
          'Unable to reach authentication service. Please retry shortly.'
        );
      }
      return null;
    }

    if (userError) {
      if (isTransientAuthError(userError)) {
        throw new AuthServiceUnavailableError(
          'Authentication service returned a temporary error. Please retry shortly.'
        );
      }
      return null;
    }

    if (!userResult?.user) {
      return null;
    }

    const authUser = userResult.user;
    const email = String(authUser.email || '').trim().toLowerCase();
    const emailVerified = Boolean(authUser.email_confirmed_at);
    const metaName = String((authUser.user_metadata as any)?.full_name || '').trim();

    if (!emailVerified) {
      return {
        userId: authUser.id,
        email,
        emailVerified: false,
        profile: {
          id: authUser.id,
          fullName: metaName,
          email,
        },
        memberships: [],
      };
    }

    // Load profile and active/invited memberships in parallel to halve Supabase auth latency on AI routes
    const [profileLookup, membershipLookupInitial] = await Promise.all([
      admin
        .from('user_profiles')
        .select('id, full_name, email, created_at, updated_at')
        .eq('id', authUser.id)
        .maybeSingle(),
      admin
        .from('company_memberships')
        .select(
          'id, company_id, user_id, role, governance_roles, membership_status, created_at, companies ( id, company_name, company_slug, logo_url, primary_colour, secondary_colour, subscription_status, created_at, updated_at )'
        )
        .eq('user_id', authUser.id)
        .in('membership_status', ['active', 'invited'])
        .order('created_at', { ascending: true }),
    ]);

    const { data: profileRow, error: profileErr } = profileLookup;
    if (profileErr) {
      throw new AuthServiceUnavailableError(
        `Unable to load user profile from database: ${profileErr.message}`
      );
    }

    let profile: UserProfile;
    if (!profileRow) {
      const { error: upsertErr } = await admin.from('user_profiles').upsert({
        id: authUser.id,
        email,
        full_name: metaName,
      });
      if (upsertErr) {
        throw new AuthServiceUnavailableError(
          `Unable to initialise user profile in database: ${upsertErr.message}`
        );
      }
      profile = {
        id: authUser.id,
        fullName: metaName,
        email,
      };
    } else {
      profile = {
        id: String(profileRow.id),
        fullName: String(profileRow.full_name || metaName),
        email: String(profileRow.email || email),
        createdAt: profileRow.created_at,
        updatedAt: profileRow.updated_at,
      };
    }

    let { data: membershipRows, error: memError } = membershipLookupInitial;

    if (memError && isMissingSchemaColumnError(memError, 'governance_roles')) {
      if (!warnedMissingGovernanceRolesCol) {
        warnedMissingGovernanceRolesCol = true;
        console.warn(
          'Supabase migration 005_governance_hardening.sql not yet applied (missing company_memberships.governance_roles); defaulting governanceRoles to [].'
        );
      }
      const fallbackRes = await admin
        .from('company_memberships')
        .select(
          'id, company_id, user_id, role, membership_status, created_at, companies ( id, company_name, company_slug, logo_url, primary_colour, secondary_colour, subscription_status, created_at, updated_at )'
        )
        .eq('user_id', authUser.id)
        .in('membership_status', ['active', 'invited'])
        .order('created_at', { ascending: true });
      membershipRows = fallbackRes.data as typeof membershipRows;
      memError = fallbackRes.error;
    }

    // Only write to activate invited memberships when an invited row is actually present
    if (!memError && email && Array.isArray(membershipRows) && membershipRows.some((r: any) => r.membership_status === 'invited')) {
      await admin
        .from('company_memberships')
        .update({ membership_status: 'active' })
        .eq('user_id', authUser.id)
        .eq('membership_status', 'invited');
      membershipRows = membershipRows.map((r: any) =>
        r.membership_status === 'invited' ? { ...r, membership_status: 'active' } : r
      ) as typeof membershipRows;
    }

    if (memError) {
      throw new AuthServiceUnavailableError(
        `Membership verification unavailable: ${memError.message}`
      );
    }

    const memberships: CompanyMembership[] = (membershipRows || []).map((row: any) => ({
      id: String(row.id),
      companyId: String(row.company_id),
      userId: String(row.user_id),
      role: row.role as CompanyRole,
      governanceRoles: normalizeGovernanceRoles(row.governance_roles),
      membershipStatus: row.membership_status,
      createdAt: String(row.created_at),
      company: row.companies ? mapCompanyRow(row.companies) : undefined,
    }));

    return {
      userId: authUser.id,
      email: profile.email,
      emailVerified: true,
      profile,
      memberships,
    };
  }
}

export const defaultTenantAuthVerifier = new SupabaseTenantVerifier();

export function extractBearerToken(req: express.Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

export function resolveRequestedCompanyId(req: express.Request): string | null {
  const headerVal = req.headers['x-company-id'];
  const raw = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (typeof raw === 'string' && raw.trim()) {
    return raw.trim();
  }
  return null;
}

/**
 * Verifies the user's Supabase JWT ONLY (does not require an active company yet).
 * Used for `/api/v2/tenant/me` and onboarding when creating a company workspace.
 */
export function createUserSessionMiddleware(verifier: TenantAuthVerifier = defaultTenantAuthVerifier) {
  return async (req: AuthenticatedRequest, res: express.Response, next: express.NextFunction) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required. Sign in to continue.',
        });
      }
      const session = await verifier.verifyAccessToken(token);
      if (!session) {
        return res.status(401).json({
          success: false,
          error: 'Invalid or expired authentication session. Please sign in again.',
        });
      }
      if (session.emailVerified === false) {
        return res.status(403).json({
          success: false,
          code: 'EMAIL_NOT_VERIFIED',
          error: 'Please verify your email address before accessing your account or workspace.',
        });
      }
      req.userSession = session;
      return next();
    } catch (err: any) {
      if (isTransientAuthError(err)) {
        console.error('Auth service unavailable during session check:', String(err?.message || 'unknown_error').slice(0, 200));
        return res.status(503).json({
          success: false,
          code: 'AUTH_SERVICE_UNAVAILABLE',
          error:
            err instanceof AuthServiceUnavailableError
              ? err.message
              : 'Authentication service temporarily unavailable. Please retry shortly.',
        });
      }
      console.error('Auth session verification failed:', String(err?.message || 'unknown_error').slice(0, 200));
      return res.status(401).json({
        success: false,
        error: 'Unable to verify authentication session.',
      });
    }
  };
}

/**
 * Strictly validates BOTH a verified Supabase JWT AND an active company membership.
 * Never trusts client-supplied company_id without checking membership in database.
 */
export function createTenantAuthMiddleware(verifier: TenantAuthVerifier = defaultTenantAuthVerifier) {
  return async (req: AuthenticatedRequest, res: express.Response, next: express.NextFunction) => {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required. Provide a valid Bearer session token.',
        });
      }

      const session = await verifier.verifyAccessToken(token);
      if (!session) {
        return res.status(401).json({
          success: false,
          error: 'Invalid or expired authentication session.',
        });
      }
      if (session.emailVerified === false) {
        return res.status(403).json({
          success: false,
          code: 'EMAIL_NOT_VERIFIED',
          error: 'Please verify your email address before accessing protected workspace endpoints.',
        });
      }

      req.userSession = session;
      const requestedCompanyId = resolveRequestedCompanyId(req);

      if (session.memberships.length === 0) {
        return res.status(403).json({
          success: false,
          error: 'No active company membership found for your account.',
        });
      }

      let activeMembership: CompanyMembership | undefined;
      if (requestedCompanyId) {
        if (!isValidUuid(requestedCompanyId)) {
          return res.status(400).json({
            success: false,
            error: 'Invalid X-Company-Id header format.',
          });
        }
        activeMembership = session.memberships.find(m => m.companyId === requestedCompanyId);
        if (!activeMembership) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: you do not hold an active membership for the requested company workspace.',
          });
        }
      } else if (session.memberships.length === 1) {
        activeMembership = session.memberships[0];
      } else {
        return res.status(400).json({
          success: false,
          error: 'Multiple company workspaces found. Select an active company (X-Company-Id required).',
        });
      }

      // Also guard against body.companyId or query.companyId tampering if caller sends conflicting ID
      const bodyCompanyId =
        typeof req.body?.companyId === 'string' && req.body.companyId.trim()
          ? req.body.companyId.trim()
          : null;
      if (bodyCompanyId && bodyCompanyId !== activeMembership.companyId) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: payload companyId does not match verified active company workspace.',
        });
      }

      const fallbackCompany: CompanyWorkspace = activeMembership.company || {
        id: activeMembership.companyId,
        companyName: 'Company Workspace',
        companySlug: 'workspace',
        logoUrl: null,
        primaryColour: '#052B66',
        secondaryColour: '#45CC42',
        subscriptionStatus: 'trialing',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      req.tenantAuth = {
        userId: session.userId,
        email: session.email,
        fullName: session.profile.fullName || session.email,
        companyId: activeMembership.companyId,
        role: activeMembership.role,
        governanceRoles: normalizeGovernanceRoles(activeMembership.governanceRoles),
        company: fallbackCompany,
        memberships: session.memberships,
      };

      return next();
    } catch (err: any) {
      if (isTransientAuthError(err)) {
        console.error('Auth service unavailable during tenant check:', String(err?.message || 'unknown_error').slice(0, 200));
        return res.status(503).json({
          success: false,
          code: 'AUTH_SERVICE_UNAVAILABLE',
          error:
            err instanceof AuthServiceUnavailableError
              ? err.message
              : 'Authentication service temporarily unavailable. Please retry shortly.',
        });
      }
      return res.status(401).json({
        success: false,
        error: 'Authentication verification failed.',
      });
    }
  };
}

export function requireCompanyRole(allowedRoles: CompanyRole[]) {
  return (req: AuthenticatedRequest, res: express.Response, next: express.NextFunction) => {
    if (!req.tenantAuth) {
      return res.status(401).json({ success: false, error: 'Authentication required.' });
    }
    if (!allowedRoles.includes(req.tenantAuth.role)) {
      return res.status(403).json({
        success: false,
        error: `Forbidden: requires one of roles [${allowedRoles.join(', ')}].`,
      });
    }
    return next();
  };
}
