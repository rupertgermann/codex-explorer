export type ThreadSession = {
  id: string;
  path: string;
  parentThreadId: string;
  startedAt: number;
};

export type FilterableThreadSession = ThreadSession & {
  project: string;
  provenance: string;
};

export type SessionTreeFilters = {
  project?: string;
  month?: string;
  provenance?: string;
  contentPaths?: ReadonlySet<string>;
};

export type SessionTreeNode<T extends ThreadSession> = {
  session: T;
  children: SessionTreeNode<T>[];
  orphan: boolean;
  cycle: boolean;
  contextOnly: boolean;
};

export type SessionArchiveNavigation = {
  view: "list" | "tree";
  selectedPath: string;
  expandedThreads: ReadonlySet<string>;
};

export type SessionArchiveNavigationAction =
  | { type: "view"; view: SessionArchiveNavigation["view"] }
  | { type: "select"; path: string }
  | { type: "toggle"; key: string };

export function sessionArchiveNavigation(
  state: SessionArchiveNavigation,
  action: SessionArchiveNavigationAction,
): SessionArchiveNavigation {
  if (action.type === "view") return { ...state, view: action.view };
  if (action.type === "select") return { ...state, selectedPath: action.path };

  const expandedThreads = new Set(state.expandedThreads);
  if (expandedThreads.has(action.key)) expandedThreads.delete(action.key);
  else expandedThreads.add(action.key);
  return { ...state, expandedThreads };
}

function newestFirst<T extends ThreadSession>(left: T, right: T) {
  return right.startedAt - left.startedAt || left.id.localeCompare(right.id);
}

function localDay(startedAt: number) {
  const date = new Date(startedAt);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

// Use the reader's calendar for both the filter choices and the matching rows.
export function sessionCalendar(sessions: { startedAt: number; size: number }[]) {
  const days = new Set<string>();
  const months = new Map<string, { month: string; sessions: number; bytes: number }>();
  for (const session of sessions) {
    const day = localDay(session.startedAt);
    days.add(day);
    const month = day.slice(0, 7);
    const row = months.get(month) ?? { month, sessions: 0, bytes: 0 };
    row.sessions++;
    row.bytes += session.size;
    months.set(month, row);
  }
  return { activeDays: days.size, months: [...months.values()].sort((a, b) => b.month.localeCompare(a.month)) };
}

export function matchingSessionPaths<T extends FilterableThreadSession>(sessions: T[], filters: SessionTreeFilters) {
  return new Set(sessions
    .filter((session) => !filters.project || session.project === filters.project)
    .filter((session) => !filters.month || localDay(session.startedAt).slice(0, 7) === filters.month)
    .filter((session) => !filters.provenance || session.provenance === filters.provenance)
    .filter((session) => !filters.contentPaths || filters.contentPaths.has(session.path))
    .map((session) => session.path));
}

export function buildSessionForest<T extends ThreadSession>(sessions: T[], matchingPaths?: ReadonlySet<string>): SessionTreeNode<T>[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const children = new Map<string, T[]>();
  sessions.forEach((session) => {
    if (!session.parentThreadId || !byId.has(session.parentThreadId)) return;
    const siblings = children.get(session.parentThreadId) ?? [];
    siblings.push(session);
    children.set(session.parentThreadId, siblings);
  });
  const visited = new Set<string>();
  const node = (session: T, cycle = false): SessionTreeNode<T> => {
    visited.add(session.path);
    return {
      session,
      children: (children.get(session.id) ?? [])
        .filter((child) => !visited.has(child.path))
        .sort(newestFirst)
        .map((child) => node(child)),
      orphan: Boolean(session.parentThreadId && !byId.has(session.parentThreadId)),
      cycle,
      contextOnly: false,
    };
  };
  const forest = sessions
    .filter((session) => !session.parentThreadId || !byId.has(session.parentThreadId))
    .sort(newestFirst)
    .map((session) => node(session));
  sessions
    .filter((session) => !visited.has(session.path))
    .sort(newestFirst)
    .forEach((session) => {
      if (!visited.has(session.path)) forest.push(node(session, true));
    });
  if (!matchingPaths) return forest;
  const prune = (treeNode: SessionTreeNode<T>): SessionTreeNode<T> | null => {
    const retainedChildren = treeNode.children.map(prune).filter((child): child is SessionTreeNode<T> => child !== null);
    const directMatch = matchingPaths.has(treeNode.session.path);
    if (!directMatch && retainedChildren.length === 0) return null;
    return { ...treeNode, children: retainedChildren, contextOnly: !directMatch };
  };
  return forest.map(prune).filter((treeNode): treeNode is SessionTreeNode<T> => treeNode !== null);
}
