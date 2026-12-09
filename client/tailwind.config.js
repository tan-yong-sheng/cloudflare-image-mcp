// Tailwind 3, not 4: the legacy page was built on Tailwind 2.2.19 and
// DESIGN.md's token table is expressed as CSS custom properties. v3 keeps the
// same utility semantics and the same default palette, so the ported
// markup renders identically; the version bump is a separate decision.
//
// The theme colors below are the DESIGN.md tokens, wired to the CSS custom
// properties that client/src/index.css defines (with their -rgb channel
// triplets). Without them Tailwind never emits `text-text`,
// `text-text-light`, `bg-background` or `border-border`, and those classes
// silently render with no color at all. The <alpha-value> placeholder keeps
// the slash modifiers (`bg-primary/10`, `border-border/60`) working, which
// is why the rgb triplets are used rather than the hex values.
const token = (name) => `rgb(var(--${name}-rgb) / <alpha-value>)`;

export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  // The legacy page toggled a "dark" class on <html>.
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        primary: token("primary"),
        "primary-light": token("primary-light"),
        "primary-dark": token("primary-dark"),
        secondary: token("secondary"),
        text: token("text"),
        "text-light": token("text-light"),
        background: token("background"),
        "card-bg": token("card-bg"),
        border: token("border"),
        success: token("success"),
        "success-strong": token("success-strong"),
        error: token("error"),
        warning: token("warning"),
        info: token("info"),
      },
    },
  },
  plugins: [],
};
