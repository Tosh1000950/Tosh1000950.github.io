/**
 * Main application bootstrap, hash router, state management, and theme controller.
 * Pure static ES module app ready for GitHub Pages (zero backend, zero API, zero build step).
 */

import {
  DEFAULT_SITE_NAME,
  DEFAULT_SITE_TAGLINE,
  SHARE_COPIED_MESSAGE,
  SITE_CANONICAL_URL,
  SITE_SHARE_TEXT,
  buildXShareIntentUrl,
  shareOrCopyLink,
} from './share-utils.js';
import { getSafeHttpsUrl } from './url-utils.js';
import { renderAuthorDetailView, renderAuthorsDirectoryView } from './views/authors.js';
import { closeDetailModal, openDetailModal, refreshDetailEmbedTheme } from './views/detail.js';
import {
  normalizeSortKey,
  normalizeViewMode,
  readSavedViewMode,
  renderListView,
} from './views/list.js';
import { renderAboutView, renderRemovalView, renderSubmitView } from './views/static-pages.js';
import { renderWeeklyView } from './views/weekly.js';

const DATA_URL = './data/posts.json';
const THEME_STORAGE_KEY = 'xpg-theme';
const RECORD_PARAM_KEY = 'r';
const SHARE_FEEDBACK_DURATION_MS = 2600;

const DEFAULT_FILTERS = Object.freeze({
  category: '',
  style: '',
  model: '',
  language: '',
  tag: '',
  q: '',
  sort: 'original-desc',
});

const FILTER_PARAM_KEYS = ['category', 'style', 'model', 'language', 'tag', 'q', 'sort'];

let hasConsumedInitialSearch = false;
let headerShareFeedbackTimer = null;

const state = {
  siteConfig: null,
  weeklyIssues: [],
  posts: [], // Strictly enabled === true records only
  filters: { ...DEFAULT_FILTERS },
  lastNonPostHash: '#/',
  renderedBaseHash: null,
  savedScrollY: 0,
  activePostId: null,
  viewMode: readSavedViewMode(),
  theme: document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light',
};

const dom = {
  main: document.getElementById('main-content'),
  overlayRoot: document.getElementById('detail-overlay-root'),
  brandTitle: document.getElementById('brand-title'),
  brandPlaceholderBadge: document.getElementById('brand-placeholder-badge'),
  footerBrandName: document.getElementById('footer-brand-name'),
  footerTagline: document.getElementById('footer-tagline'),
  footerHubLink: document.getElementById('footer-hub-link'),
  headerShareX: document.getElementById('header-share-x'),
  headerShareNative: document.getElementById('header-share-native'),
  headerShareFeedback: document.getElementById('header-share-feedback'),
  themeToggle: document.getElementById('theme-toggle'),
  themeToggleIcon: document.getElementById('theme-toggle-icon'),
  themeToggleLabel: document.getElementById('theme-toggle-label'),
  navLinks: [...document.querySelectorAll('.nav-link[data-route]')],
};

function initThemeController() {
  const syncThemeUI = () => {
    const isDark = state.theme === 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    dom.themeToggleIcon.textContent = isDark ? '☀' : '☾';
    dom.themeToggleLabel.textContent = isDark ? 'ライト' : 'ダーク';
    dom.themeToggle.setAttribute('aria-pressed', String(isDark));
  };

  syncThemeUI();

  dom.themeToggle.addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    try {
      localStorage.setItem(THEME_STORAGE_KEY, state.theme);
    } catch {
      // Ignore storage errors in restricted contexts
    }
    syncThemeUI();
    if (state.activePostId) {
      refreshDetailEmbedTheme(state.theme);
    }
  });
}

function showHeaderShareFeedback(message) {
  if (!dom.headerShareFeedback) return;
  if (headerShareFeedbackTimer) {
    clearTimeout(headerShareFeedbackTimer);
    headerShareFeedbackTimer = null;
  }
  dom.headerShareFeedback.textContent = message;
  dom.headerShareFeedback.hidden = false;
  headerShareFeedbackTimer = setTimeout(() => {
    headerShareFeedbackTimer = null;
    if (dom.headerShareFeedback) {
      dom.headerShareFeedback.hidden = true;
      dom.headerShareFeedback.textContent = '';
    }
  }, SHARE_FEEDBACK_DURATION_MS);
}

function initHeaderShareControls() {
  if (dom.headerShareX) {
    dom.headerShareX.href = buildXShareIntentUrl({
      text: SITE_SHARE_TEXT,
      url: SITE_CANONICAL_URL,
    });
  }

  if (dom.headerShareNative) {
    dom.headerShareNative.addEventListener('click', async () => {
      const result = await shareOrCopyLink({
        title: SITE_SHARE_TEXT,
        text: SITE_SHARE_TEXT,
        url: SITE_CANONICAL_URL,
      });
      if (result === 'copied') {
        showHeaderShareFeedback(SHARE_COPIED_MESSAGE);
      }
    });
  }
}

function applySiteConfig(config) {
  if (!config) return;
  const siteName = config.siteName || DEFAULT_SITE_NAME;
  dom.brandTitle.textContent = siteName;
  dom.footerBrandName.textContent = siteName;

  if (dom.brandPlaceholderBadge) {
    dom.brandPlaceholderBadge.hidden = !config.isPlaceholderName;
  }

  if (config.tagline && dom.footerTagline) {
    dom.footerTagline.textContent = config.tagline;
  }

  const hubUrl = getSafeHttpsUrl(config.operatorHubUrl);
  if (hubUrl && dom.footerHubLink) {
    dom.footerHubLink.href = hubUrl;
    dom.footerHubLink.textContent = `${config.operatorName || 'Tosh1'} トップページ ↗`;
  }
}

function parseHashRoute(hashStr) {
  const cleaned = (hashStr || '#/').replace(/^#/, '');
  const qIndex = cleaned.indexOf('?');
  const rawPath = qIndex === -1 ? cleaned : cleaned.slice(0, qIndex);
  const rawQuery = qIndex === -1 ? '' : cleaned.slice(qIndex + 1);
  const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const segments = path.split('/').filter(Boolean).map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });
  const params = new URLSearchParams(rawQuery);
  return { segments, params, rawHash: hashStr || '#/' };
}

function parseFiltersFromParams(params) {
  return {
    category: params.get('category') || '',
    style: params.get('style') || '',
    model: params.get('model') || '',
    language: params.get('language') || '',
    tag: params.get('tag') || '',
    q: params.get('q') || '',
    sort: normalizeSortKey(params.get('sort') || DEFAULT_FILTERS.sort),
  };
}

function buildListHash(filters) {
  const params = new URLSearchParams();
  if (filters.category) params.set('category', filters.category);
  if (filters.style) params.set('style', filters.style);
  if (filters.model) params.set('model', filters.model);
  if (filters.language) params.set('language', filters.language);
  if (filters.tag) params.set('tag', filters.tag);
  const trimmedQ = typeof filters.q === 'string' ? filters.q.trim() : '';
  if (trimmedQ) params.set('q', trimmedQ);
  const sort = normalizeSortKey(filters.sort);
  if (sort !== DEFAULT_FILTERS.sort) params.set('sort', sort);
  const qs = params.toString();
  return qs ? `#/?${qs}` : '#/';
}

function syncListUrl(nextHash) {
  state.lastNonPostHash = nextHash;
  try {
    const currentSearch = new URLSearchParams(window.location.search);
    let searchChanged = false;
    for (const key of FILTER_PARAM_KEYS) {
      if (currentSearch.has(key)) {
        currentSearch.delete(key);
        searchChanged = true;
      }
    }
    const searchStr = currentSearch.toString();
    const nextPathAndSearch = `${window.location.pathname}${searchStr ? `?${searchStr}` : ''}`;
    const currentFull = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const nextFull = `${nextPathAndSearch}${nextHash}`;
    if (currentFull !== nextFull) {
      window.history.replaceState(null, '', searchChanged ? nextFull : nextHash);
    }
  } catch {
    // Ignore history API errors in restricted contexts
  }
}

function getRecordIdFromSearch(searchStr = window.location.search) {
  const params = new URLSearchParams(searchStr);
  if (!params.has(RECORD_PARAM_KEY)) return null;
  return params.get(RECORD_PARAM_KEY);
}

function buildDetailHistoryUrl(recordId) {
  const params = new URLSearchParams(window.location.search);
  for (const key of FILTER_PARAM_KEYS) {
    params.delete(key);
  }
  params.set(RECORD_PARAM_KEY, recordId);
  return `${window.location.pathname}?${params.toString()}`;
}

function buildUrlWithoutRecordParam(hashStr = '') {
  const params = new URLSearchParams(window.location.search);
  params.delete(RECORD_PARAM_KEY);
  const searchStr = params.toString();
  const normalizedHash = hashStr && hashStr !== '#/' ? hashStr : '';
  return `${window.location.pathname}${searchStr ? `?${searchStr}` : ''}${normalizedHash}`;
}

function syncDetailUrl(recordId, { replace = true } = {}) {
  try {
    const nextFull = buildDetailHistoryUrl(recordId);
    const currentFull = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (currentFull !== nextFull) {
      if (replace) {
        window.history.replaceState({ postId: recordId }, '', nextFull);
      } else {
        window.history.pushState({ postId: recordId }, '', nextFull);
      }
    }
  } catch {
    // Ignore history API errors in restricted contexts
  }
}

function stripRecordParamFromUrl(hashStr = window.location.hash, { replace = true } = {}) {
  try {
    const nextFull = buildUrlWithoutRecordParam(hashStr);
    const currentFull = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (currentFull !== nextFull) {
      if (replace) {
        window.history.replaceState(null, '', nextFull);
      } else {
        window.history.pushState(null, '', nextFull);
      }
    }
  } catch {
    // Ignore history API errors in restricted contexts
  }
}

function updateNavCurrent(routeKey) {
  dom.navLinks.forEach((link) => {
    if (link.dataset.route === routeKey) {
      link.setAttribute('aria-current', 'page');
    } else {
      link.removeAttribute('aria-current');
    }
  });
}

function setDocumentTitle(pagePrefix) {
  const base = state.siteConfig?.siteName || DEFAULT_SITE_NAME;
  const tagline = state.siteConfig?.tagline || DEFAULT_SITE_TAGLINE;
  document.title = pagePrefix ? `${pagePrefix} | ${base}` : `${base}｜${tagline}`;
}

function syncBasePageMeta(route) {
  const [first, second] = route.segments;
  if (!first) {
    updateNavCurrent('list');
    setDocumentTitle('');
    return;
  }
  if (first === 'weekly') {
    updateNavCurrent('weekly');
    setDocumentTitle('週刊まとめ');
    return;
  }
  if (first === 'authors') {
    updateNavCurrent('authors');
    setDocumentTitle('作者別ビュー');
    return;
  }
  if (first === 'author' && second) {
    updateNavCurrent('authors');
    setDocumentTitle(`@${second}`);
    return;
  }
  if (first === 'about') {
    updateNavCurrent('about');
    setDocumentTitle('このサイトについて');
    return;
  }
  if (first === 'submit') {
    updateNavCurrent('submit');
    setDocumentTitle('自薦・掲載依頼');
    return;
  }
  if (first === 'removal') {
    updateNavCurrent('');
    setDocumentTitle('掲載削除・修正の依頼');
    return;
  }
  updateNavCurrent('');
  setDocumentTitle('ページが見つかりません');
}

function renderBaseView(
  route,
  { skipParamSync = false, skipUrlSync = false, focusRestore = null } = {}
) {
  const [first, second] = route.segments;

  if (!first) {
    if (!skipParamSync) {
      let effectiveParams = route.params;
      let hadInitialSearchFilter = false;
      if (!hasConsumedInitialSearch) {
        hasConsumedInitialSearch = true;
        const searchParams = new URLSearchParams(window.location.search);
        hadInitialSearchFilter = FILTER_PARAM_KEYS.some((key) => searchParams.has(key));
        if (hadInitialSearchFilter) {
          const merged = new URLSearchParams(searchParams);
          for (const [k, v] of route.params.entries()) {
            merged.set(k, v);
          }
          effectiveParams = merged;
        }
      }
      state.filters = parseFiltersFromParams(effectiveParams);
      const canonicalHash = buildListHash(state.filters);
      state.lastNonPostHash = canonicalHash;
      if (hadInitialSearchFilter && !skipUrlSync) {
        syncListUrl(canonicalHash);
      }
    }

    state.renderedBaseHash = buildListHash(state.filters);
    updateNavCurrent('list');
    setDocumentTitle('');
    renderListView({
      container: dom.main,
      posts: state.posts,
      siteConfig: state.siteConfig,
      filters: state.filters,
      viewMode: state.viewMode,
      focusRestore,
      onViewModeChange: (nextMode) => {
        state.viewMode = normalizeViewMode(nextMode);
      },
      onFilterChange: (nextFilters, renderOptions = {}) => {
        state.filters = {
          ...DEFAULT_FILTERS,
          ...nextFilters,
          sort: normalizeSortKey(nextFilters?.sort),
        };
        const nextHash = buildListHash(state.filters);
        syncListUrl(nextHash);
        renderBaseView(parseHashRoute(nextHash), {
          skipParamSync: true,
          focusRestore: renderOptions.focusRestore || null,
        });
      },
    });
    return;
  }

  state.renderedBaseHash = route.rawHash || '#/';

  if (first === 'weekly') {
    updateNavCurrent('weekly');
    setDocumentTitle('週刊まとめ');
    renderWeeklyView({
      container: dom.main,
      posts: state.posts,
      weeklyIssues: state.weeklyIssues,
      siteConfig: state.siteConfig,
    });
    return;
  }

  if (first === 'authors') {
    updateNavCurrent('authors');
    setDocumentTitle('作者別ビュー');
    renderAuthorsDirectoryView({
      container: dom.main,
      posts: state.posts,
    });
    return;
  }

  if (first === 'author' && second) {
    updateNavCurrent('authors');
    setDocumentTitle(`@${second}`);
    renderAuthorDetailView({
      container: dom.main,
      posts: state.posts,
      handleParam: second,
    });
    return;
  }

  if (first === 'about') {
    updateNavCurrent('about');
    setDocumentTitle('このサイトについて');
    renderAboutView({
      container: dom.main,
      siteConfig: state.siteConfig,
      initialLang: route.params.get('lang') === 'en' ? 'en' : 'ja',
    });
    return;
  }

  if (first === 'submit') {
    updateNavCurrent('submit');
    setDocumentTitle('自薦・掲載依頼');
    renderSubmitView({
      container: dom.main,
      siteConfig: state.siteConfig,
      initialLang: route.params.get('lang') === 'en' ? 'en' : 'ja',
    });
    return;
  }

  if (first === 'removal') {
    updateNavCurrent('');
    setDocumentTitle('掲載削除・修正の依頼');
    renderRemovalView({
      container: dom.main,
      siteConfig: state.siteConfig,
      prefillPostUrl: route.params.get('post') || '',
      initialLang: route.params.get('lang') === 'en' ? 'en' : 'ja',
    });
    return;
  }

  // Fallback for unknown hash path
  updateNavCurrent('');
  setDocumentTitle('ページが見つかりません');
  dom.main.innerHTML = '';
  const card = document.createElement('section');
  card.className = 'empty-state-card';
  const h1 = document.createElement('h1');
  h1.textContent = 'ページが見つかりませんでした';
  const p = document.createElement('p');
  p.textContent = 'URLをご確認のうえ、一覧ページへお戻りください。';
  const a = document.createElement('a');
  a.href = '#/';
  a.className = 'btn btn--primary';
  a.textContent = '一覧へ戻る';
  card.append(h1, p, a);
  dom.main.appendChild(card);
}

function closeActiveDetail() {
  const targetHash = state.lastNonPostHash || '#/';
  closeDetailModal(dom.overlayRoot);
  state.activePostId = null;
  stripRecordParamFromUrl(targetHash, { replace: false });

  const targetRoute = parseHashRoute(targetHash);
  if (state.renderedBaseHash === targetRoute.rawHash) {
    syncBasePageMeta(targetRoute);
  } else {
    renderBaseView(targetRoute, { skipParamSync: targetRoute.segments.length === 0 });
  }
  window.scrollTo({ top: state.savedScrollY, behavior: 'auto' });
}

function openPostDetail(post, { backgroundHash = state.lastNonPostHash, replaceUrl = true } = {}) {
  // Ensure background view is rendered if user landed directly on ?r=<id> or #/post/<id>
  if (!dom.main.children.length || dom.main.querySelector('.loading-shell')) {
    const bgRoute = parseHashRoute(backgroundHash || '#/');
    if (bgRoute.segments.length > 0) {
      state.lastNonPostHash = bgRoute.rawHash;
    }
    renderBaseView(bgRoute, { skipUrlSync: true });
  }

  if (state.activePostId === post.id && !dom.overlayRoot.hidden) {
    syncDetailUrl(post.id, { replace: true });
    return;
  }

  if (!state.activePostId) {
    state.savedScrollY = window.scrollY;
  }
  state.activePostId = post.id;
  setDocumentTitle(post.title);
  syncDetailUrl(post.id, { replace: replaceUrl });

  openDetailModal({
    overlayRoot: dom.overlayRoot,
    post,
    theme: state.theme,
    siteName: state.siteConfig?.siteName || DEFAULT_SITE_NAME,
    onClose: () => {
      closeActiveDetail();
    },
    onSelectTag: (tag) => {
      state.filters = { ...state.filters, tag };
      const nextHash = buildListHash(state.filters);
      state.lastNonPostHash = nextHash;
      state.savedScrollY = 0;
      closeDetailModal(dom.overlayRoot);
      state.activePostId = null;
      stripRecordParamFromUrl(nextHash, { replace: false });
      renderBaseView(parseHashRoute(nextHash), { skipParamSync: true });
      window.scrollTo({ top: 0, behavior: 'auto' });
    },
  });
}

function handleRouteChange({ isInitial = false } = {}) {
  const rawHash = window.location.hash || '';
  const route = parseHashRoute(rawHash);
  const [first, second] = route.segments;
  const rParam = getRecordIdFromSearch(window.location.search);

  // 1. Legacy/internal hash post route: #/post/<id>
  if (first === 'post' && second) {
    const post = state.posts.find((p) => p.id === second);

    if (!post) {
      closeDetailModal(dom.overlayRoot);
      state.activePostId = null;
      state.renderedBaseHash = null;
      stripRecordParamFromUrl(rawHash, { replace: true });
      updateNavCurrent('');
      setDocumentTitle('掲載が見つかりません');
      dom.main.innerHTML = '';
      const card = document.createElement('section');
      card.className = 'empty-state-card';
      const h1 = document.createElement('h1');
      h1.textContent = '該当する掲載が見つかりませんでした';
      const p = document.createElement('p');
      p.textContent =
        'この掲載は削除されたか、現在非公開になっています。一覧ページから他のプロンプトをご覧ください。';
      const a = document.createElement('a');
      a.href = '#/';
      a.className = 'btn btn--primary';
      a.textContent = '一覧へ戻る';
      card.append(h1, p, a);
      dom.main.appendChild(card);
      return;
    }

    openPostDetail(post, { backgroundHash: state.lastNonPostHash, replaceUrl: true });
    return;
  }

  // 2. Canonical record permalink: ?r=<recordId>
  if (rParam !== null && (isInitial || rawHash === '')) {
    const normalizedId = rParam.trim();
    const post = normalizedId ? state.posts.find((p) => p.id === normalizedId) : null;

    if (post) {
      const bgHash = rawHash || state.lastNonPostHash || '#/';
      openPostDetail(post, { backgroundHash: bgHash, replaceUrl: true });
      return;
    }

    // Nonexistent or disabled record ID: silently fall back to normal list view (no error page)
    if (state.activePostId || !dom.overlayRoot.hidden) {
      closeDetailModal(dom.overlayRoot);
      state.activePostId = null;
    }
    stripRecordParamFromUrl(rawHash, { replace: true });
    const fallbackRoute = parseHashRoute(rawHash || '#/');
    state.lastNonPostHash = fallbackRoute.rawHash || '#/';
    renderBaseView(fallbackRoute);
    window.scrollTo({ top: 0, behavior: 'auto' });
    return;
  }

  // 3. Non-post route: strip stale ?r= if present (e.g. clicking an in-modal link) and close modal
  if (rParam !== null) {
    stripRecordParamFromUrl(rawHash, { replace: true });
  }

  const wasPostModal = Boolean(state.activePostId || !dom.overlayRoot.hidden);
  const targetHash = route.rawHash || '#/';
  const returningToRenderedView = wasPostModal && state.renderedBaseHash === targetHash;
  if (wasPostModal) {
    closeDetailModal(dom.overlayRoot);
    state.activePostId = null;
  }

  state.lastNonPostHash = targetHash;
  if (returningToRenderedView) {
    syncBasePageMeta(route);
    window.scrollTo({ top: state.savedScrollY, behavior: 'auto' });
  } else if (
    state.renderedBaseHash !== targetHash ||
    !dom.main.children.length ||
    dom.main.querySelector('.loading-shell')
  ) {
    renderBaseView(route);
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
}

function renderFatalError(err) {
  dom.main.innerHTML = '';
  const card = document.createElement('section');
  card.className = 'empty-state-card';

  const h1 = document.createElement('h1');
  h1.textContent = 'データの読み込みに失敗しました';

  const p = document.createElement('p');
  const isFileProtocol = window.location.protocol === 'file:';
  p.textContent = isFileProtocol
    ? 'ローカルファイルを直接開いているためブラウザの制約で data/posts.json を読み込めませんでした。簡易HTTPサーバー（例: python -m http.server 8000）経由で開いてください。'
    : `data/posts.json の取得中にエラーが発生しました（${err?.message || '不明なエラー'}）。しばらく経ってから再読み込みしてください。`;

  card.append(h1, p);
  dom.main.appendChild(card);
}

async function bootstrap() {
  initThemeController();
  initHeaderShareControls();

  try {
    const res = await fetch(DATA_URL, { cache: 'no-cache' });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    state.siteConfig = data.siteConfig || {};
    state.weeklyIssues = Array.isArray(data.weeklyIssues) ? data.weeklyIssues : [];
    // Strictly include ONLY enabled === true records (never display template/test/disabled items)
    state.posts = (Array.isArray(data.posts) ? data.posts : []).filter(
      (post) => post && post.enabled === true
    );

    applySiteConfig(state.siteConfig);
    window.addEventListener('popstate', () => handleRouteChange());
    window.addEventListener('hashchange', () => handleRouteChange());
    handleRouteChange({ isInitial: true });
  } catch (err) {
    renderFatalError(err);
  }
}

bootstrap();
