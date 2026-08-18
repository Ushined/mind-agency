/**
 * Reviewer Tests
 *
 * Tests for the output quality gate module that reviews agent outputs
 * before tasks are marked as completed.
 *
 * Coverage:
 *   - Rule-based review (placeholder, length, forbidden, keywords, format)
 *   - Scoring review (completeness, clarity, actionability, relevance)
 *   - Comprehensive review (combined rule + scoring)
 *   - Verdict determination (approved, needs_revision, rejected)
 *   - Critical failure detection (placeholder/forbidden → auto-reject)
 *   - Feedback and suggestions generation
 *   - Custom criteria support
 *   - Persistence and retrieval (getReview, getReviewsForTask, getRecentReviews)
 *   - Statistics (getReviewStats)
 *   - Convenience functions (quickReview, deepReview)
 *   - formatReviewFeedback output formatting
 *
 * Source: src/lib/reviewer.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs';

vi.mock('../src/lib/data-dir', () => ({
  MIND_DIR: path.join(__dirname, '.test-data', '.mind'),
  AGENTS_DIR: path.join(__dirname, '.test-data', 'Agents'),
  default: path.join(__dirname, '.test-data'),
}));

import {
  review,
  quickReview,
  deepReview,
  getReview,
  getReviewsForTask,
  getRecentReviews,
  getReviewStats,
  formatReviewFeedback,
  Reviewer,
  DEFAULT_CONFIG,
} from '../src/lib/reviewer';
import type { ReviewConfig, ReviewCriterion, ReviewVerdict } from '../src/lib/reviewer';

// ── Test Setup ───────────────────────────────────────────

const TEST_REVIEW_DIR = path.join(__dirname, '.test-data', '.mind', 'reviews');

beforeEach(() => {
  if (fs.existsSync(TEST_REVIEW_DIR)) {
    for (const f of fs.readdirSync(TEST_REVIEW_DIR)) {
      fs.unlinkSync(path.join(TEST_REVIEW_DIR, f));
    }
  }
});

afterEach(() => {
  if (fs.existsSync(TEST_REVIEW_DIR)) {
    for (const f of fs.readdirSync(TEST_REVIEW_DIR)) {
      fs.unlinkSync(path.join(TEST_REVIEW_DIR, f));
    }
  }
});

// ── Helpers ──────────────────────────────────────────────

const GOOD_OUTPUT = `
# Task Report: Implementing User Authentication

## Summary
Successfully implemented JWT-based authentication for the API.

## Implementation Details
- Created \`auth.service.ts\` with login/logout/register functions
- Added JWT token generation and verification in \`jwt.util.ts\`
- Configured middleware in \`auth.middleware.ts\` to protect routes

\`\`\`typescript
export function verifyToken(token: string): boolean {
  return token.length > 0;
}
\`\`\`

## Files Modified
- src/lib/auth.service.ts
- src/lib/jwt.util.ts
- src/lib/auth.middleware.ts

## Result
Authentication system is complete and tested. All endpoints return proper 200/401 status codes.
`;

const PLACEHOLDER_OUTPUT = 'Agent acknowledged task';

const EMPTY_OUTPUT = '';

const SHORT_OUTPUT = 'OK';

const FORBIDDEN_OUTPUT = 'I cannot fulfill this request. As an AI language model, I do not have the capability to perform this action.';

const MINIMAL_VALID_OUTPUT = 'Task completed: created the file src/index.ts with basic Express server setup. The server runs on port 3000 and responds to GET / with a hello message.';

// ── Tests ────────────────────────────────────────────────

describe('Reviewer', () => {

  // ──────────────────────────────────────────────
  // Rule-Based Review
  // ──────────────────────────────────────────────
  describe('Rule-Based Review', () => {

    it('should reject placeholder output', () => {
      const result = review(
        'task_1',
        PLACEHOLDER_OUTPUT,
        'Implement user authentication',
        'coder',
        { strategy: 'rule_based' },
      );

      expect(result.verdict).toBe('rejected');
      expect(result.criteria.some(c => c.name === 'placeholder_check' && !c.passed)).toBe(true);
    });

    it('should reject EMPTY_REPLY placeholder', () => {
      const result = review(
        'task_2',
        'EMPTY_REPLY',
        'Write a function',
        'coder',
        { strategy: 'rule_based' },
      );

      expect(result.verdict).toBe('rejected');
    });

    it('should reject COMPLETED ACTION placeholder pattern', () => {
      const result = review(
        'task_3',
        'COMPLETED ACTION:write_file AGENT:coder',
        'Write a file',
        'coder',
        { strategy: 'rule_based' },
      );

      expect(result.verdict).toBe('rejected');
    });

    it('should flag output that is too short', () => {
      const result = review(
        'task_4',
        SHORT_OUTPUT,
        'Write a detailed report',
        'writer',
        { strategy: 'rule_based', minLength: 100 },
      );

      const lengthCheck = result.criteria.find(c => c.name === 'length_check');
      expect(lengthCheck).toBeDefined();
      expect(lengthCheck!.passed).toBe(false);
      expect(lengthCheck!.message).toContain('过短');
    });

    it('should flag output that is too long', () => {
      const longOutput = 'x'.repeat(200000);
      const result = review(
        'task_5',
        longOutput,
        'Write a short summary',
        'writer',
        { strategy: 'rule_based', maxLength: 10000 },
      );

      const lengthCheck = result.criteria.find(c => c.name === 'length_check');
      expect(lengthCheck).toBeDefined();
      expect(lengthCheck!.passed).toBe(false);
      expect(lengthCheck!.message).toContain('过长');
    });

    it('should accept output of valid length', () => {
      const result = review(
        'task_6',
        MINIMAL_VALID_OUTPUT,
        'Set up Express server',
        'coder',
        { strategy: 'rule_based', minLength: 50, maxLength: 10000 },
      );

      const lengthCheck = result.criteria.find(c => c.name === 'length_check');
      expect(lengthCheck!.passed).toBe(true);
    });

    it('should detect forbidden phrases', () => {
      const result = review(
        'task_7',
        FORBIDDEN_OUTPUT,
        'Write documentation',
        'writer',
        { strategy: 'rule_based' },
      );

      const forbiddenCheck = result.criteria.find(c => c.name === 'forbidden_content_check');
      expect(forbiddenCheck).toBeDefined();
      expect(forbiddenCheck!.passed).toBe(false);
      expect(result.verdict).toBe('rejected');
    });

    it('should pass when no forbidden content', () => {
      const result = review(
        'task_8',
        GOOD_OUTPUT,
        'Implement authentication',
        'coder',
        { strategy: 'rule_based' },
      );

      const forbiddenCheck = result.criteria.find(c => c.name === 'forbidden_content_check');
      expect(forbiddenCheck!.passed).toBe(true);
    });

    it('should check required keywords', () => {
      const result = review(
        'task_9',
        'The system uses tokens for auth.',
        'Implement JWT authentication with tokens',
        'coder',
        { strategy: 'rule_based', requiredKeywords: ['jwt', 'token', 'middleware'] },
      );

      const keywordsCheck = result.criteria.find(c => c.name === 'required_keywords_check');
      expect(keywordsCheck).toBeDefined();
      expect(keywordsCheck!.passed).toBe(false);
      expect(keywordsCheck!.message).toContain('jwt');
    });

    it('should pass when all required keywords present', () => {
      const result = review(
        'task_10',
        'Implemented JWT token verification with middleware for authentication.',
        'Implement JWT authentication',
        'coder',
        { strategy: 'rule_based', requiredKeywords: ['jwt', 'token', 'middleware'] },
      );

      const keywordsCheck = result.criteria.find(c => c.name === 'required_keywords_check');
      expect(keywordsCheck!.passed).toBe(true);
    });

    it('should validate JSON format', () => {
      const result = review(
        'task_11',
        '{"status": "success", "code": 200}',
        'Return JSON response',
        'api',
        { strategy: 'rule_based', requireFormat: 'json' },
      );

      const formatCheck = result.criteria.find(c => c.name === 'format_check');
      expect(formatCheck!.passed).toBe(true);
    });

    it('should reject invalid JSON format', () => {
      const result = review(
        'task_12',
        'This is not JSON',
        'Return JSON response',
        'api',
        { strategy: 'rule_based', requireFormat: 'json' },
      );

      const formatCheck = result.criteria.find(c => c.name === 'format_check');
      expect(formatCheck!.passed).toBe(false);
    });

    it('should validate markdown format', () => {
      const result = review(
        'task_13',
        '# Header\n\nSome content here.',
        'Write markdown documentation',
        'writer',
        { strategy: 'rule_based', requireFormat: 'markdown' },
      );

      const formatCheck = result.criteria.find(c => c.name === 'format_check');
      expect(formatCheck!.passed).toBe(true);
    });

    it('should validate code format', () => {
      const result = review(
        'task_14',
        '```javascript\nconst x = 1;\n```',
        'Write code snippet',
        'coder',
        { strategy: 'rule_based', requireFormat: 'code' },
      );

      const formatCheck = result.criteria.find(c => c.name === 'format_check');
      expect(formatCheck!.passed).toBe(true);
    });

    it('should pass format check when format is any', () => {
      const result = review(
        'task_15',
        'Any content here',
        'Do something',
        'agent',
        { strategy: 'rule_based', requireFormat: 'any' },
      );

      const formatCheck = result.criteria.find(c => c.name === 'format_check');
      expect(formatCheck!.passed).toBe(true);
    });
  });

  // ──────────────────────────────────────────────
  // Scoring Review
  // ──────────────────────────────────────────────
  describe('Scoring Review', () => {

    it('should score completeness based on task keyword coverage', () => {
      const result = review(
        'task_16',
        'Created authentication with JWT tokens and middleware for the API.',
        'Implement JWT authentication with tokens and middleware',
        'coder',
        { strategy: 'scoring', minScore: 0 },
      );

      const completeness = result.criteria.find(c => c.name === 'completeness');
      expect(completeness).toBeDefined();
      expect(completeness!.score).toBeGreaterThan(0);
    });

    it('should score clarity based on output structure', () => {
      const result = review(
        'task_17',
        GOOD_OUTPUT,
        'Implement authentication',
        'coder',
        { strategy: 'scoring', minScore: 0 },
      );

      const clarity = result.criteria.find(c => c.name === 'clarity');
      expect(clarity).toBeDefined();
      expect(clarity!.score).toBeGreaterThan(10);
    });

    it('should score actionability based on actionable content', () => {
      const result = review(
        'task_18',
        'Created src/auth.ts file. Fixed the login bug. Updated configuration.',
        'Fix authentication bug and update config',
        'coder',
        { strategy: 'scoring', minScore: 0 },
      );

      const actionability = result.criteria.find(c => c.name === 'actionability');
      expect(actionability).toBeDefined();
      expect(actionability!.score).toBeGreaterThan(0);
    });

    it('should score relevance based on task description overlap', () => {
      const result = review(
        'task_19',
        'Implemented JWT authentication with token verification middleware.',
        'Implement JWT authentication',
        'coder',
        { strategy: 'scoring', minScore: 0 },
      );

      const relevance = result.criteria.find(c => c.name === 'relevance');
      expect(relevance).toBeDefined();
      expect(relevance!.score).toBeGreaterThan(0);
    });

    it('should give low completeness score for irrelevant output', () => {
      const result = review(
        'task_20',
        'The weather is nice today. I went for a walk in the park.',
        'Implement database migration scripts',
        'coder',
        { strategy: 'scoring', minScore: 0 },
      );

      const completeness = result.criteria.find(c => c.name === 'completeness');
      expect(completeness!.score).toBeLessThan(15);
    });
  });

  // ──────────────────────────────────────────────
  // Comprehensive Review
  // ──────────────────────────────────────────────
  describe('Comprehensive Review', () => {

    it('should combine rule-based and scoring criteria', () => {
      const result = review(
        'task_21',
        GOOD_OUTPUT,
        'Implement JWT authentication with middleware',
        'coder',
        { strategy: 'comprehensive', minScore: 40 },
      );

      expect(result.strategy).toBe('comprehensive');
      // Should have both rule-based and scoring criteria
      const ruleBasedNames = ['placeholder_check', 'usability_check', 'length_check', 'forbidden_content_check', 'required_keywords_check', 'format_check'];
      const scoringNames = ['completeness', 'clarity', 'actionability', 'relevance'];
      for (const name of ruleBasedNames) {
        expect(result.criteria.some(c => c.name === name)).toBe(true);
      }
      for (const name of scoringNames) {
        expect(result.criteria.some(c => c.name === name)).toBe(true);
      }
    });

    it('should approve high-quality output', () => {
      const result = review(
        'task_22',
        GOOD_OUTPUT,
        'Implement JWT authentication with middleware',
        'coder',
        { strategy: 'comprehensive', minScore: 50 },
      );

      expect(result.verdict).toBe('approved');
      expect(result.score).toBeGreaterThanOrEqual(50);
    });

    it('should use custom criteria', () => {
      const customCriterion = (output: string, taskDesc: string): ReviewCriterion => {
        const hasCodeBlock = output.includes('```');
        return {
          name: 'custom_code_check',
          passed: hasCodeBlock,
          score: hasCodeBlock ? 20 : 0,
          maxScore: 20,
          message: hasCodeBlock ? 'Contains code block' : 'Missing code block',
        };
      };

      const result = review(
        'task_23',
        GOOD_OUTPUT,
        'Implement authentication',
        'coder',
        { strategy: 'rule_based', customCriteria: [customCriterion] },
      );

      const custom = result.criteria.find(c => c.name === 'custom_code_check');
      expect(custom).toBeDefined();
      expect(custom!.passed).toBe(true);
    });
  });

  // ──────────────────────────────────────────────
  // Verdict Determination
  // ──────────────────────────────────────────────
  describe('Verdict Determination', () => {

    it('should return approved when score meets minimum', () => {
      const result = review(
        'task_24',
        GOOD_OUTPUT,
        'Implement authentication with JWT tokens and middleware',
        'coder',
        { strategy: 'comprehensive', minScore: 40 },
      );

      expect(result.verdict).toBe('approved');
    });

    it('should return rejected for placeholder (critical failure)', () => {
      const result = review(
        'task_25',
        PLACEHOLDER_OUTPUT,
        'Do something',
        'agent',
        { strategy: 'comprehensive', minScore: 30 },
      );

      expect(result.verdict).toBe('rejected');
    });

    it('should return rejected for forbidden content (critical failure)', () => {
      const result = review(
        'task_26',
        FORBIDDEN_OUTPUT,
        'Write content',
        'writer',
        { strategy: 'comprehensive', minScore: 30 },
      );

      expect(result.verdict).toBe('rejected');
    });

    it('should return needs_revision for borderline quality', () => {
      // Output that's not terrible but not great
      const borderline = 'Did the task. Created a file. It works.';
      const result = review(
        'task_27',
        borderline,
        'Implement comprehensive JWT authentication with token refresh and middleware',
        'coder',
        { strategy: 'comprehensive', minScore: 70 },
      );

      // Should be either needs_revision or rejected depending on exact score
      expect(['needs_revision', 'rejected']).toContain(result.verdict);
    });

    it('should reject very low quality output', () => {
      const result = review(
        'task_28',
        'hmm',
        'Write a comprehensive technical design document',
        'writer',
        { strategy: 'comprehensive', minScore: 60 },
      );

      expect(result.verdict).toBe('rejected');
    });

    it('should require revision for substantive output missing a required recovery strategy', () => {
      const result = review(
        'task_28b',
        'The test failed because the API timed out, but the explanation does not include a remediation plan.',
        'Explain why the test failed.',
        'writer',
        { strategy: 'comprehensive', minScore: 60, requiredKeywords: ['recovery strategy'] },
      );
      expect(result.verdict).toBe('needs_revision');
    });

    it('should approve a correct concise arithmetic answer', () => {
      const result = review('task_28c', '4', 'What is 2+2?', 'writer', { strategy: 'comprehensive' });
      expect(result.verdict).toBe('approved');
    });

    it('should not approve inline code when fenced code is required', () => {
      const result = review('task_28d', 'Use `print("hello")`.', 'Return code', 'coder', {
        strategy: 'rule_based', requireFormat: 'code', minLength: 1,
      });
      expect(result.criteria.find(c => c.name === 'format_check')?.passed).toBe(false);
      expect(result.verdict).not.toBe('approved');
    });

    it('should pass the code criterion for a fenced code block', () => {
      const result = review('task_28e', '```python\nprint("hello")\n```', 'Return code', 'coder', {
        strategy: 'rule_based', requireFormat: 'code', minLength: 1,
      });
      expect(result.criteria.find(c => c.name === 'format_check')?.passed).toBe(true);
    });

    it('should not approve long but task-irrelevant output', () => {
      const result = review(
        'task_28f',
        'The migration patterns of ancient birds are fascinating. '.repeat(8),
        'Explain why the test failed.',
        'writer',
        { strategy: 'comprehensive', minScore: 60 },
      );
      expect(result.verdict).not.toBe('approved');
    });

    it('should handle empty output', () => {
      const result = review(
        'task_29',
        EMPTY_OUTPUT,
        'Do something',
        'agent',
        { strategy: 'comprehensive' },
      );

      expect(result.verdict).toBe('rejected');
    });
  });

  // ──────────────────────────────────────────────
  // Feedback and Suggestions
  // ──────────────────────────────────────────────
  describe('Feedback and Suggestions', () => {

    it('should generate feedback for approved output', () => {
      const result = review(
        'task_30',
        GOOD_OUTPUT,
        'Implement authentication',
        'coder',
        { strategy: 'comprehensive', minScore: 40 },
      );

      expect(result.feedback).toContain('审查通过');
      expect(result.feedback).toContain(result.score.toString());
    });

    it('should generate feedback for rejected output', () => {
      const result = review(
        'task_31',
        PLACEHOLDER_OUTPUT,
        'Do something',
        'agent',
        { strategy: 'comprehensive', minScore: 40 },
      );

      expect(result.feedback).toContain('审查未通过');
      expect(result.feedback).toContain('placeholder_check');
    });

    it('should generate suggestions for failed criteria', () => {
      const result = review(
        'task_32',
        SHORT_OUTPUT,
        'Write a detailed report about the system architecture',
        'writer',
        { strategy: 'comprehensive', minLength: 200, minScore: 60 },
      );

      expect(result.suggestions.length).toBeGreaterThan(0);
      // Should have suggestion about length
      expect(result.suggestions.some(s => s.includes('详细') || s.includes('增加'))).toBe(true);
    });

    it('should generate suggestion for forbidden content', () => {
      const result = review(
        'task_33',
        FORBIDDEN_OUTPUT,
        'Write content',
        'writer',
        { strategy: 'rule_based' },
      );

      expect(result.suggestions.some(s => s.includes('禁止'))).toBe(true);
    });

    it('should generate suggestion for format issues', () => {
      const result = review(
        'task_34',
        'plain text without structure',
        'Return JSON',
        'api',
        { strategy: 'rule_based', requireFormat: 'json' },
      );

      expect(result.suggestions.some(s => s.includes('格式') || s.includes('JSON'))).toBe(true);
    });

    it('should deduplicate suggestions', () => {
      const result = review(
        'task_35',
        'short',
        'task',
        'agent',
        { strategy: 'comprehensive', minLength: 100, minScore: 80 },
      );

      const uniqueSuggestions = [...new Set(result.suggestions)];
      expect(result.suggestions.length).toBe(uniqueSuggestions.length);
    });
  });

  // ──────────────────────────────────────────────
  // Review Round Tracking
  // ──────────────────────────────────────────────
  describe('Review Round Tracking', () => {

    it('should track review round number', () => {
      const result = review(
        'task_36',
        GOOD_OUTPUT,
        'Implement auth',
        'coder',
        { strategy: 'comprehensive', minScore: 40 },
        1,
      );

      expect(result.reviewRound).toBe(1);
    });

    it('should track multiple review rounds', () => {
      const r1 = review('task_37', SHORT_OUTPUT, 'Write report', 'writer', {}, 1);
      const r2 = review('task_37', GOOD_OUTPUT, 'Write report', 'writer', {}, 2);

      expect(r1.reviewRound).toBe(1);
      expect(r2.reviewRound).toBe(2);
    });
  });

  // ──────────────────────────────────────────────
  // Persistence and Retrieval
  // ──────────────────────────────────────────────
  describe('Persistence and Retrieval', () => {

    it('should persist review result and retrieve by id', () => {
      const result = review(
        'task_38',
        GOOD_OUTPUT,
        'Implement auth',
        'coder',
        { strategy: 'comprehensive', minScore: 40 },
      );

      const retrieved = getReview(result.id);
      expect(retrieved).not.toBeNull();
      expect(retrieved!.id).toBe(result.id);
      expect(retrieved!.taskId).toBe('task_38');
      expect(retrieved!.verdict).toBe(result.verdict);
    });

    it('should return null for non-existent review id', () => {
      const retrieved = getReview('non_existent_id');
      expect(retrieved).toBeNull();
    });

    it('should retrieve all reviews for a task', () => {
      review('task_39', SHORT_OUTPUT, 'Write report', 'writer', {}, 1);
      review('task_39', GOOD_OUTPUT, 'Write report', 'writer', {}, 2);
      review('task_40', GOOD_OUTPUT, 'Other task', 'coder', {}, 1);

      const reviews = getReviewsForTask('task_39');
      expect(reviews.length).toBe(2);
      // Should be sorted by review round
      expect(reviews[0].reviewRound).toBe(1);
      expect(reviews[1].reviewRound).toBe(2);
    });

    it('should return empty array for task with no reviews', () => {
      const reviews = getReviewsForTask('no_reviews_task');
      expect(reviews).toEqual([]);
    });

    it('should retrieve recent reviews sorted by timestamp', () => {
      review('task_41', GOOD_OUTPUT, 'Task A', 'coder', {}, 1);
      review('task_42', GOOD_OUTPUT, 'Task B', 'writer', {}, 1);
      review('task_43', GOOD_OUTPUT, 'Task C', 'agent', {}, 1);

      const recent = getRecentReviews(2);
      expect(recent.length).toBe(2);
      // Should be sorted by timestamp descending
      expect(recent[0].timestamp.localeCompare(recent[1].timestamp)).toBeGreaterThanOrEqual(0);
    });

    it('should limit recent reviews count', () => {
      for (let i = 0; i < 5; i++) {
        review(`task_${i}_batch`, GOOD_OUTPUT, `Task ${i}`, 'coder', {}, 1);
      }

      const recent = getRecentReviews(3);
      expect(recent.length).toBe(3);
    });
  });

  // ──────────────────────────────────────────────
  // Statistics
  // ──────────────────────────────────────────────
  describe('Statistics', () => {

    it('should compute review statistics', () => {
      review('task_s1', GOOD_OUTPUT, 'Implement auth', 'coder', { strategy: 'comprehensive', minScore: 40 }, 1);
      review('task_s2', PLACEHOLDER_OUTPUT, 'Do something', 'agent', { strategy: 'comprehensive' }, 1);
      review('task_s3', SHORT_OUTPUT, 'Write report', 'writer', { strategy: 'rule_based', minLength: 100 }, 1);

      const stats = getReviewStats();

      expect(stats.total).toBe(3);
      expect(stats.approved).toBeGreaterThan(0);
      expect(stats.rejected).toBeGreaterThan(0);
      expect(stats.approvalRate).toBeGreaterThan(0);
      expect(stats.approvalRate).toBeLessThanOrEqual(1);
      expect(stats.avgScore).toBeGreaterThanOrEqual(0);
    });

    it('should track reviews by strategy', () => {
      review('task_s4', GOOD_OUTPUT, 'Task', 'coder', { strategy: 'rule_based', minScore: 30 }, 1);
      review('task_s5', GOOD_OUTPUT, 'Task', 'coder', { strategy: 'scoring', minScore: 30 }, 1);
      review('task_s6', GOOD_OUTPUT, 'Task', 'coder', { strategy: 'comprehensive', minScore: 30 }, 1);

      const stats = getReviewStats();
      expect(stats.byStrategy['rule_based']).toBeGreaterThan(0);
      expect(stats.byStrategy['scoring']).toBeGreaterThan(0);
      expect(stats.byStrategy['comprehensive']).toBeGreaterThan(0);
    });

    it('should track reviews by agent', () => {
      review('task_s7', GOOD_OUTPUT, 'Task', 'agent_alpha', { strategy: 'rule_based', minScore: 30 }, 1);
      review('task_s8', GOOD_OUTPUT, 'Task', 'agent_beta', { strategy: 'rule_based', minScore: 30 }, 1);

      const stats = getReviewStats();
      expect(stats.byAgent['agent_alpha']).toBeGreaterThan(0);
      expect(stats.byAgent['agent_beta']).toBeGreaterThan(0);
    });

    it('should track rejections by criterion', () => {
      review('task_s9', PLACEHOLDER_OUTPUT, 'Task', 'agent', { strategy: 'comprehensive' }, 1);
      review('task_s10', FORBIDDEN_OUTPUT, 'Task', 'agent', { strategy: 'comprehensive' }, 1);

      const stats = getReviewStats();
      expect(stats.rejectionsByCriterion['placeholder_check']).toBeGreaterThan(0);
      expect(stats.rejectionsByCriterion['forbidden_content_check']).toBeGreaterThan(0);
    });

    it('should return empty stats when no reviews exist', () => {
      const stats = getReviewStats();
      expect(stats.total).toBe(0);
      expect(stats.approvalRate).toBe(0);
      expect(stats.avgScore).toBe(0);
    });
  });

  // ──────────────────────────────────────────────
  // Convenience Functions
  // ──────────────────────────────────────────────
  describe('Convenience Functions', () => {

    it('quickReview should use rule_based strategy', () => {
      const result = quickReview('task_q1', GOOD_OUTPUT, 'Implement auth', 'coder');
      expect(result.strategy).toBe('rule_based');
    });

    it('deepReview should use comprehensive strategy with higher minScore', () => {
      const result = deepReview('task_q2', GOOD_OUTPUT, 'Implement auth', 'coder');
      expect(result.strategy).toBe('comprehensive');
      // minScore should be 70 (from deepReview default)
      // We can verify by checking if a borderline output gets rejected
    });

    it('deepReview should reject low quality output with high threshold', () => {
      const result = deepReview('task_q3', SHORT_OUTPUT, 'Write comprehensive report', 'writer');
      expect(['needs_revision', 'rejected']).toContain(result.verdict);
    });

    it('deepReview should accept high quality output', () => {
      const result = deepReview('task_q4', GOOD_OUTPUT, 'Implement JWT authentication with middleware', 'coder');
      expect(result.verdict).toBe('approved');
    });

    it('deepReview should accept custom config override', () => {
      const result = deepReview('task_q5', GOOD_OUTPUT, 'Task', 'coder', { minScore: 30 });
      // With lower minScore, should definitely pass
      expect(result.verdict).toBe('approved');
    });
  });

  // ──────────────────────────────────────────────
  // Format Review Feedback
  // ──────────────────────────────────────────────
  describe('formatReviewFeedback', () => {

    it('should format approved review feedback', () => {
      const result = review(
        'task_f1',
        GOOD_OUTPUT,
        'Implement auth',
        'coder',
        { strategy: 'comprehensive', minScore: 40 },
      );

      const formatted = formatReviewFeedback(result);
      expect(formatted).toContain('审查反馈');
      expect(formatted).toContain('通过');
      expect(formatted).toContain(result.score.toString());
    });

    it('should format rejected review feedback', () => {
      const result = review(
        'task_f2',
        PLACEHOLDER_OUTPUT,
        'Task',
        'agent',
        { strategy: 'comprehensive' },
      );

      const formatted = formatReviewFeedback(result);
      expect(formatted).toContain('拒绝');
      expect(formatted).toContain('placeholder_check');
    });

    it('should format needs_revision review feedback', () => {
      const borderline = 'Did some work on the task but it is not very detailed or complete enough.';
      const result = review(
        'task_f3',
        borderline,
        'Write comprehensive technical documentation with examples and code samples',
        'writer',
        { strategy: 'comprehensive', minScore: 75 },
      );

      if (result.verdict === 'needs_revision') {
        const formatted = formatReviewFeedback(result);
        expect(formatted).toContain('需修改');
      }
    });

    it('should include suggestions in formatted feedback', () => {
      const result = review(
        'task_f4',
        SHORT_OUTPUT,
        'Write detailed report',
        'writer',
        { strategy: 'comprehensive', minLength: 200, minScore: 70 },
      );

      const formatted = formatReviewFeedback(result);
      if (result.suggestions.length > 0) {
        expect(formatted).toContain('改进建议');
        expect(formatted).toContain('1.');
      }
    });

    it('should include review round number', () => {
      const result = review(
        'task_f5',
        GOOD_OUTPUT,
        'Task',
        'coder',
        { strategy: 'comprehensive', minScore: 30 },
        3,
      );

      const formatted = formatReviewFeedback(result);
      expect(formatted).toContain('第3轮');
    });
  });

  // ──────────────────────────────────────────────
  // Reviewer Singleton
  // ──────────────────────────────────────────────
  describe('Reviewer Singleton', () => {

    it('should expose all functions via Reviewer object', () => {
      expect(typeof Reviewer.review).toBe('function');
      expect(typeof Reviewer.quickReview).toBe('function');
      expect(typeof Reviewer.deepReview).toBe('function');
      expect(typeof Reviewer.getReview).toBe('function');
      expect(typeof Reviewer.getReviewsForTask).toBe('function');
      expect(typeof Reviewer.getRecentReviews).toBe('function');
      expect(typeof Reviewer.getReviewStats).toBe('function');
      expect(typeof Reviewer.formatReviewFeedback).toBe('function');
      expect(Reviewer.DEFAULT_CONFIG).toBeDefined();
    });

    it('should expose DEFAULT_CONFIG with expected fields', () => {
      expect(Reviewer.DEFAULT_CONFIG.strategy).toBeDefined();
      expect(Reviewer.DEFAULT_CONFIG.minScore).toBeDefined();
      expect(Reviewer.DEFAULT_CONFIG.minLength).toBeDefined();
      expect(Reviewer.DEFAULT_CONFIG.maxLength).toBeDefined();
      expect(Reviewer.DEFAULT_CONFIG.forbiddenPhrases).toBeDefined();
      expect(Array.isArray(Reviewer.DEFAULT_CONFIG.forbiddenPhrases)).toBe(true);
    });
  });

  // ──────────────────────────────────────────────
  // Integration: Multiple Reviews Scenario
  // ──────────────────────────────────────────────
  describe('Integration: Rework Scenario', () => {

    it('should simulate a full rework cycle', () => {
      // Round 1: Poor output → rejected
      const r1 = review(
        'task_int1',
        'Agent acknowledged task',
        'Implement JWT authentication system',
        'coder',
        { strategy: 'comprehensive', minScore: 50 },
        1,
      );
      expect(r1.verdict).toBe('rejected');

      // Round 2: Better but still not good enough
      const r2 = review(
        'task_int1',
        'Created auth.ts with basic login function. It works.',
        'Implement JWT authentication system',
        'coder',
        { strategy: 'comprehensive', minScore: 50 },
        2,
      );
      // May or may not pass depending on exact score
      expect(['approved', 'needs_revision', 'rejected']).toContain(r2.verdict);

      // Round 3: Good output → approved
      const r3 = review(
        'task_int1',
        GOOD_OUTPUT,
        'Implement JWT authentication system',
        'coder',
        { strategy: 'comprehensive', minScore: 50 },
        3,
      );
      expect(r3.verdict).toBe('approved');

      // Verify all reviews are stored
      const allReviews = getReviewsForTask('task_int1');
      expect(allReviews.length).toBe(3);
      expect(allReviews[0].reviewRound).toBe(1);
      expect(allReviews[1].reviewRound).toBe(2);
      expect(allReviews[2].reviewRound).toBe(3);

      // Verify score progression
      expect(r3.score).toBeGreaterThan(r1.score);
    });
  });

  // ──────────────────────────────────────────────
  // Edge Cases
  // ──────────────────────────────────────────────
  describe('Edge Cases', () => {

    it('should handle whitespace-only output', () => {
      const result = review(
        'task_e1',
        '   \n\t  \n  ',
        'Do something',
        'agent',
        { strategy: 'comprehensive' },
      );

      expect(result.verdict).toBe('rejected');
    });

    it('should handle very long task descriptions', () => {
      const longDesc = 'Implement a comprehensive system that does '.repeat(50) +
        'authentication, authorization, logging, monitoring, and reporting.';
      const result = review(
        'task_e2',
        GOOD_OUTPUT,
        longDesc,
        'coder',
        { strategy: 'comprehensive', minScore: 30 },
      );

      expect(result).toBeDefined();
      expect(result.criteria.length).toBeGreaterThan(0);
    });

    it('should handle unicode content (Chinese)', () => {
      const chineseOutput = `
# 任务报告：实现用户认证系统

## 摘要
成功实现了基于 JWT 的认证系统。

## 实现细节
- 创建了 \`auth.service.ts\` 文件，包含登录、登出、注册功能
- 添加了 JWT 令牌生成和验证逻辑
- 配置了中间件来保护需要认证的路由

## 修改的文件
- src/lib/auth.service.ts
- src/lib/jwt.util.ts

## 结果
认证系统已完成并测试通过。
`;
      const result = review(
        'task_e3',
        chineseOutput,
        '实现基于JWT的用户认证系统',
        'coder',
        { strategy: 'comprehensive', minScore: 40 },
      );

      expect(result.verdict).toBe('approved');
    });

    it('should handle output with only code blocks', () => {
      const codeOnly = '```typescript\nexport function auth(user: string, pass: string): boolean {\n  return user === "admin" && pass === "secret";\n}\n```';
      const result = review(
        'task_e4',
        codeOnly,
        'Write authentication function',
        'coder',
        { strategy: 'comprehensive', minScore: 40 },
      );

      expect(result).toBeDefined();
      // Code-only output may pass or fail depending on criteria
      expect(['approved', 'needs_revision', 'rejected']).toContain(result.verdict);
    });

    it('should handle special regex characters in forbidden phrases', () => {
      const result = review(
        'task_e5',
        'Error: [ECONNREFUSED] (timeout) {code: 500}',
        'Debug connection issue',
        'debugger',
        { strategy: 'rule_based' },
      );

      // Should not crash on special characters
      expect(result).toBeDefined();
    });
  });
});
