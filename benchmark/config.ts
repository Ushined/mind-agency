/**
 * MAS Benchmark Platform — Experiment Configuration
 * Ensures all experiments are repeatable and traceable.
 */

import type { ExperimentConfig, SystemConfiguration } from './types';
import { readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';

const BENCHMARK_ROOT = fileURLToPath(new URL('.', import.meta.url));

const BENCHMARK_VERSION = '1.0.0';
const PROMPT_VERSION = '1.0.0';

function loadPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(BENCHMARK_ROOT, '..', 'package.json'), 'utf-8'));
    return pkg.version || 'unknown';
  } catch {
    return 'unknown';
  }
}

function detectModel(): string {
  try {
    const settings = JSON.parse(readFileSync(join(BENCHMARK_ROOT, '..', '.mind', 'settings.json'), 'utf-8'));
    return settings.model || settings.defaultModel || 'unknown';
  } catch {
    return 'unknown';
  }
}

export function getSystemConfig(): SystemConfiguration {
  return {
    systemName: 'Mind Agency',
    systemVersion: loadPackageVersion(),
    architecture: 'file-system-as-database, relay-based chat, callback workflow',
    agents: [
      { name: 'coordinator', role: 'CEO', model: detectModel(), permissions: ['canCreateGroup', 'canApproveWorkflow'] },
      { name: 'researcher', role: 'researcher', model: detectModel(), permissions: ['web_search', 'memory'] },
      { name: 'coder', role: 'developer', model: detectModel(), permissions: ['code', 'file_ops'] },
      { name: 'reviewer', role: 'reviewer', model: detectModel(), permissions: ['review', 'approve'] },
    ],
    workflowEngine: true,
    memorySystem: true,
    ragEnabled: true,
    tokenEconomy: true,
    consensusEngine: true,
    mcpTools: 55,
    apiRoutes: 45,
  };
}

export function createExperimentConfig(outputDir?: string): ExperimentConfig {
  const timestamp = new Date().toISOString();
  const experimentId = `exp_${timestamp.replace(/[:.]/g, '-').slice(0, 19)}`;
  return {
    experimentId,
    timestamp,
    benchmarkVersion: BENCHMARK_VERSION,
    modelVersion: detectModel(),
    promptVersion: PROMPT_VERSION,
    systemConfig: getSystemConfig(),
    outputDir: outputDir || join(BENCHMARK_ROOT, 'results'),
    repeatable: true,
  };
}

export const BENCHMARK_DIRS = {
  base: BENCHMARK_ROOT,
  agentbench: join(BENCHMARK_ROOT, 'agentbench'),
  trajectories: join(BENCHMARK_ROOT, 'trajectories'),
  evaluations: join(BENCHMARK_ROOT, 'evaluations'),
  analysis: join(BENCHMARK_ROOT, 'analysis'),
  reports: join(BENCHMARK_ROOT, 'reports'),
  results: join(BENCHMARK_ROOT, 'results'),
} as const;
