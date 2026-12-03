import React, { useEffect, useRef, useState } from "react";
import { request } from "../lib/api.js";

export default function VideoSearch({ isHost, currentVideoId, onPlay }) {
  const [query, setQuery] = useState("");
  const [videos, setVideos] = useState([]);
  const [nextPageToken, setNextPageToken] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [heading, setHeading] = useState("Recommended for you");
  const modeRef = useRef(null);
  const requestId = useRef(0);

  const loadPage = async ({ mode, pageToken = "", append = false }) => {
    const id = ++requestId.current;
    setLoading(true);
    setError("");
    const params = new URLSearchParams();
    if (mode.type === "related") params.set("relatedToVideoId", mode.videoId);
    else params.set("q", mode.query);
    if (pageToken) params.set("pageToken", pageToken);
    try {
      const data = await request(`youtube/search?${params}`);
      if (id !== requestId.current) return;
      const results = data.videos || [];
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
    if (!currentVideoId) {
      setVideos([]);
      setNextPageToken("");
      setHeading("Recommended for you");
      setError("");
      return;
    }
    const mode = { type: "related", videoId: currentVideoId };
    modeRef.current = mode;
    setHeading("More like this song");
    setVideos([]);
    setNextPageToken("");
    loadPage({ mode });
    return () => {
      requestId.current++;
    };
  }, [currentVideoId]);

  const search = (event) => {
    event.preventDefault();
    const searchText = query.trim();
    if (!searchText || !isHost) return;
    const mode = { type: "search", query: searchText };
    modeRef.current = mode;
    setHeading(`Results for “${searchText}”`);
    setVideos([]);
    setNextPageToken("");
    loadPage({ mode });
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
            isHost
              ? "Search songs, artists, or videos"
              : "Only the host can choose videos"
          }
          disabled={!isHost}
          aria-label="Search YouTube videos"
        />
        <button disabled={!isHost || loading || !query.trim()}>
          {loading && !nextPageToken ? "Searching…" : "Search"}
        </button>
      </form>
      {error && (
        <p className="search-error" role="status">
          {error}
        </p>
      )}
      {(loading || videos.length > 0) && (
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
                disabled={!isHost || loading}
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
