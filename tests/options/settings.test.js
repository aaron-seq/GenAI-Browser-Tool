import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * Options controls send settings edits to the worker's shared writer. Every
 * control must map to the field the background service later reads —
 * a mismatch here is invisible in the UI and shows up as "changing the setting
 * does nothing", which is exactly the class of bug 5.1.0 had to fix.
 *
 * Driven through the real DOM: build the markup the page ships, import the
 * module, fire `change` events, and assert on what reached storage.
 */

/** The subset of options.html these tests exercise. */
const OPTIONS_MARKUP = `
  <input type="radio" name="primary-provider" value="anthropic" id="p-anthropic">
  <input type="radio" name="primary-provider" value="openai" id="p-openai">
  <input type="radio" name="primary-provider" value="gemini" id="p-gemini">

  <input id="anthropic-key" type="password">
  <input id="openai-key" type="password">
  <input id="gemini-key" type="password">
  <input id="anthropic-model" type="text">
  <input id="openai-model" type="text">
  <input id="gemini-model" type="text">
  <button data-test-provider="anthropic">Test connection</button><p id="anthropic-test-status"></p>

  <select id="summary-type-pref">
    <option value="key-points">Key points</option>
    <option value="tldr">TL;DR</option>
  </select>
  <select id="summary-length-pref">
    <option value="medium">Medium</option>
    <option value="long">Long</option>
  </select>
  <select id="target-language-pref"><option value="en">English</option><option value="fr">French</option></select>
  <select id="source-language-pref"><option value="auto">Auto-detect</option><option value="fr">French</option></select>

  <input id="contextMenus" type="checkbox">
  <input id="notifications" type="checkbox">
  <input id="saveHistory" type="checkbox">

  <button class="nav-item" data-section="ai-providers"></button>
  <button class="nav-item" data-section="privacy"></button>
  <div id="ai-providers-section" class="settings-section"></div>
  <div id="privacy-section" class="settings-section"></div>

  <button id="reset-settings"></button>
  <div id="save-indicator"><span class="text"></span></div>
`;

/** Whatever `chrome.storage.sync.set` was last given, unwrapped. */
function lastSaved() {
  const calls = chrome.storage.sync.set.mock.calls;
  return calls.at(-1)[0].user_preferences;
}

/** Route extension messages through the shipped worker. */
function forwardToWorker(message) {
  const handler = chrome.runtime.onMessage.addListener.mock.calls.at(-1)[0];
  return new Promise(resolve => {
    handler(
      message,
      {
        id: 'mock-extension-id',
        url: 'chrome-extension://mock-extension-id/options.html',
      },
      resolve
    );
  });
}

/**
 * @param {string} id
 * @param {string} value
 */
function change(id, value) {
  const el = /** @type {HTMLInputElement} */ (document.getElementById(id));
  el.value = value;
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

/** @param {Record<string, any>} stored */
async function loadPage(stored = {}) {
  document.body.innerHTML = OPTIONS_MARKUP;
  const contents = Object.keys(stored).length
    ? { user_preferences: structuredClone(stored) }
    : {};
  chrome.storage.sync.get.mockImplementation(async () =>
    structuredClone(contents)
  );
  chrome.storage.sync.set.mockImplementation(async values => {
    Object.assign(contents, structuredClone(values));
  });

  vi.resetModules();
  await import('../../background.js');
  chrome.runtime.sendMessage.mockImplementation(forwardToWorker);
  await import('../../options.js');
  document.dispatchEvent(new Event('DOMContentLoaded'));

  // The controller reads storage before its first render.
  await vi.waitFor(() => expect(chrome.storage.sync.get).toHaveBeenCalled());
  await Promise.resolve();
}

describe('options page', () => {
  it('blocks editing and reset with a persistent error when saved settings cannot load', async () => {
    document.body.innerHTML = readFileSync('options.html', 'utf8')
      .match(/<body[^>]*>([\s\S]*)<\/body>/)[1]
      .replace(/<script[\s\S]*?<\/script>/g, '');
    chrome.storage.sync.get.mockRejectedValue(new Error('storage unavailable'));
    vi.resetModules();
    await import('../../options.js');
    document.dispatchEvent(new Event('DOMContentLoaded'));
    await vi.waitFor(() =>
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        'Reload'
      )
    );
    for (const control of document.querySelectorAll('input, select, button'))
      expect(control.disabled).toBe(true);
    expect(chrome.storage.sync.set).not.toHaveBeenCalled();
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    [
      'success',
      { success: true, data: { model: 'tested-model' } },
      /Connected/,
    ],
    [
      'authentication failure',
      { success: false, error: 'Anthropic returned 401: invalid key' },
      /invalid key/,
    ],
  ])(
    'tests a provider connection on demand: %s',
    async (_label, response, expected) => {
      await loadPage({ apiKeys: { anthropic: 'test-key' } });
      chrome.runtime.sendMessage.mockResolvedValue(response);
      const button = document.querySelector('[data-test-provider]');
      button.click();
      await vi.waitFor(() =>
        expect(
          document.getElementById('anthropic-test-status').textContent
        ).toMatch(expected)
      );
      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          actionType: 'TEST_PROVIDER_CONNECTION',
          payload: { provider: 'anthropic', apiKey: 'test-key', model: '' },
        })
      );
      expect(button.disabled).toBe(false);
    }
  );

  it('reports a network error without retrying or blocking settings', async () => {
    await loadPage({ apiKeys: { anthropic: 'test-key' } });
    chrome.runtime.sendMessage.mockResolvedValue({
      success: false,
      error: 'Failed to fetch',
    });
    document.querySelector('[data-test-provider]').click();
    await vi.waitFor(() =>
      expect(
        document.getElementById('anthropic-test-status').textContent
      ).toMatch(/Failed to fetch/)
    );
    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    chrome.runtime.sendMessage.mockImplementation(forwardToWorker);
    change('anthropic-key', 'replacement-key');
    await vi.waitFor(() =>
      expect(lastSaved().apiKeys.anthropic).toBe('replacement-key')
    );
  });
  it('stores default target and source translation languages', async () => {
    await loadPage();
    change('target-language-pref', 'fr');
    await vi.waitFor(() => expect(lastSaved().targetLanguage).toBe('fr'));
    change('source-language-pref', 'fr');
    await vi.waitFor(() => expect(lastSaved().sourceLanguage).toBe('fr'));
  });
  beforeEach(() => {
    vi.clearAllMocks();
    chrome.storage.sync.set.mockReset().mockResolvedValue(undefined);
    chrome.runtime.sendMessage.mockReset();
  });

  describe('rendering saved settings', () => {
    it('shows the keys and models already stored', async () => {
      await loadPage({
        preferredProvider: 'openai',
        apiKeys: { openai: 'sk-stored' },
        models: { openai: 'gpt-4o' },
        summaryType: 'tldr',
        summaryLength: 'long',
        features: {
          contextMenus: false,
          notifications: true,
          saveHistory: true,
        },
      });

      await vi.waitFor(() => {
        expect(document.getElementById('openai-key').value).toBe('sk-stored');
      });
      expect(document.getElementById('openai-model').value).toBe('gpt-4o');
      expect(document.getElementById('p-openai').checked).toBe(true);
      expect(document.getElementById('summary-type-pref').value).toBe('tldr');
      expect(document.getElementById('summary-length-pref').value).toBe('long');
      expect(document.getElementById('contextMenus').checked).toBe(false);
      expect(document.getElementById('notifications').checked).toBe(true);
    });

    it('renders defaults on a first run with nothing stored', async () => {
      await loadPage();

      await vi.waitFor(() => {
        expect(document.getElementById('p-anthropic').checked).toBe(true);
      });
      expect(document.getElementById('anthropic-key').value).toBe('');
    });
  });

  describe('saving', () => {
    beforeEach(async () => {
      await loadPage({
        preferredProvider: 'anthropic',
        apiKeys: {},
        models: {},
      });
      chrome.storage.sync.set.mockClear();
    });

    // The field name the background service reads. These four assertions are
    // the contract that 5.0.0 had to repair once already, when the page wrote
    // `user_preferences.apiKeys.openai` and the provider read `openai_api_key`.
    it('stores an API key under apiKeys.<provider>', async () => {
      change('openai-key', 'sk-typed');

      await vi.waitFor(() =>
        expect(chrome.storage.sync.set).toHaveBeenCalled()
      );
      expect(lastSaved().apiKeys.openai).toBe('sk-typed');
      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
        actionType: 'UPDATE_USER_PREFERENCES',
        payload: { apiKeys: { openai: 'sk-typed' } },
      });
    });

    it('stores a model override under models.<provider>', async () => {
      change('gemini-model', 'gemini-3-pro');

      await vi.waitFor(() =>
        expect(chrome.storage.sync.set).toHaveBeenCalled()
      );
      expect(lastSaved().models.gemini).toBe('gemini-3-pro');
    });

    it('trims whitespace pasted around a key', async () => {
      change('anthropic-key', '  sk-ant-padded  ');

      await vi.waitFor(() =>
        expect(chrome.storage.sync.set).toHaveBeenCalled()
      );
      expect(lastSaved().apiKeys.anthropic).toBe('sk-ant-padded');
    });

    it('stores the selected provider', async () => {
      const radio = /** @type {HTMLInputElement} */ (
        document.getElementById('p-gemini')
      );
      radio.checked = true;
      radio.dispatchEvent(new Event('change', { bubbles: true }));

      await vi.waitFor(() =>
        expect(chrome.storage.sync.set).toHaveBeenCalled()
      );
      expect(lastSaved().preferredProvider).toBe('gemini');
    });

    it('stores summary style and length under the names the router reads', async () => {
      change('summary-type-pref', 'tldr');
      await vi.waitFor(() => expect(lastSaved().summaryType).toBe('tldr'));

      change('summary-length-pref', 'long');
      await vi.waitFor(() => expect(lastSaved().summaryLength).toBe('long'));
    });

    it('stores a checkbox under features.<id>', async () => {
      const box = /** @type {HTMLInputElement} */ (
        document.getElementById('notifications')
      );
      box.checked = false;
      box.dispatchEvent(new Event('change', { bubbles: true }));

      await vi.waitFor(() =>
        expect(chrome.storage.sync.set).toHaveBeenCalled()
      );
      expect(lastSaved().features.notifications).toBe(false);
    });

    it('confirms the save in the UI', async () => {
      change('openai-key', 'sk-typed');

      await vi.waitFor(() => {
        expect(
          document
            .getElementById('save-indicator')
            .classList.contains('visible')
        ).toBe(true);
      });
      expect(document.querySelector('#save-indicator .text').textContent).toBe(
        'Settings saved'
      );
    });

    // A write that fails and still says "Settings saved" is the worst outcome
    // here: the user closes the page believing their key is stored.
    it('says so when the write fails instead of reporting success', async () => {
      chrome.storage.sync.set.mockRejectedValue(
        new Error('QUOTA_BYTES exceeded')
      );

      change('openai-key', 'sk-typed');

      await vi.waitFor(() => {
        const text = document.querySelector(
          '#save-indicator .text'
        ).textContent;
        expect(text).toMatch(/Could not save/);
        expect(text).toContain('QUOTA_BYTES exceeded');
      });
    });
  });

  describe('reset', () => {
    beforeEach(async () => {
      await loadPage({
        preferredProvider: 'openai',
        apiKeys: { openai: 'sk-stored' },
      });
      chrome.storage.sync.set.mockClear();
    });

    it('does nothing when the confirmation is declined', async () => {
      confirm.mockReturnValue(false);

      document.getElementById('reset-settings').click();
      await Promise.resolve();

      expect(chrome.storage.sync.set).not.toHaveBeenCalled();
      expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
    });

    it('clears stored keys once confirmed', async () => {
      confirm.mockReturnValue(true);
      chrome.storage.sync.get.mockResolvedValue({});

      document.getElementById('reset-settings').click();

      await vi.waitFor(() =>
        expect(chrome.storage.sync.set).toHaveBeenCalled()
      );
      expect(lastSaved().apiKeys).toEqual({});
      expect(lastSaved().preferredProvider).toBe('anthropic');
      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
        actionType: 'RESET_USER_PREFERENCES',
        payload: {},
      });
    });

    it('finishes a confirmed reset even if subsequent reads are unavailable', async () => {
      confirm.mockReturnValue(true);
      chrome.storage.sync.get.mockRejectedValue(
        new Error('storage unavailable')
      );
      document.getElementById('reset-settings').click();
      await vi.waitFor(() =>
        expect(
          document.querySelector('#save-indicator .text').textContent
        ).toBe('Settings reset to defaults')
      );
      expect(document.getElementById('openai-key').value).toBe('');
    });

    it('reports a failed reset without replacing the displayed saved key', async () => {
      confirm.mockReturnValue(true);
      chrome.storage.sync.set.mockRejectedValueOnce(
        new Error('storage unavailable')
      );
      document.getElementById('reset-settings').click();
      await vi.waitFor(() =>
        expect(
          document.querySelector('#save-indicator .text').textContent
        ).toContain('Could not reset')
      );
      expect(document.getElementById('openai-key').value).toBe('sk-stored');
    });
  });

  describe('section navigation', () => {
    it('activates the clicked section and deactivates the previous one', async () => {
      await loadPage();

      const [providers, privacy] = document.querySelectorAll('.nav-item');
      providers.click();
      expect(
        document
          .getElementById('ai-providers-section')
          .classList.contains('active')
      ).toBe(true);

      privacy.click();
      expect(
        document.getElementById('privacy-section').classList.contains('active')
      ).toBe(true);
      expect(
        document
          .getElementById('ai-providers-section')
          .classList.contains('active')
      ).toBe(false);
    });
  });
});
