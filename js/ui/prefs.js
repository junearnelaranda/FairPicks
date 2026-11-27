// Interface preferences only (never match or queue data).

const KEY = 'fairpicks.prefs.v1';
const defaults = { voice: true, lastSessionId: null, announced: [] };

function read() {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
  } catch {
    return { ...defaults };
  }
}

export const prefs = {
  get(key) {
    return read()[key];
  },
  set(key, value) {
    const all = read();
    all[key] = value;
    try {
      localStorage.setItem(KEY, JSON.stringify(all));
    } catch {
      /* storage unavailable — preferences just won't persist */
    }
  },
  /** Records that this device announced a match. Returns false if it already did. */
  markAnnounced(matchId) {
    const list = read().announced || [];
    if (list.includes(matchId)) return false;
    this.set('announced', [...list, matchId].slice(-30));
    return true;
  },
};
