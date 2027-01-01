import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
    },
    rules: {
      // Downgraded error -> warn (PR#9 review): MAVLink message fields are
      // dynamically shaped per msgid (codec decodes into a field bag), so
      // `any` is currently load-bearing at the protocol/UI boundary.
      // Typing is being tightened incrementally; keeping this a visible
      // warning (not off) tracks the remaining count. Every other rule
      // stays at its recommended severity (error) -- do not blanket-disable.
      '@typescript-eslint/no-explicit-any': 'warn',
      // React Compiler pattern rules downgraded to warn (PR#9 review):
      // this codebase intentionally mirrors latest state into refs for
      // MAVLink callbacks, syncs panel state in effects, and mutates
      // Leaflet objects. Those are reviewed patterns here, not compiler
      // targets; keeping them visible warnings tracks the count while
      // exhaustive-deps/rules-of-hooks stay error.
      'react-hooks/refs': 'warn',
      'react-hooks/immutability': 'warn',
      'react-hooks/set-state-in-effect': 'warn',
    },
  },
])
