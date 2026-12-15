/** Small DOM helpers shared by the UI modules. */

/** The first element matching `selector` inside `root`. */
export const $ = (selector, root = document) => root.querySelector(selector);

/** Every element matching `selector` inside `root`, as an array. */
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/**
 * Create an element.
 *
 * `attrs` keys: `class`, `text`, `html`, `style` (an object), `on<event>` (a listener), anything
 * else becomes an attribute (`true` sets it empty; `null`, `undefined` and `false` are skipped).
 * Children may be nodes, strings, nested arrays, or `null`/`false` (skipped).
 */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key === 'html') el.innerHTML = value;
    else if (key === 'style') Object.assign(el.style, value);
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    el.append(child.nodeType ? child : document.createTextNode(child));
  }
  return el;
}

/** Inline SVG icons used by the panels. */
export const ICONS = {
  close: '<svg viewBox="0 0 12 12"><path d="M2 2l8 8M10 2l-8 8"/></svg>',
  trash: '<svg viewBox="0 0 20 20"><path d="M4 6h12M8 6V4h4v2M6 6l1 11h6l1-11"/></svg>',
  target:
    '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="6"/><path d="M10 1v5M10 14v5M1 10h5M14 10h5"/></svg>',
  handle: '<svg viewBox="0 0 20 20"><path d="M5 6h10M5 10h10M5 14h10"/></svg>',
  up: '<svg viewBox="0 0 20 20"><path d="m5 12 5-5 5 5"/></svg>',
  down: '<svg viewBox="0 0 20 20"><path d="m5 8 5 5 5-5"/></svg>',
};
