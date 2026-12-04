// Text-field ergonomics shared by every input in the webview.

/**
 * Focusing selects the whole value, so typing replaces it. Works for keyboard focus and for a click:
 * the click's mouseup would otherwise collapse the selection to a caret. Later clicks place the caret as usual.
 */
export function selectOnFocus(input: HTMLInputElement) {
  let justFocused = false;
  input.addEventListener('focus', () => {
    input.select();
    justFocused = true;
    setTimeout(() => (justFocused = false), 300); // a keyboard focus has no mouseup to swallow
  });
  input.addEventListener('mouseup', (e) => {
    if (justFocused && input.selectionStart !== input.selectionEnd) e.preventDefault();
    justFocused = false;
  });
}

/** The same for inputs rendered later inside `root` (e.g. re-rendered popovers). */
export function selectOnFocusWithin(root: HTMLElement, selector: string) {
  const wired = new WeakSet<HTMLInputElement>();
  root.addEventListener('focusin', (e) => {
    const t = e.target as HTMLInputElement;
    if (!t.matches?.(selector) || wired.has(t)) return;
    wired.add(t);
    selectOnFocus(t);
    t.select(); // this focus happened before the listener existed
  });
}
