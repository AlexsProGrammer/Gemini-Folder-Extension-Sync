import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectPromptButton } from '../src/content/prompts/injector';

beforeEach(() => {
  // happy-dom has no layout.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, top: 0, left: 0, width: 40, height: 40, right: 40, bottom: 40
  } as DOMRect);
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

/** Built from the structure the selectors expect, not captured from Gemini. */
const composerArea = (label: string) => `
  <input-area-v2>
    <rich-textarea><div contenteditable="true" role="textbox"></div></rich-textarea>
    <div class="leading-actions-wrapper"><button aria-label="${label}"></button></div>
  </input-area-v2>`;

describe('prompt button', () => {
  // The module keeps one button, so each case replaces the whole input area.
  it.each([
    ['German', 'Datei hochladen'],
    ['English', 'Upload file'],
    ['an unknown language', 'Ajouter']
  ])('is placed by structure in %s', (_language, label) => {
    document.body.innerHTML = composerArea(label);

    injectPromptButton(() => {});

    expect(document.querySelector('.leading-actions-wrapper #gp-prompt-btn')).not.toBeNull();
  });
});
