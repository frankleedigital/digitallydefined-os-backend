// api/models.js
// Handles:
//   GET  /api/models
//   POST /api/set-model
//   GET  /api/active-model

import {
  handleGetModels,
  handleSetModel,
  handleGetActiveModel,
} from "../src/routes/setModel.js";

const ALLOWED_ORIGINS = [
  "https://dashboard.digitallydefined.agency",
  "https://digitallydefined.online",
  "https://www.digitallydefined.online",
  "http://localhost:3000",
  "http://localhost:3001",
  "http://localhost:5173",
  "http://localhost:4173",
];

function resolveCorsOrigin(req) {
  const origin = req.headers && req.headers.origin;

  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    return origin;
  }

  return "https://dashboard.digitallydefined.agency";
}

export default async function handler(req, res) {
  const corsOrigin = resolveCorsOrigin(req);

  res.setHeader("Access-Control-Allow-Origin", corsOrigin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, x-api-key, apikey, x-user-id"
  );
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Vary", "Origin");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const action = String(req.query?.action || "").toLowerCase();

  if (req.method === "POST" || action === "set") {
    return handleSetModel(req, res);
  }

  if (action === "active") {
    return handleGetActiveModel(req, res);
  }

  if (req.method !== "GET") {
    return res.status(405).json({
      ok: false,
      error: "Method not allowed",
    });
  }

  return handleGetModels(req, res);
}