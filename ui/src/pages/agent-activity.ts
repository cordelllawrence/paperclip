// Ownership can outlast execution while recovery waits on a dependency.
export function rosterActivity(status: string, live: boolean, runCount: number | undefined) {
  // The company endpoint truncates at 50. Absence from a full page is inconclusive.
  return status === "running" && runCount !== undefined && runCount < 50 && !live ? "waiting" : status;
}
