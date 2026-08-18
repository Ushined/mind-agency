/**
 * MAS Benchmark Platform — Agent Interaction Logger
 * Records all inter-agent communication and agent selection decisions.
 *
 * Message type classification:
 *   - request:      asking another agent for something
 *   - response:     answering a request
 *   - critique:     finding issues with another agent's work
 *   - approval:     accepting / signing off on another agent's work
 *   - disagreement: rejecting another agent's proposal or output
 */

import type { AgentInteraction, AgentSelection, MessageType } from '../types';
import { writeFileSync } from 'fs';

/**
 * Maximum length for content_summary.
 * The summary should be a brief description, NOT the full message content.
 */
const MAX_CONTENT_SUMMARY_LENGTH = 200;

/** Number of leading characters used for duplicate detection. */
const DUPLICATE_PREFIX_LENGTH = 50;

export class InteractionLogger {
  private interactions: AgentInteraction[] = [];
  private selections: AgentSelection[] = [];

  /**
   * Log a message between agents.
   *
   * `content_summary` should be a brief summary (max 200 chars), NOT the full
   * message content. If the provided summary exceeds the limit it will be
   * truncated.
   */
  logInteraction(params: {
    sender: string;
    receiver: string;
    message_type: MessageType;
    /** Brief summary — max 200 chars. NOT full message content. */
    content_summary: string;
    purpose: string;
    task_id?: string;
  }): void {
    // Truncate content_summary if it exceeds the max length
    let summary = params.content_summary;
    if (summary.length > MAX_CONTENT_SUMMARY_LENGTH) {
      summary = summary.slice(0, MAX_CONTENT_SUMMARY_LENGTH - 3) + '...';
    }

    const interaction: AgentInteraction = {
      time: new Date().toISOString(),
      sender: params.sender,
      receiver: params.receiver,
      message_type: params.message_type,
      content_summary: summary,
      purpose: params.purpose,
      task_id: params.task_id,
    };

    this.interactions.push(interaction);
  }

  /**
   * Log an agent selection decision — which agents were available and which
   * were chosen for a task.
   */
  logSelection(params: {
    task: string;
    task_id: string;
    available_agents: string[];
    selected_agents: string[];
    selection_reason: string;
  }): void {
    const selection: AgentSelection = {
      task: params.task,
      task_id: params.task_id,
      available_agents: [...params.available_agents],
      selected_agents: [...params.selected_agents],
      selection_reason: params.selection_reason,
      timestamp: new Date().toISOString(),
    };

    this.selections.push(selection);
  }

  /** Get all interactions (returns a shallow copy of the array). */
  getInteractions(): AgentInteraction[] {
    return [...this.interactions];
  }

  /** Get all selections (returns a shallow copy of the array). */
  getSelections(): AgentSelection[] {
    return [...this.selections];
  }

  /** Get interactions for a specific task. */
  getInteractionsForTask(taskId: string): AgentInteraction[] {
    return this.interactions.filter((i) => i.task_id === taskId);
  }

  /** Export all interactions as JSONL (one JSON object per line). */
  toJSONL(): string {
    return this.interactions.map((i) => JSON.stringify(i)).join('\n');
  }

  /** Save interactions as a JSONL file. */
  saveToFile(filepath: string): void {
    writeFileSync(filepath, this.toJSONL(), 'utf-8');
  }

  /**
   * Get communication statistics.
   *
   * - `by_type`: count of each message type.
   * - `avg_interactions_per_task`: mean interactions across unique task IDs.
   * - `duplicate_ratio`: fraction of messages that are near-duplicates,
   *   detected by matching the first 50 characters of `content_summary`.
   *   A message is counted as a duplicate if another message with the same
   *   prefix was already recorded.
   */
  getStats(): {
    total_interactions: number;
    by_type: Record<MessageType, number>;
    avg_interactions_per_task: number;
    duplicate_ratio: number;
  } {
    const total = this.interactions.length;

    // ---- Count by message type ----
    const by_type: Record<MessageType, number> = {
      request: 0,
      response: 0,
      critique: 0,
      approval: 0,
      disagreement: 0,
    };
    for (const interaction of this.interactions) {
      by_type[interaction.message_type]++;
    }

    // ---- Average interactions per task ----
    const taskIds = new Set<string>();
    let taskInteractionCount = 0;
    for (const interaction of this.interactions) {
      if (interaction.task_id !== undefined) {
        taskIds.add(interaction.task_id);
        taskInteractionCount++;
      }
    }
    const avg_interactions_per_task =
      taskIds.size > 0 ? taskInteractionCount / taskIds.size : 0;

    // ---- Duplicate ratio ----
    // Group messages by the first DUPLICATE_PREFIX_LENGTH chars of content_summary.
    // For each group with more than one message, the extras are duplicates.
    const prefixCounts = new Map<string, number>();
    for (const interaction of this.interactions) {
      const prefix = interaction.content_summary.slice(0, DUPLICATE_PREFIX_LENGTH);
      prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
    }
    let duplicateCount = 0;
    for (const count of prefixCounts.values()) {
      if (count > 1) {
        duplicateCount += count - 1; // first occurrence is "original", rest are duplicates
      }
    }
    const duplicate_ratio = total > 0 ? duplicateCount / total : 0;

    return {
      total_interactions: total,
      by_type,
      avg_interactions_per_task,
      duplicate_ratio,
    };
  }
}
