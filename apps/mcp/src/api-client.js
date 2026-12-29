/** Minimal Truss API client used by every tool. Authenticates with a service_role key or a sign-in token. */
export function makeApiClient(baseUrl, { apiKey, token }) {
  const credentials = token ? { authorization: `Bearer ${token}` } : { apikey: apiKey };
  const base = String(baseUrl).replace(/\/+$/, "");
  return {
    async request(method, path, { query, body } = {}) {
      const url = new URL(base + path);
      if (query) {
        for (const [k, v] of Object.entries(query)) {
          if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
        }
      }
      const headers = { accept: "application/json", ...credentials };
      if (body !== undefined) headers["content-type"] = "application/json";
      const res = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(35_000),
      });
      let data;
      try { data = await res.json(); } catch { data = null; }
      return { ok: res.ok, status: res.status, data };
    },
  };
}
