// File reads may finish out of order. A newer selection (or a deliberate
// reset) invalidates both the success and failure callbacks of the old read.
export function createLatestFileRead() {
  let generation = 0;
  return {
    begin() {
      const id = ++generation;
      return { id, isCurrent: () => generation === id };
    },
    isCurrent(id: number) { return id === generation; },
    invalidate() { generation++; },
  };
}
