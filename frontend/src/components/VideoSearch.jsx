import React, { useEffect, useRef, useState } from "react";
import { request } from "../lib/api.js";
import { addSearchHistory, searchHistoryProfileId, searchHistoryStorageKey } from "../lib/searchHistory.js";

const CACHE_KEY = "syncplay-video-search-cache-v1";
const getHistoryKey = (roomId) => searchHistoryStorageKey(searchHistoryProfileId(), roomId);
const readSearchHistory = (roomId) => {
  const current = readStorage(getHistoryKey(roomId), []);
  return Array.isArray(current) ? current : [];
};
const readStorage = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key) || "null") ?? fallback; }
  catch { return fallback; }
};
const writeStorage = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Storage unavailable or full. */ }
};

export default function VideoSearch({ canControl, playerReady = true, isHost, currentVideoId, currentVideoTitle, roomId, userId, sessionToken, playbackControlVersion = 0, onPlay }) {
  const [query, setQuery] = useState("");
  const [videos, setVideos] = useState([]);
  const [nextPageToken, setNextPageToken] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [heading, setHeading] = useState("Recommended for you");
  const [historyState, setHistoryState] = useState(() => ({ roomId, items: readSearchHistory(roomId) }));
  const searchHistory = historyState.roomId === roomId ? historyState.items : readSearchHistory(roomId);
  const setSearchHistory = (next) => setHistoryState((current) => {
    const previous = current.roomId === roomId ? current.items : readSearchHistory(roomId);
    return { roomId, items: typeof next === "function" ? next(previous) : next };
  });
  const modeRef = useRef(null);
  const requestId = useRef(0);

  useEffect(() => {
    const resetHistory = (event) => {
      if (event.detail?.roomId === roomId) setSearchHistory([]);
    };
    window.addEventListener("syncplay-reset-search-history", resetHistory);
    return () => window.removeEventListener("syncplay-reset-search-history", resetHistory);
  }, [roomId]);

  useEffect(() => setHistoryState({ roomId, items: readSearchHistory(roomId) }), [roomId]);

  const loadPage = async ({ mode, pageToken = "", append = false }) => {
    const id = ++requestId.current;
    setLoading(true);
    setError("");
    const params = new URLSearchParams();
    params.set("q", mode.query);
    if (mode.type === "related") params.set("relatedToVideoId", mode.videoId);
    params.set("roomId", roomId);
    params.set("userId", userId);
    params.set("playbackControlVersion", String(playbackControlVersion));
    if (pageToken) params.set("pageToken", pageToken);
    const cache = readStorage(CACHE_KEY, {});
    const cacheKey = `${mode.type}:${mode.type === "related" ? mode.videoId : mode.query.toLocaleLowerCase()}:${pageToken || "first"}`;
    const cached = cache[cacheKey];
    if (cached && Date.now() - cached.savedAt < 30 * 24 * 60 * 60 * 1000) {
      if (id !== requestId.current) return;
      const cachedVideos = cached.data.videos || [];
      const results = mode.type === "related"
        ? cachedVideos.filter((video) => video.videoId !== mode.videoId)
        : cachedVideos;
      setVideos((current) => append ? [...current, ...results.filter((v) => !current.some((item) => item.videoId === v.videoId))] : results);
      setNextPageToken(cached.data.nextPageToken || "");
      setLoading(false);
      setError(results.length ? "" : "No videos found. Try another search.");
      return;
    }
    try {
      const data = await request(`youtube/search?${params}`, {
        headers: { "x-syncplay-session": sessionToken || "" },
      });
      if (id !== requestId.current) return;
      cache[cacheKey] = { data, savedAt: Date.now() };
      writeStorage(CACHE_KEY, cache);
      const responseVideos = data.videos || [];
      const results = mode.type === "related"
        ? responseVideos.filter((video) => video.videoId !== mode.videoId)
        : responseVideos;
      setVideos((current) =>
        append
          ? [
              ...current,
              ...results.filter(
                (video) =>
                  !current.some((item) => item.videoId === video.videoId),
              ),
            ]
          : results,
      );
      setNextPageToken(data.nextPageToken || "");
      if (!append && results.length === 0)
        setError("No videos found. Try another search.");
    } catch (err) {
      if (id === requestId.current) {
        if (!append) setVideos([]);
        setNextPageToken("");
        setError(err.message);
      }
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (!canControl || !currentVideoId) {
      setVideos([]);
      setNextPageToken("");
      setHeading("Recommended for you");
      setError("");
      return;
    }
    const mode = { type: "related", videoId: currentVideoId, query: currentVideoTitle || "music" };
    modeRef.current = mode;
    setHeading("Related videos");
    setVideos([]);
    setNextPageToken("");
    loadPage({ mode });
    return () => {
      requestId.current++;
    };
  }, [canControl, currentVideoId, currentVideoTitle, playbackControlVersion]);

  const search = (event) => {
    event.preventDefault();
    const searchText = query.trim();
    if (!searchText || !canControl) return;
    const mode = { type: "search", query: searchText };
    setSearchHistory((current) => {
      const updated = addSearchHistory(current, searchText);
      writeStorage(getHistoryKey(roomId), updated);
      return updated;
    });
    modeRef.current = mode;
    setHeading(`Results for “${searchText}”`);
    setVideos([]);
    setNextPageToken("");
    loadPage({ mode });
  };

  const runPreviousSearch = (searchText) => {
    setQuery(searchText);
    modeRef.current = { type: "search", query: searchText };
    setHeading(`Results for “${searchText}”`);
    setVideos([]);
    setNextPageToken("");
    loadPage({ mode: modeRef.current });
  };

  const loadMore = () => {
    if (!nextPageToken || !modeRef.current || loading) return;
    loadPage({ mode: modeRef.current, pageToken: nextPageToken, append: true });
  };

  return (
    <section className="video-search">
      <form className="video-search-form" onSubmit={search}>
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={
            canControl
              ? "Search songs, artists, or videos"
              : isHost ? "Playback control is assigned to a listener" : "Ask the host for playback access"
          }
          disabled={!canControl}
          aria-label="Search YouTube videos"
        />
        <button disabled={!canControl || loading || !query.trim()}>
          {loading && !nextPageToken ? "Searching…" : "Search"}
        </button>
      </form>
      {canControl && searchHistory.length > 0 && (
        <div className="search-history" aria-label="Previous searches">
          <span>Previous searches</span>
          {searchHistory.map((item) => <button key={item} type="button" onClick={() => runPreviousSearch(item)}>{item}</button>)}
        </div>
      )}
      {canControl && error && (
        <p className="search-error" role="status">
          {error}
        </p>
      )}
      {canControl && (loading || videos.length > 0) && (
        <div className="recommendations">
          <div className="recommendation-heading">
            {heading}
            <span>{videos.length ? `${videos.length} videos` : ""}</span>
          </div>
          <div className="video-results-grid">
            {videos.map((video) => (
              <button
                className="video-result"
                key={video.videoId}
                onClick={() => onPlay(video)}
                disabled={!canControl || !playerReady || loading}
                title={!playerReady ? "The video player is still connecting" : undefined}
              >
                <span className="thumbnail-wrap">
                  <img src={video.thumbnail} alt="" loading="lazy" />
                  <span className="result-play">▶</span>
                </span>
                <span className="result-copy">
                  <b>{video.title}</b>
                  <small>{video.channel}</small>
                </span>
              </button>
            ))}
          </div>
          {nextPageToken && (
            <button className="load-more" onClick={loadMore} disabled={loading}>
              {loading ? "Loading more…" : "Show more videos"}
              <span>↓</span>
            </button>
          )}
        </div>
      )}
    </section>
  );
}
