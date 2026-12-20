import type { ThreadShell } from "./types";

/**
 * An agent step of a T3 workflow run (T3 0.1.12+). T3 shows steps inside the run and never in
 * thread lists; their lineage names no parent, so Threebot drops them where it takes in shells.
 */
export const isWorkflowStep = (thread?: Pick<ThreadShell, "lineage"> | null) => thread?.lineage?.workflowStep === true;
export const listedThreads = <T extends Pick<ThreadShell, "lineage">>(threads: readonly T[]) => threads.filter((thread) => !isWorkflowStep(thread));
