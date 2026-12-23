/**
 * @file scripts/popup-main.js
 * @description Popup controller.
 *
 * Every button here maps to work that actually happens. Actions that cannot be
 * performed report why instead of showing a success toast — the previous version
 * had seven handlers that only displayed "Saved"/"Exported" and did nothing.
 */

import { MAX_DOCUMENT_CHARS, validateDocument } from '../core/document.js';

/** Shown with every reply the provider stopped at its length limit. */
const CUT_OFF_NOTICE =
  'This reply was cut off. The AI reached its length limit, so the end is missing.';

class PopupInterface {
  constructor() {
    /** @type {any} */
    this.pageContent = null;
    /** @type {{ role: string, content: string }[]} */
    this.conversationHistory = [];
    this.isProcessing = false;
    this.lastSummary = null;
    this.lastTranslation = null;
    /** @type {any} */
    this.preferences = null;
    this.warnedAboutChatTruncation = false;
    this.documentGeneration = 0;
    this.chatGeneration = 0;
    this.chatHistoryPending = false;
    /** @type {number | null} */
    this.sourceTabId = null;
    const params = new URLSearchParams(window.location.search);
    if (params.get('workspace') === '1')
      document.body.classList.add('workspace');

    this.initialize();
  }

  async initialize() {
    const generation = this.documentGeneration;
    this.setupEventListeners();
    try {
      await this.applyPreferences();
      await this.updateProviderStatus();
      if (this.documentGeneration !== generation) return;
      await this.extractCurrentPageContent(generation);
    } catch (error) {
      const err = /** @type {Error} */ (error);
      if (this.documentGeneration !== generation) return;
      this.setPageInfo('Could not read this document', err.message);
      this.showToast(err.message, 'error');
    } finally {
      if (!this.isProcessing) this.hideLoading();
    }
  }

  /**
   * Seed the controls from saved settings.
   *
   * Without this the options page's summary style, length, language, and theme
   * are stored but never applied, so changing them appears to do nothing.
   */
  async applyPreferences() {
    const response = await this.send('GET_USER_PREFERENCES', {});
    if (!response.success) return;

    this.preferences = response.data;
    setValue('summary-type', this.preferences.summaryType);
    setValue('target-language', this.preferences.targetLanguage);
    setValue('source-language', this.preferences.sourceLanguage || 'auto');

    const length = /** @type {HTMLInputElement | null} */ (
      document.querySelector(
        `input[name="summary-length"][value="${this.preferences.summaryLength}"]`
      )
    );
    if (length) length.checked = true;

    const dark =
      this.preferences.theme === 'dark' ||
      (this.preferences.theme === 'auto' &&
        Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches));
    document.body.classList.toggle('dark-theme', dark);
    document.body.dataset.theme = dark ? 'dark' : 'light';
  }

  async toggleTheme() {
    const isDark = document.body.classList.toggle('dark-theme');
    document.body.dataset.theme = isDark ? 'dark' : 'light';
    await this.send('UPDATE_USER_PREFERENCES', {
      theme: isDark ? 'dark' : 'light',
    });
  }

  setupEventListeners() {
    document.querySelectorAll('.tab-button').forEach(button => {
      button.addEventListener('click', event => {
        const tab = /** @type {HTMLElement} */ (event.currentTarget).dataset
          .tab;
        if (tab) this.switchToTab(tab);
      });
      button.addEventListener('keydown', event => {
        const e = /** @type {KeyboardEvent} */ (event);
        const tabs = Array.from(document.querySelectorAll('.tab-button'));
        const current = tabs.indexOf(button);
        const next =
          e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? tabs.length - 1
              : e.key === 'ArrowRight'
                ? (current + 1) % tabs.length
                : e.key === 'ArrowLeft'
                  ? (current + tabs.length - 1) % tabs.length
                  : -1;
        if (next < 0) return;
        e.preventDefault();
        const target = /** @type {HTMLElement} */ (tabs[next]);
        if (target.dataset.tab) this.switchToTab(target.dataset.tab);
        target.focus();
      });
    });

    on('settings-btn', 'click', () => chrome.runtime.openOptionsPage());
    on('theme-toggle', 'click', () => this.toggleTheme());
    on('open-workspace-btn', 'click', () => this.openWorkspace());
    on('document-file', 'change', event => this.importDocument(event));
    on('clear-chat-btn', 'click', () => this.clearChat());

    on('generate-summary-btn', 'click', () => this.generateSummary());
    on('copy-summary-btn', 'click', () =>
      this.copyToClipboard('summary-content')
    );
    on('export-summary-btn', 'click', () => this.exportSummary());

    on('send-chat-btn', 'click', () => this.sendChatMessage());
    on('chat-input', 'keydown', event => {
      const e = /** @type {KeyboardEvent} */ (event);
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.sendChatMessage();
      }
    });
    document.querySelectorAll('.suggestion-chip').forEach(chip => {
      chip.addEventListener('click', event => {
        setValue(
          'chat-input',
          /** @type {HTMLElement} */ (event.currentTarget).dataset.prompt ||
            /** @type {HTMLElement} */ (event.currentTarget).textContent ||
            ''
        );
        this.sendChatMessage();
      });
    });

    on('translate-btn', 'click', () => this.translateContent());
    on('swap-languages', 'click', () => this.swapLanguages());
    on('source-language', 'change', () =>
      this.persistLanguages('sourceLanguage')
    );
    on('target-language', 'change', () =>
      this.persistLanguages('targetLanguage')
    );
    on('copy-translation-btn', 'click', () =>
      this.copyToClipboard('translation-content')
    );

    document.querySelectorAll('.analyze-btn').forEach(button => {
      button.addEventListener('click', event => {
        const type = /** @type {HTMLElement} */ (event.currentTarget).dataset
          .type;
        if (type) this.runAnalysis(type);
      });
    });

    on('page-stats-btn', 'click', () => this.showPageStatistics());
    on('extract-links-btn', 'click', () => this.extractPageLinks());
    on('export-data-btn', 'click', () => this.exportUserData());
    on('close-tools-results', 'click', () => hide('tools-results'));
  }

  /** @param {string} tabName */
  switchToTab(tabName) {
    document.querySelectorAll('.tab-button').forEach(button => {
      const tab = /** @type {HTMLElement} */ (button);
      const selected = tab.dataset.tab === tabName;
      tab.classList.toggle('active', selected);
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const panel = document.getElementById(`${tab.dataset.tab}-tab`);
      if (panel) {
        panel.classList.toggle('active', selected);
        panel.hidden = !selected;
      }
    });
  }

  // ------------------------------------------------------------------ content

  /** @param {number} [generation] */
  async extractCurrentPageContent(generation = this.documentGeneration) {
    const requestedTab = Number(
      new URLSearchParams(window.location.search).get('tabId')
    );
    const activeTab =
      Number.isSafeInteger(requestedTab) && requestedTab > 0
        ? await chrome.tabs.get(requestedTab)
        : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];

    if (this.documentGeneration !== generation) return;

    if (!activeTab?.id || (activeTab.url && !/^https?:/.test(activeTab.url))) {
      this.setPageInfo(
        'This page cannot be read',
        'Extensions cannot access browser or store pages'
      );
      return;
    }

    this.setPageInfo(activeTab.title || 'Untitled', 'Reading page…');
    this.sourceTabId = activeTab.id ?? null;

    const response = await this.send('EXTRACT_PAGE_CONTENT', {
      tabId: activeTab.id,
    });
    if (this.documentGeneration !== generation) return;
    if (!response.success) {
      this.setPageInfo(activeTab.title || 'Untitled', response.error);
      return;
    }

    await this.acceptDocument(response.data, generation);
  }

  /** @param {any} content @param {number} [generation] */
  async acceptDocument(content, generation) {
    validateDocument(content.mainText);
    if (generation === undefined) generation = ++this.documentGeneration;
    if (generation !== this.documentGeneration) return;
    const chatGeneration = ++this.chatGeneration;
    this.chatHistoryPending = true;
    this.pageContent = content;
    this.conversationHistory = [];
    this.lastSummary = null;
    this.lastTranslation = null;
    this.warnedAboutChatTruncation = false;
    if (content.url?.startsWith('local-document:')) this.sourceTabId = null;
    hide('summary-results');
    show('summary-empty', 'flex');
    hide('translation-results');
    hide('tools-results');
    document.querySelectorAll('.analysis-result').forEach(result => {
      result.textContent = 'Run this analysis for this document.';
    });
    setHtml('chat-history', '');
    const words = countWords(content.mainText);
    this.setPageInfo(
      content.title,
      `${words.toLocaleString()} words · ~${Math.max(1, Math.round(words / 200))} min read · Ready`
    );
    const headings = (content.headings || [])
      .slice(0, 6)
      .map(/** @param {any} h */ h => h.text);
    setText(
      'page-overview',
      headings.length
        ? `In this document: ${headings.join(' · ')}`
        : 'Ready to summarize, ask questions, or turn this document into study notes.'
    );
    setText('chat-memory-status', 'Loading saved conversation…');
    const response = await this.send('GET_DOCUMENT_HISTORY', {
      url: content.url,
      content: content.mainText,
    });
    if (this.pageContent !== content) return;
    if (response.success && response.data.summaries?.[0] && !this.lastSummary)
      this.renderSummary(response.data.summaries[0], true);
    if (this.chatGeneration !== chatGeneration) return;
    this.chatHistoryPending = false;
    const conversations = response.success
      ? response.data.conversations || []
      : [];
    for (const exchange of conversations) {
      this.addChatMessage('user', exchange.question);
      this.addChatMessage('assistant', exchange.answer, exchange.cutOff);
      this.addChatSources(exchange.sources || []);
      this.conversationHistory.push(
        { role: 'user', content: exchange.question },
        { role: 'assistant', content: exchange.answer }
      );
    }
    setText(
      'chat-memory-status',
      !response.success
        ? 'Saved conversation unavailable'
        : response.data.memoryEnabled === false
          ? 'Chat memory is off in Settings'
          : conversations.length
            ? `Restored ${conversations.length} exchanges for this document`
            : 'Chats are remembered for this document'
    );
  }

  openWorkspace() {
    const query = this.sourceTabId ? `&tabId=${this.sourceTabId}` : '';
    chrome.tabs.create({
      url: chrome.runtime.getURL(`popup.html?workspace=1${query}`),
    });
  }

  /** @param {Event} event */
  async importDocument(event) {
    if (this.isProcessing) return;
    const input = /** @type {HTMLInputElement} */ (event.target);
    const file = input.files?.[0];
    if (!file) return;
    await this.withLoading('Reading your document locally…', async () => {
      if (!/\.(txt|md|markdown)$/i.test(file.name))
        throw new Error(
          'Choose a plain-text or Markdown file. PDF and EPUB import is not available yet.'
        );
      if (file.size > MAX_DOCUMENT_CHARS * 4)
        throw new Error('File is too large. Import a smaller part.');
      const text = await file.text();
      await this.acceptDocument({
        title: file.name,
        url: `local-document:${encodeURIComponent(file.name)}`,
        mainText: text,
        headings: [],
        language: 'unknown',
      });
      input.value = '';
    });
  }

  async clearChat() {
    if (!this.requireContent() || this.isProcessing) return;
    await this.withLoading('Clearing this document’s chat…', async () => {
      const response = await this.send('CLEAR_DOCUMENT_CHAT', {
        url: this.pageContent.url,
        content: this.pageContent.mainText,
      });
      if (!response.success) throw new Error(response.error);
      this.chatGeneration += 1;
      this.chatHistoryPending = false;
      this.conversationHistory = [];
      setHtml('chat-history', '');
      setText('chat-memory-status', 'Chat cleared for this document');
    });
  }

  /** @param {'sourceLanguage' | 'targetLanguage'} [changed] */
  async persistLanguages(changed) {
    const languages = {
      targetLanguage: value('target-language'),
      sourceLanguage: value('source-language'),
    };
    // A single control change must not overwrite a sibling edited in Settings.
    // An explicit swap changes both controls and therefore persists both.
    const response = await this.send(
      'UPDATE_USER_PREFERENCES',
      changed ? { [changed]: languages[changed] } : languages
    );
    if (!response.success) this.showToast(response.error, 'error');
  }

  // -------------------------------------------------------------------- tasks

  async generateSummary() {
    if (!this.requireContent()) return;

    await this.withLoading('Generating summary…', async () => {
      const response = await this.send('GENERATE_CONTENT_SUMMARY', {
        content: this.pageContent.mainText,
        url: this.pageContent.url,
        title: this.pageContent.title,
        summaryType: value('summary-type') || 'key-points',
        targetLength: checkedValue('summary-length') || 'medium',
      });

      if (!response.success) throw new Error(response.error);

      this.renderSummary(response.data, Boolean(response.data.cached));
    });
  }

  /** @param {any} data @param {boolean} cached */
  renderSummary(data, cached) {
    this.lastSummary = data;
    setHtml('summary-content', renderMarkdown(data.summary));
    setText('summary-provider', `${data.provider} · ${data.model}`);
    setText(
      'summary-confidence',
      `${cached ? 'Saved summary · ' : ''}${describeCoverage(data)}`
    );
    setText('summary-cut-off', data.cutOff ? CUT_OFF_NOTICE : '');
    show('summary-results');
    hide('summary-empty');
    if (data.historyWarning) {
      setText('summary-confidence', `${describeCoverage(data)} · Not saved`);
      this.showToast(data.historyWarning, 'warning');
    }
  }

  async sendChatMessage() {
    if (this.isProcessing) return;
    const question = value('chat-input').trim();
    if (!question || !this.requireContent()) return;

    this.chatGeneration += 1;
    if (this.chatHistoryPending) {
      this.chatHistoryPending = false;
      setText('chat-memory-status', 'Current conversation');
    }
    setValue('chat-input', '');
    this.addChatMessage('user', question);

    await this.withLoading('Thinking…', async () => {
      const response = await this.send('ANSWER_CONTEXTUAL_QUESTION', {
        question,
        context: this.pageContent.mainText,
        url: this.pageContent.url,
        title: this.pageContent.title,
        conversationHistory: this.conversationHistory.slice(-6),
      });

      if (!response.success) {
        this.addChatMessage('assistant', response.error);
        return;
      }

      this.addChatMessage(
        'assistant',
        response.data.answer,
        response.data.cutOff
      );
      this.addChatSources(response.data.sources || [], response.data.retrieval);
      if (response.data.historyWarning) {
        setText('chat-memory-status', response.data.historyWarning);
        this.showToast(response.data.historyWarning, 'warning');
      }

      // Compatibility with an older worker response while an extension reloads.
      // Current retrieval responses report passage coverage through sources.
      if (response.data.truncated && !this.warnedAboutChatTruncation) {
        this.warnedAboutChatTruncation = true;
        this.addChatMessage(
          'assistant',
          '_Note: this page is long, so answers use only its first section._'
        );
      }

      this.conversationHistory.push(
        { role: 'user', content: question },
        { role: 'assistant', content: response.data.answer }
      );
    });
  }

  async translateContent() {
    if (!this.requireContent()) return;

    await this.withLoading('Translating…', async () => {
      const translateWholePage = isChecked('translate-page');
      const response = await this.send('TRANSLATE_CONTENT', {
        text: translateWholePage
          ? this.pageContent.mainText
          : this.pageContent.mainText.slice(0, 2000),
        targetLanguage: value('target-language') || 'en',
        sourceLanguage: value('source-language') || 'auto',
      });

      if (!response.success) throw new Error(response.error);

      this.lastTranslation = response.data;
      setHtml('translation-content', renderMarkdown(response.data.text));
      setText(
        'detected-language',
        `${response.data.provider} · ${response.data.model}`
      );
      setText(
        'translation-confidence',
        response.data.truncated ? 'Truncated' : ''
      );
      setText(
        'translation-cut-off',
        response.data.cutOff ? CUT_OFF_NOTICE : ''
      );
      show('translation-results');
    });
  }

  /** @param {string} type */
  async runAnalysis(type) {
    if (!this.requireContent()) return;
    const content = this.pageContent;

    const target = document.getElementById(`${type}-result`);
    if (target) target.innerHTML = '<div class="loading-spinner"></div>';

    try {
      if (type === 'readability') {
        // Computed locally — no reason to spend an API call on arithmetic.
        const { score, level } = readabilityScore(this.pageContent.mainText);
        if (target)
          target.textContent = `Flesch reading ease ${score} — ${level}`;
        return;
      }

      /** @type {Record<string, string>} */
      const actions = {
        sentiment: 'ANALYZE_SENTIMENT',
        tags: 'GENERATE_SMART_TAGS',
        insights: 'EXTRACT_KEY_INSIGHTS',
        entities: 'EXTRACT_ENTITIES',
      };
      const action = actions[type];
      if (!action) throw new Error(`No analysis available for "${type}"`);

      const response = await this.send(action, {
        text: content.mainText,
      });
      if (this.pageContent !== content) return;
      if (!response.success) throw new Error(response.error);

      if (!target) return;
      if (type === 'sentiment') {
        target.textContent = `${response.data.sentiment} — ${response.data.reason}`;
      } else if (type === 'tags') {
        target.textContent = response.data.tags.join(', ');
      } else {
        target.innerHTML = renderMarkdown(response.data.text);
      }
      if (response.data.cutOff) target.appendChild(cutOffNote());
      if (response.data.truncated) {
        const notice = document.createElement('p');
        notice.className = 'coverage-note';
        notice.textContent =
          'Partial analysis: uses only the first 24,000 characters of this document.';
        target.appendChild(notice);
      }
    } catch (error) {
      /** @type {any} */
      const err = error;
      if (this.pageContent === content && target)
        target.textContent = err.message;
    }
  }

  // -------------------------------------------------------------------- tools

  showPageStatistics() {
    if (!this.requireContent()) return;
    const text = this.pageContent.mainText;
    this.showToolsResult(`
      <ul>
        <li><strong>${countWords(text).toLocaleString()}</strong> words</li>
        <li><strong>${text.length.toLocaleString()}</strong> characters</li>
        <li><strong>${this.pageContent.headings.length}</strong> headings</li>
        <li>~<strong>${Math.max(1, Math.round(countWords(text) / 200))}</strong> min read</li>
        <li>Language: <strong>${escapeHtml(this.pageContent.language)}</strong></li>
      </ul>`);
  }

  async extractPageLinks() {
    const content = this.pageContent;
    if (!this.sourceTabId) {
      this.showToolsResult(
        '<p>Links are available for a source web page. Imported text has no live page links.</p>'
      );
      return;
    }

    try {
      const response = await chrome.tabs.sendMessage(this.sourceTabId, {
        action: 'extractLinks',
      });
      if (this.pageContent !== content) return;
      if (!response?.success)
        throw new Error(response?.error || 'Could not read links');

      const links = response.data.slice(0, 100);
      this.showToolsResult(
        `<p>${links.length} link(s)</p><ul>${links
          .map(
            /** @param {any} l */ l =>
              `<li>${escapeHtml(l.text || l.href)}<br><small>${escapeHtml(l.href)}</small></li>`
          )
          .join('')}</ul>`
      );
    } catch (error) {
      /** @type {any} */
      const err = error;
      if (this.pageContent === content)
        this.showToolsResult(`<p>${escapeHtml(err.message)}</p>`);
    }
  }

  async exportUserData() {
    const response = await this.send('EXPORT_USER_DATA', {});
    if (!response.success) {
      this.showToast(response.error, 'error');
      return;
    }
    downloadJson(response.data, `genai-export-${Date.now()}.json`);
    this.showToast('Export downloaded');
  }

  exportSummary() {
    if (!this.lastSummary) {
      this.showToast('Generate a summary first', 'error');
      return;
    }
    downloadJson(
      {
        ...this.lastSummary,
        url: this.pageContent?.url,
        title: this.pageContent?.title,
      },
      `summary-${Date.now()}.json`
    );
  }

  // ------------------------------------------------------------------ helpers

  /**
   * @param {string} actionType
   * @param {any} payload
   * @returns {Promise<any>}
   */
  async send(actionType, payload) {
    try {
      return await chrome.runtime.sendMessage({
        actionType,
        requestId: `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        payload,
      });
    } catch (error) {
      /** @type {any} */
      const err = error;
      return {
        success: false,
        error: `Extension service unavailable: ${err.message}`,
      };
    }
  }

  async updateProviderStatus() {
    const response = await this.send('GET_PROVIDER_STATUS', {});
    const badge = document.getElementById('provider-indicator');
    if (!response.success) {
      setText('provider-name', 'Service unavailable');
      return;
    }

    const { provider, configured } = response.data;
    setText(
      'provider-name',
      configured ? provider : `${provider} — no API key`
    );
    badge?.classList.toggle('active', configured);
    if (!configured) {
      this.showToast(
        'Add an API key in Settings to enable AI features',
        'error'
      );
    }
  }

  /** @returns {boolean} */
  requireContent() {
    if (this.pageContent?.mainText) return true;
    this.showToast('No readable page content', 'error');
    return false;
  }

  /**
   * @param {string} message
   * @param {() => Promise<void>} work
   */
  async withLoading(message, work) {
    if (this.isProcessing) return;
    this.isProcessing = true;
    this.showLoading(message);
    try {
      await work();
    } catch (error) {
      /** @type {any} */
      const err = error;
      this.showToast(err.message, 'error');
    } finally {
      this.isProcessing = false;
      this.hideLoading();
    }
  }

  /** @param {string} role @param {string} content @param {boolean} [cutOff] */
  addChatMessage(role, content, cutOff = false) {
    const history = document.getElementById('chat-history');
    if (!history) return;

    const message = document.createElement('div');
    message.className = `chat-message ${role}`;

    const avatar = document.createElement('div');
    avatar.className = `${role}-avatar`;
    avatar.textContent = role === 'user' ? 'You' : 'GenAI';

    const body = document.createElement('div');
    body.className = 'message-content';
    body.innerHTML = renderMarkdown(content);
    if (cutOff) body.appendChild(cutOffNote());

    message.append(avatar, body);
    history.appendChild(message);
    history.scrollTop = history.scrollHeight;
  }

  /** @param {any[]} sources @param {any} [retrieval] */
  addChatSources(sources, retrieval) {
    if (!Array.isArray(sources) || !sources.length) return;
    const details = document.createElement('details');
    details.className = 'chat-sources';
    details.addEventListener('toggle', () => {
      if (details.open) details.scrollIntoView?.({ block: 'nearest' });
    });
    const summary = document.createElement('summary');
    summary.textContent = retrieval
      ? `${sources.length} of ${retrieval.total} passages used · ${retrieval.mode === 'overview' ? 'representative overview' : 'matched to your question'}`
      : `${sources.length} source excerpts`;
    details.appendChild(summary);
    for (const source of sources) {
      if (!source || typeof source.text !== 'string') continue;
      const excerpt = document.createElement('p');
      excerpt.textContent = `[${source.id}] ${source.excerpt || source.text}`;
      details.appendChild(excerpt);
    }
    document.getElementById('chat-history')?.appendChild(details);
  }

  swapLanguages() {
    const source = /** @type {HTMLSelectElement | null} */ (
      document.getElementById('source-language')
    );
    const target = /** @type {HTMLSelectElement | null} */ (
      document.getElementById('target-language')
    );
    if (!source || !target || source.value === 'auto') return;
    [source.value, target.value] = [target.value, source.value];
    this.persistLanguages();
  }

  /** @param {string} elementId */
  copyToClipboard(elementId) {
    const el = document.getElementById(elementId);
    if (!el) return;
    navigator.clipboard
      .writeText(el.innerText)
      .then(() => this.showToast('Copied to clipboard'))
      .catch(() => this.showToast('Could not copy', 'error'));
  }

  /** @param {string} html */
  showToolsResult(html) {
    setHtml('tools-results-content', html);
    show('tools-results');
  }

  /** @param {string} title @param {string} status */
  setPageInfo(title, status) {
    setText('current-page-title', title);
    setText('current-page-status', status);
    const info = document.getElementById('page-info');
    if (info) info.title = status;
  }

  /** @param {string} message @param {'info'|'error'|'success'|'warning'} [type] */
  showToast(message, type = 'success') {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => toast.remove(), 5000);
  }

  /** @param {string} message */
  showLoading(message) {
    setText('loading-text', message);
    document.getElementById('main-content')?.setAttribute('aria-busy', 'true');
    show('loading-overlay', 'flex');
  }

  hideLoading() {
    document.getElementById('main-content')?.setAttribute('aria-busy', 'false');
    hide('loading-overlay');
  }
}

// ------------------------------------------------------------------ utilities

/** @param {string} id @param {string} event @param {(e: Event) => void} handler */
function on(id, event, handler) {
  document.getElementById(id)?.addEventListener(event, handler);
}

/** @param {string} id @returns {string} */
function value(id) {
  const el = /** @type {HTMLInputElement | HTMLSelectElement | null} */ (
    document.getElementById(id)
  );
  return el ? el.value : '';
}

/** @param {string} id @param {string} v */
function setValue(id, v) {
  const el = /** @type {HTMLInputElement | null} */ (
    document.getElementById(id)
  );
  if (el) el.value = v;
}

/** @param {string} name @returns {string} */
function checkedValue(name) {
  const el = /** @type {HTMLInputElement | null} */ (
    document.querySelector(`input[name="${name}"]:checked`)
  );
  return el ? el.value : '';
}

/** @param {string} id @returns {boolean} */
function isChecked(id) {
  const el = /** @type {HTMLInputElement | null} */ (
    document.getElementById(id)
  );
  return Boolean(el?.checked);
}

/** @param {string} id @param {string} text */
function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

/** @param {string} id @param {string} html */
function setHtml(id, html) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = html;
}

/** @param {string} id @param {string} [display] */
function show(id, display = 'block') {
  const el = document.getElementById(id);
  if (el) el.style.display = display;
}

/** @param {string} id */
function hide(id) {
  const el = document.getElementById(id);
  if (el) el.style.display = 'none';
}

/** @returns {HTMLParagraphElement} */
function cutOffNote() {
  const note = document.createElement('p');
  note.className = 'cut-off-note';
  note.textContent = CUT_OFF_NOTICE;
  return note;
}

/** @param {string} text @returns {string} */
export function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Render the small markdown subset the prompts ask for, after escaping.
 * Model output is derived from untrusted page text, so it is never trusted as HTML.
 *
 * @param {string} text
 * @returns {string}
 */
export function renderMarkdown(text) {
  if (!text) return '';
  return escapeHtml(text)
    .replace(/^[-*]\s+(.*)$/gm, '<li>$1</li>')
    .replace(/(<li>[\s\S]*<\/li>)/, '<ul>$1</ul>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`(.+?)`/g, '<code>$1</code>')
    .replace(/\n/g, '<br>');
}

/**
 * Say how much of the page the summary actually covers.
 *
 * A summary of a 200,000-character page that silently used the first 24,000 is
 * indistinguishable from a complete one, so coverage is always stated.
 *
 * "Whole page" is claimed only when no reply behind the summary was cut off.
 *
 * @param {{ sections?: number, droppedChars?: number, cutOff?: boolean, sectionsCutOff?: number }} data
 * @returns {string}
 */
export function describeCoverage(data) {
  const sections = data.sections || 1;
  const dropped = data.droppedChars || 0;
  const sectionsCutOff = data.sectionsCutOff || 0;
  const complete = !data.cutOff && !sectionsCutOff;
  const parts = [];

  if (dropped > 0) {
    parts.push(
      `Very long page — summarized the first ${sections} sections, ` +
        `${dropped.toLocaleString()} characters not included`
    );
  } else if (sections > 1) {
    parts.push(
      `${complete ? 'Whole page, summarized' : 'Summarized'} across ${sections} sections`
    );
  } else if (complete) {
    parts.push('Whole page');
  }
  if (sectionsCutOff)
    parts.push(
      `AI notes cut off for ${sectionsCutOff} of ${sections} sections, so some points may be missing`
    );
  if (data.cutOff) parts.push('Cut off');
  return parts.join(' · ');
}

/** @param {string} text @returns {number} */
export function countWords(text) {
  const words = String(text || '')
    .trim()
    .match(/\S+/g);
  return words ? words.length : 0;
}

/**
 * Flesch reading ease, computed locally.
 *
 * @param {string} text
 * @returns {{ score: number, level: string }}
 */
export function readabilityScore(text) {
  const sentences = (text.match(/[.!?]+(\s|$)/g) || []).length || 1;
  const words = countWords(text) || 1;
  const syllables =
    (text.toLowerCase().match(/[aeiouy]{1,2}/g) || []).length || words;

  const score = Math.max(
    0,
    Math.min(
      100,
      Math.round(
        206.835 - 1.015 * (words / sentences) - 84.6 * (syllables / words)
      )
    )
  );

  const level =
    score >= 80
      ? 'Easy'
      : score >= 60
        ? 'Fairly easy'
        : score >= 40
          ? 'Fairly difficult'
          : 'Difficult';

  return { score, level };
}

/** @param {any} data @param {string} filename */
function downloadJson(data, filename) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

document.addEventListener('DOMContentLoaded', () => new PopupInterface(), {
  once: true,
});
