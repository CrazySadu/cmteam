(function () {
  'use strict';

  const LANGUAGES = {
    en: { label: 'English', api: 'en' },
    ar: { label: 'العربية', api: 'ar' },
    pt: { label: 'Português', api: 'pt' },
    es: { label: 'Español', api: 'es' }
  };
  const STORAGE_KEY = 'cmteam_site_language';
  const CACHE_PREFIX = 'cmteam_live_translation_v1:';
  const API_URL = 'https://api.mymemory.translated.net/get';
  const textState = new WeakMap();
  const attrState = new WeakMap();
  let currentLanguage = 'en';
  let generation = 0;
  const inFlight = new Map();
  const MAX_PARALLEL_REQUESTS = 2;
  let observer = null;
  let originalDocumentTitle = document.title;
  let renderedDocumentTitle = document.title;

  function hash(value) {
    let h = 2166136261;
    for (let i = 0; i < value.length; i++) {
      h ^= value.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function cacheRead(source, target) {
    try {
      const item = JSON.parse(localStorage.getItem(CACHE_PREFIX + target + ':' + hash(source)) || 'null');
      return item && item.source === source ? item.translation : null;
    } catch (_) { return null; }
  }

  function cacheWrite(source, target, translation) {
    try {
      localStorage.setItem(CACHE_PREFIX + target + ':' + hash(source), JSON.stringify({ source, translation }));
    } catch (_) { /* Storage may be disabled or full; live translation still works. */ }
  }

  function splitText(text, maxBytes) {
    const parts = [];
    let remaining = text;
    while (new TextEncoder().encode(remaining).length > maxBytes) {
      let cut = Math.min(remaining.length, maxBytes);
      while (cut > 0 && new TextEncoder().encode(remaining.slice(0, cut)).length > maxBytes) cut--;
      let boundary = Math.max(remaining.lastIndexOf(' ', cut), remaining.lastIndexOf('\n', cut), remaining.lastIndexOf('. ', cut), remaining.lastIndexOf(', ', cut));
      if (boundary < Math.floor(cut * 0.55)) boundary = cut;
      parts.push(remaining.slice(0, boundary));
      remaining = remaining.slice(boundary);
    }
    if (remaining) parts.push(remaining);
    return parts;
  }

  async function requestTranslation(source, target, token) {
    const cached = cacheRead(source, target);
    if (cached) return cached;
    const chunks = splitText(source, 430);
    const translated = [];
    for (const chunk of chunks) {
      if (token !== generation) return null;
      const params = new URLSearchParams({ q: chunk, langpair: 'en|' + target, mt: '1' });
      const response = await fetch(API_URL + '?' + params.toString(), { method: 'GET', mode: 'cors', cache: 'no-store' });
      if (!response.ok) throw new Error('Translation service HTTP ' + response.status);
      const data = await response.json();
      if (Number(data.responseStatus) !== 200 || !data.responseData || !data.responseData.translatedText) {
        throw new Error(data.responseDetails || 'Translation unavailable');
      }
      translated.push(data.responseData.translatedText);
    }
    const result = translated.join('');
    if (token === generation && result) cacheWrite(source, target, result);
    return result;
  }

  function enqueueTranslation(source, target, token) {
    if (token !== generation) return Promise.resolve(null);
    const cached = cacheRead(source, target);
    if (cached) return Promise.resolve(cached);

    // Reuse the same request for repeated phrases and allow several different
    // phrases to translate at once instead of waiting in a one-by-one queue.
    const key = target + ':' + hash(source);
    if (inFlight.has(key)) return inFlight.get(key);

    const task = requestTranslation(source, target, token)
      .finally(() => inFlight.delete(key));
    inFlight.set(key, task);
    return task;
  }

  async function runInParallel(items, worker, token) {
    let next = 0;
    const count = Math.min(MAX_PARALLEL_REQUESTS, items.length);
    const runners = Array.from({ length: count }, async () => {
      while (token === generation) {
        const index = next++;
        if (index >= items.length) return;
        await worker(items[index]);
      }
    });
    await Promise.all(runners);
  }

  function shouldSkipText(node) {
    const parent = node.parentElement;
    if (!parent) return true;
    return !!parent.closest('script,style,noscript,textarea,code,pre,svg,[data-no-translate],#cmLanguagePicker');
  }

  async function translateTextNode(node, token) {
    if (!node || shouldSkipText(node)) return;
    let state = textState.get(node);
    const visibleNow = node.nodeValue;
    const isNewNode = !state;
    if (!state) {
      state = { source: visibleNow, rendered: visibleNow, language: null };
      textState.set(node, state);
    } else if (visibleNow !== state.rendered) {
      // Page script changed this node: treat the new text as the source, not the old translation.
      state.source = visibleNow;
      state.rendered = visibleNow;
    }
    const source = state.source;
    // A translated node often triggers MutationObserver itself. Ignore that
    // notification instead of scheduling another translation request.
    if (!isNewNode && visibleNow === state.rendered && state.language === currentLanguage) return;
    if (!source || !source.trim() || currentLanguage === 'en') {
      if (node.nodeValue !== source) node.nodeValue = source;
      state.rendered = source;
      state.language = currentLanguage;
      return;
    }
    const tokenAtStart = token;
    try {
      const translated = await enqueueTranslation(source, LANGUAGES[currentLanguage].api, tokenAtStart);
      if (!translated || tokenAtStart !== generation || !node.isConnected) return;
      // Do not overwrite newer text written by the page while the request was pending.
      if (node.nodeValue !== state.rendered && node.nodeValue !== source) return;
      node.nodeValue = translated;
      state.rendered = translated;
      state.language = currentLanguage;
    } catch (error) {
      // Keep the original text if the free service is offline or its quota is exhausted.
      console.warn('[CM Language] Could not translate text:', error.message);
    }
  }

  async function translateAttribute(element, attribute, token) {
    let state = attrState.get(element);
    if (!state) { state = {}; attrState.set(element, state); }
    const now = element.getAttribute(attribute);
    if (now == null) return;
    let item = state[attribute];
    if (!item) item = state[attribute] = { source: now, rendered: now, language: null };
    else if (now !== item.rendered) { item.source = now; item.rendered = now; }
    else if (item.language === currentLanguage) return; // Ignore our own translated-attribute mutation.
    if (currentLanguage === 'en' || !item.source.trim()) {
      if (now !== item.source) element.setAttribute(attribute, item.source);
      item.rendered = item.source;
      item.language = currentLanguage;
      return;
    }
    try {
      const translated = await enqueueTranslation(item.source, LANGUAGES[currentLanguage].api, token);
      if (!translated || token !== generation || !element.isConnected) return;
      if (element.getAttribute(attribute) !== item.rendered && element.getAttribute(attribute) !== item.source) return;
      element.setAttribute(attribute, translated);
      item.rendered = translated;
      item.language = currentLanguage;
    } catch (error) {
      console.warn('[CM Language] Could not translate ' + attribute + ':', error.message);
    }
  }

  function collectText(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    return nodes;
  }

  async function translateRoot(root, token) {
    if (!root || token !== generation) return;
    const nodes = root.nodeType === Node.TEXT_NODE ? [root] : collectText(root);
    // Translate text nodes concurrently (with a small request limit). The old
    // implementation awaited every node sequentially, making a whole page slow.
    await runInParallel(nodes, node => translateTextNode(node, token), token);
    if (token !== generation) return;

    const elements = [];
    if (root.nodeType === Node.ELEMENT_NODE) elements.push(root);
    if (root.querySelectorAll) elements.push(...root.querySelectorAll('[title],[placeholder],[aria-label],[alt]'));
    const jobs = [];
    elements.forEach(element => {
      if (element.closest && element.closest('#cmLanguagePicker,[data-no-translate]')) return;
      for (const attribute of ['title', 'placeholder', 'aria-label', 'alt']) {
        if (element.hasAttribute(attribute)) jobs.push(() => translateAttribute(element, attribute, token));
      }
    });
    await runInParallel(jobs, job => job(), token);
  }

  function setCurrentLabel() {
    const current = document.getElementById('cmLanguageCurrent');
    if (current) current.textContent = LANGUAGES[currentLanguage].label;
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
      const translated = await enqueueTranslation(originalDocumentTitle, LANGUAGES[currentLanguage].api, token);
      if (translated && token === generation && document.title === renderedDocumentTitle) {
        document.title = translated;
        renderedDocumentTitle = translated;
      }
    } catch (error) {
      console.warn('[CM Language] Could not translate page title:', error.message);
    }
  }

  async function applyLanguage(language) {
    if (!LANGUAGES[language]) language = 'en';
    currentLanguage = language;
    generation++;
    const token = generation;
    document.documentElement.lang = language;
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
    setCurrentLabel();
    if (observer) observer.disconnect();
    // Start title and page translation together so the title request does not
    // hold up the visible page content.
    await Promise.all([
      translateDocumentTitle(token),
      translateRoot(document.body, token)
    ]);
    if (token !== generation) return;
    if (observer) observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['title', 'placeholder', 'aria-label', 'alt'] });
  }

  function init() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved && LANGUAGES[saved]) currentLanguage = saved;
    } catch (_) { /* Continue with English when storage is unavailable. */ }

    const trigger = document.getElementById('cmLanguageTrigger');
    const menu = document.getElementById('cmLanguageMenu');
    if (trigger && menu) {
      trigger.addEventListener('click', () => {
        const open = menu.hidden;
        menu.hidden = !open;
        trigger.setAttribute('aria-expanded', String(open));
      });
      menu.querySelectorAll('[data-language]').forEach(button => {
        button.addEventListener('click', () => {
          const selected = button.dataset.language;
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
          trigger.focus();
        }
      });
    }

    let mutationTimer = null;
    const pendingRoots = new Set();
    const pendingAttributes = new Set();

    observer = new MutationObserver(records => {
      const token = generation;
      records.forEach(record => {
        if (record.type === 'characterData') {
          pendingRoots.add(record.target);
        } else if (record.type === 'attributes') {
          const element = record.target;
          if (['title', 'placeholder', 'aria-label', 'alt'].includes(record.attributeName)) {
            pendingAttributes.add({ element, attribute: record.attributeName });
          }
        } else {
          record.addedNodes.forEach(node => {
            if (node.nodeType === Node.ELEMENT_NODE || node.nodeType === Node.TEXT_NODE) pendingRoots.add(node);
          });
        }
      });

      // Page scripts often update several nodes in one render. Debounce those
      // updates so we translate once per render instead of flooding the API.
      if (mutationTimer !== null) clearTimeout(mutationTimer);
      mutationTimer = setTimeout(() => {
        mutationTimer = null;
        if (token !== generation) {
          pendingRoots.clear();
          pendingAttributes.clear();
          return;
        }
        const roots = Array.from(pendingRoots);
        const attributes = Array.from(pendingAttributes);
        pendingRoots.clear();
        pendingAttributes.clear();

        roots.forEach(node => {
          if (node.isConnected) translateRoot(node, token);
        });
        attributes.forEach(item => {
          if (item.element.isConnected) translateAttribute(item.element, item.attribute, token);
        });
      }, 120);
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['title', 'placeholder', 'aria-label', 'alt'] });
    applyLanguage(currentLanguage);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
