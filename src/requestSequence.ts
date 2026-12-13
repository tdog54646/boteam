// Discard the results of superseded IPC reads, including their errors.
// The underlying native operation may still run to completion.
export function requestSequence() {
  let generation = 0;
  return {
    begin() {
      const id = ++generation;
      return () => id === generation;
    },
    cancel() { generation++; },
  };
}
