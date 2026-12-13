/**
 * Local structural types for session events whose declaring packages are not
 * part of the core `SessionEventMap`. The firehose delivers them regardless
 * (it is not scope-filtered — dsh-tui-pi folds them the same way), so this
 * module merges the foreign event types into the map via module augmentation
 * and narrows them with structural reads.
 *
 * `todo/write` moved OUT of dsh-session in dsh 0.1.2-alpha.3 — its
 * SessionEventMap entry now lives in @deepseek-ai/dsh-tool-todo, pulled in
 * by the type-only side-effect import below (erased at emit; the closure
 * linker provides the types, the host ships the code).
 */

import type {} from '@deepseek-ai/dsh-tool-todo'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'tool-workflow/agent-start': ToolWorkflowAgentStartData
    'tool-workflow/agent-end': ToolWorkflowAgentEndData
    'subagent/descriptor': SubagentDescriptorData
    'llm/retry': LlmRetryData
  }
}

/** `tool-workflow/agent-start`: one workflow member, after its child Session is published. */
export interface ToolWorkflowAgentStartData {
  readonly runId: string
  readonly seq: number
  readonly label: string
  readonly childId: string
}

/** `tool-workflow/agent-end`: one workflow member settlement. */
export interface ToolWorkflowAgentEndData {
  readonly runId: string
  readonly seq: number
  readonly outcome: 'completed' | 'failed' | 'cancelled'
}

/** `subagent/descriptor`: durable identity of a session-backed subagent child. */
export interface SubagentDescriptorData {
  readonly version: number
  readonly mode: 'one-shot' | 'continuable'
  readonly provider: string
  readonly label?: string
}

/** `llm/retry`: one provider-routed retry scheduled after a failed request attempt. */
export interface LlmRetryData {
  readonly retry: number
  readonly maxRetries?: number
}

/**
 * dsh-orchestrator's role record, in the `plugin:` namespace. The loop keeps
 * its role/plan state as plugin records (log-only, ignorable, whole-value
 * replace — the last record wins), NOT SessionEventMap members, so the
 * firehose delivers them to every listener regardless. Read STRUCTURALLY:
 * we never import the dsh-orchestrator package (not a peer here), so only
 * the fields the phone card needs are declared.
 */
export const ORCHESTRATOR_ROLE_RECORD = 'plugin:dsh-orchestrator/role' as const

/** dsh-orchestrator's phase-card seal record — delivered too, but not folded here. */
export const ORCHESTRATOR_PHASE_RECORD = 'plugin:dsh-orchestrator/phase' as const

/** Structural view of one `plugin:dsh-orchestrator/role` record payload. */
export interface OrchestratorRoleRecordData {
  /** 'planner' | 'executor' | null — null means the loop went inactive. */
  readonly role?: 'planner' | 'executor' | null
  /** activate | off | handoff | review | progress | tool-failures | user | model-changed | done. */
  readonly reason?: string
  /** Full plan markdown handed to the executor; null when none. */
  readonly plan?: string | null
  /** Handoff round of the current plan (0 on the first handoff). */
  readonly reviewRound?: number
}

export type { SessionEvent }
