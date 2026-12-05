import React from "react";
export default function Header({ online, name, roomActive = false }) {
  return (
    <header className={`topbar${roomActive ? " room-active" : ""}`}>
      <a className="brand" href="/">
        <span className="logo">♫</span>sync<span>play</span>
      </a>
      <div className="top-right">
        <span className={`status ${online ? "online" : ""}`}>
          {online ? "● Connected" : "● Reconnecting"}
        </span>
        <span className="avatar">
          {(name || "SP").slice(0, 2).toUpperCase()}
        </span>
      </div>
    </header>
  );
}
