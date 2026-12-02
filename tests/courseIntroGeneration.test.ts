import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { aiRouter } from '../src/server/ai/aiRouter.js';
import { createApiRouter, MemoryRateLimitStore } from '../src/server/apiRouter.js';
import { compactProjectForApi } from '../src/utils/apiClient.js';
import {
  buildSampleCourseProject,
  COMPANY_A_ID,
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

describe('Stage 5 Course Introduction AI Generation Integration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Stage5Content sends { project, provider, model } instead of unwrapped brief/curriculum properties', () => {
    const stage5Path = path.resolve(process.cwd(), 'src/components/stages/Stage5Content.tsx');
    const source = fs.readFileSync(stage5Path, 'utf8');

    const introEndpointCalls = source.match(/\/api\/v2\/content\/generate-course-intro/g) || [];
    expect(introEndpointCalls.length).toBe(2);
    expect(source).toContain('project: compactProjectForApi(project)');
    expect(source).not.toMatch(
      /generate-course-intro['"],\s*\{\s*brief:\s*project\.brief/s
    );
  });

  it('rejects requests missing the project property with HTTP 400', async () => {
    const { app } = createTestApp();
    const project = buildSampleCourseProject();

    const res = await request(app)
      .post('/api/v2/content/generate-course-intro')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        brief: project.brief,
        curriculum: project.curriculum,
        outcomes: project.outcomes,
        assessments: project.assessments,
        provider: 'groq',
        model: 'llama-3.3-70b-versatile',
      });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      success: false,
      error: 'Missing project payload.',
    });
  });

  it('accepts { project, provider, model } and returns all six populated Course Introduction fields', async () => {
    const { app } = createTestApp();
    const project = buildSampleCourseProject();
    const compactedProject = compactProjectForApi(project);

    const expectedIntro = {
      whyThisMatters:
        'Uncontrolled handling of employee and client records exposes teams to POPIA enforcement and trust erosion.',
      intendedLearners:
        'South African operational team leads, HR coordinators, and line managers overseeing daily data workflows.',
      prerequisitesSummary:
        'Completed workplace induction and working familiarity with team spreadsheets and ticketing tools.',
      outcomesOverview:
        'Graduates evaluate lawful processing bases under Section 11 and design practical Section 19 safeguards.',
      structureRoadmap:
        'Module 1 builds core governance judgment around lawful processing grounds before moving into workplace audits.',
      assessmentOverview:
        'Balanced 50% Knowledge Check and 50% Workplace Security Safeguards Audit Task with a 70% pass requirement.',
    };

    const executeSpy = vi.spyOn(aiRouter, 'execute').mockResolvedValueOnce({
      provider: 'groq',
      model: 'llama-3.3-70b-versatile',
      text: JSON.stringify(expectedIntro),
      durationMs: 120,
    });

    const res = await request(app)
      .post('/api/v2/content/generate-course-intro')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project: compactedProject,
        provider: 'groq',
        model: 'llama-3.3-70b-versatile',
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(executeSpy.mock.calls[0][0].provider).toBe('groq');
    expect(executeSpy.mock.calls[0][0].model).toBe('llama-3.3-70b-versatile');
    expect(executeSpy.mock.calls[0][0].prompt).toContain(project.brief.title);

    const intro = res.body.courseIntroduction;
    expect(intro).toEqual({
      ...expectedIntro,
      editStatus: 'ai_draft',
    });
  });

  it('preserves existing stored course introduction content when AI generation fails', async () => {
    const { app, env } = createTestApp();
    const existingIntro = {
      whyThisMatters: 'User-entered strategic rationale that must remain intact.',
      intendedLearners: 'User-entered intended learners.',
      prerequisitesSummary: 'User-entered prerequisites.',
      outcomesOverview: 'User-entered outcomes overview.',
      structureRoadmap: 'User-entered structure roadmap.',
      assessmentOverview: 'User-entered assessment overview.',
      editStatus: 'human_edited' as const,
    };

    const project = buildSampleCourseProject();
    project.content.courseIntroduction = existingIntro;
    await env.service.saveCourse(COMPANY_A_ID, 'user-author-a', project, 'course-1');

    vi.spyOn(aiRouter, 'execute').mockRejectedValueOnce(new Error('Upstream AI error'));

    const res = await request(app)
      .post('/api/v2/content/generate-course-intro')
      .set('Authorization', 'Bearer token-author-a')
      .set('X-Company-Id', COMPANY_A_ID)
      .send({
        project: compactProjectForApi(project),
        provider: 'groq',
        model: 'llama-3.3-70b-versatile',
      });

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.success).toBe(false);

    const saved = await env.service.getCourse?.(COMPANY_A_ID, 'course-1');
    expect(saved?.content.courseIntroduction).toEqual(existingIntro);
  });
});
