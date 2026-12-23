/**
 * @file utils/validation-service.js
 * @description Validation for input crossing the extension's trust boundary.
 *
 * Deliberately small. The version this replaces exported a 14-method class of
 * which exactly two methods were ever called: URL checks, file-upload checks,
 * API-key format regexes, an HTML sanitizer, an entity decoder, and a schema
 * validator all had zero callers. They were deleted rather than maintained.
 *
 * The deleted set also included a `containsMaliciousContent` filter that guarded
 * `isValidQuestion`. It was worse than nothing:
 *
 *   1. Its patterns were instance fields carrying the `g` flag, and
 *      `RegExp.prototype.test` advances `lastIndex` on a global regex. Reusing
 *      one across calls meant the same question was blocked, then allowed, then
 *      blocked — a security check that alternated with call parity.
 *   2. `/on\w+\s*=/` rejected "Is there only one=1 result?", and `/<iframe/`
 *      rejected "What is the <iframe> for?".
 *
 * It also guarded nothing. A question is the user's own text, sent to the
 * provider the user configured. It is never evaluated, never interpolated into
 * markup, and reaches the DOM only through `renderMarkdown`, which escapes.
 */

/** Longest accepted question. Bounds token spend; not a security boundary. */
export const MAX_QUESTION_CHARS = 1000;

/**
 * True only for a sender that is one of this extension's own pages: the
 * popup, the workspace tab or the options page.
 *
 * Content scripts share the extension's id, so `sender.id` alone cannot tell
 * them apart, and the options page and workspace run in ordinary tabs, so
 * `sender.tab` cannot either. The browser-supplied `sender.url` (and
 * `sender.origin`, when present) must be on the extension's own origin. The
 * prefix ends in "/" so a look-alike id such as `<id>-other` does not match.
 *
 * @param {any} sender
 * @returns {boolean}
 */
export function isExtensionPageSender(sender) {
  const runtime = globalThis.chrome?.runtime;
  const ownId = runtime?.id;
  if (!ownId || typeof runtime.getURL !== 'function') return false;
  if (!sender || sender.id !== ownId) return false;

  const base = runtime.getURL('');
  if (typeof sender.url !== 'string' || !sender.url.startsWith(base))
    return false;
  if (sender.origin !== undefined && `${sender.origin}/` !== base) return false;
  return true;
}

/**
 * Accept a `chrome.runtime` message only if it is well formed and came from
 * one of this extension's own pages. Fails closed when the extension's
 * identity is unavailable.
 *
 * `externally_connectable` is not declared, so web pages and other
 * extensions cannot message the worker. Content scripts can, which is why
 * the sender's page must be checked as well as its id. Unknown `actionType`
 * values are rejected by the router's `default` case before any work happens,
 * so this does not duplicate that list.
 *
 * @param {any} message
 * @param {any} sender
 * @returns {boolean}
 */
export function validateMessage(message, sender) {
  if (!message || typeof message !== 'object') return false;
  if (typeof message.actionType !== 'string' || message.actionType.length === 0)
    return false;
  return isExtensionPageSender(sender);
}

/**
 * A question is valid when it is a non-empty string within the length cap.
 *
 * @param {any} question
 * @returns {boolean}
 */
export function isValidQuestion(question) {
  if (typeof question !== 'string') return false;
  const trimmed = question.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_QUESTION_CHARS;
}
