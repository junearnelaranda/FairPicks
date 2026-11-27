// Holds the latest server snapshot. Refuses snapshots older than what is
// shown, so a slow realtime refetch can never overwrite newer state.

export function createStore() {
  let state = null;
  const subs = new Set();

  return {
    get: () => state,

    /** Returns true if the snapshot was applied. */
    apply(snapshot) {
      if (!snapshot?.session) return false;
      if (
        state &&
        state.session.id === snapshot.session.id &&
        Number(snapshot.session.version) < Number(state.session.version)
      ) {
        return false;
      }
      state = {
        ...snapshot,
        // Server clock minus local clock, so timers match across devices.
        clockOffset: Date.parse(snapshot.server_now) - Date.now(),
      };
      subs.forEach((fn) => fn(state));
      return true;
    },

    clear() {
      state = null;
    },

    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}
