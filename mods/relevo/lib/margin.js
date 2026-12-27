// Which account has the most room left: the fuller of its 5h and 7d windows is what stops it first.

export const marginOf = (q) => (q?.blocked ? 0 : q?.h5 || q?.d7 ? 100 - Math.max(q.h5?.pct ?? 0, q.d7?.pct ?? 0) : null);

// keys in preference order (the repo's account first, then the fallback order); no data ranks last, blocked below all.
export function mostMargin(keys, quotas) {
  const rank = (key) => {
    const q = quotas?.[key];
    return q?.blocked ? -2 : (marginOf(q) ?? -1);
  };
  const ranked = keys.map((key, i) => ({ key, i, margin: marginOf(quotas?.[key]), rank: rank(key) }))
    .sort((a, b) => b.rank - a.rank || a.i - b.i);
  return ranked[0] ? { key: ranked[0].key, i: ranked[0].i, margin: ranked[0].margin } : null;
}
