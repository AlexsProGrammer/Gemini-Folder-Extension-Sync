export const SPA_NAVIGATION_EVENT = 'gp-spa-navigation';

/**
 * Subscribes to MAIN-world SPA route transitions (dispatched by `pageBridge.js`
 * on `history.pushState`/`replaceState`) as well as `popstate` and `hashchange`.
 * Returns an unsubscribe function.
 */
export function onSpaNavigation(callback: (href: string) => void): () => void {
  // The SPA event comes from the page's world, so only its timing is used:
  // the address is always read from `window.location`.
  const handleWindowNav = () => {
    callback(window.location.href);
  };

  window.addEventListener(SPA_NAVIGATION_EVENT, handleWindowNav);
  window.addEventListener('popstate', handleWindowNav);
  window.addEventListener('hashchange', handleWindowNav);

  return () => {
    window.removeEventListener(SPA_NAVIGATION_EVENT, handleWindowNav);
    window.removeEventListener('popstate', handleWindowNav);
    window.removeEventListener('hashchange', handleWindowNav);
  };
}
