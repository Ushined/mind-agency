// @ts-nocheck
/**
 * Experience Memory — v1.0
 *
 * Agents learn from past failures and successes.
 * Every failure analysis and recovery outcome is recorded as an Experience.
 * Before executing a task, agents retrieve relevant experiences ("How did we
 * handle this last time?") to avoid repeating mistakes.
 *
 * Architecture:
 *   Failure Analyzer → Experience Memory (record failure)
 *   Scheduler → Experience Memory (retrieve before dispatch)
 *   Agent completes task → Experience Memory (record success/lesson)
 *
 * Storage: .mind/experiences/<id>.json
 * Search:  BGE-small-zh embedding + TF-IDF dual-channel (same as memory.ts)
 *
 * Experience types:
 *   1. failure   — Something went wrong (from Failure Analyzer)
 *   2. recovery  — How a failure was resolved
 *   3. success   — A successful approach worth remembering
 *   4. lesson    — A general learning extracted from experience
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { MIND_DIR } from './data-dir';
import { agentCache } from './cache';
import { atomicWrite } from './atomic';

// ── Types ────────────────────────────────────────────────

export type ExperienceType = 'failure' | 'recovery' | 'success' | 'lesson';
export type ActionResult = 'succeeded' | 'failed' | 'partial';

export interface Experience {
  id: string;
  type: ExperienceType;
  task_description: string;
  agent: string;
  tool?: string;
  // Failure context (for failure/recovery types)
  failure_type?: string;
  root_cause?: string;
  severity?: string;
  // Action taken and result
  action_taken: string;
  action_result: ActionResult;
  // Learning
  lesson: string;
  // Metadata
  timestamp: string;
  tags: string[];
  // Link to related experience (e.g., recovery links to failure)
  related_experience_id?: string;
}

export interface ExperienceSearchResult {
  experience: Experience;
  score: number;
}

export interface ExperienceStats {
  total: number;
  byType: Record<string, number>;
  byAgent: Record<string, number>;
  byFailureType: Record<string, number>;
  byRootCause: Record<string, number>;
  byActionResult: Record<string, number>;
  recentExperiences: number;
}

// ── Storage ──────────────────────────────────────────────

const EXP_DIR = path.join(MIND_DIR, 'experiences');

function ensureDir(): void {
  if (!fs.existsSync(EXP_DIR)) fs.mkdirSync(EXP_DIR, { recursive: true });
}

function expPath(id: string): string {
  return path.join(EXP_DIR, `${id}.json`);
}

function generateId(): string {
  return `exp_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

// ── Core Operations ──────────────────────────────────────

export function recordExperience(exp: Omit<Experience, 'id' | 'timestamp'> & { id?: string; timestamp?: string }): Experience {
  ensureDir();

  const experience: Experience = {
    id: exp.id || generateId(),
    type: exp.type,
    task_description: exp.task_description,
    agent: exp.agent,
    tool: exp.tool,
    failure_type: exp.failure_type,
    root_cause: exp.root_cause,
    severity: exp.severity,
    action_taken: exp.action_taken,
    action_result: exp.action_result,
    lesson: exp.lesson,
    timestamp: exp.timestamp || new Date().toISOString(),
    tags: exp.tags || [],
    related_experience_id: exp.related_experience_id,
  };

  atomicWrite(expPath(experience.id), JSON.stringify(experience, null, 2));
  invalidateCache();

  console.log(`[experience-memory] Recorded ${experience.type}: ${experience.id} — ${experience.lesson.slice(0, 80)}`);
  return experience;
}

export function getExperience(id: string): Experience | null {
  const p = expPath(id);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch {
    return null;
  }
}

export function updateExperience(id: string, updates: Partial<Experience>): Experience | null {
  const existing = getExperience(id);
  if (!existing) return null;

  const updated: Experience = { ...existing, ...updates, id: existing.id };
  atomicWrite(expPath(id), JSON.stringify(updated, null, 2));
  invalidateCache();

  console.log(`[experience-memory] Updated: ${id}`);
  return updated;
}

export function deleteExperience(id: string): boolean {
  const p = expPath(id);
  if (!fs.existsSync(p)) return false;
  try {
    fs.unlinkSync(p);
    invalidateCache();
    return true;
  } catch {
    return false;
  }
}

export function listExperiences(filter?: {
  agent?: string;
  type?: ExperienceType;
  failureType?: string;
  rootCause?: string;
}): Experience[] {
  if (!fs.existsSync(EXP_DIR)) return [];

  const experiences: Experience[] = [];
  for (const f of fs.readdirSync(EXP_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      const exp = JSON.parse(fs.readFileSync(path.join(EXP_DIR, f), 'utf-8'));
      if (filter?.agent && exp.agent !== filter.agent) continue;
      if (filter?.type && exp.type !== filter.type) continue;
      if (filter?.failureType && exp.failure_type !== filter.failureType) continue;
      if (filter?.rootCause && exp.root_cause !== filter.rootCause) continue;
      experiences.push(exp);
    } catch {}
  }

  return experiences.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

// ── Semantic Search ──────────────────────────────────────

function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens: string[] = [];
  for (const m of lower.match(/[a-z0-9_]+/g) || []) tokens.push(m);
  for (const m of lower.match(/[一-鿿]/g) || []) tokens.push(m);
  const cn = lower.match(/[一-鿿]+/g) || [];
  for (const phrase of cn) {
    for (let i = 0; i < phrase.length - 1; i++) {
      tokens.push(phrase.slice(i, i + 2));
    }
  }
  return tokens;
}

function scoreMatchTFIDF(
  queryTokens: string[],
  text: string,
  rawQuery: string,
): number {
  if (queryTokens.length === 0) return 0;
  const textTokens = new Set(tokenize(text));
  let score = 0;
  for (const qt of [...new Set(queryTokens)]) {
    const tf = queryTokens.filter(t => t === qt).length / queryTokens.length;
    score += tf * (textTokens.has(qt) ? 1 : 0);
  }
  if (text.toLowerCase().includes(rawQuery.toLowerCase())) score += 5;
  return score;
}

export async function searchExperiences(
  query: string,
  options: {
    topK?: number;
    agent?: string;
    type?: ExperienceType;
    filter?: (exp: Experience) => boolean;
  } = {},
): Promise<ExperienceSearchResult[]> {
  const topK = options.topK || 10;
  const queryHash = crypto.createHash('md5').update(query).digest('hex').slice(0, 8);
  const cacheKey = `expsearch:${options.agent || 'all'}:${options.type || 'all'}:${queryHash}`;

  const cached = agentCache.get<ExperienceSearchResult[]>('memory', cacheKey);
  if (cached) return cached;

  let experiences = listExperiences({ agent: options.agent, type: options.type });
  if (options.filter) {
    experiences = experiences.filter(options.filter);
  }
  if (experiences.length === 0) return [];

  // Build searchable text for each experience
  const expTexts = experiences.map(e =>
    `${e.task_description} ${e.failure_type || ''} ${e.root_cause || ''} ${e.action_taken} ${e.lesson} ${e.tags.join(' ')}`
  );

  try {
    const { embed, cosineSimilarity, tfidfVector, sparseCosine } = await import('./embedding');
    const queryVec = await embed(query);

    // Build IDF from corpus
    const docFreq = new Map<string, number>();
    for (const text of expTexts) {
      const tokens = [...new Set(text.toLowerCase().match(/[a-z0-9_]+|[一-鿿]+/g) || [])];
      for (const t of tokens) docFreq.set(t, (docFreq.get(t) || 0) + 1);
    }
    const N = experiences.length;
    const idf = new Map<string, number>();
    for (const [t, df] of docFreq) idf.set(t, Math.log((N + 1) / (df + 1)) + 1);

    const queryTfIdf = tfidfVector(query, idf);
    const expVecs = expTexts.map(t => embed(t));
    const expTfIdfs = expTexts.map(t => tfidfVector(t, idf));

    // Dual-channel: 60% semantic + 40% keyword
    const results = experiences.map((exp, i) => ({
      experience: exp,
      score: 0.6 * cosineSimilarity(queryVec, expVecs[i]) + 0.4 * sparseCosine(queryTfIdf, expTfIdfs[i]),
    }));

    const finalResults = results
      .filter(r => r.score > 0)
      .sort((a, b) => b.score - a.score || b.experience.timestamp.localeCompare(a.experience.timestamp))
      .slice(0, topK);

    agentCache.set('memory', cacheKey, finalResults);
    return finalResults;
  } catch (err) {
    console.warn('[experience-memory] Embedding search failed, falling back to TF-IDF:', err);
    const queryTokens = tokenize(query);
    const results = experiences
      .map(exp => ({
        experience: exp,
        score: scoreMatchTFIDF(queryTokens, `${exp.task_description} ${exp.root_cause || ''} ${exp.lesson}`, query),
      }))
      .filter(r => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);

    agentCache.set('memory', cacheKey, results);
    return results;
  }
}

// ── High-level Retrieval ─────────────────────────────────

export async function getRelevantExperiences(
  taskDescription: string,
  agent?: string,
  topK = 5,
): Promise<Experience[]> {
  const results = await searchExperiences(taskDescription, { topK, agent });
  return results.map(r => r.experience);
}

export async function getExperienceContext(
  taskDescription: string,
  agent?: string,
  maxTokens = 600,
): Promise<string> {
  const experiences = await getRelevantExperiences(taskDescription, agent, 5);
  if (experiences.length === 0) return '';

  const lines: string[] = [`[经验记忆] (共 ${experiences.length} 条，检索自过去经验)`];
  let tokenEst = 30;

  for (const exp of experiences) {
    const summary = formatExperienceBrief(exp);
    const tokens = Math.ceil(summary.length * 0.6);
    if (tokenEst + tokens > maxTokens) break;

    lines.push(summary);
    tokenEst += tokens;
  }

  return lines.join('\n');
}

function formatExperienceBrief(exp: Experience): string {
  const parts: string[] = [`- [${exp.type}]`];

  if (exp.type === 'failure' || exp.type === 'recovery') {
    parts.push(`${exp.failure_type || 'unknown'}/${exp.root_cause || 'unknown'}:`);
  }

  parts.push(exp.lesson.slice(0, 150));

  if (exp.action_taken && exp.action_result) {
    parts.push(`(动作: ${exp.action_taken.slice(0, 60)} → ${exp.action_result})`);
  }

  return parts.join(' ');
}

// ── Failure Analyzer Integration ─────────────────────────

export function extractFromFailureAnalysis(
  analysis: {
    failure_type: string;
    root_cause: string;
    severity: string;
    impact: string;
    repair_cost: string;
    suggested_action: string;
    details: {
      error_message: string;
      tool_name: string;
      agent: string;
      similar_past_failures: number;
    };
  },
  taskDescription: string,
): Experience {
  const lesson = buildFailureLesson(analysis);

  return recordExperience({
    type: 'failure',
    task_description: taskDescription,
    agent: analysis.details.agent || 'unknown',
    tool: analysis.details.tool_name,
    failure_type: analysis.failure_type,
    root_cause: analysis.root_cause,
    severity: analysis.severity,
    action_taken: analysis.suggested_action,
    action_result: 'failed',
    lesson,
    tags: [
      analysis.failure_type,
      analysis.root_cause,
      analysis.severity,
      ...(analysis.details.similar_past_failures > 0 ? ['recurring'] : []),
    ],
  });
}

function buildFailureLesson(analysis: {
  failure_type: string;
  root_cause: string;
  severity: string;
  suggested_action: string;
  details: { error_message: string; tool_name: string; similar_past_failures: number };
}): string {
  const recurrence = analysis.details.similar_past_failures > 0
    ? ` (已发生 ${analysis.details.similar_past_failures + 1} 次，属于重复问题)`
    : '';

  return `${analysis.failure_type}: ${analysis.root_cause} — ` +
    `工具 "${analysis.details.tool_name}" 失败，` +
    `严重度 ${analysis.severity}，建议动作 ${analysis.suggested_action}。` +
    `错误: ${analysis.details.error_message.slice(0, 100)}${recurrence}`;
}

export function recordRecovery(
  failureExperienceId: string,
  recoveryAction: string,
  result: ActionResult,
  agent: string,
  notes?: string,
): Experience | null {
  const failure = getExperience(failureExperienceId);
  if (!failure) return null;

  const lesson = result === 'succeeded'
    ? `恢复成功: ${recoveryAction} 解决了 ${failure.failure_type}/${failure.root_cause}${notes ? ' — ' + notes : ''}`
    : result === 'partial'
    ? `部分恢复: ${recoveryAction} 缓解了 ${failure.failure_type}/${failure.root_cause}，但未完全解决${notes ? ' — ' + notes : ''}`
    : `恢复失败: ${recoveryAction} 未能解决 ${failure.failure_type}/${failure.root_cause}${notes ? ' — ' + notes : ''}`;

  return recordExperience({
    type: 'recovery',
    task_description: failure.task_description,
    agent,
    tool: failure.tool,
    failure_type: failure.failure_type,
    root_cause: failure.root_cause,
    severity: failure.severity,
    action_taken: recoveryAction,
    action_result: result,
    lesson,
    tags: [...(failure.tags || []), 'recovery', result],
    related_experience_id: failureExperienceId,
  });
}

export function recordSuccess(
  taskDescription: string,
  agent: string,
  approach: string,
  tool?: string,
  notes?: string,
): Experience {
  return recordExperience({
    type: 'success',
    task_description: taskDescription,
    agent,
    tool,
    action_taken: approach,
    action_result: 'succeeded',
    lesson: `成功方法: ${approach}${notes ? ' — ' + notes : ''}`,
    tags: ['success', agent],
  });
}

export function recordLesson(
  agent: string,
  lesson: string,
  context?: string,
  tags: string[] = [],
): Experience {
  return recordExperience({
    type: 'lesson',
    task_description: context || 'general',
    agent,
    action_taken: 'learned',
    action_result: 'succeeded',
    lesson,
    tags: ['lesson', ...tags],
  });
}

// ── Statistics ───────────────────────────────────────────

export function getStats(): ExperienceStats {
  const all = listExperiences();
  const now = Date.now();
  const oneDayAgo = now - 24 * 60 * 60 * 1000;

  const byType: Record<string, number> = {};
  const byAgent: Record<string, number> = {};
  const byFailureType: Record<string, number> = {};
  const byRootCause: Record<string, number> = {};
  const byActionResult: Record<string, number> = {};

  for (const exp of all) {
    byType[exp.type] = (byType[exp.type] || 0) + 1;
    byAgent[exp.agent] = (byAgent[exp.agent] || 0) + 1;
    if (exp.failure_type) byFailureType[exp.failure_type] = (byFailureType[exp.failure_type] || 0) + 1;
    if (exp.root_cause) byRootCause[exp.root_cause] = (byRootCause[exp.root_cause] || 0) + 1;
    byActionResult[exp.action_result] = (byActionResult[exp.action_result] || 0) + 1;

    if (new Date(exp.timestamp).getTime() > oneDayAgo) {
      // counted in recentExperiences below
    }
  }

  const recentExperiences = all.filter(
    e => new Date(e.timestamp).getTime() > oneDayAgo
  ).length;

  return {
    total: all.length,
    byType,
    byAgent,
    byFailureType,
    byRootCause,
    byActionResult,
    recentExperiences,
  };
}

// ── Query Helpers ────────────────────────────────────────

export function getExperiencesByAgent(agent: string): Experience[] {
  return listExperiences({ agent });
}

export function getExperiencesByFailureType(failureType: string): Experience[] {
  return listExperiences({ failureType });
}

export function getExperiencesByRootCause(rootCause: string): Experience[] {
  return listExperiences({ rootCause });
}

export function getFailureRecoveryRate(rootCause?: string): {
  total: number;
  recovered: number;
  partial: number;
  failed: number;
  rate: number;
} {
  const failures = rootCause
    ? getExperiencesByRootCause(rootCause).filter(e => e.type === 'failure')
    : listExperiences({ type: 'failure' });

  let recovered = 0, partial = 0, failed = 0;
  for (const f of failures) {
    const recoveries = listExperiences().filter(
      e => e.type === 'recovery' && e.related_experience_id === f.id
    );
    if (recoveries.length === 0) {
      failed++;
      continue;
    }
    const best = recoveries.sort((a, b) => {
      const order = { succeeded: 3, partial: 2, failed: 1 };
      return order[b.action_result] - order[a.action_result];
    })[0];
    if (best.action_result === 'succeeded') recovered++;
    else if (best.action_result === 'partial') partial++;
    else failed++;
  }

  return {
    total: failures.length,
    recovered,
    partial,
    failed,
    rate: failures.length > 0 ? recovered / failures.length : 0,
  };
}

// ── Cache Management ─────────────────────────────────────

export function invalidateCache(): void {
  agentCache.invalidateRegion('memory');
}

// ── Singleton Convenience ────────────────────────────────

export const ExperienceMemory = {
  record: recordExperience,
  get: getExperience,
  update: updateExperience,
  delete: deleteExperience,
  list: listExperiences,
  search: searchExperiences,
  getRelevant: getRelevantExperiences,
  getContext: getExperienceContext,
  extractFromFailure: extractFromFailureAnalysis,
  recordRecovery,
  recordSuccess,
  recordLesson,
  getStats,
  getByAgent: getExperiencesByAgent,
  getByFailureType: getExperiencesByFailureType,
  getByRootCause: getExperiencesByRootCause,
  getRecoveryRate: getFailureRecoveryRate,
  invalidateCache,
};
