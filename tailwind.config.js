import animate from 'tailwindcss-animate'

// Tailwind 3.4 keeps the existing Safari 15 build target. Prefix utilities and theme
// variables so shadcn components can be adopted alongside the existing window CSS.
export default {
  content: ['./src/window/ui/**/*.{html,ts,tsx}'],
  darkMode: 'media',
  prefix: 'ui-',
  corePlugins: { preflight: false },
  theme: {
    extend: {
      colors: {
        border: 'hsl(var(--ui-border) / <alpha-value>)',
        input: 'hsl(var(--ui-input) / <alpha-value>)',
        ring: 'hsl(var(--ui-ring) / <alpha-value>)',
        background: 'hsl(var(--ui-background) / <alpha-value>)',
        foreground: 'hsl(var(--ui-foreground) / <alpha-value>)',
        primary: { DEFAULT: 'hsl(var(--ui-primary) / <alpha-value>)', foreground: 'hsl(var(--ui-primary-foreground) / <alpha-value>)' },
        secondary: { DEFAULT: 'hsl(var(--ui-secondary) / <alpha-value>)', foreground: 'hsl(var(--ui-secondary-foreground) / <alpha-value>)' },
        destructive: { DEFAULT: 'hsl(var(--ui-destructive) / <alpha-value>)', foreground: 'hsl(var(--ui-destructive-foreground) / <alpha-value>)', fill: 'hsl(var(--ui-destructive-fill) / <alpha-value>)', 'fill-hover': 'hsl(var(--ui-destructive-fill-hover) / <alpha-value>)' },
        muted: { DEFAULT: 'hsl(var(--ui-muted) / <alpha-value>)', foreground: 'hsl(var(--ui-muted-foreground) / <alpha-value>)' },
        accent: { DEFAULT: 'hsl(var(--ui-accent) / <alpha-value>)', foreground: 'hsl(var(--ui-accent-foreground) / <alpha-value>)' },
        popover: { DEFAULT: 'hsl(var(--ui-popover) / <alpha-value>)', foreground: 'hsl(var(--ui-popover-foreground) / <alpha-value>)' },
        card: { DEFAULT: 'hsl(var(--ui-card) / <alpha-value>)', foreground: 'hsl(var(--ui-card-foreground) / <alpha-value>)' },
      },
      borderRadius: {
        DEFAULT: 'var(--ui-radius)',
        lg: 'var(--ui-radius)',
        md: 'calc(var(--ui-radius) - 2px)',
        sm: 'calc(var(--ui-radius) - 4px)',
      },
    },
  },
  plugins: [animate],
}
