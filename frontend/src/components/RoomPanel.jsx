import React from "react";

export function RoomPanel({
  room,
  hostLeft,
  people = [],
  isHost,
  exitLabel,
  activePlaybackControllerId,
  onSetPlaybackController,
  onKickMember,
  onCopy,
  onLeave,
  joinOpen,
  setJoinOpen,
  code,
  setCode,
  onJoin,
  canJoin,
  mobileVisible = true,
}) {
  const uniquePeople = [...new Map(people.filter((person) => person?.id).map((person) => [person.id, person])).values()];
  const flaggedCount = uniquePeople.filter((person) => person.flagged === true).length;
  const hostId = uniquePeople.find((person) => person.isHost)?.id;

  return (
    <section className={`card side-card room-panel${mobileVisible ? " mobile-panel-active" : ""}`}>
      <div className="room-invite-details">
        <div className="card-heading">
          <h3>Room details</h3>
          <span className="subtle">INVITE FRIENDS</span>
        </div>
        <div className="subtle label">ROOM CODE</div>
        <div className="room-box">
          <span className="room-code">{room || "------"}</span>
          <button className="copy-btn" onClick={onCopy}>Copy invite</button>
        </div>
        {room && <button className="leave-room-btn" onClick={onLeave}>{exitLabel || (isHost ? "End Room" : "Leave room")}</button>}
        {joinOpen && (
          <div className="join-panel">
            <input value={code} onChange={(event) => setCode(event.target.value.toUpperCase())} placeholder="Enter room code" maxLength="12" />
            <button className="btn primary" onClick={onJoin} disabled={!canJoin}>Join room</button>
          </div>
        )}
        <p className="connection-note">
          {!room ? "Create a room to get an invite code. Friends can join using your website link."
            : hostLeft ? "The host left. Playback has stopped. Create or join another room to listen together."
              : isHost ? "You are the host. Playback control can be transferred to one guest at a time."
                : "You joined this room. Playback permissions are managed by the host."}
        </p>
      </div>
      <div className="card-heading people-heading">
        <h3>Members ({uniquePeople.length})</h3>
        <span className="subtle">{flaggedCount} FLAGGED</span>
      </div>
      {isHost && hostId && activePlaybackControllerId !== hostId && (
        <button className="reclaim-playback-btn" onClick={() => onSetPlaybackController?.(hostId)}>
          Reclaim playback control
        </button>
      )}
      <div className="people">
        {uniquePeople.length ? uniquePeople.map((person) => {
          const isActiveController = person.id === activePlaybackControllerId;
          return (
            <div className={`person${person.flagged === true ? " flagged-person" : ""}`} key={person.id}>
              <span className="avatar">{(person.name || "?").slice(0, 2).toUpperCase()}</span>
              <div className="person-main-copy">
                <div className="person-name">{person.name || "Member"}</div>
                <div className="person-role">
                  {person.isHost ? "Room host" : isActiveController ? "Playback controller" : "Listener"}
                  {person.online === false ? " · Away" : ""}
                </div>
              </div>
              {person.flagged === true && <span className="member-flag-indicator" role="img" aria-label="Flagged member">!</span>}
              <i className={`online-dot${person.online === false ? " offline" : ""}`} aria-label={person.online === false ? "Away" : "Online"} />
              {isHost && !person.isHost && !isActiveController && (
                <button className="playback-access-btn" onClick={() => onSetPlaybackController?.(person.id)} aria-label={`Give playback control to ${person.name}`}>
                  Give control
                </button>
              )}
              {isHost && !person.isHost && (
                <button className="kick-member-btn" onClick={() => onKickMember?.(person)} aria-label={`Kick ${person.name} from the room`}>
                  Kick
                </button>
              )}
              {isHost && person.isHost && isActiveController && <span className="active-controller-tag">Controls playback</span>}
              {isHost && !person.isHost && isActiveController && <span className="active-controller-tag">Controls playback</span>}
            </div>
          );
        }) : <span className="subtle">No active room</span>}
      </div>
    </section>
  );
}
