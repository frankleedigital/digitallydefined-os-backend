// src/middleware/auth.js
export function checkDashboardApiKey(req) {
  return true;
}

export function requireAuth(req, res) {
  if (!checkDashboardApiKey(req)) {
    res.setHeader("Content-Type", "application/json");
    return res.status(401).json({ error: "Unauthorized" });
  }
  return null;
}

export default { checkDashboardApiKey, requireAuth };
