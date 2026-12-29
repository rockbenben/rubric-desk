import { createLatestFileRead } from './latestFileRead.js';

// A selected workspace and its loaded detail are separate identities. Never expose
// actions for a previous workspace, or apply stale success/failure callbacks.
export function selectedWorkspaceDetail<T extends { workspace: { id: string } }>(id: string, loaded: T | null): T | null {
  return id && loaded?.workspace.id === id ? loaded : null;
}

export function createWorkspaceSelection() {
  const requests = createLatestFileRead();
  let selectedId = '';
  return {
    get selectedId() { return selectedId; },
    select(id: string) {
      if (selectedId !== id) requests.invalidate();
      selectedId = id;
    },
    begin(id: string) {
      if (!id || id !== selectedId) return null;
      const request = requests.begin();
      return { isCurrent: () => selectedId === id && request.isCurrent() };
    },
  };
}
