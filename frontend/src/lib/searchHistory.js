export const SEARCH_HISTORY_LIMIT = 20;
const PROFILE_ID_KEY = "syncplay-search-profile-id";
const LEGACY_HISTORY_KEY = "syncplay-video-search-history-v1";

export function addSearchHistory(history, query) {
  const normalized = String(query || "").trim();
  if (!normalized) return Array.isArray(history) ? history.slice(0, SEARCH_HISTORY_LIMIT) : [];
  const existing = Array.isArray(history) ? history : [];
  return [
    normalized,
    ...existing.filter((item) => String(item).toLocaleLowerCase() !== normalized.toLocaleLowerCase()),
  ].slice(0, SEARCH_HISTORY_LIMIT);
}

export function searchHistoryStorageKey(profileId, roomId = "") {
  return `syncplay-video-search-history-v1:${profileId}:${encodeURIComponent(roomId)}`;
}

export function searchHistoryProfileId() {
  let profileId = localStorage.getItem(PROFILE_ID_KEY);
  if (!profileId) {
    profileId = globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    try { localStorage.setItem(PROFILE_ID_KEY, profileId); } catch { /* Storage unavailable. */ }
  }
  return profileId;
}

export function clearSearchHistory(roomId) {
  try {
    localStorage.removeItem(searchHistoryStorageKey(searchHistoryProfileId(), roomId));
    localStorage.removeItem(LEGACY_HISTORY_KEY);
  } catch { /* Storage unavailable. */ }
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("syncplay-reset-search-history", { detail: { roomId } }));
}
