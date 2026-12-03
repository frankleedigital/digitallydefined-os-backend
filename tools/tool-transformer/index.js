#!/usr/bin/env node
// /tools/tool-transformer/index.js
// dd-transform: transform arbitrary HTML into DigitallyDefined-branded tools.
// Usage: node index.js <input.html> [output.html]
//   - if output omitted, writes <input>.branded.html next to input
//   - if input is "-", reads stdin and writes stdout
// Options:
//   --title "My Title"   override <title>
//   --no-footer          omit the DD footer

import fs from 'fs';
import path from 'path';
import { parseAndClean, extractBody, extractTitle } from './src/parser.js';
import { mapComponents } from './src/mapper.js';

const BRAND_MARK = 'DD-MIGRATED:1.0.0';

// The DD wrapper: fonts, root tokens, brandbar CSS, and a footer.
// Content is injected inside <main class="wrap">.
const TEMPLATE = `<!DOCTYPE html>
<html lang="en">
<head>
  <!-- {{BRAND_MARK}} -->
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>{{TITLE}}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;700&family=Inter:wght@700;800;900&display=swap" rel="stylesheet">
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
html{-webkit-font-smoothing:antialiased}
body{min-height:100dvh;font-family:'DM Sans',sans-serif;font-size:16px;line-height:1.6;background:#FFFFC9;color:#111111}
:root{
  --or:#F18B25;
  --bl:#47B7D4;
  --rd:#961A0E;
  --dk:#111111;
  --bdr:1px solid #111111;
  --sh:none;
}
.wrap{max-width:1100px;margin:0 auto;padding:2rem 1.25rem 4rem}
/* NAV */
nav{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #111111;padding-bottom:1.5rem;margin-bottom:3rem;flex-wrap:wrap;gap:1rem}
.dd-logo{display:flex;align-items:center;gap:.6rem}
.dd-logo-name{font-family:'Inter',sans-serif;font-weight:800;font-size:1.1rem;letter-spacing:-.04em;line-height:1;border:1px solid #111111;background:#FFFFC9;padding:.5rem .75rem}
.dd-logo-name em{color:#F18B25;font-style:italic}
.dd-logo-sub{font-size:.6rem;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:#5F5F5F;margin-top:2px}
.dd-badge{font-size:.65rem;font-weight:700;letter-spacing:.15em;text-transform:uppercase;border:1px solid #111111;background:#fff;padding:.35rem .75rem}
.dd-privacy{margin-top:.5rem;width:100%;font-size:.65rem;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#5F5F5F;text-align:center}
/* HERO */
.hero{text-align:center;margin-bottom:3rem}
.hero h1,.hero__title{font-family:'Inter',sans-serif;font-weight:800;font-size:clamp(2.5rem,6vw,4.5rem);letter-spacing:-.03em;text-transform:uppercase;line-height:1;color:#111111}
.hero h1 span,.hero__title span{color:#F18B25}
.hero-sub{font-size:.8rem;font-weight:700;letter-spacing:.15em;text-transform:uppercase;color:#47B7D4;margin-top:.75rem}
.hero-privacy{font-size:.65rem;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#5F5F5F;margin-top:.5rem}
/* ORIENTATION / CALLOUT */
.orient{border-left:4px solid #F18B25;padding:.75rem 1.25rem;background:#fff;margin-bottom:2rem}
.orient p{font-size:.85rem;font-weight:500;color:#111111;line-height:1.6;max-width:600px}
.callout{background:#fff;border:1px solid #111111;padding:1.5rem;margin:1.5rem 0}
.callout--orange{border-left:4px solid #F18B25}
.callout__title{font-family:'Inter',sans-serif;font-weight:800;font-size:.8rem;letter-spacing:.12em;text-transform:uppercase;color:#F18B25;margin-bottom:.5rem}
.callout p{font-size:.9rem;color:#111111;line-height:1.6}
/* CARDS / GRID */
.card{background:#fff;border:1px solid #111111;padding:1.75rem;margin-bottom:1.5rem}
.card h1,.card h2,.card h3{font-family:'Inter',sans-serif;text-transform:uppercase;letter-spacing:.04em}
.card h1{font-size:1.5rem;margin-bottom:.75rem}
.card h2{font-size:1.2rem;margin-bottom:.5rem}
.card h3{font-size:1rem;margin-bottom:.5rem}
.card p{font-size:.9rem;line-height:1.6;color:#111111}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:1.5rem}
/* TABLES / WIDGET */
.widget{overflow-x:auto;margin:1.5rem 0;background:#fff;border:1px solid #111111}
table{width:100%;border-collapse:collapse}
th,td{padding:.75rem 1rem;border-bottom:1px solid #111111;text-align:left;font-size:.85rem}
th{font-family:'Inter',sans-serif;font-weight:800;text-transform:uppercase;letter-spacing:.08em;font-size:.7rem;background:#F18B25;color:#fff}
tr:last-child td{border-bottom:none}
/* BUTTONS */
.btn{display:inline-block;font-family:'Inter',sans-serif;font-weight:800;font-size:.8rem;letter-spacing:.08em;text-transform:uppercase;text-decoration:none;color:#fff;background:#F18B25;border:1px solid #111111;padding:.9rem 1.75rem;cursor:pointer;margin:.5rem .5rem .5rem 0}
.btn:hover{background:#D97A1F}
.btn--secondary{background:#47B7D4;color:#111111}
.btn--outline{background:#fff;color:#111111}
.btn--danger{background:#961A0E;color:#fff}
/* LINKS */
a{color:#F18B25;text-decoration:underline}
/* EMPHASIS / WORDMARK */
.dd-emphasis{color:#F18B25;font-style:italic}
em{color:#F18B25;font-style:italic}
/* CTA */
.cta{margin:3rem 0 1rem;text-align:center}
.cta h2{font-family:'Inter',sans-serif;font-size:1.5rem;text-transform:uppercase;letter-spacing:-.02em;margin-bottom:.75rem}
.cta p{font-size:.95rem;max-width:600px;margin:0 auto 1.25rem;color:#111111}
/* FOOTER */
footer{margin-top:4rem;border-top:1px solid #111111;padding-top:1.5rem;text-align:center;font-size:.8rem;color:#111111}
footer a{color:#F18B25;text-decoration:none;font-weight:700}
/* UTILITY */
.dd-muted{color:#5F5F5F;font-size:.85rem}
.dd-orange{color:#F18B25}
</style>
</head>
<body>
<div class="wrap">
  <nav>
    <div class="dd-logo">
      <div class="dd-logo-name">DIGITALLY<em>DEFINED</em></div>
      <div class="dd-logo-sub">Digital Real Estate Group</div>
    </div>
    <div class="dd-badge">DigitallyDefined</div>
    <p class="dd-privacy">We do not track you. Ever.</p>
  </nav>

  <header class="hero">
    <h1 class="hero__title">{{H1}}</h1>
    <p class="hero-sub">DigitallyDefined &mdash; Built for Independent Owners</p>
  </header>

  {{CONTENT}}

  <div class="cta">
    <h2>Ready to Own Your Power?</h2>
    <p>You've seen the numbers. Now take the next step with the full DigitallyDefined toolkit.</p>
    <a href="https://shop.digitallydefined.store" class="btn" target="_blank" rel="noopener noreferrer">Shop on Gumroad</a>
    <a href="https://facebook.com/groups/digitallydefind" class="btn btn--secondary" target="_blank" rel="noopener noreferrer">Join the Community</a>
  </div>
</div>
{{FOOTER}}
</body>
</html>
`;

function buildOutput(content, title, { withFooter = true } = {}) {
  // Pull the first h1 if present; otherwise use the title
  const h1Match = content.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1 = h1Match ? h1Match[1].replace(/<[^>]+>/g, '') : (title || 'DigitallyDefined Tool');

  const footer = withFooter
    ? `<footer>&copy; 2026 <a href="https://shop.digitallydefined.store" target="_blank" rel="noopener noreferrer">DIGITALLY<em style="color:#F18B25;font-style:italic">DEFINED</em></a> &mdash; Digital Real Estate Group &mdash; All Rights Reserved</footer>`
    : '';

  return TEMPLATE
    .replace('{{BRAND_MARK}}', BRAND_MARK)
    .replace('{{TITLE}}', escapeHtml(title || h1))
    .replace('{{H1}}', escapeHtml(h1))
    .replace('{{CONTENT}}', content)
    .replace('{{FOOTER}}', footer);
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
    console.log(`
dd-transform — transform arbitrary HTML into DigitallyDefined-branded tools

Usage:
  node index.js <input.html> [output.html]
  node index.js - < input.html > output.html        # stdin -> stdout
  cat input.html | node index.js - > output.html

Options:
  --title "My Title"   override <title>
  --no-footer          omit the DD footer

Example:
  node index.js ./old-tool.html ./old-tool.branded.html
`);
    process.exit(0);
  }

  const input = args[0];
  let output = args[1];
  const titleArg = args.find((a, i) => a === '--title' ? args[i + 1] : false) && args[args.indexOf('--title') + 1];
  const noFooter = args.includes('--no-footer');

  let html;
  if (input === '-') {
    html = fs.readFileSync(0, 'utf8'); // stdin
  } else {
    if (!fs.existsSync(input)) {
      console.error(`Error: input file not found: ${input}`);
      process.exit(1);
    }
    html = fs.readFileSync(input, 'utf8');
    if (!output) output = input.replace(/\.html?$/i, '') + '.branded.html';
  }

  // Extract + clean + map
  const bodyHtml = extractBody(html);
  const cleaned = parseAndClean(bodyHtml);
  const mapped = mapComponents(cleaned);
  const title = titleArg || extractTitle(html) || 'DigitallyDefined Tool';

  const out = buildOutput(mapped, title, { withFooter: !noFooter });

  if (input === '-') {
    process.stdout.write(out);
  } else {
    fs.writeFileSync(output, out, 'utf8');
    const kb = (Buffer.byteLength(out, 'utf8') / 1024).toFixed(1);
    console.log(`[dd-transform] branded -> ${output} (${kb} KB)`);
  }
}

main().catch((err) => {
  console.error('dd-transform error:', err.message);
  process.exit(1);
});
