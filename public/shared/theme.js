// KAMPUS appearance preferences (loaded early to avoid flash).
// Stored in localStorage under 'kampus_appearance'.
(function () {
  const KEY = 'kampus_appearance';
  const defaults = { theme: 'light', glass: true, blur: true, blurStrength: 22, glassTint: 72 };

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return { ...defaults };
      const parsed = JSON.parse(raw);
      return {
        theme: parsed.theme === 'dark' ? 'dark' : 'light',
        glass: parsed.glass !== false,
        blur: parsed.blur !== false,
        blurStrength: clamp(Number(parsed.blurStrength), 0, 40, defaults.blurStrength),
        glassTint: clamp(Number(parsed.glassTint), 40, 95, defaults.glassTint)
      };
    } catch (e) {
      return { ...defaults };
    }
  }

  function clamp(v, min, max, fallback) {
    return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
  }

  function save(prefs) {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  }

  function apply(prefs) {
    const root = document.documentElement;
    root.setAttribute('data-theme', prefs.theme);
    root.setAttribute('data-glass', prefs.glass ? 'on' : 'off');
    root.setAttribute('data-blur', prefs.blur ? 'on' : 'off');
    root.style.setProperty('--blur-strength', prefs.blurStrength + 'px');
    // glassTint controls surface opacity: higher = more solid/less transparent.
    // We expose as --glass-alpha for surfaces and --glass-alpha-strong for elevated ones.
    const a = prefs.glassTint / 100; // 0.40 - 0.95
    root.style.setProperty('--glass-alpha', a.toFixed(2));
    root.style.setProperty('--glass-alpha-strong', Math.min(0.96, a + 0.10).toFixed(2));
    root.style.setProperty('--glass-alpha-soft', Math.max(0.30, a - 0.08).toFixed(2));
    // a meta theme-color hint for mobile browsers
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
    }
    meta.content = prefs.theme === 'dark' ? '#121a1d' : '#f2f6f7';
  }

  const api = {
    defaults: { ...defaults },
    get() { return load(); },
    set(partial) {
      const next = { ...load(), ...partial };
      // normalize
      next.theme = next.theme === 'dark' ? 'dark' : 'light';
      next.glass = !!next.glass;
      next.blur = !!next.blur;
      next.blurStrength = clamp(Number(next.blurStrength), 0, 40, defaults.blurStrength);
      next.glassTint = clamp(Number(next.glassTint), 40, 95, defaults.glassTint);
      save(next);
      apply(next);
      window.dispatchEvent(new CustomEvent('kampus:appearance', { detail: { ...next } }));
      return next;
    },
    reset() {
      save({ ...defaults });
      apply({ ...defaults });
      window.dispatchEvent(new CustomEvent('kampus:appearance', { detail: { ...defaults } }));
      return { ...defaults };
    }
  };

  // Apply synchronously before paint.
  apply(load());
  window.KampusTheme = api;
})();
