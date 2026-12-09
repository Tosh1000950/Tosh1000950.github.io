/**
 * List View & reusable Prompt Card component.
 *
 * Strictly adheres to SPEC §4.2:
 * - Displays large direct-linked X images (pbs.twimg.com) using `name=small/medium`.
 * - Overlays site's own UI (Japanese title, tags, author @handle, model, category, style, language, likes snapshot) on cards.
 * - NEVER places official X embeds in the list view.
 * - Defaults to original post date newest first (originalPostedAt descending) per SPEC §5.1.
 */

import {
  POST_STYLES,
  PROMPT_LANGUAGES,
  buildCardImageSrcSet,
  buildPbsImageUrl,
  formatDateJa,
  formatLikesExactJa,
  formatLikesShortJa,
  formatOriginalPostDateJa,
  getOriginalPostSortMs,
  getPostCardThumbnail,
  getPromptLanguageLabel,
  getStyleLabel,
  hasSeparatePromptPost,
  isValidLikesCount,
  isVideoPost,
  normalizeHandle,
  normalizeImageItem,
  normalizeTagKey,
} from '../url-utils.js';

export const DEFAULT_TIER1_TAG_LIMIT = 12;
export const VIEW_MODE_STORAGE_KEY = 'prompt-zukan-view-mode';
export const DEFAULT_VIEW_MODE = 'grid';
const SEARCH_DEBOUNCE_MS = 120;

const GRID_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" focusable="false"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>';

const LARGE_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" focusable="false"><rect x="3" y="3" width="18" height="12" rx="1.5"/><line x1="3" y1="19" x2="21" y2="19"/></svg>';

/**
 * Normalize a list view mode value to 'grid' or 'large' (defaults to 'grid').
 * @param {unknown} mode
 * @returns {'grid' | 'large'}
 */
export function normalizeViewMode(mode) {
  return mode === 'large' ? 'large' : DEFAULT_VIEW_MODE;
}

/**
 * Read persisted list view mode from localStorage (defaults to 'grid' when missing/invalid).
 * @returns {'grid' | 'large'}
 */
export function readSavedViewMode() {
  try {
    return normalizeViewMode(localStorage.getItem(VIEW_MODE_STORAGE_KEY));
  } catch {
    return DEFAULT_VIEW_MODE;
  }
}

/**
 * Persist list view mode to localStorage under 'prompt-zukan-view-mode'.
 * @param {unknown} mode
 * @returns {'grid' | 'large'}
 */
export function saveViewMode(mode) {
  const normalized = normalizeViewMode(mode);
  try {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage errors in restricted contexts
  }
  return normalized;
}

const tagUiState = {
  expanded: false,
  lastAutoExpandedTag: '',
};

let searchDebounceTimer = null;

function clearSearchDebounce() {
  if (searchDebounceTimer !== null) {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
  }
}

/**
 * Reset in-memory tier-2 expansion state (used for deterministic tests).
 */
export function resetTagUiState() {
  tagUiState.expanded = false;
  tagUiState.lastAutoExpandedTag = '';
}

/**
 * Partition tags from the current record set into Tier 1 (always visible, up to tier1Limit)
 * and Tier 2 (collapsed by default).
 *
 * Ordering rules (SPEC §5.1):
 * - Tier 1: pinned tags that actually occur in posts (in siteConfig.pinnedTags order, matched tolerantly),
 *   followed by remaining tags sorted by usage count descending (ties by name), capped at tier1Limit total.
 * - Tier 2: all remaining tags sorted by usage count descending (ties by name).
 * - Counts are computed at runtime as the number of distinct records carrying each tag.
 *
 * @param {Array<object>} posts
 * @param {Array<string>} [pinnedTags=[]]
 * @param {number} [tier1Limit=DEFAULT_TIER1_TAG_LIMIT]
 * @returns {{ tier1: Array<{ tag: string, count: number, isPinned: boolean, pinnedIndex: number }>, tier2: Array<{ tag: string, count: number, isPinned: boolean, pinnedIndex: number }>, totalCount: number }}
 */
export function buildTieredTags(posts, pinnedTags = [], tier1Limit = DEFAULT_TIER1_TAG_LIMIT) {
  const safePosts = Array.isArray(posts) ? posts : [];
  const safePinned = Array.isArray(pinnedTags) ? pinnedTags : [];
  const limit = Number.isInteger(tier1Limit) && tier1Limit > 0 ? tier1Limit : DEFAULT_TIER1_TAG_LIMIT;

  const pinnedOrder = new Map();
  safePinned.forEach((rawPinned, idx) => {
    const key = normalizeTagKey(rawPinned);
    if (key && !pinnedOrder.has(key)) {
      pinnedOrder.set(key, idx);
    }
  });

  const tagCounts = new Map();
  safePosts.forEach((post) => {
    if (!post || !Array.isArray(post.tags)) return;
    const seenInPost = new Set();
    post.tags.forEach((rawTag) => {
      if (typeof rawTag !== 'string') return;
      const trimmed = rawTag.trim();
      if (!trimmed || seenInPost.has(trimmed)) return;
      seenInPost.add(trimmed);
      tagCounts.set(trimmed, (tagCounts.get(trimmed) || 0) + 1);
    });
  });

  const pinnedEntries = [];
  const regularEntries = [];

  for (const [tag, count] of tagCounts.entries()) {
    const normKey = normalizeTagKey(tag);
    const pinnedIndex = normKey && pinnedOrder.has(normKey) ? pinnedOrder.get(normKey) : -1;
    const entry = {
      tag,
      count,
      isPinned: pinnedIndex !== -1,
      pinnedIndex,
    };
    if (entry.isPinned) {
      pinnedEntries.push(entry);
    } else {
      regularEntries.push(entry);
    }
  }

  const compareByCountDescThenName = (a, b) =>
    b.count - a.count || a.tag.localeCompare(b.tag, 'ja');

  pinnedEntries.sort((a, b) => a.pinnedIndex - b.pinnedIndex || compareByCountDescThenName(a, b));
  regularEntries.sort(compareByCountDescThenName);

  const ordered = [...pinnedEntries, ...regularEntries];
  const tier1 = ordered.slice(0, limit);
  const tier2 = ordered.slice(limit).sort(compareByCountDescThenName);

  return {
    tier1,
    tier2,
    totalCount: tagCounts.size,
  };
}

export const SORT_OPTIONS = Object.freeze([
  { value: 'original-desc', label: '元の投稿日（新しい順）' },
  { value: 'original-asc', label: '元の投稿日（古い順）' },
  { value: 'likes-desc', label: 'いいね数順（収集時点）' },
  { value: 'popularity-desc', label: '人気順' },
  { value: 'published-desc', label: '掲載日（新しい順）' },
]);

export function normalizeSortKey(sortBy) {
  switch (sortBy) {
    case 'original-asc':
      return 'original-asc';
    case 'likes-desc':
    case 'likes':
      return 'likes-desc';
    case 'popularity-desc':
    case 'popularity':
      return 'popularity-desc';
    case 'published-desc':
    case 'published':
      return 'published-desc';
    case 'original-desc':
    case 'original':
    default:
      return 'original-desc';
  }
}

/**
 * Compute popularity score for a post:
 * (likesAtCuration or 0) + 2 * (repostsAtCuration or 0).
 * Treats null/missing/non-number/non-finite values as 0.
 * @param {object} post
 * @returns {number}
 */
export function getPopularityScore(post) {
  const likes =
    typeof post?.likesAtCuration === 'number' && Number.isFinite(post.likesAtCuration)
      ? post.likesAtCuration
      : 0;
  const reposts =
    typeof post?.repostsAtCuration === 'number' && Number.isFinite(post.repostsAtCuration)
      ? post.repostsAtCuration
      : 0;
  return likes + 2 * reposts;
}

/**
 * Check whether a post matches a client-side keyword search query (case-insensitive substring).
 * Targets: post.title, post.author.name, post.author.handle (with or without leading @),
 * any entry of post.tags, and post.category. (Model name and summary are excluded.)
 * @param {object} post
 * @param {string} rawQuery
 * @returns {boolean}
 */
export function matchesSearchQuery(post, rawQuery) {
  const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
  if (!query) return true;
  if (!post || typeof post !== 'object') return false;

  const needle = query.toLowerCase();
  const contains = (value) =>
    typeof value === 'string' && value.toLowerCase().includes(needle);

  if (contains(post.title)) return true;
  if (contains(post.author?.name)) return true;
  if (contains(post.category)) return true;

  const cleanHandle = normalizeHandle(post.author?.handle).toLowerCase();
  if (cleanHandle) {
    const handleNeedle = needle.startsWith('@') ? needle.slice(1) : needle;
    if (handleNeedle ? cleanHandle.includes(handleNeedle) : `@${cleanHandle}`.includes(needle)) {
      return true;
    }
  }

  if (Array.isArray(post.tags)) {
    for (const tag of post.tags) {
      if (contains(tag)) return true;
    }
  }

  return false;
}

function compareDatesDesc(a, b) {
  const sa = typeof a === 'string' ? a.trim() : '';
  const sb = typeof b === 'string' ? b.trim() : '';
  if (sa === sb) return 0;
  if (!sa) return 1;
  if (!sb) return -1;
  return sb.localeCompare(sa);
}

function compareDatesAsc(a, b) {
  const sa = typeof a === 'string' ? a.trim() : '';
  const sb = typeof b === 'string' ? b.trim() : '';
  if (sa === sb) return 0;
  if (!sa) return 1;
  if (!sb) return -1;
  return sa.localeCompare(sb);
}

function compareOriginalDatesDesc(a, b) {
  const ma = getOriginalPostSortMs(a);
  const mb = getOriginalPostSortMs(b);
  if (ma !== null && mb !== null) {
    if (ma === mb) return 0;
    return mb - ma;
  }
  if (ma !== null) return -1;
  if (mb !== null) return 1;
  return compareDatesDesc(a?.originalPostedAt, b?.originalPostedAt);
}

function compareOriginalDatesAsc(a, b) {
  const ma = getOriginalPostSortMs(a);
  const mb = getOriginalPostSortMs(b);
  if (ma !== null && mb !== null) {
    if (ma === mb) return 0;
    return ma - mb;
  }
  if (ma !== null) return -1;
  if (mb !== null) return 1;
  return compareDatesAsc(a?.originalPostedAt, b?.originalPostedAt);
}

function compareLikesDesc(a, b) {
  const hasA = isValidLikesCount(a);
  const hasB = isValidLikesCount(b);
  if (hasA && hasB) return b - a;
  if (hasA) return -1;
  if (hasB) return 1;
  return 0;
}

/**
 * Create a single direct-linked image / video-thumbnail card element
 * (reused in List, Weekly, and Author views).
 * @param {object} post
 * @param {{ sortBy?: string }} [options]
 * @returns {HTMLElement}
 */
export function createPromptCard(post, { sortBy = 'original-desc' } = {}) {
  const isVideo = isVideoPost(post);
  const article = document.createElement('article');
  article.className = isVideo ? 'prompt-card prompt-card--video' : 'prompt-card';
  article.dataset.postId = post.id;
  article.dataset.mediaType = isVideo ? 'video' : 'image';
  if (post.style) {
    article.dataset.style = post.style;
  }
  if (post.promptLanguage) {
    article.dataset.promptLanguage = post.promptLanguage;
  }
  if (isValidLikesCount(post.likesAtCuration)) {
    article.dataset.likesAtCuration = String(post.likesAtCuration);
  }
  if (isValidLikesCount(post.repostsAtCuration)) {
    article.dataset.repostsAtCuration = String(post.repostsAtCuration);
  }

  const images = (Array.isArray(post.images) ? post.images : [])
    .map((item) => normalizeImageItem(item, post.title))
    .filter(Boolean);
  const primaryThumb = getPostCardThumbnail(post);
  const mediumUrl = primaryThumb ? buildPbsImageUrl(primaryThumb.url, 'medium') : null;
  const srcSet = primaryThumb ? buildCardImageSrcSet(primaryThumb.url) : '';

  const mediaWrap = document.createElement('div');
  mediaWrap.className = 'card-media';

  if (mediumUrl) {
    const img = document.createElement('img');
    img.className = 'card-img';
    img.src = mediumUrl;
    if (srcSet) {
      img.srcset = srcSet;
      img.sizes = '(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 340px';
    }
    img.alt = primaryThumb.alt || post.title;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      img.remove();
      mediaWrap.appendChild(createCardImageFallback(isVideo));
    });
    mediaWrap.appendChild(img);
  } else {
    mediaWrap.appendChild(createCardImageFallback(isVideo));
  }

  // Site-UI play-badge overlay for video posts (SPEC §4.2 — thumbnail direct link, playback only in detail embed)
  if (isVideo) {
    const playOverlay = document.createElement('div');
    playOverlay.className = 'card-play-overlay';
    playOverlay.setAttribute('aria-hidden', 'true');
    playOverlay.innerHTML =
      '<span class="card-play-circle"><svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor" focusable="false"><path d="M8 5.14v13.72a1 1 0 0 0 1.53.85l10.6-6.86a1 1 0 0 0 0-1.7L9.53 4.29A1 1 0 0 0 8 5.14z"/></svg></span>';
    mediaWrap.appendChild(playOverlay);
  }

  // Primary stretched link opens detail view (accessible keyboard + right-click support)
  const cardLink = document.createElement('a');
  cardLink.className = 'card-stretched-link';
  cardLink.href = `#/post/${encodeURIComponent(post.id)}`;
  cardLink.setAttribute(
    'aria-label',
    isVideo
      ? `${post.title}（動画ポスト：詳細のX公式埋め込みで再生）`
      : `${post.title}（詳細とX公式埋め込みを見る）`
  );

  // Top overlay: model, category, video / language / multi-image / thread badges
  const topOverlay = document.createElement('div');
  topOverlay.className = 'card-top-overlay';

  const leftBadges = document.createElement('div');
  leftBadges.className = 'card-badges-left';

  if (post.model) {
    const modelBadge = document.createElement('span');
    modelBadge.className = 'card-badge card-badge--model';
    modelBadge.textContent = post.model;
    leftBadges.appendChild(modelBadge);
  }

  if (post.category) {
    const catBadge = document.createElement('span');
    catBadge.className = 'card-badge';
    catBadge.textContent = post.category;
    leftBadges.appendChild(catBadge);
  }

  const rightBadges = document.createElement('div');
  rightBadges.className = 'card-badges-right';

  if (isVideo) {
    const videoBadge = document.createElement('span');
    videoBadge.className = 'card-badge card-badge--video';
    videoBadge.textContent = '▶ 動画';
    rightBadges.appendChild(videoBadge);
  }

  if (post.style) {
    const styleBadge = document.createElement('span');
    styleBadge.className = 'card-badge card-badge--style';
    styleBadge.textContent = getStyleLabel(post.style);
    rightBadges.appendChild(styleBadge);
  }

  if (post.promptLanguage) {
    const langBadge = document.createElement('span');
    langBadge.className = 'card-badge card-badge--lang';
    langBadge.textContent = getPromptLanguageLabel(post.promptLanguage);
    rightBadges.appendChild(langBadge);
  }

  if (!isVideo && images.length > 1) {
    const countBadge = document.createElement('span');
    countBadge.className = 'card-badge';
    countBadge.textContent = `${images.length}枚`;
    rightBadges.appendChild(countBadge);
  }

  if (hasSeparatePromptPost(post)) {
    const threadBadge = document.createElement('span');
    threadBadge.className = 'card-badge card-badge--thread';
    threadBadge.textContent = 'ツリー';
    rightBadges.appendChild(threadBadge);
  }

  topOverlay.append(leftBadges, rightBadges);

  // Bottom overlay: Japanese title, author @handle, tags
  const bottomOverlay = document.createElement('div');
  bottomOverlay.className = 'card-bottom-overlay';

  const titleEl = document.createElement('h3');
  titleEl.className = 'card-title';
  titleEl.textContent = post.title;

  const metaRow = document.createElement('div');
  metaRow.className = 'card-meta-row';

  const handle = normalizeHandle(post.author?.handle);
  if (handle) {
    const authorLink = document.createElement('a');
    authorLink.className = 'card-author-link';
    authorLink.href = `#/author/${encodeURIComponent(handle)}`;
    authorLink.textContent = `@${handle}`;
    authorLink.setAttribute('aria-label', `作者 @${handle} の掲載一覧を見る`);
    metaRow.appendChild(authorLink);
  }

  const metaStats = document.createElement('div');
  metaStats.className = 'card-meta-stats';

  const likesShort = formatLikesShortJa(post.likesAtCuration);
  if (likesShort !== null) {
    const likesExact = formatLikesExactJa(post.likesAtCuration);
    const likesEl = document.createElement('span');
    likesEl.className = 'card-likes';
    likesEl.title = `収集時点のいいね数: ${likesExact}`;
    likesEl.setAttribute('aria-label', `収集時点のいいね数 ${likesExact}`);
    likesEl.textContent = `♥ ${likesShort}（収集時点）`;
    metaStats.appendChild(likesEl);
  }

  const repostsShort = formatLikesShortJa(post.repostsAtCuration);
  if (repostsShort !== null) {
    if (likesShort !== null) {
      const sepEl = document.createElement('span');
      sepEl.className = 'card-stats-sep';
      sepEl.setAttribute('aria-hidden', 'true');
      sepEl.textContent = '·';
      metaStats.appendChild(sepEl);
    }
    const repostsExact = formatLikesExactJa(post.repostsAtCuration);
    const repostsEl = document.createElement('span');
    repostsEl.className = 'card-reposts';
    repostsEl.title = `収集時点のリポスト数: ${repostsExact}`;
    repostsEl.setAttribute('aria-label', `収集時点のリポスト数 ${repostsExact}`);
    repostsEl.textContent = `RT ${repostsShort}`;
    metaStats.appendChild(repostsEl);
  }

  const normalizedSort = normalizeSortKey(sortBy);
  const showPublishedDate = normalizedSort === 'published-desc' && Boolean(post.publishedAt);
  if (showPublishedDate || post.originalPostedAt || post.publishedAt) {
    const dateEl = document.createElement('span');
    dateEl.className = 'card-date';
    if (showPublishedDate) {
      dateEl.textContent = `掲載 ${formatDateJa(post.publishedAt)}`;
    } else if (post.originalPostedAt) {
      dateEl.textContent = `投稿 ${formatOriginalPostDateJa(post.originalPostedAt, post.parentPostUrl)}`;
    } else {
      dateEl.textContent = `掲載 ${formatDateJa(post.publishedAt)}`;
    }
    metaStats.appendChild(dateEl);
  }

  if (metaStats.childElementCount > 0) {
    metaRow.appendChild(metaStats);
  }

  bottomOverlay.append(titleEl, metaRow);

  if (Array.isArray(post.tags) && post.tags.length > 0) {
    const tagsWrap = document.createElement('div');
    tagsWrap.className = 'card-tags';
    post.tags.slice(0, 3).forEach((tag) => {
      const tagSpan = document.createElement('span');
      tagSpan.className = 'card-tag';
      tagSpan.textContent = `#${tag}`;
      tagsWrap.appendChild(tagSpan);
    });
    if (post.tags.length > 3) {
      const moreSpan = document.createElement('span');
      moreSpan.className = 'card-tag';
      moreSpan.textContent = `+${post.tags.length - 3}`;
      tagsWrap.appendChild(moreSpan);
    }
    bottomOverlay.appendChild(tagsWrap);
  }

  article.append(mediaWrap, cardLink, topOverlay, bottomOverlay);
  return article;
}

/**
 * Create a compact grid card for the main list's "grid" view mode.
 * Displays ONLY:
 * 1. Direct-linked image (video records keep the thumbnail + play badge overlay)
 * 2. Title (max 2 lines, truncated with ellipsis)
 * 3. Likes count ("♥ N", using the same number formatting as large cards)
 * @param {object} post
 * @returns {HTMLElement}
 */
export function createGridPromptCard(post) {
  const isVideo = isVideoPost(post);
  const article = document.createElement('article');
  article.className = isVideo
    ? 'prompt-card prompt-card--grid prompt-card--video'
    : 'prompt-card prompt-card--grid';
  article.dataset.postId = post.id;
  article.dataset.mediaType = isVideo ? 'video' : 'image';
  if (post.style) {
    article.dataset.style = post.style;
  }
  if (post.promptLanguage) {
    article.dataset.promptLanguage = post.promptLanguage;
  }
  if (isValidLikesCount(post.likesAtCuration)) {
    article.dataset.likesAtCuration = String(post.likesAtCuration);
  }
  if (isValidLikesCount(post.repostsAtCuration)) {
    article.dataset.repostsAtCuration = String(post.repostsAtCuration);
  }

  const primaryThumb = getPostCardThumbnail(post);
  const smallUrl = primaryThumb ? buildPbsImageUrl(primaryThumb.url, 'small') : null;
  const srcSet = primaryThumb ? buildCardImageSrcSet(primaryThumb.url) : '';

  const mediaWrap = document.createElement('div');
  mediaWrap.className = 'grid-card-media';

  if (smallUrl) {
    const img = document.createElement('img');
    img.className = 'card-img grid-card-img';
    img.src = smallUrl;
    if (srcSet) {
      img.srcset = srcSet;
      img.sizes =
        '(max-width: 719px) 33vw, (max-width: 1199px) 25vw, (max-width: 1499px) 20vw, 210px';
    }
    img.alt = primaryThumb.alt || post.title;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      img.remove();
      mediaWrap.appendChild(createCardImageFallback(isVideo, { compact: true }));
    });
    mediaWrap.appendChild(img);
  } else {
    mediaWrap.appendChild(createCardImageFallback(isVideo, { compact: true }));
  }

  // Site-UI play-badge overlay for video records (same policy as large cards)
  if (isVideo) {
    const playOverlay = document.createElement('div');
    playOverlay.className = 'card-play-overlay grid-card-play-overlay';
    playOverlay.setAttribute('aria-hidden', 'true');
    playOverlay.innerHTML =
      '<span class="card-play-circle grid-card-play-circle"><svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" focusable="false"><path d="M8 5.14v13.72a1 1 0 0 0 1.53.85l10.6-6.86a1 1 0 0 0 0-1.7L9.53 4.29A1 1 0 0 0 8 5.14z"/></svg></span>';
    mediaWrap.appendChild(playOverlay);
  }

  const body = document.createElement('div');
  body.className = 'grid-card-body';

  const titleEl = document.createElement('h3');
  titleEl.className = 'grid-card-title';
  titleEl.textContent = post.title;
  body.appendChild(titleEl);

  const likesShort = formatLikesShortJa(post.likesAtCuration);
  if (likesShort !== null) {
    const likesExact = formatLikesExactJa(post.likesAtCuration);
    const meta = document.createElement('div');
    meta.className = 'grid-card-meta';

    const likesEl = document.createElement('span');
    likesEl.className = 'grid-card-likes';
    likesEl.title = `収集時点のいいね数: ${likesExact}`;
    likesEl.setAttribute('aria-label', `収集時点のいいね数 ${likesExact}`);
    likesEl.textContent = `♥ ${likesShort}`;

    meta.appendChild(likesEl);
    body.appendChild(meta);
  }

  // Primary stretched link opens the exact same detail view & ?r= sync as large cards
  const cardLink = document.createElement('a');
  cardLink.className = 'card-stretched-link';
  cardLink.href = `#/post/${encodeURIComponent(post.id)}`;
  cardLink.setAttribute(
    'aria-label',
    isVideo
      ? `${post.title}（動画ポスト：詳細のX公式埋め込みで再生）`
      : `${post.title}（詳細とX公式埋め込みを見る）`
  );

  article.append(mediaWrap, body, cardLink);
  return article;
}

function createCardImageFallback(isVideo = false, { compact = false } = {}) {
  const wrap = document.createElement('div');
  wrap.className = compact ? 'card-img-fallback card-img-fallback--compact' : 'card-img-fallback';

  const title = document.createElement('span');
  title.className = 'card-img-fallback-title';
  if (compact) {
    title.textContent = isVideo ? '動画サムネイル読込不可' : '画像を読み込めません';
    wrap.append(title);
    return wrap;
  }

  title.textContent = isVideo ? '動画サムネイルを読み込めませんでした' : '画像を読み込めませんでした';

  const sub = document.createElement('span');
  sub.textContent = isVideo
    ? '詳細のX公式埋め込みから再生・確認できます'
    : '詳細からX元ポストを確認できます';

  wrap.append(title, sub);
  return wrap;
}

/**
 * Sort posts according to selected sort order (default: originalPostedAt newest first per SPEC §5.1).
 * @param {Array<object>} posts
 * @param {'original-desc' | 'original-asc' | 'likes-desc' | 'popularity-desc' | 'published-desc' | 'original' | 'published' | 'likes' | 'popularity'} [sortBy='original-desc']
 * @returns {Array<object>}
 */
export function sortPosts(posts, sortBy = 'original-desc') {
  const key = normalizeSortKey(sortBy);
  return [...posts].sort((a, b) => {
    if (key === 'original-asc') {
      return (
        compareOriginalDatesAsc(a, b) ||
        compareDatesAsc(a.publishedAt, b.publishedAt) ||
        String(a.id || '').localeCompare(String(b.id || ''))
      );
    }

    if (key === 'likes-desc') {
      return (
        compareLikesDesc(a.likesAtCuration, b.likesAtCuration) ||
        compareOriginalDatesDesc(a, b) ||
        compareDatesDesc(a.publishedAt, b.publishedAt) ||
        String(b.id || '').localeCompare(String(a.id || ''))
      );
    }

    if (key === 'popularity-desc') {
      return (
        getPopularityScore(b) - getPopularityScore(a) ||
        compareOriginalDatesDesc(a, b) ||
        compareLikesDesc(a.likesAtCuration, b.likesAtCuration) ||
        String(b.id || '').localeCompare(String(a.id || ''))
      );
    }

    if (key === 'published-desc') {
      return (
        compareDatesDesc(a.publishedAt, b.publishedAt) ||
        compareOriginalDatesDesc(a, b) ||
        String(b.id || '').localeCompare(String(a.id || ''))
      );
    }

    // Default: original-desc (original post date newest first)
    return (
      compareOriginalDatesDesc(a, b) ||
      compareDatesDesc(a.publishedAt, b.publishedAt) ||
      compareLikesDesc(a.likesAtCuration, b.likesAtCuration) ||
      String(b.id || '').localeCompare(String(a.id || ''))
    );
  });
}

/**
 * Render the main List View (Manifesto banner, Weekly Pickup, Filter Panel, Card Grid).
 * @param {object} params
 * @param {HTMLElement} params.container
 * @param {Array<object>} params.posts - Enabled posts only
 * @param {object} params.siteConfig
 * @param {{ category: string, style: string, model: string, language: string, tag: string, q?: string, sort: string }} params.filters
 * @param {'grid' | 'large'} [params.viewMode='grid']
 * @param {(nextFilters: object, renderOptions?: object) => void} params.onFilterChange
 * @param {(nextMode: 'grid' | 'large') => void} [params.onViewModeChange]
 * @param {{ target: string, selectionStart?: number | null, selectionEnd?: number | null, selectionDirection?: string | null } | null} [params.focusRestore=null]
 */
export function renderListView({
  container,
  posts,
  siteConfig,
  filters,
  viewMode = DEFAULT_VIEW_MODE,
  onFilterChange,
  onViewModeChange,
  focusRestore = null,
}) {
  clearSearchDebounce();
  let currentViewMode = normalizeViewMode(viewMode);
  const rootFrag = document.createDocumentFragment();

  // 1. Compact Three-Way-Win Manifesto Banner
  const banner = document.createElement('section');
  banner.className = 'manifesto-banner';
  banner.setAttribute('aria-label', '三方良しの運営宣言');

  const bannerText = document.createElement('div');
  const kicker = document.createElement('p');
  kicker.className = 'manifesto-kicker';
  kicker.textContent = '三方良しキュレーション';

  const siteName = siteConfig?.siteName || 'みんなのプロンプト図鑑';
  const headline = document.createElement('h1');
  headline.className = 'manifesto-headline';
  headline.textContent =
    siteConfig?.tagline || 'Xでバズった画像・動画プロンプトを、作者のポストで見る図鑑';

  const sub = document.createElement('p');
  sub.className = 'manifesto-sub';
  sub.textContent =
    '画像もプロンプトも抜きません。一次ソースはXに置いたまま、大きな表示とX公式埋め込み・プロンプトの場所案内から作者の元ポストへ返します。';

  bannerText.append(kicker, headline, sub);

  const bannerActions = document.createElement('div');
  bannerActions.className = 'manifesto-actions';

  const aboutBtn = document.createElement('a');
  aboutBtn.href = '#/about';
  aboutBtn.className = 'btn btn--outline btn--sm';
  aboutBtn.textContent = '三方良しの方針';

  const submitBtn = document.createElement('a');
  submitBtn.href = '#/submit';
  submitBtn.className = 'btn btn--accent btn--sm';
  submitBtn.textContent = '自薦・掲載依頼';

  bannerActions.append(aboutBtn, submitBtn);
  banner.append(bannerText, bannerActions);
  rootFrag.appendChild(banner);

  // 2. Empty state when 0 enabled posts exist (initial pre-seed state)
  if (posts.length === 0) {
    const empty = document.createElement('section');
    empty.className = 'empty-state-card';

    const badge = document.createElement('span');
    badge.className = 'empty-state-badge';
    badge.textContent = '初回キュレーション準備中';

    const heading = document.createElement('h2');
    heading.textContent = '現在、初回掲載（20〜30件）の選定を進めています';

    const desc = document.createElement('p');
    desc.textContent =
      `${siteName}は件数ではなく鮮度と作者への還元を重視しています。バズ基準と権利配慮を満たすポストを手作業で選定し、順次公開します。作者ご本人からの自薦も歓迎しています。`;

    const actions = document.createElement('div');
    actions.className = 'empty-state-actions';

    const a1 = document.createElement('a');
    a1.href = '#/about';
    a1.className = 'btn btn--primary';
    a1.textContent = 'このサイトについて読む';

    const a2 = document.createElement('a');
    a2.href = '#/submit';
    a2.className = 'btn btn--outline';
    a2.textContent = '自薦・掲載依頼の案内';

    const a3 = document.createElement('a');
    a3.href = '#/removal';
    a3.className = 'btn btn--ghost';
    a3.textContent = '削除・修正の依頼';

    actions.append(a1, a2, a3);
    empty.append(badge, heading, desc, actions);
    rootFrag.appendChild(empty);
    container.replaceChildren(rootFrag);
    return;
  }

  const rawQuery = typeof filters.q === 'string' ? filters.q : '';
  const activeQuery = rawQuery.trim();
  const hasActiveFilter = Boolean(
    filters.category ||
      filters.style ||
      filters.model ||
      filters.language ||
      filters.tag ||
      activeQuery
  );

  // 3. Weekly Pickup section (shown when no filters or search query are active)
  const pickupPosts = sortPosts(posts.filter((p) => p.weeklyPickup === true), 'published-desc');
  if (!hasActiveFilter && pickupPosts.length > 0) {
    const pickupSec = document.createElement('section');
    pickupSec.className = 'pickup-section';
    pickupSec.setAttribute('aria-labelledby', 'pickup-heading');

    const headRow = document.createElement('div');
    headRow.className = 'section-heading-row';

    const h2 = document.createElement('h2');
    h2.id = 'pickup-heading';
    h2.className = 'section-title';
    h2.textContent = '今週のピックアップ';

    const weeklyLink = document.createElement('a');
    weeklyLink.href = '#/weekly';
    weeklyLink.className = 'section-subtitle';
    weeklyLink.textContent = '週刊まとめを見る →';

    headRow.append(h2, weeklyLink);

    const pickupGrid = document.createElement('div');
    pickupGrid.className = 'pickup-grid';
    pickupPosts.slice(0, 3).forEach((post) => {
      pickupGrid.appendChild(createPromptCard(post, { sortBy: 'published-desc' }));
    });

    pickupSec.append(headRow, pickupGrid);
    rootFrag.appendChild(pickupSec);
  }

  // 4. Filter Panel (Keyword Search, Category, Style, Model, Prompt Language, Tag, Sort)
  const configuredCategories = Array.isArray(siteConfig?.categories) ? siteConfig.categories : [];
  const presentCategories = new Set(posts.map((p) => p.category).filter(Boolean));
  if (filters.category) presentCategories.add(filters.category);
  const categories = [
    ...configuredCategories.filter((cat) => presentCategories.has(cat)),
    ...[...presentCategories]
      .filter((cat) => !configuredCategories.includes(cat))
      .sort((a, b) => a.localeCompare(b, 'ja')),
  ];

  const styleOptions = Object.keys(POST_STYLES).map((code) => ({
    value: code,
    label: getStyleLabel(code),
  }));

  const models = [...new Set(posts.map((p) => p.model).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, 'ja')
  );

  const presentLangSet = new Set(posts.map((p) => p.promptLanguage || 'other'));
  if (filters.language) presentLangSet.add(filters.language);
  const languageOptions = Object.keys(PROMPT_LANGUAGES)
    .filter((code) => presentLangSet.has(code))
    .map((code) => ({ value: code, label: getPromptLanguageLabel(code) }));

  const activeTag = typeof filters.tag === 'string' ? filters.tag.trim() : '';
  const { tier1: tier1Tags, tier2: tier2Tags, totalCount: totalTagCount } = buildTieredTags(
    posts,
    siteConfig?.pinnedTags,
    DEFAULT_TIER1_TAG_LIMIT
  );
  const selectedTier2Entry = activeTag
    ? tier2Tags.find((entry) => entry.tag === activeTag) || null
    : null;

  if (selectedTier2Entry) {
    if (tagUiState.lastAutoExpandedTag !== activeTag) {
      tagUiState.expanded = true;
      tagUiState.lastAutoExpandedTag = activeTag;
    }
  } else {
    tagUiState.lastAutoExpandedTag = '';
    if (tier2Tags.length === 0) {
      tagUiState.expanded = false;
    }
  }

  const activeSort = normalizeSortKey(filters.sort);
  const filtered = sortPosts(
    posts.filter((p) => {
      if (filters.category && p.category !== filters.category) return false;
      if (filters.style && (p.style || 'other') !== filters.style) return false;
      if (filters.model && p.model !== filters.model) return false;
      if (filters.language && (p.promptLanguage || 'other') !== filters.language) return false;
      if (
        activeTag &&
        !(Array.isArray(p.tags) && p.tags.some((t) => typeof t === 'string' && t.trim() === activeTag))
      ) {
        return false;
      }
      if (activeQuery && !matchesSearchQuery(p, activeQuery)) return false;
      return true;
    }),
    activeSort
  );

  const filterPanel = document.createElement('section');
  filterPanel.className = 'filter-panel';
  filterPanel.setAttribute('aria-label', '一覧の絞り込み・並べ替え');

  let searchInput = null;
  const emitFilterPatch = (patch, options) => {
    clearSearchDebounce();
    const currentQ = searchInput ? searchInput.value : rawQuery;
    onFilterChange({ ...filters, q: currentQ, ...patch }, options);
  };
  const resetAllFilters = () => {
    clearSearchDebounce();
    onFilterChange({
      category: '',
      style: '',
      model: '',
      language: '',
      tag: '',
      q: '',
      sort: activeSort,
    });
  };

  const searchField = createSearchField({
    value: rawQuery,
    onDebouncedInput: (nextValue, selectionState) => {
      onFilterChange(
        { ...filters, q: nextValue },
        selectionState ? { focusRestore: selectionState } : undefined
      );
    },
  });
  searchInput = searchField.input;
  filterPanel.appendChild(searchField.wrap);

  let mainGrid = null;

  const populateMainGrid = (gridEl, mode) => {
    gridEl.className = mode === 'grid' ? 'gallery-grid gallery-grid--compact' : 'gallery-grid';
    gridEl.dataset.viewMode = mode;
    const gridFrag = document.createDocumentFragment();
    filtered.forEach((post) => {
      gridFrag.appendChild(
        mode === 'grid'
          ? createGridPromptCard(post)
          : createPromptCard(post, { sortBy: activeSort })
      );
    });
    gridEl.replaceChildren(gridFrag);
  };

  let viewModeControl = null;
  const handleViewModeSelect = (nextMode) => {
    const normalized = saveViewMode(nextMode);
    const changed = normalized !== currentViewMode;
    currentViewMode = normalized;
    if (viewModeControl) {
      viewModeControl.sync(currentViewMode);
    }
    if (changed && mainGrid) {
      populateMainGrid(mainGrid, currentViewMode);
    }
    if (typeof onViewModeChange === 'function') {
      onViewModeChange(currentViewMode);
    }
  };

  viewModeControl = createViewModeField({
    value: currentViewMode,
    onChange: handleViewModeSelect,
  });

  const controls = document.createElement('div');
  controls.className = 'filter-controls';

  controls.append(
    createSelectField({
      id: 'filter-category',
      label: 'カテゴリ',
      value: filters.category,
      options: categories,
      allLabel: 'すべてのカテゴリ',
      onChange: (value) => emitFilterPatch({ category: value }),
    }),
    createSelectField({
      id: 'filter-style',
      label: '作風',
      value: filters.style,
      options: styleOptions,
      allLabel: 'すべての作風',
      onChange: (value) => emitFilterPatch({ style: value }),
    }),
    createSelectField({
      id: 'filter-model',
      label: '対応モデル',
      value: filters.model,
      options: models,
      allLabel: 'すべてのモデル',
      onChange: (value) => emitFilterPatch({ model: value }),
    }),
    createSelectField({
      id: 'filter-language',
      label: 'プロンプト言語',
      value: filters.language,
      options: languageOptions,
      allLabel: 'すべての言語',
      onChange: (value) => emitFilterPatch({ language: value }),
    }),
    createSortField({
      value: activeSort,
      onChange: (value) => emitFilterPatch({ sort: value }),
    }),
    viewModeControl.wrap
  );

  filterPanel.appendChild(controls);

  if (totalTagCount > 0) {
    const tagSection = document.createElement('div');
    tagSection.className = 'tag-filter-section';
    tagSection.setAttribute('role', 'group');
    tagSection.setAttribute('aria-label', 'タグで絞り込み');

    const createTagChip = (entry, { tier, promoted = false } = {}) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = entry.isPinned ? 'tag-chip tag-chip--pinned' : 'tag-chip';
      if (promoted) {
        btn.classList.add('tag-chip--active-promoted');
      }
      const isSelected = activeTag === entry.tag;
      btn.setAttribute('aria-pressed', String(isSelected));
      btn.dataset.tag = entry.tag;
      btn.dataset.tagCount = String(entry.count);
      btn.dataset.tagTier = String(tier);
      if (entry.isPinned) {
        btn.dataset.tagPinned = 'true';
      }
      btn.title = `${entry.tag}（${entry.count}件）`;
      btn.textContent = `#${entry.tag}`;
      btn.addEventListener('click', () => {
        emitFilterPatch({ tag: isSelected ? '' : entry.tag });
      });
      return btn;
    };

    const tier1Ribbon = document.createElement('div');
    tier1Ribbon.className = 'tag-ribbon tag-ribbon--tier1';
    tier1Ribbon.dataset.tagTier = '1';

    const ribbonLabel = document.createElement('span');
    ribbonLabel.className = 'tag-ribbon-label';
    ribbonLabel.textContent = tier2Tags.length > 0 ? '主要タグ:' : 'タグ:';
    tier1Ribbon.appendChild(ribbonLabel);

    tier1Tags.forEach((entry) => {
      tier1Ribbon.appendChild(createTagChip(entry, { tier: 1 }));
    });

    let promotedActiveChip = null;
    if (selectedTier2Entry) {
      promotedActiveChip = createTagChip(selectedTier2Entry, { tier: 2, promoted: true });
      promotedActiveChip.hidden = tagUiState.expanded;
      tier1Ribbon.appendChild(promotedActiveChip);
    }

    if (tier2Tags.length > 0) {
      const tier2PanelId = 'tag-tier2-panel';
      const moreCount = tier2Tags.length;

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'tag-more-toggle';
      toggleBtn.setAttribute('aria-controls', tier2PanelId);

      const tier2Panel = document.createElement('div');
      tier2Panel.id = tier2PanelId;
      tier2Panel.className = 'tag-tier2-panel';

      const tier2Ribbon = document.createElement('div');
      tier2Ribbon.className = 'tag-ribbon tag-ribbon--tier2';
      tier2Ribbon.dataset.tagTier = '2';
      tier2Ribbon.setAttribute('role', 'group');
      tier2Ribbon.setAttribute('aria-label', 'その他のタグ');

      const tier2Label = document.createElement('span');
      tier2Label.className = 'tag-ribbon-label';
      tier2Label.textContent = 'その他:';
      tier2Ribbon.appendChild(tier2Label);

      tier2Tags.forEach((entry) => {
        tier2Ribbon.appendChild(createTagChip(entry, { tier: 2 }));
      });

      tier2Panel.appendChild(tier2Ribbon);

      const syncTier2Visibility = () => {
        const isOpen = tagUiState.expanded;
        tier2Panel.hidden = !isOpen;
        toggleBtn.setAttribute('aria-expanded', String(isOpen));
        toggleBtn.textContent = isOpen ? 'タグを閉じる' : `タグをもっと見る（+${moreCount}）`;
        if (promotedActiveChip) {
          promotedActiveChip.hidden = isOpen;
        }
      };

      toggleBtn.addEventListener('click', () => {
        tagUiState.expanded = !tagUiState.expanded;
        syncTier2Visibility();
      });

      syncTier2Visibility();
      tier1Ribbon.appendChild(toggleBtn);
      tagSection.append(tier1Ribbon, tier2Panel);
    } else {
      tagSection.appendChild(tier1Ribbon);
    }

    filterPanel.appendChild(tagSection);
  }

  const metaRow = document.createElement('div');
  metaRow.className = 'filter-meta-row';

  const countSpan = document.createElement('span');
  countSpan.className = 'filter-count';
  if (hasActiveFilter) {
    const strongShown = document.createElement('strong');
    strongShown.textContent = `${filtered.length}件`;
    countSpan.append(
      document.createTextNode(`${posts.length}件中 `),
      strongShown,
      document.createTextNode('を表示')
    );
  } else {
    const strongTotal = document.createElement('strong');
    strongTotal.textContent = `全${posts.length}件`;
    countSpan.appendChild(strongTotal);
  }
  metaRow.appendChild(countSpan);

  if (hasActiveFilter) {
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'btn btn--ghost btn--sm';
    resetBtn.textContent = '絞り込みを解除';
    resetBtn.addEventListener('click', resetAllFilters);
    metaRow.appendChild(resetBtn);
  }

  filterPanel.appendChild(metaRow);
  rootFrag.appendChild(filterPanel);

  // 5. Main Card Grid
  const listHeadingRow = document.createElement('div');
  listHeadingRow.className = 'section-heading-row';
  const listH2 = document.createElement('h2');
  listH2.className = 'section-title';
  listH2.textContent = hasActiveFilter ? '絞り込み結果' : 'ギャラリー一覧';

  const activeSortOption = SORT_OPTIONS.find((opt) => opt.value === activeSort) || SORT_OPTIONS[0];
  const sortSub = document.createElement('span');
  sortSub.className = 'section-subtitle';
  sortSub.textContent = `並び順：${activeSortOption.label}`;

  listHeadingRow.append(listH2, sortSub);
  rootFrag.appendChild(listHeadingRow);

  if (filtered.length === 0) {
    const noMatch = document.createElement('div');
    noMatch.className = 'empty-state-card';

    const h = document.createElement('h2');
    h.textContent = '条件に一致する掲載がありません';
    const p = document.createElement('p');
    p.textContent = '絞り込み条件を変更するか、条件を解除して一覧をご覧ください。';

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'btn btn--primary';
    resetBtn.textContent = 'すべての絞り込みを解除';
    resetBtn.addEventListener('click', resetAllFilters);

    noMatch.append(h, p, resetBtn);
    rootFrag.appendChild(noMatch);
  } else {
    mainGrid = document.createElement('div');
    populateMainGrid(mainGrid, currentViewMode);
    rootFrag.appendChild(mainGrid);
  }

  container.replaceChildren(rootFrag);

  // Restore focus & caret position when re-render was triggered from the search box
  if (focusRestore?.target === 'filter-search' && searchInput && searchInput.isConnected) {
    searchInput.focus({ preventScroll: true });
    const len = searchInput.value.length;
    const start =
      typeof focusRestore.selectionStart === 'number'
        ? Math.min(Math.max(0, focusRestore.selectionStart), len)
        : len;
    const end =
      typeof focusRestore.selectionEnd === 'number'
        ? Math.min(Math.max(0, focusRestore.selectionEnd), len)
        : len;
    try {
      searchInput.setSelectionRange(start, end, focusRestore.selectionDirection || 'none');
    } catch {
      // Ignore if input type/state rejects setSelectionRange
    }
  }
}

function createSearchField({ value, onDebouncedInput }) {
  const wrap = document.createElement('div');
  wrap.className = 'filter-field filter-field--search';

  const labelEl = document.createElement('label');
  labelEl.className = 'filter-label';
  labelEl.htmlFor = 'filter-search';
  labelEl.textContent = 'キーワード検索';

  const inputWrap = document.createElement('div');
  inputWrap.className = 'filter-search-input-wrap';

  const iconWrap = document.createElement('span');
  iconWrap.className = 'filter-search-icon';
  iconWrap.setAttribute('aria-hidden', 'true');
  iconWrap.innerHTML =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" focusable="false"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/></svg>';

  const input = document.createElement('input');
  input.className = 'filter-input';
  input.id = 'filter-search';
  input.type = 'search';
  input.name = 'q';
  input.placeholder = 'タイトル・作者・タグで検索';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.value = value || '';

  let isComposing = false;

  const flushUpdate = () => {
    clearSearchDebounce();
    if (!input.isConnected) return;
    const wasFocused = document.activeElement === input;
    const selectionState = wasFocused
      ? {
          target: 'filter-search',
          selectionStart: input.selectionStart,
          selectionEnd: input.selectionEnd,
          selectionDirection: input.selectionDirection,
        }
      : null;
    onDebouncedInput(input.value, selectionState);
  };

  input.addEventListener('compositionstart', () => {
    isComposing = true;
    clearSearchDebounce();
  });

  input.addEventListener('compositionend', () => {
    isComposing = false;
    flushUpdate();
  });

  input.addEventListener('input', (event) => {
    if (isComposing || event.isComposing) return;
    clearSearchDebounce();
    searchDebounceTimer = setTimeout(flushUpdate, SEARCH_DEBOUNCE_MS);
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !isComposing && !event.isComposing) {
      flushUpdate();
    }
  });

  inputWrap.append(iconWrap, input);
  wrap.append(labelEl, inputWrap);
  return { wrap, input };
}

function createSelectField({ id, label, value, options, allLabel, onChange }) {
  const wrap = document.createElement('div');
  wrap.className = 'filter-field';

  const labelEl = document.createElement('label');
  labelEl.className = 'filter-label';
  labelEl.htmlFor = id;
  labelEl.textContent = label;

  const select = document.createElement('select');
  select.className = 'filter-select';
  select.id = id;

  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = allLabel;
  select.appendChild(allOpt);

  options.forEach((optItem) => {
    const opt = document.createElement('option');
    if (typeof optItem === 'string') {
      opt.value = optItem;
      opt.textContent = optItem;
    } else {
      opt.value = optItem.value;
      opt.textContent = optItem.label;
    }
    select.appendChild(opt);
  });

  select.value = value || '';
  select.addEventListener('change', () => onChange(select.value));

  wrap.append(labelEl, select);
  return wrap;
}

function createSortField({ value, onChange }) {
  const wrap = document.createElement('div');
  wrap.className = 'filter-field';

  const labelEl = document.createElement('label');
  labelEl.className = 'filter-label';
  labelEl.htmlFor = 'filter-sort';
  labelEl.textContent = '並び順';

  const select = document.createElement('select');
  select.className = 'filter-select';
  select.id = 'filter-sort';

  SORT_OPTIONS.forEach((item) => {
    const opt = document.createElement('option');
    opt.value = item.value;
    opt.textContent = item.label;
    select.appendChild(opt);
  });

  select.value = normalizeSortKey(value);
  select.addEventListener('change', () => onChange(select.value));

  wrap.append(labelEl, select);
  return wrap;
}

function createViewModeField({ value, onChange }) {
  const wrap = document.createElement('div');
  wrap.className = 'filter-field filter-field--view-mode';

  const labelEl = document.createElement('span');
  labelEl.className = 'filter-label';
  labelEl.id = 'filter-view-mode-label';
  labelEl.textContent = '表示';

  const group = document.createElement('div');
  group.className = 'view-mode-toggle';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-labelledby', labelEl.id);

  const buildBtn = (mode, label, iconSvg) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'view-mode-btn';
    btn.dataset.viewMode = mode;

    const iconWrap = document.createElement('span');
    iconWrap.className = 'view-mode-btn-icon';
    iconWrap.setAttribute('aria-hidden', 'true');
    iconWrap.innerHTML = iconSvg;

    const textWrap = document.createElement('span');
    textWrap.className = 'view-mode-btn-label';
    textWrap.textContent = label;

    btn.append(iconWrap, textWrap);
    btn.addEventListener('click', () => onChange(mode));
    return btn;
  };

  const gridBtn = buildBtn('grid', 'グリッド', GRID_ICON_SVG);
  const largeBtn = buildBtn('large', '大きく', LARGE_ICON_SVG);

  const sync = (activeMode) => {
    const mode = normalizeViewMode(activeMode);
    gridBtn.setAttribute('aria-pressed', String(mode === 'grid'));
    largeBtn.setAttribute('aria-pressed', String(mode === 'large'));
  };

  sync(value);
  group.append(gridBtn, largeBtn);
  wrap.append(labelEl, group);
  return { wrap, sync };
}
