import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Building2,
  CheckCircle2,
  Copy,
  Image as ImageIcon,
  KeyRound,
  Link2,
  Loader2,
  Minus,
  Palette,
  Plus,
  RotateCcw,
  Save,
  Sparkles,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type {
  AiUsageStatsReport,
  AiUsageSummary,
  CompanyMembership,
  CompanyRole,
  GovernanceRole,
  MembershipStatus,
} from '../types';
import { GOVERNANCE_ROLE_LABELS, VALID_GOVERNANCE_ROLES } from '../utils/rbac';
import { useTenant } from '../context/TenantContext';
import { apiFetch, fetchAiUsageStats, parseApiJson } from '../utils/apiClient';
import {
  BRAND_THEME_PRESETS,
  clampBackgroundOpacity,
  computeBrandThemeTokens,
  DEFAULT_BACKGROUND_OPACITY,
  getBackgroundAssetSrc,
  WORKSPACE_BACKGROUND_ASSETS,
  type BackgroundAssetId,
  type BrandSurfaceMode,
  type WorkspaceBackgroundSettings,
} from '../utils/brandTheme';
import {
  removeCompanyLogoOnServer,
  uploadCompanyLogoToServer,
  type ValidatedLogoFile,
} from '../utils/logoUpload';
import { CompanyLogoUploadSection } from './CompanyLogoUploadSection';

interface CompanySettingsModalProps {
  isOpen: boolean;
  initialTab?: TabKey;
  onClose: () => void;
}

type TabKey = 'branding' | 'team' | 'usage';

export const CompanySettingsModal: React.FC<CompanySettingsModalProps> = ({
  isOpen,
  initialTab,
  onClose,
}) => {
  const {
    activeCompany,
    activeRole,
    surfaceMode,
    setSurfaceMode,
    previewTheme,
    resetThemePreview,
    savedBackgroundSettings,
    setBackgroundSettings,
    previewBackground,
    resetBackgroundPreview,
    updateLocalActiveCompany,
  } = useTenant();
  const isAdmin = activeRole === 'company_admin';

  const [tab, setTab] = useState<TabKey>(initialTab || 'branding');
  const [companyName, setCompanyName] = useState(activeCompany?.companyName || '');
  const [logoUrl, setLogoUrl] = useState(activeCompany?.logoUrl || '');
  const [pendingLogoFile, setPendingLogoFile] = useState<ValidatedLogoFile | null>(null);
  const [pendingRemoveLogo, setPendingRemoveLogo] = useState(false);
  const [primaryColour, setPrimaryColour] = useState(activeCompany?.primaryColour || '#052B66');
  const [secondaryColour, setSecondaryColour] = useState(
    activeCompany?.secondaryColour || '#45CC42'
  );
  const [draftSurfaceMode, setDraftSurfaceMode] = useState<BrandSurfaceMode>(surfaceMode);
  const [draftBackground, setDraftBackground] = useState<WorkspaceBackgroundSettings>(
    savedBackgroundSettings
  );
  const [lastActiveBgId, setLastActiveBgId] = useState<Exclude<BackgroundAssetId, 'none'>>(() =>
    savedBackgroundSettings.imageId === 'none' ? 'bg8' : savedBackgroundSettings.imageId
  );

  const [members, setMembers] = useState<CompanyMembership[]>([]);
  const [usage, setUsage] = useState<AiUsageSummary | null>(null);
  const [liveStats, setLiveStats] = useState<AiUsageStatsReport | null>(null);
  const [refreshingStats, setRefreshingStats] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Invite form
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteFullName, setInviteFullName] = useState('');
  const [inviteRole, setInviteRole] = useState<CompanyRole>('author');
  const [inviteGovernanceRoles, setInviteGovernanceRoles] = useState<GovernanceRole[]>([]);
  const [inviteTempPassword, setInviteTempPassword] = useState('');

  // Shareable workspace invite code
  const [codeRole, setCodeRole] = useState<'author' | 'reviewer' | 'viewer'>('author');
  const [generatedInviteCode, setGeneratedInviteCode] = useState<string | null>(null);
  const [generatedCodeExpiresAt, setGeneratedCodeExpiresAt] = useState<string | null>(null);
  const [copiedCodeLabel, setCopiedCodeLabel] = useState<'code' | 'link' | null>(null);

  const wasOpenRef = useRef(false);
  const syncedCompanyIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isOpen || !activeCompany) {
      wasOpenRef.current = false;
      return;
    }
    const justOpened = !wasOpenRef.current;
    const switchedCompany = syncedCompanyIdRef.current !== activeCompany.id;
    wasOpenRef.current = true;
    syncedCompanyIdRef.current = activeCompany.id;

    if (justOpened && initialTab) {
      setTab(initialTab);
    }

    if (justOpened || switchedCompany) {
      setCompanyName(activeCompany.companyName);
      setLogoUrl(activeCompany.logoUrl || '');
      setPendingLogoFile(null);
      setPendingRemoveLogo(false);
      setPrimaryColour(activeCompany.primaryColour || '#052B66');
      setSecondaryColour(activeCompany.secondaryColour || '#45CC42');
      setDraftSurfaceMode(surfaceMode);
      setDraftBackground(savedBackgroundSettings);
      if (savedBackgroundSettings.imageId !== 'none') {
        setLastActiveBgId(savedBackgroundSettings.imageId);
      }
      setNotice(null);
      setErrorMsg(null);
      setGeneratedInviteCode(null);
      setGeneratedCodeExpiresAt(null);
      setCopiedCodeLabel(null);
    }
  }, [isOpen, activeCompany, surfaceMode, savedBackgroundSettings, initialTab]);

  // Live preview adjustments across the workspace while editing in the modal
  useEffect(() => {
    if (!isOpen || !activeCompany || tab !== 'branding') return;
    if (/^#[0-9A-Fa-f]{6}$/.test(primaryColour) && /^#[0-9A-Fa-f]{6}$/.test(secondaryColour)) {
      previewTheme(primaryColour, secondaryColour, draftSurfaceMode);
    }
    previewBackground(draftBackground);
  }, [
    isOpen,
    activeCompany,
    tab,
    primaryColour,
    secondaryColour,
    draftSurfaceMode,
    draftBackground,
    previewTheme,
    previewBackground,
  ]);

  useEffect(() => {
    if (!isOpen || !activeCompany) return;
    if (tab === 'team') {
      apiFetch('/api/v2/tenant/members')
        .then(r => parseApiJson<any>(r))
        .then(d => {
          if (Array.isArray(d.members)) setMembers(d.members);
        })
        .catch(() => {});
    } else if (tab === 'usage') {
      setRefreshingStats(true);
      Promise.all([
        apiFetch('/api/v2/usage')
          .then(r => parseApiJson<any>(r))
          .then(d => {
            if (d.summary) setUsage(d.summary);
          })
          .catch(() => {}),
        fetchAiUsageStats()
          .then(stats => {
            if (stats) setLiveStats(stats);
          })
          .catch(() => {}),
      ]).finally(() => setRefreshingStats(false));
    }
  }, [isOpen, tab, activeCompany]);

  if (!isOpen || !activeCompany) return null;

  const handleSaveBranding = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin) return;
    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiFetch('/api/v2/tenant/company', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: companyName.trim(),
          ...(!pendingLogoFile && !pendingRemoveLogo
            ? { logoUrl: logoUrl.trim() || null }
            : {}),
          primaryColour,
          secondaryColour,
        }),
      });
      const data = await parseApiJson<any>(res);
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to save company branding.');
      }

      let latestCompany = data.company;

      if (pendingLogoFile) {
        const uploaded = await uploadCompanyLogoToServer({
          logo: pendingLogoFile,
          companyId: activeCompany.id,
        });
        latestCompany = uploaded.company;
        setLogoUrl(uploaded.logoUrl);
        setPendingLogoFile(null);
        setPendingRemoveLogo(false);
      } else if (pendingRemoveLogo) {
        const removed = await removeCompanyLogoOnServer({
          companyId: activeCompany.id,
        });
        latestCompany = removed.company;
        setLogoUrl('');
        setPendingRemoveLogo(false);
      }

      updateLocalActiveCompany(latestCompany);
      setSurfaceMode(draftSurfaceMode);
      setBackgroundSettings(draftBackground);
      setNotice('Company branding, background, and theme settings saved across your workspace.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to update company settings.');
    } finally {
      setBusy(false);
    }
  };

  const applyBackgroundDraft = (next: WorkspaceBackgroundSettings) => {
    const normalized: WorkspaceBackgroundSettings = {
      imageId: next.imageId,
      opacity: clampBackgroundOpacity(next.opacity),
      autoRotate: next.autoRotate !== false,
    };
    if (normalized.imageId !== 'none') {
      setLastActiveBgId(normalized.imageId);
    }
    setDraftBackground(normalized);
    if (!isAdmin) {
      setBackgroundSettings(normalized);
    }
  };

  const handleCloseModal = () => {
    resetThemePreview();
    resetBackgroundPreview();
    onClose();
  };

  const previewBgSrc = getBackgroundAssetSrc(draftBackground.imageId);
  const previewBgOpacity =
    draftBackground.imageId === 'none'
      ? 0
      : clampBackgroundOpacity(draftBackground.opacity) / 100;

  const previewTokens = computeBrandThemeTokens(
    primaryColour,
    secondaryColour,
    draftSurfaceMode
  );

  const effectivePreviewLogoUrl = pendingRemoveLogo
    ? null
    : pendingLogoFile?.previewDataUrl || logoUrl.trim() || null;

  const handleInviteMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin) return;
    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const eligibleForGov = inviteRole === 'reviewer' || inviteRole === 'company_admin';
      const res = await apiFetch('/api/v2/tenant/members/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: inviteEmail.trim().toLowerCase(),
          fullName: inviteFullName.trim(),
          role: inviteRole,
          governanceRoles: eligibleForGov ? inviteGovernanceRoles : [],
          temporaryPassword: inviteTempPassword.trim() || undefined,
          redirectTo: typeof window !== 'undefined' ? window.location.origin : undefined,
        }),
      });
      const data = await parseApiJson<any>(res);
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Could not invite member.');
      }
      setMembers(prev => {
        const filtered = prev.filter(m => m.id !== data.member.id);
        return [...filtered, data.member];
      });
      setInviteEmail('');
      setInviteFullName('');
      setInviteTempPassword('');
      setInviteGovernanceRoles([]);
      setNotice(`Added ${data.member.profile?.email || 'team member'} (${data.member.role}).`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Team invitation failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateInviteCode = async () => {
    if (!isAdmin) return;
    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    setCopiedCodeLabel(null);
    try {
      const res = await apiFetch('/api/v2/tenant/invite-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: codeRole, expiresInHours: 168 }),
      });
      const data = await parseApiJson<any>(res);
      if (!res.ok || !data.success || !data.inviteCode) {
        throw new Error(data.error || 'Could not generate workspace invite code.');
      }
      setGeneratedInviteCode(String(data.inviteCode));
      setGeneratedCodeExpiresAt(String(data.expiresAt || ''));
      setNotice(
        `Generated a 7-day ${data.role} invite code for ${activeCompany.companyName}. Share it with your colleague to bind their registration to this workspace.`
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not generate invite code.');
    } finally {
      setBusy(false);
    }
  };

  const handleCopyInvite = async (mode: 'code' | 'link') => {
    if (!generatedInviteCode) return;
    const value =
      mode === 'link' && typeof window !== 'undefined'
        ? `${window.location.origin}/?invite=${encodeURIComponent(generatedInviteCode)}`
        : generatedInviteCode;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedCodeLabel(mode);
      setTimeout(() => setCopiedCodeLabel(null), 2500);
    } catch {
      setNotice(
        mode === 'link'
          ? `Copy registration link: ${value}`
          : `Copy invite code: ${value}`
      );
    }
  };

  const handleUpdateMember = async (
    memberId: string,
    patch: {
      role?: CompanyRole;
      membershipStatus?: MembershipStatus;
      governanceRoles?: GovernanceRole[];
    }
  ) => {
    if (!isAdmin) return;
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiFetch(`/api/v2/tenant/members/${memberId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await parseApiJson<any>(res);
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Could not update member.');
      }
      setMembers(prev => prev.map(m => (m.id === memberId ? data.member : m)));
      setNotice('Updated team member permissions.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Update failed.');
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl border border-slate-200 border-t-[3px] border-t-accent max-w-3xl w-full max-h-[90vh] flex flex-col shadow-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <Building2 className="w-5 h-5 text-accent-ink" />
            <div>
              <h2 className="text-base font-bold text-primary">
                {activeCompany.companyName} · Organisation Settings
              </h2>
              <p className="text-xs text-slate-500">
                Slug: <span className="font-mono">{activeCompany.companySlug}</span> · Your role:{' '}
                <span className="font-semibold text-primary">{activeRole}</span>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleCloseModal}
            className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex border-b border-slate-200 px-6 gap-2 bg-slate-50">
          {[
            { id: 'branding' as const, label: 'Branding & Theme', icon: Palette },
            { id: 'team' as const, label: 'Team & Roles', icon: Users },
            { id: 'usage' as const, label: 'AI Usage', icon: BarChart3 },
          ].map(item => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setTab(item.id);
                  setNotice(null);
                  setErrorMsg(null);
                }}
                className={`px-3 py-2.5 text-xs font-bold flex items-center gap-1.5 border-b-2 cursor-pointer transition-colors ${
                  tab === item.id
                    ? 'border-accent text-primary bg-white'
                    : 'border-transparent text-slate-500 hover:text-slate-800'
                }`}
              >
                <Icon className={`w-3.5 h-3.5 ${tab === item.id ? 'text-accent-ink' : ''}`} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        <div className="p-6 overflow-y-auto space-y-5">
          {errorMsg && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}
          {notice && (
            <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-700 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{notice}</span>
            </div>
          )}

          {tab === 'branding' && (
            <form onSubmit={handleSaveBranding} className="space-y-5">
              {!isAdmin && (
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-600">
                  Only a <strong className="text-primary">company_admin</strong> can permanently
                  save company branding colours, though you can adjust your workspace theme mode and
                  background visual preferences below.
                </div>
              )}

              {/* Top-left Logo Upload & Company Display Name */}
              <div className="p-4 rounded-xl border border-slate-200 bg-slate-50/70 space-y-4">
                <CompanyLogoUploadSection
                  previewUrl={effectivePreviewLogoUrl}
                  companyName={companyName || activeCompany.companyName}
                  disabled={!isAdmin}
                  onSelectLogo={validated => {
                    setPendingLogoFile(validated);
                    setPendingRemoveLogo(false);
                    setErrorMsg(null);
                  }}
                  onRemoveLogo={() => {
                    setPendingLogoFile(null);
                    setPendingRemoveLogo(true);
                    setLogoUrl('');
                  }}
                />

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-200/80">
                  <label className="block space-y-1 text-xs font-semibold text-slate-700">
                    <span>Company Display Name</span>
                    <input
                      type="text"
                      disabled={!isAdmin}
                      value={companyName}
                      onChange={e => setCompanyName(e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm disabled:bg-slate-100"
                    />
                  </label>

                  <label className="block space-y-1 text-xs font-semibold text-slate-700">
                    <span>External Logo URL (Optional)</span>
                    <input
                      type="url"
                      disabled={!isAdmin || Boolean(pendingLogoFile)}
                      value={pendingLogoFile ? pendingLogoFile.fileName : logoUrl}
                      onChange={e => {
                        setLogoUrl(e.target.value);
                        setPendingRemoveLogo(false);
                      }}
                      placeholder="https://cdn.yourcompany.com/logo.png"
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm disabled:bg-slate-100"
                    />
                  </label>
                </div>
              </div>

              {/* Curated Brand Theme Presets */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-primary flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-accent-ink" />
                    <span>Curated Theme Presets</span>
                  </span>
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={() => {
                        setPrimaryColour('#052B66');
                        setSecondaryColour('#45CC42');
                        setDraftSurfaceMode('vibrant');
                      }}
                      className="text-[11px] font-semibold text-slate-500 hover:text-primary flex items-center gap-1 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>Reset Default</span>
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {BRAND_THEME_PRESETS.map(preset => {
                    const selected =
                      primaryColour.toUpperCase() === preset.primaryColour &&
                      secondaryColour.toUpperCase() === preset.secondaryColour;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        disabled={!isAdmin}
                        onClick={() => {
                          setPrimaryColour(preset.primaryColour);
                          setSecondaryColour(preset.secondaryColour);
                          setDraftSurfaceMode(preset.recommendedMode);
                        }}
                        className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer disabled:opacity-60 ${
                          selected
                            ? 'border-primary ring-2 ring-accent/40 bg-accent-tint/50'
                            : 'border-slate-200 hover:border-slate-300 bg-white'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 mb-1">
                          <span
                            className="w-4 h-4 rounded-sm border border-black/10 shrink-0"
                            style={{ backgroundColor: preset.primaryColour }}
                          />
                          <span
                            className="w-4 h-4 rounded-sm border border-black/10 shrink-0"
                            style={{ backgroundColor: preset.secondaryColour }}
                          />
                          <span className="text-[11px] font-bold text-slate-900 truncate">
                            {preset.name}
                          </span>
                        </div>
                        <div className="text-[10px] text-slate-500 line-clamp-1">
                          {preset.description}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Custom Primary & Secondary Pickers */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <label className="block space-y-1 text-xs font-semibold text-slate-700">
                  <span>Primary Brand Colour</span>
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      disabled={!isAdmin}
                      value={primaryColour}
                      onChange={e => setPrimaryColour(e.target.value)}
                      className="w-10 h-10 rounded border border-slate-200 cursor-pointer"
                    />
                    <input
                      type="text"
                      disabled={!isAdmin}
                      value={primaryColour}
                      onChange={e => setPrimaryColour(e.target.value)}
                      className="flex-1 px-3 py-2 border border-slate-200 rounded-lg text-xs font-mono"
                    />
                  </div>
                </label>

                <label className="block space-y-1 text-xs font-semibold text-slate-700">
                  <span>Secondary Accent Colour</span>
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      disabled={!isAdmin}
                      value={secondaryColour}
                      onChange={e => setSecondaryColour(e.target.value)}
                      className="w-10 h-10 rounded border border-slate-200 cursor-pointer"
                    />
                    <input
                      type="text"
                      disabled={!isAdmin}
                      value={secondaryColour}
                      onChange={e => setSecondaryColour(e.target.value)}
                      className="flex-1 px-3 py-2 border border-slate-200 rounded-lg text-xs font-mono"
                    />
                  </div>
                </label>
              </div>

              {/* Workspace Surface & Secondary Impact Mode */}
              <div className="space-y-2">
                <span className="block text-xs font-bold text-primary">
                  Workspace Surface & Secondary Impact Style
                </span>
                <div className="grid grid-cols-3 gap-2.5">
                  {(
                    [
                      {
                        id: 'classic',
                        title: 'Crisp Classic',
                        desc: 'Neutral slate canvas with clean accent triggers',
                      },
                      {
                        id: 'tinted',
                        title: 'Tinted Executive',
                        desc: 'Subtle brand-washed canvas and gradient headers',
                      },
                      {
                        id: 'vibrant',
                        title: 'High-Impact Accent',
                        desc: 'Strong secondary cards, bars, and workspace focus',
                      },
                    ] as const
                  ).map(opt => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setDraftSurfaceMode(opt.id);
                        if (!isAdmin) setSurfaceMode(opt.id);
                      }}
                      className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                        draftSurfaceMode === opt.id
                          ? 'border-accent bg-accent-tint text-primary'
                          : 'border-slate-200 hover:border-slate-300 bg-white text-slate-700'
                      }`}
                    >
                      <div className="text-xs font-bold">{opt.title}</div>
                      <div className="text-[10px] text-slate-500 mt-0.5 leading-snug">
                        {opt.desc}
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              {/* Optional Workspace Background Visual & Opacity */}
              <div className="p-4 rounded-xl border border-slate-200 bg-slate-50/70 space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="text-xs font-bold text-primary flex items-center gap-1.5">
                      <ImageIcon className="w-3.5 h-3.5 text-accent-ink" />
                      <span>Workspace Background Image (Optional)</span>
                    </span>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      Automatically rotates across workspace visuals every 5 minutes (starting at {DEFAULT_BACKGROUND_OPACITY}% opacity), or pick pure brand colours.
                    </p>
                  </div>
                  <div className="flex items-center gap-1 p-1 bg-white border border-slate-200 rounded-lg shrink-0">
                    <button
                      type="button"
                      onClick={() =>
                        applyBackgroundDraft({
                          imageId:
                            draftBackground.imageId === 'none'
                              ? lastActiveBgId
                              : draftBackground.imageId,
                          opacity:
                            draftBackground.opacity === 0
                              ? DEFAULT_BACKGROUND_OPACITY
                              : draftBackground.opacity,
                          autoRotate: draftBackground.autoRotate !== false,
                        })
                      }
                      className={`px-2.5 py-1 text-[11px] font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        draftBackground.imageId !== 'none'
                          ? 'bg-primary text-primary-contrast'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Image On
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        applyBackgroundDraft({
                          imageId: 'none',
                          opacity: draftBackground.opacity,
                          autoRotate: draftBackground.autoRotate !== false,
                        })
                      }
                      className={`px-2.5 py-1 text-[11px] font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        draftBackground.imageId === 'none'
                          ? 'bg-primary text-primary-contrast'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Brand Colours Only
                    </button>
                  </div>
                </div>

                {/* 5-Minute Auto-Rotate Toggle */}
                {draftBackground.imageId !== 'none' && (
                  <label className="flex items-center justify-between gap-3 px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs cursor-pointer">
                    <span className="font-semibold text-slate-700">
                      Auto-rotate background images every 5 minutes
                    </span>
                    <input
                      type="checkbox"
                      checked={draftBackground.autoRotate !== false}
                      onChange={e =>
                        applyBackgroundDraft({
                          ...draftBackground,
                          autoRotate: e.target.checked,
                        })
                      }
                      className="w-4 h-4 accent-primary cursor-pointer"
                    />
                  </label>
                )}

                {/* Opacity Controls */}
                <div className="flex flex-wrap items-center gap-3 p-3 bg-white border border-slate-200 rounded-lg">
                  <span className="text-xs font-semibold text-slate-700 whitespace-nowrap shrink-0">
                    Background Opacity
                  </span>
                  <div className="flex-1 min-w-[180px] flex items-center gap-2">
                    <button
                      type="button"
                      aria-label="Decrease background opacity"
                      disabled={draftBackground.imageId === 'none' || draftBackground.opacity <= 0}
                      onClick={() =>
                        applyBackgroundDraft({
                          ...draftBackground,
                          opacity: draftBackground.opacity - 2,
                        })
                      }
                      className="p-1.5 rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 disabled:opacity-40 text-slate-700 cursor-pointer"
                    >
                      <Minus className="w-3.5 h-3.5" />
                    </button>
                    <input
                      type="range"
                      aria-label="Background image opacity percentage"
                      min={0}
                      max={40}
                      step={1}
                      disabled={draftBackground.imageId === 'none'}
                      value={draftBackground.imageId === 'none' ? 0 : draftBackground.opacity}
                      onChange={e =>
                        applyBackgroundDraft({
                          ...draftBackground,
                          opacity: Number(e.target.value),
                        })
                      }
                      className="flex-1 accent-primary cursor-pointer disabled:opacity-40"
                    />
                    <button
                      type="button"
                      aria-label="Increase background opacity"
                      disabled={draftBackground.imageId === 'none' || draftBackground.opacity >= 40}
                      onClick={() =>
                        applyBackgroundDraft({
                          ...draftBackground,
                          opacity: draftBackground.opacity + 2,
                        })
                      }
                      className="p-1.5 rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 disabled:opacity-40 text-slate-700 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-xs font-mono font-bold tabular-nums text-primary w-10 text-right">
                      {draftBackground.imageId === 'none' ? '0%' : `${draftBackground.opacity}%`}
                    </span>
                    {draftBackground.imageId !== 'none' &&
                      draftBackground.opacity !== DEFAULT_BACKGROUND_OPACITY && (
                        <button
                          type="button"
                          onClick={() =>
                            applyBackgroundDraft({
                              ...draftBackground,
                              opacity: DEFAULT_BACKGROUND_OPACITY,
                            })
                          }
                          className="text-[11px] font-semibold text-slate-500 hover:text-primary whitespace-nowrap cursor-pointer"
                        >
                          Reset ({DEFAULT_BACKGROUND_OPACITY}%)
                        </button>
                      )}
                  </div>
                </div>

                {/* Image Picker Grid */}
                <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      applyBackgroundDraft({
                        imageId: 'none',
                        opacity: draftBackground.opacity,
                      })
                    }
                    className={`rounded-lg border p-1.5 text-left transition-all cursor-pointer ${
                      draftBackground.imageId === 'none'
                        ? 'border-primary ring-2 ring-accent/40 bg-white'
                        : 'border-slate-200 hover:border-slate-300 bg-white'
                    }`}
                  >
                    <div
                      className="aspect-[4/3] w-full rounded border border-slate-200/80 flex items-center justify-center"
                      style={{ backgroundColor: previewTokens.surface }}
                    >
                      <Palette className="w-4 h-4 text-slate-500" />
                    </div>
                    <div className="text-[10px] font-semibold text-slate-700 mt-1 truncate">
                      Brand Colours
                    </div>
                  </button>

                  {WORKSPACE_BACKGROUND_ASSETS.map(asset => {
                    const selected = draftBackground.imageId === asset.id;
                    return (
                      <button
                        key={asset.id}
                        type="button"
                        onClick={() =>
                          applyBackgroundDraft({
                            imageId: asset.id,
                            opacity:
                              draftBackground.opacity === 0
                                ? DEFAULT_BACKGROUND_OPACITY
                                : draftBackground.opacity,
                            autoRotate: draftBackground.autoRotate !== false,
                          })
                        }
                        className={`rounded-lg border p-1.5 text-left transition-all cursor-pointer ${
                          selected
                            ? 'border-primary ring-2 ring-accent/40 bg-white'
                            : 'border-slate-200 hover:border-slate-300 bg-white'
                        }`}
                      >
                        <div className="aspect-[4/3] w-full rounded overflow-hidden bg-slate-100 border border-slate-200/70">
                          <img
                            src={asset.src}
                            alt={asset.label}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        </div>
                        <div className="text-[10px] font-semibold text-slate-700 mt-1 truncate">
                          {asset.label}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Live Theme Preview Card */}
              <div
                className="relative rounded-xl border border-slate-200 overflow-hidden"
                style={{ backgroundColor: previewTokens.surface }}
              >
                {previewBgSrc && previewBgOpacity > 0 && (
                  <img
                    src={previewBgSrc}
                    alt=""
                    aria-hidden="true"
                    referrerPolicy="no-referrer"
                    className="pointer-events-none absolute inset-0 w-full h-full object-cover object-center"
                    style={{ opacity: previewBgOpacity }}
                  />
                )}
                <div
                  className="relative z-10 bg-white px-4 py-2 border-b border-slate-200 flex items-center justify-between"
                  style={{ borderTop: `3px solid ${previewTokens.secondary}` }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {effectivePreviewLogoUrl ? (
                      <div className="w-7 h-7 rounded bg-slate-50 border border-slate-200 flex items-center justify-center p-0.5 shrink-0">
                        <img
                          src={effectivePreviewLogoUrl}
                          alt="Live theme preview logo"
                          className="max-w-full max-h-full object-contain"
                          referrerPolicy="no-referrer"
                        />
                      </div>
                    ) : (
                      <span
                        className="w-6 h-6 rounded text-[10px] font-extrabold flex items-center justify-center shrink-0"
                        style={{
                          backgroundColor: previewTokens.primary,
                          color: previewTokens.primaryContrast,
                          border: `1.5px solid ${previewTokens.secondary}`,
                        }}
                      >
                        {(companyName || activeCompany.companyName).slice(0, 2).toUpperCase()}
                      </span>
                    )}
                    <span
                      className="text-xs font-bold truncate"
                      style={{ color: previewTokens.primary }}
                    >
                      Live Theme Preview · {companyName || activeCompany.companyName}
                    </span>
                  </div>
                  <span
                    className="px-2.5 py-1 rounded text-[10px] font-bold"
                    style={{
                      backgroundColor: previewTokens.secondary,
                      color: previewTokens.secondaryContrast,
                    }}
                  >
                    + New Course
                  </span>
                </div>
                <div className="relative z-10 p-3.5 space-y-2.5">
                  <div
                    className="rounded-lg p-3 flex flex-wrap items-center justify-between gap-2"
                    style={{
                      background: previewTokens.gradient,
                      color: previewTokens.primaryContrast,
                      borderBottom: `3px solid ${previewTokens.secondary}`,
                    }}
                  >
                    <div className="text-[11px] font-bold">
                      Hero & Navigation Gradient Preview
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span
                        className="px-2 py-0.5 rounded text-[10px] font-bold"
                        style={{
                          backgroundColor: previewTokens.secondary,
                          color: previewTokens.secondaryContrast,
                        }}
                      >
                        Primary CTA
                      </span>
                      <span
                        className="px-2 py-0.5 rounded text-[10px] font-semibold border"
                        style={{ borderColor: previewTokens.secondary }}
                      >
                        Secondary Outline
                      </span>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5 text-[11px]">
                    <div
                      className="rounded-lg p-2.5 border"
                      style={{
                        backgroundColor: previewTokens.secondaryTint,
                        borderColor: previewTokens.secondaryBorder,
                        borderTop: `2.5px solid ${previewTokens.secondary}`,
                      }}
                    >
                      <div className="text-[10px] text-slate-600">Highlighted Metric</div>
                      <div
                        className="text-sm font-bold tabular-nums"
                        style={{ color: previewTokens.secondaryInk }}
                      >
                        86% Aligned
                      </div>
                    </div>
                    <div className="rounded-lg p-2.5 bg-white border border-slate-200 space-y-1.5">
                      <div className="flex justify-between text-[10px] text-slate-600">
                        <span>Stage Progress</span>
                        <span
                          className="font-bold tabular-nums"
                          style={{ color: previewTokens.secondaryInk }}
                        >
                          75%
                        </span>
                      </div>
                      <div
                        className="w-full h-1.5 rounded-full overflow-hidden"
                        style={{ backgroundColor: previewTokens.primarySoft }}
                      >
                        <div
                          className="h-full w-3/4"
                          style={{ backgroundColor: previewTokens.secondary }}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {isAdmin && (
                <div className="flex items-center justify-between pt-1">
                  <button
                    type="button"
                    onClick={handleCloseModal}
                    className="px-3.5 py-2 rounded-lg border border-slate-200 text-xs font-semibold text-slate-600 hover:text-slate-900 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    className="px-4 py-2 rounded-lg bg-primary hover:bg-primary-dark text-primary-contrast text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                  >
                    {busy ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Save className="w-3.5 h-3.5 text-accent" />
                    )}
                    <span>Save Branding & Theme</span>
                  </button>
                </div>
              )}
            </form>
          )}

          {tab === 'team' && (
            <div className="space-y-5">
              <div className="p-3 bg-surface border border-slate-200 rounded-lg text-[11px] text-slate-600 leading-relaxed">
                <strong className="text-primary">Course Creator QA & Team Roles:</strong> Authors, Reviewers, and Company Administrators can all run Stage 6 QA, sign off their own course reviews, and publish directly to Stage 7 without needing separate user accounts. Viewers have read-only access.
              </div>

              {isAdmin && (
                <form
                  onSubmit={handleInviteMember}
                  className="p-4 bg-surface border border-slate-200 rounded-lg space-y-3"
                >
                  <div className="text-xs font-bold text-primary flex items-center gap-1.5">
                    <UserPlus className="w-4 h-4 text-accent-ink" />
                    <span>Add or Invite Team Member</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <input
                      type="email"
                      required
                      value={inviteEmail}
                      onChange={e => setInviteEmail(e.target.value)}
                      placeholder="colleague@company.com"
                      className="px-3 py-1.5 text-xs bg-white border border-slate-200 rounded"
                    />
                    <input
                      type="text"
                      value={inviteFullName}
                      onChange={e => setInviteFullName(e.target.value)}
                      placeholder="Full name"
                      className="px-3 py-1.5 text-xs bg-white border border-slate-200 rounded"
                    />
                    <select
                      value={inviteRole}
                      onChange={e => {
                        const nextRole = e.target.value as CompanyRole;
                        setInviteRole(nextRole);
                        if (nextRole !== 'reviewer' && nextRole !== 'company_admin') {
                          setInviteGovernanceRoles([]);
                        }
                      }}
                      className="px-3 py-1.5 text-xs bg-white border border-slate-200 rounded"
                    >
                      <option value="author">Author (create, edit, QA & publish courses)</option>
                      <option value="reviewer">Reviewer (review, QA & publish courses)</option>
                      <option value="viewer">Viewer (read-only)</option>
                      <option value="company_admin">Company Admin (workspace control)</option>
                    </select>
                    <input
                      type="password"
                      value={inviteTempPassword}
                      onChange={e => setInviteTempPassword(e.target.value)}
                      placeholder="Optional initial password (min 8 chars)"
                      className="px-3 py-1.5 text-xs bg-white border border-slate-200 rounded"
                    />
                  </div>
                  {inviteRole !== 'viewer' && (
                    <div className="pt-1 space-y-1.5">
                      <div className="text-[11px] font-semibold text-slate-700">
                        Optional Review Focus Tags (Optional — all Authors, Reviewers & Admins can sign off Stage 6 QA)
                      </div>
                      <div className="flex flex-wrap gap-3">
                        {VALID_GOVERNANCE_ROLES.map(govRole => {
                          const checked = inviteGovernanceRoles.includes(govRole);
                          return (
                            <label
                              key={govRole}
                              className="inline-flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer"
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={e => {
                                  setInviteGovernanceRoles(prev =>
                                    e.target.checked
                                      ? Array.from(new Set([...prev, govRole]))
                                      : prev.filter(r => r !== govRole)
                                  );
                                }}
                              />
                              <span>{GOVERNANCE_ROLE_LABELS[govRole]}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  <button
                    type="submit"
                    disabled={busy}
                    className="px-3.5 py-1.5 rounded bg-primary hover:bg-primary-dark text-primary-contrast text-xs font-bold cursor-pointer"
                  >
                    Add Member
                  </button>
                </form>
              )}

              {isAdmin && (
                <div className="p-4 bg-white border border-slate-200 rounded-lg space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="text-xs font-bold text-primary flex items-center gap-1.5">
                        <KeyRound className="w-4 h-4 text-accent-ink" />
                        <span>Shareable Workspace Invite Code</span>
                      </div>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        Generate a signed 7-day code for {activeCompany.companyName}. New users who register with this code are automatically assigned to this workspace upon email verification.
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      aria-label="Invite code role"
                      value={codeRole}
                      onChange={e => setCodeRole(e.target.value as 'author' | 'reviewer' | 'viewer')}
                      className="px-3 py-1.5 text-xs bg-surface border border-slate-200 rounded"
                    >
                      <option value="author">Author role</option>
                      <option value="reviewer">Reviewer role</option>
                      <option value="viewer">Viewer role (read-only)</option>
                    </select>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleGenerateInviteCode()}
                      className="px-3.5 py-1.5 rounded bg-accent hover:bg-accent-dark text-accent-contrast text-xs font-bold cursor-pointer"
                    >
                      Generate Invite Code
                    </button>
                  </div>

                  {generatedInviteCode && (
                    <div className="p-3 rounded-lg bg-surface border border-slate-200 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <code className="text-[11px] font-mono text-primary break-all select-all">
                          {generatedInviteCode}
                        </code>
                        {generatedCodeExpiresAt && (
                          <span className="text-[10px] text-slate-500 whitespace-nowrap">
                            Expires {new Date(generatedCodeExpiresAt).toLocaleDateString('en-ZA')}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleCopyInvite('code')}
                          className="px-2.5 py-1 rounded border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-semibold text-primary flex items-center gap-1 cursor-pointer"
                        >
                          <Copy className="w-3 h-3" />
                          <span>{copiedCodeLabel === 'code' ? 'Copied Code!' : 'Copy Code'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleCopyInvite('link')}
                          className="px-2.5 py-1 rounded border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-semibold text-primary flex items-center gap-1 cursor-pointer"
                        >
                          <Link2 className="w-3 h-3" />
                          <span>{copiedCodeLabel === 'link' ? 'Copied Link!' : 'Copy Registration Link'}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="space-y-2">
                <h3 className="text-xs font-bold text-primary">
                  Active & Invited Members ({members.length})
                </h3>
                {members.map(m => {
                  const assignedGov = Array.isArray(m.governanceRoles) ? m.governanceRoles : [];
                  const canHoldGovernance =
                    m.role === 'author' || m.role === 'reviewer' || m.role === 'company_admin';
                  return (
                    <div
                      key={m.id}
                      className="p-3 border border-slate-200 rounded-lg space-y-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="font-bold text-primary">
                            {m.profile?.fullName || m.profile?.email || m.userId}
                          </div>
                          <div className="text-slate-500">{m.profile?.email}</div>
                        </div>
                        <div className="flex items-center gap-2">
                          {isAdmin ? (
                            <>
                              <select
                                aria-label="Member role"
                                value={m.role}
                                onChange={e => {
                                  const nextRole = e.target.value as CompanyRole;
                                  const keepGov = nextRole !== 'viewer' ? assignedGov : [];
                                  void handleUpdateMember(m.id, {
                                    role: nextRole,
                                    governanceRoles: keepGov,
                                  });
                                }}
                                className="px-2 py-1 border border-slate-200 rounded text-xs"
                              >
                                <option value="company_admin">company_admin</option>
                                <option value="author">author</option>
                                <option value="reviewer">reviewer</option>
                                <option value="viewer">viewer</option>
                              </select>
                              <select
                                aria-label="Member status"
                                value={m.membershipStatus}
                                onChange={e =>
                                  void handleUpdateMember(m.id, {
                                    membershipStatus: e.target.value as MembershipStatus,
                                  })
                                }
                                className="px-2 py-1 border border-slate-200 rounded text-xs"
                              >
                                <option value="active">active</option>
                                <option value="invited">invited</option>
                                <option value="suspended">suspended</option>
                              </select>
                            </>
                          ) : (
                            <span className="px-2 py-1 bg-slate-100 rounded font-semibold">
                              {m.role} · {m.membershipStatus}
                            </span>
                          )}
                        </div>
                      </div>

                      {canHoldGovernance && (
                        <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center gap-3 text-[11px]">
                          <span className="font-semibold text-slate-600">Optional Review Focus Tags:</span>
                          {isAdmin ? (
                            VALID_GOVERNANCE_ROLES.map(govRole => {
                              const checked = assignedGov.includes(govRole);
                              return (
                                <label
                                  key={govRole}
                                  className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer"
                                >
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={e => {
                                      const nextGov = e.target.checked
                                        ? Array.from(new Set([...assignedGov, govRole]))
                                        : assignedGov.filter(r => r !== govRole);
                                      void handleUpdateMember(m.id, { governanceRoles: nextGov });
                                    }}
                                  />
                                  <span>{GOVERNANCE_ROLE_LABELS[govRole]}</span>
                                </label>
                              );
                            })
                          ) : assignedGov.length > 0 ? (
                            <span className="text-slate-700 font-medium">
                              {assignedGov.map(r => GOVERNANCE_ROLE_LABELS[r]).join(' · ')}
                            </span>
                          ) : (
                            <span className="text-slate-500">Full Stage 6 QA & publish access</span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {tab === 'usage' && (
            <div className="space-y-5">
              {/* Live Session, Daily Ledger, Multi-Provider Health & Rate Limits */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-bold text-primary">
                      Live Multi-Provider AI Usage, Smart Routing &amp; Failover Monitor
                    </h3>
                    <p className="text-[11px] text-slate-500">
                      Primary: <span className="font-mono">Google Gemini Flash</span> for course generation, assessments, Stage 4/5 authoring &amp; QA. Secondary: <span className="font-mono">Groq</span> for lightweight tasks &amp; automatic failover.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={refreshingStats}
                    onClick={() => {
                      setRefreshingStats(true);
                      void fetchAiUsageStats({ refresh: true })
                        .then(s => {
                          if (s) setLiveStats(s);
                        })
                        .finally(() => setRefreshingStats(false));
                    }}
                    className="px-2.5 py-1 rounded border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-semibold text-primary flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCcw className={`w-3 h-3 ${refreshingStats ? 'animate-spin' : ''}`} />
                    <span>Refresh</span>
                  </button>
                </div>

                {/* Contextual AI Provider Orchestration Banner */}
                {liveStats?.providerOrchestration && (
                  <div
                    className={`p-3 rounded-lg border text-xs space-y-1.5 ${
                      liveStats.providerOrchestration.allProvidersUnavailable
                        ? 'bg-red-50 border-red-300 text-red-950'
                        : liveStats.providerOrchestration.failoverActive
                        ? 'bg-amber-50 border-amber-300 text-amber-950'
                        : 'bg-emerald-50 border-emerald-200 text-emerald-950'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-bold">
                        {liveStats.providerOrchestration.allProvidersUnavailable
                          ? 'All AI Providers Currently Unavailable'
                          : liveStats.providerOrchestration.failoverActive
                          ? 'Automatic Failover Active'
                          : 'AI Provider Orchestration Healthy'}
                      </span>
                      <div className="flex flex-wrap items-center gap-2 text-[10px] font-semibold">
                        <span>
                          Active AI Operations:{' '}
                          {liveStats.activeConcurrency
                            ? `${liveStats.activeConcurrency.userActive} you / ${liveStats.activeConcurrency.companyActive} workspace`
                            : liveStats.providerOrchestration.activeOperationsCount}
                        </span>
                        <span className="opacity-70">·</span>
                        <span>
                          State Store:{' '}
                          {liveStats.providerOrchestration.stateStoreMode === 'supabase'
                            ? 'Shared (Supabase)'
                            : 'Local Memory'}
                        </span>
                      </div>
                    </div>
                    <p className="text-[11px] leading-snug">
                      {liveStats.providerOrchestration.statusBanner}
                    </p>
                    <div className="text-[10px] opacity-85">
                      Failover Status: {liveStats.providerOrchestration.failoverSummary}
                    </div>
                  </div>
                )}

                {liveStats && liveStats.thresholds.alerts.length > 0 && (
                  <div className="space-y-1.5">
                    {liveStats.thresholds.alerts.map((alertMsg, idx) => (
                      <div
                        key={idx}
                        className={`p-2.5 rounded-lg border text-xs flex items-start gap-2 ${
                          liveStats.thresholds.currentLevel === 'critical_95'
                            ? 'bg-red-50 border-red-300 text-red-900'
                            : liveStats.thresholds.currentLevel === 'elevated_85'
                            ? 'bg-orange-50 border-orange-300 text-orange-900'
                            : 'bg-amber-50 border-amber-300 text-amber-900'
                        }`}
                      >
                        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                        <div>
                          <span className="font-bold uppercase text-[10px] mr-1.5">
                            [{liveStats.thresholds.currentLevel}
                            {liveStats.thresholds.utilizationPercent !== null
                              ? ` · ${liveStats.thresholds.utilizationPercent}% (${
                                  liveStats.thresholds.utilizationBasis === 'header_reported'
                                    ? 'Groq Header-Reported'
                                    : 'Estimated'
                                })`
                              : ''}
                            ]
                          </span>
                          <span>{alertMsg}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {liveStats && (
                  <>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      <div className="p-3 bg-surface border border-slate-200 border-t-2 border-t-accent rounded-lg">
                        <div className="text-[10px] text-slate-500 flex items-center justify-between">
                          <span>Daily Tokens</span>
                          <span className="font-semibold text-emerald-700">
                            {liveStats.dataProvenance.tokenMeasurement === 'estimated'
                              ? 'Estimated'
                              : liveStats.dataProvenance.tokenMeasurement === 'mixed'
                              ? 'Mixed'
                              : 'Measured'}
                          </span>
                        </div>
                        <div className="text-base font-bold text-primary tabular-nums mt-0.5">
                          {liveStats.totalTokensToday.toLocaleString()}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {liveStats.requestsToday} req · {liveStats.failedRequestsToday || 0} err · {liveStats.rateLimits429Today} 429s
                        </div>
                      </div>
                      <div className="p-3 bg-surface border border-slate-200 border-t-2 border-t-accent rounded-lg">
                        <div className="text-[10px] text-slate-500 flex items-center justify-between">
                          <span>Est. Cost / Failovers</span>
                          <span className="font-semibold text-primary">Estimated</span>
                        </div>
                        <div className="text-base font-bold text-primary tabular-nums mt-0.5">
                          ${(liveStats.estimatedCostTodayUsd || 0).toFixed(4)}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {liveStats.failoversToday || 0} failovers · {liveStats.retriesToday} retries
                        </div>
                      </div>
                      <div className="p-3 bg-surface border border-slate-200 border-t-2 border-t-accent rounded-lg">
                        <div className="text-[10px] text-slate-500 flex items-center justify-between">
                          <span>Active AI Operations</span>
                          <span className="font-semibold text-emerald-700">Live</span>
                        </div>
                        <div className="text-base font-bold text-primary tabular-nums mt-0.5">
                          {liveStats.activeConcurrency
                            ? `${liveStats.activeConcurrency.userActive} / ${liveStats.activeConcurrency.maxPerUser}`
                            : `${liveStats.providerOrchestration?.activeOperationsCount ?? 0}`}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {liveStats.idempotencyCacheHitsToday} cache hits · {liveStats.disconnectRecoveries499Today} 499s
                        </div>
                      </div>
                      <div className="p-3 bg-surface border border-slate-200 border-t-2 border-t-accent rounded-lg">
                        <div className="text-[10px] text-slate-500 flex items-center justify-between">
                          <span>Groq Quota Used</span>
                          <span className="font-semibold text-primary">
                            {liveStats.dataProvenance.tpdPercent === 'header_reported'
                              ? 'Header-Reported'
                              : liveStats.dataProvenance.tpdPercent === 'estimated'
                              ? 'Estimated'
                              : 'Unknown'}
                          </span>
                        </div>
                        <div className="text-base font-bold text-primary tabular-nums mt-0.5">
                          {liveStats.thresholds.utilizationPercent !== null
                            ? `${liveStats.thresholds.utilizationPercent}%`
                            : 'Unknown'}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          Alerts: {liveStats.thresholds.warningPercent}% /{' '}
                          {liveStats.thresholds.elevatedPercent}% /{' '}
                          {liveStats.thresholds.criticalPercent}%
                        </div>
                      </div>
                    </div>

                    {/* Live AI Provider Health, Quota, Cooldown & Reset Monitor */}
                    {(() => {
                      const providersList =
                        liveStats.providerOrchestration?.providers &&
                        liveStats.providerOrchestration.providers.length > 0
                          ? liveStats.providerOrchestration.providers
                          : liveStats.providerCooldowns || [];
                      if (providersList.length === 0) return null;

                      const formatTimestamp = (iso?: string | null): string => {
                        if (!iso) return 'None yet';
                        const d = new Date(iso);
                        if (Number.isNaN(d.getTime())) return 'Unknown';
                        return d.toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                          second: '2-digit',
                        });
                      };

                      const formatResetTime = (
                        resetAt?: string | null,
                        evidence?: string
                      ): string => {
                        if (!resetAt || evidence === 'unknown') return 'Unknown';
                        const d = new Date(resetAt);
                        if (Number.isNaN(d.getTime())) return 'Unknown';
                        return d.toLocaleString([], {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        });
                      };

                      const healthBadgeClass = (state?: string, status?: string): string => {
                        if (state === 'AVAILABLE' || status === 'healthy') {
                          return 'bg-emerald-50 text-emerald-800 border border-emerald-200';
                        }
                        if (status === 'unconfigured') {
                          return 'bg-slate-100 text-slate-600 border border-slate-200';
                        }
                        if (
                          state === 'BILLING_LIMIT_REACHED' ||
                          state === 'AUTHENTICATION_FAILED' ||
                          state === 'CONFIGURATION_ERROR'
                        ) {
                          return 'bg-red-50 text-red-900 border border-red-300';
                        }
                        return 'bg-amber-50 text-amber-900 border border-amber-300';
                      };

                      return (
                        <div className="space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <h4 className="text-xs font-bold text-primary">
                              AI Provider Status, Quota &amp; Circuit Breakers
                            </h4>
                            <span className="text-[10px] text-slate-500">
                              Reset times shown only when reported by the provider (otherwise &ldquo;Unknown&rdquo;)
                            </span>
                          </div>
                          <div className="grid grid-cols-1 gap-2.5 text-xs">
                            {providersList.map(cd => {
                              const label =
                                cd.displayName ||
                                (cd.provider === 'gemini'
                                  ? 'Google Gemini Flash (Primary)'
                                  : cd.provider === 'groq'
                                  ? 'Groq Cloud (Secondary)'
                                  : 'Optional Third Provider');
                              const stateLabel =
                                cd.status === 'unconfigured'
                                  ? 'NOT CONFIGURED'
                                  : cd.healthState ||
                                    (cd.status === 'healthy'
                                      ? 'AVAILABLE'
                                      : cd.status.toUpperCase());
                              const quotaLabel =
                                cd.quotaStatus === 'AVAILABLE'
                                  ? 'Available'
                                  : cd.quotaStatus === 'EXHAUSTED'
                                  ? 'Exhausted'
                                  : 'Unknown';
                              const resetDisplay = formatResetTime(cd.resetAt, cd.resetEvidence);

                              return (
                                <div
                                  key={cd.provider}
                                  className="p-3 border border-slate-200 rounded-lg bg-white space-y-2"
                                >
                                  <div className="flex flex-wrap items-start justify-between gap-2">
                                    <div>
                                      <div className="font-semibold text-primary">{label}</div>
                                      <div className="text-[10px] text-slate-500">
                                        Active Model:{' '}
                                        <span className="font-mono text-slate-700">
                                          {cd.activeModel || 'Not configured'}
                                        </span>
                                      </div>
                                    </div>
                                    <span
                                      className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase whitespace-nowrap ${healthBadgeClass(
                                        cd.healthState,
                                        cd.status
                                      )}`}
                                    >
                                      {stateLabel.replace(/_/g, ' ')}
                                    </span>
                                  </div>

                                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 border-t border-slate-100 text-[11px]">
                                    <div>
                                      <div className="text-[10px] text-slate-500">Quota Status</div>
                                      <div
                                        className={`font-semibold ${
                                          quotaLabel === 'Exhausted'
                                            ? 'text-red-700'
                                            : quotaLabel === 'Available'
                                            ? 'text-emerald-700'
                                            : 'text-slate-700'
                                        }`}
                                      >
                                        {quotaLabel}
                                        {cd.tokensRemaining != null && cd.tokensLimit != null && (
                                          <span className="font-normal text-[10px] text-slate-500 ml-1">
                                            ({cd.tokensRemaining.toLocaleString()}/{cd.tokensLimit.toLocaleString()} tok)
                                          </span>
                                        )}
                                      </div>
                                    </div>
                                    <div>
                                      <div className="text-[10px] text-slate-500">Cooldown</div>
                                      <div className="font-semibold text-slate-700 tabular-nums">
                                        {cd.cooldownRemainingSeconds > 0
                                          ? cd.cooldownRemainingSeconds >= 60
                                            ? `${Math.ceil(cd.cooldownRemainingSeconds / 60)}m (${cd.cooldownRemainingSeconds}s)`
                                            : `${cd.cooldownRemainingSeconds}s`
                                          : 'None'}
                                      </div>
                                    </div>
                                    <div>
                                      <div className="text-[10px] text-slate-500">Reset Time</div>
                                      <div className="font-semibold text-slate-700">
                                        {resetDisplay}
                                      </div>
                                    </div>
                                    <div>
                                      <div className="text-[10px] text-slate-500">Last Success</div>
                                      <div className="font-semibold text-slate-700 tabular-nums">
                                        {formatTimestamp(cd.lastSuccessAt)}
                                      </div>
                                    </div>
                                  </div>

                                  {(cd.lastFailureAt || cd.lastFailureReason || cd.message) && (
                                    <div className="text-[10px] text-slate-600 bg-slate-50 border border-slate-100 rounded px-2 py-1.5">
                                      {cd.lastFailureAt && (
                                        <span className="font-semibold text-slate-700 mr-1.5">
                                          Last Failure ({formatTimestamp(cd.lastFailureAt)}):
                                        </span>
                                      )}
                                      <span>{cd.lastFailureReason || cd.message}</span>
                                    </div>
                                  )}

                                  {Array.isArray(cd.models) && cd.models.length > 0 && (
                                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                                      {cd.models.map(m => (
                                        <span
                                          key={m.model}
                                          className={`px-1.5 py-0.5 rounded font-mono text-[10px] border ${
                                            m.healthState === 'AVAILABLE'
                                              ? 'bg-emerald-50/70 border-emerald-200 text-emerald-800'
                                              : 'bg-amber-50 border-amber-200 text-amber-900'
                                          }`}
                                        >
                                          {m.model}: {m.healthState.replace(/_/g, ' ')}
                                          {m.cooldownRemainingSeconds > 0
                                            ? ` (${m.cooldownRemainingSeconds}s)`
                                            : ''}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })()}

                    {/* Per-Provider Usage Breakdown */}
                    {liveStats.byProvider && Object.keys(liveStats.byProvider).length > 0 && (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <h4 className="text-xs font-bold text-primary">
                            Daily Usage by Provider
                          </h4>
                          <span className="text-[10px] text-slate-500">
                            {liveStats.dataProvenance.tokenMeasurement === 'estimated'
                              ? 'Tokens estimated'
                              : liveStats.dataProvenance.tokenMeasurement === 'mixed'
                              ? 'Tokens mixed (measured + est.)'
                              : 'Tokens measured'}{' '}
                            · Cost estimated
                          </span>
                        </div>
                        <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 text-xs">
                          {Object.entries(liveStats.byProvider).map(([prov, bucket]) => (
                            <div
                              key={prov}
                              className="px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                            >
                              <div className="font-semibold text-primary capitalize">
                                {prov === 'gemini' ? 'Google Gemini Flash' : prov === 'groq' ? 'Groq Cloud' : prov}
                              </div>
                              <div className="tabular-nums text-slate-600">
                                {bucket.requests} req · {bucket.totalTokens.toLocaleString()} tok · $
                                {bucket.estimatedCostUsd.toFixed(4)}
                                {bucket.failures > 0 ? ` · ${bucket.failures} err` : ''}
                                {bucket.failoversOut > 0 ? ` · ${bucket.failoversOut} failover out` : ''}
                                {bucket.failoversIn > 0 ? ` · ${bucket.failoversIn} failover in` : ''}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Per-Model Smart Routing Breakdown */}
                    {Object.keys(liveStats.byModel).length > 0 && (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <h4 className="text-xs font-bold text-primary">
                            Daily Usage by Model (Smart Routing Split)
                          </h4>
                          <span className="text-[10px] font-semibold text-emerald-700">
                            {liveStats.dataProvenance.tokenMeasurement === 'estimated'
                              ? 'Estimated from payload length'
                              : liveStats.dataProvenance.tokenMeasurement === 'mixed'
                              ? 'Measured + Estimated mix'
                              : 'Measured from API responses'}
                          </span>
                        </div>
                        <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 text-xs">
                          {Object.entries(liveStats.byModel).map(([modelName, bucket]) => (
                            <div
                              key={modelName}
                              className="px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                            >
                              <div className="font-mono font-semibold text-primary">
                                {modelName}
                              </div>
                              <div className="tabular-nums text-slate-600">
                                {bucket.requests} req · {bucket.totalTokens.toLocaleString()} tok (
                                {bucket.inputTokens.toLocaleString()} in /{' '}
                                {bucket.outputTokens.toLocaleString()} out)
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Groq Header-Reported Rate Limit Snapshots */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <h4 className="text-xs font-bold text-primary">
                          Groq Header-Reported Quota Status
                        </h4>
                        <span className="text-[10px] font-semibold text-primary">
                          {liveStats.dataProvenance.rateLimitRemaining === 'header_reported'
                            ? 'Groq Header-Reported'
                            : 'Awaiting first Groq response'}
                        </span>
                      </div>
                      {liveStats.observedHeaders.length === 0 ? (
                        <p className="text-[11px] text-slate-500">
                          No Groq response rate-limit headers observed yet in this server session. Headers populate automatically after your next Groq request.
                        </p>
                      ) : (
                        <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 text-xs">
                          {liveStats.observedHeaders.map((snap, sIdx) => (
                            <div
                              key={`${snap.model}-${snap.keyLabel || sIdx}`}
                              className="px-3 py-2 space-y-1"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-mono font-semibold text-primary">
                                  {snap.model}{' '}
                                  {snap.keyLabel && (
                                    <span className="font-sans text-[10px] text-slate-500">
                                      ({snap.keyLabel} · Groq Header-Reported)
                                    </span>
                                  )}
                                </span>
                                <span className="text-[11px] text-slate-600 tabular-nums">
                                  {snap.remainingTokensPerDay != null && snap.limitTokensPerDay != null
                                    ? `TPD Remaining: ${snap.remainingTokensPerDay.toLocaleString()} / ${snap.limitTokensPerDay.toLocaleString()}`
                                    : snap.remainingTokensPerMinute != null && snap.limitTokensPerMinute != null
                                    ? `TPM Remaining: ${snap.remainingTokensPerMinute.toLocaleString()} / ${snap.limitTokensPerMinute.toLocaleString()}`
                                    : 'Quota active'}
                                </span>
                              </div>
                              {(snap.remainingRequestsPerDay != null || snap.resetTokens) && (
                                <div className="text-[10px] text-slate-500 flex flex-wrap gap-3">
                                  {snap.remainingRequestsPerDay != null && snap.limitRequestsPerDay != null && (
                                    <span>
                                      RPD Remaining: {snap.remainingRequestsPerDay.toLocaleString()} /{' '}
                                      {snap.limitRequestsPerDay.toLocaleString()}
                                    </span>
                                  )}
                                  {snap.resetTokens && (
                                    <span>Token Reset: {snap.resetTokens}</span>
                                  )}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>

              {/* Persistent Workspace Billing & Historical Usage */}
              <div className="pt-4 border-t border-slate-200 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-bold text-primary">
                    Workspace Historical AI Usage (Saved Records)
                  </h3>
                  <span className="text-[10px] text-slate-500">
                    Measured tokens · Estimated USD cost
                  </span>
                </div>
                {usage ? (
                  <>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      <div className="p-3 bg-surface border border-slate-200 border-t-2 border-t-accent rounded-lg">
                        <div className="text-[11px] text-slate-500">AI Requests</div>
                        <div className="text-lg font-bold text-primary tabular-nums">
                          {usage.totalCalls}
                        </div>
                      </div>
                      <div className="p-3 bg-surface border border-slate-200 border-t-2 border-t-accent rounded-lg">
                        <div className="text-[11px] text-slate-500">Input Tokens</div>
                        <div className="text-lg font-bold text-primary tabular-nums">
                          {usage.totalInputTokens.toLocaleString()}
                        </div>
                      </div>
                      <div className="p-3 bg-surface border border-slate-200 border-t-2 border-t-accent rounded-lg">
                        <div className="text-[11px] text-slate-500">Output Tokens</div>
                        <div className="text-lg font-bold text-primary tabular-nums">
                          {usage.totalOutputTokens.toLocaleString()}
                        </div>
                      </div>
                      <div className="p-3 bg-surface border border-slate-200 border-t-2 border-t-accent rounded-lg">
                        <div className="text-[11px] text-slate-500">Est. Cost (USD)</div>
                        <div className="text-lg font-bold text-primary tabular-nums">
                          ${usage.totalEstimatedCost.toFixed(4)}
                        </div>
                      </div>
                    </div>
                    <div className="space-y-1.5">
                      <h4 className="text-xs font-bold text-primary">Recent AI Operations</h4>
                      {usage.recentRecords.length === 0 ? (
                        <p className="text-xs text-slate-500">
                          No recorded AI calls (Gemini / Groq) for this workspace yet.
                        </p>
                      ) : (
                        <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 text-xs">
                          {usage.recentRecords.slice(0, 15).map(rec => (
                            <div
                              key={rec.id}
                              className="px-3 py-2 flex items-center justify-between gap-2"
                            >
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 text-[10px] font-bold uppercase">
                                  {rec.provider || (/^gemini-/i.test(rec.model) ? 'gemini' : 'groq')}
                                </span>
                                <span className="font-semibold text-primary">{rec.operation}</span>
                                <span className="text-slate-400 font-mono text-[11px]">{rec.model}</span>
                              </div>
                              <div className="tabular-nums text-slate-600">
                                {rec.inputTokens} in / {rec.outputTokens} out
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="text-xs text-slate-500">Loading AI usage summary...</div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
