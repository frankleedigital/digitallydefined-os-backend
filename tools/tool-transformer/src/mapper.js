import { parseHTML } from 'linkedom';

// Map generic HTML components to DigitallyDefined branded classes.
// Runs on a fragment wrapped in #__root__ so we can mutate and re-serialize.
const BTN_CLASSES = ['btn--primary', 'btn--secondary', 'btn--outline', 'btn--danger'];

export function mapComponents(html) {
  if (!html) return '';
  const { document } = parseHTML('<div id="__root__">' + html + '</div>');
  const root = document.getElementById('__root__');

  // h1 -> hero title (kept, but we add DD hero class so the template styles it)
  root.querySelectorAll('h1').forEach((el) => {
    el.classList.add('hero__title');
  });

  // blockquote -> callout box
  root.querySelectorAll('blockquote').forEach((el) => {
    const div = document.createElement('div');
    div.className = 'callout callout--orange';
    const inner = document.createElement('div');
    inner.className = 'callout__title';
    inner.textContent = 'Key Insight';
    div.appendChild(inner);
    div.appendChild(el); // move the original quote inside
    el.replaceWith(div);
  });

  // table -> widget wrapper
  root.querySelectorAll('table').forEach((el) => {
    const wrapper = document.createElement('div');
    wrapper.className = 'widget';
    el.parentNode.insertBefore(wrapper, el);
    wrapper.appendChild(el);
  });

  // any button -> .btn with a default variant
  root.querySelectorAll('button, a.btn, input[type=submit], input[type=button]').forEach((el) => {
    if (el.tagName && el.tagName.toUpperCase() === 'INPUT') {
      // keep as styled input? better: leave alone
      return;
    }
    el.classList.add('btn');
    const hasVariant = BTN_CLASSES.some((c) => el.classList.contains(c));
    if (!hasVariant) el.classList.add('btn--primary');
    // Make links clickable/standalone
    if (el.tagName && el.tagName.toUpperCase() === 'A') {
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noopener noreferrer');
    }
  });

  // strong/em -> keep semantic, add highlight where helpful
  root.querySelectorAll('em').forEach((el) => {
    if (!el.parentElement || !el.parentElement.classList.contains('dd-wordmark')) {
      el.classList.add('dd-emphasis');
    }
  });

  return root.innerHTML;
}
