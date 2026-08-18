/**
 * tool-selector.ts — Intelligent Tool Selection
 *
 * Selects applicable tools based on:
 * - Task description (keyword matching)
 * - Agent permissions
 * - Tool availability
 * - Agent config (allowedTools / disallowedTools)
 */

import {
  getToolRegistry,
  BUILTIN_TOOLS,
  type AnthropicTool,
  type ToolRegistryEntry,
  type ToolCategory,
} from './tool-registry-enhanced';
import { getAgentConfig } from './chat';

// ── Types ────────────────────────────────────────────────

export interface ToolSelectionResult {
  tools: AnthropicTool[];
  categories: ToolCategory[];
  reason: string;
  totalAvailable: number;
  selected: number;
}

export interface ToolSelectionOptions {
  agentName: string;
  taskDescription: string;
  groupName?: string;
  forceAllTools?: boolean;
  allowedToolsOverride?: string[];
  disallowedToolsOverride?: string[];
}

// ── Task → Category mapping (keyword based) ──────────────

const TASK_KEYWORDS: Record<ToolCategory, string[]> = {
  group: ['群组', '群聊', 'group', 'chat', '发送消息', '群消息', '加入群', '创建群', '群成员'],
  communication: ['邮件', 'email', '发送', '通知', '决定', 'decide', 'approve', 'reject'],
  workflow: ['工作流', 'workflow', '回调', 'callback', '任务流', '审批', 'approve', 'cancel', 'trigger'],
  agent: ['创建agent', 'agent', '代理', '记忆', 'memory', 'write', 'read'],
  consensus: ['共识', 'consensus', '投票', 'vote', '审批', 'approval', '决定', 'decision'],
  memory: ['记忆', 'memory', '存储', 'store', '回忆', 'recall', '搜索记忆'],
  task: ['任务', 'task', '报告', 'report', '完成', 'complete'],
  economy: ['token', '积分', '余额', 'balance', '转账', 'transfer', '经济'],
  search: ['搜索', 'search', 'web', '网络', '查找', 'query'],
  hierarchy: ['层级', 'hierarchy', '组织', 'organization', '上下级'],
  managed: ['http', 'api', '请求', 'request', '外部工具'],
  builtin: ['文件', 'file', 'read', 'write', 'edit', 'bash', 'shell', 'glob', 'grep', '搜索文件'],
};

// ── Tool Selector ────────────────────────────────────────

export class ToolSelector {
  /**
   * Select tools for a given task and agent.
   * Returns AnthropicTool[] ready to be sent to the API.
   */
  async selectTools(options: ToolSelectionOptions): Promise<ToolSelectionResult> {
    const registry = getToolRegistry();
    await registry.initialize();

    const allTools = registry.getToolsForAgent(options.agentName);
    const agentConfig = getAgentConfig(options.agentName);

    // Determine allowed/disallowed tools from agent config or overrides
    const allowedTools = options.allowedToolsOverride || agentConfig?.allowedTools || [];
    const disallowedTools = options.disallowedToolsOverride || agentConfig?.disallowedTools || [];

    // If forceAllTools, return all available tools (minus disallowed)
    if (options.forceAllTools) {
      const filtered = allTools.filter(t => !disallowedTools.includes(t.tool_name));
      const tools = this.toAnthropicTools(filtered);
      return {
        tools,
        categories: this.getUniqueCategories(filtered),
        reason: 'All available tools (forceAllTools=true)',
        totalAvailable: allTools.length,
        selected: tools.length,
      };
    }

    // If agent has explicit allowedTools, use only those
    if (allowedTools.length > 0) {
      const filtered = allTools.filter(t =>
        allowedTools.includes(t.tool_name) && !disallowedTools.includes(t.tool_name)
      );
      const tools = this.toAnthropicTools(filtered);
      return {
        tools,
        categories: this.getUniqueCategories(filtered),
        reason: `Agent allowedTools filter (${allowedTools.length} specified)`,
        totalAvailable: allTools.length,
        selected: tools.length,
      };
    }

    // Keyword-based selection: match task description to tool categories
    const matchedCategories = this.matchTaskToCategories(options.taskDescription);
    const selectedTools = this.selectByCategories(allTools, matchedCategories, disallowedTools);

    // Always include builtin tools (Read, Write, Edit, Bash, etc.)
    const tools = [...BUILTIN_TOOLS, ...this.toAnthropicTools(selectedTools)];

    return {
      tools,
      categories: matchedCategories,
      reason: `Keyword-matched categories: ${matchedCategories.join(', ')}`,
      totalAvailable: allTools.length,
      selected: tools.length,
    };
  }

  private matchTaskToCategories(taskDescription: string): ToolCategory[] {
    const lowerDesc = taskDescription.toLowerCase();
    const matched = new Set<ToolCategory>();

    for (const [category, keywords] of Object.entries(TASK_KEYWORDS)) {
      for (const keyword of keywords) {
        if (lowerDesc.includes(keyword.toLowerCase())) {
          matched.add(category as ToolCategory);
          break;
        }
      }
    }

    // Always include core categories
    matched.add('group');
    matched.add('communication');
    matched.add('workflow');
    matched.add('memory');

    // If no matches, include all categories (better to have tools available than not)
    if (matched.size === 0) {
      return ['group', 'communication', 'workflow', 'agent', 'consensus', 'memory', 'task', 'economy', 'search', 'hierarchy', 'managed'];
    }

    return Array.from(matched);
  }

  private selectByCategories(
    allTools: ToolRegistryEntry[],
    categories: ToolCategory[],
    disallowed: string[]
  ): ToolRegistryEntry[] {
    return allTools.filter(t =>
      categories.includes(t.category) && !disallowed.includes(t.tool_name)
    );
  }

  private toAnthropicTools(entries: ToolRegistryEntry[]): AnthropicTool[] {
    return entries.map(e => ({
      name: e.tool_name,
      description: e.description,
      input_schema: e.input_schema,
    }));
  }

  private getUniqueCategories(entries: ToolRegistryEntry[]): ToolCategory[] {
    return Array.from(new Set(entries.map(e => e.category)));
  }

  /**
   * Determine if a task likely needs tools.
   * Returns true if the task description contains tool-related keywords.
   */
  needsTools(taskDescription: string): boolean {
    const lowerDesc = taskDescription.toLowerCase();
    const toolIndicators = [
      'workflow', 'callback', '工具', 'tool', '群组', 'group', '邮件', 'email',
      '记忆', 'memory', '搜索', 'search', '任务', 'task', '工作流',
      '发送', 'send', '创建', 'create', '审批', 'approve', '文件', 'file',
      '执行', 'execute', 'bash', 'shell', '命令', 'command',
    ];
    return toolIndicators.some(kw => lowerDesc.includes(kw.toLowerCase()));
  }
}

// ── Singleton ────────────────────────────────────────────

let selectorInstance: ToolSelector | null = null;

export function getToolSelector(): ToolSelector {
  if (!selectorInstance) {
    selectorInstance = new ToolSelector();
  }
  return selectorInstance;
}
