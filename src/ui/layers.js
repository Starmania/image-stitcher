/**
 * The Layers list: first to last in row and column modes, top to bottom of the stack in free
 * mode. Reorder by dragging a row's handle (mouse or touch) or with its arrows; up in the list
 * is always up on screen.
 */
import { moveTo } from '../features/placement.js';
import { imageOf, state } from '../model/state.js';
import { $, $$, h, ICONS } from '../util/dom.js';
import { select } from './render.js';

/** Short text for how well an item matched its neighbour. */
function matchText(item) {
  if (!item.match) return '';
  return item.match.ratio == null ? 'no match' : `${Math.round(item.match.ratio * 100)}%`;
}

/** Items in list order (free mode lists the top of the stack first). */
const listed = () => (state.mode === 'free' ? state.items.slice().reverse() : state.items.slice());

export function renderLayers() {
  const list = $('#layers');
  $('#layersHint').hidden = state.items.length < 2;
  if (!state.items.length) {
    list.replaceChildren(
      h('p', { class: 'empty-list', text: 'Placed images show up here, first to last.' }),
    );
    return;
  }
  const shown = listed();
  list.replaceChildren(...shown.map((item, position) => layerRow(item, position, shown.length)));
}

function layerRow(item, position, count) {
  const image = imageOf(item);
  const match = matchText(item);
  const noMatch = item.match?.ratio == null;
  const selectButton = h(
    'button',
    {
      class: 'row' + (item.id === state.sel ? ' is-sel' : ''),
      title: image.name,
      onclick: () => select(item.id),
    },
    h('span', { class: 'num', text: String(state.items.indexOf(item) + 1) }),
    h('img', { class: 'mini', src: image.url, alt: '' }),
    h('span', { class: 'name', text: image.name }),
    match
      ? h('span', {
          class: 'badge' + (noMatch ? ' bad' : ''),
          text: match,
          title: noMatch
            ? 'No overlap found; placed next to the previous image'
            : 'How well the overlap matches',
        })
      : null,
  );
  const handle = h('span', {
    class: 'handle',
    title: 'Drag to change the order',
    'aria-hidden': 'true',
    html: ICONS.handle,
  });
  handle.addEventListener('pointerdown', (event) => startRowDrag(event, item));
  const arrow = (delta, label, icon, disabled) =>
    h('button', {
      class: 'arrow',
      'aria-label': `${label} ${image.name}`,
      title: label,
      disabled,
      html: icon,
      onclick: () => moveToPosition(item, position + delta),
    });
  return h(
    'li',
    { class: 'layer', 'data-id': item.id },
    handle,
    selectButton,
    h(
      'span',
      { class: 'arrows' },
      arrow(-1, 'Move up', ICONS.up, position === 0),
      arrow(1, 'Move down', ICONS.down, position === count - 1),
    ),
  );
}

/** Put `item` at `position` of the list as shown. */
function moveToPosition(item, position) {
  const count = state.items.length;
  if (position < 0 || position >= count) return;
  moveTo(item, state.mode === 'free' ? count - 1 - position : position);
}

/** Drag a row by its handle; a line shows where it will land. */
function startRowDrag(event, item) {
  if (event.button !== 0) return;
  event.preventDefault();
  const list = $('#layers');
  const row = list.querySelector(`[data-id="${item.id}"]`);
  row.setPointerCapture?.(event.pointerId);
  row.classList.add('dragging');
  let target = null;

  const onMove = (moveEvent) => {
    // Final position = how many other rows have their middle above the pointer.
    const others = $$('li.layer', list).filter((other) => other !== row);
    target = others.filter((other) => {
      const box = other.getBoundingClientRect();
      return moveEvent.clientY > box.top + box.height / 2;
    }).length;
    others.forEach((other, k) => {
      other.classList.toggle('drop-before', k === target);
      other.classList.toggle('drop-after', target === others.length && k === others.length - 1);
    });
  };
  const onEnd = () => {
    row.removeEventListener('pointermove', onMove);
    row.removeEventListener('pointerup', onEnd);
    row.removeEventListener('pointercancel', onEnd);
    $$('li.layer', list).forEach((other) =>
      other.classList.remove('drop-before', 'drop-after', 'dragging'),
    );
    if (target != null) moveToPosition(item, target);
  };
  row.addEventListener('pointermove', onMove);
  row.addEventListener('pointerup', onEnd);
  row.addEventListener('pointercancel', onEnd);
}
