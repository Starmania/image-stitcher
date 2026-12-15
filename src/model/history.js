/**
 * Undo and redo.
 *
 * An entry is one of:
 *   { type: 'state', data }                  a JSON snapshot of mode, items and selection
 *   { type: 'mask', itemId, rect, data }     the pixels of part of an item's mask
 *   { type: 'group', entries }               several entries undone together
 * Applying an entry restores it and returns its inverse, which goes on the other stack.
 *
 * The rest of the app reacts through hooks (see `configureHistory`), so this module does not
 * depend on the UI.
 */
import { masks, state } from './state.js';

const MAX_ENTRIES = 150;
const past = [];
let future = [];
/** While an operation runs, mask edits collect here instead of becoming separate entries. */
let collecting = null;

const hooks = {
  /** A mask was restored: redraw that item. */
  onMaskRestored: (/* itemId */) => {},
  /** The stacks changed: update undo/redo buttons. */
  onStackChanged: () => {},
  /** An operation ended: refresh anything derived from masks. */
  onOperationEnd: () => {},
};

/** Set the reactions to history events (see `hooks`). */
export function configureHistory(handlers) {
  Object.assign(hooks, handlers);
}

/** The undoable part of the state, serialised. */
export const snapshot = () =>
  JSON.stringify({ mode: state.mode, items: state.items, sel: state.sel });

/** Add an entry to undo, clearing redo. */
export function record(entry) {
  past.push(entry);
  if (past.length > MAX_ENTRIES) past.shift();
  future = [];
  hooks.onStackChanged();
}

/** Record the current state, before a change. */
export const recordState = () => record({ type: 'state', data: snapshot() });

/** Record a mask edit, as part of the running operation if there is one. */
export const recordMask = (entry) => (collecting ? collecting.push(entry) : record(entry));

/**
 * Run an async change as one undo step: the state before it (`before`, default now), plus any
 * mask edits it makes.
 */
export async function operation(change, before = null) {
  const entries = [{ type: 'state', data: before ?? snapshot() }];
  collecting = entries;
  try {
    await change();
  } finally {
    collecting = null;
    record(entries.length === 1 ? entries[0] : { type: 'group', entries });
    hooks.onOperationEnd();
  }
}

/**
 * Start collecting changes for an interactive session (the seam view); returns the entries.
 * End with `stopCollecting`, then `record` the group or `apply` it to cancel.
 */
export function startCollecting() {
  collecting = [{ type: 'state', data: snapshot() }];
  return collecting;
}

export function stopCollecting() {
  collecting = null;
}

/** Restore an entry; returns its inverse. */
export function apply(entry) {
  if (entry.type === 'group') {
    return { type: 'group', entries: entry.entries.slice().reverse().map(apply) };
  }
  if (entry.type === 'state') {
    const inverse = { type: 'state', data: snapshot() };
    const saved = JSON.parse(entry.data);
    state.mode = saved.mode;
    state.items = saved.items;
    state.sel = saved.sel;
    // An undo can bring back images that were removed from the library.
    for (const item of state.items) {
      if (!state.order.includes(item.imageId)) state.order.push(item.imageId);
    }
    return inverse;
  }
  const ctx = masks.get(entry.itemId).getContext('2d');
  const { x, y, w, h } = entry.rect;
  const inverse = { ...entry, data: ctx.getImageData(x, y, w, h) };
  ctx.putImageData(entry.data, x, y);
  hooks.onMaskRestored(entry.itemId);
  return inverse;
}

/** Undo the last entry; returns whether there was one. */
export function undo() {
  const entry = past.pop();
  if (!entry) return false;
  future.push(apply(entry));
  hooks.onStackChanged();
  return true;
}

/** Redo the last undone entry; returns whether there was one. */
export function redo() {
  const entry = future.pop();
  if (!entry) return false;
  past.push(apply(entry));
  hooks.onStackChanged();
  return true;
}

export const canUndo = () => past.length > 0;
export const canRedo = () => future.length > 0;
