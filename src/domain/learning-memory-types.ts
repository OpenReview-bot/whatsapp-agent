import type { SqliteStore } from './db';

/** #270: workbook, notebook and compaction types, the protected-rule check and the learning persistence contract, split out of learning-memory.ts. */

export const MAX_FAILURE_LOGS = 50;
export const PROTECTED_RULE_PATTERN = /\p{Nd}|["'“”‘’«»‹›]/u;

/** A rule that names a number or a quoted name is owner policy that compaction never rewords. */
export function isProtectedRule(rule: string): boolean {
  return PROTECTED_RULE_PATTERN.test(rule);
}

export interface CompactionProposal {
  id: string;
  createdAt: number;
  originalRules: string[];
  proposedRules: string[];
  droppedRules: string[];
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function isCompactionProposal(value: unknown): value is CompactionProposal {
  return typeof value === 'object' && value !== null
    && 'id' in value && typeof value.id === 'string'
    && 'createdAt' in value && typeof value.createdAt === 'number'
    && 'originalRules' in value && isStringArray(value.originalRules)
    && 'proposedRules' in value && isStringArray(value.proposedRules)
    && 'droppedRules' in value && isStringArray(value.droppedRules);
}

export interface FailureLogEntry {
  timestamp: string;
  incident: string;
  rootCause: string;
  correctiveAction: string;
}

export interface CustomerProfile {
  traits: string[];
  stage?: string;
  updatedAt?: number;
}

export interface WorkbookState {
  bestPractices: string[];
  failureLogs: FailureLogEntry[];
  enforcedRules: string[];
}

export interface NotebookState {
  threadSemantics: string[];
  customerProfiles: Record<string, CustomerProfile>;
  businessInsights: string[];
}

export interface LearningPersistenceStore {
  saveLearningState(brandId: string, stateType: 'workbook' | 'notebook', content: string): Promise<void> | void;
  getLearningState(brandId: string, stateType: 'workbook' | 'notebook'): Promise<{ content: string; version: number; updatedAt: number } | undefined> | { content: string; version: number; updatedAt: number } | undefined;
  saveReflectionRun?(record: {
    id?: string;
    brandId?: string;
    chatId: string;
    triggerReason: string;
    inputMessageCount: number;
    selfCorrectionsCount?: number;
    rulesAdded?: number;
    factsAdded?: number;
    summary?: string;
    rawEvaluationJson?: Record<string, unknown>;
    createdAt?: number;
  }): Promise<void> | void;
  getReflectionRuns?(chatId?: string, limit?: number): Promise<unknown[]> | unknown[];
}

export interface DualMemoryOptions {
  storageDir?: string;
  persistenceStore?: LearningPersistenceStore;
  sqliteStore?: SqliteStore;
  persistSqlite?: boolean;
  brandId?: string;
  maxRulesThreshold?: number;
  maxTokensThreshold?: number;
}
