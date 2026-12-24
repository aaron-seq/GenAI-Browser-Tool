/**
 * @file services/notification-manager.js
 * @description Desktop notifications for background actions.
 *
 * `iconUrl` must resolve to a packaged file that decodes as an image. Chrome
 * loads it before showing anything and rejects the whole notification if it
 * cannot; `tests/assets/icons.test.js` decodes the file named here.
 */

const ICON_PATH = 'assets/icons/icon-128.png';

export class NotificationManager {
  /** @param {string} message */
  showError(message) {
    this.create('GenAI Browser Tool', message);
  }

  /** @param {string} title @param {string} message */
  showSuccess(title, message) {
    this.create(title, message);
  }

  /** @param {string} title @param {string} message */
  create(title, message) {
    if (typeof chrome === 'undefined' || !chrome.notifications) return;
    chrome.notifications.create({
      type: 'basic',
      iconUrl: chrome.runtime.getURL(ICON_PATH),
      title,
      message,
    });
  }
}
