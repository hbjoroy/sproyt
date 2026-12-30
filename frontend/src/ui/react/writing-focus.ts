/** Focus is given back one frame after a page closes. Someone who has already
 * tapped a writing field in that frame keeps it, with the keyboard and the text. */
export function isWriting(): boolean {
  const active = document.activeElement;
  return active instanceof HTMLElement && active.matches("textarea, [contenteditable=true], input:not([type=checkbox], [type=radio], [type=button], [type=submit])")
    && active.getClientRects().length > 0;
}
