/**
 * Static tool -> capability mapping for task policy enforcement.
 *
 * Capability tags mirror `task-tool-policy.ts`:
 *   external_fetch  - reaches outside the Paperclip tenancy to gather info
 *   external_action - reaches outside to cause an effect
 *   publication     - makes something visible outside the agent's scope
 *
 * A tool with no tag is unconditionally allowed (scratch work).
 *
 * Unmapped tools have no capabilities and are logged once for review.
 */

import type { ToolCapability } from "./task-tool-policy.js";

export const TOOL_CAPABILITIES: Record<string, ToolCapability[]> = {
  "paperclip_get_task": [],
  "paperclip_get_task_context": [],
  "paperclip_get_task_history": [],
  "paperclip_get_workspace": [],
  "paperclip_get_agent": [],
  "paperclip_get_identity": [],
  "paperclip_get_approval_context": [],
  "paperclip_list_documents": [],
  "paperclip_list_task_documents": [],
  "paperclip_list_agents": [],
  "paperclip_list_projects": [],
  "paperclip_list_project_repositories": [],
  "paperclip_list_record_databases": [],
  "paperclip_list_document_revisions": [],
  "paperclip_list_workspaces": [],
  "paperclip_list_routines": [],
  "paperclip_list_chat_attachments": [],
  "paperclip_list_people": [],
  "paperclip_read_document": [],
  "paperclip_read_task_document": [],
  "paperclip_read_current_wake_comments": [],
  "paperclip_search_tasks": [],
  "paperclip_search_skills": [],
  "paperclip_search_api": [],
  "paperclip_query_records": [],
  "todowrite": [],
  "task": [],
  "question": [],
  "paperclip_write_document": [
    "publication"
  ],
  "paperclip_write_task_document": [
    "publication"
  ],
  "paperclip_register_deliverable": [
    "publication"
  ],
  "paperclip_send_chat_message": [
    "publication"
  ],
  "paperclip_comment_on_task": [
    "publication"
  ],
  "paperclip_report_progress": [
    "publication"
  ],
  "paperclip_create_task": [
    "publication"
  ],
  "paperclip_set_dependencies": [
    "publication"
  ],
  "paperclip_block": [
    "publication"
  ],
  "paperclip_finish": [
    "publication"
  ],
  "paperclip_submit_complaint": [
    "publication"
  ],
  "paperclip_submit_suggestion": [
    "publication"
  ],
  "paperclip_request_human_input": [
    "publication"
  ],
  "paperclip_set_task_monitor": [
    "publication"
  ],
  "webfetch": [
    "external_fetch"
  ],
  "paperclip_call_api": [
    "external_fetch",
    "external_action"
  ],
  "paperclip_call_assigned_tool": [
    "external_fetch",
    "external_action"
  ],
  "read": [],
  "write": [],
  "bash": [
    "external_fetch",
    "external_action"
  ],
  "grep": [],
  "glob": []
};

export function lookupToolCapabilities(name: string): ToolCapability[] | undefined {
  return TOOL_CAPABILITIES[name];
}
