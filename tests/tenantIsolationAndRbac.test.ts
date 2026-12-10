import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import { isMissingSchemaColumnError } from '../src/server/authMiddleware.js';
import { createEmptyCourseProject, BENCHMARK_PRESETS } from '../src/data/benchmarks.js';
import { filterEligibleLocalMigrationData } from '../src/utils/localMigration.js';
import {
  buildGenuineHumanSignOff,
  buildSampleCourseProject,
  buildSampleQAReport,
  COMPANY_A_ID,
  COMPANY_B_ID,
  createInMemoryTenantEnv,
} from './helpers/testFixtures.js';

function createTestApp() {
  const env = createInMemoryTenantEnv();
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use(
    '/api',
    createApiRouter({
      rateLimitMaxPerMin: 100,
      rateLimitStore: new MemoryRateLimitStore(),
      tenantDeps: {
        authVerifier: env.authVerifier,
        service: env.service,
        isConfiguredFn: () => true,
      },
    })
  );
  return { app, env };
}

describe('Priority 2 — Tenant Isolation, Multi-Role RBAC & Human Governance Approval', () => {
  it('blocks cross-company X-Company-Id and payload companyId tampering with HTTP 403', async () => {
    const { app } = createTestApp();

    const crossTenantGet = await request(app)
      .get('/api/v2/courses')
      .set('Authorization', 'Bearer token-admin-a')
      .set('X-Company-Id', COMPANY_B_ID);
    expect(crossTenantGet.status).toBe(403);

    const payloadTamperPost = await request(app)
      .post('/api/v2/courses')
      .set('Authorization', 'Bearer token-admin-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        companyId: COMPANY_B_ID,
        project: buildSampleCourseProject({ id: 'course-new', companyId: COMPANY_B_ID }),
      });
    expect(payloadTamperPost.status).toBe(403);
  });

  it('enforces read-only access for viewer across all mutating endpoints', async () => {
    const { app } = createTestApp();

    const readCourses = await request(app)
      .get('/api/v2/courses')
      .set('Authorization', 'Bearer token-viewer-a')
      .set('X-Company-Id', COMPANY_A_ID);
    expect(readCourses.status).toBe(200);

    const createCourse = await request(app)
      .post('/api/v2/courses')
      .set('Authorization', 'Bearer token-viewer-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project: buildSampleCourseProject({ id: 'viewer-course' }) });
    expect(createCourse.status).toBe(403);

    const updateCourse = await request(app)
      .put('/api/v2/courses/course-1')
      .set('Authorization', 'Bearer token-viewer-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ project: buildSampleCourseProject() });
    expect(updateCourse.status).toBe(403);

    const deleteCourse = await request(app)
      .delete('/api/v2/courses/course-1')
      .set('Authorization', 'Bearer token-viewer-a')
      .set('X-Company-Id', COMPANY_A_ID);
    expect(deleteCourse.status).toBe(403);

    const snapshotRes = await request(app)
      .post('/api/v2/courses/course-1/versions')
      .set('Authorization', 'Bearer token-viewer-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        snapshot: {
          id: 'snap-1',
          versionNumber: 1,
          createdAt: new Date().toISOString(),
          stage: 6,
          trigger: 'manual_snapshot',
          summary: 'Attempted viewer snapshot',
          data: buildSampleCourseProject(),
        },
      });
    expect(snapshotRes.status).toBe(403);
  });

  it('prevents authors from completing courses or forging governance approvals while allowing normal authoring', async () => {
    const { app } = createTestApp();

    // Author CAN edit draft courses
    const authorEdit = await request(app)
      .put('/api/v2/courses/course-1')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project: buildSampleCourseProject({ lifecycleStatus: 'awaiting_review' }),
      });
    expect(authorEdit.status).toBe(200);

    // Author CANNOT transition lifecycleStatus to completed
    const authorComplete = await request(app)
      .put('/api/v2/courses/course-1')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project: buildSampleCourseProject({
          lifecycleStatus: 'completed',
          latestQA: buildSampleQAReport({ humanSignOff: buildGenuineHumanSignOff() }),
        }),
      });
    expect(authorComplete.status).toBe(403);

    // Author CANNOT forge SME/ID/Compliance humanSignOff even in draft
    const authorForgeSignoff = await request(app)
      .put('/api/v2/courses/course-1')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project: buildSampleCourseProject({
          lifecycleStatus: 'in_development',
          latestQA: buildSampleQAReport({ humanSignOff: buildGenuineHumanSignOff() }),
        }),
      });
    expect(authorForgeSignoff.status).toBe(403);

    // Author CANNOT invite members or manage company settings
    const authorInvite = await request(app)
      .post('/api/v2/tenant/members/invite')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ email: 'x@acme.test', role: 'viewer', fullName: 'X' });
    expect(authorInvite.status).toBe(403);
  });

  it('allows single-creator QA review and completion while blocking viewers, client-forged approvals, and impersonation', async () => {
    const { app } = createTestApp();

    // 1. Read-only viewer CANNOT approve QA checks or complete courses -> 403
    const viewerApproveRes = await request(app)
      .post('/api/v2/courses/course-1/governance/approve')
      .set('Authorization', 'Bearer token-viewer-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ governanceRole: 'sme', decision: 'approved' });
    expect(viewerApproveRes.status).toBe(403);

    const viewerCompleteRes = await request(app)
      .post('/api/v2/courses/course-1/complete')
      .set('Authorization', 'Bearer token-viewer-a')
      .set('X-Company-Id', COMPANY_A_ID);
    expect(viewerCompleteRes.status).toBe(403);

    // 2. Author/Reviewer CANNOT forge another user's reviewerUserId -> 403
    const impersonateRes = await request(app)
      .post('/api/v2/courses/course-1/governance/approve')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ governanceRole: 'sme', reviewerUserId: 'user-id-a', decision: 'approved' });
    expect(impersonateRes.status).toBe(403);

    // 3. Client CANNOT forge approvals or bypass sign-off in PUT /api/v2/courses/:courseId -> 403
    const forgedPutRes = await request(app)
      .put('/api/v2/courses/course-1')
      .set('Authorization', 'Bearer token-reviewer-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project: buildSampleCourseProject({
          lifecycleStatus: 'completed',
          latestQA: buildSampleQAReport({ humanSignOff: buildGenuineHumanSignOff() }),
        }),
      });
    expect(forgedPutRes.status).toBe(403);

    // 4. Author CAN sign off individual QA roles under their own verified identity (including multiple checks by the same user)
    const authorSmeRes = await request(app)
      .post('/api/v2/courses/course-1/governance/approve')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ governanceRole: 'sme', decision: 'approved' });
    expect(authorSmeRes.status).toBe(200);
    expect(authorSmeRes.body.approval.reviewerUserId).toBe('user-author-a');

    // 5. Another user CANNOT revoke author-a's approval -> 403
    const otherRevokeRes = await request(app)
      .post('/api/v2/courses/course-1/governance/revoke')
      .set('Authorization', 'Bearer token-sme-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ governanceRole: 'sme' });
    expect(otherRevokeRes.status).toBe(403);

    // 6. Cannot complete course until all 3 QA sign-off checks are approved -> 400
    const incompleteReleaseRes = await request(app)
      .post('/api/v2/courses/course-1/complete')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID);
    expect(incompleteReleaseRes.status).toBe(400);

    // 7. Original owner revokes their own SME approval -> 200
    const ownerRevokeRes = await request(app)
      .post('/api/v2/courses/course-1/governance/revoke')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ governanceRole: 'sme' });
    expect(ownerRevokeRes.status).toBe(200);

    // 8. Author CAN approve all 3 QA sign-off checks in one step (governanceRole: 'all') and complete course -> 200
    const approveAllRes = await request(app)
      .post('/api/v2/courses/course-1/governance/approve')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ governanceRole: 'all', decision: 'approved' });
    expect(approveAllRes.status).toBe(200);
    expect(approveAllRes.body.approvals).toHaveLength(3);

    const completeRes = await request(app)
      .post('/api/v2/courses/course-1/complete')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID);
    expect(completeRes.status).toBe(200);
    expect(completeRes.body.course.lifecycleStatus).toBe('completed');
    expect(completeRes.body.course.latestQA.humanSignOff.signedOff).toBe(true);
    expect(completeRes.body.course.latestQA.humanSignOff.roles.sme.reviewerUserId).toBe('user-author-a');
    expect(completeRes.body.course.latestQA.humanSignOff.roles.instructionalDesigner.reviewerUserId).toBe('user-author-a');
    expect(completeRes.body.course.latestQA.humanSignOff.roles.complianceAuthorizer.reviewerUserId).toBe('user-author-a');

    // 9. Completed course governance approvals are strictly immutable -> 409
    const revokeCompletedRes = await request(app)
      .post('/api/v2/courses/course-1/governance/revoke')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ governanceRole: 'sme' });
    expect(revokeCompletedRes.status).toBe(409);

    const reapproveCompletedRes = await request(app)
      .post('/api/v2/courses/course-1/governance/approve')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ governanceRole: 'compliance_authorizer', decision: 'rejected' });
    expect(reapproveCompletedRes.status).toBe(409);

    // 10. Saving a completed course after a QA re-run or stale local recovery draft
    // (carrying empty/unsigned humanSignOff) preserves immutable approvals and succeeds -> 200
    const saveAfterQaRerunRes = await request(app)
      .put('/api/v2/courses/course-1')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project: {
          ...completeRes.body.course,
          lifecycleStatus: 'awaiting_review',
          latestQA: buildSampleQAReport({
            weightedScore: 95,
            humanSignOff: { signedOff: false, reviewerName: '' },
          }),
        },
      });
    expect(saveAfterQaRerunRes.status).toBe(200);
    expect(saveAfterQaRerunRes.body.course.lifecycleStatus).toBe('completed');
    expect(saveAfterQaRerunRes.body.course.latestQA.weightedScore).toBe(95);
    expect(saveAfterQaRerunRes.body.course.latestQA.humanSignOff.signedOff).toBe(true);
    expect(saveAfterQaRerunRes.body.course.latestQA.humanSignOff.roles.sme.reviewerUserId).toBe(
      'user-author-a'
    );
    expect(
      saveAfterQaRerunRes.body.course.latestQA.humanSignOff.roles.instructionalDesigner
        .reviewerUserId
    ).toBe('user-author-a');
    expect(
      saveAfterQaRerunRes.body.course.latestQA.humanSignOff.roles.complianceAuthorizer
        .reviewerUserId
    ).toBe('user-author-a');

    // 11. Attempting to overwrite/forge approvals via PUT on a completed course is still rejected -> 409
    const forgedCompletedPutRes = await request(app)
      .put('/api/v2/courses/course-1')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project: {
          ...completeRes.body.course,
          latestQA: buildSampleQAReport({
            humanSignOff: {
              ...buildGenuineHumanSignOff(),
              reviewerName: 'Forged Reviewer',
            },
          }),
        },
      });
    expect(forgedCompletedPutRes.status).toBe(409);
    expect(String(forgedCompletedPutRes.body.error || '').toLowerCase()).toContain('immutable');
  });

  it('enforces aligned frontend/backend RBAC across sources, templates, courses, versions, and admin governance assignment', async () => {
    const { app } = createTestApp();

    // Reviewer CANNOT upload sources, delete courses, or manage templates (View-only for sources)
    const reviewerUpload = await request(app)
      .post('/api/v2/sources/upload')
      .set('Authorization', 'Bearer token-reviewer-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        fileName: 'policy.txt',
        mimeType: 'text/plain',
        base64Data: Buffer.from('POPIA policy text').toString('base64'),
      });
    expect(reviewerUpload.status).toBe(403);

    const reviewerAnalyse = await request(app)
      .post('/api/v2/sources/analyse')
      .set('Authorization', 'Bearer token-reviewer-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ title: 'Source', rawText: 'Text' });
    expect(reviewerAnalyse.status).toBe(403);

    const reviewerDeleteCourse = await request(app)
      .delete('/api/v2/courses/course-1')
      .set('Authorization', 'Bearer token-reviewer-a')
      .set('X-Company-Id', COMPANY_A_ID);
    expect(reviewerDeleteCourse.status).toBe(403);

    const reviewerTemplateSave = await request(app)
      .post('/api/v2/templates')
      .set('Authorization', 'Bearer token-reviewer-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ template: { id: 'tpl-1', name: 'Custom Tpl' } });
    expect(reviewerTemplateSave.status).toBe(403);

    // Author CAN upload sources and create templates
    const authorUpload = await request(app)
      .post('/api/v2/sources/upload')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        fileName: 'policy.txt',
        mimeType: 'text/plain',
        base64Data: Buffer.from('POPIA policy text').toString('base64'),
      });
    expect(authorUpload.status).toBe(201);
    const uploadedSourceId = authorUpload.body.sourceId;

    // Reviewer CAN download signed source URL for read/review, but CANNOT delete it
    const reviewerSignedUrl = await request(app)
      .get(`/api/v2/sources/${uploadedSourceId}/signed-url`)
      .set('Authorization', 'Bearer token-reviewer-a')
      .set('X-Company-Id', COMPANY_A_ID);
    expect(reviewerSignedUrl.status).toBe(200);

    const reviewerDeleteSource = await request(app)
      .delete(`/api/v2/sources/${uploadedSourceId}`)
      .set('Authorization', 'Bearer token-reviewer-a')
      .set('X-Company-Id', COMPANY_A_ID);
    expect(reviewerDeleteSource.status).toBe(403);

    const authorTemplateSave = await request(app)
      .post('/api/v2/templates')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ template: { id: 'tpl-author-1', name: 'Author Company Template' } });
    expect(authorTemplateSave.status).toBe(201);

    // Company Admin can explicitly assign a governance role to themselves -> then approve SME
    const assignAdminGovRes = await request(app)
      .patch('/api/v2/tenant/members/mem-admin-a')
      .set('Authorization', 'Bearer token-admin-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ governanceRoles: ['sme'] });
    expect(assignAdminGovRes.status).toBe(200);
    expect(assignAdminGovRes.body.member.governanceRoles).toEqual(['sme']);

    const adminGovApprove = await request(app)
      .post('/api/v2/courses/course-1/governance/approve')
      .set('Authorization', 'Bearer token-admin-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({ governanceRole: 'sme', decision: 'approved' });
    expect(adminGovApprove.status).toBe(200);
  });

  it('detects missing course_approvals active/governance_role schema cache errors cleanly for legacy DB fallback', () => {
    expect(
      isMissingSchemaColumnError(
        {
          code: 'PGRST204',
          message: "Could not find the 'active' column of 'course_approvals' in the schema cache",
        },
        'active'
      )
    ).toBe(true);
    expect(
      isMissingSchemaColumnError(
        {
          code: 'PGRST204',
          message:
            "Could not find the 'governance_role' column of 'course_approvals' in the schema cache",
        },
        'governance_role'
      )
    ).toBe(true);
  });

  it('lists all 9+ courses in a company workspace, supports full individual course hydration, and isolates cross-company reads', async () => {
    const { app } = createTestApp();

    // Seed 9 additional courses in Company A (10 total including course-1) and 2 in Company B
    for (let i = 2; i <= 10; i++) {
      const createA = await request(app)
        .post('/api/v2/courses')
        .set('Authorization', 'Bearer token-admin-a')
        .set('X-Company-Id', COMPANY_A_ID)
        .send({
          project: buildSampleCourseProject({
            id: `course-a-${i}`,
            companyId: COMPANY_A_ID,
            brief: {
              ...buildSampleCourseProject().brief,
              title: `Acme Programme ${i}`,
              code: `ACM-${i}`,
            },
          }),
        });
      expect(createA.status).toBe(201);
    }

    for (let j = 1; j <= 2; j++) {
      const createB = await request(app)
        .post('/api/v2/courses')
        .set('Authorization', 'Bearer token-admin-b')
        .set('X-Company-Id', COMPANY_B_ID)
        .send({
          project: buildSampleCourseProject({
            id: `course-b-${j}`,
            companyId: COMPANY_B_ID,
            brief: {
              ...buildSampleCourseProject().brief,
              title: `Beta Programme ${j}`,
              code: `BET-${j}`,
            },
          }),
        });
      expect(createB.status).toBe(201);
    }

    // Company A receives all 10 courses and zero Company B courses
    const listA = await request(app)
      .get('/api/v2/courses')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID);
    expect(listA.status).toBe(200);
    expect(listA.body.totalCount).toBe(10);
    expect(listA.body.courses).toHaveLength(10);
    expect(listA.body.courses.every((c: any) => c.companyId === COMPANY_A_ID)).toBe(true);

    // Company B receives strictly its own 2 courses
    const listB = await request(app)
      .get('/api/v2/courses')
      .set('Authorization', 'Bearer token-admin-b')
      .set('X-Company-Id', COMPANY_B_ID);
    expect(listB.status).toBe(200);
    expect(listB.body.totalCount).toBe(2);
    expect(listB.body.courses).toHaveLength(2);
    expect(listB.body.courses.every((c: any) => c.companyId === COMPANY_B_ID)).toBe(true);

    // Full course hydration endpoint succeeds for owning company and denies/not-founds cross-company
    const hydrateA = await request(app)
      .get('/api/v2/courses/course-a-9')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID);
    expect(hydrateA.status).toBe(200);
    expect(hydrateA.body.course.id).toBe('course-a-9');

    const crossHydrateB = await request(app)
      .get('/api/v2/courses/course-a-9')
      .set('Authorization', 'Bearer token-admin-b')
      .set('X-Company-Id', COMPANY_B_ID);
    expect(crossHydrateB.status).toBe(404);
  });

  it('blocks migrating courses or templates belonging to another company workspace via API', async () => {
    const { app } = createTestApp();

    // 1. Payload explicitly declaring Company A's companyId cannot be migrated into Company B -> 403
    const crossCompanyProjRes = await request(app)
      .post('/api/v2/courses/migrate-local')
      .set('Authorization', 'Bearer token-admin-b')
      .set('X-Company-Id', COMPANY_B_ID)
      .send({
        projects: [buildSampleCourseProject({ id: 'course-from-a', companyId: COMPANY_A_ID })],
        customTemplates: [],
      });
    expect(crossCompanyProjRes.status).toBe(403);

    // 2. Even if client strips companyId, migrating a course ID already owned by Company A into Company B -> 403
    const strippedCompanyProjRes = await request(app)
      .post('/api/v2/courses/migrate-local')
      .set('Authorization', 'Bearer token-admin-b')
      .set('X-Company-Id', COMPANY_B_ID)
      .send({
        projects: [{ ...buildSampleCourseProject({ id: 'course-1' }), companyId: undefined }],
        customTemplates: [],
      });
    expect(strippedCompanyProjRes.status).toBe(403);

    // 3. Cross-company custom template migration into Company B -> 403
    const crossCompanyTplRes = await request(app)
      .post('/api/v2/courses/migrate-local')
      .set('Authorization', 'Bearer token-admin-b')
      .set('X-Company-Id', COMPANY_B_ID)
      .send({
        projects: [],
        customTemplates: [{ id: 'tpl-a-1', name: 'Acme Custom', companyId: COMPANY_A_ID }],
      });
    expect(crossCompanyTplRes.status).toBe(403);

    // 4. Genuine un-tenanted local-only course can still be migrated into Company B and deduplicated
    const legitLocalCourse = {
      ...buildSampleCourseProject({ id: 'legacy-local-only-1' }),
      companyId: undefined,
    };
    const legitMigrateRes = await request(app)
      .post('/api/v2/courses/migrate-local')
      .set('Authorization', 'Bearer token-admin-b')
      .set('X-Company-Id', COMPANY_B_ID)
      .send({
        projects: [legitLocalCourse],
        customTemplates: [],
      });
    expect(legitMigrateRes.status).toBe(200);
    expect(legitMigrateRes.body.migratedCourses).toBe(1);

    const listB = await request(app)
      .get('/api/v2/courses')
      .set('Authorization', 'Bearer token-admin-b')
      .set('X-Company-Id', COMPANY_B_ID);
    expect(listB.body.courses).toHaveLength(1);
    expect(listB.body.courses[0].id).toBe('legacy-local-only-1');
    expect(listB.body.courses[0].companyId).toBe(COMPANY_B_ID);
  });

  it('filters out Company A courses, claimed local copies, and untouched auto-starter stubs when entering Company B', () => {
    const companyACourse = buildSampleCourseProject({ id: 'crs-a-1', companyId: COMPANY_A_ID });
    const claimedLegacyCourse = {
      ...buildSampleCourseProject({ id: 'crs-claimed-a' }),
      companyId: undefined,
    };
    const untouchedAutoStarter = createEmptyCourseProject({
      templateId: 'tpl-technical-engineering',
      templateName: 'Technical & Engineering Mastery Template',
      creationMode: 'brief',
      preset: BENCHMARK_PRESETS[0],
    });
    const genuineUnownedDraft = {
      ...buildSampleCourseProject({ id: 'crs-real-local-draft' }),
      companyId: undefined,
    };

    const eligibleForB = filterEligibleLocalMigrationData({
      localProjects: [
        companyACourse,
        claimedLegacyCourse,
        untouchedAutoStarter,
        genuineUnownedDraft,
      ],
      localTemplates: [
        {
          id: 'tpl-company-a',
          name: 'Acme Template',
          category: 'Custom',
          description: '',
          version: '1.0',
          defaultAiMode: 'none',
          qualityRules: [],
          sections: [],
          companyId: COMPANY_A_ID,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'tpl-local-only',
          name: 'Local Template',
          category: 'Custom',
          description: '',
          version: '1.0',
          defaultAiMode: 'none',
          qualityRules: [],
          sections: [],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      cloudProjects: [],
      cloudTemplates: [],
      targetCompanyId: COMPANY_B_ID,
      ownershipMap: {
        projects: { 'crs-claimed-a': COMPANY_A_ID },
        templates: {},
      },
    });

    expect(eligibleForB.projects.map(p => p.id)).toEqual(['crs-real-local-draft']);
    expect(eligibleForB.customTemplates.map(t => t.id)).toEqual(['tpl-local-only']);
  });

  it('heals legacy completed courses carrying stale cross-company SME approvals on save while still blocking new cross-company completion', async () => {
    const { app, env } = createTestApp();

    // Simulate a legacy completed course in Company B whose stored latestQA.humanSignOff still holds Company A SME approval
    const legacyCompletedCourse = buildSampleCourseProject({
      id: 'course-legacy-ee',
      companyId: COMPANY_B_ID,
      lifecycleStatus: 'completed',
      brief: {
        ...buildSampleCourseProject().brief,
        title: 'The Use of AI in Electrical Engineering',
      },
      latestQA: buildSampleQAReport({
        humanSignOff: buildGenuineHumanSignOff(), // companyId: COMPANY_A_ID!
      }),
    });

    await env.service.saveCourse(COMPANY_B_ID, 'user-admin-b', legacyCompletedCourse);

    // 1. Editing and saving in Company B heals stale cross-company SME approval and downgrades to awaiting_review (200 OK)
    const editedPayload = {
      ...legacyCompletedCourse,
      brief: {
        ...legacyCompletedCourse.brief,
        code: 'EE-AI-101',
      },
    };
    const saveRes = await request(app)
      .put('/api/v2/courses/course-legacy-ee')
      .set('Authorization', 'Bearer token-admin-b')
      .set('X-Company-Id', COMPANY_B_ID)
      .send({ project: editedPayload });

    expect(saveRes.status).toBe(200);
    expect(saveRes.body.course.brief.code).toBe('EE-AI-101');
    expect(saveRes.body.course.lifecycleStatus).toBe('awaiting_review');
    expect(saveRes.body.course.latestQA.humanSignOff.signedOff).toBe(false);

    // 2. Trying to force lifecycleStatus back to 'completed' without Company B approvals MUST still fail (400)
    const forceCompleteRes = await request(app)
      .put('/api/v2/courses/course-legacy-ee')
      .set('Authorization', 'Bearer token-admin-b')
      .set('X-Company-Id', COMPANY_B_ID)
      .send({
        project: {
          ...saveRes.body.course,
          lifecycleStatus: 'completed',
        },
      });
    expect(forceCompleteRes.status).toBe(400);

    // 3. Company B admin can now approve all governance roles and re-complete cleanly under Company B
    const approveRes = await request(app)
      .post('/api/v2/courses/course-legacy-ee/governance/approve')
      .set('Authorization', 'Bearer token-admin-b')
      .set('X-Company-Id', COMPANY_B_ID)
      .send({ governanceRole: 'all', decision: 'approved' });
    expect(approveRes.status).toBe(200);

    const completeRes = await request(app)
      .post('/api/v2/courses/course-legacy-ee/complete')
      .set('Authorization', 'Bearer token-admin-b')
      .set('X-Company-Id', COMPANY_B_ID);
    expect(completeRes.status).toBe(200);
    expect(completeRes.body.course.lifecycleStatus).toBe('completed');
    expect(completeRes.body.course.latestQA.humanSignOff.roles.sme.companyId).toBe(COMPANY_B_ID);
  });
});
