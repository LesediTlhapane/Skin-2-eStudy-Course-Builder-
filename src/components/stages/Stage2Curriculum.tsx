import React, { useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  AIProvider,
  CourseProject,
  CurriculumModulePlan,
} from '../../types';
import {
  apiFetchWithAiBackup,
  compactSourcesForApi,
  formatAiErrorMessage,
} from '../../utils/apiClient';
import { generateUniqueId } from '../../utils/id';
import { computeDurationValidation } from '../../utils/validationChecks';
import { applyStageTransitionHygiene } from '../../utils/stageTransitionHygiene';

interface Stage2CurriculumProps {
  project: CourseProject;
  readOnly?: boolean;
  selectedProvider: AIProvider;
  selectedModel: string;
  onUpdateProject: (
    updater: (prev: CourseProject) => CourseProject,
    snapshot?: { trigger: 'stage_approval' | 'ai_generation'; summary: string }
  ) => void;
  onApproveAndContinue: () => void;
}

export const Stage2Curriculum: React.FC<Stage2CurriculumProps> = ({
  project,
  readOnly = false,
  selectedProvider,
  selectedModel,
  onUpdateProject,
  onApproveAndContinue,
}) => {
  const [desiredCount, setDesiredCount] = useState<string>('');
  const [isProposing, setIsProposing] = useState(false);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [isAuditing, setIsAuditing] = useState(false);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const proposeInFlightRef = useRef(false);
  const auditInFlightRef = useRef(false);

  const curriculum = project.curriculum;

  const updateCurriculum = (patch: Partial<typeof curriculum>) => {
    onUpdateProject(prev => ({
      ...prev,
      curriculum: {
        ...prev.curriculum,
        ...patch,
        approval: { approved: false },
      },
    }));
  };

  const handleProposeCurriculum = async (confirmed = false) => {
    if (proposeInFlightRef.current) return;
    if (curriculum.modules.length > 0 && !confirmed) {
      setConfirmOverwrite(true);
      return;
    }
    proposeInFlightRef.current = true;
    setConfirmOverwrite(false);
    setIsProposing(true);
    setErrorMsg(null);
    setBackupNotice(null);
    try {
      const { res, data, usedBackupModel } = await apiFetchWithAiBackup<any>(
        '/api/v2/curriculum/propose',
        {
          brief: project.brief,
          sources: compactSourcesForApi(project.sources),
          desiredModuleCount: desiredCount ? Number(desiredCount) : undefined,
          existingModules: curriculum.modules.length > 0 ? curriculum.modules : undefined,
          provider: selectedProvider,
          model: selectedModel,
        }
      );
      if (!res.ok || !data.success) {
        throw new Error(
          formatAiErrorMessage(
            res,
            data,
            usedBackupModel,
            'Failed to propose curriculum. Existing curriculum modules were preserved.'
          )
        );
      }
      if (usedBackupModel) {
        setBackupNotice('Primary AI request hit temporary capacity — backup AI model completed curriculum proposal.');
      }
      onUpdateProject(
        prev => ({
          ...prev,
          curriculum: data.curriculum,
        }),
        { trigger: 'ai_generation', summary: 'Generated Stage 2 Curriculum Architecture' }
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to propose curriculum.');
    } finally {
      proposeInFlightRef.current = false;
      setIsProposing(false);
    }
  };

  const handleCheckCoverage = async () => {
    if (auditInFlightRef.current) return;
    auditInFlightRef.current = true;
    setIsAuditing(true);
    setErrorMsg(null);
    setBackupNotice(null);
    try {
      const { res, data, usedBackupModel } = await apiFetchWithAiBackup<any>(
        '/api/v2/curriculum/check-coverage',
        {
          brief: project.brief,
          sources: compactSourcesForApi(project.sources),
          curriculum,
          provider: selectedProvider,
          model: selectedModel,
        }
      );
      if (!res.ok || !data.success) {
        throw new Error(
          formatAiErrorMessage(res, data, usedBackupModel, 'Coverage check failed.')
        );
      }
      if (usedBackupModel) {
        setBackupNotice('Primary AI request hit temporary capacity — backup AI model completed coverage audit.');
      }
      updateCurriculum({
        coverageChecks: data.coverageChecks || [],
        conflicts: data.conflicts || [],
      });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Coverage check failed.');
    } finally {
      auditInFlightRef.current = false;
      setIsAuditing(false);
    }
  };

  const createEmptyModule = (order: number): CurriculumModulePlan => ({
    id: generateUniqueId('mod'),
    order,
    title: `Module ${order}: New Module`,
    qctoModuleType: project.brief.saCompliance.qctoModulePattern
      ? 'Knowledge Module'
      : 'Standard Module',
    purpose: '',
    objectives: [''],
    competencies: [''],
    topics: [{ id: generateUniqueId('top'), title: 'Core Topic', subtopics: [] }],
    lessons: [
      {
        id: generateUniqueId('les'),
        title: 'Lesson 1',
        durationMinutes: 35,
        purpose: '',
        keyTerms: [],
      },
    ],
  });

  const insertModuleAt = (insertIndex: number) => {
    const safeIdx = Math.max(0, Math.min(insertIndex, curriculum.modules.length));
    const newMod = createEmptyModule(safeIdx + 1);
    const next = [...curriculum.modules];
    next.splice(safeIdx, 0, newMod);
    updateCurriculum({
      modules: next.map((m, i) => ({ ...m, order: i + 1 })),
    });
  };

  const updateModule = (idx: number, patch: Partial<CurriculumModulePlan>) => {
    const next = curriculum.modules.map((m, i) => (i === idx ? { ...m, ...patch } : m));
    updateCurriculum({ modules: next });
  };

  const moveModule = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= curriculum.modules.length) return;
    const next = [...curriculum.modules];
    const [moved] = next.splice(idx, 1);
    next.splice(target, 0, moved);
    updateCurriculum({ modules: next.map((m, i) => ({ ...m, order: i + 1 })) });
  };

  const removeModule = (idx: number) => {
    const next = curriculum.modules
      .filter((_, i) => i !== idx)
      .map((m, i) => ({ ...m, order: i + 1 }));
    updateCurriculum({ modules: next });
  };

  const omittedCount = curriculum.coverageChecks.filter(c => c.status === 'omitted').length;
  const unresolvedConflicts = curriculum.conflicts.filter(c => !c.resolved).length;
  const canApprove =
    !readOnly && curriculum.modules.length > 0 && omittedCount === 0 && unresolvedConflicts === 0;

  const durationValidation = computeDurationValidation(project);

  const handleScaleLessonsToDeclaredDuration = () => {
    if (readOnly || !durationValidation.declaredMinutes) return;
    const targetLessonMinutes = Math.max(
      30,
      durationValidation.declaredMinutes - durationValidation.assessmentMinutes
    );
    const currentPlanned = Math.max(1, durationValidation.plannedLessonMinutes);
    const ratio = targetLessonMinutes / currentPlanned;
    onUpdateProject(prev => ({
      ...prev,
      curriculum: {
        ...prev.curriculum,
        modules: (prev.curriculum.modules || []).map(m => ({
          ...m,
          lessons: (m.lessons || []).map(l => ({
            ...l,
            durationMinutes: Math.max(10, Math.round((l.durationMinutes || 30) * ratio)),
          })),
        })),
        approval: { approved: false },
      },
      content: {
        ...prev.content,
        modules: (prev.content?.modules || []).map(cm => ({
          ...cm,
          lessons: (cm.lessons || []).map(l => ({
            ...l,
            durationMinutes: Math.max(10, Math.round((l.durationMinutes || 30) * ratio)),
          })),
        })),
      },
    }));
  };

  const handleUpdateDeclaredDuration = () => {
    if (readOnly) return;
    const hours = Math.max(0.5, Math.round((durationValidation.totalReconciledMinutes / 60) * 10) / 10);
    onUpdateProject(prev => ({
      ...prev,
      brief: {
        ...prev.brief,
        estimatedDuration: `${hours} hours`,
      },
    }));
  };

  return (
    <fieldset disabled={readOnly} className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-200">
        <div>
          <h2 className="text-xl font-bold text-primary">
            Stage 2: Curriculum Architecture & Preservation
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Define modules, topics, lessons, and verify zero silent omission against the Course Brief.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="number"
            min={1}
            max={12}
            value={desiredCount}
            onChange={e => setDesiredCount(e.target.value)}
            placeholder="Modules (auto)"
            className="w-32 px-2.5 py-2 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-accent"
          />
          <button
            type="button"
            disabled={isProposing}
            onClick={() => handleProposeCurriculum(false)}
            className="px-4 py-2 rounded-lg bg-accent hover:bg-accent-dark disabled:opacity-60 text-accent-contrast text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            {isProposing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
            <span>{curriculum.modules.length > 0 ? 'Regenerate Proposal' : 'Propose Curriculum'}</span>
          </button>
        </div>
      </div>

      {confirmOverwrite && (
        <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950">
          <div>
            <strong>Confirm Curriculum Regeneration:</strong> Re-proposing will replace the current {curriculum.modules.length} module(s) and clear Stage 2 approval. A version snapshot is saved automatically beforehand.
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => handleProposeCurriculum(true)}
              className="px-3 py-1.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-bold cursor-pointer"
            >
              Confirm Regenerate
            </button>
            <button
              type="button"
              onClick={() => setConfirmOverwrite(false)}
              className="px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-900 font-semibold cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {backupNotice && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-700" />
          <span>{backupNotice}</span>
        </div>
      )}

      {errorMsg && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {(durationValidation.status === 'warning' || durationValidation.status === 'fail') && (
        <div
          className={`p-3.5 rounded-xl border text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
            durationValidation.status === 'fail'
              ? 'bg-red-50/70 border-red-200 text-red-900'
              : 'bg-amber-50 border-amber-200 text-amber-950'
          }`}
        >
          <div className="space-y-0.5">
            <div className="font-bold">
              Duration Reconciliation {durationValidation.status === 'fail' ? 'Mismatch' : 'Variance'}
            </div>
            <div>{durationValidation.summary}</div>
          </div>
          {!readOnly && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {durationValidation.declaredMinutes && durationValidation.plannedLessonMinutes > 0 && (
                <button
                  type="button"
                  onClick={handleScaleLessonsToDeclaredDuration}
                  className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary-dark text-primary-contrast font-bold cursor-pointer"
                >
                  Scale Lessons to Match Declared
                </button>
              )}
              <button
                type="button"
                onClick={handleUpdateDeclaredDuration}
                className="px-3 py-1.5 rounded-lg bg-white border border-amber-300 hover:border-accent text-primary font-bold cursor-pointer"
              >
                Update Declared Duration
              </button>
            </div>
          )}
        </div>
      )}

      {/* Rationale & Add Module */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-primary">
            Curriculum Structure ({curriculum.modules.length} Modules)
          </h3>
          <button
            type="button"
            onClick={() => insertModuleAt(curriculum.modules.length)}
            className="px-3 py-1.5 text-xs font-bold bg-accent-tint hover:bg-accent-soft border border-accent-border text-primary rounded-lg flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5 text-accent-ink" />
            <span>Add Module</span>
          </button>
        </div>
        {curriculum.rationale && (
          <p className="text-xs text-slate-600 bg-surface p-3 rounded-lg border border-slate-200">
            {curriculum.rationale}
          </p>
        )}

        {curriculum.modules.length === 0 ? (
          <div className="py-10 text-center text-sm text-slate-500">
            Click <strong>Propose Curriculum</strong> to analyse your Stage 1 brief and sources, or click <strong>Add Module</strong> to structure manually.
          </div>
        ) : (
          <div className="space-y-4">
            {curriculum.modules.map((mod, mIdx) => (
              <div key={mod.id} className="border border-slate-200 border-t-[3px] border-t-accent rounded-lg p-4 space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-mono font-bold text-accent-ink bg-accent-tint px-1.5 py-0.5 rounded">M{mod.order}</span>
                  <input
                    type="text"
                    value={mod.title}
                    onChange={e => updateModule(mIdx, { title: e.target.value })}
                    className="flex-1 min-w-[200px] px-3 py-1.5 text-sm font-bold text-primary border border-slate-200 rounded focus:outline-none focus:border-accent"
                  />
                  {project.brief.saCompliance.qctoModulePattern && (
                    <select
                      value={mod.qctoModuleType || 'Knowledge Module'}
                      onChange={e => updateModule(mIdx, { qctoModuleType: e.target.value as any })}
                      className="px-2 py-1.5 text-xs border border-slate-200 rounded bg-surface"
                    >
                      <option value="Knowledge Module">Knowledge Module</option>
                      <option value="Practical Skill Module">Practical Skill Module</option>
                      <option value="Work Experience Module">Work Experience Module</option>
                    </select>
                  )}
                  <button
                    type="button"
                    onClick={() => moveModule(mIdx, -1)}
                    className="p-1.5 text-slate-500 hover:text-primary cursor-pointer"
                    title="Move Up"
                  >
                    <ArrowUp className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => moveModule(mIdx, 1)}
                    className="p-1.5 text-slate-500 hover:text-primary cursor-pointer"
                    title="Move Down"
                  >
                    <ArrowDown className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => removeModule(mIdx)}
                    className="p-1.5 text-slate-400 hover:text-red-600 cursor-pointer"
                    title="Remove Module"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 mb-1">
                      Module Purpose
                    </label>
                    <textarea
                      rows={2}
                      value={mod.purpose}
                      onChange={e => updateModule(mIdx, { purpose: e.target.value })}
                      className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 mb-1">
                      Subject Competencies (comma-separated)
                    </label>
                    <textarea
                      rows={2}
                      value={mod.competencies.join(', ')}
                      onChange={e =>
                        updateModule(mIdx, {
                          competencies: e.target.value
                            .split(',')
                            .map(s => s.trim())
                            .filter(Boolean),
                        })
                      }
                      className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded"
                    />
                  </div>
                </div>

                {/* Topics & Lessons */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-slate-100">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-primary">
                        Topics & Subtopics ({mod.topics.length})
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          updateModule(mIdx, {
                              topics: [
                              ...mod.topics,
                              { id: generateUniqueId('top'), title: 'New Topic', subtopics: [] },
                            ],
                          })
                        }
                        className="text-[11px] font-semibold text-accent-ink hover:underline cursor-pointer"
                      >
                        + Add Topic
                      </button>
                    </div>
                    {mod.topics.map((top, tIdx) => (
                      <div key={top.id} className="bg-surface p-2.5 rounded border border-slate-200 space-y-1.5">
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={top.title}
                            onChange={e => {
                              const nextTopics = mod.topics.map((t, i) =>
                                i === tIdx ? { ...t, title: e.target.value } : t
                              );
                              updateModule(mIdx, { topics: nextTopics });
                            }}
                            className="flex-1 px-2 py-1 text-xs font-semibold bg-white border border-slate-200 rounded"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              updateModule(mIdx, {
                                topics: mod.topics.filter((_, i) => i !== tIdx),
                              })
                            }
                            className="text-slate-400 hover:text-red-600 cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                        <input
                          type="text"
                          value={top.subtopics.join(', ')}
                          onChange={e => {
                            const nextTopics = mod.topics.map((t, i) =>
                              i === tIdx
                                ? {
                                    ...t,
                                    subtopics: e.target.value
                                      .split(',')
                                      .map(s => s.trim())
                                      .filter(Boolean),
                                  }
                                : t
                            );
                            updateModule(mIdx, { topics: nextTopics });
                          }}
                          placeholder="Subtopics (comma-separated)..."
                          className="w-full px-2 py-1 text-[11px] bg-white border border-slate-200 rounded"
                        />
                      </div>
                    ))}
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-primary">
                        Lessons ({mod.lessons.length})
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          updateModule(mIdx, {
                            lessons: [
                              ...mod.lessons,
                              {
                                id: generateUniqueId('les'),
                                title: `Lesson ${mod.lessons.length + 1}`,
                                durationMinutes: 30,
                                purpose: '',
                                keyTerms: [],
                              },
                            ],
                          })
                        }
                        className="text-[11px] font-semibold text-accent-ink hover:underline cursor-pointer"
                      >
                        + Add Lesson
                      </button>
                    </div>
                    {mod.lessons.map((les, lIdx) => {
                      const durationOutOfRange =
                        !Number.isFinite(les.durationMinutes) ||
                        les.durationMinutes < 5 ||
                        les.durationMinutes > 480;
                      return (
                        <div key={les.id} className="bg-surface p-2.5 rounded border border-slate-200 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <input
                              type="text"
                              value={les.title}
                              onChange={e => {
                                const nextLessons = mod.lessons.map((l, i) =>
                                  i === lIdx ? { ...l, title: e.target.value } : l
                                );
                                updateModule(mIdx, { lessons: nextLessons });
                              }}
                              className="flex-1 min-w-[140px] px-2 py-1 text-xs font-semibold bg-white border border-slate-200 rounded"
                            />
                            <div className="flex items-center gap-1.5 shrink-0">
                              <label
                                htmlFor={`stage2-duration-${les.id}`}
                                className="text-[11px] font-semibold text-slate-600 whitespace-nowrap"
                              >
                                Duration (minutes)
                              </label>
                              <input
                                id={`stage2-duration-${les.id}`}
                                type="number"
                                min={5}
                                max={480}
                                value={les.durationMinutes}
                                onChange={e => {
                                  const raw = e.target.value === '' ? 0 : Number(e.target.value);
                                  const nextVal = Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 30;
                                  const nextLessons = mod.lessons.map((l, i) =>
                                    i === lIdx ? { ...l, durationMinutes: nextVal } : l
                                  );
                                  updateModule(mIdx, { lessons: nextLessons });
                                }}
                                onBlur={e => {
                                  const parsed = Number(e.target.value);
                                  const clamped = Number.isFinite(parsed) && parsed > 0
                                    ? Math.min(480, Math.max(5, Math.round(parsed)))
                                    : 30;
                                  if (clamped !== les.durationMinutes) {
                                    const nextLessons = mod.lessons.map((l, i) =>
                                      i === lIdx ? { ...l, durationMinutes: clamped } : l
                                    );
                                    updateModule(mIdx, { lessons: nextLessons });
                                  }
                                }}
                                className={`w-16 px-1.5 py-1 text-xs font-mono bg-white border rounded ${
                                  durationOutOfRange ? 'border-amber-400 text-amber-900' : 'border-slate-200'
                                }`}
                              />
                              <span className="text-xs text-slate-500">min</span>
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                updateModule(mIdx, {
                                  lessons: mod.lessons.filter((_, i) => i !== lIdx),
                                })
                              }
                              className="text-slate-400 hover:text-red-600 cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                          {durationOutOfRange && (
                            <div className="text-[10px] text-amber-700 font-medium">
                              Lesson duration should be between 5 and 480 minutes.
                            </div>
                          )}
                          <input
                            type="text"
                            value={les.purpose}
                            onChange={e => {
                              const nextLessons = mod.lessons.map((l, i) =>
                                i === lIdx ? { ...l, purpose: e.target.value } : l
                              );
                              updateModule(mIdx, { lessons: nextLessons });
                            }}
                            placeholder="Lesson purpose / focus..."
                            className="w-full px-2 py-1 text-[11px] bg-white border border-slate-200 rounded"
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="pt-2 border-t border-slate-100 flex justify-end">
                  <button
                    type="button"
                    onClick={() => insertModuleAt(mIdx + 1)}
                    className="px-2.5 py-1 text-[11px] font-bold bg-surface hover:bg-accent-tint border border-slate-200 hover:border-accent-border text-primary rounded-lg flex items-center gap-1 cursor-pointer"
                  >
                    <Plus className="w-3 h-3 text-accent-ink" />
                    <span>Add Module</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Curriculum Coverage Checker */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-primary">
              Curriculum Coverage & Preservation Checker
            </h3>
            <p className="text-xs text-slate-500">
              Compares supplied brief & source topics against your current curriculum edits.
            </p>
          </div>
          <button
            type="button"
            disabled={isAuditing || curriculum.modules.length === 0}
            onClick={handleCheckCoverage}
            className="px-3.5 py-2 text-xs font-bold border border-primary/30 text-primary hover:bg-accent-tint/50 disabled:opacity-50 rounded-lg flex items-center gap-1.5 cursor-pointer"
          >
            {isAuditing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5 text-accent-ink" />}
            <span>Re-run Coverage Check</span>
          </button>
        </div>

        {curriculum.coverageChecks.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="py-2 pr-3 font-bold">Original Topic</th>
                  <th className="py-2 px-3 font-bold">Status</th>
                  <th className="py-2 px-3 font-bold">Mapped Location</th>
                  <th className="py-2 pl-3 font-bold">Notes</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {curriculum.coverageChecks.map(item => (
                  <tr key={item.id}>
                    <td className="py-2.5 pr-3 font-medium text-slate-800">{item.originalTopic}</td>
                    <td className="py-2.5 px-3">
                      <span
                        className={`font-bold uppercase text-[11px] ${
                          item.status === 'mapped'
                            ? 'text-emerald-700'
                            : item.status === 'omitted'
                            ? 'text-red-700'
                            : item.status === 'generalised' || item.status === 'clarification_needed'
                            ? 'text-amber-700'
                            : 'text-primary'
                        }`}
                      >
                        {item.status.replace(/_/g, ' ')}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-slate-700">{item.mappedLocation}</td>
                    <td className="py-2.5 pl-3 text-slate-600 space-y-1.5">
                      <div>{item.notes}</div>
                      {item.status === 'omitted' && !readOnly && (
                        <div className="flex flex-wrap gap-1.5">
                          {curriculum.modules.length > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                const targetIdx = curriculum.modules.length - 1;
                                const targetMod = curriculum.modules[targetIdx];
                                const nextModules = curriculum.modules.map((m, idx) =>
                                  idx === targetIdx
                                    ? {
                                        ...m,
                                        lessons: [
                                          ...m.lessons,
                                          {
                                            id: `les-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                                            title: item.originalTopic,
                                            durationMinutes: 30,
                                            purpose: `Covers ${item.originalTopic}`,
                                            keyTerms: [],
                                          },
                                        ],
                                      }
                                    : m
                                );
                                const nextChecks = curriculum.coverageChecks.map(c =>
                                  c.id === item.id
                                    ? {
                                        ...c,
                                        status: 'mapped' as const,
                                        mappedLocation: `Module ${targetMod.order}: ${targetMod.title}`,
                                        notes: 'Added lesson directly from coverage check.',
                                      }
                                    : c
                                );
                                updateCurriculum({
                                  modules: nextModules,
                                  coverageChecks: nextChecks,
                                });
                              }}
                              className="px-2 py-1 text-[11px] font-bold bg-primary text-primary-contrast rounded cursor-pointer hover:bg-primary-dark"
                            >
                              + Add to M{curriculum.modules[curriculum.modules.length - 1].order}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              const nextChecks = curriculum.coverageChecks.map(c =>
                                c.id === item.id
                                  ? {
                                      ...c,
                                      status: 'mapped' as const,
                                      mappedLocation: c.mappedLocation || 'Confirmed covered / out of scope',
                                      notes: 'Marked addressed by course developer.',
                                    }
                                  : c
                              );
                              updateCurriculum({ coverageChecks: nextChecks });
                            }}
                            className="px-2 py-1 text-[11px] font-semibold bg-white border border-slate-300 text-slate-700 rounded cursor-pointer hover:border-accent"
                          >
                            Mark Addressed
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-xs text-slate-500">
            No coverage audit rows yet. Propose curriculum or run coverage check after editing modules.
          </p>
        )}

        {curriculum.conflicts.length > 0 && (
          <div className="space-y-2 pt-2">
            <h4 className="text-xs font-bold text-amber-800">
              Source / Scope Conflicts Requiring Developer Decision
            </h4>
            {curriculum.conflicts.map((conf, idx) => (
              <div key={conf.id} className="p-3 bg-amber-50 border border-amber-200 rounded-lg space-y-2">
                <div className="text-xs text-amber-900 font-medium">{conf.description}</div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={conf.decision || ''}
                    onChange={e => {
                      const next = curriculum.conflicts.map((c, i) =>
                        i === idx ? { ...c, decision: e.target.value } : c
                      );
                      updateCurriculum({ conflicts: next });
                    }}
                    placeholder="Document your resolution decision..."
                    className="flex-1 px-2.5 py-1 text-xs bg-white border border-amber-300 rounded"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const next = curriculum.conflicts.map((c, i) =>
                        i === idx ? { ...c, resolved: !c.resolved } : c
                      );
                      updateCurriculum({ conflicts: next });
                    }}
                    className={`px-3 py-1 text-xs font-bold rounded cursor-pointer ${
                      conf.resolved ? 'bg-emerald-600 text-white' : 'bg-white border border-amber-400 text-amber-900'
                    }`}
                  >
                    {conf.resolved ? 'Resolved' : 'Mark Resolved'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Approval Gate */}
      <div className="bg-white border border-slate-200 border-t-[3px] border-t-accent rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="text-xs text-slate-600">
          {curriculum.modules.length === 0 ? (
            <span className="text-amber-800 font-semibold">
              Add at least 1 module (or click “Propose Curriculum Architecture” above) before continuing to Stage 3.
            </span>
          ) : omittedCount > 0 ? (
            <span className="text-red-700 font-semibold">
              {omittedCount} omitted topic(s) must be mapped or marked addressed in the Coverage table above before approving.
            </span>
          ) : unresolvedConflicts > 0 ? (
            <span className="text-amber-800 font-semibold">
              {unresolvedConflicts} conflict(s) above require clicking “Mark Resolved” before approving.
            </span>
          ) : (
            'Verify module sequence and topic coverage before generating outcomes.'
          )}
        </div>
        <button
          type="button"
          disabled={!canApprove}
          onClick={() => {
            onUpdateProject(
              prev => {
                const cleaned = applyStageTransitionHygiene(prev, 2);
                return {
                  ...cleaned,
                  currentStage: 3,
                  curriculum: {
                    ...cleaned.curriculum,
                    approval: {
                      approved: true,
                      approvedAt: new Date().toISOString(),
                      approvedBy: 'Course Developer',
                    },
                  },
                };
              },
              { trigger: 'stage_approval', summary: 'Approved Stage 2 Curriculum Architecture' }
            );
            onApproveAndContinue();
          }}
          className="px-5 py-2.5 rounded-lg bg-primary hover:bg-primary-dark disabled:opacity-50 text-primary-contrast border-b-2 border-accent text-xs font-bold flex items-center gap-2 cursor-pointer"
        >
          <CheckCircle2 className="w-4 h-4 text-accent" />
          <span>Approve Curriculum & Continue to Stage 3</span>
        </button>
      </div>
    </fieldset>
  );
};
