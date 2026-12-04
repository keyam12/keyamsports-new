// Reserved standalone marker emitted with blocked editorial copy. Inline
// mentions of HOLD in an ordinary story are not editorial instructions.
const HOLD_MARKER = /^[ \t]*(?:>[ \t]*)?(?:\*\*)?\[[ \t]*HOLD[ \t]*(?:[:\]]|$)/im;

export function hasEditorialHold(title = '', summary = ''): boolean {
  return HOLD_MARKER.test(title) || HOLD_MARKER.test(summary);
}
