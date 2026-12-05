export const SEARCH_HISTORY_LIMIT = 20;

export function addSearchHistory(history, query) {
  const normalized = String(query || "").trim();
  if (!normalized) return Array.isArray(history) ? history.slice(0, SEARCH_HISTORY_LIMIT) : [];
  const existing = Array.isArray(history) ? history : [];
  return [
    normalized,
    ...existing.filter((item) => String(item).toLocaleLowerCase() !== normalized.toLocaleLowerCase()),
  ].slice(0, SEARCH_HISTORY_LIMIT);
}

export function searchHistoryStorageKey(profileId) {
  return `syncplay-video-search-history-v1:${profileId}`;
}
