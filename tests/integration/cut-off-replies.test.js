import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * What the reader sees when a provider stops at its length limit.
 *
 * The shipped worker and the shipped popup are joined by a fake message channel,
 * and only the provider's reply is made up. Each task runs with the SAME text
 * twice: once marked finished, once marked cut off. The text alone cannot tell
 * the reader which one they got, so the screen has to.
 */

const POPUP_BODY = readFileSync(resolve(process.cwd(), 'popup.html'), 'utf8')
  .match(/<body[^>]*>([\s\S]*)<\/body>/)[1]
  .replace(/<script[\s\S]*?<\/script>/g, '');

const SHORT_PAGE = 'A paragraph about service workers. '.repeat(40);
const LONG_PAGE = Array.from(
  { length: 80 },
  (_, i) => `Paragraph ${i}. ${'word '.repeat(150)}`
).join('\n\n');
const REPLY = 'The first half of an answer that stops in the middle of a';

/** Provider replies: [finished normally, stopped at the length limit]. */
const REPLIES = {
  anthropic: [
    { content: [{ type: 'text', text: REPLY }], stop_reason: 'end_turn' },
    { content: [{ type: 'text', text: REPLY }], stop_reason: 'max_tokens' },
  ],
  openai: [
    { choices: [{ message: { content: REPLY }, finish_reason: 'stop' }] },
    { choices: [{ message: { content: REPLY }, finish_reason: 'length' }] },
  ],
  gemini: [
    {
      candidates: [
        { content: { parts: [{ text: REPLY }] }, finishReason: 'STOP' },
      ],
    },
    {
      candidates: [
        { content: { parts: [{ text: REPLY }] }, finishReason: 'MAX_TOKENS' },
      ],
    },
  ],
};

const el = id => document.getElementById(id);
let localStore;
let requests;

/** @param {any} reply  One reply for every request, or a function of the request. */
function respondWith(reply) {
  globalThis.fetch.mockImplementation(async (_url, init) => {
    const request = JSON.parse(init.body);
    requests.push(request);
    const data = typeof reply === 'function' ? reply(request) : reply;
    return { ok: true, status: 200, json: async () => structuredClone(data) };
  });
}

/** Start the real worker and the real popup, joined by a fake channel. */
async function start(provider, reply, mainText, saved = {}) {
  vi.resetModules();
  vi.clearAllMocks();
  localStore = saved;
  requests = [];

  chrome.storage.sync.get.mockResolvedValue({
    user_preferences: {
      preferredProvider: provider,
      apiKeys: { [provider]: 'fake-key-for-test' },
      models: {},
      theme: 'light',
      summaryType: 'key-points',
      summaryLength: 'medium',
      targetLanguage: 'es',
      sourceLanguage: 'auto',
      features: { contextMenus: true, notifications: true, saveHistory: true },
    },
  });
  chrome.storage.local.get.mockImplementation(async () =>
    structuredClone(localStore)
  );
  chrome.storage.local.set.mockImplementation(async items => {
    Object.assign(localStore, structuredClone(items));
  });
  chrome.alarms.get.mockResolvedValue(undefined);
  chrome.alarms.create.mockResolvedValue(undefined);
  respondWith(reply);
  chrome.tabs.query.mockResolvedValue([
    { id: 7, url: 'https://example.com/a', title: 'An article' },
  ]);
  chrome.tabs.sendMessage.mockResolvedValue({
    success: true,
    data: {
      title: 'An article',
      url: 'https://example.com/a',
      mainText,
      headings: [],
      language: 'en',
    },
  });

  await import('../../background.js');
  const worker = chrome.runtime.onMessage.addListener.mock.calls[0][0];
  chrome.runtime.sendMessage.mockImplementation(
    message =>
      new Promise(done =>
        worker(
          message,
          // The popup's own page, as Chrome reports it.
          {
            id: 'mock-extension-id',
            url: 'chrome-extension://mock-extension-id/popup.html',
          },
          done
        )
      )
  );

  document.body.className = '';
  document.body.innerHTML = POPUP_BODY;
  await import('../../scripts/popup-main.js');
  document.dispatchEvent(new Event('DOMContentLoaded'));
  await vi.waitFor(() =>
    expect(el('current-page-status').textContent).toContain('Ready')
  );
  await idle();
}

const idle = () =>
  vi.waitFor(() => {
    expect(el('main-content').getAttribute('aria-busy')).toBe('false');
    expect(el('chat-memory-status').textContent).not.toContain('Loading');
  });

/** Every way the popup can ask a provider for text, and where the result goes. */
const TASKS = {
  summary: {
    panel: 'summary-results',
    run: () => el('generate-summary-btn').click(),
  },
  'chat answer': {
    panel: 'chat-history',
    run: () => {
      el('chat-input').value = 'What is a service worker?';
      el('send-chat-btn').click();
    },
  },
  translation: {
    panel: 'translation-results',
    run: () => el('translate-btn').click(),
  },
  ...Object.fromEntries(
    ['sentiment', 'tags', 'insights', 'entities'].map(type => [
      type,
      {
        panel: `${type}-result`,
        run: () =>
          document.querySelector(`.analyze-btn[data-type="${type}"]`).click(),
      },
    ])
  ),
};

const NOTICE = 'This reply was cut off.';

/** Run one task and return the text of the panel its result appears in. */
async function resultOf(task) {
  const { panel, run } = TASKS[task];
  run();
  // Tags are shown in lower case.
  await vi.waitFor(() =>
    expect(el(panel).textContent.toLowerCase()).toContain(REPLY.toLowerCase())
  );
  await idle();
  return el(panel).textContent;
}

/** Close the popup and open it again on the same page, keeping what was saved. */
async function reopen(provider, reply, mainText = SHORT_PAGE) {
  const saved = localStore;
  await start(provider, reply, mainText, saved);
}

describe('a reply that hit the length limit', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  describe.each(Object.keys(REPLIES))('%s', provider => {
    const [finished, cutOff] = REPLIES[provider];

    it.each(Object.keys(TASKS))('%s: says it was cut off', async task => {
      await start(provider, cutOff, SHORT_PAGE);
      expect(await resultOf(task)).toContain(NOTICE);
    });

    it.each(Object.keys(TASKS))(
      '%s: adds nothing to a finished reply',
      async task => {
        await start(provider, finished, SHORT_PAGE);
        expect(await resultOf(task)).not.toMatch(/cut off/i);
      }
    );
  });

  const [finished, cutOff] = REPLIES.anthropic;

  it('clears the notice when the next reply is finished', async () => {
    await start('anthropic', cutOff, SHORT_PAGE);
    expect(await resultOf('summary')).toContain(NOTICE);
    expect(await resultOf('translation')).toContain(NOTICE);

    respondWith(finished);
    el('generate-summary-btn').click();
    await vi.waitFor(() =>
      expect(el('summary-confidence').textContent).toBe('Whole page')
    );
    await idle();
    expect(el('summary-results').textContent).not.toContain(NOTICE);
    el('translate-btn').click();
    await vi.waitFor(() =>
      expect(el('translation-results').textContent).not.toContain(NOTICE)
    );
  });

  describe('saved results', () => {
    it('restores a cut-off summary with its notice', async () => {
      await start('anthropic', cutOff, SHORT_PAGE);
      await resultOf('summary');

      await reopen('anthropic', finished);

      expect(el('summary-content').textContent).toContain(REPLY);
      expect(el('summary-confidence').textContent).toBe(
        'Saved summary · Cut off'
      );
      expect(el('summary-results').textContent).toContain(NOTICE);
      expect(requests).toHaveLength(0);
    });

    it('restores a cut-off chat answer with its notice', async () => {
      await start('anthropic', cutOff, SHORT_PAGE);
      await resultOf('chat answer');

      await reopen('anthropic', finished);

      expect(el('chat-history').textContent).toContain(REPLY);
      expect(el('chat-history').textContent).toContain(NOTICE);
    });

    it('asks again rather than reusing a cut-off summary, then reuses the finished one', async () => {
      await start('anthropic', cutOff, SHORT_PAGE);
      await resultOf('summary');
      expect(requests).toHaveLength(1);

      respondWith(finished);
      el('generate-summary-btn').click();
      await vi.waitFor(() =>
        expect(el('summary-confidence').textContent).toBe('Whole page')
      );
      await idle();
      expect(requests).toHaveLength(2);

      el('generate-summary-btn').click();
      await vi.waitFor(() =>
        expect(el('summary-confidence').textContent).toBe(
          'Saved summary · Whole page'
        )
      );
      expect(requests).toHaveLength(2);
    });

    it('does not reuse a summary saved before cut-offs were recorded', async () => {
      await start('anthropic', finished, SHORT_PAGE);
      await resultOf('summary');
      const [entry] = localStore.genai_summary_history;
      delete entry.cutOff;
      delete entry.sectionsCutOff;

      el('generate-summary-btn').click();
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      await idle();
    });
  });

  describe('long pages', () => {
    const isMerge = request =>
      request.messages[0].content.startsWith('Notes from');

    it('says so when only section notes were cut off', async () => {
      await start('anthropic', finished, LONG_PAGE);
      respondWith(request => (isMerge(request) ? finished : cutOff));
      const shown = await resultOf('summary');

      const sections = requests.length - 1;
      expect(sections).toBeGreaterThan(1);
      expect(shown).toContain(
        `cut off for ${sections} of ${sections} sections`
      );
      expect(shown).not.toContain('Whole page');
      // The summary itself did finish.
      expect(shown).not.toContain(NOTICE);

      el('generate-summary-btn').click();
      await vi.waitFor(() => expect(requests).toHaveLength(2 * (sections + 1)));
      await idle();
    });

    it('says so when only the merged summary was cut off', async () => {
      await start('anthropic', finished, LONG_PAGE);
      respondWith(request => (isMerge(request) ? cutOff : finished));
      const shown = await resultOf('summary');

      expect(shown).toMatch(/Summarized across \d+ sections · Cut off/);
      expect(shown).not.toContain('Whole page');
      expect(shown).toContain(NOTICE);
    });

    it('still says "Whole page" when nothing was cut off', async () => {
      await start('anthropic', finished, LONG_PAGE);
      expect(await resultOf('summary')).toMatch(
        /Whole page, summarized across \d+ sections/
      );
    });
  });

  describe('desktop notices', () => {
    const noticeTitle = () =>
      chrome.notifications.create.mock.calls.at(-1)[0].title;

    it.each([
      ['genai-summarize-selection', 'Summary'],
      ['genai-explain-selection', 'Key points'],
      ['genai-translate-selection', 'Translation'],
      ['genai-analyze-sentiment', 'Sentiment'],
      ['genai-summarize-page', 'Page summary'],
      ['genai-extract-insights', 'Key insights'],
      ['genai-generate-tags', 'Smart tags'],
    ])('right-click %s says so in the title', async (menuItemId, title) => {
      await start('anthropic', cutOff, SHORT_PAGE);
      const click = chrome.contextMenus.onClicked.addListener.mock.calls[0][0];
      const info = { menuItemId, selectionText: 'Some selected text' };

      await click(info, { id: 7 });
      expect(noticeTitle()).toBe(`${title} (reply cut off)`);

      respondWith(finished);
      await click(info, { id: 7 });
      expect(noticeTitle()).toBe(title);
    });

    it('the keyboard shortcut says so too', async () => {
      await start('anthropic', cutOff, SHORT_PAGE);
      const press = chrome.commands.onCommand.addListener.mock.calls[0][0];

      await press('quick-summarize');

      expect(noticeTitle()).toBe('Page summary (reply cut off)');
    });
  });
});
