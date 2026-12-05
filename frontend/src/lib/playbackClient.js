const CLIENT_ID_PATTERN = /^[a-zA-Z0-9_-]{12,64}$/;

export function isValidPlaybackClientId(value) {
  return typeof value === "string" && CLIENT_ID_PATTERN.test(value);
}

export function createPlaybackClientId(cryptoApi = globalThis.crypto) {
  if (typeof cryptoApi?.randomUUID === "function") {
    const id = cryptoApi.randomUUID().replace(/-/g, "");
    if (isValidPlaybackClientId(id)) return id;
  }
  if (typeof cryptoApi?.getRandomValues === "function") {
    const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
    const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (isValidPlaybackClientId(id)) return id;
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`.slice(0, 32);
}

export function getPlaybackClientId(storage, key) {
  let clientId = "";
  try {
    clientId = storage?.getItem(key) || "";
  } catch {
    // Private browsing modes can disable storage; an in-memory ID still works.
  }
  if (isValidPlaybackClientId(clientId)) return clientId;

  clientId = createPlaybackClientId();
  try {
    storage?.setItem(key, clientId);
  } catch {
    // Playback remains usable for this page even without persistent storage.
  }
  return clientId;
}

export function nextPlaybackClientSequence(storage, key) {
  let current = 0;
  try {
    const stored = Number(storage?.getItem(key));
    if (Number.isSafeInteger(stored) && stored >= 0) current = stored;
  } catch {
    // Start a new local sequence when storage is unavailable.
  }
  const next = current >= Number.MAX_SAFE_INTEGER ? 1 : current + 1;
  try {
    storage?.setItem(key, String(next));
  } catch {
    // The unique client ID scopes this in-memory sequence to this page.
  }
  return next;
}
