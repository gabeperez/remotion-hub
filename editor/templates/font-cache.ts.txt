// Studio and renders: load Google Fonts through the re.motion hub's disk cache
// (then straight from Google if the hub can't be reached), so a flaky or
// missing connection never fails a font with "TypeError: Failed to fetch".
//
// Imported first in the entry file: fonts start downloading as soon as the
// theme module is evaluated, so fetch must be wrapped before that.
const GOOGLE = /^https:\/\/fonts\.(gstatic|googleapis)\.com\//;

const install = () => {
  if (typeof window === "undefined" || typeof fetch !== "function") return false;
  const w = window as unknown as { __rbFontCache?: boolean };
  if (w.__rbFontCache) return true;
  w.__rbFontCache = true;
  const hub = /^(localhost|127\.0\.0\.1)$/.test(location.hostname)
    ? "http://127.0.0.1:4480"
    : location.origin;
  const original = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!GOOGLE.test(url)) return original(input, init);
    const cached = `${hub}/fontcache/${url.slice("https://".length)}`;
    return original(cached)
      .then((r) => (r.ok ? r : original(input, init)))
      .catch(() => original(input, init));
  };
  return true;
};

export const fontCache = install();
