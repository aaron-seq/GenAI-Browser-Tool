/**
 * @file background.js
 * @description Service worker: routes UI requests to the configured AI provider.
 */

import { ConfigurationManager } from './core/configuration-manager.js';
import {
  buildPrompt,
  chunkContent,
  parseSentiment,
  parseTags,
  wasTruncated,
} from './core/tasks.js';
import { AIClient, AIError } from './providers/ai-client.js';
import { StorageService } from './services/storage-service.js';
import { NotificationManager } from './services/notification-manager.js';
import {
  isValidQuestion,
  validateMessage,
} from './utils/validation-service.js';
import { Logger } from './utils/logger.js';
import { documentKey } from './core/document.js';
import { DocumentIndex } from './core/retrieval.js';

/**
 * Sections summarized at once. Low enough to stay under typical per-minute
 * request limits, high enough that a long page does not feel serial.
 */
const SECTION_CONCURRENCY = 3;

/** Bumped when the shape of an exported file changes. */
const EXPORT_SCHEMA_VERSION = 2;

/**
 * Context menu id -> the task it runs and where its input comes from.
 * @type {Record<string, { task: string, source: 'selection' | 'page', title: string }>}
 */
const CONTEXT_MENU_TASKS = {
  'genai-summarize-selection': {
    task: 'summary',
    source: 'selection',
    title: 'Summary',
  },
  'genai-explain-selection': {
    task: 'insights',
    source: 'selection',
    title: 'Key points',
  },
  'genai-translate-selection': {
    task: 'translation',
    source: 'selection',
    title: 'Translation',
  },
  'genai-analyze-sentiment': {
    task: 'sentiment',
    source: 'selection',
    title: 'Sentiment',
  },
  'genai-summarize-page': {
    task: 'summary',
    source: 'page',
    title: 'Page summary',
  },
  'genai-extract-insights': {
    task: 'insights',
    source: 'page',
    title: 'Key insights',
  },
  'genai-generate-tags': { task: 'tags', source: 'page', title: 'Smart tags' },
};

class BackgroundService {
  constructor() {
    this.logger = new Logger('BackgroundService');
    this.configManager = new ConfigurationManager();
    this.storageService = new StorageService();
    this.notificationManager = new NotificationManager();
    /** @type {Map<string, DocumentIndex>} */
    this.documentIndexes = new Map();
    this.menuUpdates = Promise.resolve();

    this.restrictStorageAccess();
    this.registerListeners();
    this.initialize();
  }

  /**
   * Settings, including API keys, and history must be readable only by the
   * extension's own pages and this worker. Content scripts can read
   * `storage.sync` and `storage.local` by default, so limit both on every
   * worker start. Not awaited: a failure is logged and startup continues.
   */
  restrictStorageAccess() {
    for (const name of /** @type {const} */ (['sync', 'local'])) {
      Promise.resolve()
        .then(() =>
          chrome.storage[name].setAccessLevel({
            accessLevel: 'TRUSTED_CONTEXTS',
          })
        )
        .catch(error =>
          this.logger.error(
            `Storage access level (${name}) could not be set`,
            error?.message
          )
        );
    }
  }

  async initialize() {
    try {
      await this.configManager.initialize();
      await this.createContextMenus();
      this.logger.info('Service initialized');
    } catch (error) {
      /** @type {any} */
      const err = error;
      this.logger.error('Service initialization failed', err.message);
    }
  }

  /**
   * Listeners are registered synchronously at worker start. Registering them
   * inside an async initializer loses events fired while the worker is waking.
   */
  registerListeners() {
    chrome.runtime.onInstalled.addListener(this.handleInstalled.bind(this));
    // Wakes the worker when the browser starts, so storage access is limited
    // before any page has a chance to run.
    chrome.runtime.onStartup.addListener(() => {});
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      this.handleMessage(message, sender, sendResponse);
      return true; // async sendResponse
    });
    chrome.contextMenus.onClicked.addListener(
      this.handleContextMenu.bind(this)
    );
    chrome.commands.onCommand.addListener(this.handleCommand.bind(this));
    chrome.alarms.onAlarm.addListener(this.handleAlarm.bind(this));
    this.ensureCleanupAlarm();
    chrome.storage.onChanged.addListener((changes, area) => {
      const change = changes.user_preferences;
      if (area !== 'sync' || !change) return;
      const before = this.configManager.withDefaults(change.oldValue);
      const after = this.configManager.withDefaults(change.newValue);
      if (before.features.contextMenus === after.features.contextMenus) return;
      return this.createContextMenus().catch(error => {
        this.logger.error('Context menu update failed', error.message);
      });
    });
  }

  async ensureCleanupAlarm() {
    try {
      // Replacing a named alarm restarts its delay on every worker wake.
      if (!(await chrome.alarms.get('cleanupOldData'))) {
        await chrome.alarms.create('cleanupOldData', { periodInMinutes: 1440 });
      }
    } catch {
      // Keep startup usable; a later worker start will check the alarm again.
      this.logger.error('History cleanup alarm initialization failed');
    }
  }

  // ---------------------------------------------------------------- messaging

  /**
   * @param {any} message
   * @param {chrome.runtime.MessageSender} sender
   * @param {(response: any) => void} sendResponse
   */
  async handleMessage(message, sender, sendResponse) {
    const startTime = Date.now();
    const requestId = message?.requestId;

    try {
      if (!validateMessage(message, sender)) {
        throw new AIError(
          'INVALID_MESSAGE',
          'Malformed message or unknown sender'
        );
      }

      const data = await this.route(
        message.actionType,
        message.payload || {},
        sender
      );
      sendResponse({
        success: true,
        data,
        requestId,
        processingTime: Date.now() - startTime,
      });
    } catch (error) {
      /** @type {any} */
      const err = error;
      this.logger.error(`Action ${message?.actionType} failed`, err.message);
      sendResponse({
        success: false,
        error: err.message,
        errorCode: err.code || 'UNKNOWN_ERROR',
        requestId,
        processingTime: Date.now() - startTime,
      });
    }
  }

  /**
   * @param {string} actionType
   * @param {any} payload
   * @param {chrome.runtime.MessageSender} sender
   * @returns {Promise<any>}
   */
  async route(actionType, payload, sender) {
    switch (actionType) {
      case 'GENERATE_CONTENT_SUMMARY':
        return this.summarize(payload);

      case 'ANSWER_CONTEXTUAL_QUESTION':
        return this.answerQuestion(payload);

      case 'TRANSLATE_CONTENT':
        return this.runTask('translation', {
          ...payload,
          content: payload.text,
        });

      case 'ANALYZE_SENTIMENT': {
        const result = await this.runTask('sentiment', {
          ...payload,
          content: payload.text,
        });
        return { ...result, ...parseSentiment(result.text) };
      }

      case 'EXTRACT_KEY_INSIGHTS':
        return this.runTask('insights', { ...payload, content: payload.text });

      case 'GENERATE_SMART_TAGS': {
        const result = await this.runTask('tags', {
          ...payload,
          content: payload.text,
        });
        return { ...result, tags: parseTags(result.text) };
      }

      case 'EXTRACT_ENTITIES':
        return this.runTask('entities', { ...payload, content: payload.text });

      case 'EXTRACT_PAGE_CONTENT':
        // The popup has no `sender.tab`, so it passes the id it queried itself.
        // Reading only `sender.tab.id` made every popup-initiated extraction fail.
        return this.extractPageContent(payload.tabId ?? sender.tab?.id);

      case 'GET_USER_PREFERENCES': {
        // No page needs the keys back; the options page reads storage itself.
        const { apiKeys: _apiKeys, ...settings } =
          await this.configManager.getUserPreferences();
        return settings;
      }

      case 'UPDATE_USER_PREFERENCES':
        return this.configManager.updateUserPreferences(payload);

      case 'RESET_USER_PREFERENCES':
        return this.configManager.setUserPreferences(
          this.configManager.defaultSettings
        );

      case 'GET_PROVIDER_STATUS':
        return this.configManager.getProviderStatus();

      case 'TEST_PROVIDER_CONNECTION': {
        const client = new AIClient({
          provider: payload.provider,
          apiKey: payload.apiKey,
          model: payload.model,
          maxRetries: 0,
          timeoutMs: 10000,
        });
        await client.complete('Reply with only OK.', 'Connection test.', 16);
        return { model: client.model };
      }

      case 'GET_HISTORY':
        return this.storageService.getAnalysisHistory();

      case 'GET_DOCUMENT_HISTORY':
        return this.getDocumentHistory(payload);

      case 'CLEAR_DOCUMENT_CHAT':
        return {
          removed: await this.storageService.clearDocumentChat(
            await documentKey(payload.url || '', payload.content)
          ),
        };

      case 'EXPORT_USER_DATA':
        return this.exportUserData();

      default:
        throw new AIError(
          'UNSUPPORTED_ACTION',
          `Unsupported action type: ${actionType}`
        );
    }
  }

  // ------------------------------------------------------------------- tasks

  /**
   * Run one AI task end to end.
   *
   * @param {string} task
   * @param {any} payload  Must carry `content` — the text to analyse.
   * @returns {Promise<{ text: string, provider: string, model: string, truncated: boolean, cutOff: boolean }>}
   *   `truncated` is about the page text going in, `cutOff` about the reply.
   */
  async runTask(task, payload) {
    const content = (payload.content || '').trim();
    if (!content) {
      throw new AIError(
        'NO_CONTENT',
        'No page content available for this action'
      );
    }

    const client = await this.configManager.createAIClient();
    const prompt = buildPrompt(task, {
      ...payload,
      content,
      text: content,
      context: content,
    });
    const { text, cutOff } = await client.complete(
      prompt.system,
      prompt.user,
      prompt.maxTokens
    );

    return {
      text,
      cutOff,
      provider: client.provider,
      model: client.model,
      truncated: wasTruncated(content),
    };
  }

  /**
   * Summarize a page, splitting it across requests when it is too long for one.
   *
   * @param {any} payload
   */
  async summarize(payload) {
    const content = (payload.content || '').trim();
    if (!content) {
      throw new AIError(
        'NO_CONTENT',
        'No page content available for this action'
      );
    }

    const settings = await this.configManager.getUserPreferences();
    payload = {
      ...payload,
      summaryType: payload.summaryType || settings.summaryType,
      targetLength: payload.targetLength || settings.summaryLength,
    };
    const identity = await documentKey(payload.url || '', content);
    const client = await this.configManager.createAIClient();
    const cacheKey = JSON.stringify([
      'summary-v1',
      identity,
      client.provider,
      client.model,
      payload.summaryType,
      payload.targetLength,
    ]);
    if (settings.features.saveHistory) {
      const history = await this.storageService.getAnalysisHistory();
      // Reuse only a summary known to be finished. A cut-off one stays in
      // history, marked, but asking again must be able to replace it. Entries
      // saved before `cutOff` existed cannot be told apart, so they are not
      // reused either.
      const saved = history.summaries.find(
        entry =>
          entry.cacheKey === cacheKey &&
          entry.cutOff === false &&
          !entry.sectionsCutOff
      );
      if (saved) return { ...saved, text: saved.summary, cached: true };
    }
    const { chunks, droppedChars } = chunkContent(content);

    const result =
      chunks.length > 1
        ? await this.summarizeInChunks(client, chunks, payload)
        : {
            ...(await this.completeTask(client, 'summary', {
              ...payload,
              content,
            })),
            sectionsCutOff: 0,
          };

    const summary = {
      summary: result.text,
      provider: client.provider,
      model: client.model,
      sections: chunks.length,
      droppedChars,
      truncated: droppedChars > 0,
      cutOff: result.cutOff,
      sectionsCutOff: result.sectionsCutOff,
      stats: {
        inputLength: content.length,
        outputLength: result.text.length,
      },
    };
    const historyWarning = await this.recordHistory(() =>
      this.storageService.saveSummaryHistory({
        ...summary,
        originalContent: content.slice(0, 500),
        options: { type: payload.summaryType, length: payload.targetLength },
        url: payload.url || '',
        title: payload.title || '',
        documentKey: identity,
        cacheKey,
        timestamp: Date.now(),
      })
    );
    return { ...summary, text: summary.summary, cached: false, historyWarning };
  }

  /**
   * History is secondary to the already-generated result. A quota or storage
   * failure must not hide paid work or cause the user to request it again.
   * @param {() => Promise<unknown>} save
   * @returns {Promise<string>}
   */
  async recordHistory(save) {
    try {
      if (!(await this.configManager.getUserPreferences()).features.saveHistory)
        return '';
      await save();
      return '';
    } catch (error) {
      this.logger.warn(
        'Result generated but history save failed',
        /** @type {Error} */ (error).message
      );
      return 'Could not save this result. Copy it before closing.';
    }
  }

  /**
   * Map-reduce over a long page: summarize each section, then merge the notes.
   *
   * Sections run a few at a time rather than all at once. Fully sequential
   * would take most of a minute in a foreground popup; all eight at once is a
   * reliable way to trip the per-minute rate limit and fail the very long pages
   * this exists for. Individual requests retry transient failures themselves.
   *
   * A section that still fails after retries fails the whole summary, with the
   * provider's own message. A partial summary presented as complete would be
   * worse than an error.
   *
   * Notes that hit the length limit are still merged, since most of the section
   * is there, but they are counted so the result does not claim the whole page.
   *
   * @param {import('./providers/ai-client.js').AIClient} client
   * @param {string[]} chunks
   * @param {any} payload
   * @returns {Promise<{ text: string, cutOff: boolean, sectionsCutOff: number }>}
   */
  async summarizeInChunks(client, chunks, payload) {
    this.logger.info(`Summarizing ${chunks.length} sections`);

    const notes = await mapWithConcurrency(
      chunks,
      SECTION_CONCURRENCY,
      (chunk, index) =>
        this.completeTask(client, 'summary-chunk', {
          content: chunk,
          index,
          total: chunks.length,
        })
    );

    const merged = await this.completeTask(client, 'summary-reduce', {
      notes: notes
        .map((note, i) => `Section ${i + 1}:\n${note.text}`)
        .join('\n\n'),
      total: chunks.length,
      title: payload.title,
      summaryType: payload.summaryType,
      targetLength: payload.targetLength,
    });

    return {
      ...merged,
      sectionsCutOff: notes.filter(note => note.cutOff).length,
    };
  }

  /**
   * Build a prompt and run it against an already-constructed client.
   *
   * @param {import('./providers/ai-client.js').AIClient} client
   * @param {string} task
   * @param {any} payload
   * @returns {Promise<import('./providers/ai-client.js').Completion>}
   */
  completeTask(client, task, payload) {
    const prompt = buildPrompt(task, payload);
    return client.complete(prompt.system, prompt.user, prompt.maxTokens);
  }

  /** @param {any} payload */
  async answerQuestion(payload) {
    if (!isValidQuestion(payload.question)) {
      throw new AIError('INVALID_QUESTION', 'Question is empty or too long');
    }

    const context = (payload.context || '').trim();
    if (!context)
      throw new AIError(
        'NO_CONTENT',
        'No page content available for this action'
      );
    const identity = await documentKey(payload.url || '', context);
    let index = this.documentIndexes.get(identity);
    if (!index) {
      index = new DocumentIndex(context);
      if (this.documentIndexes.size >= 3) {
        const oldest = this.documentIndexes.keys().next().value;
        if (oldest) this.documentIndexes.delete(oldest);
      }
      this.documentIndexes.set(identity, index);
    }
    const previous = (payload.conversationHistory || []).findLast(
      /** @param {any} m */ m => m.role === 'user'
    );
    const retrieved = index.retrieve(payload.question, previous?.content || '');
    const result = await this.runTask('question', {
      ...payload,
      context: retrieved.context,
      content: retrieved.context,
      sourceContext: true,
    });
    const historyWarning = await this.recordHistory(() =>
      this.storageService.updateConversationHistory({
        question: payload.question,
        answer: result.text,
        cutOff: result.cutOff,
        context: context.slice(0, 200),
        documentKey: identity,
        url: payload.url || '',
        title: payload.title || '',
        sources: retrieved.sources.map(({ id, start, end, excerpt }) => ({
          id,
          start,
          end,
          text: excerpt,
        })),
        timestamp: Date.now(),
      })
    );

    return {
      ...result,
      answer: result.text,
      sources: retrieved.sources,
      retrieval: retrieved.retrieval,
      historyWarning,
    };
  }

  /** @param {any} payload */
  async getDocumentHistory(payload) {
    const settings = await this.configManager.getUserPreferences();
    if (!settings.features.saveHistory)
      return { summaries: [], conversations: [], memoryEnabled: false };
    const identity = await documentKey(payload.url || '', payload.content);
    const history = await this.storageService.getAnalysisHistory();
    return {
      memoryEnabled: true,
      summaries: history.summaries
        .filter(entry => entry.documentKey === identity)
        .slice(0, 1),
      conversations: history.conversations
        .filter(
          entry =>
            entry.documentKey === identity &&
            typeof entry.question === 'string' &&
            typeof entry.answer === 'string'
        )
        .slice(0, 30)
        .reverse(),
    };
  }

  /**
   * Ask the content script for the page text.
   *
   * @param {number | undefined} tabId
   * @returns {Promise<any>}
   */
  async extractPageContent(tabId) {
    if (!tabId) {
      throw new AIError('NO_TAB', 'No active tab to read content from');
    }

    let response;
    try {
      response = await chrome.tabs.sendMessage(tabId, {
        action: 'extractContent',
      });
    } catch (error) {
      /** @type {any} */
      const err = error;
      // Content scripts do not run on chrome:// pages, the Web Store, or PDFs.
      throw new AIError(
        'CONTENT_SCRIPT_UNAVAILABLE',
        `Cannot read this page (${err.message}). Extensions cannot access browser pages or the Chrome Web Store.`
      );
    }

    if (!response?.success) {
      throw new AIError(
        'EXTRACTION_FAILED',
        response?.error || 'Content extraction failed'
      );
    }
    return response.data;
  }

  /**
   * Everything the extension holds about this user, as one object.
   *
   * Composed here because it spans both stores: settings live in
   * `chrome.storage.sync` behind the configuration manager, history lives in
   * `chrome.storage.local` behind the storage service. The storage service used
   * to build this alone from a preferences key nothing wrote, so an export
   * reported defaults instead of the user's actual configuration.
   *
   * API keys are removed. An export is a file the user will move around; a
   * provider credential does not belong in it.
   *
   * Returns an object, not a JSON string. The popup serialises it once when it
   * writes the file — returning a string here meant the download was a JSON
   * string literal containing escaped JSON rather than a JSON document.
   *
   * @returns {Promise<any>}
   */
  async exportUserData() {
    const { apiKeys: _apiKeys, ...settings } =
      await this.configManager.getUserPreferences();
    const { summaries, conversations } =
      await this.storageService.getAnalysisHistory();

    return {
      settings,
      summaries,
      conversations,
      exportedAt: new Date().toISOString(),
      schemaVersion: EXPORT_SCHEMA_VERSION,
    };
  }

  // ------------------------------------------------------------ context menus

  createContextMenus() {
    // Reconcile in order, including concurrent startup/install/change events.
    // A failed update reaches its caller but does not prevent the next attempt.
    this.menuUpdates = this.menuUpdates
      .catch(() => {})
      .then(async () => {
        const settings = await this.configManager.getUserPreferences();
        await new Promise((resolve, reject) => {
          // The callback form reports failures through chrome.runtime.lastError.
          chrome.contextMenus.removeAll(() => {
            const error = chrome.runtime.lastError;
            if (error) reject(new Error(error.message));
            else resolve(undefined);
          });
        });
        if (!settings.features.contextMenus) return;

        /** @type {chrome.contextMenus.CreateProperties[]} */
        const items = [
          {
            id: 'genai-summarize-selection',
            title: 'Summarize selected text',
            contexts: ['selection'],
          },
          {
            id: 'genai-explain-selection',
            title: 'Explain this selection',
            contexts: ['selection'],
          },
          {
            id: 'genai-translate-selection',
            title: 'Translate selection',
            contexts: ['selection'],
          },
          {
            id: 'genai-analyze-sentiment',
            title: 'Analyze sentiment',
            contexts: ['selection'],
          },
          {
            id: 'genai-summarize-page',
            title: 'Summarize entire page',
            contexts: ['page'],
          },
          {
            id: 'genai-extract-insights',
            title: 'Extract key insights',
            contexts: ['page'],
          },
          {
            id: 'genai-generate-tags',
            title: 'Generate smart tags',
            contexts: ['page'],
          },
        ];
        await Promise.all(
          items.map(
            item =>
              new Promise((resolve, reject) => {
                chrome.contextMenus.create(item, () => {
                  const error = chrome.runtime.lastError;
                  if (error) reject(new Error(error.message));
                  else resolve(undefined);
                });
              })
          )
        );
      });
    return this.menuUpdates;
  }

  /**
   * @param {chrome.contextMenus.OnClickData} info
   * @param {chrome.tabs.Tab} [tab]
   * @param {boolean} [fromCommand] Shortcuts are independent of menu visibility.
   */
  async handleContextMenu(info, tab, fromCommand = false) {
    const entry = CONTEXT_MENU_TASKS[String(info.menuItemId)];
    if (!entry) return;

    try {
      const settings = await this.configManager.getUserPreferences();
      if (!fromCommand && !settings.features.contextMenus) return;
      const content =
        entry.source === 'selection'
          ? info.selectionText || ''
          : (await this.extractPageContent(tab?.id)).mainText;

      const result = await this.runTask(entry.task, {
        content,
        summaryType: settings.summaryType,
        targetLength: 'short',
        targetLanguage: settings.targetLanguage,
      });

      if (await this.notificationsEnabled())
        this.notificationManager.showSuccess(
          // In the title, because the body may itself be shortened to fit.
          result.cutOff ? `${entry.title} (reply cut off)` : entry.title,
          truncateForNotification(result.text)
        );
    } catch (error) {
      /** @type {any} */
      const err = error;
      this.logger.error('Context menu action failed', err.message);
      if (await this.notificationsEnabled())
        this.notificationManager.showError(err.message);
    }
  }

  /** A desktop delivery requires a successful read of the current opt-in. */
  async notificationsEnabled() {
    try {
      return (
        (await this.configManager.getUserPreferences()).features
          .notifications === true
      );
    } catch {
      this.logger.warn('Notification skipped: settings unavailable');
      return false;
    }
  }

  /** @param {string} command */
  async handleCommand(command) {
    if (command === 'quick-summarize') {
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      await this.handleContextMenu(
        /** @type {any} */ ({ menuItemId: 'genai-summarize-page' }),
        tab,
        true
      );
    }
  }

  // ----------------------------------------------------------------- lifecycle

  /** @param {chrome.runtime.InstalledDetails} details */
  async handleInstalled(details) {
    try {
      await this.createContextMenus();
    } catch {
      this.logger.error('Menu initialization failed during installation');
    }
    if (details.reason === 'install') {
      chrome.runtime.openOptionsPage();
    }
  }

  /** @param {chrome.alarms.Alarm} alarm */
  async handleAlarm(alarm) {
    if (alarm.name === 'cleanupOldData') {
      const removed = await this.storageService.cleanupOldData();
      this.logger.info('History cleanup complete', removed);
    }
  }
}

/**
 * Chrome notifications silently drop bodies over ~250 characters.
 *
 * @param {string} text
 * @returns {string}
 */
function truncateForNotification(text) {
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/**
 * Map over items with at most `limit` promises in flight, preserving order.
 *
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, limit, fn) {
  /** @type {R[]} */
  const results = new Array(items.length);
  let next = 0;
  let failed = false;

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (!failed && next < items.length) {
        const index = next++;
        try {
          results[index] = await fn(/** @type {T} */ (items[index]), index);
        } catch (error) {
          // Siblings may finish, but no queued work can produce a usable result.
          // eslint-disable-next-line require-atomic-updates -- This flag only transitions to true.
          failed = true;
          throw error;
        }
      }
    }
  );

  await Promise.all(workers);
  return results;
}

new BackgroundService();
