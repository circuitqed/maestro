/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    // `md` is the desktop layout, and it is the exact complement of COMPACT_QUERY in
    // src/hooks/useMediaQuery.js: >=768px, except a touch screen under 1024px (an
    // unfolded foldable, a tablet in portrait), which gets the phone layout so every
    // md: class agrees with the JS that picks the modal over the side panel. Order
    // matters: Tailwind emits screens in this order, so md stays between sm and lg.
    screens: {
      // Room for more than a folded phone: the Duo unfolded upright is 626px. (min-[..]
      // variants do not work here: Tailwind drops them when a screen is a raw query.)
      roomy: '600px',
      sm: '640px',
      md: { raw: '(min-width: 1024px), (min-width: 768px) and (pointer: fine), (min-width: 768px) and (pointer: none)' },
      lg: '1024px',
      xl: '1280px',
      '2xl': '1536px',
    },
    extend: {
      colors: {
        primary: {
          50: '#f5f3ff',
          100: '#ede9fe',
          200: '#ddd6fe',
          300: '#c4b5fd',
          400: '#a78bfa',
          500: '#8b5cf6',
          600: '#7c3aed',
          700: '#6d28d9',
          800: '#5b21b6',
          900: '#4c1d95',
        },
      },
    },
  },
  plugins: [],
};
