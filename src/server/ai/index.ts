export { aiRouter, createAIRouter, extractAndParseJSON } from './aiRouter.js';
export { getThirdProviderConfig } from './backupProvider.js';
export {
  MemoryProviderStateStore,
  SupabaseProviderStateStore,
  getProviderStateStore,
  resetProviderStateStoreForTest,
  setProviderStateStoreForTest,
} from './providerStateStore.js';
export {
  GEMINI_DEFAULT_MODEL,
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
  repairAssessmentItemWithAI,
  generateModuleCaseStudiesWithAI,
  generateModuleScenariosWithAI,
  generateModuleKnowledgeChecksWithAI,
  generateLessonCoreWithAI,
  generateLessonPracticeWithAI,
  generateModuleContentWithAI,
  generateModuleScaffoldWithAI,
  generateSingleLessonWithAI,
  generateCourseIntroductionWithAI,
  regenerateComponentWithAI,
  expandTemplateStubsWithAI,
  summarizeLessonForContext,
  summarizeModuleForContext,
  processCopilotChatWithAI,
  parseCopilotChatResult,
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
  buildPrioritisedRepairPlan,
  evaluateHumanVerificationRequirements,
  runCourseQualityOptimizationLoop,
  runDeterministicCourseOptimization,
  runSingleOptimizationCycle,
} from './courseQualityOptimizer.js';
export {
  parseFilledTemplateTextDeterministically,
  parseFilledCourseBriefWithAI,
} from './templateRoundTrip.js';
