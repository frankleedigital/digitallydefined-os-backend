// dd-studio/server.mjs
// DigitallyDefined Studio — one local app, two clear jobs:
//   1) Brand up an existing tool  -> runs the Python migrator (preserves interactivity)
//   2) Build a new tool           -> runs the AIToolFactory (template-based, no API key)
// Run:  node dd-studio/server.mjs
// Then open http://localhost:4173

import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { execFile } from 'child_process';
import { promisify } from 'util';
import os from 'os';

const execFileP = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); // DigitallyDefinedClean
const SHELF = path.join(ROOT, 'digital-products', 'shelf', 'html-tools');
const MIGRATOR = path.join(ROOT, 'digital-products', 'design-system', 'migrate_digitallydefined.py');
const PORT = 4173;

const CATEGORIES = {
  calculators: 'Calculators & Planners',
  wealth_planning: 'Wealth & Real Estate',
  playbooks_guides: 'Playbooks & Guides',
  content_ai_systems: 'Content & AI Systems',
  legacy_os: 'Legacy OS',
};

// List every real shelf tool (skip template + generated subfolders)
function listTools() {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'generated' || e.name === 'archive' || e.name === 'backups') continue;
        walk(p);
      } else if (e.name.endsWith('.html') && e.name !== 'TEMPLATE_CANONICAL.html') {
        out.push(path.relative(SHELF, p));
      }
    }
  };
  walk(SHELF);
  return out.sort();
}

function readTool(rel) {
  return fs.readFileSync(path.join(SHELF, rel), 'utf8');
}

// Brand up a single file via the Python migrator (works on a folder of one).
async function migrateOne(fileHtml, title) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ddmig-'));
  const src = path.join(tmp, 'tool.html');
  fs.writeFileSync(src, fileHtml);
  await execFileP('python', [MIGRATOR, tmp], { timeout: 60000 });
  const out = fs.readFileSync(src, 'utf8');
  // cleanup tmp (keep nothing sensitive)
  fs.rmSync(tmp, { recursive: true, force: true });
  return out;
}

// Save a migrated tool back into the shelf at the SAME relative path,
// after backing up the original with a timestamped .bak beside it.
function saveToShelf(rel, migratedHtml) {
  const abs = path.join(SHELF, rel);
  if (!abs.startsWith(SHELF)) throw new Error('Refusing to write outside shelf');
  if (!fs.existsSync(abs)) throw new Error(`File not found in shelf: ${rel}`);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backup = `${abs}.${stamp}.bak`;
  fs.copyFileSync(abs, backup);
  fs.writeFileSync(abs, migratedHtml, 'utf8');
  return { backup };
}

// Build a new tool via the AIToolFactory.
async function buildTool(prompt, category, filename) {
  const mod = await import(pathToFileURL(path.join(ROOT, 'tools', 'tool-factory', 'aiToolFactory.js')).href);
  const AIToolFactory = mod.default;
  const factory = new AIToolFactory();
  const res = await factory.createToolFromPrompt(prompt, category, filename);
  return res;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const send = (code, obj, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' });
    res.end(type === 'application/json' ? JSON.stringify(obj) : obj);
  };

  if (req.method === 'OPTIONS') return send(204, {});

  try {
    if (url.pathname === '/') {
      const html = fs.readFileSync(path.join(ROOT, 'dd-studio', 'ui.html'), 'utf8');
      return send(200, html, 'text/html');
    }

    if (url.pathname === '/api/tools') {
      return send(200, { tools: listTools() });
    }

    if (url.pathname === '/api/tool') {
      const { rel } = (await readBody(req));
      if (!rel) return send(400, { error: 'rel required' });
      return send(200, { html: readTool(rel) });
    }

    if (url.pathname === '/api/migrate') {
          const { html, name } = (await readBody(req));
          if (!html) return send(400, { error: 'html required' });
          const migrated = await migrateOne(html, name);
          return send(200, {
            original: html,
            migrated,
            changed: html !== migrated,
          });
        }

        if (url.pathname === '/api/save') {
          const { rel, migrated } = (await readBody(req));
          if (!rel || !migrated) return send(400, { error: 'rel and migrated required' });
          const { backup } = saveToShelf(rel, migrated);
          return send(200, { ok: true, saved: rel, backup });
        }

    if (url.pathname === '/api/build') {
      const { prompt, category, filename } = (await readBody(req));
      if (!prompt) return send(400, { error: 'prompt required' });
      const res = await buildTool(prompt, category || 'calculators', filename || undefined);
      return send(200, res);
    }

    return send(404, { error: 'not found' });
  } catch (e) {
    return send(500, { error: String(e.message || e) });
  }
});

function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

server.listen(PORT, () => {
  console.log(`\n  DigitallyDefined Studio running -> http://localhost:${PORT}\n`);
});
