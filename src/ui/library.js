/** The Images panel: every image added, with how often each is used in the layout. */
import { addToLayout, removeFromLibrary } from '../features/placement.js';
import { state } from '../model/state.js';
import { $, h, ICONS } from '../util/dom.js';

export function renderLibrary() {
  const uses = new Map();
  for (const item of state.items) uses.set(item.imageId, (uses.get(item.imageId) || 0) + 1);
  $('#thumbs').replaceChildren(...state.order.map((id) => thumbnail(id, uses.get(id) || 0)));
  $('#libHint').textContent = state.order.length
    ? 'Double-click an image to add it to the layout again.'
    : 'Images you add appear here.';
}

function thumbnail(id, uses) {
  const image = state.images.get(id);
  return h(
    'li',
    {
      class: 'thumb' + (uses ? ' is-used' : ''),
      tabindex: '0',
      title: `${image.name}\n${image.w} × ${image.h} px\nDouble-click or press Enter to add it again`,
      ondblclick: () => addToLayout([id]),
      onkeydown: (event) => {
        if (event.key === 'Enter') addToLayout([id]);
      },
    },
    h('img', { src: image.url, alt: image.name }),
    uses
      ? h('span', { class: 'uses', title: `Used ${uses}× in the layout`, text: String(uses) })
      : null,
    h('button', {
      class: 'rm',
      'aria-label': `Remove ${image.name}`,
      title: 'Remove from images and layout',
      html: ICONS.close,
      onclick: (event) => {
        event.stopPropagation();
        removeFromLibrary(id);
      },
    }),
  );
}
