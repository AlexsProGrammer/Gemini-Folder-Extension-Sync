/**
 * Closed shadow roots for the extension's UI: `host.shadowRoot` is `null` for
 * page scripts, so the references are kept here. This makes access harder but
 * is not a security boundary by itself.
 */
const roots = new WeakMap<Element, ShadowRoot>();

export function attachClosedShadow(host: Element): ShadowRoot {
  const existing = roots.get(host);
  if (existing) return existing;
  const shadow = host.attachShadow({ mode: 'closed' });
  roots.set(host, shadow);
  return shadow;
}

export function getClosedShadow(host: Element): ShadowRoot | undefined {
  return roots.get(host);
}

/**
 * The host with this id, unless it was left behind by an earlier content script
 * (extension update): its closed root cannot be reached, so it is removed.
 */
export function findOwnHost(id: string): HTMLElement | null {
  const host = document.getElementById(id);
  if (host && !roots.has(host)) {
    host.remove();
    return null;
  }
  return host;
}

/**
 * Tells a `document` listener whether an event started inside an element of a
 * closed shadow root: `composedPath()` stops at the host there. The element's
 * own listener runs before the bubbling `document` listener.
 */
export function trackEventsInside(
  element: Element,
  type: string,
  signal?: AbortSignal
): (event: Event) => boolean {
  const seen = new WeakSet<Event>();
  element.addEventListener(type, (event) => seen.add(event), { signal });
  return (event) => seen.has(event);
}
