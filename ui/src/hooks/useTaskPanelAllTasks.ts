import { useQuery } from "@tanstack/react-query";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";

export const TASK_PANEL_ALL_TASKS_LIMIT = 200;

export function taskPanelAllTasksQueryKey(companyId: string, limit = TASK_PANEL_ALL_TASKS_LIMIT) {
  return [...queryKeys.issues.list(companyId), "side-panel-browse", limit] as const;
}

export function useTaskPanelAllTasks(companyId: string, enabled = true, limit = TASK_PANEL_ALL_TASKS_LIMIT) {
  return useQuery({
    queryKey: taskPanelAllTasksQueryKey(companyId, limit),
    queryFn: ({ signal }) =>
      issuesApi.list(
        companyId,
        { sortField: "updated", sortDir: "desc", limit },
        { signal },
      ),
    enabled: Boolean(companyId) && enabled,
    staleTime: 15_000,
  });
}
