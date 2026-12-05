import React, { useCallback, useEffect, useRef, useState } from "react";
import Header from "./components/Header.jsx";
import ChatPanel from "./components/ChatPanel.jsx";
import { RoomPanel } from "./components/RoomPanel.jsx";
import VideoSearch from "./components/VideoSearch.jsx";
import { request } from "./lib/api.js";

function getOrCreateOwnerId() {
  const existing = localStorage.getItem("syncplay-owner-id");
  if (existing) return existing;
  const ownerId =
    globalThis.crypto?.randomUUID?.() ||
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  localStorage.setItem("syncplay-owner-id", ownerId);
  return ownerId;
}

function useRoom() {
  const [room, setRoom] = useState(null);
  const [name, setName] = useState(
    () => localStorage.getItem("syncplay-name") || "",
  );
  const [messages, setMessages] = useState([]);
  const [joinedAt, setJoinedAt] = useState(null);
  const [online, setOnline] = useState(false);
  const cursor = useRef("");
  const refreshSequence = useRef(0);
  const roomRef = useRef(room);
  roomRef.current = room;

  const refresh = useCallback(async () => {
    try {
      if (!roomRef.current) {
        setOnline(true);
        return;
      }
      const activeRoom = roomRef.current;
      const requestId = ++refreshSequence.current;
      const uid = localStorage.getItem(`syncplay-user-${activeRoom.id}`) || "";
      const data = await request(`rooms/${activeRoom.id}/state?userId=${uid}`);
      if (
        requestId !== refreshSequence.current ||
        roomRef.current?.id !== activeRoom.id
      )
        return;
      setOnline(true);
      setRoom({ ...data.room, userId: uid });
    } catch {
      setOnline(false);
    }
  }, []);

  const pollMessages = useCallback(async () => {
    const activeRoom = roomRef.current;
    if (!activeRoom) return;
    try {
      const data = await request(
        `rooms/${activeRoom.id}/messages?after=${encodeURIComponent(cursor.current)}`,
      );
      if (roomRef.current?.id !== activeRoom.id) return;
      if (data.messages?.length)
        setMessages((current) => {
          const known = new Set(current.map((message) => message.id));
          return [
            ...current,
            ...data.messages.filter((message) => !known.has(message.id)),
          ];
        });
      cursor.current = data.cursor;
    } catch {
      /* presence polling reports connection errors */
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5000);
    const refreshWhenVisible = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [refresh]);
  useEffect(() => {
    pollMessages();
    const timer = setInterval(pollMessages, 2500);
    return () => clearInterval(timer);
  }, [pollMessages]);

  const enter = async (kind, payload) => {
    const requiredName = name.trim();
    if (!requiredName)
      throw new Error("Enter your name before creating or joining a room.");
    const previousRoom = roomRef.current;
    const requestedId = String(payload.roomId || "").toUpperCase();
    if (kind === "join" && previousRoom?.id === requestedId)
      return { room: previousRoom, userId: previousRoom.userId };
    const body = { ...payload, name: requiredName };
    if (kind === "create") body.ownerId = getOrCreateOwnerId();
    if (kind === "join") {
      const returningUserId = localStorage.getItem(
        `syncplay-user-${requestedId}`,
      );
      if (returningUserId) body.userId = returningUserId;
    }
    const data = await request(`rooms/${kind}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (previousRoom && previousRoom.id !== data.room.id) {
      try {
        await request(`rooms/${previousRoom.id}/leave`, {
          method: "POST",
          body: JSON.stringify({
            userId: localStorage.getItem(`syncplay-user-${previousRoom.id}`),
          }),
        });
      } catch {
        /* The previous room may have expired while switching. */
      }
      localStorage.removeItem(`syncplay-user-${previousRoom.id}`);
    }
    refreshSequence.current += 1;
    const enteredRoom = { ...data.room, userId: data.userId };
    roomRef.current = enteredRoom;
    setRoom(enteredRoom);
    setMessages([]);
    cursor.current = "";
    setJoinedAt(Date.now());
    try {
      const history = await request(`rooms/${data.room.id}/messages`);
      if (roomRef.current?.id === data.room.id) {
        setMessages(history.messages || []);
        cursor.current = history.cursor || "";
      }
    } catch {
      /* The regular message poll will retry. */
    }
    localStorage.setItem(`syncplay-user-${data.room.id}`, data.userId);
    history.replaceState({}, "", `?room=${data.room.id}`);
    return data;
  };

  const send = async (text) => {
    const result = await request(`rooms/${room.id}/chat`, {
      method: "POST",
      body: JSON.stringify({
        userId: localStorage.getItem(`syncplay-user-${room.id}`),
        text,
      }),
    });
    if (result.message)
      setMessages((current) =>
        current.some((message) => message.id === result.message.id)
          ? current
          : [...current, result.message],
      );
    return result;
  };
  const savePlayback = async (patch) => {
    await request(`rooms/${room.id}/playback`, {
      method: "POST",
      body: JSON.stringify({
        userId: localStorage.getItem(`syncplay-user-${room.id}`),
        ...patch,
      }),
    });
    setRoom((current) => current?.id === room.id
      ? { ...current, playback: { ...current.playback, ...patch, updatedBy: room.userId, updatedAt: Date.now() } }
      : current);
  };
  const leave = async () => {
    const activeRoom = roomRef.current;
    if (!activeRoom) return;
    await request(`rooms/${activeRoom.id}/leave`, {
      method: "POST",
      body: JSON.stringify({
        userId: localStorage.getItem(`syncplay-user-${activeRoom.id}`),
      }),
    });
    refreshSequence.current += 1;
    localStorage.removeItem(`syncplay-user-${activeRoom.id}`);
    setRoom(null);
    setMessages([]);
    setJoinedAt(null);
    cursor.current = "";
    history.replaceState({}, "", location.pathname);
  };
  return {
    room,
    setRoom,
    name,
    setName,
    messages,
    joinedAt,
    online,
    enter,
    send,
    savePlayback,
    leave,
  };
}

export default function App() {
  const {
    room,
    setRoom,
    name,
    setName,
    messages,
    joinedAt,
    online,
    enter,
    send,
    savePlayback,
    leave,
  } = useRoom();
  const [joinOpen, setJoinOpen] = useState(false);
  const [code, setCode] = useState("");
  const [chat, setChat] = useState("");
  const [chatSending, setChatSending] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [mobilePanelTab, setMobilePanelTab] = useState("search");
  const [isMobilePortrait, setIsMobilePortrait] = useState(() =>
    typeof window !== "undefined" &&
    window.matchMedia("(max-width: 680px) and (orientation: portrait)").matches,
  );
  const [unreadCount, setUnreadCount] = useState(0);
  const [toast, setToast] = useState("");
  const [playerReady, setPlayerReady] = useState(false);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 680px) and (orientation: portrait)");
    const updateLayout = () => setIsMobilePortrait(media.matches);
    updateLayout();
    media.addEventListener?.("change", updateLayout);
    return () => media.removeEventListener?.("change", updateLayout);
  }, []);
  const playerRef = useRef(null);
  const requestedVideoIdRef = useRef("");
  const syncedVideoIdRef = useRef("");
  const videoRemovedRef = useRef(false);
  const playerMountRef = useRef(null);
  const playerReadyRef = useRef(false);
  const playbackPublishInFlightRef = useRef(false);
  const syncCommandUntilRef = useRef(0);
  const syncCommandExpectedPlayingRef = useRef(false);
  const syncGuestPlaybackRef = useRef(null);
  const roomRef = useRef(room);
  roomRef.current = room;
  const isHost = !!room && !!room.userId && room.userId === room.hostId;
  const activeControllerId = room?.playbackControllers?.[0] || "";
  const canControl = activeControllerId
    ? room?.userId === activeControllerId
    : isHost;
  const canControlRef = useRef(canControl);
  canControlRef.current = canControl;
  const notify = (text) => {
    setToast(text);
    setTimeout(() => setToast(""), 2600);
  };
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const membershipSnapshotRef = useRef(null);
  useEffect(() => {
    if (!room?.id) {
      membershipSnapshotRef.current = null;
      return;
    }
    const members = new Map(
      (room.participants || []).map((participant) => [participant.id, participant.name]),
    );
    const previous = membershipSnapshotRef.current;
    membershipSnapshotRef.current = { roomId: room.id, members };
    if (!previous || previous.roomId !== room.id) return;

    const joined = [...members]
      .filter(([id]) => id !== room.userId && !previous.members.has(id))
      .map(([, memberName]) => `${memberName} joined the room`);
    const left = [...previous.members]
      .filter(([id]) => id !== room.userId && !members.has(id))
      .map(([, memberName]) => `${memberName} left the room`);
    const changes = [...joined, ...left];
    if (changes.length)
      notifyRef.current(changes.join(" · "));
  }, [room?.id, room?.participants, room?.userId]);
  const markSyncCommand = (playing) => {
    syncCommandExpectedPlayingRef.current = playing;
    syncCommandUntilRef.current = Date.now() + 2000;
  };
  const noticeRoomRef = useRef(null);
  const seenMessageIdsRef = useRef(new Set());

  useEffect(() => {
    if (!mobileSidebarOpen || mobilePanelTab !== "chat") return;
    const scrollY = window.scrollY;
    const body = document.body;
    const previous = { position: body.style.position, top: body.style.top, width: body.style.width };
    body.style.position = "fixed";
    body.style.top = `-${scrollY}px`;
    body.style.width = "100%";
    return () => {
      body.style.position = previous.position;
      body.style.top = previous.top;
      body.style.width = previous.width;
      window.scrollTo(0, scrollY);
    };
  }, [mobileSidebarOpen, mobilePanelTab]);

  useEffect(() => {
    if (!room?.id) {
      noticeRoomRef.current = null;
      seenMessageIdsRef.current.clear();
      setUnreadCount(0);
      return;
    }
    if (noticeRoomRef.current !== room.id) {
      noticeRoomRef.current = room.id;
      seenMessageIdsRef.current = new Set(
        messages.map((message) => message.id),
      );
      return;
    }
    const incoming = messages.filter((message) => {
      if (seenMessageIdsRef.current.has(message.id)) return false;
      seenMessageIdsRef.current.add(message.id);
      return (
        message.userId !== room.userId &&
        message.at >= (joinedAt || Date.now())
      );
    });
    if (incoming.length) {
      const chatVisible = mobilePanelTab === "chat" &&
        (isMobilePortrait || mobileSidebarOpen || window.matchMedia("(orientation: landscape)").matches);
      if (!chatVisible)
        setUnreadCount((count) => count + incoming.length);
    }
  }, [messages, room?.id, room?.userId, joinedAt, mobileSidebarOpen, mobilePanelTab, isMobilePortrait]);

  useEffect(() => {
    if (!room?.id || !room?.userId) return;
    let leaveQueued = false;
    const leaveOnPageClose = () => {
      if (leaveQueued) return;
      leaveQueued = true;
      const apiBase = (import.meta.env.VITE_API_BASE_URL || "/api").replace(/\/$/, "");
      const endpoint = `${apiBase}/rooms/${encodeURIComponent(room.id)}/leave?userId=${encodeURIComponent(room.userId)}`;
      const body = new Blob([""], { type: "text/plain" });
      const queued = navigator.sendBeacon?.(endpoint, body) || false;
      if (!queued) {
        fetch(endpoint, { method: "POST", body: "", keepalive: true }).catch(() => {});
      }
    };
    window.addEventListener("pagehide", leaveOnPageClose);
    return () => {
      window.removeEventListener("pagehide", leaveOnPageClose);
    };
  }, [room?.id, room?.userId]);

  const publishPlayback = useCallback(async (overrides) => {
    const activeRoom = roomRef.current;
    const player = playerRef.current;
    if (
      playbackPublishInFlightRef.current ||
      !activeRoom ||
      (activeRoom.userId !== activeRoom.hostId &&
        !(activeRoom.playbackControllers || []).includes(activeRoom.userId)) ||
      videoRemovedRef.current ||
      !playerReadyRef.current ||
      !player
    )
      return;
    const video = player.getVideoData?.() || {};
    if (!video.video_id) return;
    if (requestedVideoIdRef.current && video.video_id !== requestedVideoIdRef.current) return;
    if (video.video_id === requestedVideoIdRef.current) requestedVideoIdRef.current = "";
    const playerState = player.getPlayerState?.();
    const playing =
      overrides?.playing ??
      (playerState === window.YT.PlayerState.PLAYING
        ? true
        : playerState === window.YT.PlayerState.PAUSED ||
            playerState === window.YT.PlayerState.ENDED
          ? false
          : activeRoom.playback?.playing ?? false);
    const state = {
      videoId: video.video_id,
      title: video.title || "YouTube video",
      time: player.getCurrentTime?.() || 0,
      playing,
      updatedBy: activeRoom.userId,
      ...overrides,
    };
    playbackPublishInFlightRef.current = true;
    try {
      await request(`rooms/${activeRoom.id}/playback`, {
        method: "POST",
        body: JSON.stringify({ userId: activeRoom.userId, ...state }),
      });
      const playback = { ...state, updatedBy: activeRoom.userId, updatedAt: Date.now() };
      const latestRoom = roomRef.current;
      if (latestRoom?.id === activeRoom.id) {
        roomRef.current = { ...latestRoom, playback };
        setRoom((current) => current?.id === activeRoom.id ? { ...current, playback } : current);
      }
    } catch (error) {
      notifyRef.current(error.message);
    } finally {
      playbackPublishInFlightRef.current = false;
    }
  }, []);
  const publishRef = useRef(publishPlayback);
  publishRef.current = publishPlayback;

  useEffect(() => {
    let active = true;
    if (!room?.id)
      return () => {
        active = false;
      };
    const initPlayer = () => {
      if (
        !active ||
        !window.YT?.Player ||
        playerRef.current ||
        !playerMountRef.current
      )
        return;
      playerMountRef.current.replaceChildren();
      const playerElement = document.createElement("div");
      playerElement.id = "syncplay-youtube-player";
      playerMountRef.current.appendChild(playerElement);
      playerRef.current = new window.YT.Player(playerElement, {
        width: "100%",
        height: "100%",
        videoId: "",
        playerVars: {
          controls: 1,
          disablekb: 0,
          fs: 1,
          playsinline: 1,
          rel: 0,
          iv_load_policy: 3,
          origin: location.origin,
        },
        events: {
          onReady: () => {
            if (!active) return;
            playerReadyRef.current = true;
            setPlayerReady(true);
          },
          onStateChange: (event) => {
            if (!active) return;
            const currentVideoId = playerRef.current?.getVideoData?.()?.video_id;
            if (
              canControlRef.current &&
              requestedVideoIdRef.current &&
              currentVideoId !== requestedVideoIdRef.current &&
              event.data === window.YT.PlayerState.PLAYING
            )
              requestedVideoIdRef.current = "";
            if (
              !canControlRef.current &&
              currentVideoId &&
              currentVideoId !== roomRef.current?.playback?.videoId
            )
              syncedVideoIdRef.current = "";
            if (
              [window.YT.PlayerState.PLAYING, window.YT.PlayerState.PAUSED, window.YT.PlayerState.ENDED].includes(event.data) &&
              canControlRef.current &&
              (Date.now() >= syncCommandUntilRef.current ||
                (event.data === window.YT.PlayerState.PLAYING) !== syncCommandExpectedPlayingRef.current)
            ) {
              publishRef.current({
                playing: event.data === window.YT.PlayerState.PLAYING,
              });
            } else if (!canControlRef.current) {
              syncGuestPlaybackRef.current?.();
            }
          },
          onError: () => {
            if (active)
              notifyRef.current(
                "This video cannot be embedded. Try another YouTube video.",
              );
          },
        },
      });
    };
    if (window.YT?.Player) initPlayer();
    else {
      const previous = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        previous?.();
        initPlayer();
      };
      if (!document.querySelector("script[data-syncplay-youtube]")) {
        const script = document.createElement("script");
        script.src = "https://www.youtube.com/iframe_api";
        script.dataset.syncplayYoutube = "true";
        document.head.appendChild(script);
      }
    }
    return () => {
      active = false;
      playerRef.current?.destroy?.();
      playerRef.current = null;
      syncedVideoIdRef.current = "";
      playerMountRef.current?.replaceChildren();
      playerReadyRef.current = false;
      setPlayerReady(false);
    };
  }, [room?.id]);

  const state = room?.playback;
  useEffect(() => {
    const player = playerRef.current;
    if (!playerReady || !player || !room?.id || !state) return;
    if (state.videoId && ((canControl && state.updatedBy === room.userId) || (!state.updatedBy && isHost && canControl))) return;
    const syncPlayback = () => {
      if (!state.videoId) {
        if (syncedVideoIdRef.current || player.getPlayerState?.() !== window.YT.PlayerState.UNSTARTED) {
          markSyncCommand(false);
          player.stopVideo();
          syncedVideoIdRef.current = "";
        }
        return;
      }
      const currentVideo = player.getVideoData?.()?.video_id;
      const elapsed = state.playing
        ? Math.max(0, (Date.now() - state.updatedAt) / 1000)
        : 0;
      const targetTime = Math.max(0, state.time + elapsed);
      if (currentVideo !== state.videoId) {
        if (syncedVideoIdRef.current !== state.videoId) {
          syncedVideoIdRef.current = state.videoId;
          const command = state.playing ? "loadVideoById" : "cueVideoById";
          markSyncCommand(state.playing);
          player[command]({ videoId: state.videoId, startSeconds: targetTime });
        }
        return;
      }
      const playerState = player.getPlayerState?.();
      if (
        [window.YT.PlayerState.PLAYING, window.YT.PlayerState.PAUSED, window.YT.PlayerState.CUED].includes(playerState)
      ) {
        const actualTime = player.getCurrentTime?.() || 0;
        if (Math.abs(actualTime - targetTime) > 3) {
          markSyncCommand(state.playing);
          player.seekTo(targetTime, true);
        }
      }
      if (
        state.playing &&
        [
          window.YT.PlayerState.PAUSED,
          window.YT.PlayerState.CUED,
          window.YT.PlayerState.ENDED,
        ].includes(playerState)
      ) {
        markSyncCommand(true);
        player.playVideo();
      }
      if (
        !state.playing &&
        [window.YT.PlayerState.PLAYING, window.YT.PlayerState.BUFFERING].includes(playerState)
      ) {
        markSyncCommand(false);
        player.pauseVideo();
      }
    };
    syncGuestPlaybackRef.current = syncPlayback;
    syncPlayback();
    const timer = setInterval(syncPlayback, 1000);
    return () => {
      clearInterval(timer);
      if (syncGuestPlaybackRef.current === syncPlayback)
        syncGuestPlaybackRef.current = null;
    };
  }, [room?.id, room?.userId, isHost, canControl, playerReady, state?.videoId, state?.playing, state?.time, state?.updatedAt, state?.updatedBy]);

  useEffect(() => {
    const timer = setInterval(() => {
      const player = playerRef.current;
      if (!playerReadyRef.current || !player) return;
      const activeRoom = roomRef.current;
      const controlsCurrentVideo = activeRoom &&
        (activeRoom.userId === activeRoom.hostId ||
          (activeRoom.playbackControllers || []).includes(activeRoom.userId));
      const ownsPlaybackUpdate = activeRoom?.playback?.updatedBy === activeRoom?.userId ||
        (!activeRoom?.playback?.updatedBy && activeRoom?.userId === activeRoom?.hostId);
      if (canControlRef.current && controlsCurrentVideo && ownsPlaybackUpdate && player.getVideoData?.()?.video_id)
        publishRef.current();
    }, 2500);
    return () => clearInterval(timer);
  }, []);

  const createRoom = async () => {
    try {
      const data = await enter("create", {});
      setRoom({ ...data.room, userId: data.userId });
      notify(`Room created: ${data.room.id}`);
    } catch (error) {
      notify(error.message);
    }
  };
  const joinRoom = async (roomCode = code) => {
    try {
      const data = await enter("join", {
        roomId: roomCode.trim().toUpperCase(),
      });
      setRoom({ ...data.room, userId: data.userId });
      setJoinOpen(false);
    } catch (error) {
      notify(error.message);
    }
  };
  useEffect(() => {
    const requestedRoom = new URLSearchParams(location.search).get("room");
    if (!requestedRoom) return;
    setCode(requestedRoom);
    if (name.trim()) joinRoom(requestedRoom);
    else {
      setJoinOpen(true);
      notify("Enter your name before joining this room.");
    }
  }, []);

  const playVideo = async (video) => {
    const videoId = video.videoId;
    if (!canControl || !playerReady)
      return notify("Ask the host for playback access.");
    try {
      videoRemovedRef.current = false;
      requestedVideoIdRef.current = videoId;
      playerRef.current.loadVideoById(videoId);
      await savePlayback({
        videoId,
        title: video.title || "YouTube video",
        time: 0,
        playing: true,
      });
    } catch (error) {
      notify(error.message);
    }
  };
  const removeVideo = async () => {
    if (!(canControl || isHost) || !room) return false;
    videoRemovedRef.current = true;
    requestedVideoIdRef.current = "";
    playerRef.current?.stopVideo?.();
    setRoom((current) => current?.id === room.id
      ? {
          ...current,
          playback: {
            videoId: null,
            title: "Nothing playing yet",
            time: 0,
            playing: false,
            updatedAt: Date.now(),
          },
        }
      : current);
    try {
      await savePlayback({ videoId: null, title: 'Nothing playing yet', time: 0, playing: false });
      return true;
    } catch (error) {
      notify(error.message);
      return false;
    }
  };
  const chatSubmit = async (event) => {
    event.preventDefault();
    if (!room) return notify("Join a room to chat.");
    if (!chat.trim() || chatSending) return;
    setChatSending(true);
    try {
      await send(chat.trim());
      setChat("");
    } catch (error) {
      notify(error.message);
    } finally {
      setChatSending(false);
    }
  };
  const copyInvite = async () => {
    if (!room) return notify("Create or join a room first.");
    try {
      await navigator.clipboard.writeText(
        `${location.origin}/?room=${room.id}`,
      );
      notify("Invite link copied!");
    } catch {
      notify(`Room code: ${room.id}`);
    }
  };
  const copyRoomCode = async () => {
    if (!room) return;
    try {
      await navigator.clipboard.writeText(room.id);
      notify("Room code copied!");
    } catch {
      notify(`Room code: ${room.id}`);
    }
  };
  const togglePlaybackAccess = async (targetUserId, allowed) => {
    if (!isHost || !room) return;
    try {
      const result = await request(`rooms/${room.id}/controllers`, {
        method: "POST",
        body: JSON.stringify({ userId: room.userId, targetUserId, allowed }),
      });
      setRoom((current) => current?.id === room.id
        ? { ...current, playbackControllers: result.playbackControllers || [] }
        : current);
      notify(allowed ? "Playback access granted." : "Playback access revoked.");
    } catch (error) {
      notify(error.message);
    }
  };
  const leaveRoom = async () => {
    try {
      if (isHost && state?.videoId && !(await removeVideo())) return;
      await leave();
    } catch (error) {
      notify(error.message);
    }
  };
  const selectRoomTab = (tab) => {
    setMobilePanelTab(tab);
    setMobileSidebarOpen(false);
    if (tab === "chat") setUnreadCount(0);
  };
  return (
    <>
      <Header online={online} name={name} roomActive={!!room} />
      <main className={room ? `room-main${!isMobilePortrait && mobileSidebarOpen && mobilePanelTab === "chat" ? " mobile-chat-active" : ""}` : ""}>
        <div className="heading-row">
          <div>
            <div className="eyebrow">Your shared listening space</div>
            <h1>Good music. Better together.</h1>
            <p>Listen along with your people, wherever the moment takes you.</p>
          </div>
          <div className="room-tools">
            <button
              className="btn"
              onClick={createRoom}
              disabled={!name.trim()}
            >
              ＋ Create room
            </button>
            <button
              className="btn primary"
              onClick={() => setJoinOpen((value) => !value)}
            >
              Join a room
            </button>
          </div>
        </div>
        <div className="name-row">
          <input
            className="name-input"
            value={name}
            maxLength="24"
            required
            aria-label="Your required display name"
            onChange={(event) => {
              setName(event.target.value);
              localStorage.setItem("syncplay-name", event.target.value);
            }}
            placeholder="Your display name (required)"
          />
          <span className="subtle">
            A name is required to create or join a room
          </span>
        </div>
        {!room && joinOpen && (
          <div className="join-panel home-join-panel">
            <input
              value={code}
              onChange={(event) => setCode(event.target.value.toUpperCase())}
              placeholder="Enter room code"
              maxLength="12"
              aria-label="Room code"
            />
            <button className="btn primary" onClick={() => joinRoom()} disabled={!name.trim()}>
              Join room
            </button>
          </div>
        )}
        {room && <section className="layout">
          <div className="card player-card">
            {room && (
              <div className={`player-sharing-actions${(canControl || isHost) && state?.videoId ? " has-stop-sharing" : ""}`}>
                <button className="mobile-room-action invite" onClick={copyInvite}>Invite</button>
                {(canControl || isHost) && state?.videoId && <button className="remove-video-btn" onClick={removeVideo}>Stop sharing</button>}
                <button className="mobile-room-action leave" onClick={leaveRoom}>Leave</button>
              </div>
            )}
            <div className="video-wrap">
              <div className="yt-mount" ref={playerMountRef} />
              {!state?.videoId && (
                <div className="empty-player">
                  <div className="play-orb">▶</div>
                  <h2>Your next shared soundtrack starts here</h2>
                  <p>
                    Create a room, invite a friend, then add a YouTube video.
                  </p>
                </div>
              )}
            </div>
            {!isMobilePortrait && <div className={`landscape-search-panel${mobilePanelTab === "search" ? " mobile-panel-active" : ""}`}>
              <VideoSearch
                canControl={canControl && playerReady}
                isHost={isHost}
                currentVideoId={state?.videoId}
                currentVideoTitle={state?.title}
                roomId={room.id}
                userId={room.userId}
                onPlay={playVideo}
              />
            </div>}
            <div className="now-playing">
              <div className="track-meta">
                <div className="track-title">
                  {state?.title || "Nothing playing yet"}
                </div>
                <div className="track-sub">
                  {room
                    ? !room.hostId
                      ? "The host left · playback stopped"
                      : `Connected to room ${room.id}${isHost ? activeControllerId ? " · Playback control delegated" : " · You are the host" : canControl ? " · Playback control granted" : " · Watching the host"}`
                    : "Create or join a room to start"}
                </div>
              </div>
              <div className="track-actions">
              <span className="playing-tag">
                {room
                  ? !room.hostId
                    ? "Host left"
                    : "Room connected"
                  : "Not in a room"}
              </span>
              </div>
            </div>
            {room && (
              <div className="mobile-room-bar">
                <button
                  onClick={() => {
                    setMobilePanelTab("search");
                    setMobileSidebarOpen(false);
                  }}
                  aria-pressed={mobilePanelTab === "search"}
                >
                  <span aria-hidden="true">⌕</span><span>Search</span>
                </button>
                <button
                  onClick={() => {
                    setMobilePanelTab("people");
                    setMobileSidebarOpen(true);
                  }}
                  aria-pressed={mobilePanelTab === "people"}
                >
                  ☷ <span>Listeners · {room.participants?.length || 0}</span>
                </button>
                <button
                  onClick={() => {
                    setMobilePanelTab("chat");
                    setMobileSidebarOpen(true);
                    setUnreadCount(0);
                  }}
                  aria-pressed={mobilePanelTab === "chat"}
                >
                  ▤ <span>Chat</span>
                  {unreadCount > 0 && <i>{unreadCount}</i>}
                </button>
              </div>
            )}
          </div>
          {mobileSidebarOpen && (
            <button
              className={`mobile-side-backdrop${mobilePanelTab === "chat" ? " chat-backdrop" : ""}`}
              onClick={() => setMobileSidebarOpen(false)}
              aria-label="Close room panel"
            />
          )}
          <aside className={`side${mobileSidebarOpen ? " mobile-open" : ""}${mobilePanelTab === "chat" ? " mobile-chat-open" : ""}`}>
            <div className="landscape-feature-tabs" aria-label="Room features">
              <button type="button" aria-label="Search videos" aria-pressed={mobilePanelTab === "search"} onClick={() => selectRoomTab("search")}><svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="10.8" cy="10.8" r="6.3"/><path d="m16 16 4.3 4.3"/></svg></button>
              <button type="button" aria-label="Listeners" aria-pressed={mobilePanelTab === "people"} onClick={() => selectRoomTab("people")}><svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.2"/><path d="M3.5 19v-1.4a5.5 5.5 0 0 1 11 0V19M16 5.5a3.1 3.1 0 0 1 0 6M17 14a4.5 4.5 0 0 1 3.5 4.4V19"/></svg></button>
              <button type="button" aria-label={unreadCount ? `Room chat, ${unreadCount} unread messages` : "Room chat"} aria-pressed={mobilePanelTab === "chat"} onClick={() => selectRoomTab("chat")}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 5.5h16v11H9l-5 3v-14Z"/><path d="M8 9h8M8 13h5"/></svg>{unreadCount > 0 && <i className="landscape-unread-badge">{unreadCount > 99 ? "99+" : unreadCount}</i>}</button>
              <button type="button" className="landscape-room-code" onClick={copyRoomCode} aria-label="Copy room code">{room?.id}</button>
              <button type="button" className="landscape-room-action" onClick={copyInvite} aria-label="Copy room invite">Invite</button>
              {(canControl || isHost) && state?.videoId && <button type="button" className="landscape-room-action stop-sharing" onClick={removeVideo} aria-label="Stop sharing">Stop</button>}
              <button type="button" className="landscape-room-action leave" onClick={leaveRoom}>Leave</button>
            </div>
            {isMobilePortrait && (
              <div className="portrait-shared-content">
                {mobilePanelTab === "search" && <VideoSearch
                  canControl={canControl && playerReady}
                  isHost={isHost}
                  currentVideoId={state?.videoId}
                  currentVideoTitle={state?.title}
                  roomId={room.id}
                  userId={room.userId}
                  onPlay={playVideo}
                />}
                {mobilePanelTab === "people" && <RoomPanel
                  room={room?.id}
                  hostLeft={!!room && !room.hostId}
                  people={room?.participants || []}
                  isHost={isHost}
                  playbackControllers={room?.playbackControllers || []}
                  onTogglePlaybackAccess={togglePlaybackAccess}
                  onCopy={copyInvite}
                  onLeave={leaveRoom}
                  joinOpen={joinOpen}
                  setJoinOpen={setJoinOpen}
                  code={code}
                  setCode={setCode}
                  onJoin={() => joinRoom()}
                  canJoin={!!name.trim()}
                />}
                {mobilePanelTab === "chat" && <ChatPanel
                  messages={messages}
                  value={chat}
                  setValue={setChat}
                  onSend={chatSubmit}
                  currentName={name.trim()}
                  currentUserId={room?.userId}
                  canSend={!!room}
                  sending={chatSending}
                  unreadCount={unreadCount}
                />}
              </div>
            )}
            <div className="mobile-side-heading">
              <strong>
                {mobilePanelTab === "people" ? "Listeners" : "Room chat"}
              </strong>
              <button
                onClick={() => setMobileSidebarOpen(false)}
                aria-label="Close room panel"
              >
                ×
              </button>
            </div>
            {!isMobilePortrait && <RoomPanel
              room={room?.id}
              hostLeft={!!room && !room.hostId}
              people={room?.participants || []}
              isHost={isHost}
              playbackControllers={room?.playbackControllers || []}
              onTogglePlaybackAccess={togglePlaybackAccess}
              onCopy={copyInvite}
              onLeave={leaveRoom}
              joinOpen={joinOpen}
              setJoinOpen={setJoinOpen}
              code={code}
              setCode={setCode}
              onJoin={() => joinRoom()}
              canJoin={!!name.trim()}
              mobileVisible={mobilePanelTab === "people"}
            />}
            {!isMobilePortrait && <ChatPanel
              messages={messages}
              value={chat}
              setValue={setChat}
              onSend={chatSubmit}
              currentName={name.trim()}
              currentUserId={room?.userId}
              canSend={!!room}
              sending={chatSending}
              unreadCount={unreadCount}
              mobileVisible={mobilePanelTab === "chat"}
            />}
          </aside>
        </section>}
        <p className="hint">
          Real-time rooms powered by shared storage · YouTube playback remains
          subject to YouTube's embed and autoplay restrictions.
        </p>
      </main>
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </>
  );
}
