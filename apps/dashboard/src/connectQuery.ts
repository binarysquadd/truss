// An agent's request to connect. It survives signing in, which changes the address and may reload the page.
const STORE = "truss.connect";
const KEEP_MS = 10 * 60_000;

function readConnectQuery(): string | null {
  try {
    if (window.location.pathname === "/connect") {
      sessionStorage.setItem(STORE, JSON.stringify({ query: window.location.search, at: Date.now() }));
      return window.location.search;
    }
    const saved = JSON.parse(sessionStorage.getItem(STORE) || "null");
    return saved && Date.now() - saved.at < KEEP_MS && ["/", "/login", "/register"].includes(window.location.pathname) ? saved.query : null;
  } catch {
    return window.location.pathname === "/connect" ? window.location.search : null;
  }
}
export const connectQuery = readConnectQuery();
export const forgetConnectQuery = () => { try { sessionStorage.removeItem(STORE); } catch { /* storage is blocked */ } };
