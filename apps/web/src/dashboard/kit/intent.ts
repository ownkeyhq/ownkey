const settleMs = 40;
let timer: number | undefined;

function cancel() {
  window.clearTimeout(timer);
}

/** Loads what a control opens once the pointer or focus rests on it, not when it only passes. */
function start(load: () => void, delay = settleMs) {
  cancel();
  timer = window.setTimeout(load, delay);
}

export function rowIntent(load: (() => void) | undefined) {
  if (!load) return {};
  return {
    onPointerEnter: () => start(load),
    onPointerLeave: cancel,
    onFocus: () => start(load, 0),
  };
}

/** Menu items take focus from the pointer too, so focus alone tells which one is meant. */
export function itemIntent(load: (() => void) | undefined) {
  return load ? { onFocus: () => start(load), onBlur: cancel } : {};
}
