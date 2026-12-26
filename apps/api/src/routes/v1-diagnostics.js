import express from "express";
import { apiKeyAuth, requireServiceRole } from "../lib/api-keys.js";
import { router as sqlRouter } from "./sql.js";
import { rlsAdvisor } from "./advisor.js";

// Database health over /v1, for agents and scripts holding a service_role key.
// These reuse the dashboard's own handlers, so both always report the same numbers.

export const router = express.Router();

const ALIASES = {
  "/v1/diagnostics/connections": "/api/sql/connection-inspector",
  "/v1/diagnostics/locks": "/api/sql/locks",
  "/v1/diagnostics/slow-queries": "/api/sql/slow-queries",
  "/v1/diagnostics/tables": "/api/sql/autovacuum",
  "/v1/advisors/security": "/api/sql/advisors/security",
  "/v1/advisors/performance": "/api/sql/advisors/performance",
};

const forwardTo = (target) => (req, res, next) => {
  req.url = target;
  sqlRouter(req, res, next);
};

for (const [path, target] of Object.entries(ALIASES)) {
  router.get(path, apiKeyAuth, requireServiceRole, forwardTo(target));
}
router.post("/v1/sql/explain", apiKeyAuth, requireServiceRole, forwardTo("/api/sql/explain"));
router.get("/v1/advisors/rls", apiKeyAuth, requireServiceRole, rlsAdvisor);
