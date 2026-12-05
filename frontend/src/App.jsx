import React, { useCallback, useEffect, useRef, useState } from "react";
import Header from "./components/Header.jsx";
import ChatPanel from "./components/ChatPanel.jsx";
import { RoomPanel } from "./components/RoomPanel.jsx";
import VideoSearch from "./components/VideoSearch.jsx";
import { request } from "./lib/api.js";
import { planPlaybackSync, PLAYER_STATE } from "./lib/playbackSync.js";
import { getPlaybackClientId, nextPlaybackClientSequence } from "./lib/playbackClient.js";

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
  const refreshInFlight = useRef(false);
  const serverClockOffset = useRef(0);
  const roomRef = useRef(room);
  roomRef.current = room;

  const refresh = useCallback(async () => {
    if (document.hidden) return;
    if (refreshInFlight.current) return;
    try {
      if (!roomRef.current) {
        setOnline(true);
        return;
      }
      refreshInFlight.current = true;
      const activeRoom = roomRef.current;
      const requestId = ++refreshSequence.current;
      const requestStartedAt = Date.now();
      const uid = localStorage.getItem(`syncplay-user-${activeRoom.id}`) || "";
      const data = await request(`rooms/${activeRoom.id}/state?userId=${uid}`);
      const receivedAt = Date.now();
      if (
        requestId !== refreshSequence.current ||
        roomRef.current?.id !== activeRoom.id
      )
        return;
      setOnline(true);
      if (Number.isFinite(data.serverNow))
        serverClockOffset.current = data.serverNow - (requestStartedAt + receivedAt) / 2;
      setRoom((current) => {
        if (current?.id !== activeRoom.id) return current;
        const currentRevision = current.playback?.revision || 0;
        const incomingRevision = data.room.playback?.revision || 0;
        return {
          ...data.room,
          userId: uid,
          playback: incomingRevision < currentRevision ? current.playback : data.room.playback,
        };
      });
    } catch {
      setOnline(false);
    } finally {
      refreshInFlight.current = false;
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
    const timer = setInterval(refresh, room?.playback?.videoId ? 1000 : 5000);
    const refreshWhenVisible = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [refresh, !!room?.playback?.videoId]);
  useEffect(() => {
    if (!room?.id || !room?.userId) return undefined;
    let active = true;
    let heartbeatInFlight = false;
    const heartbeat = async () => {
      if (heartbeatInFlight) return;
      heartbeatInFlight = true;
      try {
        await request(`rooms/${room.id}/heartbeat`, {
          method: "POST",
          body: JSON.stringify({ userId: room.userId }),
        });
      } catch (error) {
        if (active && error.status === 403) setOnline(false);
      } finally {
        heartbeatInFlight = false;
      }
    };
    heartbeat();
    const timer = setInterval(heartbeat, 15000);
    const heartbeatWhenVisible = () => {
      if (!document.hidden) heartbeat();
    };
    document.addEventListener("visibilitychange", heartbeatWhenVisible);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", heartbeatWhenVisible);
    };
  }, [room?.id, room?.userId]);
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
    if (Number.isFinite(data.serverNow)) serverClockOffset.current = data.serverNow - Date.now();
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
    const activeRoom = roomRef.current;
    if (!activeRoom) throw new Error("Join a room before controlling playback.");
    const actorStorageKey = `syncplay-playback-actor-${activeRoom.id}`;
    let clientId = getPlaybackClientId(sessionStorage, actorStorageKey);
    const currentPlayback = activeRoom.playback || {};
    const submit = () => {
      const sequenceKey = `syncplay-playback-sequence-${activeRoom.id}-${clientId}`;
      const clientSequence = nextPlaybackClientSequence(sessionStorage, sequenceKey);
      return request(`rooms/${activeRoom.id}/playback`, {
        method: "POST",
        body: JSON.stringify({
          userId: activeRoom.userId,
          baseRevision: currentPlayback.revision || 0,
          baseSessionVersion: currentPlayback.sessionVersion || 0,
          sessionId: currentPlayback.sessionId || "",
          ...patch,
          clientId,
          clientSequence,
        }),
      });
    };
    try {
      return await submit();
    } catch (error) {
      if (error.data?.error !== "Invalid playback client identity.") throw error;
      clientId = getPlaybackClientId({
        getItem: () => null,
        setItem: (_key, value) => sessionStorage.setItem(actorStorageKey, value),
      }, actorStorageKey);
      return submit();
    }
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
    serverClockOffset,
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
    serverClockOffset,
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
  const playerMountRef = useRef(null);
  const playerReadyRef = useRef(false);
  const lastAppliedSessionRef = useRef(null);
  const sessionObservedPlayingRef = useRef(null);
  const lastLoadCommandRef = useRef(null);
  const lastTransportCommandRef = useRef(null);
  const pendingSelectionRef = useRef(null);
  const pendingLocalActionRef = useRef(null);
  const suppressPlayerEventRef = useRef(null);
  const lastAutoplayNoticeAtRef = useRef(0);
  const lastDriftCorrectionAtRef = useRef(0);
  const playerSampleRef = useRef(null);
  const playbackActionRef = useRef(null);
  const syncPlaybackRef = useRef(null);
  const roomRef = useRef(room);
  roomRef.current = room;
  const isHost = !!room && !!room.userId && room.userId === room.hostId;
  const activeControllerId = room?.playbackControllers?.[0] || "";
  const canControl = isHost || (!!activeControllerId && room?.userId === activeControllerId);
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

  const state = room?.playback;
  const applyPlaybackResponse = (response, roomId = roomRef.current?.id) => {
    const playback = response?.playback;
    if (!playback || !roomId) return;
    const latest = roomRef.current;
    if (latest?.id !== roomId || playback.revision < (latest.playback?.revision || 0)) return;
    const updated = { ...latest, playback };
    roomRef.current = updated;
    if (pendingLocalActionRef.current && playback.revision > pendingLocalActionRef.current.baseRevision)
      pendingLocalActionRef.current = null;
    setRoom((current) => current?.id === roomId && playback.revision >= (current.playback?.revision || 0)
      ? { ...current, playback }
      : current);
  };
  const sendPlaybackAction = async (action, patch) => {
    const activeRoom = roomRef.current;
    if (!activeRoom || !canControlRef.current) return;
    const current = activeRoom.playback || {};
    pendingLocalActionRef.current = {
      baseRevision: current.revision || 0,
      sessionId: patch.sessionId || current.sessionId,
      startedAt: Date.now(),
    };
    const createsSession = action === "select" || action === "stop";
    const sessionId = createsSession
      ? patch.sessionId || globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`
      : current.sessionId;
    const payload = {
      ...patch,
      action,
      sessionId,
      baseRevision: current.revision || 0,
      baseSessionVersion: current.sessionVersion || 0,
    };
    try {
      const response = await savePlayback(payload);
      applyPlaybackResponse(response, activeRoom.id);
      return response.playback;
    } catch (error) {
      if (error.data?.playback)
        applyPlaybackResponse({ playback: error.data.playback, serverNow: error.data.serverNow }, activeRoom.id);
      if (error.status && error.status < 500) pendingLocalActionRef.current = null;
      console.warn("[SyncPlay] Playback command failed", {
        roomId: activeRoom.id,
        action,
        message: error.message,
        status: error.status,
      });
      notifyRef.current(error.message);
      return null;
    }
  };
  playbackActionRef.current = sendPlaybackAction;

  useEffect(() => {
    let active = true;
    let previousReadyCallback = null;
    let readyCallback = null;
    if (!room?.id) return undefined;
    const initPlayer = () => {
      if (!active || !window.YT?.Player || playerRef.current || !playerMountRef.current) return;
      playerMountRef.current.replaceChildren();
      const playerElement = document.createElement("div");
      playerElement.id = "syncplay-youtube-player";
      playerMountRef.current.appendChild(playerElement);
      const player = new window.YT.Player(playerElement, {
        width: "100%",
        height: "100%",
        videoId: "",
        playerVars: { controls: 1, disablekb: 0, fs: 1, playsinline: 1, rel: 0, iv_load_policy: 3, origin: location.origin },
        events: {
          onReady: () => {
            if (!active) return;
            playerReadyRef.current = true;
            setPlayerReady(true);
          },
          onStateChange: (event) => {
            if (!active) return;
            const activeRoom = roomRef.current;
            const authoritative = activeRoom?.playback;
            const actualVideoId = player.getVideoData?.()?.video_id || "";
            if (!authoritative?.videoId || actualVideoId !== authoritative.videoId ||
                (authoritative.sessionId && lastAppliedSessionRef.current !== authoritative.sessionId)) return;
            if (![PLAYER_STATE.PLAYING, PLAYER_STATE.PAUSED, PLAYER_STATE.ENDED].includes(event.data)) return;
            if (player.getPlayerState?.() !== event.data) return;
            const playing = event.data === PLAYER_STATE.PLAYING;
            if (playing) sessionObservedPlayingRef.current = authoritative.sessionId;
            if (!playing && authoritative.playing && sessionObservedPlayingRef.current !== authoritative.sessionId)
              return;
            const suppressed = suppressPlayerEventRef.current;
            if (suppressed && suppressed.sessionId === authoritative.sessionId && Date.now() < suppressed.until) {
              if (suppressed.playing === playing) suppressPlayerEventRef.current = null;
              return;
            }
            if (!canControlRef.current) return;
            if (event.data === PLAYER_STATE.ENDED) {
              playbackActionRef.current?.("ended", {
                videoId: authoritative.videoId,
                sessionId: authoritative.sessionId,
                time: player.getDuration?.() || player.getCurrentTime?.() || 0,
                playing: false,
                playbackRate: Number(player.getPlaybackRate?.()) || 1,
              });
              return;
            }
            playbackActionRef.current?.(playing ? "play" : "pause", {
              videoId: authoritative.videoId,
              sessionId: authoritative.sessionId,
              time: player.getCurrentTime?.() || 0,
              playing,
              playbackRate: Number(player.getPlaybackRate?.()) || 1,
            });
          },
          onPlaybackRateChange: (event) => {
            if (!active || !canControlRef.current) return;
            const activeRoom = roomRef.current;
            const authoritative = activeRoom?.playback;
            const actualVideoId = player.getVideoData?.()?.video_id || "";
            if (!authoritative?.videoId || actualVideoId !== authoritative.videoId ||
                (authoritative.sessionId && lastAppliedSessionRef.current !== authoritative.sessionId)) return;
            if (Math.abs((Number(player.getPlaybackRate?.()) || 1) - (Number(event.data) || 1)) > 0.01) return;
            if (Math.abs((Number(event.data) || 1) - (Number(authoritative.playbackRate) || 1)) < 0.01) return;
            playbackActionRef.current?.("rate", {
              videoId: authoritative.videoId,
              sessionId: authoritative.sessionId,
              time: player.getCurrentTime?.() || 0,
              playing: player.getPlayerState?.() === PLAYER_STATE.PLAYING,
              playbackRate: Number(event.data) || 1,
            });
          },
          onAutoplayBlocked: () => {
            if (active && Date.now() - lastAutoplayNoticeAtRef.current > 15000) {
              lastAutoplayNoticeAtRef.current = Date.now();
              notifyRef.current("Your browser blocked automatic playback. Press Play in the video player to join the room playback.");
            }
          },
          onError: (event) => {
            if (!active) return;
            console.warn("[SyncPlay] YouTube player error", {
              roomId: roomRef.current?.id,
              videoId: roomRef.current?.playback?.videoId,
              code: event.data,
            });
            notifyRef.current("This video could not be played here. Try another YouTube video or allow playback in your browser.");
          },
        },
      });
      playerRef.current = player;
    };
    if (window.YT?.Player) initPlayer();
    else {
      previousReadyCallback = window.onYouTubeIframeAPIReady;
      readyCallback = () => {
        previousReadyCallback?.();
        initPlayer();
      };
      window.onYouTubeIframeAPIReady = readyCallback;
      if (!document.querySelector("script[data-syncplay-youtube]")) {
        const script = document.createElement("script");
        script.src = "https://www.youtube.com/iframe_api";
        script.dataset.syncplayYoutube = "true";
        document.head.appendChild(script);
      }
    }
    return () => {
      active = false;
      if (readyCallback && window.onYouTubeIframeAPIReady === readyCallback)
        window.onYouTubeIframeAPIReady = previousReadyCallback || null;
      playerRef.current?.destroy?.();
      playerRef.current = null;
      playerMountRef.current?.replaceChildren();
      lastAppliedSessionRef.current = null;
      sessionObservedPlayingRef.current = null;
      lastLoadCommandRef.current = null;
      lastTransportCommandRef.current = null;
      pendingSelectionRef.current = null;
      playerSampleRef.current = null;
      playerReadyRef.current = false;
      setPlayerReady(false);
    };
  }, [room?.id]);

  useEffect(() => {
    if (!playerReady || !room?.id) return undefined;
    const synchronize = () => {
      const player = playerRef.current;
      const activeRoom = roomRef.current;
      const playback = activeRoom?.playback;
      if (!player || !activeRoom || activeRoom.id !== room.id || !playback) return;
      const pendingAction = pendingLocalActionRef.current;
      if (pendingAction) {
        if (playback.revision === pendingAction.baseRevision && Date.now() - pendingAction.startedAt < 5000)
          return;
        pendingLocalActionRef.current = null;
      }
      const pendingSelection = pendingSelectionRef.current;
      if (pendingSelection) {
        if (playback.sessionId === pendingSelection.sessionId) {
          pendingSelectionRef.current = null;
        } else if (playback.revision === pendingSelection.baseRevision && Date.now() - pendingSelection.startedAt < 12_000) {
          return;
        } else {
          pendingSelectionRef.current = null;
        }
      }
      const playerState = player.getPlayerState?.() ?? PLAYER_STATE.UNSTARTED;
      const actualVideoId = player.getVideoData?.()?.video_id || "";
      if (playback.playing && actualVideoId === playback.videoId &&
          (!playback.sessionId || lastAppliedSessionRef.current === playback.sessionId) &&
          playerState === PLAYER_STATE.PLAYING)
        sessionObservedPlayingRef.current = playback.sessionId;
      const local = {
        videoId: actualVideoId,
        sessionId: lastAppliedSessionRef.current,
        playerState,
        currentTime: player.getCurrentTime?.() || 0,
        playbackRate: Number(player.getPlaybackRate?.()) || 1,
      };
      if (local.videoId === playback.videoId && local.sessionId === playback.sessionId)
        lastLoadCommandRef.current = null;
      const commands = planPlaybackSync({
        playback,
        local,
        serverNow: Date.now() + serverClockOffset.current,
        lastDriftCorrectionAt: lastDriftCorrectionAtRef.current,
      });
      for (const command of commands) {
        if (command.type === "stop") {
          const lastCommand = lastTransportCommandRef.current;
          if (lastCommand?.type === "stop" && Date.now() - lastCommand.at < 1800) continue;
          lastTransportCommandRef.current = { type: "stop", sessionId: playback.sessionId, at: Date.now() };
          lastAppliedSessionRef.current = null;
          sessionObservedPlayingRef.current = null;
          pendingSelectionRef.current = null;
          suppressPlayerEventRef.current = { sessionId: playback.sessionId, playing: false, until: Date.now() + 2000 };
          player.stopVideo?.();
        } else if (command.type === "load" || command.type === "cue") {
          const lastLoad = lastLoadCommandRef.current;
          if (lastLoad?.sessionId === command.sessionId && Date.now() - lastLoad.at < 8000) continue;
          lastLoadCommandRef.current = { sessionId: command.sessionId, at: Date.now() };
          lastAppliedSessionRef.current = command.sessionId;
          if (lastAppliedSessionRef.current !== sessionObservedPlayingRef.current)
            sessionObservedPlayingRef.current = null;
          suppressPlayerEventRef.current = { sessionId: command.sessionId, playing: playback.playing, until: Date.now() + 2000 };
          const method = command.type === "load" ? "loadVideoById" : "cueVideoById";
          player[method]?.({ videoId: command.videoId, startSeconds: command.startSeconds });
          if (command.playbackRate !== 1) {
            window.setTimeout(() => {
              if (roomRef.current?.playback?.sessionId === command.sessionId)
                player.setPlaybackRate?.(command.playbackRate);
            }, 500);
          }
        } else if (command.type === "play") {
          const lastCommand = lastTransportCommandRef.current;
          if (lastCommand?.type === "play" && lastCommand.sessionId === playback.sessionId && Date.now() - lastCommand.at < 8000) continue;
          lastTransportCommandRef.current = { type: "play", sessionId: playback.sessionId, at: Date.now() };
          suppressPlayerEventRef.current = { sessionId: playback.sessionId, playing: true, until: Date.now() + 2000 };
          player.playVideo?.();
        } else if (command.type === "pause") {
          const lastCommand = lastTransportCommandRef.current;
          if (lastCommand?.type === "pause" && lastCommand.sessionId === playback.sessionId && Date.now() - lastCommand.at < 1800) continue;
          lastTransportCommandRef.current = { type: "pause", sessionId: playback.sessionId, at: Date.now() };
          suppressPlayerEventRef.current = { sessionId: playback.sessionId, playing: false, until: Date.now() + 2000 };
          player.pauseVideo?.();
        } else if (command.type === "seek") {
          lastDriftCorrectionAtRef.current = Date.now();
          playerSampleRef.current = null;
          player.seekTo?.(command.seconds, true);
        } else if (command.type === "rate") {
          const supportedRates = player.getAvailablePlaybackRates?.() || [1];
          if (supportedRates.some((rate) => Math.abs(rate - command.playbackRate) < 0.01))
            player.setPlaybackRate?.(command.playbackRate);
        }
      }
    };
    syncPlaybackRef.current = synchronize;
    synchronize();
    const timer = setInterval(synchronize, 750);
    return () => {
      clearInterval(timer);
      if (syncPlaybackRef.current === synchronize) syncPlaybackRef.current = null;
    };
  }, [playerReady, room?.id]);

  useEffect(() => {
    if (!playerReady || !room?.id) return undefined;
    const timer = setInterval(() => {
      const player = playerRef.current;
      const activeRoom = roomRef.current;
      const playback = activeRoom?.playback;
      if (!player || !playback?.videoId || !canControlRef.current ||
          player.getVideoData?.()?.video_id !== playback.videoId ||
          (playback.sessionId && lastAppliedSessionRef.current !== playback.sessionId)) {
        playerSampleRef.current = null;
        return;
      }
      const now = Date.now();
      const playerState = player.getPlayerState?.();
      if (![PLAYER_STATE.PLAYING, PLAYER_STATE.PAUSED].includes(playerState)) {
        playerSampleRef.current = null;
        return;
      }
      const currentTime = Number(player.getCurrentTime?.()) || 0;
      const playbackRate = Number(player.getPlaybackRate?.()) || 1;
      const sample = playerSampleRef.current;
      if (sample && sample.sessionId === playback.sessionId &&
          sample.playerState === playerState && now - sample.at < 2000 &&
          now - lastDriftCorrectionAtRef.current > 1200) {
        const expectedAdvance = (now - sample.at) / 1000 * sample.playbackRate;
        const actualAdvance = currentTime - sample.time;
        if (Math.abs(actualAdvance - expectedAdvance) > 1.25) {
          lastDriftCorrectionAtRef.current = now;
          playbackActionRef.current?.("seek", {
            videoId: playback.videoId,
            sessionId: playback.sessionId,
            time: currentTime,
            playing: playerState === PLAYER_STATE.PLAYING,
            playbackRate,
          });
        }
      }
      playerSampleRef.current = { sessionId: playback.sessionId, playerState, time: currentTime, playbackRate, at: now };
    }, 500);
    return () => clearInterval(timer);
  }, [playerReady, room?.id]);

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
    if (!canControl)
      return notify("Ask the host for playback access.");
    if (!playerReady)
      return notify("The video player is still connecting. Try again in a moment.");
    const currentPlayback = roomRef.current?.playback || {};
    const sessionId = globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    pendingSelectionRef.current = {
      sessionId,
      baseRevision: currentPlayback.revision || 0,
      startedAt: Date.now(),
    };
    // Invoke the player inside the click gesture to preserve browser autoplay permission.
    lastAppliedSessionRef.current = sessionId;
    sessionObservedPlayingRef.current = null;
    lastTransportCommandRef.current = null;
    suppressPlayerEventRef.current = { sessionId, playing: true, until: Date.now() + 2000 };
    playerRef.current?.loadVideoById?.({ videoId, startSeconds: 0 });
    const result = await sendPlaybackAction("select", {
      videoId,
      title: video.title || "YouTube video",
      time: 0,
      playing: true,
      playbackRate: 1,
      sessionId,
    });
    pendingSelectionRef.current = null;
    if (!result) syncPlaybackRef.current?.();
  };
  const removeVideo = async () => {
    if (!canControl || !room || !state?.videoId) return false;
    const result = await sendPlaybackAction("stop", {
      videoId: null,
      title: "Nothing playing yet",
      time: 0,
      playing: false,
      playbackRate: 1,
    });
    return !!result;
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
              <div className={`player-sharing-actions${canControl && state?.videoId ? " has-stop-sharing" : ""}`}>
                <button className="mobile-room-action invite" onClick={copyInvite}>Invite</button>
                {canControl && state?.videoId && <button className="remove-video-btn" onClick={removeVideo}>Stop sharing</button>}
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
                canControl={canControl}
                playerReady={playerReady}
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
              {canControl && state?.videoId && <button type="button" className="landscape-room-action stop-sharing" onClick={removeVideo} aria-label="Stop sharing">Stop</button>}
              <button type="button" className="landscape-room-action leave" onClick={leaveRoom}>Leave</button>
            </div>
            {isMobilePortrait && (
              <div className="portrait-shared-content">
                {mobilePanelTab === "search" && <VideoSearch
                  canControl={canControl}
                  playerReady={playerReady}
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
