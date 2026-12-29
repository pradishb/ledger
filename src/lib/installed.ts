const matches = (mode: string) => matchMedia(`(display-mode: ${mode})`).matches;
/** Safari's own flag: true in an app opened from the iPhone Home Screen, whatever display mode it reports. */
const iosApp = () => (navigator as { standalone?: boolean }).standalone === true;

export function displayMode(): string {
  const mode = ['fullscreen', 'standalone', 'minimal-ui'].find(matches) ?? 'browser';
  return iosApp() ? `iOS app (${mode})` : mode;
}

/** Marks <html> when running as an installed app, for the phone shell's height in styles.css. */
export function markInstalled() {
  const root = document.documentElement;
  if (!iosApp() && !matches('standalone') && !matches('fullscreen')) return;
  root.classList.add('installed');
  // Only iOS under-reports the viewport. Skip it when the app has just part of the screen (iPad split view).
  const setHeight = () => {
    if (iosApp() && innerWidth === screen.width) root.style.setProperty('--app-h', `${screen.height}px`);
    else root.style.removeProperty('--app-h');
  };
  setHeight();
  addEventListener('resize', setHeight);
}
