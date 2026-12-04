import React from 'react';

function formatTime(value) {
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(value));
}

export default function ChatNotification({ message, onDismiss }) {
  if (!message || message.kind === "system") return null;
  return (
    <aside className="chat-notification" aria-label="New room message">
      <div className="notice-heading">
        <span><i />New message · {formatTime(message.at)}</span>
        <button onClick={onDismiss} aria-label="Dismiss message">×</button>
      </div>
      <div className="notice-message">
        <b>{message.name}</b>
        <p>{message.text}</p>
      </div>
    </aside>
  );
}
