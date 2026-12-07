/**
 * Sharing & Permalink Utilities.
 * - Builds canonical record permalinks from window.location (origin + pathname), never stale siteConfig.siteUrl.
 * - Builds X (Twitter) Web Intent share URLs (https://twitter.com/intent/tweet).
 * - Triggers Web Share API where supported, with clipboard copy fallback.
 * - Strictly excludes any prompt text (none exists in the site by design).
 */

export const SITE_CANONICAL_URL = 'https://tosh1000950.github.io/prompt-zukan/';
export const DEFAULT_SITE_NAME = 'みんなのプロンプト図鑑';
export const DEFAULT_SITE_TAGLINE = 'Xでバズった画像・動画プロンプトを、作者のポストで見る図鑑';
export const SITE_SHARE_TEXT = `${DEFAULT_SITE_NAME}｜${DEFAULT_SITE_TAGLINE}`;
export const SHARE_COPIED_MESSAGE = 'リンクをコピーしました';

export const X_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" focusable="false"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>';

export const SHARE_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" focusable="false"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>';

/**
 * Build canonical record permalink `<origin><pathname>?r=<recordId>`.
 * Always derives the base URL from window.location (origin + pathname).
 * @param {string} recordId
 * @param {{ origin?: string, pathname?: string }} [loc]
 * @returns {string}
 */
export function buildRecordPermalink(recordId, loc = typeof window !== 'undefined' ? window.location : null) {
  const origin = loc?.origin && loc.origin !== 'null' ? loc.origin : '';
  const pathname = loc?.pathname || '/';
  const params = new URLSearchParams();
  params.set('r', String(recordId || '').trim());
  return `${origin}${pathname}?${params.toString()}`;
}

/**
 * Build share text for a record: "<record title> | みんなのプロンプト図鑑".
 * @param {string} title
 * @param {string} [siteName=DEFAULT_SITE_NAME]
 * @returns {string}
 */
export function buildRecordShareText(title, siteName = DEFAULT_SITE_NAME) {
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  const cleanSite = typeof siteName === 'string' && siteName.trim() ? siteName.trim() : DEFAULT_SITE_NAME;
  return cleanTitle ? `${cleanTitle} | ${cleanSite}` : cleanSite;
}

/**
 * Build an X (Twitter) intent URL: https://twitter.com/intent/tweet?text=...&url=...
 * @param {{ text: string, url: string }} params
 * @returns {string}
 */
export function buildXShareIntentUrl({ text, url }) {
  const intent = new URL('https://twitter.com/intent/tweet');
  if (typeof text === 'string' && text) {
    intent.searchParams.set('text', text);
  }
  if (typeof url === 'string' && url) {
    intent.searchParams.set('url', url);
  }
  return intent.toString();
}

/**
 * Copy plain text to the clipboard using Clipboard API with execCommand('copy') fallback.
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export async function copyTextToClipboard(text) {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to textarea copy fallback
    }
  }

  if (typeof document === 'undefined' || !document.body) {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);

  const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  textarea.focus();
  textarea.select();

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    textarea.remove();
    if (previouslyFocused && previouslyFocused.isConnected) {
      previouslyFocused.focus({ preventScroll: true });
    }
  }

  return copied;
}

/**
 * Share via Web Share API when available; otherwise copy URL to clipboard.
 * @param {{ title: string, text: string, url: string }} payload
 * @returns {Promise<'shared' | 'copied' | 'aborted' | 'failed'>}
 */
export async function shareOrCopyLink({ title, text, url }) {
  const shareData = { title, text, url };
  let canUseWebShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  if (canUseWebShare && typeof navigator.canShare === 'function') {
    try {
      canUseWebShare = navigator.canShare(shareData);
    } catch {
      canUseWebShare = false;
    }
  }

  if (canUseWebShare) {
    try {
      await navigator.share(shareData);
      return 'shared';
    } catch (err) {
      if (err && err.name === 'AbortError') {
        return 'aborted';
      }
      // Fall back to clipboard copy on non-abort errors
    }
  }

  const copied = await copyTextToClipboard(url);
  return copied ? 'copied' : 'failed';
}
