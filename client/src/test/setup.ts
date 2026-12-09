import "@testing-library/jest-dom/vitest";
import { vi } from "vitest";

// jsdom does not implement matchMedia, which the theme provider consults
// when the operator has not chosen a theme. Without this the provider
// would take the optional-chaining path in production and the tests
// would not exercise the same branch a browser does.
if (!window.matchMedia) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

// jsdom's CSS.supports answers false for -webkit-text-security, which the
// KeySheet batch textarea consults to decide whether the eye toggle can
// mask. Answer like Chromium so the contract tests exercise the masked
// path a real browser takes; a test that needs the Firefox path stubs
// CSS.supports itself.
const supports = window.CSS?.supports?.bind(window.CSS);
if (window.CSS) {
  window.CSS.supports = (property: string, value?: string): boolean => {
    if (property === "-webkit-text-security") return true;
    return value === undefined
      ? supports?.(property) === true
      : supports?.(property, value) === true;
  };
}
