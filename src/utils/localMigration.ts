import type { CourseProject, CourseTemplate } from '../types.js';

const LOCAL_MIGRATION_OWNERS_KEY = 'estudy_v2_local_migration_owners_v1';

export interface LocalMigrationOwnershipMap {
  projects: Record<string, string>;
  templates: Record<string, string>;
}

function emptyOwnershipMap(): LocalMigrationOwnershipMap {
  return { projects: {}, templates: {} };
}

export function readLocalMigrationOwnership(): LocalMigrationOwnershipMap {
  if (typeof localStorage === 'undefined') return emptyOwnershipMap();
  try {
    const raw = localStorage.getItem(LOCAL_MIGRATION_OWNERS_KEY);
    if (!raw) return emptyOwnershipMap();
    const parsed = JSON.parse(raw);
    return {
      projects:
        parsed?.projects && typeof parsed.projects === 'object' ? { ...parsed.projects } : {},
      templates:
        parsed?.templates && typeof parsed.templates === 'object' ? { ...parsed.templates } : {},
    };
  } catch {
    return emptyOwnershipMap();
  }
}

export function recordLocalMigrationOwnership(
  companyId: string,
  projectIds: string[],
  templateIds: string[]
): LocalMigrationOwnershipMap {
  const current = readLocalMigrationOwnership();
  if (!companyId) return current;

  for (const id of projectIds) {
    const clean = String(id || '').trim();
    if (clean && !current.projects[clean]) {
      current.projects[clean] = companyId;
    }
  }
  for (const id of templateIds) {
    const clean = String(id || '').trim();
    if (clean && !current.templates[clean]) {
      current.templates[clean] = companyId;
    }
  }

  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(LOCAL_MIGRATION_OWNERS_KEY, JSON.stringify(current));
    } catch {
      /* ignore localStorage quota/availability errors */
    }
  }
  return current;
}

/**
 * Legacy offline mode previously auto-seeded an empty BENCHMARK_PRESETS[0]
 * starter course whenever IndexedDB was empty (even on the auth screen).
 * Exclude untouched auto-seeded starter stubs from cloud migration prompts.
 */
export function isUntouchedAutoStarterProject(project: CourseProject | null | undefined): boolean {
  if (!project) return false;
  const title = String(project.brief?.title || '').trim();
  const code = String(project.brief?.code || '').trim();
  const matchesSeededBrief =
    code === 'EST-CHE-AI-201' && title === 'AI for Chemical Engineering';
  if (!matchesSeededBrief) return false;

  const hasModules = (project.curriculum?.modules?.length || 0) > 0;
  const hasOutcomes = (project.outcomes?.courseOutcomes?.length || 0) > 0;
  const hasAssessments = (project.assessments?.items?.length || 0) > 0;
  const hasContent = (project.content?.modules?.length || 0) > 0;
  const hasSources = (project.sources?.length || 0) > 0;
  const hasVersions = (project.versions?.length || 0) > 0;
  const untouchedTimestamp =
    !project.updatedAt ||
    !project.createdAt ||
    project.updatedAt === project.createdAt;

  return (
    project.currentStage === 1 &&
    project.lifecycleStatus === 'draft' &&
    !hasModules &&
    !hasOutcomes &&
    !hasAssessments &&
    !hasContent &&
    !hasSources &&
    !hasVersions &&
    untouchedTimestamp
  );
}

export function filterEligibleLocalMigrationData(params: {
  localProjects: CourseProject[];
  localTemplates: CourseTemplate[];
  cloudProjects: CourseProject[];
  cloudTemplates: CourseTemplate[];
  targetCompanyId: string | null | undefined;
  ownershipMap?: LocalMigrationOwnershipMap;
}): {
  projects: CourseProject[];
  customTemplates: CourseTemplate[];
} {
  const targetCompanyId = String(params.targetCompanyId || '').trim();
  if (!targetCompanyId) {
    return { projects: [], customTemplates: [] };
  }

  const ownership = params.ownershipMap || readLocalMigrationOwnership();

  const cloudProjectIds = new Set(
    (params.cloudProjects || []).flatMap(p =>
      [p?.id, p?.localSourceId].filter((v): v is string => Boolean(v && String(v).trim()))
    )
  );
  const cloudTemplateIds = new Set(
    (params.cloudTemplates || []).flatMap(t =>
      [t?.id, t?.localSourceId].filter((v): v is string => Boolean(v && String(v).trim()))
    )
  );

  const eligibleProjects = (params.localProjects || []).filter(proj => {
    if (!proj?.id) return false;

    const projCompanyId = String(proj.companyId || '').trim();
    if (projCompanyId && projCompanyId !== targetCompanyId) {
      return false;
    }

    const ownerById = ownership.projects[proj.id];
    if (ownerById && ownerById !== targetCompanyId) {
      return false;
    }
    const ownerBySource = proj.localSourceId ? ownership.projects[proj.localSourceId] : undefined;
    if (ownerBySource && ownerBySource !== targetCompanyId) {
      return false;
    }

    if (
      cloudProjectIds.has(proj.id) ||
      (proj.localSourceId && cloudProjectIds.has(proj.localSourceId))
    ) {
      return false;
    }

    if (isUntouchedAutoStarterProject(proj)) {
      return false;
    }

    return true;
  });

  const eligibleTemplates = (params.localTemplates || []).filter(tpl => {
    if (!tpl?.id) return false;
    if (tpl.isSystemReference || tpl.visibility === 'system') return false;

    const tplCompanyId = String(tpl.companyId || '').trim();
    if (tplCompanyId && tplCompanyId !== targetCompanyId) {
      return false;
    }

    const ownerById = ownership.templates[tpl.id];
    if (ownerById && ownerById !== targetCompanyId) {
      return false;
    }
    const ownerBySource = tpl.localSourceId ? ownership.templates[tpl.localSourceId] : undefined;
    if (ownerBySource && ownerBySource !== targetCompanyId) {
      return false;
    }

    if (
      cloudTemplateIds.has(tpl.id) ||
      (tpl.localSourceId && cloudTemplateIds.has(tpl.localSourceId))
    ) {
      return false;
    }

    return true;
  });

  return {
    projects: eligibleProjects,
    customTemplates: eligibleTemplates,
  };
}
