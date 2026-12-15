import forms from '@tailwindcss/forms';
import typography from '@tailwindcss/typography';

const staticSafelist = [
  // Toast color variants (built at runtime in public/app.js)
  'text-green-500', 'bg-green-100', 'dark:bg-gray-800', 'dark:text-green-400',
  'text-red-500', 'bg-red-100', 'dark:text-red-400',
  'text-blue-500', 'bg-blue-100', 'dark:text-blue-400',
  // Status badge tones chosen at runtime (public/app.js, labels.js statusBadge)
  'badge-ok', 'badge-warn', 'badge-bad', 'badge-info', 'badge-muted',
];
const generatedSafelist = [];

export default {
  darkMode: 'class',
  content: [
    './src/server/views/**/*.ejs',
    './src/server/public/**/*.js',
    './src/**/*.js',
  ],
  safelist: Array.from(new Set([...(staticSafelist || []), ...(generatedSafelist || [])])),
  theme: {
    extend: {
      colors: {
        brand: {
          DEFAULT: '#1d4ed8',
          light: '#3b82f6',
          dark: '#1e40af',
        },
      },
    },
  },
  plugins: [forms, typography],
};
