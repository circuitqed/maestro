import { useEffect, useRef } from 'react';

// Close a modal on Escape. The handler is read through a ref so a parent passing a
// fresh arrow function each render does not re-bind the listener every time.
export default function useEscape(onClose, enabled = true) {
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    if (!enabled) return undefined;
    // Capture phase, and marked handled: the open agent behind the dialog listens for
    // Esc too (the board overlay and the phone's TerminalModal close on it), and one
    // Esc closed both the dialog and the agent. They skip a defaultPrevented Esc.
    const onKey = (e) => {
      if (e.key === 'Escape' && ref.current) {
        e.preventDefault();
        ref.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [enabled]);
}
