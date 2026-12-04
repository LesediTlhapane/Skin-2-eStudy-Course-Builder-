import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import { isMissingSchemaColumnError } from '../src/server/authMiddleware.js';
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
});
