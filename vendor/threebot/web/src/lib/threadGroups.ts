// T3 Code's Thread groups (pingdotgg/t3code#51000, 0.1.16+). A group is `{ id, name }` stored on each
// thread; threads that share the id are one group, across projects and machines. Each machine has its
// own Labs → Thread groups setting (`threadGroupsEnabled`), and while it is off, T3 reads that machine's
// threads as ungrouped. Threebot does the same. Sidebar sections are Threebot's own and never map to these.
import type { ThreadGroup, ThreadShell } from "./types";

/** Labs → Thread groups per machine: "local", or a remote environmentId. Absent reads as off. */
export type ThreadGroupMachines = Readonly<Record<string, boolean>>;

/** T3's ThreadGroup schema: the id joins machines, so it is checked like T3 checks it. */
export function isThreadGroup(value: unknown): value is ThreadGroup {
  if (!value || typeof value !== "object") return false;
  const { id, name } = value as Record<string, unknown>;
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id) && typeof name === "string" && validGroupName(name);
}

export function validGroupName(name: string) {
  const trimmed = name.trim();
  // eslint-disable-next-line no-control-regex
  return trimmed.length > 0 && trimmed === name && name.length <= 80 && !/[\u0000-\u001f\u007f-\u009f]/.test(name);
}

export const machineOf = (thread: Pick<ThreadShell, "environmentId">) => thread.environmentId ?? "local";

/** The thread's group, or null while its machine has Thread groups off or predates them. */
export function threadGroupOf(thread: Pick<ThreadShell, "environmentId" | "group"> | undefined, machines: ThreadGroupMachines): ThreadGroup | null {
  const group = thread?.group;
  return group && machines[machineOf(thread)] === true && isThreadGroup(group) ? group : null;
}

/** `server.getSettings` (or an older `server.getConfig().settings`): only an explicit true turns groups on. */
export function threadGroupsSetting(settings: unknown) {
  return !!settings && typeof settings === "object" && (settings as Record<string, unknown>).threadGroupsEnabled === true;
}

export type GroupedList<T> = ({ kind: "row"; row: T } | { kind: "group"; group: ThreadGroup; rows: T[] })[];

/** Rows in order, with each group's rows gathered at its first row's place. */
export function groupedList<T>(rows: readonly T[], groupOf: (row: T) => ThreadGroup | null): GroupedList<T> {
  const list: GroupedList<T> = [];
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groupOf(row);
    if (!group) { list.push({ kind: "row", row }); continue; }
    const members = groups.get(group.id);
    if (members) members.push(row);
    else {
      const block = { kind: "group" as const, group, rows: [row] };
      groups.set(group.id, block.rows);
      list.push(block);
    }
  }
  return list;
}

/** Where a grouped thread runs. Rows show only the parts that differ between siblings, as T3's sidebar does. */
export type ThreadPlace = { environmentId: string | null; projectId: string | null; model: string | null };

export function placeDifferences(places: readonly ThreadPlace[]) {
  const first = places[0];
  const differs = (same: (place: ThreadPlace) => boolean) => places.some((place) => !same(place));
  return {
    machine: differs((place) => place.environmentId === first?.environmentId),
    // A project id is only unique on its own machine.
    project: differs((place) => place.environmentId === first?.environmentId && place.projectId === first?.projectId),
    model: differs((place) => place.model === first?.model),
  };
}

export const placeOf = (thread: ThreadShell | undefined): ThreadPlace => ({
  environmentId: thread?.environmentId ?? null,
  projectId: thread?.projectId ?? null,
  model: thread?.modelSelection?.model ?? null,
});
