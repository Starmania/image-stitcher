/** Viewport facts shared by layout decisions. */

/** Phone-sized screens get the full-width preview layout (see styles/mobile.css). */
export const isNarrow = () => window.matchMedia('(max-width: 720px)').matches;

/** Device pixel ratio, capped: beyond 2 the extra canvas pixels cost more than they show. */
export const pixelRatio = () => Math.min(2, window.devicePixelRatio || 1);
