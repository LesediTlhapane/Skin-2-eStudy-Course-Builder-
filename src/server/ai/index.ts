export { aiRouter } from './aiRouter.js';
export {
  PRIMARY_GROQ_MODEL,
  SECONDARY_GROQ_MODEL,
  checkKeysConfigured,
  getBackupModelForProvider,
  getDefaultModelForProvider,
  getRegisteredModels,
} from './modelRegistry.js';
export { extractUploadedDocumentText } from './documentParser.js';
export {
  analyseSourceDocumentWithAI,
  diagnoseExistingCourseWithAI,
  analyseCourseBriefWithAI,
  proposeCurriculumWithAI,
  auditCurriculumCoverageWithAI,
  generateOutcomesWithAI,
  designAssessmentsWithAI,
  generateModuleContentWithAI,
  generateModuleScaffoldWithAI,
  generateSingleLessonWithAI,
  generateCourseIntroductionWithAI,
  regenerateComponentWithAI,
  processCopilotChatWithAI,
  draftCourseFromCopilotPromptWithAI,
  extractTemplateFromDocumentWithAI,
  generateOrRefineTemplateWithCopilotAI,
} from './stageTasks.js';
export {
  buildDeterministicPartialQAResult,
  computeAssessmentAlignmentFlags,
  detectDeterministicCriticalFailures,
  evaluateCourseQAWithAI,
  remediateCourseQualityWithAI,
} from './qaEngineServer.js';
export {
  parseFilledTemplateTextDeterministically,
  parseFilledCourseBriefWithAI,
} from './templateRoundTrip.js';
