import { useEffect, useLayoutEffect, useState } from 'react';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { useTenant } from './context/TenantContext';
import { useV2Store } from './hooks/useV2Store';
import { readLocalBackupSnapshot } from './hooks/useV2Store';
import { TopBar } from './components/TopBar';
import { Dashboard } from './components/Dashboard';
import { TemplateStudio } from './components/TemplateStudio';
import { CourseWorkspace } from './components/CourseWorkspace';
import { CreateCourseModal } from './components/CreateCourseModal';
import { AuthScreens } from './components/auth/AuthScreens';
import { CompanySettingsModal } from './components/CompanySettingsModal';
import { LocalMigrationModal } from './components/LocalMigrationModal';
import { PageScrollRail, scrollPageToPosition } from './components/PageScrollRail';

import { getRolePermissions } from './utils/rbac';
import {
  BACKGROUND_ROTATION_INTERVAL_MS,
  getBackgroundAssetSrc,
  getNextBackgroundAssetId,
  type BackgroundAssetId,
} from './utils/brandTheme';

export default function App() {
  const {
    isClientSupabaseConfigured,
    isInitializing,
    isTenantLoading,
    hasLoadedTenantContext,
    authError,
    session,
    accessToken,
    profile,
    memberships,
    activeCompany,
    activeRole,
    activeGovernanceRoles,
    isPasswordRecoveryMode,
    isPasswordSetupMode,
    workspaceNotice,
    setWorkspaceNotice,
    backgroundSettings,
    setActiveCompanyId,
    signOut,
  } = useTenant();

  const store = useV2Store({
    companyId: activeCompany?.id || null,
    accessToken,
    isCloudMode: Boolean(session && activeCompany),
    isCloudAuthEnabled: isClientSupabaseConfigured,
  });

  const [isNewCourseModalOpen, setIsNewCourseModalOpen] = useState(false);
  const [preselectedTemplateId, setPreselectedTemplateId] = useState<string | undefined>(undefined);
  const [isCompanySettingsOpen, setIsCompanySettingsOpen] = useState(false);
  const [companySettingsTab, setCompanySettingsTab] = useState<'branding' | 'team' | 'usage'>('branding');
  const [isLocalMigrationOpen, setIsLocalMigrationOpen] = useState(false);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<{
    label: string;
    proceed: () => void | Promise<void>;
  } | null>(null);
  const [isFlushingBeforeLeave, setIsFlushingBeforeLeave] = useState(false);

  const perms = getRolePermissions(activeRole, activeGovernanceRoles);
  const needsUnsavedGuard =
    !perms.isReadOnly &&
    (store.hasUnsavedChanges || store.saveState === 'saving' || Boolean(store.saveError));

  const runWithUnsavedGuard = (label: string, proceed: () => void | Promise<void>) => {
    if (needsUnsavedGuard) {
      setPendingLeaveAction({ label, proceed });
      return;
    }
    void proceed();
  };

  const [activeBackgroundId, setActiveBackgroundId] = useState<BackgroundAssetId>(
    backgroundSettings.imageId
  );

  useEffect(() => {
    setActiveBackgroundId(backgroundSettings.imageId);
  }, [backgroundSettings.imageId, activeCompany?.id]);

  const shouldAutoRotateBackground = Boolean(
    session &&
      activeCompany &&
      !isPasswordRecoveryMode &&
      !isPasswordSetupMode &&
      !isCompanySettingsOpen &&
      backgroundSettings.imageId !== 'none' &&
      backgroundSettings.autoRotate !== false
  );

  useEffect(() => {
    if (!shouldAutoRotateBackground) return;
    const timer = setInterval(() => {
      setActiveBackgroundId(prev => getNextBackgroundAssetId(prev));
    }, BACKGROUND_ROTATION_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [shouldAutoRotateBackground]);

  useEffect(() => {
    if (!shouldAutoRotateBackground || typeof Image === 'undefined') return;
    const nextSrc = getBackgroundAssetSrc(getNextBackgroundAssetId(activeBackgroundId));
    if (nextSrc) {
      const preload = new Image();
      preload.src = nextSrc;
    }
  }, [shouldAutoRotateBackground, activeBackgroundId]);

  useLayoutEffect(() => {
    scrollPageToPosition('top', 'auto');
  }, [store.route, store.activeProject?.id]);

  useEffect(() => {
    scrollPageToPosition('top', 'auto');
    let rafId: number | undefined;
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => scrollPageToPosition('top', 'auto'));
    }
    const timerId = window.setTimeout(() => scrollPageToPosition('top', 'auto'), 80);
    return () => {
      if (rafId !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      window.clearTimeout(timerId);
    };
  }, [store.route, store.activeProject?.id]);

  const isLoadingCompanyWorkspace = Boolean(
    session &&
      !activeCompany &&
      !isPasswordRecoveryMode &&
      !isPasswordSetupMode &&
      (isTenantLoading || (!hasLoadedTenantContext && !authError))
  );

  if (isInitializing || isLoadingCompanyWorkspace) {
    return (
      <div className="min-h-screen bg-surface flex items-center justify-center p-6">
        <div className="flex items-center gap-2.5 text-sm font-semibold text-primary">
          <Loader2 className="w-5 h-5 animate-spin text-accent-ink" />
          <span>
            {isLoadingCompanyWorkspace
              ? 'Loading your company workspace...'
              : 'Loading your workspace...'}
          </span>
        </div>
      </div>
    );
  }

  if (!session || !activeCompany || isPasswordRecoveryMode || isPasswordSetupMode) {
    return <AuthScreens />;
  }

  const activeTemplate = store.activeProject
    ? store.allTemplates.find(t => t.id === store.activeProject?.templateId)
    : undefined;
  const effectiveBackgroundId = isCompanySettingsOpen
    ? backgroundSettings.imageId
    : activeBackgroundId;
  const backgroundSrc = getBackgroundAssetSrc(effectiveBackgroundId);
  const backgroundOpacity =
    effectiveBackgroundId === 'none'
      ? 0
      : Math.max(0, Math.min(40, backgroundSettings.opacity)) / 100;

  return (
    <div className="relative min-h-screen bg-surface text-slate-900 flex flex-col">
      {backgroundSrc && backgroundOpacity > 0 && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 z-0 overflow-hidden print:hidden"
        >
          <img
            src={backgroundSrc}
            alt=""
            referrerPolicy="no-referrer"
            onError={e => {
              (e.currentTarget as HTMLImageElement).style.display = 'none';
            }}
            className="w-full h-full object-cover object-center transition-opacity duration-500"
            style={{ opacity: backgroundOpacity }}
          />
        </div>
      )}
      <div className="relative z-10 flex-1 flex flex-col">
      <TopBar
        route={store.route}
        activeProject={store.activeProject}
        activeCompany={activeCompany}
        activeRole={activeRole}
        profile={profile}
        memberships={memberships}
        pendingLocalMigrationCount={store.pendingLocalMigrationCount}
        onNavigate={nextRoute => {
          if (nextRoute === store.route) return;
          if (store.route === 'workspace' && nextRoute !== 'workspace') {
            runWithUnsavedGuard(`switch to ${nextRoute}`, () => store.setRoute(nextRoute));
            return;
          }
          store.setRoute(nextRoute);
        }}
        onOpenNewCourse={() => {
          if (!perms.canCreateOrDeleteCourse) return;
          setPreselectedTemplateId(undefined);
          setIsNewCourseModalOpen(true);
        }}
        onSwitchCompany={companyId => {
          if (companyId === activeCompany.id) return;
          runWithUnsavedGuard('switch company workspace', () => setActiveCompanyId(companyId));
        }}
        onOpenCompanySettings={() => {
          setCompanySettingsTab('branding');
          setIsCompanySettingsOpen(true);
        }}
        onOpenUsageMonitor={() => {
          setCompanySettingsTab('usage');
          setIsCompanySettingsOpen(true);
        }}
        onOpenLocalMigration={() => {
          if (!perms.canCreateOrDeleteCourse) return;
          setIsLocalMigrationOpen(true);
        }}
        onSignOut={() => {
          runWithUnsavedGuard('sign out', async () => {
            await store.flushSaveNow().catch(() => {});
            await signOut();
          });
        }}
      />

      {pendingLeaveAction && (
        <div className="bg-amber-50 border-b border-amber-300 px-4 sm:px-6 py-2.5 text-xs text-amber-950 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
            <span>
              <strong>Unsaved changes detected:</strong>{' '}
              {store.saveError
                ? 'Your latest course edits failed to sync to the cloud. Save now or continue using your local browser backup before you'
                : 'Your active course still has unsynced edits. Save now before you'}{' '}
              {pendingLeaveAction.label}.
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={isFlushingBeforeLeave}
              onClick={() => {
                void (async () => {
                  setIsFlushingBeforeLeave(true);
                  try {
                    const ok = await store.flushSaveNow();
                    if (ok !== false) {
                      const action = pendingLeaveAction.proceed;
                      setPendingLeaveAction(null);
                      await action();
                    }
                  } finally {
                    setIsFlushingBeforeLeave(false);
                  }
                })();
              }}
              className="px-2.5 py-1 rounded bg-primary text-primary-contrast font-semibold cursor-pointer disabled:opacity-60"
            >
              {isFlushingBeforeLeave ? 'Saving...' : 'Save & Continue'}
            </button>
            <button
              type="button"
              onClick={() => {
                const action = pendingLeaveAction.proceed;
                setPendingLeaveAction(null);
                void action();
              }}
              className="px-2.5 py-1 rounded border border-amber-400 bg-white text-amber-950 font-semibold cursor-pointer"
            >
              Continue (Keep Local Backup)
            </button>
            <button
              type="button"
              onClick={() => setPendingLeaveAction(null)}
              className="px-2 py-1 text-amber-800 hover:text-amber-950 font-semibold cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {store.saveError && (
        <div className="bg-red-50 border-b border-red-200 px-4 sm:px-6 py-2.5 text-xs text-red-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
            <span>{store.saveError}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void store.flushSaveNow()}
              className="px-2.5 py-1 rounded bg-red-700 hover:bg-red-800 text-white font-semibold cursor-pointer"
            >
              Retry Save
            </button>
            <button
              type="button"
              onClick={store.clearSaveError}
              aria-label="Dismiss save error"
              className="p-1 text-red-700 hover:text-red-900 cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {store.recoveryNotice && (
        <div className="bg-emerald-50 border-b border-emerald-200 px-4 sm:px-6 py-2.5 text-xs text-emerald-900 flex items-center justify-between gap-3">
          <span>{store.recoveryNotice}</span>
          <button
            type="button"
            onClick={store.clearRecoveryNotice}
            aria-label="Dismiss recovery notice"
            className="p-1 text-emerald-700 hover:text-emerald-900 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {store.pendingRecoveryDrafts.map(draft => (
        <div
          key={draft.recoveryKey}
          className="bg-amber-50 border-b border-amber-200 px-4 sm:px-6 py-2.5 text-xs text-amber-950 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>
              Unsaved local draft found for{' '}
              <strong>{draft.project.brief.title || 'Untitled Course'}</strong> (saved locally{' '}
              {new Date(draft.savedOfflineAt).toLocaleString()}).{' '}
              {draft.lastSyncError || 'Cloud version changed while offline.'}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => store.restoreRecoveryDraft(draft.projectId)}
              className="px-2.5 py-1 rounded bg-primary text-primary-contrast font-semibold cursor-pointer"
            >
              Restore &amp; Sync Draft
            </button>
            <button
              type="button"
              onClick={() => store.discardRecoveryDraft(draft.projectId)}
              className="px-2.5 py-1 rounded border border-amber-300 bg-white text-amber-900 font-semibold cursor-pointer"
            >
              Keep Cloud Version
            </button>
          </div>
        </div>
      ))}

      {workspaceNotice && (
        <div className="bg-amber-50 border-b border-amber-200 px-4 sm:px-6 py-2.5 text-xs text-amber-900 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>{workspaceNotice}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                setWorkspaceNotice(null);
                setIsCompanySettingsOpen(true);
              }}
              className="px-2.5 py-1 rounded bg-primary text-primary-contrast font-semibold cursor-pointer"
            >
              Open Branding Settings
            </button>
            <button
              type="button"
              onClick={() => setWorkspaceNotice(null)}
              aria-label="Dismiss notice"
              className="p-1 text-amber-700 hover:text-amber-900 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {store.route === 'dashboard' &&
        (!store.isLoaded && store.projects.length === 0 && store.hasRestorableSessionCourse ? (
          <main className="flex-1 flex items-center justify-center p-8">
            <div className="bg-white/95 border border-slate-200 rounded-xl px-6 py-5 shadow-xs flex items-center gap-3 text-sm font-semibold text-primary">
              <Loader2 className="w-5 h-5 animate-spin text-accent-ink shrink-0" />
              <span>Restoring your course workspace...</span>
            </div>
          </main>
        ) : (
          <Dashboard
            projects={store.projects}
            templates={store.allTemplates}
            activeCompany={activeCompany}
            activeRole={activeRole}
            isLoading={!store.isLoaded}
            pendingLocalMigrationCount={store.pendingLocalMigrationCount}
            onOpenLocalMigration={() => {
              if (perms.canCreateOrDeleteCourse) setIsLocalMigrationOpen(true);
            }}
            onOpenProject={id => store.openProject(id)}
            onCreateNewCourse={() => {
              if (!perms.canCreateOrDeleteCourse) return;
              setPreselectedTemplateId(undefined);
              setIsNewCourseModalOpen(true);
            }}
            onDuplicateProject={store.duplicateProject}
            onDeleteProject={store.deleteProject}
            onOpenTemplates={() => store.setRoute('templates')}
            onExportWorkspace={() => store.exportWorkspaceJson(activeCompany)}
            onImportWorkspace={store.importWorkspaceJson}
          />
        ))}

      {store.route === 'templates' && (
        <TemplateStudio
          templates={store.allTemplates}
          activeCompany={activeCompany}
          activeRole={activeRole}
          selectedProvider={store.selectedProvider}
          selectedModel={store.selectedModel}
          onSaveTemplate={store.saveTemplate}
          onDuplicateTemplate={store.duplicateTemplate}
          onDeleteTemplate={store.deleteTemplate}
          onUseTemplate={tplId => {
            if (!perms.canCreateOrDeleteCourse) return;
            setPreselectedTemplateId(tplId);
            setIsNewCourseModalOpen(true);
          }}
          onCreateCourseFromFilledDoc={
            perms.canCreateOrDeleteCourse ? project => store.createProject(project) : undefined
          }
        />
      )}

      {store.route === 'workspace' && store.activeProject && (
        <CourseWorkspace
          project={store.activeProject}
          activeCompany={activeCompany}
          companyName={activeCompany.companyName}
          template={activeTemplate}
          activeRole={activeRole}
          activeGovernanceRoles={activeGovernanceRoles}
          currentUserId={profile?.id}
          currentUserName={profile?.fullName || profile?.email}
          saveState={store.saveState}
          lastSavedAt={store.lastSavedAt}
          saveError={store.saveError}
          hasUnsavedChanges={store.hasUnsavedChanges}
          selectedProvider={store.selectedProvider}
          selectedModel={store.selectedModel}
          onBackToDashboard={() => store.setRoute('dashboard')}
          onFlushSaveNow={store.flushSaveNow}
          onLoadVersions={store.loadCourseVersions}
          onSyncServerProject={store.syncProjectFromServer}
          onOpenTeamSettings={() => {
            setCompanySettingsTab('team');
            setIsCompanySettingsOpen(true);
          }}
          onUpdateProject={(updater, snapshot) => {
            if (perms.isReadOnly) return;
            store.updateProject(store.activeProject!.id, updater, snapshot);
          }}
          onRestoreVersion={snapshotId => {
            if (perms.isReadOnly) return;
            store.restoreProjectVersion(store.activeProject!.id, snapshotId);
          }}
        />
      )}

      {perms.canCreateOrDeleteCourse && (
        <CreateCourseModal
          isOpen={isNewCourseModalOpen}
          templates={store.allTemplates}
          activeCompany={activeCompany}
          selectedProvider={store.selectedProvider}
          selectedModel={store.selectedModel}
          initialTemplateId={preselectedTemplateId}
          onClose={() => setIsNewCourseModalOpen(false)}
          onCreateProject={store.createProject}
        />
      )}

      <CompanySettingsModal
        isOpen={isCompanySettingsOpen}
        initialTab={companySettingsTab}
        onClose={() => setIsCompanySettingsOpen(false)}
      />

      {perms.canCreateOrDeleteCourse && (
        <LocalMigrationModal
          isOpen={isLocalMigrationOpen}
          activeCompanyId={activeCompany.id}
          companyName={activeCompany.companyName}
          cloudProjects={store.projects}
          cloudTemplates={store.customTemplates}
          readLocalBackup={readLocalBackupSnapshot}
          onClose={() => setIsLocalMigrationOpen(false)}
          onMigrationComplete={store.reloadCloudWorkspace}
        />
      )}
      <PageScrollRail />
      </div>
    </div>
  );
}
