import React from "react";
export function RoomPanel({
  room,
  hostLeft,
  people,
  isHost,
  exitLabel,
  playbackControllers = [],
  onTogglePlaybackAccess,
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
  return (
    <section className={`card side-card room-panel${mobileVisible ? ' mobile-panel-active' : ''}`}>
      <div className="room-invite-details">
      <div className="card-heading">
        <h3>Room details</h3>
        <span className="subtle">INVITE FRIENDS</span>
      </div>
      <div className="subtle label">ROOM CODE</div>
      <div className="room-box">
        <span className="room-code">{room || "———"}</span>
        <button className="copy-btn" onClick={onCopy}>
          Copy invite
        </button>
      </div>
      {room && <button className="leave-room-btn" onClick={onLeave}>{exitLabel || (isHost ? "End Room" : "Leave room")}</button>}
      {joinOpen && (
        <div className="join-panel">
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            placeholder="Enter room code"
            maxLength="12"
          />
          <button className="btn primary" onClick={onJoin} disabled={!canJoin}>
            Join room
          </button>
        </div>
      )}
      <p className="connection-note">
        {room
          ? hostLeft
            ? "The host left. Playback has stopped. Create or join another room to listen together."
            : isHost
            ? "You are the host. Grant playback to one listener at a time."
            : "You joined this room. Playback is controlled by the host."
          : "Create a room to get an invite code. Friends can join using your website link."}
      </p>
      </div>
      <div className="card-heading people-heading">
        <h3>Listening together</h3>
        <span className="subtle">{people.length} HERE</span>
      </div>
      <div className="people">
        {people.length ? (
          people.map((person, i) => (
            <div className="person" key={person.id || i}>
              <span className="avatar">
                {person.name.slice(0, 2).toUpperCase()}
              </span>
              <div>
                <div className="person-name">{person.name}</div>
                <div className="person-role">
                  {person.isHost ? "Room host" : playbackControllers.includes(person.id) ? "Playback access" : "Listening now"}
                </div>
              </div>
              <i className="online-dot" />
              {isHost && !person.isHost && (
                <button
                  className={`playback-access-btn${playbackControllers.includes(person.id) ? " granted" : ""}`}
                  onClick={() => onTogglePlaybackAccess?.(person.id, !playbackControllers.includes(person.id))}
                  aria-label={`${playbackControllers.includes(person.id) ? "Revoke" : "Grant"} playback access for ${person.name}`}
                >
                  {playbackControllers.includes(person.id) ? "Revoke control" : "Allow control"}
                </button>
              )}
            </div>
          ))
        ) : (
          <span className="subtle">No active room</span>
        )}
      </div>
    </section>
  );
}
