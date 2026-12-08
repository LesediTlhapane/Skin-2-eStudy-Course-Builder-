import type {
  CourseProject,
  CurriculumModulePlan,
  GeneratedModuleContent,
} from '../types.js';

function fnv1aHash(str: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

class BoundedValidationCache<T> {
  private map = new Map<string, T>();
  constructor(private readonly maxEntries: number) {}

  get(key: string): T | undefined {
    const val = this.map.get(key);
    if (val !== undefined) {
      // Refresh LRU ordering
      this.map.delete(key);
      this.map.set(key, val);
    }
    return val;
  }

  set(key: string, value: T): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, value);
  }

  clear(): void {
    this.map.clear();
  }

  size(): number {
    return this.map.size;
  }
}

const moduleValidationCache = new BoundedValidationCache<unknown>(160);
const stage4ValidationCache = new BoundedValidationCache<unknown>(80);
const readinessCache = new BoundedValidationCache<unknown>(60);

export function computeModuleValidationSignature(
  project: CourseProject,
  modPlan: CurriculumModulePlan | undefined,
  modContent: GeneratedModuleContent | undefined
): string {
  const canonical = {
    moduleId: modContent?.moduleId || modPlan?.id || '',
    briefScope: {
      title: project.brief?.title || '',
      industryDomain: project.brief?.industryDomain || '',
      aiIntegrationMode: project.brief?.aiIntegrationMode || 'optional',
      saEnabled: Boolean(project.brief?.saCompliance?.enabled),
      nqfLevel: project.brief?.saCompliance?.nqfLevel || '',
      declaredDuration: project.brief?.estimatedDuration || '',
    },
    sources: (project.sources || []).map(s => ({
      id: s.id,
      verificationStatus: s.verificationStatus,
    })),
    relevantOutcomes: [
      ...(project.outcomes?.courseOutcomes || []),
      ...(project.outcomes?.moduleOutcomes || []).filter(
        mo => mo.moduleId === (modContent?.moduleId || modPlan?.id)
      ),
    ].map(o => ({
      id: o.id,
      code: o.code,
      bloomLevel: o.bloomLevel,
      statement: o.statement,
    })),
    plannedModule: modPlan
      ? {
          id: modPlan.id,
          order: modPlan.order,
          title: modPlan.title,
          purpose: modPlan.purpose,
          lessons: (modPlan.lessons || []).map(l => ({
            id: l.id,
            title: l.title,
            durationMinutes: l.durationMinutes,
            outcomeIds: l.outcomeIds || [],
            needsAuthoring: Boolean(l.needsAuthoring),
          })),
        }
      : null,
    contentModule: modContent
      ? {
          id: modContent.id,
          moduleId: modContent.moduleId,
          moduleNumber: modContent.moduleNumber,
          title: modContent.title,
          introduction: modContent.introduction,
          summary: modContent.summary,
          learningObjectives: modContent.learningObjectives,
          editStatus: modContent.editStatus,
          lessons: (modContent.lessons || []).map(l => ({
            id: l.id,
            lessonPlanId: l.lessonPlanId,
            title: l.title,
            durationMinutes: l.durationMinutes,
            outcomeIds: l.outcomeIds || [],
            explanation: l.explanation,
            workedExamples: l.workedExamples,
            practicalApplication: l.practicalApplication,
            guidedActivity: l.guidedActivity,
            keyTerminology: l.keyTerminology,
            sourceClaims: l.sourceClaims,
            needsAuthoring: Boolean(l.needsAuthoring),
            editStatus: l.editStatus,
          })),
          scenarios: modContent.scenarios,
          workplaceCaseStudies: modContent.workplaceCaseStudies,
          knowledgeChecks: modContent.knowledgeChecks,
        }
      : null,
  };
  return fnv1aHash(JSON.stringify(canonical));
}

export function getCachedModuleValidation<T>(
  signature: string,
  computeFn: () => T
): { result: T; fromCache: boolean } {
  const hit = moduleValidationCache.get(signature) as T | undefined;
  if (hit !== undefined) {
    return { result: hit, fromCache: true };
  }
  const computed = computeFn();
  moduleValidationCache.set(signature, computed);
  return { result: computed, fromCache: false };
}

export function computeStage4ValidationSignature(project: CourseProject): string {
  const canonical = {
    outcomes: [
      ...(project.outcomes?.courseOutcomes || []),
      ...(project.outcomes?.moduleOutcomes || []),
    ].map(o => ({
      id: o.id,
      moduleId: o.moduleId || '',
      code: o.code,
      bloomLevel: o.bloomLevel,
      statement: o.statement,
    })),
    plannedLessons: (project.curriculum?.modules || []).map(m => ({
      id: m.id,
      title: m.title,
      purpose: m.purpose,
      lessons: (m.lessons || []).map(l => ({
        id: l.id,
        outcomeIds: l.outcomeIds || [],
        needsAuthoring: Boolean(l.needsAuthoring),
      })),
    })),
    assessments: project.assessments,
  };
  return fnv1aHash(JSON.stringify(canonical));
}

export function getCachedStage4Validation<T>(
  signature: string,
  computeFn: () => T
): { result: T; fromCache: boolean } {
  const hit = stage4ValidationCache.get(signature) as T | undefined;
  if (hit !== undefined) {
    return { result: hit, fromCache: true };
  }
  const computed = computeFn();
  stage4ValidationCache.set(signature, computed);
  return { result: computed, fromCache: false };
}

export function getCachedCourseReadiness<T>(
  signature: string,
  computeFn: () => T
): { result: T; fromCache: boolean } {
  const hit = readinessCache.get(signature) as T | undefined;
  if (hit !== undefined) {
    return { result: hit, fromCache: true };
  }
  const computed = computeFn();
  readinessCache.set(signature, computed);
  return { result: computed, fromCache: false };
}

export function clearValidationCaches(): void {
  moduleValidationCache.clear();
  stage4ValidationCache.clear();
  readinessCache.clear();
}

export function getValidationCacheStats() {
  return {
    moduleEntries: moduleValidationCache.size(),
    stage4Entries: stage4ValidationCache.size(),
    readinessEntries: readinessCache.size(),
  };
}
