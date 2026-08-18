// @ts-nocheck
/**
 * Reviewer — Output Quality Gate
 *
 * Reviews agent outputs before tasks are marked as completed.
 * Provides multiple review strategies and actionable feedback.
 *
 * Architecture:
 *   Agent completes task → Scheduler.completeTask()
 *     → Reviewer.review(task, output)
 *       → approved: proceed with completion
 *       → rejected: trigger rework with feedback
 *       → needs_revision: allow minor revision
 *
 * Review strategies:
 *   1. rule_based   — Placeholder detection, length, forbidden/required patterns
 *   2. scoring      — Multi-dimensional quality scoring (completeness/clarity/actionability/relevance)
 *   3. comprehensive — Rule-based + scoring combined
 *
 * Integration:
 *   - Scheduler: quality gate in completeTask
 *   - Experience Memory: record review outcomes as experiences
 *   - Failure Analyzer: rejected outputs can trigger failure analysis
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { MIND_DIR } from './data-dir';
import { atomicWrite } from './atomic';

// ── Types ────────────────────────────────────────────────

export type ReviewVerdict = 'approved' | 'rejected' | 'needs_revision';
export type ReviewStrategy = 'rule_based' | 'scoring' | 'comprehensive';

export interface ReviewCriterion {
  name: string;
  passed: boolean;
  score: number;
  maxScore: number;
  message: string;
}

export interface ReviewResult {
  id: string;
  taskId: string;
  verdict: ReviewVerdict;
  score: number;
  maxScore: number;
  strategy: ReviewStrategy;
  criteria: ReviewCriterion[];
  feedback: string;
  suggestions: string[];
  output_preview: string;
  agent: string;
  timestamp: string;
  reviewRound: number;
}

export interface ReviewConfig {
  strategy: ReviewStrategy;
  minScore: number;
  minLength: number;
  maxLength: number;
  forbiddenPatterns: RegExp[];
  forbiddenPhrases: string[];
  requiredKeywords: string[];
  requireFormat?: 'json' | 'markdown' | 'code' | 'any';
  customCriteria?: Array<(output: string, taskDescription: string) => ReviewCriterion>;
}

export interface ReviewStats {
  total: number;
  approved: number;
  rejected: number;
  needsRevision: number;
  approvalRate: number;
  avgScore: number;
  byStrategy: Record<string, number>;
  byAgent: Record<string, number>;
  rejectionsByCriterion: Record<string, number>;
}

// ── Default Config ───────────────────────────────────────

const DEFAULT_CONFIG: ReviewConfig = {
  strategy: 'comprehensive',
  minScore: 60,
  minLength: 50,
  maxLength: 100000,
  forbiddenPatterns: [
    /^Agent acknowledged task$/i,
    /^EMPTY_REPLY\b/i,
    /^COMPLETED ACTION:\w+ AGENT:\w+$/i,
  ],
  forbiddenPhrases: [
    'I cannot fulfill',
    'I am unable to',
    'As an AI language model',
    'I do not have the capability',
  ],
  requiredKeywords: [],
  requireFormat: 'any',
};

const DEFAULT_FORBIDDEN_PATTERNS = [
  /^Agent acknowledged task$/i,
  /^EMPTY_REPLY\b/i,
  /^\s*$/,
  /^COMPLETED ACTION:\w+ AGENT:\w+$/i,
];

// ── Storage ──────────────────────────────────────────────

const REVIEW_DIR = path.join(MIND_DIR, 'reviews');

function ensureDir(): void {
  if (!fs.existsSync(REVIEW_DIR)) fs.mkdirSync(REVIEW_DIR, { recursive: true });
}

function reviewPath(id: string): string {
  return path.join(REVIEW_DIR, `${id}.json`);
}

function generateId(): string {
  return `rev_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

// ── Rule-Based Review ────────────────────────────────────

function checkPlaceholder(output: string): ReviewCriterion {
  const trimmed = output.trim();
  const isPlaceholder = DEFAULT_FORBIDDEN_PATTERNS.some(p => p.test(trimmed));
  return {
    name: 'placeholder_check',
    passed: !isPlaceholder,
    score: isPlaceholder ? 0 : 25,
    maxScore: 25,
    message: isPlaceholder
      ? '输出被检测为占位符/空回复'
      : '输出包含实质性内容',
  };
}

/**
 * A short answer is viable only when the task itself admits a deterministic
 * concise numeric response. This keeps "4" valid for "What is 2+2?" while
 * rejecting non-responsive fragments such as "hmm" for substantive work.
 */
function isCorrectSimpleArithmeticAnswer(output: string, taskDescription: string): boolean {
  const match = taskDescription.trim().match(/^(?:what is|calculate|compute)\s+(-?\d+(?:\.\d+)?)\s*([+\-*/×÷])\s*(-?\d+(?:\.\d+)?)\??\s*$/i);
  if (!match || !/^-?\d+(?:\.\d+)?$/.test(output.trim())) return false;
  const left = Number(match[1]);
  const right = Number(match[3]);
  const expected = match[2] === '+' ? left + right
    : match[2] === '-' ? left - right
    : match[2] === '*' || match[2] === '×' ? left * right
    : right === 0 ? NaN : left / right;
  return Number.isFinite(expected) && Number(output.trim()) === expected;
}

function checkUsability(output: string, taskDescription: string, config: ReviewConfig): ReviewCriterion {
  const trimmed = output.trim();
  const minimumSubstantiveLength = Math.min(12, Math.max(1, Math.floor(config.minLength / 4)));
  const conciseAnswer = isCorrectSimpleArithmeticAnswer(trimmed, taskDescription);
  const passed = conciseAnswer || trimmed.length >= minimumSubstantiveLength;
  return {
    name: 'usability_check',
    passed,
    score: passed ? 25 : 0,
    maxScore: 25,
    message: passed
      ? (conciseAnswer ? '简短答案满足可确定的任务要求' : '输出具有可供修改的最小实质内容')
      : '输出过于简短且未满足可确定的简短答案要求，无法作为有效候选结果',
  };
}

function hasClearlyIrrelevantEnglishContent(output: string, taskDescription: string, config: ReviewConfig): boolean {
  if (output.trim().length < config.minLength) return false;
  const stopWords = new Set(['the', 'a', 'an', 'is', 'are', 'why', 'what', 'how', 'to', 'of', 'and', 'or', 'for', 'with', 'in', 'on']);
  const words = (text: string) => (text.toLowerCase().match(/[a-z][a-z0-9_]*/g) || [])
    .filter(word => !stopWords.has(word));
  const taskWords = new Set(words(taskDescription));
  const outputWords = words(output);
  return taskWords.size >= 2 && outputWords.length >= 3 && !outputWords.some(word => taskWords.has(word));
}

function checkLength(output: string, config: ReviewConfig): ReviewCriterion {
  const len = output.trim().length;
  const tooShort = len < config.minLength;
  const tooLong = len > config.maxLength;
  const passed = !tooShort && !tooLong;

  let message: string;
  if (tooShort) {
    message = `输出过短 (${len} 字符，要求至少 ${config.minLength})`;
  } else if (tooLong) {
    message = `输出过长 (${len} 字符，上限 ${config.maxLength})`;
  } else {
    message = `输出长度适中 (${len} 字符)`;
  }

  return {
    name: 'length_check',
    passed,
    score: passed ? 25 : (tooShort ? Math.floor((len / config.minLength) * 25) : 10),
    maxScore: 25,
    message,
  };
}

function checkForbiddenPhrases(output: string, config: ReviewConfig): ReviewCriterion {
  const found: string[] = [];

  for (const pattern of config.forbiddenPatterns) {
    if (pattern.test(output)) {
      found.push(`模式: ${pattern.source.slice(0, 50)}`);
    }
  }

  for (const phrase of config.forbiddenPhrases) {
    if (output.toLowerCase().includes(phrase.toLowerCase())) {
      found.push(`短语: "${phrase}"`);
    }
  }

  return {
    name: 'forbidden_content_check',
    passed: found.length === 0,
    score: found.length === 0 ? 25 : 0,
    maxScore: 25,
    message: found.length === 0
      ? '未检测到禁止内容'
      : `检测到禁止内容: ${found.join(', ')}`,
  };
}

function checkRequiredKeywords(output: string, config: ReviewConfig): ReviewCriterion {
  if (config.requiredKeywords.length === 0) {
    return {
      name: 'required_keywords_check',
      passed: true,
      score: 25,
      maxScore: 25,
      message: '无必需关键词要求',
    };
  }

  const lower = output.toLowerCase();
  const missing = config.requiredKeywords.filter(
    kw => !lower.includes(kw.toLowerCase())
  );

  const found = config.requiredKeywords.length - missing.length;
  const score = Math.floor((found / config.requiredKeywords.length) * 25);

  return {
    name: 'required_keywords_check',
    passed: missing.length === 0,
    score,
    maxScore: 25,
    message: missing.length === 0
      ? `所有必需关键词均存在 (${found}/${config.requiredKeywords.length})`
      : `缺少关键词: ${missing.join(', ')} (${found}/${config.requiredKeywords.length})`,
  };
}

function checkFormat(output: string, config: ReviewConfig): ReviewCriterion {
  if (!config.requireFormat || config.requireFormat === 'any') {
    return {
      name: 'format_check',
      passed: true,
      score: 25,
      maxScore: 25,
      message: '无格式要求',
    };
  }

  let passed = false;
  let message = '';

  switch (config.requireFormat) {
    case 'json':
      try {
        JSON.parse(output.trim());
        passed = true;
        message = '输出是有效的 JSON';
      } catch {
        message = '输出不是有效的 JSON';
      }
      break;
    case 'markdown':
      passed = /^#{1,6}\s/.test(output.trim()) || output.includes('\n\n');
      message = passed ? '输出包含 Markdown 结构' : '输出缺少 Markdown 结构（标题或段落）';
      break;
    case 'code':
      passed = /```[\s\S]*```/.test(output) || /^\s*(function|const|let|var|class|import|def)\b/m.test(output);
      message = passed ? '输出包含代码块' : '输出未检测到代码块';
      break;
  }

  return {
    name: 'format_check',
    passed,
    score: passed ? 25 : 0,
    maxScore: 25,
    message,
  };
}

function runRuleBasedReview(output: string, taskDescription: string, config: ReviewConfig): ReviewCriterion[] {
  return [
    checkPlaceholder(output),
    checkUsability(output, taskDescription, config),
    checkLength(output, config),
    checkForbiddenPhrases(output, config),
    checkRequiredKeywords(output, config),
    checkFormat(output, config),
  ];
}

// ── Scoring Review ───────────────────────────────────────

function scoreCompleteness(output: string, taskDescription: string): ReviewCriterion {
  const taskWords = taskDescription.toLowerCase().match(/[a-z0-9_]+|[一-鿿]+/g) || [];
  const uniqueTaskWords = [...new Set(taskWords)];
  const outputLower = output.toLowerCase();

  const matched = uniqueTaskWords.filter(w => outputLower.includes(w));
  const ratio = uniqueTaskWords.length > 0 ? matched.length / uniqueTaskWords.length : 1;
  const score = Math.floor(ratio * 25);

  return {
    name: 'completeness',
    passed: score >= 15,
    score,
    maxScore: 25,
    message: `任务描述关键词覆盖率: ${Math.round(ratio * 100)}% (${matched.length}/${uniqueTaskWords.length})`,
  };
}

function scoreClarity(output: string): ReviewCriterion {
  let score = 0;
  const messages: string[] = [];

  // Check for structure (headers, lists, paragraphs)
  if (/^#{1,6}\s/m.test(output)) {
    score += 8;
    messages.push('包含标题结构');
  }
  if (/^[-*]\s/m.test(output)) {
    score += 5;
    messages.push('包含列表');
  }
  if (output.includes('\n\n')) {
    score += 5;
    messages.push('包含段落分隔');
  }
  if (output.length > 100 && output.length < 5000) {
    score += 4;
    messages.push('长度适中');
  } else if (output.length >= 5000) {
    score += 2;
    messages.push('输出较长，可能需要精简');
  }

  // Check for code blocks
  if (/```[\s\S]*```/.test(output)) {
    score += 3;
    messages.push('包含代码块');
  }

  score = Math.min(score, 25);

  return {
    name: 'clarity',
    passed: score >= 12,
    score,
    maxScore: 25,
    message: messages.join('; ') || '输出结构不够清晰',
  };
}

function scoreActionability(output: string): ReviewCriterion {
  let score = 0;
  const messages: string[] = [];

  // Check for actionable verbs
  const actionPatterns = [
    /\b(create|build|implement|fix|update|add|remove|configure|run|execute)\b/i,
    /\b(创建|构建|实现|修复|更新|添加|删除|配置|运行|执行)\b/,
  ];
  if (actionPatterns.some(p => p.test(output))) {
    score += 8;
    messages.push('包含可执行动作');
  }

  // Check for specific details (file paths, commands, URLs)
  if (/\b[\w-]+\.\w{2,4}\b/.test(output) || /\/[\w-]+/.test(output)) {
    score += 6;
    messages.push('包含具体文件路径或标识');
  }
  if (/`[^`]+`/.test(output)) {
    score += 5;
    messages.push('包含代码或命令引用');
  }

  // Check for results/outcomes
  if (/\b(success|completed|done|result|output|完成|成功|结果)\b/i.test(output)) {
    score += 6;
    messages.push('包含执行结果');
  }

  score = Math.min(score, 25);

  return {
    name: 'actionability',
    passed: score >= 12,
    score,
    maxScore: 25,
    message: messages.join('; ') || '输出缺乏可操作性',
  };
}

function scoreRelevance(output: string, taskDescription: string): ReviewCriterion {
  const taskTokens = new Set(
    (taskDescription.toLowerCase().match(/[a-z0-9_]+|[一-鿿]+/g) || [])
  );
  const outputTokens = output.toLowerCase().match(/[a-z0-9_]+|[一-鿿]+/g) || [];

  if (taskTokens.size === 0) {
    return {
      name: 'relevance',
      passed: true,
      score: 20,
      maxScore: 25,
      message: '无法评估相关性（任务描述为空）',
    };
  }

  const matched = outputTokens.filter(t => taskTokens.has(t));
  const uniqueMatched = new Set(matched).size;
  const ratio = uniqueMatched / taskTokens.size;
  const score = Math.floor(ratio * 25);

  return {
    name: 'relevance',
    passed: score >= 10,
    score,
    maxScore: 25,
    message: `与任务描述的相关性: ${Math.round(ratio * 100)}% (${uniqueMatched}/${taskTokens.size} 个关键词)`,
  };
}

function runScoringReview(output: string, taskDescription: string): ReviewCriterion[] {
  return [
    scoreCompleteness(output, taskDescription),
    scoreClarity(output),
    scoreActionability(output),
    scoreRelevance(output, taskDescription),
  ];
}

// ── Main Review Function ─────────────────────────────────

export function review(
  taskId: string,
  output: string,
  taskDescription: string,
  agent: string,
  config: Partial<ReviewConfig> = {},
  reviewRound = 1,
): ReviewResult {
  const fullConfig: ReviewConfig = { ...DEFAULT_CONFIG, ...config };

  let criteria: ReviewCriterion[] = [];

  switch (fullConfig.strategy) {
    case 'rule_based':
      criteria = runRuleBasedReview(output, taskDescription, fullConfig);
      break;
    case 'scoring':
      criteria = runScoringReview(output, taskDescription);
      break;
    case 'comprehensive':
    default:
      criteria = [
        ...runRuleBasedReview(output, taskDescription, fullConfig),
        ...runScoringReview(output, taskDescription),
      ];
      break;
  }

  // Apply custom criteria
  if (fullConfig.customCriteria) {
    for (const custom of fullConfig.customCriteria) {
      criteria.push(custom(output, taskDescription));
    }
  }

  const totalScore = criteria.reduce((sum, c) => sum + c.score, 0);
  const maxScore = criteria.reduce((sum, c) => sum + c.maxScore, 0);
  const normalizedScore = maxScore > 0 ? Math.round((totalScore / maxScore) * 100) : 0;

  // Determine verdict
  const hasCriticalFailure = criteria.some(
    c => !c.passed && (c.name === 'placeholder_check' || c.name === 'forbidden_content_check' || c.name === 'usability_check')
  );
  const hasOnlyConciseAnswerFailures = criteria.every(c => c.passed || [
    'length_check', 'completeness', 'clarity', 'actionability', 'relevance',
  ].includes(c.name));
  const hasRecoverableRequirementFailure = criteria.some(
    c => !c.passed && (c.name === 'required_keywords_check' || c.name === 'format_check' || ![
      'placeholder_check', 'usability_check', 'length_check', 'forbidden_content_check',
      'completeness', 'clarity', 'actionability', 'relevance',
    ].includes(c.name))
  );
  const hasIrrelevantContent = hasClearlyIrrelevantEnglishContent(output, taskDescription, fullConfig);

  let verdict: ReviewVerdict;
  if (hasCriticalFailure) {
    verdict = 'rejected';
  } else if (isCorrectSimpleArithmeticAnswer(output, taskDescription) && hasOnlyConciseAnswerFailures) {
    verdict = 'approved';
  } else if (hasRecoverableRequirementFailure || hasIrrelevantContent) {
    verdict = 'needs_revision';
  } else if (normalizedScore >= fullConfig.minScore) {
    verdict = 'approved';
  } else if (normalizedScore >= fullConfig.minScore - 15) {
    verdict = 'needs_revision';
  } else {
    verdict = 'rejected';
  }

  // Generate feedback and suggestions
  const failedCriteria = criteria.filter(c => !c.passed);
  const feedback = generateFeedback(verdict, normalizedScore, failedCriteria, fullConfig.minScore);
  const suggestions = generateSuggestions(failedCriteria, verdict);

  const result: ReviewResult = {
    id: generateId(),
    taskId,
    verdict,
    score: normalizedScore,
    maxScore: 100,
    strategy: fullConfig.strategy,
    criteria,
    feedback,
    suggestions,
    output_preview: output.slice(0, 500),
    agent,
    timestamp: new Date().toISOString(),
    reviewRound,
  };

  // Persist
  persistReview(result);

  console.log(
    `[reviewer] Task ${taskId} reviewed: ${verdict} (score: ${normalizedScore}/${fullConfig.minScore}, ` +
    `strategy: ${fullConfig.strategy}, round: ${reviewRound})`
  );

  return result;
}

function generateFeedback(
  verdict: ReviewVerdict,
  score: number,
  failed: ReviewCriterion[],
  minScore: number,
): string {
  if (verdict === 'approved') {
    return `审查通过。质量评分: ${score}/100 (要求: ${minScore})。`;
  }

  const issues = failed.map(f => `- ${f.name}: ${f.message}`).join('\n');

  if (verdict === 'needs_revision') {
    return `需要修改。质量评分: ${score}/100 (要求: ${minScore})。\n以下方面需要改进:\n${issues}`;
  }

  return `审查未通过。质量评分: ${score}/100 (要求: ${minScore})。\n以下问题需要解决:\n${issues}`;
}

function generateSuggestions(failed: ReviewCriterion[], verdict: ReviewVerdict): string[] {
  const suggestions: string[] = [];

  for (const c of failed) {
    switch (c.name) {
      case 'placeholder_check':
        suggestions.push('提供实质性的输出内容，不要只确认任务已收到');
        break;
      case 'length_check':
        if (c.message.includes('过短')) {
          suggestions.push('增加输出内容的详细程度，提供更多上下文和解释');
        } else {
          suggestions.push('精简输出内容，聚焦核心结果');
        }
        break;
      case 'forbidden_content_check':
        suggestions.push('移除禁止的短语或模式，直接提供有用的回答');
        break;
      case 'required_keywords_check':
        suggestions.push('确保输出包含所有必需的关键词');
        break;
      case 'format_check':
        suggestions.push('按照要求的格式组织输出（如 JSON、Markdown）');
        break;
      case 'completeness':
        suggestions.push('更全面地覆盖任务描述中提到的各个方面');
        break;
      case 'clarity':
        suggestions.push('改善输出结构：使用标题、列表、段落分隔等');
        break;
      case 'actionability':
        suggestions.push('提供具体的文件路径、命令或可执行的步骤');
        break;
      case 'relevance':
        suggestions.push('确保输出与任务描述直接相关');
        break;
    }
  }

  if (verdict === 'rejected') {
    suggestions.push('请根据以上建议重新生成输出');
  }

  return [...new Set(suggestions)];
}

// ── Review History & Stats ───────────────────────────────

export function getReview(id: string): ReviewResult | null {
  const p = reviewPath(id);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch {
    return null;
  }
}

export function getReviewsForTask(taskId: string): ReviewResult[] {
  if (!fs.existsSync(REVIEW_DIR)) return [];
  const results: ReviewResult[] = [];
  for (const f of fs.readdirSync(REVIEW_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      const r = JSON.parse(fs.readFileSync(path.join(REVIEW_DIR, f), 'utf-8'));
      if (r.taskId === taskId) results.push(r);
    } catch {}
  }
  return results.sort((a, b) => a.reviewRound - b.reviewRound);
}

export function getRecentReviews(limit = 20): ReviewResult[] {
  if (!fs.existsSync(REVIEW_DIR)) return [];
  const results: ReviewResult[] = [];
  for (const f of fs.readdirSync(REVIEW_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      results.push(JSON.parse(fs.readFileSync(path.join(REVIEW_DIR, f), 'utf-8')));
    } catch {}
  }
  return results.sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, limit);
}

export function getReviewStats(): ReviewStats {
  const all = getRecentReviews(10000);
  const approved = all.filter(r => r.verdict === 'approved');
  const rejected = all.filter(r => r.verdict === 'rejected');
  const needsRevision = all.filter(r => r.verdict === 'needs_revision');

  const byStrategy: Record<string, number> = {};
  const byAgent: Record<string, number> = {};
  const rejectionsByCriterion: Record<string, number> = {};

  for (const r of all) {
    byStrategy[r.strategy] = (byStrategy[r.strategy] || 0) + 1;
    byAgent[r.agent] = (byAgent[r.agent] || 0) + 1;

    if (r.verdict === 'rejected') {
      for (const c of r.criteria) {
        if (!c.passed) {
          rejectionsByCriterion[c.name] = (rejectionsByCriterion[c.name] || 0) + 1;
        }
      }
    }
  }

  const avgScore = all.length > 0
    ? Math.round(all.reduce((sum, r) => sum + r.score, 0) / all.length)
    : 0;

  return {
    total: all.length,
    approved: approved.length,
    rejected: rejected.length,
    needsRevision: needsRevision.length,
    approvalRate: all.length > 0 ? approved.length / all.length : 0,
    avgScore,
    byStrategy,
    byAgent,
    rejectionsByCriterion,
  };
}

// ── Persistence ──────────────────────────────────────────

function persistReview(result: ReviewResult): void {
  ensureDir();
  atomicWrite(reviewPath(result.id), JSON.stringify(result, null, 2));
}

// ── Format Review for Agent Feedback ─────────────────────

export function formatReviewFeedback(result: ReviewResult): string {
  const lines: string[] = [
    `【审查反馈 (第${result.reviewRound}轮)】`,
    `结果: ${result.verdict === 'approved' ? '通过' : result.verdict === 'rejected' ? '拒绝' : '需修改'}`,
    `评分: ${result.score}/100`,
    '',
    '审查标准:',
  ];

  for (const c of result.criteria) {
    const status = c.passed ? '✓' : '✗';
    lines.push(`  ${status} ${c.name}: ${c.score}/${c.maxScore} — ${c.message}`);
  }

  lines.push('', `反馈: ${result.feedback}`);

  if (result.suggestions.length > 0) {
    lines.push('', '改进建议:');
    result.suggestions.forEach((s, i) => lines.push(`  ${i + 1}. ${s}`));
  }

  return lines.join('\n');
}

// ── Convenience: Quick review ────────────────────────────

export function quickReview(
  taskId: string,
  output: string,
  taskDescription: string,
  agent: string,
): ReviewResult {
  return review(taskId, output, taskDescription, agent, { strategy: 'rule_based' });
}

export function deepReview(
  taskId: string,
  output: string,
  taskDescription: string,
  agent: string,
  config?: Partial<ReviewConfig>,
): ReviewResult {
  return review(taskId, output, taskDescription, agent, {
    strategy: 'comprehensive',
    minScore: 70,
    ...config,
  });
}

// ── Singleton ────────────────────────────────────────────

export const Reviewer = {
  review,
  quickReview,
  deepReview,
  getReview,
  getReviewsForTask,
  getRecentReviews,
  getReviewStats,
  formatReviewFeedback,
  DEFAULT_CONFIG,
};
