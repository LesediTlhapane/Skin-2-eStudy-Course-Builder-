import React, { useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, Plus, Sparkles, Trash2 } from 'lucide-react';
import type { AIProvider, BloomLevel, CourseProject, LearningOutcome } from '../../types';
import {
  cleanOutcomeForGovernance,
  detectOutcomeGrammarIssues,
  detectVagueOutcomeWarning,
} from '../../utils/alignmentHelpers';
import { apiFetchWithAiBackup, formatAiErrorMessage } from '../../utils/apiClient';
import { applyStageTransitionHygiene } from '../../utils/stageTransitionHygiene';

interface Stage3OutcomesProps {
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

const BLOOM_LEVELS: BloomLevel[] = [
  'Remember',
  'Understand',
  'Apply',
  'Analyze',
  'Evaluate',
  'Create',
];

const BLOOM_REPLACEMENT_VERB: Record<BloomLevel, string> = {
  Remember: 'Identify',
  Understand: 'Explain',
  Apply: 'Demonstrate',
  Analyze: 'Analyse',
  Evaluate: 'Evaluate',
  Create: 'Design',
};

const VAGUE_PHRASE_PATTERN =
  /\b(understand|know about|learn about|be aware of|appreciate|familiarise with|familiarize with)\b/i;

function replaceVagueVerbInStatement(statement: string, bloomLevel: BloomLevel): {
  statement: string;
  actionVerb: string;
} {
  const replacement = BLOOM_REPLACEMENT_VERB[bloomLevel] || 'Demonstrate';
  const replaced = statement.replace(VAGUE_PHRASE_PATTERN, match => {
    const isStart = statement.trimStart().toLowerCase().startsWith(match.toLowerCase());
    return isStart ? replacement : replacement.toLowerCase();
  });
  return {
    statement: replaced,
    actionVerb: replacement,
  };
}

export const Stage3Outcomes: React.FC<Stage3OutcomesProps> = ({
  project,
  readOnly = false,
  selectedProvider,
  selectedModel,
  onUpdateProject,
  onApproveAndContinue,
}) => {
  const [isGenerating, setIsGenerating] = useState(false);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const outcomes = project.outcomes;

  const updateOutcomes = (patch: Partial<typeof outcomes>) => {
    onUpdateProject(prev => ({
      ...prev,
      outcomes: {
        ...prev.outcomes,
        ...patch,
        approval: { approved: false },
      },
    }));
  };

  const handleGenerateOutcomes = async (confirmed = false) => {
    if (inFlightRef.current) return;
    const hasExisting =
      outcomes.courseOutcomes.length > 0 || outcomes.moduleOutcomes.length > 0;
    if (hasExisting && !confirmed) {
      setConfirmOverwrite(true);
      return;
    }
    inFlightRef.current = true;
    setConfirmOverwrite(false);
    setIsGenerating(true);
    setErrorMsg(null);
    setBackupNotice(null);
    try {
      const { res, data, usedBackupModel } = await apiFetchWithAiBackup<any>(
        '/api/v2/outcomes/generate',
        {
          brief: project.brief,
          curriculum: project.curriculum,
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
            'Failed to generate learning outcomes. Existing outcomes were preserved.'
          )
        );
      }
      if (usedBackupModel) {
        setBackupNotice('Primary AI request hit temporary capacity — backup AI model completed outcome generation.');
      }
      onUpdateProject(
        prev => ({
          ...prev,
          outcomes: data.outcomes,
        }),
        { trigger: 'ai_generation', summary: 'Generated Stage 3 Learning Outcomes' }
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Outcome generation failed.');
    } finally {
      inFlightRef.current = false;
      setIsGenerating(false);
    }
  };

  const addOutcome = (scope: 'course' | 'module', moduleId?: string) => {
    const list = scope === 'course' ? outcomes.courseOutcomes : outcomes.moduleOutcomes;
    const item: LearningOutcome = {
      id: `${scope === 'course' ? 'co' : 'mo'}-${Date.now()}`,
      scope,
      moduleId,
      code: scope === 'course' ? `CLO-${list.length + 1}` : `MLO-${list.length + 1}`,
      actionVerb: 'Demonstrate',
      bloomLevel: 'Apply',
      statement: '',
      workplacePerformance: '',
    };
    if (scope === 'course') {
      updateOutcomes({ courseOutcomes: [...outcomes.courseOutcomes, item] });
    } else {
      updateOutcomes({ moduleOutcomes: [...outcomes.moduleOutcomes, item] });
    }
  };

  const updateItem = (
    scope: 'course' | 'module',
    id: string,
    patch: Partial<LearningOutcome>
  ) => {
    if (scope === 'course') {
      updateOutcomes({
        courseOutcomes: outcomes.courseOutcomes.map(o =>
          o.id === id ? { ...o, ...patch } : o
        ),
      });
    } else {
      updateOutcomes({
        moduleOutcomes: outcomes.moduleOutcomes.map(o =>
          o.id === id ? { ...o, ...patch } : o
        ),
      });
    }
  };

  const removeItem = (scope: 'course' | 'module', id: string) => {
    if (scope === 'course') {
      updateOutcomes({
        courseOutcomes: outcomes.courseOutcomes.filter(o => o.id !== id),
      });
    } else {
      updateOutcomes({
        moduleOutcomes: outcomes.moduleOutcomes.filter(o => o.id !== id),
      });
    }
  };

  const activeCurriculumModules = (project.curriculum?.modules || []).filter(
    m => !/^(?:not\s+applicable|n\/a)$/i.test(String(m.title || '').trim())
  );
  const allOutcomes = [...outcomes.courseOutcomes, ...outcomes.moduleOutcomes];
  const shortOutcomes = allOutcomes.filter(o => o.statement.trim().length <= 5);
  const vagueWarnings = allOutcomes.filter(o => Boolean(detectVagueOutcomeWarning(o.statement)));
  const grammarIssues = allOutcomes.filter(o => Boolean(detectOutcomeGrammarIssues(o)));
  const canApprove =
    !readOnly &&
    allOutcomes.length > 0 &&
    shortOutcomes.length === 0 &&
    vagueWarnings.length === 0;

  const handleFixAllVagueVerbs = () => {
    updateOutcomes({
      courseOutcomes: outcomes.courseOutcomes.map(o =>
        detectVagueOutcomeWarning(o.statement)
          ? { ...o, ...replaceVagueVerbInStatement(o.statement, o.bloomLevel) }
          : o
      ),
      moduleOutcomes: outcomes.moduleOutcomes.map(o =>
        detectVagueOutcomeWarning(o.statement)
          ? { ...o, ...replaceVagueVerbInStatement(o.statement, o.bloomLevel) }
          : o
      ),
    });
  };

  const handleCleanOutcomeSingle = (scope: 'course' | 'module', out: LearningOutcome) => {
    const cleaned = cleanOutcomeForGovernance(out, project.brief?.industryDomain);
    if (!cleaned) {
      removeItem(scope, out.id);
      return;
    }
    updateItem(scope, out.id, {
      statement: cleaned.statement,
      actionVerb: cleaned.actionVerb,
      workplacePerformance: cleaned.workplacePerformance,
    });
  };

  const handleCleanAllOutcomeSyntax = () => {
    const domain = project.brief?.industryDomain;
    updateOutcomes({
      courseOutcomes: outcomes.courseOutcomes
        .map(o => cleanOutcomeForGovernance(o, domain))
        .filter((o): o is LearningOutcome => Boolean(o)),
      moduleOutcomes: outcomes.moduleOutcomes
        .map(o => cleanOutcomeForGovernance(o, domain))
        .filter((o): o is LearningOutcome => Boolean(o)),
    });
  };

  return (
    <fieldset disabled={readOnly} className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-200">
        <div>
          <h2 className="text-xl font-bold text-primary">
            Stage 3: Measurable Learning Outcomes
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Define Bloom-aligned, workplace-connected outcomes realistic for {project.brief.estimatedDuration || 'course duration'}.
          </p>
        </div>

        <button
          type="button"
          disabled={isGenerating || project.curriculum.modules.length === 0}
          onClick={() => handleGenerateOutcomes(false)}
          className="px-4 py-2 rounded-lg bg-accent hover:bg-accent-dark disabled:opacity-60 text-accent-contrast text-xs font-bold flex items-center gap-1.5 cursor-pointer"
        >
          {isGenerating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
          <span>
            {outcomes.courseOutcomes.length > 0 || outcomes.moduleOutcomes.length > 0
              ? 'Regenerate Outcomes with AI'
              : 'Generate Measurable Outcomes'}
          </span>
        </button>
      </div>

      {confirmOverwrite && (
        <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950">
          <div>
            <strong>Confirm Outcomes Regeneration:</strong> Regenerating will replace your existing {outcomes.courseOutcomes.length} CLO(s) and {outcomes.moduleOutcomes.length} MLO(s) and reset outcome approval.
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => handleGenerateOutcomes(true)}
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

      {/* Course-Level Outcomes */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-primary">
            Course-Level Outcomes ({outcomes.courseOutcomes.length})
          </h3>
          <button
            type="button"
            onClick={() => addOutcome('course')}
            className="px-3 py-1.5 text-xs font-bold bg-accent-tint hover:bg-accent-soft border border-accent-border text-primary rounded-lg flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5 text-accent-ink" />
            <span>Add Course Outcome</span>
          </button>
        </div>

        {outcomes.courseOutcomes.map(out => {
          const vague = detectVagueOutcomeWarning(out.statement);
          const grammarIssue = detectOutcomeGrammarIssues(out);
          return (
            <div key={out.id} className="p-3.5 border border-slate-200 rounded-lg space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={out.code}
                  onChange={e => updateItem('course', out.id, { code: e.target.value })}
                  className="w-20 px-2 py-1 text-xs font-mono font-bold text-primary bg-accent-tint/50 border border-accent-border rounded"
                />
                <select
                  value={out.bloomLevel}
                  onChange={e => updateItem('course', out.id, { bloomLevel: e.target.value as BloomLevel })}
                  className="px-2 py-1 text-xs border border-slate-200 rounded bg-surface"
                >
                  {BLOOM_LEVELS.map(b => (
                    <option key={b} value={b}>{b}</option>
                  ))}
                </select>
                <input
                  type="text"
                  value={out.actionVerb}
                  onChange={e => updateItem('course', out.id, { actionVerb: e.target.value })}
                  placeholder="Action verb"
                  className="w-32 px-2 py-1 text-xs border border-slate-200 rounded"
                />
                <button
                  type="button"
                  onClick={() => removeItem('course', out.id)}
                  className="ml-auto text-slate-400 hover:text-red-600 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
              <input
                type="text"
                value={out.statement}
                onChange={e => updateItem('course', out.id, { statement: e.target.value })}
                placeholder="Measurable outcome statement..."
                className="w-full px-3 py-1.5 text-sm border border-slate-200 rounded focus:outline-none focus:border-accent"
              />
              <input
                type="text"
                value={out.workplacePerformance}
                onChange={e => updateItem('course', out.id, { workplacePerformance: e.target.value })}
                placeholder="Workplace performance demonstration..."
                className="w-full px-3 py-1.5 text-xs text-slate-600 border border-slate-200 rounded bg-surface"
              />
              {vague && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-amber-700 font-medium">
                  <span>{vague}</span>
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() =>
                        updateItem(
                          'course',
                          out.id,
                          replaceVagueVerbInStatement(out.statement, out.bloomLevel)
                        )
                      }
                      className="px-2.5 py-1 rounded bg-amber-50 border border-amber-300 hover:border-accent text-amber-900 text-[11px] font-bold shrink-0 cursor-pointer"
                    >
                      Use “{BLOOM_REPLACEMENT_VERB[out.bloomLevel] || 'Demonstrate'}”
                    </button>
                  )}
                </div>
              )}
              {grammarIssue && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-amber-800 bg-amber-50/70 border border-amber-200 rounded px-2.5 py-1.5">
                  <span>{grammarIssue}</span>
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() => handleCleanOutcomeSingle('course', out)}
                      className="px-2.5 py-1 rounded bg-white border border-amber-300 hover:border-accent text-primary text-[11px] font-bold shrink-0 cursor-pointer"
                    >
                      Clean Syntax &amp; Casing
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </section>

      {/* Module-Level Outcomes */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-primary">
            Module-Level Outcomes ({outcomes.moduleOutcomes.length})
          </h3>
          <button
            type="button"
            onClick={() => addOutcome('module', activeCurriculumModules[0]?.id)}
            className="px-3 py-1.5 text-xs font-bold bg-accent-tint hover:bg-accent-soft border border-accent-border text-primary rounded-lg flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5 text-accent-ink" />
            <span>Add Module Outcome</span>
          </button>
        </div>

        {outcomes.moduleOutcomes.map(out => {
          const vague = detectVagueOutcomeWarning(out.statement);
          const grammarIssue = detectOutcomeGrammarIssues(out);
          return (
            <div key={out.id} className="p-3.5 border border-slate-200 rounded-lg space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={out.code}
                  onChange={e => updateItem('module', out.id, { code: e.target.value })}
                  className="w-24 px-2 py-1 text-xs font-mono font-bold text-primary bg-accent-tint/50 border border-accent-border rounded"
                />
                <select
                  value={out.moduleId || ''}
                  onChange={e => updateItem('module', out.id, { moduleId: e.target.value })}
                  className="px-2 py-1 text-xs border border-slate-200 rounded bg-white max-w-[240px]"
                >
                  {activeCurriculumModules.map(m => (
                    <option key={m.id} value={m.id}>
                      M{m.order}: {m.title}
                    </option>
                  ))}
                </select>
                <select
                  value={out.bloomLevel}
                  onChange={e => updateItem('module', out.id, { bloomLevel: e.target.value as BloomLevel })}
                  className="px-2 py-1 text-xs border border-slate-200 rounded bg-surface"
                >
                  {BLOOM_LEVELS.map(b => (
                    <option key={b} value={b}>{b}</option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => removeItem('module', out.id)}
                  className="ml-auto text-slate-400 hover:text-red-600 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
              <input
                type="text"
                value={out.statement}
                onChange={e => updateItem('module', out.id, { statement: e.target.value })}
                placeholder="Measurable module outcome..."
                className="w-full px-3 py-1.5 text-sm border border-slate-200 rounded focus:outline-none focus:border-accent"
              />
              <input
                type="text"
                value={out.workplacePerformance}
                onChange={e => updateItem('module', out.id, { workplacePerformance: e.target.value })}
                placeholder="Observable workplace application..."
                className="w-full px-3 py-1.5 text-xs text-slate-600 border border-slate-200 rounded bg-surface"
              />
              {vague && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-amber-700 font-medium">
                  <span>{vague}</span>
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() =>
                        updateItem(
                          'module',
                          out.id,
                          replaceVagueVerbInStatement(out.statement, out.bloomLevel)
                        )
                      }
                      className="px-2.5 py-1 rounded bg-amber-50 border border-amber-300 hover:border-accent text-amber-900 text-[11px] font-bold shrink-0 cursor-pointer"
                    >
                      Use “{BLOOM_REPLACEMENT_VERB[out.bloomLevel] || 'Demonstrate'}”
                    </button>
                  )}
                </div>
              )}
              {grammarIssue && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-amber-800 bg-amber-50/70 border border-amber-200 rounded px-2.5 py-1.5">
                  <span>{grammarIssue}</span>
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() => handleCleanOutcomeSingle('module', out)}
                      className="px-2.5 py-1 rounded bg-white border border-amber-300 hover:border-accent text-primary text-[11px] font-bold shrink-0 cursor-pointer"
                    >
                      Clean Syntax &amp; Casing
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </section>

      {(outcomes.durationRealismNote || outcomes.nqfSummaryNote) && (
        <section className="bg-white border border-slate-200 rounded-xl p-4 text-xs text-slate-600 space-y-1">
          {outcomes.durationRealismNote && (
            <p><strong>Duration Realism:</strong> {outcomes.durationRealismNote}</p>
          )}
          {outcomes.nqfSummaryNote && (
            <p><strong>NQF / Standards Alignment Note:</strong> {outcomes.nqfSummaryNote}</p>
          )}
        </section>
      )}

      <div className="bg-white border border-slate-200 border-t-[3px] border-t-accent rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="text-xs text-slate-600 space-y-1">
          {allOutcomes.length === 0 ? (
            <span className="text-amber-800 font-semibold">
              Add at least 1 learning outcome (or click “Generate Measurable Outcomes” above) to continue.
            </span>
          ) : shortOutcomes.length > 0 ? (
            <span className="text-red-700 font-semibold">
              Write a complete outcome statement (&gt; 5 chars) for:{' '}
              {shortOutcomes.map(o => o.code || 'Outcome').join(', ')}.
            </span>
          ) : vagueWarnings.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 text-amber-800 font-semibold">
              <span>
                {vagueWarnings.length} outcome(s) use vague verbs ({vagueWarnings.map(o => o.code).join(', ')}). Replace with measurable verbs before continuing.
              </span>
              {!readOnly && (
                <button
                  type="button"
                  onClick={handleFixAllVagueVerbs}
                  className="px-2.5 py-1 rounded bg-amber-100 border border-amber-300 hover:border-accent text-amber-950 text-[11px] font-bold cursor-pointer"
                >
                  Fix All Vague Verbs
                </button>
              )}
            </div>
          ) : grammarIssues.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 text-amber-800">
              <span>
                {grammarIssues.length} outcome(s) have syntax or acronym casing advisories ({grammarIssues.map(o => o.code).join(', ')}).
              </span>
              {!readOnly && (
                <button
                  type="button"
                  onClick={handleCleanAllOutcomeSyntax}
                  className="px-2.5 py-1 rounded bg-amber-100 border border-amber-300 hover:border-accent text-amber-950 text-[11px] font-bold cursor-pointer"
                >
                  Clean All Syntax &amp; Casing
                </button>
              )}
            </div>
          ) : (
            'All outcomes are measurable and ready for Stage 4 Assessment Design.'
          )}
        </div>
        <button
          type="button"
          disabled={!canApprove}
          onClick={() => {
            onUpdateProject(
              prev => {
                const cleaned = applyStageTransitionHygiene(prev, 3);
                return {
                  ...cleaned,
                  currentStage: 4,
                  outcomes: {
                    ...cleaned.outcomes,
                    approval: {
                      approved: true,
                      approvedAt: new Date().toISOString(),
                      approvedBy: 'Course Developer',
                    },
                  },
                };
              },
              { trigger: 'stage_approval', summary: 'Approved Stage 3 Learning Outcomes' }
            );
            onApproveAndContinue();
          }}
          className="px-5 py-2.5 rounded-lg bg-primary hover:bg-primary-dark disabled:opacity-50 text-primary-contrast border-b-2 border-accent text-xs font-bold flex items-center gap-2 cursor-pointer"
        >
          <CheckCircle2 className="w-4 h-4 text-accent" />
          <span>Approve Outcomes & Continue to Stage 4</span>
        </button>
      </div>
    </fieldset>
  );
};
