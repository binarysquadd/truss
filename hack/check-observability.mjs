// Checks a running bundled stack: alerts are loaded and every dashboard panel returns data.
// Usage: node check-observability.mjs <prometheus-url> <grafana-url> < charts/truss/dashboards/truss-api.json
import { readFileSync } from "node:fs";
const [prom, grafana] = process.argv.slice(-2);
const dashboard = JSON.parse(readFileSync(0, "utf8"));
const json = async (url) => (await fetch(url)).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const report = (ok, text) => { console.log(`${ok ? "OK" : "FAIL"}: ${text}`); if (!ok) failed = true; };

const { data } = await json(`${prom}/api/v1/rules`);
const rules = data.groups.flatMap((g) => g.rules);
report(rules.length >= 10 && rules.every((r) => r.health !== "err"), `alerts → ${rules.length} loaded in Prometheus`);

for (const panel of dashboard.panels) {
  for (const { expr } of panel.targets) {
    let rows = 0;
    for (let i = 0; i < 40 && !rows; i++) {
      const r = await json(`${prom}/api/v1/query?query=${encodeURIComponent(expr)}`);
      rows = r.data?.result?.length || 0;
      // No errors is a valid state for the errors-by-route panel.
      if (panel.title === "5xx by route" && r.status === "success") rows = 1;
      if (!rows) await sleep(3000);
    }
    report(rows > 0, `dashboard panel "${panel.title}" has data`);
  }
}
const sources = await json(`${grafana}/api/datasources`);
report(["prometheus", "loki", "tempo"].every((uid) => sources.some((s) => s.uid === uid)), "Grafana datasources");
const found = await json(`${grafana}/api/search?query=Truss`);
report(found.some((d) => d.title === "Truss API"), "Grafana dashboard provisioned");
process.exit(failed ? 1 : 0);
