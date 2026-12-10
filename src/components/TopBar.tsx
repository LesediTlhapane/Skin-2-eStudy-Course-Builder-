import React, { useEffect, useState } from 'react';
import {
  Activity,
  Building2,
  ChevronDown,
  CloudUpload,
  LogOut,
  Plus,
  Settings,
  User,
} from 'lucide-react';
import type {
  AiUsageStatsReport,
  CompanyMembership,
  CompanyRole,
  CompanyWorkspace,
  CourseProject,
  UserProfile,
} from '../types';
import type { AppRoute } from '../hooks/useV2Store';
import { BrandLogo } from './BrandLogo';
import { getRolePermissions } from '../utils/rbac';
import { fetchAiUsageStats } from '../utils/apiClient';

interface TopBarProps {
  route: AppRoute;
  activeProject: CourseProject | null;
  activeCompany?: CompanyWorkspace | null;
  activeRole?: CompanyRole | null;
  profile?: UserProfile | null;
  memberships?: CompanyMembership[];
  pendingLocalMigrationCount?: number;
  onNavigate: (route: AppRoute) => void;
  onOpenNewCourse: () => void;
  onSwitchCompany?: (companyId: string) => void;
  onOpenCompanySettings?: () => void;
  onOpenUsageMonitor?: () => void;
  onOpenLocalMigration?: () => void;
  onSignOut?: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  route,
  activeProject,
  activeCompany,
  activeRole,
  profile,
  memberships = [],
  pendingLocalMigrationCount = 0,
  onNavigate,
  onOpenNewCourse,
  onSwitchCompany,
  onOpenCompanySettings,
  onOpenUsageMonitor,
  onOpenLocalMigration,
  onSignOut,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [usageStats, setUsageStats] = useState<AiUsageStatsReport | null>(null);
  const perms = getRolePermissions(activeRole);

  useEffect(() => {
    if (!profile || !onOpenUsageMonitor) return;
    let cancelled = false;
    const loadStats = () => {
      void fetchAiUsageStats()
        .then(stats => {
          if (!cancelled && stats) setUsageStats(stats);
        })
        .catch(() => {});
    };
    loadStats();
    const onFocus = () => loadStats();
    window.addEventListener('focus', onFocus);
    const interval = window.setInterval(loadStats, 60000);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', onFocus);
      window.clearInterval(interval);
    };
  }, [profile, onOpenUsageMonitor, activeCompany?.id]);

  const primaryColour = activeCompany?.primaryColour || '#052B66';
  const secondaryColour = activeCompany?.secondaryColour || '#45CC42';

  return (
    <header
      className="sticky top-0 z-30 bg-white border-b border-slate-200 px-4 sm:px-6 h-16 flex items-center justify-between gap-4 sm:gap-6"
      style={{ borderTop: '3px solid var(--brand-secondary)' }}
    >
      {/* Zone 1: Brand Title */}
      <button
        type="button"
        onClick={() => onNavigate('dashboard')}
        className="flex items-center gap-3 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-primary rounded"
      >
        <BrandLogo
          size="md"
          companyName={activeCompany?.companyName}
          logoUrl={activeCompany?.logoUrl}
          primaryColour={primaryColour}
          secondaryColour={secondaryColour}
        />
      </button>

      {/* Zone 2: Clean Single-Line Nav Links */}
      <nav className="flex items-center gap-2 sm:gap-3 overflow-x-auto">
        <button
          type="button"
          onClick={() => onNavigate('dashboard')}
          className={`px-2.5 py-1.5 rounded-md text-sm font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
            route === 'dashboard'
              ? 'bg-accent-tint text-primary border-b-2 border-accent'
              : 'text-slate-600 hover:text-primary hover:bg-slate-50'
          }`}
        >
          Dashboard
        </button>
        <button
          type="button"
          onClick={() => onNavigate('templates')}
          className={`px-2.5 py-1.5 rounded-md text-sm font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
            route === 'templates'
              ? 'bg-accent-tint text-primary border-b-2 border-accent'
              : 'text-slate-600 hover:text-primary hover:bg-slate-50'
          }`}
        >
          Templates
        </button>
        {activeProject && (
          <button
            type="button"
            onClick={() => onNavigate('workspace')}
            className={`px-2.5 py-1.5 rounded-md text-sm font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer max-w-[200px] truncate ${
              route === 'workspace'
                ? 'bg-accent-tint text-primary border-b-2 border-accent'
                : 'text-slate-600 hover:text-primary hover:bg-slate-50'
            }`}
          >
            Workspace: {activeProject.brief.title || 'Untitled'}
          </button>
        )}
      </nav>

      {/* Zone 3: Company Switcher, New Course, Account Menu */}
      <div className="flex items-center gap-2.5 shrink-0">
        {memberships.length > 1 && activeCompany && onSwitchCompany && (
          <div className="hidden xl:flex items-center gap-1.5 bg-surface border border-slate-200 hover:border-accent-border rounded-lg px-2 py-1.5 transition-colors">
            <Building2 className="w-3.5 h-3.5 text-accent-ink" />
            <select
              aria-label="Switch Company Workspace"
              value={activeCompany.id}
              onChange={e => onSwitchCompany(e.target.value)}
              className="text-xs font-semibold text-primary bg-transparent focus:outline-none max-w-[140px] truncate cursor-pointer"
            >
              {memberships.map(m => (
                <option key={m.companyId} value={m.companyId}>
                  {m.company?.companyName || m.companyId}
                </option>
              ))}
            </select>
          </div>
        )}

        {profile && onOpenUsageMonitor && (
          <button
            type="button"
            onClick={onOpenUsageMonitor}
            title={
              usageStats?.providerOrchestration?.statusBanner ||
              'Multi-Provider AI Usage (Gemini Flash Primary + Groq Secondary), Failover & Rate-Limit Monitor'
            }
            className={`hidden md:flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer transition-colors ${
              usageStats?.providerOrchestration?.allProvidersUnavailable ||
              usageStats?.thresholds.currentLevel === 'critical_95'
                ? 'bg-red-50 border-red-300 text-red-800 hover:bg-red-100'
                : usageStats?.providerOrchestration?.failoverActive ||
                  usageStats?.thresholds.currentLevel === 'elevated_85'
                ? 'bg-orange-50 border-orange-300 text-orange-800 hover:bg-orange-100'
                : usageStats?.thresholds.currentLevel === 'warning_70'
                ? 'bg-amber-50 border-amber-300 text-amber-900 hover:bg-amber-100'
                : 'bg-surface border-slate-200 hover:border-accent-border text-primary'
            }`}
          >
            <Activity className="w-3.5 h-3.5 text-accent-ink shrink-0" />
            <span className="tabular-nums">
              {usageStats?.providerOrchestration?.allProvidersUnavailable
                ? 'AI Unavailable'
                : usageStats?.providerOrchestration?.failoverActive
                ? 'AI Failover'
                : usageStats
                ? `${usageStats.totalTokensToday.toLocaleString()} tok`
                : 'AI Usage'}
            </span>
          </button>
        )}

        {perms.canCreateOrDeleteCourse && (
          <button
            type="button"
            onClick={onOpenNewCourse}
            className="px-3.5 py-2 rounded-lg bg-accent hover:bg-accent-dark text-accent-contrast text-xs font-bold flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer shadow-xs"
          >
            <Plus className="w-4 h-4" />
            <span>New Course</span>
          </button>
        )}

        {profile && (
          <div className="relative">
            <button
              type="button"
              onClick={() => setMenuOpen(v => !v)}
              className="px-2.5 py-1.5 rounded-lg border border-slate-200 hover:border-accent-border bg-surface text-xs font-semibold text-primary flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <User className="w-3.5 h-3.5 text-accent-ink" />
              <span className="hidden sm:inline max-w-[110px] truncate">
                {profile.fullName || profile.email}
              </span>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
            </button>

            {menuOpen && (
              <>
                <div
                  className="fixed inset-0 z-40"
                  onClick={() => setMenuOpen(false)}
                />
                <div className="absolute right-0 mt-1.5 w-64 bg-white border border-slate-200 rounded-xl shadow-lg z-50 py-1.5 text-xs overflow-hidden">
                  <div className="px-3.5 py-2 border-b border-slate-100 bg-accent-tint/50">
                    <div className="font-bold text-primary truncate">
                      {profile.fullName || 'Workspace User'}
                    </div>
                    <div className="text-slate-500 truncate">{profile.email}</div>
                    {activeCompany && (
                      <div className="mt-1 text-[11px] font-semibold text-accent-ink">
                        {activeCompany.companyName} · {activeRole}
                      </div>
                    )}
                  </div>

                  {memberships.length > 1 && activeCompany && onSwitchCompany && (
                    <div className="px-3.5 py-2 border-b border-slate-100 xl:hidden">
                      <div className="text-[11px] font-semibold text-slate-500 mb-1">
                        Switch Workspace
                      </div>
                      <select
                        value={activeCompany.id}
                        onChange={e => {
                          onSwitchCompany(e.target.value);
                          setMenuOpen(false);
                        }}
                        className="w-full px-2 py-1 border border-slate-200 rounded text-xs"
                      >
                        {memberships.map(m => (
                          <option key={m.companyId} value={m.companyId}>
                            {m.company?.companyName || m.companyId}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {onOpenCompanySettings && (
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onOpenCompanySettings();
                      }}
                      className="w-full px-3.5 py-2 text-left hover:bg-accent-tint/50 flex items-center gap-2 text-slate-700 font-medium cursor-pointer"
                    >
                      <Settings className="w-3.5 h-3.5 text-accent-ink" />
                      <span>Organisation Branding & Team</span>
                    </button>
                  )}

                  {onOpenUsageMonitor && (
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onOpenUsageMonitor();
                      }}
                      className="w-full px-3.5 py-2 text-left hover:bg-accent-tint/50 flex items-center gap-2 text-slate-700 font-medium cursor-pointer"
                    >
                      <Activity className="w-3.5 h-3.5 text-accent-ink" />
                      <span>AI Usage & Rate-Limit Monitor</span>
                    </button>
                  )}

                  {perms.canCreateOrDeleteCourse && pendingLocalMigrationCount > 0 && onOpenLocalMigration && (
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onOpenLocalMigration();
                      }}
                      className="w-full px-3.5 py-2 text-left hover:bg-accent-tint/50 flex items-center justify-between gap-2 text-slate-700 font-medium cursor-pointer"
                    >
                      <span className="flex items-center gap-2">
                        <CloudUpload className="w-3.5 h-3.5 text-primary" />
                        <span>Migrate Local Courses</span>
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-bold text-[10px]">
                        {pendingLocalMigrationCount}
                      </span>
                    </button>
                  )}

                  {onSignOut && (
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onSignOut();
                      }}
                      className="w-full px-3.5 py-2 text-left hover:bg-red-50 flex items-center gap-2 text-red-700 font-semibold border-t border-slate-100 mt-1 cursor-pointer"
                    >
                      <LogOut className="w-3.5 h-3.5" />
                      <span>Sign Out</span>
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </header>
  );
};
