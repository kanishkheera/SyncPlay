export async function request(path, options = {}) {
  const apiBase = (import.meta.env.VITE_API_BASE_URL || "/api").replace(/\/$/, "");
  let response;
  try {
    response = await fetch(`${apiBase}/${path}`, {
      ...options,
      headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    });
  } catch (error) {
    throw new Error(
      `Cannot reach the SyncPlay API at ${apiBase}. Check that VITE_API_BASE_URL is the deployed backend URL ending in /api, that the backend deployment is available, and that its CLIENT_ORIGIN matches this site's origin. Browser detail: ${error.message || 'request blocked.'}`,
    );
  }
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    throw new Error('The API returned a non-JSON response. Check that the backend is running and VITE_API_BASE_URL points to its /api endpoint.');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || 'Something went wrong.');
    error.status = response.status;
    error.data = data;
    throw error;
  }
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
