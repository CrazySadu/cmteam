(function () {
  'use strict';

  const LANGUAGES = {
    en: { label: 'English', api: 'en', dir: 'ltr' },
    ar: { label: 'العربية', api: 'ar', dir: 'rtl' },
    es: { label: 'Español', api: 'es', dir: 'ltr' },
  };

  const STORAGE_KEY = 'cmteam_site_language';
  const CACHE_PREFIX = 'cmteam_live_translation_v2:';
  const API_URL = 'https://api.mymemory.translated.net/get';
  const MAX_CONCURRENT = 2;
  const REQUEST_TIMEOUT_MS = 8000;
  const MAX_CACHE_ENTRIES = 600;

  const textState = new WeakMap();
  const attrState = new WeakMap();
  const inFlight = new Map();

  let currentLanguage = 'en';
  let generation = 0;
  let activeRequests = 0;
  const pendingQueue = [];
  const pendingMutations = {
    nodes: new Set(),
    attrs: [],
    timer: null,
  };

  let observer = null;
  let originalDocumentTitle = document.title;
  let renderedDocumentTitle = document.title;
  let isApplyingLanguage = false;
  let activeController = null;

  function hash(value) {
    let h = 2166136261;
    for (let i = 0; i < value.length; i++) {
      h ^= value.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function cacheKey(source, target) {
    return CACHE_PREFIX + target + ':' + hash(source);
  }

  function sanitizeTranslatedText(text) {
    if (typeof text !== 'string') return '';
    return text.replace(/<\/?g\b[^>]*>/gi, '');
  }

  function cacheRead(source, target) {
    try {
      const raw = localStorage.getItem(cacheKey(source, target));
      if (!raw) return null;
      const item = JSON.parse(raw);
      return item && item.source === source && typeof item.translation === 'string'
        ? sanitizeTranslatedText(item.translation)
        : null;
    } catch (_) {
      return null;
    }
  }

  function pruneCacheIfNeeded() {
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(CACHE_PREFIX)) keys.push(k);
      }
      if (keys.length > MAX_CACHE_ENTRIES) {
        const removeCount = keys.length - MAX_CACHE_ENTRIES;
        for (let i = 0; i < removeCount; i++) {
          localStorage.removeItem(keys[i]);
        }
      }
    } catch (_) {}
  }

  function cacheWrite(source, target, translation) {
    try {
      pruneCacheIfNeeded();
      localStorage.setItem(
        cacheKey(source, target),
        JSON.stringify({ source, translation, ts: Date.now() })
      );
    } catch (_) {}
  }

  function splitText(text, maxBytes) {
    const encoder = new TextEncoder();
    const parts = [];
    let remaining = text;
    while (encoder.encode(remaining).length > maxBytes) {
      let cut = Math.min(remaining.length, maxBytes);
      while (cut > 0 && encoder.encode(remaining.slice(0, cut)).length > maxBytes) {
        cut--;
      }
      let boundary = Math.max(
        remaining.lastIndexOf(' ', cut),
        remaining.lastIndexOf('\n', cut),
        remaining.lastIndexOf('. ', cut),
        remaining.lastIndexOf(', ', cut)
      );
      if (boundary < Math.floor(cut * 0.55)) boundary = cut;
      parts.push(remaining.slice(0, boundary));
      remaining = remaining.slice(boundary);
    }
    if (remaining) parts.push(remaining);
    return parts;
  }

  async function fetchWithTimeout(url, timeoutMs, token) {
    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const poll = setInterval(() => {
      if (token !== generation) controller.abort();
    }, 120);

    try {
      return await fetch(url, {
        method: 'GET',
        mode: 'cors',
        cache: 'no-store',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
      if (activeController === controller) activeController = null;
    }
  }

  async function requestTranslation(source, target, token) {
    const cached = cacheRead(source, target);
    if (cached !== null) return cached;

    const chunks = splitText(source, 420);
    const translated = [];

    for (const chunk of chunks) {
      if (token !== generation) return null;
      if (!chunk.trim()) {
        translated.push(chunk);
        continue;
      }

      const params = new URLSearchParams({
        q: chunk,
        langpair: 'en|' + target,
        mt: '1',
      });

      const response = await fetchWithTimeout(
        API_URL + '?' + params.toString(),
        REQUEST_TIMEOUT_MS,
        token
      );
      if (token !== generation) return null;
      if (!response.ok) {
        throw new Error('Translation service HTTP ' + response.status);
      }

      const data = await response.json();
      const statusCode = Number(data && data.responseStatus);
      const out = data && data.responseData && data.responseData.translatedText;

      if (statusCode !== 200 || typeof out !== 'string' || !out) {
        throw new Error((data && data.responseDetails) || 'Translation unavailable');
      }
      translated.push(sanitizeTranslatedText(out));
    }

    const result = sanitizeTranslatedText(translated.join(''));
    if (token === generation && result) {
      cacheWrite(source, target, result);
    }
    return result;
  }

  function drainQueue() {
    while (activeRequests < MAX_CONCURRENT && pendingQueue.length > 0) {
      const job = pendingQueue.shift();
      if (!job || job.token !== generation) {
        if (job) job.resolve(null);
        continue;
      }
      activeRequests++;
      job
        .run()
        .then(job.resolve, job.reject)
        .finally(() => {
          activeRequests--;
          drainQueue();
        });
    }
  }

  function enqueueTranslation(source, target, token) {
    const key = target + '::' + source;
    if (inFlight.has(key)) return inFlight.get(key);

    const promise = new Promise((resolve, reject) => {
      pendingQueue.push({
        token,
        run: () => requestTranslation(source, target, token),
        resolve,
        reject,
      });
      drainQueue();
    }).finally(() => {
      inFlight.delete(key);
    });

    inFlight.set(key, promise);
    return promise;
  }

  function shouldSkipElement(el) {
    if (!el || !el.closest) return true;
    return !!el.closest(
      'script,style,noscript,textarea,code,pre,svg,canvas,video,audio,iframe,[data-no-translate],#cmLanguagePicker'
    );
  }

  function shouldSkipText(node) {
    const parent = node && node.parentElement;
    return !parent || shouldSkipElement(parent);
  }

  function yieldToMainThread() {
    return new Promise(resolve => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => resolve());
      } else {
        setTimeout(resolve, 0);
      }
    });
  }

  async function translateTextNode(node, token) {
    if (!node || !node.isConnected || token !== generation || shouldSkipText(node)) return;

    let state = textState.get(node);
    const visibleNow = node.nodeValue;
    if (typeof visibleNow !== 'string') return;

    if (!state) {
      state = { source: visibleNow, rendered: visibleNow };
      textState.set(node, state);
    } else if (visibleNow !== state.rendered && visibleNow !== state.source) {
      state.source = visibleNow;
      state.rendered = visibleNow;
    }

    const source = state.source;
    if (!source || !source.trim() || currentLanguage === 'en') {
      if (node.nodeValue !== source) {
        pauseObserver(() => {
          node.nodeValue = source;
        });
      }
      state.rendered = source;
      return;
    }

    const target = LANGUAGES[currentLanguage].api;
    try {
      const translated = await enqueueTranslation(source, target, token);
      if (!translated || token !== generation || !node.isConnected) return;
      if (node.nodeValue !== state.rendered && node.nodeValue !== source) return;
      if (node.nodeValue !== translated) {
        pauseObserver(() => {
          node.nodeValue = translated;
        });
      }
      state.rendered = translated;
    } catch (error) {
      console.warn('[CM Language] Could not translate text:', error.message);
    }
  }

  async function translateAttribute(element, attribute, token) {
    if (!element || !element.isConnected || token !== generation || shouldSkipElement(element)) return;

    let state = attrState.get(element);
    if (!state) {
      state = {};
      attrState.set(element, state);
    }

    const now = element.getAttribute(attribute);
    if (now == null) return;

    let item = state[attribute];
    if (!item) {
      item = state[attribute] = { source: now, rendered: now };
    } else if (now !== item.rendered && now !== item.source) {
      item.source = now;
      item.rendered = now;
    }

    if (currentLanguage === 'en' || !item.source.trim()) {
      if (now !== item.source) {
        pauseObserver(() => {
          element.setAttribute(attribute, item.source);
        });
      }
      item.rendered = item.source;
      return;
    }

    const target = LANGUAGES[currentLanguage].api;
    try {
      const translated = await enqueueTranslation(item.source, target, token);
      if (!translated || token !== generation || !element.isConnected) return;
      if (element.getAttribute(attribute) !== item.rendered && element.getAttribute(attribute) !== item.source) {
        return;
      }
      if (element.getAttribute(attribute) !== translated) {
        pauseObserver(() => {
          element.setAttribute(attribute, translated);
        });
      }
      item.rendered = translated;
    } catch (error) {
      console.warn('[CM Language] Could not translate ' + attribute + ':', error.message);
    }
  }

  function collectText(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        return shouldSkipText(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    return nodes;
  }

  async function translateRoot(root, token) {
    if (!root || token !== generation) return;

    const nodes = root.nodeType === Node.TEXT_NODE ? [root] : collectText(root);
    for (let i = 0; i < nodes.length; i++) {
      if (token !== generation) return;
      await translateTextNode(nodes[i], token);
      if (i > 0 && i % 40 === 0) await yieldToMainThread();
    }

    const elements = [];
    if (root.nodeType === Node.ELEMENT_NODE) elements.push(root);
    if (root.querySelectorAll) {
      elements.push(...root.querySelectorAll('[title],[placeholder],[aria-label],[alt]'));
    }

    for (let i = 0; i < elements.length; i++) {
      if (token !== generation) return;
      const el = elements[i];
      if (shouldSkipElement(el)) continue;
      for (const attribute of ['title', 'placeholder', 'aria-label', 'alt']) {
        if (el.hasAttribute(attribute)) {
          await translateAttribute(el, attribute, token);
        }
      }
      if (i > 0 && i % 40 === 0) await yieldToMainThread();
    }
  }

  function setCurrentLabel() {
    const langCfg = LANGUAGES[currentLanguage] || LANGUAGES.en;
    const current = document.getElementById('cmLanguageCurrent');
    if (current) current.textContent = langCfg.label;
    document.querySelectorAll('#cmLanguageMenu [data-language]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.language === currentLanguage));
    });
  }

  async function translateDocumentTitle(token) {
    if (currentLanguage === 'en') {
      document.title = originalDocumentTitle;
      renderedDocumentTitle = originalDocumentTitle;
      return;
    }
    try {
      const translated = await enqueueTranslation(
        originalDocumentTitle,
        LANGUAGES[currentLanguage].api,
        token
      );
      if (translated && token === generation && document.title === renderedDocumentTitle) {
        document.title = translated;
        renderedDocumentTitle = translated;
      }
    } catch (error) {
      console.warn('[CM Language] Could not translate page title:', error.message);
    }
  }

  function startObserver() {
    if (!observer || !document.body) return;
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['title', 'placeholder', 'aria-label', 'alt'],
    });
  }

  function pauseObserver(fn) {
    if (!observer) {
      fn();
      return;
    }
    observer.disconnect();
    try {
      fn();
    } finally {
      if (!isApplyingLanguage) startObserver();
    }
  }

  function flushMutations() {
    pendingMutations.timer = null;
    const token = generation;
    const nodes = Array.from(pendingMutations.nodes);
    const attrs = pendingMutations.attrs.splice(0, pendingMutations.attrs.length);
    pendingMutations.nodes.clear();

    (async () => {
      for (const node of nodes) {
        if (token !== generation) return;
        if (node.nodeType === Node.TEXT_NODE) await translateTextNode(node, token);
        else await translateRoot(node, token);
      }
      for (const item of attrs) {
        if (token !== generation) return;
        await translateAttribute(item.element, item.attributeName, token);
      }
    })();
  }

  function scheduleMutations() {
    if (pendingMutations.timer !== null) return;
    pendingMutations.timer = setTimeout(flushMutations, 120);
  }

  async function applyLanguage(language) {
    if (!LANGUAGES[language]) language = 'en';
    currentLanguage = language;
    generation++;
    const token = generation;
    isApplyingLanguage = true;

    if (activeController) {
      try { activeController.abort(); } catch (_) {}
    }
    while (pendingQueue.length > 0) {
      const stale = pendingQueue.shift();
      if (stale) stale.resolve(null);
    }

    const cfg = LANGUAGES[currentLanguage];
    document.documentElement.lang = currentLanguage;
    document.documentElement.dir = cfg.dir;
    setCurrentLabel();

    if (observer) observer.disconnect();
    pendingMutations.nodes.clear();
    pendingMutations.attrs.length = 0;

    try {
      await translateDocumentTitle(token);
      if (document.body && token === generation) {
        await translateRoot(document.body, token);
      }
    } finally {
      isApplyingLanguage = false;
      if (token === generation) startObserver();
    }
  }

  function init() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved && LANGUAGES[saved]) currentLanguage = saved;
    } catch (_) {}

    const trigger = document.getElementById('cmLanguageTrigger');
    const menu = document.getElementById('cmLanguageMenu');
    if (trigger && menu) {
      trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        const open = menu.hidden;
        menu.hidden = !open;
        trigger.setAttribute('aria-expanded', String(open));
      });

      menu.querySelectorAll('[data-language]').forEach(button => {
        button.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const selected = button.dataset.language;
          if (!LANGUAGES[selected]) return;
          try { localStorage.setItem(STORAGE_KEY, selected); } catch (_) {}
          menu.hidden = true;
          trigger.setAttribute('aria-expanded', 'false');
          applyLanguage(selected);
        });
      });

      document.addEventListener('click', event => {
        if (!event.target.closest('#cmLanguagePicker')) {
          menu.hidden = true;
          trigger.setAttribute('aria-expanded', 'false');
        }
      });

      document.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
          menu.hidden = true;
          trigger.setAttribute('aria-expanded', 'false');
        }
      });
    }

    observer = new MutationObserver(records => {
      if (isApplyingLanguage) return;
      for (const record of records) {
        if (record.type === 'characterData') {
          if (!shouldSkipText(record.target)) pendingMutations.nodes.add(record.target);
        } else if (record.type === 'attributes') {
          const el = record.target;
          if (
            !shouldSkipElement(el) &&
            ['title', 'placeholder', 'aria-label', 'alt'].includes(record.attributeName)
          ) {
            pendingMutations.attrs.push({ element: el, attributeName: record.attributeName });
          }
        } else {
          for (const node of record.addedNodes) {
            if (node.nodeType === Node.ELEMENT_NODE || node.nodeType === Node.TEXT_NODE) {
              pendingMutations.nodes.add(node);
            }
          }
        }
      }
      if (pendingMutations.nodes.size || pendingMutations.attrs.length) {
        scheduleMutations();
      }
    });

    applyLanguage(currentLanguage);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
