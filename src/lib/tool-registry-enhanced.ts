/**
 * tool-registry-enhanced.ts — Unified Tool Registry
 *
 * Collects all 55+ MCP tool definitions into a single registry.
 * Stores: { tool_name, description, input_schema, availability, permission, category }
 *
 * Used by Tool Selector to determine which tools an agent can use.
 */

import { checkToolPermission } from './permission-engine';

// ── Types ────────────────────────────────────────────────

export interface ToolRegistryEntry {
  tool_name: string;
  description: string;
  input_schema: Record<string, unknown>;
  availability: boolean;
  permission: string[];
  category: ToolCategory;
  handler: string;
}

export type ToolCategory =
  | 'group'
  | 'communication'
  | 'workflow'
  | 'agent'
  | 'consensus'
  | 'memory'
  | 'task'
  | 'economy'
  | 'search'
  | 'hierarchy'
  | 'managed'
  | 'builtin';

export interface AnthropicTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

// ── Tool Registry Singleton ──────────────────────────────

class ToolRegistry {
  private tools: Map<string, ToolRegistryEntry> = new Map();
  private initialized = false;

  async initialize(): Promise<void> {
    if (this.initialized) return;

    try {
      const modules = await this.loadToolModules();
      for (const mod of modules) {
        for (const def of mod.tools) {
          this.tools.set(def.name, {
            tool_name: def.name,
            description: def.description,
            input_schema: def.inputSchema,
            availability: true,
            permission: [],
            category: mod.category,
            handler: mod.handlerName,
          });
        }
      }
      this.initialized = true;
      console.log(`[tool-registry] Registered ${this.tools.size} tools`);
    } catch (e) {
      console.error('[tool-registry] initialization failed:', e);
    }
  }

  private async loadToolModules(): Promise<Array<{
    tools: Array<{ name: string; description: string; inputSchema: any }>;
    category: ToolCategory;
    handlerName: string;
  }>> {
    const modules: Array<{
      tools: Array<{ name: string; description: string; inputSchema: any }>;
      category: ToolCategory;
      handlerName: string;
    }> = [];

    try {
      const { groupTools } = await import('../../mcp/tools/group');
      modules.push({ tools: groupTools(), category: 'group', handlerName: 'handleGroupTool' });
    } catch (e) { console.warn('[tool-registry] group tools load failed:', e); }

    try {
      const { communicationTools } = await import('../../mcp/tools/communication');
      modules.push({ tools: communicationTools(), category: 'communication', handlerName: 'handleCommunicationTool' });
    } catch (e) { console.warn('[tool-registry] communication tools load failed:', e); }

    try {
      const { workflowTools } = await import('../../mcp/tools/workflow');
      modules.push({ tools: workflowTools(), category: 'workflow', handlerName: 'handleWorkflowTool' });
    } catch (e) { console.warn('[tool-registry] workflow tools load failed:', e); }

    try {
      const { agentTools } = await import('../../mcp/tools/agent');
      modules.push({ tools: agentTools(), category: 'agent', handlerName: 'handleAgentTool' });
    } catch (e) { console.warn('[tool-registry] agent tools load failed:', e); }

    try {
      const { consensusTools } = await import('../../mcp/tools/consensus');
      modules.push({ tools: consensusTools(), category: 'consensus', handlerName: 'handleConsensusTool' });
    } catch (e) { console.warn('[tool-registry] consensus tools load failed:', e); }

    try {
      const { memoryTools } = await import('../../mcp/tools/memory');
      modules.push({ tools: memoryTools(), category: 'memory', handlerName: 'handleMemoryTool' });
    } catch (e) { console.warn('[tool-registry] memory tools load failed:', e); }

    try {
      const { taskTools } = await import('../../mcp/tools/task');
      modules.push({ tools: taskTools(), category: 'task', handlerName: 'handleTaskTool' });
    } catch (e) { console.warn('[tool-registry] task tools load failed:', e); }

    try {
      const { economyTools } = await import('../../mcp/tools/economy');
      modules.push({ tools: economyTools(), category: 'economy', handlerName: 'handleEconomyTool' });
    } catch (e) { console.warn('[tool-registry] economy tools load failed:', e); }

    try {
      const { searchTools } = await import('../../mcp/tools/search');
      modules.push({ tools: searchTools(), category: 'search', handlerName: 'handleSearchTool' });
    } catch (e) { console.warn('[tool-registry] search tools load failed:', e); }

    try {
      const { hierarchyTools } = await import('../../mcp/tools/hierarchy');
      modules.push({ tools: hierarchyTools(), category: 'hierarchy', handlerName: 'handleHierarchyTool' });
    } catch (e) { console.warn('[tool-registry] hierarchy tools load failed:', e); }

    try {
      const { managedTools } = await import('../../mcp/tools/managed');
      modules.push({ tools: managedTools(), category: 'managed', handlerName: 'handleManagedTool' });
    } catch (e) { console.warn('[tool-registry] managed tools load failed:', e); }

    return modules;
  }

  getTool(name: string): ToolRegistryEntry | undefined {
    return this.tools.get(name);
  }

  getAllTools(): ToolRegistryEntry[] {
    return Array.from(this.tools.values());
  }

  isAvailable(name: string, agentName: string): boolean {
    const tool = this.tools.get(name);
    if (!tool || !tool.availability) return false;

    try {
      const perm = checkToolPermission(agentName, name, {});
      return perm.allowed;
    } catch {
      return true;
    }
  }

  getToolsForAgent(agentName: string): ToolRegistryEntry[] {
    return this.getAllTools().filter(t => this.isAvailable(t.tool_name, agentName));
  }

  getToolsByCategory(category: ToolCategory): ToolRegistryEntry[] {
    return this.getAllTools().filter(t => t.category === category);
  }

  toAnthropicTools(entries: ToolRegistryEntry[]): AnthropicTool[] {
    return entries.map(e => ({
      name: e.tool_name,
      description: e.description,
      input_schema: e.input_schema,
    }));
  }

  getStats(): { total: number; byCategory: Record<string, number> } {
    const byCategory: Record<string, number> = {};
    for (const tool of this.tools.values()) {
      byCategory[tool.category] = (byCategory[tool.category] || 0) + 1;
    }
    return { total: this.tools.size, byCategory };
  }
}

// ── Singleton ────────────────────────────────────────────

let registryInstance: ToolRegistry | null = null;

export function getToolRegistry(): ToolRegistry {
  if (!registryInstance) {
    registryInstance = new ToolRegistry();
  }
  return registryInstance;
}

// ── Built-in file system tools (always available) ────────

export const BUILTIN_TOOLS: AnthropicTool[] = [
  {
    name: 'Read',
    description: 'Read a file from the filesystem.',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute path to the file' },
        offset: { type: 'number', description: 'Line offset to start reading from' },
        limit: { type: 'number', description: 'Maximum number of lines to read' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'Write',
    description: 'Write content to a file, creating it if it doesn\'t exist.',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute path to the file' },
        content: { type: 'string', description: 'Content to write' },
      },
      required: ['file_path', 'content'],
    },
  },
  {
    name: 'Edit',
    description: 'Edit a file by replacing old_string with new_string.',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute path to the file' },
        old_string: { type: 'string', description: 'Text to find and replace' },
        new_string: { type: 'string', description: 'Replacement text' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'Bash',
    description: 'Execute a bash/shell command.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
      },
      required: ['command'],
    },
  },
  {
    name: 'Glob',
    description: 'Find files matching a glob pattern.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern (e.g. **/*.ts)' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'Grep',
    description: 'Search for a regex pattern in files.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regex pattern to search for' },
        path: { type: 'string', description: 'Directory or file to search in' },
      },
      required: ['pattern'],
    },
  },
];
