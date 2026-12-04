import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CloudUpload,
  Database,
  Loader2,
  X,
} from 'lucide-react';
import type { CourseProject, CourseTemplate } from '../types';
import {
  apiFetch,
  compactProjectForCloudPayload,
  parseApiJson,
  utf8ByteLength,
} from '../utils/apiClient';
import { filterEligibleLocalMigrationData } from '../utils/localMigration';
import { stampLocalBackupCompanyOwnership } from '../hooks/useV2Store';

interface LocalMigrationModalProps {
  isOpen: boolean;
  activeCompanyId: string;
  companyName: string;
  cloudProjects: CourseProject[];
  cloudTemplates: CourseTemplate[];
  readLocalBackup: () => Promise<{ projects: CourseProject[]; customTemplates: CourseTemplate[] }>;
  onClose: () => void;
  onMigrationComplete: () => Promise<void>;
}

export const LocalMigrationModal: React.FC<LocalMigrationModalProps> = ({
  isOpen,
  activeCompanyId,
  companyName,
  cloudProjects,
  cloudTemplates,
  readLocalBackup,
  onClose,
  onMigrationComplete,
}) => {
  const [localProjects, setLocalProjects] = useState<CourseProject[]>([]);
  const [localTemplates, setLocalTemplates] = useState<CourseTemplate[]>([]);
  const [loadingLocal, setLoadingLocal] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [progressLabel, setProgressLabel] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<{
    migratedCourses: number;
    skippedCourses: number;
    migratedTemplates: number;
    skippedTemplates: number;
    trimmedCourses: number;
  } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setLoadingLocal(true);
    setErrorMsg(null);
    setResult(null);
    setProgressLabel(null);
    readLocalBackup()
      .then(data => {
        const eligible = filterEligibleLocalMigrationData({
          localProjects: data.projects || [],
          localTemplates: data.customTemplates || [],
          cloudProjects,
          cloudTemplates,
          targetCompanyId: activeCompanyId,
        });
        setLocalProjects(eligible.projects);
        setLocalTemplates(eligible.customTemplates);
      })
      .catch(() => {
        setErrorMsg('Could not read local browser IndexedDB/localStorage data.');
      })
      .finally(() => setLoadingLocal(false));
  }, [isOpen, activeCompanyId, cloudProjects, cloudTemplates, readLocalBackup]);

  if (!isOpen) return null;

  const handleMigrate = async () => {
    setMigrating(true);
    setErrorMsg(null);
    setProgressLabel(null);

    let migratedCourses = 0;
    let skippedCourses = 0;
    let migratedTemplates = 0;
    let skippedTemplates = 0;
    let trimmedCourses = 0;
    const processedProjectIds: string[] = [];
    const processedTemplateIds: string[] = [];

    try {
      // 1. Migrate custom templates first (individually to stay well under request size limits)
      for (let i = 0; i < localTemplates.length; i++) {
        const tpl = localTemplates[i];
        setProgressLabel(`Migrating custom template ${i + 1} of ${localTemplates.length}...`);
        const templatePayload = JSON.stringify({
          projects: [],
          customTemplates: [tpl],
        });
        if (utf8ByteLength(templatePayload) > 3_800_000) {
          throw new Error(
            `Custom template "${tpl?.name || i + 1}" exceeds the 4.5 MB Vercel request limit even on its own.`
          );
        }
        const res = await apiFetch('/api/v2/courses/migrate-local', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: templatePayload,
        });
        const data = await parseApiJson<any>(res);
        if (!res.ok || !data.success) {
          throw new Error(data.error || 'Template migration failed.');
        }
        migratedTemplates += Number(data.migratedTemplates || 0);
        skippedTemplates += Number(data.skippedTemplates || 0);
        if (tpl.id) processedTemplateIds.push(tpl.id);
        if (tpl.localSourceId) processedTemplateIds.push(tpl.localSourceId);
      }

      // 2. Migrate each course individually and compact oversized version snapshots/attachments
      for (let i = 0; i < localProjects.length; i++) {
        const proj = localProjects[i];
        const title = proj?.brief?.title ? ` ("${proj.brief.title}")` : '';
        setProgressLabel(`Migrating course ${i + 1} of ${localProjects.length}${title}...`);

        const { project: compacted, trimmed } = compactProjectForCloudPayload(proj, 2_800_000);
        if (trimmed) trimmedCourses += 1;

        const coursePayload = JSON.stringify({
          projects: [compacted],
          customTemplates: [],
        });
        if (utf8ByteLength(coursePayload) > 3_800_000) {
          throw new Error(
            `Course ${i + 1}${title} still exceeds the 4.5 MB Vercel upload limit after compacting attachments and version history.`
          );
        }

        const res = await apiFetch('/api/v2/courses/migrate-local', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: coursePayload,
        });
        const data = await parseApiJson<any>(res);
        if (!res.ok || !data.success) {
          throw new Error(data.error || `Failed migrating course ${i + 1}${title}.`);
        }
        migratedCourses += Number(data.migratedCourses || 0);
        skippedCourses += Number(data.skippedCourses || 0);
        if (proj.id) processedProjectIds.push(proj.id);
        if (proj.localSourceId) processedProjectIds.push(proj.localSourceId);
      }

      if (processedProjectIds.length > 0 || processedTemplateIds.length > 0) {
        await stampLocalBackupCompanyOwnership(
          activeCompanyId,
          processedProjectIds,
          processedTemplateIds
        );
      }

      setProgressLabel(null);
      setResult({
        migratedCourses,
        skippedCourses,
        migratedTemplates,
        skippedTemplates,
        trimmedCourses,
      });
      await onMigrationComplete();
    } catch (err: any) {
      if (processedProjectIds.length > 0 || processedTemplateIds.length > 0) {
        await stampLocalBackupCompanyOwnership(
          activeCompanyId,
          processedProjectIds,
          processedTemplateIds
        ).catch(() => {});
      }
      setProgressLabel(null);
      setErrorMsg(err?.message || 'Migration failed.');
      if (migratedCourses > 0 || migratedTemplates > 0) {
        await onMigrationComplete().catch(() => {});
      }
    } finally {
      setMigrating(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl border border-slate-200 border-t-[3px] border-t-accent max-w-lg w-full shadow-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Database className="w-5 h-5 text-accent-ink" />
            <h2 className="text-base font-bold text-primary">
              Migrate Local Courses to Cloud
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-4 text-xs">
          <p className="text-slate-600 leading-relaxed">
            Safely copy existing courses and custom templates stored in this browser (IndexedDB /
            localStorage) into <strong>{companyName}</strong>. Local browser copies are preserved
            intact, and already-migrated items are skipped automatically to avoid duplicates.
          </p>

          {loadingLocal ? (
            <div className="flex items-center gap-2 text-slate-500">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Scanning local browser storage...</span>
            </div>
          ) : (
            <div className="p-4 bg-surface border border-slate-200 rounded-lg space-y-2">
              <div className="flex justify-between">
                <span className="text-slate-600">Local Course Projects Found:</span>
                <strong className="text-primary tabular-nums">{localProjects.length}</strong>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-600">Local Custom Templates Found:</span>
                <strong className="text-primary tabular-nums">{localTemplates.length}</strong>
              </div>
            </div>
          )}

          {progressLabel && (
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-slate-700 flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin text-accent-ink shrink-0" />
              <span className="truncate">{progressLabel}</span>
            </div>
          )}

          {errorMsg && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-red-700 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {result && (
            <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-lg text-emerald-800 space-y-1">
              <div className="font-bold flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                <span>Migration Complete</span>
              </div>
              <div>
                Migrated {result.migratedCourses} course(s) ({result.skippedCourses} already in cloud skipped).
              </div>
              <div>
                Migrated {result.migratedTemplates} template(s) ({result.skippedTemplates} skipped).
              </div>
              {result.trimmedCourses > 0 && (
                <div className="text-emerald-700/90 pt-0.5">
                  {result.trimmedCourses} large course(s) had redundant local version snapshots compacted to fit cloud upload limits while preserving full course content.
                </div>
              )}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg border border-slate-200 text-slate-700 font-semibold cursor-pointer"
            >
              Close
            </button>
            <button
              type="button"
              disabled={migrating || loadingLocal || (localProjects.length === 0 && localTemplates.length === 0)}
              onClick={() => void handleMigrate()}
              className="px-4 py-2 rounded-lg bg-primary hover:bg-primary-dark disabled:opacity-50 text-primary-contrast font-bold flex items-center gap-1.5 cursor-pointer"
            >
              {migrating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CloudUpload className="w-3.5 h-3.5 text-accent" />}
              <span>{migrating ? 'Migrating...' : 'Migrate to Cloud Workspace'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
