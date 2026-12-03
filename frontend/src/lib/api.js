export async function request(path, options = {}) {
  const apiBase = (import.meta.env.VITE_API_BASE_URL || "/api").replace(/\/$/, "");
  let response;
  try {
    response = await fetch(`${apiBase}/${path}`, {
      ...options,
      headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    });
  } catch {
    throw new Error('Cannot reach the SyncPlay API. Start the frontend with `npm run dev` from the frontend folder, or set VITE_API_BASE_URL to your deployed backend.');
  }
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    throw new Error('The API returned a non-JSON response. Check that the backend is running and VITE_API_BASE_URL points to its /api endpoint.');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Something went wrong.');
  return data;
}

export function youtubeId(value) {
  try {
    const url = new URL(value);
    const id = url.hostname === 'youtu.be' ? url.pathname.slice(1).split('/')[0] :
      url.searchParams.get('v') || url.pathname.match(/\/(?:embed|shorts|live)\/([^/?]+)/)?.[1];
    return id && /^[\w-]{11}$/.test(id) ? id : null;
  } catch { return null; }
}
