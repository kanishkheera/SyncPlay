import React, { useCallback, useEffect, useRef, useState } from "react";
import Header from "./components/Header.jsx";
import ChatPanel from "./components/ChatPanel.jsx";
import { RoomPanel } from "./components/RoomPanel.jsx";
import VideoSearch from "./components/VideoSearch.jsx";
import { request } from "./lib/api.js";
import { isSeekDiscontinuity, observePlaybackDrift, planPlaybackSync, playbackPositionAt, PLAYER_STATE, shouldSuppressLoadCommand } from "./lib/playbackSync.js";
import { getPlaybackClientId, nextPlaybackClientSequence } from "./lib/playbackClient.js";
import { clearSearchHistory } from "./lib/searchHistory.js";
import { updateServerClockEstimate } from "./lib/serverClock.js";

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
  const enterInFlight = useRef(false);
  const cursor = useRef("");
  const refreshSequence = useRef(0);
  const refreshInFlight = useRef(false);
  const serverClockOffset = useRef(0);
  const serverClockSamples = useRef([]);
  const roomRef = useRef(room);
  roomRef.current = room;
  const discardInvalidRoomSession = (roomId) => {
    if (roomRef.current?.id !== roomId) return;
    localStorage.removeItem(`syncplay-user-${roomId}`);
    localStorage.removeItem(`syncplay-session-${roomId}`);
    roomRef.current = null;
    setRoom(null);
    setMessages([]);
    setJoinedAt(null);
    cursor.current = "";
    history.replaceState({}, "", location.pathname);
  };

  const refresh = useCallback(async () => {
    if (document.hidden) return;
    if (roomRef.current?.status === "ended") return;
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
      const sessionToken = localStorage.getItem(`syncplay-session-${activeRoom.id}`) || "";
      const data = await request(`rooms/${activeRoom.id}/state?userId=${encodeURIComponent(uid)}`, {
        headers: { "x-syncplay-session": sessionToken },
      });
      const receivedAt = Date.now();
      if (
        requestId !== refreshSequence.current ||
        roomRef.current?.id !== activeRoom.id ||
        roomRef.current?.status === "ended"
      )
        return;
      setOnline(true);
      if (data.room.status === "ended") {
        roomRef.current = { ...data.room, status: "ended", userId: uid };
        setRoom(roomRef.current);
        return;
      }
      if (Number.isFinite(data.serverNow)) {
        const estimate = updateServerClockEstimate(serverClockSamples.current, {
          startedAt: requestStartedAt,
          receivedAt,
          serverNow: data.serverNow,
        });
        serverClockSamples.current = estimate.samples;
        serverClockOffset.current = estimate.offset;
      }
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
    } catch (error) {
      setOnline(false);
      if (error.data?.kicked && typeof window !== "undefined") window.dispatchEvent(new Event("syncplay:kicked"));
      if ([403, 404, 410].includes(error.status)) discardInvalidRoomSession(roomRef.current?.id);
    } finally {
      refreshInFlight.current = false;
    }
  }, []);

  const pollMessages = useCallback(async () => {
    const activeRoom = roomRef.current;
    if (!activeRoom || activeRoom.status === "ended") return;
    try {
      const data = await request(
        `rooms/${activeRoom.id}/messages?${new URLSearchParams({ after: cursor.current, userId: activeRoom.userId })}`,
        { headers: { "x-syncplay-session": localStorage.getItem(`syncplay-session-${activeRoom.id}`) || "" } },
      );
      if (roomRef.current?.id !== activeRoom.id || roomRef.current?.status === "ended") return;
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
    if (room?.status === "ended") return undefined;
    refresh();
    // Poll playback state twice per second so guests receive controller
    // transport and seek changes promptly, without overlapping requests.
    const timer = setInterval(refresh, room?.playback?.videoId ? 500 : 5000);
    const refreshWhenVisible = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [refresh, !!room?.playback?.videoId, room?.status]);
  useEffect(() => {
    if (!room?.id || !room?.userId || room.status === "ended") return undefined;
    let active = true;
    let heartbeatInFlight = false;
    const heartbeat = async () => {
      if (heartbeatInFlight) return;
      heartbeatInFlight = true;
      try {
        await request(`rooms/${room.id}/heartbeat`, {
          method: "POST",
          body: JSON.stringify({ userId: room.userId, sessionToken: localStorage.getItem(`syncplay-session-${room.id}`) || "" }),
        });
      } catch (error) {
        if (active && [403, 404, 410].includes(error.status)) {
          if (error.data?.kicked && typeof window !== "undefined") window.dispatchEvent(new Event("syncplay:kicked"));
          setOnline(false);
          discardInvalidRoomSession(room.id);
        }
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
  }, [room?.id, room?.userId, room?.status]);
  useEffect(() => {
    if (!room?.id || !room?.userId || room.userId === room.hostId || room.status === "ended") return undefined;
    const activeRoom = room;
    const leaveOnPageHide = () => {
      const sessionToken = localStorage.getItem(`syncplay-session-${activeRoom.id}`) || "";
      const params = new URLSearchParams({ userId: activeRoom.userId });
      const apiBase = (import.meta.env.VITE_API_BASE_URL || "/api").replace(/\/$/, "");
      const url = `${apiBase}/rooms/${activeRoom.id}/leave?${params}`;
      const body = new Blob([JSON.stringify({ userId: activeRoom.userId, sessionToken })], { type: "application/json" });
      if (navigator.sendBeacon) navigator.sendBeacon(url, body);
      else fetch(url, { method: "POST", body, keepalive: true });
    };
    window.addEventListener("pagehide", leaveOnPageHide);
    return () => window.removeEventListener("pagehide", leaveOnPageHide);
  }, [room?.id, room?.userId, room?.hostId, room?.status]);
  useEffect(() => {
    if (room?.status === "ended") return undefined;
    pollMessages();
    const timer = setInterval(pollMessages, 2500);
    return () => clearInterval(timer);
  }, [pollMessages, room?.status]);

  const enter = async (kind, payload) => {
    if (enterInFlight.current) throw new Error("A room request is already in progress.");
    enterInFlight.current = true;
    try {
    const requiredName = name.trim();
    if (!requiredName)
      throw new Error("Enter your name before creating or joining a room.");
    const previousRoom = roomRef.current;
    const requestedId = String(payload.roomId || "").toUpperCase();
    if (kind === "join" && previousRoom?.id === requestedId)
      return { room: previousRoom, userId: previousRoom.userId };
    if (previousRoom && previousRoom.id !== requestedId && previousRoom.userId === previousRoom.hostId)
      throw new Error("End your current room before creating or joining another room.");
    const body = { ...payload, name: requiredName };
    if (kind === "create") body.ownerId = getOrCreateOwnerId();
    if (kind === "join") {
      const joinRequestKey = `syncplay-join-request-${requestedId}`;
      let joinRequestId = localStorage.getItem(joinRequestKey) || "";
      if (!/^[a-zA-Z0-9_-]{16,64}$/.test(joinRequestId)) {
        joinRequestId = globalThis.crypto?.randomUUID?.().replace(/-/g, "") ||
          `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
        localStorage.setItem(joinRequestKey, joinRequestId);
      }
      body.joinRequestId = joinRequestId;
    }
    const data = await request(`rooms/${kind}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    localStorage.setItem(`syncplay-user-${data.room.id}`, data.userId);
    if (data.sessionToken) localStorage.setItem(`syncplay-session-${data.room.id}`, data.sessionToken);
    const stateRequestStartedAt = Date.now();
    const authoritative = await request(`rooms/${data.room.id}/state?userId=${encodeURIComponent(data.userId)}`, {
      headers: { "x-syncplay-session": data.sessionToken || "" },
    });
    const stateResponseReceivedAt = Date.now();
    if (authoritative.room.status === "ended") {
      localStorage.removeItem(`syncplay-user-${data.room.id}`);
      localStorage.removeItem(`syncplay-session-${data.room.id}`);
      throw new Error("The host has ended the room.");
    }
    if (previousRoom && previousRoom.id !== data.room.id) {
      await request(`rooms/${previousRoom.id}/leave`, {
        method: "POST",
        body: JSON.stringify({ userId: previousRoom.userId, sessionToken: localStorage.getItem(`syncplay-session-${previousRoom.id}`) || "" }),
      }).catch((error) => { if (error.status !== 410) throw error; });
      localStorage.removeItem(`syncplay-user-${previousRoom.id}`);
      localStorage.removeItem(`syncplay-session-${previousRoom.id}`);
    }
    refreshSequence.current += 1;
    const enteredRoom = { ...authoritative.room, userId: data.userId };
    if (Number.isFinite(authoritative.serverNow)) {
      const estimate = updateServerClockEstimate(serverClockSamples.current, {
        startedAt: stateRequestStartedAt,
        receivedAt: stateResponseReceivedAt,
        serverNow: authoritative.serverNow,
      });
      serverClockSamples.current = estimate.samples;
      serverClockOffset.current = estimate.offset;
    }
    roomRef.current = enteredRoom;
    setRoom(enteredRoom);
    setMessages([]);
    cursor.current = "";
    setJoinedAt(Date.now());
    try {
      const history = await request(`rooms/${data.room.id}/messages?userId=${encodeURIComponent(data.userId)}`, {
        headers: { "x-syncplay-session": data.sessionToken || "" },
      });
      if (roomRef.current?.id === data.room.id) {
        setMessages(history.messages || []);
        cursor.current = history.cursor || "";
      }
    } catch {
      /* The regular message poll will retry. */
    }
    if (kind === "join") localStorage.removeItem(`syncplay-join-request-${requestedId}`);
    history.replaceState({}, "", `?room=${data.room.id}`);
    return data;
    } finally {
      enterInFlight.current = false;
    }
  };
  const reconnect = async (roomId, userId) => {
    if (enterInFlight.current) throw new Error("A room request is already in progress.");
    enterInFlight.current = true;
    try {
      const data = await request("rooms/reconnect", {
        method: "POST",
        body: JSON.stringify({
          roomId,
          userId,
          sessionToken: localStorage.getItem(`syncplay-session-${roomId}`) || "",
          ownerId: localStorage.getItem("syncplay-owner-id") || "",
          name: name.trim(),
        }),
      });
      if (data.sessionToken) localStorage.setItem(`syncplay-session-${data.room.id}`, data.sessionToken);
      const stateRequestStartedAt = Date.now();
      const authoritative = await request(`rooms/${data.room.id}/state?userId=${encodeURIComponent(data.userId)}`, {
        headers: { "x-syncplay-session": data.sessionToken || "" },
      });
      const stateResponseReceivedAt = Date.now();
      if (authoritative.room.status === "ended") {
        localStorage.removeItem(`syncplay-user-${data.room.id}`);
        localStorage.removeItem(`syncplay-session-${data.room.id}`);
        throw new Error("The host has ended the room.");
      }
      refreshSequence.current += 1;
      const rejoined = { ...authoritative.room, userId: data.userId };
      roomRef.current = rejoined;
      setRoom(rejoined);
      setMessages([]);
      cursor.current = "";
      setJoinedAt(Date.now());
      if (Number.isFinite(authoritative.serverNow)) {
        const estimate = updateServerClockEstimate(serverClockSamples.current, {
          startedAt: stateRequestStartedAt,
          receivedAt: stateResponseReceivedAt,
          serverNow: authoritative.serverNow,
        });
        serverClockSamples.current = estimate.samples;
        serverClockOffset.current = estimate.offset;
      }
      history.replaceState({}, "", `?room=${data.room.id}`);
      return data;
    } finally {
      enterInFlight.current = false;
    }
  };

  const send = async (text, replyTo = null) => {
    const result = await request(`rooms/${room.id}/chat`, {
      method: "POST",
      body: JSON.stringify({
        userId: localStorage.getItem(`syncplay-user-${room.id}`),
        sessionToken: localStorage.getItem(`syncplay-session-${room.id}`) || "",
        text,
        replyTo,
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
          sessionToken: localStorage.getItem(`syncplay-session-${activeRoom.id}`) || "",
          playbackControlVersion: activeRoom.playbackControlVersion || 0,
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
    try {
      await request(`rooms/${activeRoom.id}/leave`, {
        method: "POST",
        body: JSON.stringify({ userId: activeRoom.userId, sessionToken: localStorage.getItem(`syncplay-session-${activeRoom.id}`) || "" }),
      });
    } catch (error) {
      if (![403, 404, 410].includes(error.status)) throw error;
    }
    refreshSequence.current += 1;
    localStorage.removeItem(`syncplay-user-${activeRoom.id}`);
    localStorage.removeItem(`syncplay-session-${activeRoom.id}`);
    roomRef.current = null;
    setRoom(null);
    setMessages([]);
    setJoinedAt(null);
    cursor.current = "";
    history.replaceState({}, "", location.pathname);
  };
  const clearEndedRoom = (roomId) => {
    refreshSequence.current += 1;
    localStorage.removeItem(`syncplay-user-${roomId}`);
    localStorage.removeItem(`syncplay-session-${roomId}`);
    roomRef.current = null;
    setRoom(null);
    setMessages([]);
    setJoinedAt(null);
    cursor.current = "";
    history.replaceState({}, "", location.pathname);
  };
  const markRoomEnded = (roomId) => {
    refreshSequence.current += 1;
    const active = roomRef.current;
    if (active?.id !== roomId) return;
    const ended = {
      ...active,
      status: "ended",
      participants: [],
      playbackControllers: [],
      playback: {
        ...active.playback,
        videoId: null,
        title: "Nothing playing yet",
        time: 0,
        playing: false,
      },
    };
    roomRef.current = ended;
    setRoom(ended);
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
    reconnect,
    send,
    savePlayback,
    serverClockOffset,
    leave,
    clearEndedRoom,
    markRoomEnded,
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
    reconnect,
    send,
    savePlayback,
    serverClockOffset,
    leave,
    clearEndedRoom,
    markRoomEnded,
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
  const [playerProgress, setPlayerProgress] = useState({ current: 0, duration: 0, playing: false });
  const [playerSettingsOpen, setPlayerSettingsOpen] = useState(false);
  const [playerQuality, setPlayerQuality] = useState("default");
  const [playerCaptions, setPlayerCaptions] = useState(false);
  const [seekDraft, setSeekDraft] = useState(0);
  const [seeking, setSeeking] = useState(false);
  const seekInputRef = useRef(null);
  const videoWrapRef = useRef(null);
  const [reconnectPrompt, setReconnectPrompt] = useState(null);
  const [roomBusy, setRoomBusy] = useState(false);
  const [endConfirmationOpen, setEndConfirmationOpen] = useState(false);
  const [endTarget, setEndTarget] = useState(null);
  const [kickTarget, setKickTarget] = useState(null);
  const endRequestInFlight = useRef(false);
  const handledEndedRoomRef = useRef("");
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
  const driftCandidateRef = useRef(null);
  const lastRateCommandRef = useRef(null);
  const lastAppliedSeekRevisionRef = useRef(null);
  const playbackLogRef = useRef(() => {});
  const playerSampleRef = useRef(null);
  const playbackActionRef = useRef(null);
  const syncPlaybackRef = useRef(null);
  const roomRef = useRef(room);
  roomRef.current = room;
  const isHost = !!room && !!room.userId && room.userId === room.hostId;
  const activeControllerId = room?.activePlaybackControllerId || room?.playbackControllers?.[0] || room?.hostId || "";
  const playbackControlVersion = Number(room?.playbackControlVersion) || 0;
  const activeControllerName = room?.participants?.find((person) => person.id === activeControllerId)?.name || "the host";
  const uniqueParticipants = [...new Map((room?.participants || []).filter((person) => person?.id).map((person) => [person.id, person])).values()];
  const flaggedMemberCount = uniqueParticipants.filter((person) => person.flagged === true).length;
  const canControl = !!room?.userId && room.userId === activeControllerId;
  const canControlRef = useRef(canControl);
  canControlRef.current = canControl;
  const notify = (text) => {
    setToast(text);
    setTimeout(() => setToast(""), 2600);
  };
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  playbackLogRef.current = (event, details) => {
    let enabled = import.meta.env.DEV;
    try { enabled ||= localStorage.getItem("syncplay-debug-playback") === "true"; }
    catch { /* Debug logging is optional when storage is unavailable. */ }
    if (enabled) console.info(`[SyncPlay] ${event}`, details);
  };
  useEffect(() => {
    const onKicked = () => notifyRef.current("You have been removed from the room by the host.");
    window.addEventListener("syncplay:kicked", onKicked);
    return () => window.removeEventListener("syncplay:kicked", onKicked);
  }, []);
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

  const state = room?.playback;
  const applyPlaybackResponse = (response, roomId = roomRef.current?.id) => {
    const playback = response?.playback;
    if (!playback || !roomId) return;
    const latest = roomRef.current;
    if (latest?.id !== roomId || latest.status === "ended" || playback.revision < (latest.playback?.revision || 0)) return;
    const updated = { ...latest, playback };
    roomRef.current = updated;
    if (pendingLocalActionRef.current && playback.revision > pendingLocalActionRef.current.baseRevision)
      pendingLocalActionRef.current = null;
    setRoom((current) => current?.id === roomId && playback.revision >= (current.playback?.revision || 0)
      ? { ...current, playback }
      : current);
  };
  const sendPlaybackAction = async (action, patch, conflictRetries = 0) => {
    const activeRoom = roomRef.current;
    if (!activeRoom || !canControlRef.current) return;
    const current = activeRoom.playback || {};
    playbackLogRef.current("playback-publish", {
      action,
      roomId: activeRoom.id,
      actorId: activeRoom.userId,
      controllerId: activeRoom.activePlaybackControllerId,
      baseRevision: current.revision || 0,
      sessionId: patch.sessionId || current.sessionId,
      time: patch.time,
    });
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
      if (action === "seek" && response.playback)
        lastAppliedSeekRevisionRef.current = response.playback.revision;
      return response.playback;
    } catch (error) {
      if (error.data?.playback)
        applyPlaybackResponse({ playback: error.data.playback, serverNow: error.data.serverNow }, activeRoom.id);
      if (
        action === "select" &&
        conflictRetries < 1 &&
        error.status === 409 &&
        error.data?.playback &&
        error.data.playback.sessionId === current.sessionId &&
        roomRef.current?.id === activeRoom.id &&
        canControlRef.current
      ) {
        const latest = roomRef.current.playback || {};
        pendingLocalActionRef.current = {
          baseRevision: latest.revision || 0,
          sessionId: patch.sessionId,
          startedAt: Date.now(),
        };
        pendingSelectionRef.current = {
          sessionId: patch.sessionId,
          baseRevision: latest.revision || 0,
          startedAt: Date.now(),
        };
        return sendPlaybackAction(action, patch, conflictRetries + 1);
      }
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
        playerVars: { controls: 0, disablekb: 1, fs: 0, playsinline: 1, rel: 0, iv_load_policy: 3, origin: location.origin },
        events: {
          onReady: () => {
            if (!active) return;
            playerReadyRef.current = true;
            player.setPlaybackRate?.(1);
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
                playbackRate: 1,
              });
              return;
            }
            playbackActionRef.current?.(playing ? "play" : "pause", {
              videoId: authoritative.videoId,
              sessionId: authoritative.sessionId,
              time: player.getCurrentTime?.() || 0,
              playing,
              playbackRate: 1,
            });
          },
          onPlaybackRateChange: () => {
            if (active && Math.abs((Number(player.getPlaybackRate?.()) || 1) - 1) > 0.01)
              player.setPlaybackRate?.(1);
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
    const iframe = playerRef.current?.getIframe?.();
    if (!iframe) return;
    iframe.tabIndex = canControl ? 0 : -1;
    iframe.setAttribute("aria-label", canControl ? "Shared video player controls" : "Shared video player, playback controlled by another member");
  }, [canControl, playerReady]);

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
      const recentSample = playerSampleRef.current;
      if (recentSample && recentSample.sessionId === playback.sessionId) {
        const elapsed = (Date.now() - recentSample.at) / 1000;
        const expectedAdvance = elapsed * recentSample.playbackRate;
        const actualAdvance = local.currentTime - recentSample.time;
        if (elapsed < 1.5 && isSeekDiscontinuity(actualAdvance, expectedAdvance)) {
          // A recent discontinuity is likely a user seek. Let the seek
          // observer publish it before drift correction can pull it backward.
          pendingLocalActionRef.current = {
            baseRevision: playback.revision || 0,
            sessionId: playback.sessionId,
            startedAt: Date.now(),
          };
          return;
        }
      }
      if (local.videoId === playback.videoId && local.sessionId === playback.sessionId)
        lastLoadCommandRef.current = null;
      const syncNow = Date.now();
      const driftObservation = observePlaybackDrift({
        playback,
        local,
        serverNow: syncNow + serverClockOffset.current,
        now: syncNow,
        candidate: driftCandidateRef.current,
        // The active controller is the source timeline. It must never seek
        // itself to chase its own periodically sampled server clock.
        canCorrect: !canControlRef.current,
      });
      driftCandidateRef.current = driftObservation.candidate;
      const commands = planPlaybackSync({
        playback,
        local,
        serverNow: syncNow + serverClockOffset.current,
        now: syncNow,
        lastDriftCorrectionAt: lastDriftCorrectionAtRef.current,
        driftCorrectionConfirmed: driftObservation.confirmed,
        canCorrectDrift: !canControlRef.current,
        lastAppliedSeekRevision: lastAppliedSeekRevisionRef.current,
        applyExplicitSeek: !canControlRef.current || playback.updatedBy !== activeRoom.userId,
        isController: canControlRef.current && local.videoId === playback.videoId &&
          local.sessionId === playback.sessionId,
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
          playbackLogRef.current("sync-stop", { revision: playback.revision, sessionId: playback.sessionId });
          player.stopVideo?.();
        } else if (command.type === "load" || command.type === "cue") {
          const lastLoad = lastLoadCommandRef.current;
          if (shouldSuppressLoadCommand(lastLoad, command.sessionId, Date.now())) continue;
          lastLoadCommandRef.current = { sessionId: command.sessionId, at: Date.now() };
          lastAppliedSessionRef.current = command.sessionId;
          lastAppliedSeekRevisionRef.current = playback.revision;
          driftCandidateRef.current = null;
          lastRateCommandRef.current = null;
          if (lastAppliedSessionRef.current !== sessionObservedPlayingRef.current)
            sessionObservedPlayingRef.current = null;
          suppressPlayerEventRef.current = { sessionId: command.sessionId, playing: playback.playing, until: Date.now() + 2000 };
          const method = command.type === "load" ? "loadVideoById" : "cueVideoById";
          playbackLogRef.current("sync-load", {
            command: command.type,
            videoId: command.videoId,
            startSeconds: command.startSeconds,
            revision: playback.revision,
            sessionId: playback.sessionId,
            controllerId: activeRoom.activePlaybackControllerId,
          });
          player[method]?.({ videoId: command.videoId, startSeconds: command.startSeconds });
          player.setPlaybackRate?.(1);
        } else if (command.type === "play") {
          const lastCommand = lastTransportCommandRef.current;
          if (lastCommand?.type === "play" && lastCommand.sessionId === playback.sessionId && Date.now() - lastCommand.at < 8000) continue;
          lastTransportCommandRef.current = { type: "play", sessionId: playback.sessionId, at: Date.now() };
          suppressPlayerEventRef.current = { sessionId: playback.sessionId, playing: true, until: Date.now() + 2000 };
          playbackLogRef.current("sync-play", { revision: playback.revision, sessionId: playback.sessionId, playerState });
          player.playVideo?.();
        } else if (command.type === "pause") {
          const lastCommand = lastTransportCommandRef.current;
          if (lastCommand?.type === "pause" && lastCommand.sessionId === playback.sessionId && Date.now() - lastCommand.at < 1800) continue;
          lastTransportCommandRef.current = { type: "pause", sessionId: playback.sessionId, at: Date.now() };
          suppressPlayerEventRef.current = { sessionId: playback.sessionId, playing: false, until: Date.now() + 2000 };
          playbackLogRef.current("sync-pause", { revision: playback.revision, sessionId: playback.sessionId, playerState });
          player.pauseVideo?.();
        } else if (command.type === "seek") {
          lastDriftCorrectionAtRef.current = Date.now();
          driftCandidateRef.current = null;
          playerSampleRef.current = null;
          if (Number.isSafeInteger(command.revision))
            lastAppliedSeekRevisionRef.current = command.revision;
          playbackLogRef.current("sync-seek", {
            reason: command.reason || "severe-drift-recovery",
            role: canControlRef.current ? "controller" : "follower",
            roomId: activeRoom.id,
            actorId: activeRoom.userId,
            controllerId: activeRoom.activePlaybackControllerId,
            revision: playback.revision,
            sessionId: playback.sessionId,
            roomAction: playback.lastAction,
            updatedBy: playback.updatedBy,
            localTime: local.currentTime,
            targetTime: command.seconds,
            driftSeconds: command.seconds - local.currentTime,
            playerState,
            updatedAt: playback.updatedAt,
            serverOffsetMs: serverClockOffset.current,
          });
          player.seekTo?.(command.seconds, true);
        } else if (command.type === "rate") {
          const supportedRates = player.getAvailablePlaybackRates?.() || [1];
          if (!supportedRates.some((rate) => Math.abs(rate - command.playbackRate) < 0.01)) continue;
          const rateCommand = lastRateCommandRef.current;
          if (rateCommand?.sessionId === playback.sessionId &&
              Math.abs(rateCommand.rate - command.playbackRate) < 0.01 &&
              Date.now() - rateCommand.at < 5000) continue;
          lastRateCommandRef.current = {
            sessionId: playback.sessionId,
            rate: command.playbackRate,
            at: Date.now(),
          };
          playbackLogRef.current("sync-rate", {
            role: canControlRef.current ? "controller" : "follower",
            rate: command.playbackRate,
            roomRate: playback.playbackRate,
            correctionActive: rateCorrection.active,
            revision: playback.revision,
            sessionId: playback.sessionId,
          });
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
    const refreshProgress = () => {
      const player = playerRef.current;
      if (!player) return;
      setPlayerProgress({
        current: Number(player.getCurrentTime?.()) || 0,
        duration: Number(player.getDuration?.()) || 0,
        playing: player.getPlayerState?.() === PLAYER_STATE.PLAYING,
      });
      if (!seeking) setSeekDraft(Number(player.getCurrentTime?.()) || 0);
    };
    refreshProgress();
    const timer = window.setInterval(refreshProgress, 250);
    return () => window.clearInterval(timer);
  }, [playerReady, room?.id, seeking]);

  const seekPlayerTo = (seconds) => {
    const player = playerRef.current;
    const playback = roomRef.current?.playback;
    if (!canControlRef.current || !player || !playback?.videoId || !Number.isFinite(seconds)) return;
    const target = Math.max(0, Math.min(seconds, player.getDuration?.() || seconds));
    lastDriftCorrectionAtRef.current = Date.now();
    playerSampleRef.current = null;
    player.seekTo?.(target, true);
    playbackActionRef.current?.("seek", {
      videoId: playback.videoId,
      sessionId: playback.sessionId,
      time: target,
      playing: player.getPlayerState?.() === PLAYER_STATE.PLAYING,
      playbackRate: 1,
    });
  };
  const formatPlayerTime = (seconds) => {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
  };
  const seekToTimestamp = () => {
    const value = seekInputRef.current?.value?.trim() || "";
    const parts = value.split(":").map(Number);
    if (!parts.length || parts.length > 3 || parts.some((part) => !Number.isFinite(part) || part < 0)) return;
    const seconds = parts.reduce((total, part) => total * 60 + part, 0);
    seekPlayerTo(seconds);
  };
  const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen?.();
    else videoWrapRef.current?.requestFullscreen?.();
  };
  const toggleCaptions = () => {
    const player = playerRef.current;
    if (!player) return;
    if (playerCaptions) player.unloadModule?.("captions");
    else {
      player.loadModule?.("captions");
      player.setOption?.("captions", "track", {});
    }
    setPlayerCaptions((enabled) => !enabled);
  };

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
        // A stalled player falls behind without moving its playhead backward.
        // Only publish clear forward jumps or a real backward discontinuity;
        // otherwise local buffering would rewind the authoritative timeline.
        if (isSeekDiscontinuity(actualAdvance, expectedAdvance)) {
          lastDriftCorrectionAtRef.current = now;
          // The next sync tick can run before the seek request returns. Hold
          // off on correcting against the old room position during that gap.
          pendingLocalActionRef.current = {
            baseRevision: playback.revision || 0,
            sessionId: playback.sessionId,
            startedAt: now,
          };
          playbackLogRef.current("controller-observed-seek", {
            roomId: activeRoom.id,
            actorId: activeRoom.userId,
            controllerId: activeRoom.activePlaybackControllerId,
            revision: playback.revision,
            sessionId: playback.sessionId,
            previousTime: sample.time,
            currentTime,
            expectedAdvance,
            actualAdvance,
            playerState,
          });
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
    if (roomBusy) return;
    setRoomBusy(true);
    try {
      const data = await enter("create", {});
      clearSearchHistory(data.room.id);
      setRoom({ ...data.room, userId: data.userId });
      notify(`Room created: ${data.room.id}`);
    } catch (error) {
      notify(error.message);
    } finally {
      setRoomBusy(false);
    }
  };
  const joinRoom = async (roomCode = code) => {
    if (roomBusy) return;
    setRoomBusy(true);
    try {
      const data = await enter("join", {
        roomId: roomCode.trim().toUpperCase(),
      });
      setRoom({ ...data.room, userId: data.userId });
      setJoinOpen(false);
    } catch (error) {
      notify(error.message);
    } finally {
      setRoomBusy(false);
    }
  };
  useEffect(() => {
    const requestedRoom = new URLSearchParams(location.search).get("room");
    if (!requestedRoom) return;
    const normalizedRoom = requestedRoom.trim().toUpperCase();
    setCode(normalizedRoom);
    const savedUserId = localStorage.getItem(`syncplay-user-${normalizedRoom}`);
    if (savedUserId) {
      const sessionToken = localStorage.getItem(`syncplay-session-${normalizedRoom}`) || "";
      request(`rooms/${normalizedRoom}/state?userId=${encodeURIComponent(savedUserId)}`, {
        headers: { "x-syncplay-session": sessionToken },
      }).then(({ room: savedRoom }) => {
        if (savedRoom.status === "ended") {
          localStorage.removeItem(`syncplay-user-${normalizedRoom}`);
          localStorage.removeItem(`syncplay-session-${normalizedRoom}`);
          history.replaceState({}, "", location.pathname);
          notify("The host has ended the room.");
          return;
        }
        setReconnectPrompt({ roomId: normalizedRoom, userId: savedUserId, isHost: savedRoom.hostId === savedUserId });
      }).catch((error) => {
        if ([403, 404, 410].includes(error.status)) {
          if (error.status === 403) {
            setReconnectPrompt({ roomId: normalizedRoom, userId: savedUserId, isHost: null });
          } else {
            localStorage.removeItem(`syncplay-user-${normalizedRoom}`);
            localStorage.removeItem(`syncplay-session-${normalizedRoom}`);
            history.replaceState({}, "", location.pathname);
          }
        }
        notify(error.message);
      });
    } else if (name.trim()) {
      joinRoom(normalizedRoom);
    } else {
      setJoinOpen(true);
      notify("Enter your name before joining this room.");
    }
  }, []);

  useEffect(() => {
    if (room?.status !== "ended" || handledEndedRoomRef.current === room.id) return undefined;
    const endedRoomId = room.id;
    handledEndedRoomRef.current = endedRoomId;
    localStorage.removeItem(`syncplay-user-${endedRoomId}`);
    localStorage.removeItem(`syncplay-session-${endedRoomId}`);
    setReconnectPrompt(null);
    setEndConfirmationOpen(false);
    playerRef.current?.stopVideo?.();
    playerRef.current?.destroy?.();
    playerRef.current = null;
    playerReadyRef.current = false;
    setPlayerReady(false);
    notify("The host has ended the room.");
    const timer = setTimeout(() => clearEndedRoom(endedRoomId), 1800);
    return () => clearTimeout(timer);
  }, [room?.id, room?.status]);

  const rejoinPendingRoom = async () => {
    if (!reconnectPrompt || roomBusy) return;
    setRoomBusy(true);
    try {
      await reconnect(reconnectPrompt.roomId, reconnectPrompt.userId);
      setReconnectPrompt(null);
      setJoinOpen(false);
      notify("Reconnected to your room.");
    } catch (error) {
      if (error.status === 410 || error.status === 404 || error.message === "The host has ended the room.") {
        localStorage.removeItem(`syncplay-user-${reconnectPrompt.roomId}`);
        localStorage.removeItem(`syncplay-session-${reconnectPrompt.roomId}`);
        history.replaceState({}, "", location.pathname);
        setReconnectPrompt(null);
        notify("The host has ended the room.");
      } else notify(error.message);
    } finally {
      setRoomBusy(false);
    }
  };
  const leavePendingRoom = async () => {
    if (!reconnectPrompt || roomBusy) return;
    if (reconnectPrompt.isHost) {
      setEndTarget({ roomId: reconnectPrompt.roomId, userId: reconnectPrompt.userId, pending: true });
      setEndConfirmationOpen(true);
      return;
    }
    setRoomBusy(true);
    try {
      await request(`rooms/${reconnectPrompt.roomId}/leave`, {
        method: "POST",
        body: JSON.stringify({ userId: reconnectPrompt.userId, sessionToken: localStorage.getItem(`syncplay-session-${reconnectPrompt.roomId}`) || "" }),
      });
      localStorage.removeItem(`syncplay-user-${reconnectPrompt.roomId}`);
      localStorage.removeItem(`syncplay-session-${reconnectPrompt.roomId}`);
      setReconnectPrompt(null);
      history.replaceState({}, "", location.pathname);
      notify("You left the room.");
    } catch (error) {
      if (error.message.includes("The host cannot leave")) {
        try {
          await reconnect(reconnectPrompt.roomId, reconnectPrompt.userId);
          setReconnectPrompt(null);
          setEndTarget({ roomId: reconnectPrompt.roomId, userId: reconnectPrompt.userId, pending: true });
          setEndConfirmationOpen(true);
        } catch (reconnectError) {
          notify(reconnectError.message);
        }
      } else if ([403, 404, 410].includes(error.status)) {
        localStorage.removeItem(`syncplay-user-${reconnectPrompt.roomId}`);
        localStorage.removeItem(`syncplay-session-${reconnectPrompt.roomId}`);
        setReconnectPrompt(null);
        history.replaceState({}, "", location.pathname);
        notify("The host has ended the room.");
      } else notify(error.message);
    } finally {
      setRoomBusy(false);
    }
  };
  const confirmEndRoom = async () => {
    const target = endTarget || (room ? { roomId: room.id, userId: room.userId } : null);
    if (!target || endRequestInFlight.current) return;
    endRequestInFlight.current = true;
    setRoomBusy(true);
    try {
      await request(`rooms/${target.roomId}/end`, {
        method: "POST",
        body: JSON.stringify({
          userId: target.userId,
          sessionToken: localStorage.getItem(`syncplay-session-${target.roomId}`) || "",
          ownerId: localStorage.getItem("syncplay-owner-id") || "",
        }),
      });
      setEndConfirmationOpen(false);
      setEndTarget(null);
      setReconnectPrompt(null);
      if (room?.id === target.roomId) markRoomEnded(target.roomId);
      else {
        localStorage.removeItem(`syncplay-user-${target.roomId}`);
        localStorage.removeItem(`syncplay-session-${target.roomId}`);
        history.replaceState({}, "", location.pathname);
        notify("The host has ended the room.");
      }
    } catch (error) {
      notify(error.message);
    } finally {
      endRequestInFlight.current = false;
      setRoomBusy(false);
    }
  };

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
    lastLoadCommandRef.current = { sessionId, at: Date.now() };
    sessionObservedPlayingRef.current = null;
    lastTransportCommandRef.current = null;
    suppressPlayerEventRef.current = { sessionId, playing: true, until: Date.now() + 2000 };
    playbackLogRef.current("controller-select-load", {
      roomId: roomRef.current?.id,
      actorId: roomRef.current?.userId,
      controllerId: roomRef.current?.activePlaybackControllerId,
      videoId,
      sessionId,
      baseRevision: currentPlayback.revision || 0,
    });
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
  const chatSubmit = async (event, replyTo = null) => {
    event.preventDefault();
    if (!room) return notify("Join a room to chat.");
    if (!chat.trim() || chatSending) return;
    const messageText = chat.trim();
    setChat("");
    setChatSending(true);
    try {
      await send(messageText, replyTo);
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
  const setPlaybackController = async (targetUserId) => {
    if (!isHost || !room) return;
    try {
      const result = await request(`rooms/${room.id}/controllers`, {
        method: "POST",
        body: JSON.stringify({
          userId: room.userId,
          sessionToken: localStorage.getItem(`syncplay-session-${room.id}`) || "",
          targetUserId,
          baseControlVersion: room.playbackControlVersion || 0,
        }),
      });
      setRoom((current) => current?.id === room.id
        ? {
            ...current,
            activePlaybackControllerId: result.activePlaybackControllerId,
            playbackControllers: result.playbackControllers || [],
            playbackControlVersion: result.playbackControlVersion,
          }
        : current);
      notify(targetUserId === room.hostId ? "Playback control reclaimed." : "Playback control transferred.");
    } catch (error) {
      if (error.data?.activePlaybackControllerId) {
        setRoom((current) => current?.id === room.id
          ? {
              ...current,
              activePlaybackControllerId: error.data.activePlaybackControllerId,
              playbackControllers: error.data.playbackControllers || [],
              playbackControlVersion: error.data.playbackControlVersion,
            }
          : current);
      }
      notify(error.message);
    }
  };
  const kickMember = async () => {
    if (!isHost || !room || !kickTarget || roomBusy) return;
    setRoomBusy(true);
    try {
      const result = await request(`rooms/${room.id}/kick`, {
        method: "POST",
        body: JSON.stringify({
          userId: room.userId,
          targetUserId: kickTarget.id,
          sessionToken: localStorage.getItem(`syncplay-session-${room.id}`) || "",
        }),
      });
      setRoom({ ...result.room, userId: room.userId });
      notify(`${kickTarget.name} was removed from the room by the host.`);
      setKickTarget(null);
    } catch (error) {
      notify(error.message);
    } finally {
      setRoomBusy(false);
    }
  };
  const leaveRoom = async () => {
    if (roomBusy) return;
    if (isHost) {
      setEndTarget({ roomId: room.id, userId: room.userId });
      setEndConfirmationOpen(true);
      return;
    }
    setRoomBusy(true);
    try {
      await leave();
      notify("You left the room.");
    } catch (error) {
      notify(error.message);
    } finally {
      setRoomBusy(false);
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
              disabled={!name.trim() || roomBusy}
            >
              {roomBusy ? "Creating…" : "＋ Create room"}
            </button>
            <button
              className="btn primary"
              onClick={() => setJoinOpen((value) => !value)}
              disabled={roomBusy}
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
            <button className="btn primary" onClick={() => joinRoom()} disabled={!name.trim() || roomBusy}>
              {roomBusy ? "Joining…" : "Join room"}
            </button>
          </div>
        )}
        {room && <section className="layout">
          <div className="card player-card">
            {room && (
              <div className={`player-sharing-actions${canControl && state?.videoId ? " has-stop-sharing" : ""}`}>
                <button className="mobile-room-action invite" onClick={copyInvite}>Invite</button>
                {canControl && state?.videoId && <button className="remove-video-btn" onClick={removeVideo}>Stop sharing</button>}
                <button className="mobile-room-action leave" onClick={leaveRoom}>{isHost ? "End" : "Leave"}</button>
              </div>
            )}
            <div className="video-wrap" ref={videoWrapRef}>
              <div className="yt-mount" ref={playerMountRef} />
              {state?.videoId && !canControl && <div className="player-control-shield" aria-hidden="true" />}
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
            {state?.videoId && <div className="shared-player-controls">
              <div className="player-progress-row">
                <span>{formatPlayerTime(playerProgress.current)}</span>
                {canControl ? <input
                  className="player-progress"
                  type="range"
                  min="0"
                  max={Math.max(playerProgress.duration, 1)}
                  step="0.1"
                  value={Math.min(seekDraft, playerProgress.duration || seekDraft)}
                  aria-label="Video progress and seek"
                  style={{ "--progress": `${playerProgress.duration ? (seekDraft / playerProgress.duration) * 100 : 0}%` }}
                  onPointerDown={() => setSeeking(true)}
                  onChange={(event) => setSeekDraft(Number(event.target.value))}
                  onPointerUp={() => { seekPlayerTo(seekDraft); setSeeking(false); }}
                  onKeyUp={() => { seekPlayerTo(seekDraft); setSeeking(false); }}
                  onBlur={() => { if (seeking) { seekPlayerTo(seekDraft); setSeeking(false); } }}
                /> : <div className="player-progress-view" aria-label="Video progress">
                  <span style={{ width: `${playerProgress.duration ? Math.min(100, playerProgress.current / playerProgress.duration * 100) : 0}%` }} />
                </div>}
                <span>{formatPlayerTime(playerProgress.duration)}</span>
              </div>
              <div className="player-control-row">
                {canControl ? <button className="player-icon-button player-play-button" aria-label={playerProgress.playing ? "Pause" : "Play"} title={playerProgress.playing ? "Pause" : "Play"} onClick={() => {
                  const player = playerRef.current;
                  if (playerProgress.playing) player?.pauseVideo?.(); else player?.playVideo?.();
                }}>{playerProgress.playing ? "Ⅱ" : "▶"}</button> : <span className="player-control-spacer" />}
                {canControl && <div className="timestamp-seek">
                  <input ref={seekInputRef} type="text" inputMode="numeric" placeholder="mm:ss" aria-label="Seek to timestamp" onKeyDown={(event) => { if (event.key === "Enter") seekToTimestamp(); }} />
                  <button onClick={seekToTimestamp} title="Seek to timestamp">Go</button>
                </div>}
                <div className="player-control-actions">
                  <div className="player-settings-wrap">
                    <button className="player-icon-button" aria-label="YouTube settings" title="YouTube settings" onClick={() => setPlayerSettingsOpen((open) => !open)}>⚙</button>
                    {playerSettingsOpen && <div className="player-settings-menu">
                      <label>Quality<select value={playerQuality} onChange={(event) => { setPlayerQuality(event.target.value); if (event.target.value === "default") playerRef.current?.setPlaybackQuality?.("default"); else playerRef.current?.setPlaybackQuality?.(event.target.value); }}>
                        <option value="default">Auto</option>
                        {(playerRef.current?.getAvailableQualityLevels?.() || []).filter((quality) => quality !== "auto").map((quality) => <option key={quality} value={quality}>{quality.replace("p", "p")}</option>)}
                      </select></label>
                      <button className="player-caption-toggle" aria-pressed={playerCaptions} onClick={toggleCaptions}>Captions {playerCaptions ? "On" : "Off"}</button>
                    </div>}
                  </div>
                  <button className="player-icon-button" aria-label="Fullscreen" title="Fullscreen" onClick={toggleFullscreen}>⛶</button>
                </div>
              </div>
            </div>}
            {!isMobilePortrait && <div className={`landscape-search-panel${mobilePanelTab === "search" ? " mobile-panel-active" : ""}`}>
              {canControl ? <VideoSearch
                canControl={canControl}
                playerReady={playerReady}
                isHost={isHost}
                currentVideoId={state?.videoId}
                currentVideoTitle={state?.title}
                roomId={room.id}
                userId={room.userId}
                sessionToken={localStorage.getItem(`syncplay-session-${room.id}`) || ""}
                playbackControlVersion={playbackControlVersion}
                onPlay={playVideo}
              /> : <div className="search-access-note">Search and video controls are with {activeControllerName}.</div>}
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
                      : `Connected to room ${room.id}${canControl ? isHost ? " · You control playback" : " · Playback control granted" : ` · ${activeControllerName} controls playback`}`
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
                  data-flagged-count={flaggedMemberCount}
                  aria-label={`Members (${uniqueParticipants.length})${flaggedMemberCount ? `, ${flaggedMemberCount} flagged` : ""}`}
                >
                  <span aria-hidden="true">☷</span><span>Members · {uniqueParticipants.length}</span>
                  {flaggedMemberCount > 0 && <i className="mobile-flagged-badge" aria-label={`${flaggedMemberCount} flagged members`}>{flaggedMemberCount}</i>}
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
              <button type="button" className="members-nav-button" aria-label={`Members (${uniqueParticipants.length})${flaggedMemberCount ? `, ${flaggedMemberCount} flagged` : ""}`} data-flagged-count={flaggedMemberCount} aria-pressed={mobilePanelTab === "people"} onClick={() => selectRoomTab("people")}><svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.2"/><path d="M3.5 19v-1.4a5.5 5.5 0 0 1 11 0V19M16 5.5a3.1 3.1 0 0 1 0 6M17 14a4.5 4.5 0 0 1 3.5 4.4V19"/></svg><span className="members-total">{uniqueParticipants.length}</span>{flaggedMemberCount > 0 && <i className="flagged-member-badge">{flaggedMemberCount}</i>}</button>
              <button type="button" aria-label={unreadCount ? `Room chat, ${unreadCount} unread messages` : "Room chat"} aria-pressed={mobilePanelTab === "chat"} onClick={() => selectRoomTab("chat")}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 5.5h16v11H9l-5 3v-14Z"/><path d="M8 9h8M8 13h5"/></svg>{unreadCount > 0 && <i className="landscape-unread-badge">{unreadCount > 99 ? "99+" : unreadCount}</i>}</button>
              <button type="button" className="landscape-room-code" onClick={copyRoomCode} aria-label="Copy room code">{room?.id}</button>
              <button type="button" className="landscape-room-action" onClick={copyInvite} aria-label="Copy room invite">Invite</button>
              {canControl && state?.videoId && <button type="button" className="landscape-room-action stop-sharing" onClick={removeVideo} aria-label="Stop sharing">Stop</button>}
              <button type="button" className="landscape-room-action leave" onClick={leaveRoom}>{isHost ? "End" : "Leave"}</button>
            </div>
            {isMobilePortrait && (
              <div className="portrait-shared-content">
                {mobilePanelTab === "search" && (canControl ? <VideoSearch
                  canControl={canControl}
                  playerReady={playerReady}
                  isHost={isHost}
                  currentVideoId={state?.videoId}
                  currentVideoTitle={state?.title}
                  roomId={room.id}
                  userId={room.userId}
                  sessionToken={localStorage.getItem(`syncplay-session-${room.id}`) || ""}
                  playbackControlVersion={playbackControlVersion}
                  onPlay={playVideo}
                /> : <div className="search-access-note">Search and video controls are with {activeControllerName}.</div>)}
                {mobilePanelTab === "people" && <RoomPanel
                  room={room?.id}
                  hostLeft={!!room && !room.hostId}
                  people={uniqueParticipants}
                  isHost={isHost}
                  exitLabel={isHost ? "End" : "Leave"}
                  activePlaybackControllerId={activeControllerId}
                  playbackControllers={room?.playbackControllers || []}
                  onSetPlaybackController={setPlaybackController}
                  onKickMember={setKickTarget}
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
              people={uniqueParticipants}
              isHost={isHost}
              exitLabel={isHost ? "End" : "Leave"}
              activePlaybackControllerId={activeControllerId}
              playbackControllers={room?.playbackControllers || []}
              onSetPlaybackController={setPlaybackController}
              onKickMember={setKickTarget}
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
      {reconnectPrompt && !endConfirmationOpen && (
        <div className="room-dialog-backdrop" role="presentation">
          <section className="room-dialog" role="dialog" aria-modal="true" aria-labelledby="reconnect-title">
            <h2 id="reconnect-title">You're currently in a room. Do you want to reconnect?</h2>
            <p>Reconnect to room {reconnectPrompt.roomId} with your existing {reconnectPrompt.isHost === null ? "member" : reconnectPrompt.isHost ? "Host" : "Guest"} session?</p>
            <div className="room-dialog-actions">
              <button className="btn primary" onClick={rejoinPendingRoom} disabled={roomBusy}>{roomBusy ? "Reconnecting…" : "Rejoin Room"}</button>
              <button className="btn" onClick={leavePendingRoom} disabled={roomBusy}>Leave</button>
            </div>
          </section>
        </div>
      )}
      {kickTarget && (
        <div className="room-dialog-backdrop" role="presentation">
          <section className="room-dialog" role="alertdialog" aria-modal="true" aria-labelledby="kick-member-title">
            <h2 id="kick-member-title">Remove member?</h2>
            <p>Are you sure you want to remove this member?</p>
            <div className="room-dialog-actions">
              <button className="btn" onClick={() => setKickTarget(null)} disabled={roomBusy}>Cancel</button>
              <button className="btn kick-confirm" onClick={kickMember} disabled={roomBusy}>{roomBusy ? "Removing…" : "Kick Member"}</button>
            </div>
          </section>
        </div>
      )}
      {endConfirmationOpen && (
        <div className="room-dialog-backdrop" role="presentation">
          <section className="room-dialog" role="alertdialog" aria-modal="true" aria-labelledby="end-room-title">
            <h2 id="end-room-title">End this room?</h2>
            <p>Ending this room will disconnect all participants and permanently close this room.</p>
            <div className="room-dialog-actions">
              <button className="btn" onClick={() => { setEndConfirmationOpen(false); setEndTarget(null); }} disabled={roomBusy}>Cancel</button>
              <button className="btn end-room-confirm" onClick={confirmEndRoom} disabled={roomBusy}>{roomBusy ? "Ending…" : "End"}</button>
            </div>
          </section>
        </div>
      )}
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </>
  );
}
