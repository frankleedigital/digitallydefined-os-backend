import { parseHTML } from 'linkedom';

// Strip scripts, styles, and inline attributes so the DD template can own the look
export function parseAndClean(html) {
  if (!html) return '';
  const { document } = parseHTML('<div id="__root__">' + String(html) + '</div>');
  const root = document.getElementById('__root__');

  // Remove script/style/link/meta/iframe/noscript from anywhere in the fragment
  root.querySelectorAll('script, style, link, meta, noscript, iframe, form, input, select, textarea, button').forEach((el) => {
    if (el.tagName && el.tagName.toUpperCase() === 'FORM') el.remove();
    else if (el.tagName && el.tagName.toUpperCase() === 'BUTTON') {
      // keep button text but neutralize it as an interactive element (mapped later)
    } else el.remove();
  });

  // Remove all inline styles and event handlers + class names (template owns styling)
  root.querySelectorAll('*').forEach((el) => {
    el.removeAttribute('style');
    for (const attr of [...el.attributes]) {
      if (attr.name.startsWith('on') || attr.name === 'class' || attr.name === 'id' || attr.name === 'style') {
        el.removeAttribute(attr.name);
      }
    }
  });

  // Keep images, text, links, headings, lists, tables
  return root.innerHTML || '';
}

export function extractTitle(html) {
  const m = String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].trim() : '';
}

export function extractBody(html) {
  // Prefer <body> if present, otherwise treat the whole thing as body content
  const m = String(html).match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (m) return m[1];
  // Strip doctype/head if it looks like a full document
  let s = String(html);
  s = s.replace(/<!DOCTYPE[^>]*>/i, '');
  s = s.replace(/<html[^>]*>([\s\S]*?)<\/html>/i, '$1');
  return s;
}
