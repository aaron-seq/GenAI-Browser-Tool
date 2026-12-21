/**
 * @file utils/logger.js
 * @description Simple logging utility for debugging
 */

export class Logger {
  constructor(context = 'GenAI') {
    this.context = context;
    this.logLevel = 'info'; // debug, info, warn, error
  }

  /**
   * @param {string} message
   * @param {any} [data=null]
   */
  debug(message, data = null) {
    if (this.shouldLog('debug')) {
      console.debug(`[${this.context}] ${message}`, data || '');
    }
  }

  /**
   * @param {string} message
   * @param {any} [data=null]
   */
  info(message, data = null) {
    if (this.shouldLog('info')) {
      console.info(`[${this.context}] ${message}`, data || '');
    }
  }

  /**
   * @param {string} message
   * @param {any} [data=null]
   */
  warn(message, data = null) {
    if (this.shouldLog('warn')) {
      console.warn(`[${this.context}] ${message}`, data || '');
    }
  }

  /**
   * @param {string} message
   * @param {any} [data=null]
   */
  error(message, data = null) {
    if (this.shouldLog('error')) {
      console.error(`[${this.context}] ${message}`, data || '');
    }
  }

  /** @param {string} level */
  shouldLog(level) {
    /** @type {Record<string, number>} */
    const levels = { debug: 0, info: 1, warn: 2, error: 3 };
    return (levels[level] ?? 0) >= (levels[this.logLevel] ?? 0);
  }

  /** @param {string} level */
  setLogLevel(level) {
    this.logLevel = level;
  }
}
