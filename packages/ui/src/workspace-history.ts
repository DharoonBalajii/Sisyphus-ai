import { useCallback, useState } from "react";

export type WorkspaceView = "build" | "agents" | "logs" | "skills";

export type WorkspaceLocation = {
  readonly view: WorkspaceView;
  // Without an ID, the workspace follows the current engineering task.
  readonly operationId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly logQuery?: string | undefined;
};

type WorkspaceHistory = {
  readonly entries: readonly WorkspaceLocation[];
  readonly index: number;
};

const firstLocation: WorkspaceLocation = { view: "build" };
const maximumEntries = 50;

export function useWorkspaceHistory() {
  const [history, setHistory] = useState<WorkspaceHistory>({
    entries: [firstLocation],
    index: 0,
  });
  const navigate = useCallback((next: WorkspaceLocation) => {
    setHistory((current) => {
      if (isSameLocation(current.entries[current.index], next)) return current;
      const entries = [...current.entries.slice(0, current.index + 1), next].slice(
        -maximumEntries,
      );
      return { entries, index: entries.length - 1 };
    });
  }, []);
  const move = useCallback((step: -1 | 1) => {
    setHistory((current) => {
      const index = current.index + step;
      return current.entries[index] === undefined ? current : { ...current, index };
    });
  }, []);
  return {
    location: history.entries[history.index] ?? firstLocation,
    canGoBack: history.index > 0,
    canGoForward: history.index < history.entries.length - 1,
    navigate,
    goBack: useCallback(() => move(-1), [move]),
    goForward: useCallback(() => move(1), [move]),
  };
}

function isSameLocation(left: WorkspaceLocation | undefined, right: WorkspaceLocation): boolean {
  return (
    left !== undefined &&
    left.view === right.view &&
    left.operationId === right.operationId &&
    left.agentId === right.agentId &&
    left.logQuery === right.logQuery
  );
}
