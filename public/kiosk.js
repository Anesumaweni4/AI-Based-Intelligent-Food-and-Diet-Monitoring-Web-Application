// Self-order kiosk: walk-in customers order on a tablet and pay at the counter.
(function () {
  'use strict';

  const IDLE_WARNING_MS = 75 * 1000; // no touches for this long shows "Still ordering?"
  const IDLE_GRACE_SECONDS = 15;
  const DONE_RESET_SECONDS = 20;
  const MENU_REFRESH_MS = 60 * 1000;
  const MAX_PER_ITEM = 10;

  const $ = (id) => document.getElementById(id);
  const screens = ['setup', 'welcome', 'menu', 'review', 'done'];
  const state = { dining: null, menu: [], cart: new Map(), current: null, placing: false, category: null, query: '' };
  let idleTimer = null;
  let idleCountdown = null;
  let doneCountdown = null;
  let menuTimer = null;

  const money = (value) => `$${Number(value).toFixed(2)}`;
  const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const diningLabel = (d) => (d === 'eat-in' ? 'Eat in' : 'Takeaway');

  function show(name) {
    state.current = name;
    for (const s of screens) $(`screen-${s}`).hidden = s !== name;
    if (name === 'menu' || name === 'review') armIdle(); else disarmIdle();
  }

  function toast(message) {
    const el = $('toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { el.hidden = true; }, 3500);
  }

  async function api(url, options = {}) {
    const response = await fetch(url, {
      credentials: 'same-origin',
      headers: options.body ? { 'Content-Type': 'application/json' } : {},
      ...options,
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.message || 'Something went wrong. Please try again.');
      error.status = response.status;
      throw error;
    }
    return data;
  }

  // ---------- Menu ----------
  let menuSignature = '';

  async function loadMenu() {
    try {
      const data = await api('/api/menu');
      const before = menuSignature;
      state.menu = (data.items || []).map((item) => ({
        id: Number(item.id),
        name: item.name,
        description: item.description || '',
        price: Number(item.price),
        category: item.category || 'Menu',
        image: item.image || '',
        stock: Math.max(0, Number(item.stock_quantity) || 0)
      }));
      // Drop cart lines that are no longer on the menu or have less stock now.
      for (const [id, qty] of state.cart) {
        const item = state.menu.find((m) => m.id === id);
        if (!item || item.stock === 0) state.cart.delete(id);
        else if (qty > item.stock) state.cart.set(id, item.stock);
      }
      // Only redraw when something changed, so a refresh never swaps the
      // buttons under a customer's finger.
      menuSignature = JSON.stringify(state.menu) + JSON.stringify([...state.cart]);
      if (state.current === 'menu' && menuSignature !== before) renderMenu();
      renderCartBar();
    } catch (error) {
      if (state.current === 'menu' && !state.menu.length) {
        $('menu-main').innerHTML = '<p class="menu-empty">The menu could not load. Please check the internet connection.</p>';
      }
    }
  }

  function categories() {
    const seen = [];
    for (const item of state.menu) if (!seen.includes(item.category)) seen.push(item.category);
    return seen;
  }

  // The category row is built once and then only updated, so a tap is never
  // lost to a rebuild and the row keeps its scroll position on phones.
  let railSignature = '';

  function renderRail(cats) {
    const rail = $('category-rail');
    const signature = cats.join('|');
    if (signature !== railSignature || rail.children.length !== cats.length) {
      railSignature = signature;
      rail.innerHTML = cats.map((cat) => `<button type="button" class="category-btn" data-cat="${escapeHtml(cat)}"><span>${escapeHtml(cat)}</span></button>`).join('');
    }
    rail.querySelectorAll('.category-btn').forEach((button) => {
      const active = !state.query && button.dataset.cat === state.category;
      button.classList.toggle('is-active', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    renderCategoryCounts();
  }

  // ---------- Search ----------
  function normalise(text) {
    return String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function searchResults(query) {
    const words = normalise(query).split(' ').filter(Boolean);
    if (!words.length) return [];
    return state.menu
      .map((item) => {
        const name = normalise(item.name);
        const haystack = `${name} ${normalise(item.category)} ${normalise(item.description)}`;
        if (!words.every((word) => haystack.includes(word))) return null;
        // Names that start with the search come first, then other name matches.
        const score = (name.startsWith(words[0]) ? 0 : 1) + (words.every((word) => name.includes(word)) ? 0 : 2);
        return { item, score };
      })
      .filter(Boolean)
      .sort((a, b) => (b.item.stock > 0) - (a.item.stock > 0) || a.score - b.score || a.item.name.localeCompare(b.item.name))
      .map((entry) => entry.item);
  }

  function renderSearch() {
    const query = state.query.trim();
    const results = searchResults(query);
    const available = results.filter((m) => m.stock > 0).length;
    $('menu-main').innerHTML = `<section class="menu-section">
      <h2>Results for “${escapeHtml(query)}”</h2>
      ${results.length
        ? `<p class="menu-section-note">${results.length} found${available < results.length ? ` · ${available} available` : ''}</p>
           <div class="menu-grid">${results.map(renderItem).join('')}</div>`
        : `<p class="menu-empty-search">Nothing matches “${escapeHtml(query)}”. Try another word, or pick a section above.</p>`}
    </section>`;
  }

  function setQuery(value) {
    state.query = String(value || '').slice(0, 40);
    const input = $('menu-search');
    if (input.value !== state.query) input.value = state.query;
    $('menu-search-clear').hidden = !state.query;
    renderRail(categories());
    if (state.query.trim()) renderSearch();
    else renderItems();
    $('menu-main').scrollTop = 0;
  }

  function renderItems() {
    if (state.query.trim()) { renderSearch(); return; }
    const items = state.menu.filter((m) => m.category === state.category)
      .sort((a, b) => (b.stock > 0) - (a.stock > 0)); // available meals first
    const available = items.filter((m) => m.stock > 0).length;
    const note = !available
      ? '<p class="menu-section-note">Everything here is sold out for now. Please choose another section.</p>'
      : available < items.length
        ? `<p class="menu-section-note">${available} of ${items.length} available</p>`
        : '';
    $('menu-main').innerHTML = `<section class="menu-section">
      <h2>${escapeHtml(state.category)}</h2>${note}
      <div class="menu-grid">${items.map(renderItem).join('')}</div>
    </section>`;
  }

  function renderMenu() {
    const cats = categories();
    if (!state.menu.length) {
      $('menu-main').innerHTML = '<p class="menu-empty">There is no menu today. Please ask at the counter.</p>';
      $('category-rail').innerHTML = '';
      railSignature = '';
      return;
    }
    if (!cats.includes(state.category)) state.category = cats[0];
    renderRail(cats);
    renderItems();
  }

  function selectCategory(cat) {
    if (!cat) return;
    state.category = cat;
    if (state.query) {
      state.query = '';
      $('menu-search').value = '';
      $('menu-search-clear').hidden = true;
    }
    renderRail(categories());
    renderItems();
    $('menu-main').scrollTop = 0;
    const active = $('category-rail').querySelector('.category-btn.is-active');
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function renderItem(item) {
    const qty = state.cart.get(item.id) || 0;
    const soldOut = item.stock === 0;
    const control = soldOut ? '' : qty
      ? `<div class="stepper"><button type="button" data-dec="${item.id}" aria-label="One less ${escapeHtml(item.name)}">&minus;</button><span>${qty}</span><button type="button" data-inc="${item.id}" aria-label="One more ${escapeHtml(item.name)}">+</button></div>`
      : `<button type="button" class="add-btn" data-inc="${item.id}" aria-label="Add ${escapeHtml(item.name)}">+</button>`;
    const badge = soldOut ? '<span class="sold-badge">Sold out</span>'
      : item.stock <= 3 ? `<span class="left-badge">Only ${item.stock} left</span>` : '';
    return `<article class="item-card${qty ? ' in-cart' : ''}${soldOut ? ' sold-out' : ''}" data-item="${item.id}">
      ${badge}
      <img src="${escapeHtml(item.image)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'" />
      <div class="item-body">
        <span class="item-name">${escapeHtml(item.name)}</span>
        <span class="item-desc">${escapeHtml(item.description)}</span>
        <div class="item-foot"><span class="item-price">${money(item.price)}</span>${control}</div>
      </div>
    </article>`;
  }

  function renderCategoryCounts() {
    document.querySelectorAll('.category-btn').forEach((button) => {
      const cat = button.dataset.cat;
      const n = state.menu.filter((m) => m.category === cat).reduce((sum, m) => sum + (state.cart.get(m.id) || 0), 0);
      let badge = button.querySelector('.category-count');
      if (n && !badge) { badge = document.createElement('span'); badge.className = 'category-count'; button.appendChild(badge); }
      if (badge) { if (n) badge.textContent = n; else badge.remove(); }
    });
  }

  function refreshItem(id) {
    const item = state.menu.find((m) => m.id === id);
    const card = document.querySelector(`.item-card[data-item="${id}"]`);
    if (item && card) card.outerHTML = renderItem(item);
  }

  function changeQty(id, delta) {
    const item = state.menu.find((m) => m.id === id);
    if (!item) return;
    const current = state.cart.get(id) || 0;
    const limit = Math.min(MAX_PER_ITEM, item.stock);
    const next = Math.max(0, Math.min(limit, current + delta));
    if (delta > 0 && next === current) {
      toast(item.stock <= current ? `Sorry, only ${item.stock} ${item.name} left.` : `You can order up to ${MAX_PER_ITEM} at a time.`);
      return;
    }
    if (next === 0) state.cart.delete(id); else state.cart.set(id, next);
    if (state.current === 'menu') { refreshItem(id); renderCategoryCounts(); }
    if (state.current === 'review') renderReview();
    renderCartBar();
  }

  function cartTotals() {
    let count = 0;
    let total = 0;
    for (const [id, qty] of state.cart) {
      const item = state.menu.find((m) => m.id === id);
      if (!item) continue;
      count += qty;
      total += item.price * qty;
    }
    return { count, total };
  }

  function renderCartBar() {
    const { count, total } = cartTotals();
    $('cart-bar').hidden = count === 0;
    $('cart-count').textContent = `${count} item${count === 1 ? '' : 's'}`;
    $('cart-total').textContent = money(total);
  }

  // ---------- Review ----------
  function renderReview() {
    const lines = [...state.cart].map(([id, qty]) => ({ item: state.menu.find((m) => m.id === id), qty })).filter((l) => l.item);
    if (!lines.length) { show('menu'); renderMenu(); return; }
    $('review-dining').textContent = diningLabel(state.dining);
    $('review-lines').innerHTML = lines.map(({ item, qty }) => `
      <li class="review-line">
        <img src="${escapeHtml(item.image)}" alt="" onerror="this.style.visibility='hidden'" />
        <div><strong>${escapeHtml(item.name)}</strong><span class="line-price">${money(item.price)} each · ${money(item.price * qty)}</span></div>
        <div class="stepper"><button type="button" data-dec="${item.id}" aria-label="One less">&minus;</button><span>${qty}</span><button type="button" data-inc="${item.id}" aria-label="One more">+</button></div>
      </li>`).join('');
    $('review-total').textContent = money(cartTotals().total);
  }

  async function placeOrder(event) {
    event.preventDefault();
    if (state.placing) return;
    const form = $('checkout-form');
    const errorEl = form.querySelector('.form-error');
    const name = $('customer-name').value.replace(/\s+/g, ' ').trim();
    if (name.length < 2) { errorEl.textContent = 'Please enter your name so we can call you.'; $('customer-name').focus(); return; }
    errorEl.textContent = '';
    state.placing = true;
    $('place-order').disabled = true;
    $('place-order').textContent = 'Sending to the kitchen…';
    try {
      const { order } = await api('/api/kiosk/orders', {
        method: 'POST',
        body: {
          customerName: name,
          dining: state.dining,
          items: [...state.cart].map(([id, quantity]) => ({ id, quantity }))
        }
      });
      $('done-number').textContent = `#${order.id}`;
      $('done-name').textContent = `Thank you, ${order.customer_name}!`;
      $('done-total').textContent = money(order.total);
      show('done');
      startDoneCountdown();
      loadMenu();
    } catch (error) {
      if (error.status === 401) { await checkStatus(); return; }
      errorEl.textContent = error.message;
      if (error.status === 409) loadMenu().then(() => state.current === 'review' && renderReview());
    } finally {
      state.placing = false;
      $('place-order').disabled = false;
      $('place-order').textContent = 'Place order';
    }
  }

  // ---------- Flow ----------
  function resetOrder() {
    state.cart.clear();
    state.dining = null;
    state.category = null;
    state.query = '';
    $('menu-search').value = '';
    $('menu-search-clear').hidden = true;
    $('customer-name').value = '';
    $('checkout-form').querySelector('.form-error').textContent = '';
    clearInterval(doneCountdown);
    $('idle-overlay').hidden = true;
    show('welcome');
    loadMenu();
  }

  function startOrder(dining) {
    state.dining = dining;
    $('dining-pill').textContent = `${diningLabel(dining)} · change`;
    show('menu');
    renderMenu();
    renderCartBar();
    $('menu-main').scrollTop = 0;
  }

  function startDoneCountdown() {
    let left = DONE_RESET_SECONDS;
    $('done-countdown').textContent = left;
    clearInterval(doneCountdown);
    doneCountdown = setInterval(() => {
      left -= 1;
      $('done-countdown').textContent = left;
      if (left <= 0) resetOrder();
    }, 1000);
  }

  // ---------- Idle reset ----------
  function armIdle() {
    clearTimeout(idleTimer);
    if (state.current !== 'menu' && state.current !== 'review') return;
    idleTimer = setTimeout(showIdleWarning, IDLE_WARNING_MS);
  }
  function disarmIdle() { clearTimeout(idleTimer); clearInterval(idleCountdown); $('idle-overlay').hidden = true; }
  function showIdleWarning() {
    let left = IDLE_GRACE_SECONDS;
    $('idle-countdown').textContent = left;
    $('idle-overlay').hidden = false;
    clearInterval(idleCountdown);
    idleCountdown = setInterval(() => {
      left -= 1;
      $('idle-countdown').textContent = left;
      if (left <= 0) { clearInterval(idleCountdown); resetOrder(); }
    }, 1000);
  }
  ['pointerdown', 'keydown', 'scroll'].forEach((type) => document.addEventListener(type, () => {
    if ($('idle-overlay').hidden) armIdle();
  }, { passive: true, capture: true }));

  // ---------- Staff exit: hold the K logo for 3 seconds ----------
  let holdTimer = null;
  document.addEventListener('pointerdown', (event) => {
    if (!event.target.closest('[data-exit-hold]')) return;
    holdTimer = setTimeout(() => {
      $('exit-form').reset();
      $('exit-form').querySelector('.form-error').textContent = '';
      $('exit-overlay').hidden = false;
    }, 3000);
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((type) => document.addEventListener(type, () => clearTimeout(holdTimer)));

  // ---------- Setup ----------
  async function checkStatus() {
    try {
      const { active } = await api('/api/kiosk/status');
      if (active) { resetOrder(); clearInterval(menuTimer); menuTimer = setInterval(loadMenu, MENU_REFRESH_MS); }
      else { show('setup'); }
    } catch {
      show('setup');
      $('setup-form').querySelector('.form-error').textContent = 'Cannot reach the server. Check the internet connection.';
    }
  }

  async function submitCredentials(form, url) {
    const errorEl = form.querySelector('.form-error');
    errorEl.textContent = '';
    const data = Object.fromEntries(new FormData(form));
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      const result = await api(url, { method: 'POST', body: { username: data.username, password: data.password } });
      form.reset();
      return result;
    } catch (error) {
      errorEl.textContent = error.message;
      return null;
    } finally {
      button.disabled = false;
    }
  }

  // ---------- Events ----------
  document.addEventListener('click', (event) => {
    const inc = event.target.closest('[data-inc]');
    const dec = event.target.closest('[data-dec]');
    const dining = event.target.closest('[data-dining]');
    if (inc) changeQty(Number(inc.dataset.inc), 1);
    else if (dec) changeQty(Number(dec.dataset.dec), -1);
    else if (dining) startOrder(dining.dataset.dining);
  });

  // Search box: results update as the customer types.
  $('menu-search').addEventListener('input', (event) => setQuery(event.target.value));
  $('menu-search').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); event.target.blur(); }
    if (event.key === 'Escape') setQuery('');
  });
  $('menu-search-clear').addEventListener('click', () => {
    setQuery('');
    $('menu-search').focus();
  });

  // Category chips listen on the row itself.
  $('category-rail').addEventListener('click', (event) => {
    const cat = event.target.closest('.category-btn');
    if (cat) selectCategory(cat.dataset.cat);
  });

  $('dining-pill').addEventListener('click', () => {
    state.dining = state.dining === 'eat-in' ? 'takeaway' : 'eat-in';
    $('dining-pill').textContent = `${diningLabel(state.dining)} · change`;
    toast(`Changed to ${diningLabel(state.dining).toLowerCase()}`);
  });
  $('start-over').addEventListener('click', resetOrder);
  $('view-order').addEventListener('click', () => { show('review'); renderReview(); });
  $('back-to-menu').addEventListener('click', () => { show('menu'); renderMenu(); });
  $('checkout-form').addEventListener('submit', placeOrder);
  $('done-new').addEventListener('click', resetOrder);
  $('idle-continue').addEventListener('click', () => { clearInterval(idleCountdown); $('idle-overlay').hidden = true; armIdle(); });
  $('idle-reset').addEventListener('click', resetOrder);
  $('exit-cancel').addEventListener('click', () => { $('exit-overlay').hidden = true; });

  $('setup-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (await submitCredentials(event.target, '/api/kiosk/activate')) checkStatus();
  });
  $('exit-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (await submitCredentials(event.target, '/api/kiosk/deactivate')) {
      $('exit-overlay').hidden = true;
      clearInterval(menuTimer);
      show('setup');
    }
  });

  // Keep the screen from zooming on double tap / pinch on tablets.
  document.addEventListener('gesturestart', (event) => event.preventDefault());
  document.addEventListener('contextmenu', (event) => { if (!event.target.closest('input')) event.preventDefault(); });

  checkStatus();
})();
