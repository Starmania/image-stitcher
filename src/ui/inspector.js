/** The Selection panel: details and actions for the selected item, or tips when none. */
import { currentPairs, preferItem, visibleSections } from '../features/differences.js';
import { clearMask } from '../features/masks.js';
import { findBestPosition, moveInOrder, removeItem } from '../features/placement.js';
import { bbox, imageOf, isChain, itemById, masks, state } from '../model/state.js';
import { $, h, ICONS } from '../util/dom.js';

const ORDER_LABELS = {
  row: ['Move left', 'Move right'],
  column: ['Move up', 'Move down'],
  free: ['Send backward', 'Bring forward'],
};

const sectionsText = (n) => `${n} section${n > 1 ? 's' : ''} differ${n > 1 ? '' : 's'}`;

function legend() {
  return h(
    'div',
    { class: 'legend' },
    h('span', {}, h('i', { class: 'sw-top' }), 'Differs, the image on top shows'),
    h('span', {}, h('i', { class: 'sw-bot' }), 'Differs, the image underneath shows'),
  );
}

export function renderInspector() {
  const panel = $('#inspector');
  const item = state.sel ? itemById(state.sel) : null;
  panel.replaceChildren(...(item ? itemDetails(item) : nothingSelected()).filter(Boolean));
}

function nothingSelected() {
  const count = currentPairs().reduce((n, pair) => n + visibleSections(pair).length, 0);
  let intro = 'Add images and they line up where they overlap.';
  if (state.items.length) {
    intro = count
      ? `${sectionsText(count)} where images overlap. Click one to switch which image shows there.`
      : 'Click an image to see how it lines up with its neighbours.';
  }
  const tips = [
    'Coloured boxes are sections that differ between overlapping images. Click one to switch which image shows there.',
    'Drag an image to adjust it. It settles on the nearest match. Hold Alt to drop it exactly where you let go.',
    'Hide and Reveal paint on the selected image, so the one underneath shows through.',
    'Arrow keys nudge the selection by 1 px, or 10 px with Shift.',
    'V move, H hide, R reveal, [ ] brush size, D differences.',
  ];
  return [
    h('div', { class: 'sect-head' }, h('h2', { text: 'Selection' })),
    h(
      'div',
      { class: 'inspector-empty' },
      h('p', { text: intro }),
      state.items.length && count ? legend() : null,
      h('ul', { class: 'tips' }, ...tips.map((text) => h('li', { text }))),
    ),
  ];
}

function itemDetails(item) {
  const image = imageOf(item);
  const index = state.items.indexOf(item);
  const ref = item.match?.refId ? itemById(item.match.refId) : null;
  const box = bbox();
  const noMatch = item.match?.ratio == null;
  const overlapText = noMatch
    ? 'None found'
    : `${Math.round(item.match.ratio * 100)}% match${ref ? ` with ${imageOf(ref).name}` : ''}`;
  const [earlier, later] = ORDER_LABELS[state.mode];
  return [
    h(
      'div',
      { class: 'sect-head' },
      h('h2', { class: 'truncate', text: image.name, title: image.name }),
    ),
    h(
      'dl',
      { class: 'facts' },
      h('dt', { text: 'Size' }),
      h('dd', { text: `${image.w} × ${image.h} px` }),
      h('dt', { text: 'Position' }),
      h('dd', { text: `${item.x - box.x0}, ${item.y - box.y0}` }),
      item.match ? h('dt', { text: 'Overlap' }) : null,
      item.match
        ? h('dd', { class: noMatch ? 'match-bad' : 'match-good', text: overlapText })
        : null,
    ),
    ...differences(item),
    h(
      'div',
      { class: 'field' },
      h('span', { class: 'label', text: 'Order' }),
      h(
        'div',
        { class: 'btn-row' },
        h(
          'button',
          { class: 'btn', disabled: index === 0, onclick: () => moveInOrder(item, -1) },
          earlier,
        ),
        h(
          'button',
          {
            class: 'btn',
            disabled: index === state.items.length - 1,
            onclick: () => moveInOrder(item, 1),
          },
          later,
        ),
      ),
    ),
    h(
      'div',
      { class: 'btn-row' },
      h('button', {
        class: 'btn',
        html: ICONS.target + 'Find best position',
        disabled: isChain() ? index === 0 : state.items.length < 2,
        title: 'Search the whole overlap again, ignoring where it is now',
        onclick: () => findBestPosition(item),
      }),
      masks.has(item.id)
        ? h('button', { class: 'btn', onclick: () => clearMask(item) }, 'Show all of it')
        : null,
      h('button', {
        class: 'btn btn-danger',
        html: ICONS.trash + 'Remove',
        onclick: () => removeItem(item),
      }),
    ),
  ];
}

/** The sections this item differs in, per neighbour, with "use this / use the other". */
function differences(item) {
  const involved = currentPairs().filter(
    (pair) => (pair.topId === item.id || pair.bottomId === item.id) && visibleSections(pair).length,
  );
  if (!involved.length) return [];
  const list = h('div', { class: 'pairs' });
  for (const pair of involved) {
    const other = itemById(pair.topId === item.id ? pair.bottomId : pair.topId);
    const otherName = imageOf(other).name;
    list.append(
      h(
        'div',
        { class: 'pair' },
        h('p', { text: `${sectionsText(visibleSections(pair).length)} from ${otherName}` }),
        h(
          'div',
          { class: 'btn-row' },
          h(
            'button',
            { class: 'btn btn-small', onclick: () => preferItem(item, other, true) },
            'Use this image',
          ),
          h(
            'button',
            { class: 'btn btn-small', onclick: () => preferItem(item, other, false) },
            `Use ${otherName.length > 14 ? 'the other' : otherName}`,
          ),
        ),
      ),
    );
  }
  return [legend(), list];
}
