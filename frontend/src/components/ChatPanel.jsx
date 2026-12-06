import React, { useEffect, useRef, useState } from "react";

function formatMessageTime(value) {
  if (!value) return "";
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(value));
}

export default function ChatPanel({
  messages,
  value,
  setValue,
  onSend,
  currentName,
  currentUserId,
  canSend,
  sending,
  unreadCount = 0,
  mobileVisible = true,
}) {
  const endRef = useRef(null);
  const inputRef = useRef(null);
  const [replyTo, setReplyTo] = useState(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length]);

  return (
    <section className={`card side-card chat-card${mobileVisible ? ' mobile-panel-active' : ''}`}>
      <div className="card-heading">
        <div>
          <h3>Room chat</h3>
          <span className="chat-caption">
            A little room for hellos and song requests
          </span>
        </div>
        <span className="subtle">{unreadCount > 0 ? `${unreadCount} UNREAD` : ""}</span>
      </div>
      <div
        className="chat-messages"
        aria-live="polite"
        aria-relevant="additions text"
      >
        {messages.length ? (
          messages.map((message) => {
            if (message.kind === "system") {
              return (
                <div className="chat-system" key={message.id}>
                  <span>{message.text}</span>
                  <time dateTime={new Date(message.at).toISOString()}>
                    {formatMessageTime(message.at)}
                  </time>
                </div>
              );
            }
            const mine = message.userId ? message.userId === currentUserId : message.name === currentName;
            return (
              <div className={`message-row${mine ? " mine" : ""}`} key={message.id}>
                <article className={`message-bubble${mine ? " mine" : ""}`}>
                  <div className="chat-meta">
                    <b>{message.name}</b>
                    <time dateTime={new Date(message.at).toISOString()}>
                      {formatMessageTime(message.at)}
                    </time>
                  </div>
                  {message.replyTo?.text && <div className="chat-reply-quote"><b>{message.replyTo.name}</b><span>{message.replyTo.text}</span></div>}
                  <p>{message.text}</p>
                </article>
                <button type="button" className="chat-reply-button" aria-label={`Reply to ${message.name}`} title="Reply" onClick={() => { setReplyTo({ id: message.id, name: message.name, text: message.text }); inputRef.current?.focus(); }}>
                  <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M9 14 4 9l5-5M4 9h9a7 7 0 0 1 7 7v3" /></svg>
                </button>
              </div>
            );
          })
        ) : (
          <div className="chat-empty">
            <span className="chat-empty-icon">✦</span>
            <b>The room is quiet</b>
            <span>Say hello or share what you want to hear next.</span>
          </div>
        )}
        <div ref={endRef} />
      </div>
      {replyTo && <div className="chat-replying"><span>Replying to <b>{replyTo.name}</b>: {replyTo.text}</span><button type="button" aria-label="Cancel reply" onClick={() => setReplyTo(null)}>×</button></div>}
      <form className="chat-form" onSubmit={(event) => { const selectedReply = replyTo; setReplyTo(null); onSend(event, selectedReply); requestAnimationFrame(() => inputRef.current?.focus()); }}>
        <input
          ref={inputRef}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={canSend ? "Write a message…" : "Join a room to chat"}
          maxLength="240"
          autoComplete="off"
          disabled={!canSend}
          aria-label="Chat message"
        />
        <button aria-label={sending ? 'Sending message' : 'Send message'} disabled={!canSend || sending || !value.trim()}>
          ↑
        </button>
      </form>
      <div className="chat-footer">
        <span>
          {canSend ? "Enter to send" : "Messages are available inside a room"}
        </span>
        <span>{value.length}/240</span>
      </div>
    </section>
  );
}
