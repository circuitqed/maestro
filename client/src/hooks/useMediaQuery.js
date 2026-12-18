import { useState, useEffect } from 'react';

function useMediaQuery(query) {
  const [matches, setMatches] = useState(() => {
    if (typeof window !== 'undefined') {
      return window.matchMedia(query).matches;
    }
    return false;
  });

  useEffect(() => {
    const mediaQuery = window.matchMedia(query);
    const handler = (e) => setMatches(e.matches);

    // Set initial value
    setMatches(mediaQuery.matches);

    // Listen for changes
    mediaQuery.addEventListener('change', handler);
    return () => mediaQuery.removeEventListener('change', handler);
  }, [query]);

  return matches;
}

export default useMediaQuery;

// The one definition of "compact" (phone-style) layout, shared with tailwind.config.js's
// `md` screen, which is its exact complement. Narrow screens are compact, and so is a
// touch screen under 1024px: an unfolded foldable (~890x626) or a tablet in portrait is
// too short and too fingery for the desktop split (8px resize handle, 24px buttons, no
// on-screen-keyboard tracking). Keep the two in step.
export const COMPACT_QUERY = '(max-width: 767px), (max-width: 1023px) and (pointer: coarse)';

export function useCompactLayout() {
  return useMediaQuery(COMPACT_QUERY);
}

// The part of "compact" wide enough for the agent list beside a conversation: the Duo
// unfolded in landscape, a tablet in portrait.
export const SPLIT_QUERY = '(min-width: 768px) and (max-width: 1023px) and (pointer: coarse)';
