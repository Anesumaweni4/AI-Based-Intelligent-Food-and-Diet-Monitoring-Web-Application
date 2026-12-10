const summaryContainer = document.getElementById('admin-summary');
const ordersContainer = document.getElementById('admin-orders');
const adminOrderSearchInput = document.getElementById('admin-order-search');
const adminOrderDateInput = document.getElementById('admin-order-date');
const adminOrderStatusSelect = document.getElementById('admin-order-status');
const clearAdminOrderFiltersButton = document.getElementById('admin-order-filter-clear');
const downloadOrderHistoryButton = document.getElementById('download-order-history');
const adminOrderResultsMessage = document.getElementById('admin-order-results');
let allOrders = [];
let lastObservedOrderDate = '';
const usersContainer = document.getElementById('admin-users');
const userStatsContainer = document.getElementById('admin-user-stats');
const searchForm = document.getElementById('student-search-form');
const searchInput = document.getElementById('student-search');
const searchResults = document.getElementById('student-search-results');
const depositForm = document.getElementById('deposit-form');
const selectedStudentLabel = document.getElementById('selected-student');
const depositAmount = document.getElementById('deposit-amount');
const cashierStatus = document.getElementById('cashier-status');
const transactionsContainer = document.getElementById('credit-transactions');
const stockReceiptForm = document.getElementById('stock-receipt-form');
const stockItemSelect = document.getElementById('inventory-item-select');
const stockQuantity = document.getElementById('stock-quantity');
const stockUnit = document.getElementById('stock-unit');
const stockStatus = document.getElementById('stock-status');
const stockLedgerBody = document.getElementById('stock-ledger-body');
let selectedStudent = null;
const accountDialog = document.getElementById('account-dialog');
const accountDialogTitle = document.getElementById('account-dialog-title');
const scheduleHead = document.getElementById('menu-schedule-head');
const scheduleBody = document.getElementById('menu-schedule-body');
const scheduleStatus = document.getElementById('menu-schedule-status');
const scheduleSearchInput = document.getElementById('menu-schedule-search');
const scheduleSearchEmpty = document.getElementById('menu-schedule-search-empty');
const saveScheduleButton = document.getElementById('save-menu-schedule');
const menuPlateStatus = document.getElementById('menu-stock-status');
const saveMenuStockButton = document.getElementById('save-menu-stock');
const adminPasswordForm = document.getElementById('admin-password-form');
const adminPasswordStatus = document.getElementById('admin-password-status');
const revenueDialog = document.getElementById('revenue-dialog');
const revenueDialogStatus = document.getElementById('revenue-dialog-status');
const revenueSalesBody = document.getElementById('revenue-sales-body');
const revenueSalesTotal = document.getElementById('revenue-sales-total');
const orderDialog = document.getElementById('order-dialog');
const orderDialogTitle = document.getElementById('order-dialog-title');
const orderDialogContent = document.getElementById('order-dialog-content');
const orderDialogStatus = document.getElementById('order-dialog-status');
let activeOrderDetails = null;
const pendingOrdersDialog = document.getElementById('pending-orders-dialog');
const pendingOrdersStatus = document.getElementById('pending-orders-status');
const pendingOrdersList = document.getElementById('pending-orders-list');
const totalOrdersDialog = document.getElementById('total-orders-dialog');
const totalOrdersStatus = document.getElementById('total-orders-status');
const totalOrdersList = document.getElementById('total-orders-list');
const cashierCreateForm = document.getElementById('cashier-create-form');
const cashierCreateStatus = document.getElementById('cashier-create-status');
const clientFeedbackList = document.getElementById('client-feedback-list');
const clientFeedbackStatus = document.getElementById('client-feedback-status');
const monthlyBillingPeriodInput = document.getElementById('monthly-billing-period');
const generateMonthlyInvoicesButton = document.getElementById('generate-monthly-invoices');
const monthlyBillingStatus = document.getElementById('monthly-billing-status');
const monthlyInvoicesContainer = document.getElementById('monthly-invoices');
let activeUserFilter = null;
let directoryUsers = [];

async function readStockApiResponse(response) {
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.toLowerCase().includes('application/json')) {
    throw new Error(`The stock API returned a webpage (HTTP ${response.status}). Open the dashboard from the running app at http://localhost:3000, not from VS Code Live Server or a file link.`);
  }

  try {
    return await response.json();
  } catch {
    throw new Error(`The stock API returned invalid data (HTTP ${response.status}). Restart the app and try again.`);
  }
}

userStatsContainer.addEventListener('click', (event) => {
  const button = event.target.closest('[data-user-filter]');
  if (!button) return;

  activeUserFilter = button.dataset.userFilter;
  renderUserDirectory();
});

usersContainer.addEventListener('submit', async (event) => {
  const form = event.target.closest('.admin-user-email-form, .admin-user-whatsapp-form, .admin-user-monthly-form');
  if (!form) return;
  event.preventDefault();

  const userId = Number(form.dataset.userId);
  const submitButton = form.querySelector('button[type="submit"]');
  if (form.classList.contains('admin-user-monthly-form')) {
    const approvalInput = form.querySelector('select[name="enabled"]');
    const status = form.querySelector('[role="status"]');
    const enabled = approvalInput.value === 'true';
    status.textContent = 'Saving…';
    status.classList.remove('error');
    submitButton.disabled = true;
    try {
      const response = await fetch(`/api/admin/users/${userId}/monthly-account`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || 'Unable to update monthly billing approval.');
      const user = directoryUsers.find((entry) => Number(entry.id) === userId);
      if (user) user.monthly_account_enabled = enabled;
      refreshAccountTags(form, user);
      status.textContent = result.message;
    } catch (error) {
      status.textContent = error.message;
      status.classList.add('error');
    } finally {
      submitButton.disabled = false;
    }
    return;
  }

  if (form.classList.contains('admin-user-whatsapp-form')) {
    const phoneInput = form.querySelector('input[type="tel"]');
    const confirmation = form.querySelector('input[type="checkbox"]');
    const status = form.querySelector('[role="status"]');
    status.textContent = 'Saving…';
    status.classList.remove('error');
    submitButton.disabled = true;
    try {
      const response = await fetch(`/api/admin/users/${userId}/recovery-whatsapp`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: phoneInput.value.trim(),
          confirmed: confirmation.checked
        })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || 'Unable to save WhatsApp recovery number.');
      const user = directoryUsers.find((entry) => Number(entry.id) === userId);
      if (user) user.recovery_whatsapp = phoneInput.value.trim() || null;
      refreshAccountTags(form, user);
      status.textContent = result.message;
      confirmation.checked = false;
    } catch (error) {
      status.textContent = error.message;
      status.classList.add('error');
    } finally {
      submitButton.disabled = false;
    }
    return;
  }

  const emailInput = form.querySelector('input[type="email"]');
  const status = form.querySelector('[role="status"]');
  status.textContent = 'Saving…';
  status.classList.remove('error');
  submitButton.disabled = true;
  try {
    const response = await fetch(`/api/admin/users/${userId}/email`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailInput.value.trim() })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Unable to save recovery email.');
    const user = directoryUsers.find((entry) => Number(entry.id) === userId);
    if (user) user.email = emailInput.value.trim().toLowerCase();
    refreshAccountTags(form, user);
    status.textContent = result.message;
  } catch (error) {
    status.textContent = error.message;
    status.classList.add('error');
  } finally {
    submitButton.disabled = false;
  }
});

document.getElementById('close-revenue-dialog').addEventListener('click', () => revenueDialog.close());
document.getElementById('close-order-dialog').addEventListener('click', () => orderDialog.close());
document.getElementById('close-account-dialog').addEventListener('click', () => accountDialog.close());
document.getElementById('close-pending-orders-dialog').addEventListener('click', () => pendingOrdersDialog.close());
document.getElementById('close-total-orders-dialog').addEventListener('click', () => totalOrdersDialog.close());
accountDialog.addEventListener('click', (event) => {
  if (event.target === accountDialog) accountDialog.close();
});
accountDialog.addEventListener('close', () => {
  activeUserFilter = null;
  accountSearchQuery = '';
  userStatsContainer.querySelectorAll('[data-user-filter]').forEach((button) => {
    button.setAttribute('aria-expanded', 'false');
  });
});
orderDialog.addEventListener('click', (event) => {
  if (event.target === orderDialog) orderDialog.close();
});
pendingOrdersDialog.addEventListener('click', (event) => {
  if (event.target === pendingOrdersDialog) pendingOrdersDialog.close();
});
totalOrdersDialog.addEventListener('click', (event) => {
  if (event.target === totalOrdersDialog) totalOrdersDialog.close();
});
totalOrdersList.addEventListener('click', (event) => {
  const button = event.target.closest('[data-total-order-id]');
  if (!button) return;

  const selectedOrder = allOrders.find((order) => Number(order.id) === Number(button.dataset.totalOrderId));
  if (!selectedOrder) return;
  totalOrdersDialog.close();
  showOrderDetails(selectedOrder);
});
pendingOrdersList.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-pending-order-id]');
  if (!button) return;

  try {
    const response = await fetch('/api/orders');
    const orders = await response.json();
    if (!response.ok) throw new Error(orders.message || 'Unable to load order details.');
    const selectedOrder = orders.find((order) => Number(order.id) === Number(button.dataset.pendingOrderId));
    if (!selectedOrder) throw new Error('This order is no longer available.');
    pendingOrdersDialog.close();
    showOrderDetails(selectedOrder);
  } catch (error) {
    pendingOrdersStatus.textContent = error.message;
    pendingOrdersStatus.classList.add('error');
  }
});
orderDialogContent.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-next-order-status]');
  if (!button) return;

  button.disabled = true;
  orderDialogStatus.textContent = 'Updating order…';
  orderDialogStatus.classList.remove('error');
  try {
    const response = await fetch(`/api/orders/${button.dataset.orderId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: button.dataset.nextOrderStatus })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Unable to update order status.');

    const updatedOrder = result.order;
    // "Mark collected" and "Release to rider" finish the job here, so close the
    // dialog straight away; "Start preparing" keeps it open for the next step.
    const finished = ['Collected', 'Ready for Pickup'].includes(updatedOrder.status);
    if (finished) {
      if (orderDialog.open) orderDialog.close();
      activeOrderDetails = null;
      const done = updatedOrder.status === 'Collected'
        ? `Order #${Number(updatedOrder.id)} marked collected.`
        : `Order #${Number(updatedOrder.id)} released to the riders.`;
      loadOrders().then(() => {
        adminOrderResultsMessage.classList.remove('error');
        adminOrderResultsMessage.textContent = `${done} ${adminOrderResultsMessage.textContent}`;
      });
    } else if (activeOrderDetails && Number(activeOrderDetails.id) === Number(updatedOrder.id)) {
      activeOrderDetails.status = updatedOrder.status;
      showOrderDetails(activeOrderDetails, result.message);
    }
    const orderRow = ordersContainer.querySelector(`[data-order-id="${Number(updatedOrder.id)}"]`);
    const orderBadge = orderRow && orderRow.querySelector('.badge');
    if (orderBadge) orderBadge.textContent = updatedOrder.status;
    await loadSummary();
  } catch (error) {
    orderDialogStatus.textContent = error.message;
    orderDialogStatus.classList.add('error');
    button.disabled = false;
  }
});

cashierCreateForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const submitButton = cashierCreateForm.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  cashierCreateStatus.textContent = 'Creating account…';
  cashierCreateStatus.classList.remove('error');

  try {
    const response = await fetch('/api/admin/cashiers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: document.getElementById('cashier-role')?.value || 'cashier',
        fullName: document.getElementById('cashier-full-name').value.trim(),
        username: document.getElementById('cashier-username').value.trim(),
        password: document.getElementById('cashier-password').value
      })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Unable to create the account.');
    cashierCreateForm.reset();
    cashierCreateStatus.textContent = result.message;
    await loadSummary();
  } catch (error) {
    cashierCreateStatus.textContent = error.message;
    cashierCreateStatus.classList.add('error');
  } finally {
    submitButton.disabled = false;
  }
});

adminPasswordForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const submitButton = adminPasswordForm.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  adminPasswordStatus.textContent = 'Updating password…';
  adminPasswordStatus.classList.remove('error');

  try {
    const response = await fetch('/api/admin/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        currentPassword: document.getElementById('current-admin-password').value,
        newPassword: document.getElementById('new-admin-password').value
      })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Unable to update password');
    adminPasswordForm.reset();
    adminPasswordStatus.textContent = result.message;
  } catch (error) {
    adminPasswordStatus.textContent = error.message;
    adminPasswordStatus.classList.add('error');
  } finally {
    submitButton.disabled = false;
  }
});

function formatCurrency(value) {
  return `$${Number(value).toFixed(2)}`;
}

function formatCredit(cents) {
  return formatCurrency(Number(cents) / 100);
}

function formatStockQuantity(quantity) {
  return Number(quantity).toLocaleString(undefined, { maximumFractionDigits: 3 });
}

// --- Account directory: one card per account ---
let accountSearchQuery = '';

// Quick status tags on a client's card; refreshed after each save.
function accountTagsHtml(user) {
  const tag = (on, onText, offText) => `<span class="acct-tag${on ? ' is-on' : ''}">${on ? onText : offText}</span>`;
  return [
    tag(Boolean(user.email), 'Email set', 'No recovery email'),
    tag(Boolean(user.recovery_whatsapp), 'WhatsApp set', 'No WhatsApp'),
    tag(Boolean(user.monthly_account_enabled), 'Monthly billing approved', 'Pays per order')
  ].join('');
}

function refreshAccountTags(form, user) {
  const tags = form.closest('.acct-card')?.querySelector('.acct-tags');
  if (tags && user) tags.innerHTML = accountTagsHtml(user);
}

function renderAccountCard(user) {
  const isStudent = user.role === 'staff';
  const roleLabel = { admin: 'Admin', cashier: 'Cashier', rider: 'Rider' }[user.role] || 'Client';
  const roleClass = { admin: 'admin', cashier: 'cashier', rider: 'rider' }[user.role] || 'client';
  const id = Number(user.id);
  const initials = String(user.full_name || '?')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((name) => name.charAt(0))
    .join('')
    .toUpperCase();
  const balance = Number(user.wallet_balance_cents || 0) / 100;
  const searchText = [user.full_name, user.username, user.email].filter(Boolean).join(' ').toLowerCase();
  const monthly = Boolean(user.monthly_account_enabled);

  return `
    <article class="acct-card role-${roleClass}" data-search="${escapeHtml(searchText)}">
      <header class="acct-head">
        <span class="admin-user-avatar acct-avatar" aria-hidden="true">${escapeHtml(initials)}</span>
        <div class="acct-id">
          <strong>${escapeHtml(user.full_name)}</strong>
          <span>@${escapeHtml(user.username)}</span>
        </div>
        <span class="admin-user-role role-${roleClass}">${roleLabel}</span>
        ${isStudent ? `
          <div class="acct-balance">
            <small>Wallet</small>
            <strong>${formatCurrency(balance)}</strong>
          </div>
        ` : ''}
      </header>
      ${isStudent ? `
        <div class="acct-tags">${accountTagsHtml(user)}</div>
        <div class="acct-fields">
          <section class="acct-field">
            <h4>Recovery email</h4>
            <form class="admin-user-email-form acct-form" data-user-id="${id}">
              <label class="visually-hidden" for="recovery-email-${id}">Recovery email for ${escapeHtml(user.full_name)}</label>
              <input id="recovery-email-${id}" type="email" maxlength="255" autocomplete="email" value="${escapeHtml(user.email || '')}" placeholder="student@example.com" required />
              <button type="submit" class="admin-user-email-save">Save</button>
              <span role="status" aria-live="polite"></span>
            </form>
          </section>
          <section class="acct-field">
            <h4>WhatsApp recovery</h4>
            <form class="admin-user-whatsapp-form acct-form" data-user-id="${id}">
              <label class="visually-hidden" for="recovery-whatsapp-${id}">WhatsApp recovery number for ${escapeHtml(user.full_name)}</label>
              <input id="recovery-whatsapp-${id}" type="tel" maxlength="16" inputmode="tel" pattern="\\+[1-9][0-9]{7,14}" value="${escapeHtml(user.recovery_whatsapp || '')}" placeholder="+263771234567" />
              <button type="submit" class="admin-user-email-save">Save</button>
              <label class="admin-user-whatsapp-confirm">
                <input type="checkbox" />
                Confirmed with client
              </label>
              <span role="status" aria-live="polite"></span>
            </form>
          </section>
          <section class="acct-field">
            <h4>Monthly billing</h4>
            <form class="admin-user-monthly-form acct-form" data-user-id="${id}">
              <label class="visually-hidden" for="monthly-account-${id}">Monthly billing approval for ${escapeHtml(user.full_name)}</label>
              <select id="monthly-account-${id}" name="enabled">
                <option value="false" ${monthly ? '' : 'selected'}>Not approved</option>
                <option value="true" ${monthly ? 'selected' : ''}>Approved</option>
              </select>
              <button type="submit" class="admin-user-email-save">Save</button>
              <span role="status" aria-live="polite"></span>
            </form>
          </section>
        </div>
      ` : ''}
    </article>
  `;
}

function filterAccountCards() {
  const query = accountSearchQuery.trim().toLowerCase();
  const cards = Array.from(usersContainer.querySelectorAll('.acct-card'));
  let shown = 0;
  cards.forEach((card) => {
    const visible = !query || card.dataset.search.includes(query);
    card.hidden = !visible;
    if (visible) shown += 1;
  });
  const count = document.getElementById('account-count');
  if (count) count.textContent = query ? `${shown} of ${cards.length}` : `${cards.length} account${cards.length === 1 ? '' : 's'}`;
  const none = document.getElementById('account-nomatch');
  if (none) none.hidden = shown > 0;
}

usersContainer.addEventListener('input', (event) => {
  if (event.target.id !== 'account-search') return;
  accountSearchQuery = event.target.value;
  filterAccountCards();
});

function renderUserDirectory() {
  const buttons = Array.from(userStatsContainer.querySelectorAll('[data-user-filter]'));
  buttons.forEach((button) => {
    const expanded = button.dataset.userFilter === activeUserFilter;
    button.setAttribute('aria-expanded', String(expanded));
  });

  const selectedButton = buttons.find((button) => button.dataset.userFilter === activeUserFilter);
  if (!selectedButton) {
    return;
  }

  accountDialogTitle.textContent = selectedButton.dataset.userLabel;
  const selectedUsers = activeUserFilter === 'all'
    ? directoryUsers
    : directoryUsers.filter((user) => user.role === activeUserFilter);

  usersContainer.setAttribute('aria-label', `${selectedButton.dataset.userLabel} account details`);
  if (!selectedUsers.length) {
    usersContainer.innerHTML = '<div class="empty-state">No accounts in this category yet.</div>';
  } else {
    const rank = { staff: 0, cashier: 1, rider: 2, admin: 3 };
    const ordered = [...selectedUsers].sort((a, b) => (rank[a.role] ?? 0) - (rank[b.role] ?? 0)
      || String(a.full_name || '').localeCompare(String(b.full_name || '')));
    usersContainer.innerHTML = `
      <div class="acct-toolbar">
        <label class="acct-search">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
          <span class="visually-hidden">Search accounts</span>
          <input type="search" id="account-search" placeholder="Search by name, username or email" autocomplete="off" value="${escapeHtml(accountSearchQuery)}" />
        </label>
        <span class="acct-count" id="account-count"></span>
      </div>
      <div class="acct-list">
        ${ordered.map(renderAccountCard).join('')}
      </div>
      <p class="acct-nomatch" id="account-nomatch" hidden>No accounts match your search.</p>
    `;
    filterAccountCards();
  }
  if (!accountDialog.open) accountDialog.showModal();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character]);
}

function formatSaleDate(value) {
  const timestamp = typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? 'Date unavailable' : date.toLocaleString();
}

async function showRevenueDetails() {
  revenueDialogStatus.textContent = 'Loading purchases…';
  revenueDialogStatus.classList.remove('error');
  revenueSalesBody.innerHTML = '';
  revenueSalesTotal.textContent = '$0.00';
  revenueDialog.showModal();

  try {
    const response = await fetch('/api/admin/revenue');
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || 'Unable to load purchases');

    if (!data.sales.length) {
      revenueDialogStatus.textContent = 'No orders have been collected today.';
      return;
    }

    revenueDialogStatus.textContent = '';
    revenueSalesBody.innerHTML = data.sales.map((sale) => `
      <tr>
        <td>#${Number(sale.order_id)}</td>
        <td>${escapeHtml(formatSaleDate(sale.collected_at))}</td>
        <td>${escapeHtml(sale.customer_name)}</td>
        <td>${escapeHtml(sale.item_name)}</td>
        <td>${Number(sale.quantity)}</td>
        <td>${formatCurrency(sale.unit_price)}</td>
        <td>${formatCurrency(sale.line_total)}</td>
      </tr>
    `).join('');
    const totalRevenue = data.sales.reduce((total, sale) => total + Number(sale.line_total), 0);
    revenueSalesTotal.textContent = formatCurrency(totalRevenue);
  } catch (error) {
    console.error('Error loading revenue details:', error);
    revenueDialogStatus.textContent = error.message;
    revenueDialogStatus.classList.add('error');
  }
}

async function loadMenuSchedule() {
  try {
    const response = await fetch('/api/admin/menu-schedule');
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || 'Unable to load weekly schedule');

    scheduleHead.innerHTML = `
      <tr>
        <th scope="col">Meal</th>
        ${data.weekdays.map((day, dayOfWeek) => `
          <th scope="col">
            <button type="button" class="schedule-day-toggle" data-toggle-day="${dayOfWeek}"
              title="Tick or untick ${escapeHtml(day)} for every meal shown">
              <span>${escapeHtml(day.slice(0, 3))}</span>
              <small class="schedule-day-count" data-day-count="${dayOfWeek}">0</small>
            </button>
          </th>
        `).join('')}
        <th scope="col">Plates available</th>
      </tr>
    `;

    if (!data.menuItems.length) {
      scheduleBody.innerHTML = '<tr><td colspan="9">No menu items are available to schedule.</td></tr>';
      scheduleSearchEmpty.hidden = true;
      saveScheduleButton.disabled = true;
      saveMenuStockButton.disabled = true;
      return;
    }

    const assignedMeals = new Set(data.schedule.map((entry) => `${entry.dayOfWeek}:${entry.menuItemId}`));
    scheduleBody.innerHTML = data.menuItems.map((item) => `
      <tr data-menu-item-row>
        <th scope="row">
          <span class="schedule-meal-name">${escapeHtml(item.name)}</span>
          <span class="schedule-meal-price">${formatCurrency(item.price)}</span>
        </th>
        ${data.weekdays.map((day, dayOfWeek) => {
          const checked = assignedMeals.has(`${dayOfWeek}:${item.id}`) ? ' checked' : '';
          return `
            <td class="schedule-cell">
              <label class="schedule-checkbox" aria-label="${escapeHtml(item.name)} served on ${escapeHtml(day)}">
                <input type="checkbox" data-menu-item-id="${Number(item.id)}" data-day-of-week="${dayOfWeek}"${checked}>
                <span class="visually-hidden">${escapeHtml(day)}</span>
              </label>
            </td>
          `;
        }).join('')}
        <td>
          <label class="visually-hidden" for="menu-stock-${Number(item.id)}">Plates available for ${escapeHtml(item.name)}</label>
          <input class="menu-stock-input" id="menu-stock-${Number(item.id)}" type="number" min="0" max="1000000" step="1" value="${Number(item.stock_quantity)}" data-menu-stock-id="${Number(item.id)}" required>
        </td>
      </tr>
    `).join('');
    filterMenuSchedule();
    updateScheduleDayCounts();
    setScheduleDirty(false);
    setMenuStockDirty(false);
    saveScheduleButton.disabled = false;
    saveMenuStockButton.disabled = false;
  } catch (error) {
    console.error('Error loading weekly menu schedule:', error);
    scheduleStatus.textContent = error.message;
    scheduleStatus.classList.add('error');
  }
}

function filterMenuSchedule() {
  const query = scheduleSearchInput.value.trim().toLocaleLowerCase();
  const rows = Array.from(scheduleBody.querySelectorAll('[data-menu-item-row]'));
  let visibleRows = 0;

  for (const row of rows) {
    const mealName = row.querySelector('.schedule-meal-name').textContent.toLocaleLowerCase();
    row.hidden = !mealName.includes(query);
    if (!row.hidden) visibleRows += 1;
  }

  scheduleSearchEmpty.hidden = !query || visibleRows > 0;
}

scheduleSearchInput.addEventListener('input', filterMenuSchedule);

// --- Weekly schedule: live day counts, day toggles and unsaved-change hints ---
function updateScheduleDayCounts() {
  scheduleHead.querySelectorAll('[data-day-count]').forEach((badge) => {
    const day = badge.dataset.dayCount;
    badge.textContent = String(scheduleBody.querySelectorAll(`input[data-day-of-week="${day}"]:checked`).length);
  });
}

function setScheduleDirty(isDirty) {
  saveScheduleButton.classList.toggle('has-changes', isDirty);
  if (isDirty) {
    scheduleStatus.textContent = 'You have unsaved schedule changes. Click “Save Weekly Schedule” to keep them.';
    scheduleStatus.classList.remove('error');
    scheduleStatus.classList.add('is-pending');
  } else {
    scheduleStatus.classList.remove('is-pending');
  }
}

function setMenuStockDirty(isDirty) {
  saveMenuStockButton.classList.toggle('has-changes', isDirty);
  if (isDirty) {
    menuPlateStatus.textContent = 'You have unsaved plate counts. Click “Save Plate Counts” to keep them.';
    menuPlateStatus.classList.remove('error');
    menuPlateStatus.classList.add('is-pending');
  } else {
    menuPlateStatus.classList.remove('is-pending');
  }
}

scheduleBody.addEventListener('change', (event) => {
  if (event.target.matches('input[type="checkbox"]')) {
    updateScheduleDayCounts();
    setScheduleDirty(true);
  }
});

scheduleBody.addEventListener('input', (event) => {
  if (event.target.matches('[data-menu-stock-id]')) setMenuStockDirty(true);
});

scheduleHead.addEventListener('click', (event) => {
  const toggle = event.target.closest('[data-toggle-day]');
  if (!toggle) return;
  const boxes = Array.from(scheduleBody.querySelectorAll(`input[data-day-of-week="${toggle.dataset.toggleDay}"]`))
    .filter((box) => !box.closest('tr').hidden);
  if (!boxes.length) return;
  const tickAll = boxes.some((box) => !box.checked);
  boxes.forEach((box) => { box.checked = tickAll; });
  updateScheduleDayCounts();
  setScheduleDirty(true);
});

async function saveMenuSchedule() {
  const schedule = Array.from(scheduleBody.querySelectorAll('input[type="checkbox"]:checked'))
    .map((checkbox) => ({
      dayOfWeek: Number(checkbox.dataset.dayOfWeek),
      menuItemId: Number(checkbox.dataset.menuItemId)
    }));

  saveScheduleButton.disabled = true;
  scheduleStatus.textContent = 'Saving schedule…';
  scheduleStatus.classList.remove('error');

  try {
    const response = await fetch('/api/admin/menu-schedule', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schedule })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Unable to save weekly schedule');
    setScheduleDirty(false);
    scheduleStatus.textContent = result.message;
  } catch (error) {
    scheduleStatus.textContent = error.message;
    scheduleStatus.classList.add('error');
  } finally {
    saveScheduleButton.disabled = false;
  }
}

async function saveMenuStock() {
  const inputs = Array.from(scheduleBody.querySelectorAll('[data-menu-stock-id]'));
  if (inputs.some((input) => !input.reportValidity())) return;

  const stockQuantities = inputs.map((input) => ({
    menuItemId: Number(input.dataset.menuStockId),
    quantity: Number(input.value)
  }));

  saveMenuStockButton.disabled = true;
  menuPlateStatus.textContent = 'Saving plate counts…';
  menuPlateStatus.classList.remove('error');
  try {
    const response = await fetch('/api/admin/menu-stock', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stockQuantities })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Unable to save plate counts.');
    setMenuStockDirty(false);
    menuPlateStatus.textContent = result.message;
  } catch (error) {
    menuPlateStatus.textContent = error.message;
    menuPlateStatus.classList.add('error');
  } finally {
    saveMenuStockButton.disabled = false;
  }
}

// --- Wallet balances: totals, search, sort, history that survives refreshes ---
const walletStats = document.getElementById('wallet-stats');
const walletSearch = document.getElementById('wallet-search');
const walletSort = document.getElementById('wallet-sort');
const openWalletHistories = new Set();
let walletAccounts = [];
let walletSignature = '';

const WALLET_TYPES = {
  deposit: { label: 'Deposit', tone: 'deposit', icon: '<path d="M12 5v14M5 12h14"/>' },
  purchase: { label: 'Purchase', tone: 'purchase', icon: '<path d="M5 8h14l-1 12H6L5 8z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>' },
  refund: { label: 'Refund', tone: 'refund', icon: '<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/>' }
};

function walletType(type) {
  return WALLET_TYPES[type] || { label: String(type || 'Adjustment'), tone: 'other', icon: '<circle cx="12" cy="12" r="3"/>' };
}

function renderWalletAccounts() {
  if (!walletAccounts.length) {
    walletStats.innerHTML = '';
    transactionsContainer.innerHTML = '<div class="empty-state">No student accounts yet.</div>';
    return;
  }

  const totalCents = walletAccounts.reduce((sum, account) => sum + Number(account.balance_cents || 0), 0);
  const withCredit = walletAccounts.filter((account) => Number(account.balance_cents) > 0).length;
  walletStats.innerHTML = `
    <div class="wallet-stat wallet-stat--main"><span>Total credit held</span><strong>${formatCredit(totalCents)}</strong></div>
    <div class="wallet-stat"><span>Students with credit</span><strong>${withCredit}</strong></div>
    <div class="wallet-stat"><span>Student accounts</span><strong>${walletAccounts.length}</strong></div>
  `;

  const query = walletSearch.value.trim().toLowerCase();
  const lastActivity = (account) => new Date(account.transactions[0]?.created_at || 0).getTime();
  const sorters = {
    balance: (a, b) => Number(b.balance_cents) - Number(a.balance_cents) || a.student_name.localeCompare(b.student_name),
    activity: (a, b) => lastActivity(b) - lastActivity(a) || a.student_name.localeCompare(b.student_name),
    name: (a, b) => a.student_name.localeCompare(b.student_name)
  };
  const visible = walletAccounts
    .filter((account) => !query
      || account.student_name.toLowerCase().includes(query)
      || account.student_username.toLowerCase().includes(query))
    .sort(sorters[walletSort.value] || sorters.balance);

  if (!visible.length) {
    transactionsContainer.innerHTML = `<div class="empty-state">No student accounts match “${escapeHtml(walletSearch.value.trim())}”.</div>`;
    return;
  }

  transactionsContainer.innerHTML = visible.map((account) => {
    const username = String(account.student_username);
    const balance = Number(account.balance_cents) || 0;
    const latest = account.transactions[0];
    const isOpen = openWalletHistories.has(username);
    const historyId = `wallet-history-${username.replace(/[^a-z0-9_-]/gi, '_')}`;
    return `
      <article class="wallet-row${balance <= 0 ? ' is-zero' : ''}">
        <div class="wallet-row-main">
          <span class="credit-avatar" aria-hidden="true">${escapeHtml(getInitials(account.student_name))}</span>
          <div class="wallet-row-who">
            <strong>${escapeHtml(account.student_name)}</strong>
            <span class="credit-username">@${escapeHtml(username)}</span>
          </div>
          <div class="wallet-row-last">
            ${latest ? `
              <span class="wallet-dot" data-tone="${walletType(latest.type).tone}" aria-hidden="true"></span>
              ${escapeHtml(walletType(latest.type).label)} · <time datetime="${escapeHtml(latest.created_at)}" title="${escapeHtml(new Date(latest.created_at).toLocaleString())}">${escapeHtml(formatRelativeTime(latest.created_at))}</time>
            ` : '<span class="wallet-none">No transactions yet</span>'}
          </div>
          <div class="wallet-row-balance">
            <small>Balance</small>
            <strong>${formatCredit(balance)}</strong>
          </div>
          ${account.transactions.length ? `
            <button type="button" class="wallet-history-toggle" data-wallet-toggle="${escapeHtml(username)}"
              aria-expanded="${isOpen}" aria-controls="${historyId}">
              History <span>${account.transactions.length}</span>
            </button>
          ` : '<span class="wallet-history-toggle is-placeholder" aria-hidden="true"></span>'}
        </div>
        ${account.transactions.length ? `
          <ol class="wallet-history" id="${historyId}" ${isOpen ? '' : 'hidden'}>
            ${account.transactions.map((entry) => {
              const type = walletType(entry.type);
              const amount = Number(entry.amount_cents) || 0;
              return `
                <li class="wallet-entry">
                  <span class="wallet-entry-icon" data-tone="${type.tone}" aria-hidden="true">
                    <svg class="icon" viewBox="0 0 24 24">${type.icon}</svg>
                  </span>
                  <div class="wallet-entry-text">
                    <strong>${escapeHtml(type.label)}</strong>
                    <span>${escapeHtml(entry.recorded_by || 'System')} · <time datetime="${escapeHtml(entry.created_at)}" title="${escapeHtml(new Date(entry.created_at).toLocaleString())}">${escapeHtml(formatRelativeTime(entry.created_at))}</time></span>
                  </div>
                  <strong class="wallet-entry-amount ${amount < 0 ? 'is-minus' : 'is-plus'}">${amount > 0 ? '+' : amount < 0 ? '−' : ''}${formatCredit(Math.abs(amount))}</strong>
                </li>
              `;
            }).join('')}
          </ol>
        ` : ''}
      </article>
    `;
  }).join('');
}

async function loadTransactions() {
  try {
    const response = await fetch('/api/cashier/transactions');
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Unable to load credit activity.');
    const accounts = Array.isArray(result.accounts) ? result.accounts : [];
    // Only rebuild when balances or transactions changed (keeps open histories and focus).
    const signature = JSON.stringify(accounts.map((account) => [
      account.student_username, account.balance_cents, account.transactions.map((entry) => entry.id)
    ]));
    if (signature !== walletSignature) {
      walletSignature = signature;
      walletAccounts = accounts;
      renderWalletAccounts();
    }
  } catch (error) {
    if (!walletAccounts.length) {
      transactionsContainer.innerHTML = `<div class="empty-state">${escapeHtml(error.message)}</div>`;
    }
  }
}

walletSearch.addEventListener('input', renderWalletAccounts);
walletSort.addEventListener('change', renderWalletAccounts);

transactionsContainer.addEventListener('click', (event) => {
  const toggle = event.target.closest('[data-wallet-toggle]');
  if (!toggle) return;
  const username = toggle.dataset.walletToggle;
  const history = document.getElementById(toggle.getAttribute('aria-controls'));
  const open = toggle.getAttribute('aria-expanded') !== 'true';
  toggle.setAttribute('aria-expanded', String(open));
  if (history) history.hidden = !open;
  if (open) openWalletHistories.add(username);
  else openWalletHistories.delete(username);
});

const stockOnHand = document.getElementById('stock-onhand');
const stockCount = document.getElementById('stock-count');
const stockUnitSuffix = document.getElementById('stock-unit-suffix');
let inventoryLoadedOnce = false;

function setStockStatus(message, tone = 'info') {
  stockStatus.textContent = message;
  stockStatus.classList.toggle('error', tone === 'error');
  stockStatus.classList.toggle('is-success', tone === 'success');
}

function formatLedgerDate(value) {
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return escapeHtml(value);
  return `<span class="ledger-day">${date.toLocaleDateString(undefined, { weekday: 'short' })}</span>
    ${date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`;
}

function formatLedgerChange(quantity, unit, sign) {
  const amount = Number(quantity);
  if (!amount) return '<span class="ledger-zero">—</span>';
  return `<span class="ledger-change ${sign === '-' ? 'is-used' : 'is-added'}">${sign === '-' ? '−' : '+'}${formatStockQuantity(amount)} ${escapeHtml(unit)}</span>`;
}

let inventoryItems = [];
const stockSearch = document.getElementById('stock-item-search');
const stockOptionsList = document.getElementById('stock-item-options');
const stockSearchClear = document.getElementById('stock-item-clear');
const stockFilterNote = document.getElementById('stock-filter-note');
let stockActiveIndex = -1;
let stockMatches = [];

function syncStockSelection() {
  const selectedOption = stockItemSelect.selectedOptions[0];
  const unit = selectedOption?.dataset.unit || 'kg';
  stockUnit.textContent = unit;
  stockUnitSuffix.textContent = unit;
  stockOnHand.querySelectorAll('.stock-item').forEach((card) => {
    card.setAttribute('aria-pressed', String(card.dataset.stockId === stockItemSelect.value));
  });
  // Show the chosen item's name in the search box (unless the admin is typing).
  const selectedItem = inventoryItems.find((item) => String(item.id) === stockItemSelect.value);
  if (selectedItem && document.activeElement !== stockSearch) stockSearch.value = selectedItem.name;
  stockSearchClear.hidden = !stockSearch.value;
  filterStockCards();
  syncReorderForm(selectedItem);
}

// --- Admin: the low-stock warning level for the chosen item ---
const reorderForm = document.getElementById('reorder-form');
const reorderInput = document.getElementById('reorder-level');
const reorderStatus = document.getElementById('reorder-status');
let reorderItemId = '';
function syncReorderForm(item) {
  if (!reorderForm) return;
  reorderForm.hidden = !item;
  if (!item) { reorderItemId = ''; return; }
  document.getElementById('reorder-item-name').textContent = item.name;
  document.getElementById('reorder-unit').textContent = item.unit;
  // Keep what the admin is typing when the list refreshes.
  if (String(item.id) !== reorderItemId || document.activeElement !== reorderInput) {
    if (String(item.id) !== reorderItemId) reorderStatus.textContent = '';
    reorderInput.value = formatStockQuantity(stockLevelOf(item)).replace(/,/g, '');
  }
  reorderItemId = String(item.id);
}
if (reorderForm) {
  reorderForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const item = inventoryItems.find((entry) => String(entry.id) === reorderItemId);
    if (!item) return;
    const button = reorderForm.querySelector('button[type="submit"]');
    button.disabled = true;
    reorderStatus.className = 'schedule-status credit-status';
    reorderStatus.textContent = 'Saving…';
    try {
      const response = await fetch(`/api/admin/inventory/${Number(item.id)}/reorder-level`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reorderLevel: Number(reorderInput.value) })
      });
      const result = await readStockApiResponse(response);
      if (!response.ok) throw new Error(result.message || 'Unable to save the warning.');
      item.reorder_level = result.reorder_level;
      reorderStatus.className = 'schedule-status credit-status is-success';
      reorderStatus.textContent = Number(result.reorder_level) > 0
        ? `Saved. ${item.name} will show "Running low" at ${formatStockQuantity(result.reorder_level)} ${item.unit} or less.`
        : `Saved. No low-stock warning for ${item.name}.`;
      reorderInput.blur();
      await loadInventory();
    } catch (error) {
      reorderStatus.className = 'schedule-status credit-status error';
      reorderStatus.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}

// --- Stock item search (combobox) ---
function getStockMatches(query) {
  const q = query.trim().toLowerCase();
  if (!q) return inventoryItems.slice();
  return inventoryItems
    .map((item) => {
      const name = String(item.name).toLowerCase();
      const index = name.indexOf(q);
      const wordStart = name.split(/[\s-]+/).some((word) => word.startsWith(q));
      return { item, rank: index === 0 ? 0 : wordStart ? 1 : index > 0 ? 2 : -1 };
    })
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || String(a.item.name).localeCompare(String(b.item.name)))
    .map((entry) => entry.item);
}

function highlightMatch(name, query) {
  const q = query.trim();
  const index = q ? name.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (index < 0) return escapeHtml(name);
  return `${escapeHtml(name.slice(0, index))}<mark>${escapeHtml(name.slice(index, index + q.length))}</mark>${escapeHtml(name.slice(index + q.length))}`;
}

function setStockActive(index) {
  stockActiveIndex = index;
  const options = stockOptionsList.querySelectorAll('[role="option"]');
  options.forEach((option, i) => option.setAttribute('aria-selected', String(i === index)));
  const active = options[index];
  if (active) {
    stockSearch.setAttribute('aria-activedescendant', active.id);
    active.scrollIntoView({ block: 'nearest' });
  } else {
    stockSearch.removeAttribute('aria-activedescendant');
  }
}

function openStockOptions() {
  const query = stockSearch.value;
  stockMatches = getStockMatches(query);
  stockOptionsList.innerHTML = stockMatches.length
    ? stockMatches.map((item, index) => {
        const quantity = Number(item.current_quantity) || 0;
        return `
          <li role="option" id="stock-option-${Number(item.id)}" data-stock-id="${Number(item.id)}" aria-selected="false"
            class="${quantity <= 0 ? 'is-empty' : ''}">
            <span class="combo-name">${highlightMatch(String(item.name), query)}</span>
            <span class="combo-qty">${formatStockQuantity(quantity)} ${escapeHtml(item.unit)}</span>
          </li>
        `;
      }).join('')
    : `<li class="combo-empty" role="presentation">No stock items match “${escapeHtml(query.trim())}”.</li>`;
  stockOptionsList.hidden = false;
  stockSearch.setAttribute('aria-expanded', 'true');
  setStockActive(stockMatches.length ? 0 : -1);
}

function closeStockOptions() {
  stockOptionsList.hidden = true;
  stockSearch.setAttribute('aria-expanded', 'false');
  setStockActive(-1);
}

function chooseStockItem(id) {
  stockItemSelect.value = String(id);
  const item = inventoryItems.find((entry) => String(entry.id) === String(id));
  if (item) stockSearch.value = item.name;
  closeStockOptions();
  syncStockSelection();
  stockQuantity.focus();
}

function filterStockCards() {
  // The item search sits on the Stock ledger page now, so Stock control
  // always shows every card.
  const query = '';
  const ids = new Set(getStockMatches(query).map((item) => String(item.id)));
  let shown = 0;
  stockOnHand.querySelectorAll('.stock-item').forEach((card) => {
    const visible = !query || ids.has(card.dataset.stockId);
    card.hidden = !visible;
    if (visible) shown += 1;
  });
  let empty = stockOnHand.querySelector('.stock-onhand-nomatch');
  if (query && shown === 0 && inventoryItems.length) {
    if (!empty) {
      empty = document.createElement('div');
      empty.className = 'stock-onhand-empty stock-onhand-nomatch';
      stockOnHand.appendChild(empty);
    }
    empty.textContent = `No stock items match “${query}”.`;
  } else if (empty) {
    empty.remove();
  }
  stockFilterNote.hidden = !query;
  stockFilterNote.textContent = query ? `· showing ${shown} of ${inventoryItems.length}` : '';
}

stockSearch.addEventListener('input', () => {
  // Typing starts a new search, so forget the previous choice until one is picked.
  stockItemSelect.value = '';
  syncStockSelection();
  openStockOptions();
});

stockSearch.addEventListener('focus', () => {
  if (!stockItemSelect.value) openStockOptions();
});

stockSearch.addEventListener('keydown', (event) => {
  const isOpen = !stockOptionsList.hidden;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    if (!isOpen) openStockOptions();
    else if (stockMatches.length) setStockActive((stockActiveIndex + 1) % stockMatches.length);
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    if (isOpen && stockMatches.length) setStockActive((stockActiveIndex - 1 + stockMatches.length) % stockMatches.length);
  } else if (event.key === 'Enter') {
    if (isOpen && stockMatches[stockActiveIndex]) {
      event.preventDefault();
      chooseStockItem(stockMatches[stockActiveIndex].id);
    }
  } else if (event.key === 'Escape') {
    if (isOpen) {
      event.preventDefault();
      closeStockOptions();
    }
  }
});

stockSearch.addEventListener('blur', () => {
  // Let a click on an option land first, then tidy up.
  setTimeout(() => {
    if (stockOptionsList.contains(document.activeElement)) return;
    closeStockOptions();
    if (!stockItemSelect.value && stockSearch.value.trim()) {
      const exact = inventoryItems.find((item) => item.name.toLowerCase() === stockSearch.value.trim().toLowerCase());
      if (exact) {
        stockItemSelect.value = String(exact.id);
        syncStockSelection();
      }
    }
  }, 150);
});

// mousedown (not click) so the input keeps focus and blur does not close the list first.
stockOptionsList.addEventListener('mousedown', (event) => {
  const option = event.target.closest('[role="option"]');
  if (!option) return;
  event.preventDefault();
  chooseStockItem(option.dataset.stockId);
});

stockSearchClear.addEventListener('click', () => {
  stockSearch.value = '';
  stockItemSelect.value = '';
  syncStockSelection();
  stockSearch.focus();
});

// Block submitting without a chosen item (the real list is hidden, so the browser cannot flag it).
document.addEventListener('submit', (event) => {
  if (event.target !== stockReceiptForm || stockItemSelect.value) return;
  event.preventDefault();
  event.stopPropagation();
  setStockStatus(stockSearch.value.trim()
    ? `Choose a stock item from the list: nothing matches “${stockSearch.value.trim()}” exactly.`
    : 'Choose a stock item first. Start typing its name, for example “water”.', 'error');
  stockSearch.focus();
}, true);

stockReceiptForm.addEventListener('reset', () => {
  setTimeout(() => {
    stockSearchClear.hidden = true;
    filterStockCards();
  });
});

// --- Low-stock warnings ---
// An item is "low" at or below its warning level, and "out" at zero.
const stockAlert = document.getElementById('stock-alert');
function stockLevelOf(item) {
  const level = Number(item.reorder_level);
  return Number.isFinite(level) && level > 0 ? level : 0;
}
function stockStateOf(item) {
  const quantity = Number(item.current_quantity) || 0;
  if (quantity <= 0) return 'out';
  const level = stockLevelOf(item);
  return level > 0 && quantity <= level ? 'low' : 'ok';
}
function renderStockAlert(items) {
  if (!stockAlert) return;
  const out = items.filter((item) => stockStateOf(item) === 'out');
  const low = items.filter((item) => stockStateOf(item) === 'low')
    .sort((a, b) => (Number(a.current_quantity) / stockLevelOf(a)) - (Number(b.current_quantity) / stockLevelOf(b)));
  if (!out.length && !low.length) {
    stockAlert.hidden = true;
    stockAlert.innerHTML = '';
    return;
  }
  const chip = (item, state) => `<button type="button" class="stock-alert-chip is-${state}" data-stock-id="${Number(item.id)}">${escapeHtml(item.name)} <b>${formatStockQuantity(Number(item.current_quantity) || 0)} ${escapeHtml(item.unit)}</b></button>`;
  const parts = [];
  if (low.length) parts.push(`<span class="stock-alert-label is-low">Running low (${low.length})</span>${low.map((item) => chip(item, 'low')).join('')}`);
  if (out.length) parts.push(`<span class="stock-alert-label is-out">Out of stock (${out.length})</span>${out.map((item) => chip(item, 'out')).join('')}`);
  stockAlert.innerHTML = `
    <div class="stock-alert-head">
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z"/></svg>
      <strong>Restock soon</strong>
      <span>Tap an item to record stock added.</span>
    </div>
    ${parts.map((part) => `<div class="stock-alert-row">${part}</div>`).join('')}`;
  stockAlert.hidden = false;
}
if (stockAlert) {
  stockAlert.addEventListener('click', (event) => {
    const chip = event.target.closest('.stock-alert-chip');
    if (!chip) return;
    openStockEntry(chip.dataset.stockId);
  });
}

async function loadInventory() {
  if (!inventoryLoadedOnce) setStockStatus('Loading stock inventory…');
  try {
    const response = await fetch('/api/cashier/inventory');
    const result = await readStockApiResponse(response);
    if (!response.ok) throw new Error(result.message || 'Unable to load stock inventory.');

    inventoryItems = result.items;
    // Keep the admin's current choice when the list refreshes every few seconds.
    const previousSelection = stockItemSelect.value;
    stockItemSelect.innerHTML = result.items.length
      ? `<option value="">Choose a stock item</option>${result.items.map((item) => `
          <option value="${Number(item.id)}" data-unit="${escapeHtml(item.unit)}">${escapeHtml(item.name)} (${escapeHtml(item.unit)})</option>
        `).join('')}`
      : '<option value="">No stock items available</option>';
    if (previousSelection && result.items.some((item) => String(item.id) === previousSelection)) {
      stockItemSelect.value = previousSelection;
    }
    stockItemSelect.disabled = !result.items.length;
    stockSearch.disabled = !result.items.length;
    stockSearch.placeholder = result.items.length ? 'Type to search, e.g. water' : 'No stock items available';

    stockCount.hidden = !result.items.length;
    stockCount.textContent = `${result.items.length} item${result.items.length === 1 ? '' : 's'} tracked`;
    stockOnHand.innerHTML = result.items.length
      ? result.items.map((item) => {
          const quantity = Number(item.current_quantity) || 0;
          const level = stockLevelOf(item);
          const state = stockStateOf(item);
          const stateText = state === 'out' ? 'Out of stock' : state === 'low' ? 'Running low' : 'In stock';
          return `
            <button type="button" class="stock-item${state === 'out' ? ' is-empty' : state === 'low' ? ' is-low' : ''}" data-stock-id="${Number(item.id)}" aria-pressed="false"
              aria-label="${escapeHtml(item.name)}: ${formatStockQuantity(quantity)} ${escapeHtml(item.unit)} on hand, ${stateText.toLowerCase()}. Select to record a movement.">
              <span class="stock-item-name">${escapeHtml(item.name)}</span>
              <span class="stock-item-qty"><strong>${formatStockQuantity(quantity)}</strong> ${escapeHtml(item.unit)}</span>
              <span class="stock-item-foot">
                <span class="stock-item-state">${stateText}</span>
                ${level > 0 ? `<span class="stock-item-level" title="Warning level">warn at ${formatStockQuantity(level)}</span>` : ''}
              </span>
            </button>
          `;
        }).join('')
      : '<div class="stock-onhand-empty">No stock items have been set up yet.</div>';
    renderStockAlert(result.items);

    stockLedgerBody.innerHTML = result.ledger.length
      ? result.ledger.map((entry) => `
          <tr>
            <td class="ledger-date">${formatLedgerDate(entry.date)}</td>
            <th scope="row">${escapeHtml(entry.item_name)}</th>
            <td>${formatStockQuantity(entry.opening)} ${escapeHtml(entry.unit)}</td>
            <td>${formatLedgerChange(entry.used, entry.unit, '-')}</td>
            <td>${formatLedgerChange(entry.added, entry.unit, '+')}</td>
            <td class="ledger-closing">${formatStockQuantity(entry.closing)} ${escapeHtml(entry.unit)}</td>
            <td class="ledger-by">${(entry.recorded_by || []).length
              ? entry.recorded_by.map((name) => `<span class="ledger-by-name${name === 'Admin' ? ' is-admin' : ''}">${escapeHtml(name)}</span>`).join('')
              : '<span class="ledger-zero">—</span>'}</td>
          </tr>
        `).join('')
      : '<tr><td colspan="7" class="ledger-empty">No stock activity has been recorded yet.</td></tr>';
    syncStockSelection();
    if (!inventoryLoadedOnce) setStockStatus('');
    inventoryLoadedOnce = true;
  } catch (error) {
    setStockStatus(error.message, 'error');
    if (!inventoryLoadedOnce) {
      stockLedgerBody.innerHTML = '<tr><td colspan="7" class="ledger-empty">Unable to load the stock ledger.</td></tr>';
      stockOnHand.innerHTML = '<div class="stock-onhand-empty">Unable to load stock levels.</div>';
    }
  }
}

stockItemSelect.addEventListener('change', syncStockSelection);

// Tapping an item in Stock control opens the Stock ledger page with that
// item chosen, ready to record stock added or used.
function openStockEntry(itemId) {
  stockItemSelect.value = String(itemId);
  syncStockSelection();
  if (location.hash !== '#ledger') location.hash = 'ledger';
  setTimeout(() => {
    stockQuantity.focus({ preventScroll: true });
    stockQuantity.closest('.stock-entry')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, 80);
}

stockOnHand.addEventListener('click', (event) => {
  const card = event.target.closest('.stock-item');
  if (!card) return;
  openStockEntry(card.dataset.stockId);
});

stockReceiptForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const action = event.submitter?.value || 'received';
  if (!['received', 'used'].includes(action)) return;
  const isRemoval = action === 'used';
  const buttons = stockReceiptForm.querySelectorAll('button[type="submit"]');
  buttons.forEach((button) => { button.disabled = true; });
  setStockStatus(isRemoval ? 'Removing used stock…' : 'Recording received stock…');
  try {
    const response = await fetch(isRemoval ? '/api/cashier/stock-usage' : '/api/cashier/stock-receipts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inventoryItemId: stockItemSelect.value,
        quantity: stockQuantity.value
      })
    });
    const result = await readStockApiResponse(response);
    if (!response.ok) throw new Error(result.message || (isRemoval ? 'Unable to remove stock.' : 'Unable to record received stock.'));
    stockReceiptForm.reset();
    await loadInventory();
    setStockStatus(result.message, 'success');
  } catch (error) {
    setStockStatus(error.message, 'error');
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
});

// --- Student credit: search, select, deposit ---
const depositPreview = document.getElementById('deposit-preview');
const depositPreviewValue = document.getElementById('deposit-preview-value');

function setCashierStatus(message, tone = 'info') {
  cashierStatus.textContent = message;
  cashierStatus.classList.toggle('error', tone === 'error');
  cashierStatus.classList.toggle('is-success', tone === 'success');
  cashierStatus.classList.toggle('is-info', tone === 'info');
}

function getInitials(name) {
  return String(name || '?').trim().split(/\s+/).filter(Boolean).slice(0, 2)
    .map((part) => part[0].toUpperCase()).join('') || '?';
}

function updateDepositPreview() {
  const amount = Number(depositAmount.value);
  const valid = selectedStudent && Number.isFinite(amount) && amount > 0;
  depositPreview.hidden = !valid;
  if (valid) {
    depositPreviewValue.textContent = formatCredit(selectedStudent.balanceCents + Math.round(amount * 100));
  }
  depositForm.querySelectorAll('[data-quick-amount]').forEach((button) => {
    button.setAttribute('aria-pressed', String(Number(button.dataset.quickAmount) === amount));
  });
}

function clearStudentSelection() {
  selectedStudent = null;
  depositForm.hidden = true;
  depositForm.reset();
  updateDepositPreview();
  searchResults.querySelectorAll('.student-result').forEach((button) => button.setAttribute('aria-pressed', 'false'));
}

searchForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearStudentSelection();
  setCashierStatus('Searching student accounts…');
  searchResults.innerHTML = '';

  try {
    const response = await fetch(`/api/cashier/students?search=${encodeURIComponent(searchInput.value.trim())}`);
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Unable to search student accounts.');
    const count = result.students.length;
    setCashierStatus(count
      ? `${count} account${count === 1 ? '' : 's'} found. Select the correct student. Check the username carefully.`
      : 'No matching student accounts. Try part of the name or the username.', count ? 'info' : 'error');
    searchResults.innerHTML = result.students.map((student) => `
      <button type="button" class="student-result" aria-pressed="false" data-username="${escapeHtml(student.username)}" data-name="${escapeHtml(student.fullName)}" data-balance="${Number(student.balanceCents)}">
        <span class="credit-avatar" aria-hidden="true">${escapeHtml(getInitials(student.fullName))}</span>
        <span class="student-result-who">
          <strong>${escapeHtml(student.fullName)}</strong>
          <span class="credit-username">@${escapeHtml(student.username)}</span>
        </span>
        <span class="student-result-balance">
          <small>Balance</small>
          <strong data-balance-label>${formatCredit(student.balanceCents)}</strong>
        </span>
        <span class="student-result-pick" aria-hidden="true"></span>
      </button>
    `).join('');
  } catch (error) {
    setCashierStatus(error.message, 'error');
  }
});

searchResults.addEventListener('click', (event) => {
  const button = event.target.closest('.student-result');
  if (!button) return;
  searchResults.querySelectorAll('.student-result').forEach((item) => item.setAttribute('aria-pressed', String(item === button)));
  selectedStudent = {
    username: button.dataset.username,
    fullName: button.dataset.name,
    balanceCents: Number(button.dataset.balance) || 0
  };
  selectedStudentLabel.textContent = selectedStudent.fullName;
  document.getElementById('selected-student-username').textContent = `@${selectedStudent.username}`;
  document.getElementById('selected-student-avatar').textContent = getInitials(selectedStudent.fullName);
  document.getElementById('selected-student-balance').textContent = formatCredit(selectedStudent.balanceCents);
  depositAmount.value = '';
  depositForm.hidden = false;
  updateDepositPreview();
  setCashierStatus(`Confirm this is ${selectedStudent.fullName} (@${selectedStudent.username}) before recording cash.`);
  depositForm.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  depositAmount.focus({ preventScroll: true });
});

depositAmount.addEventListener('input', updateDepositPreview);

depositForm.addEventListener('click', (event) => {
  const quick = event.target.closest('[data-quick-amount]');
  if (quick) {
    depositAmount.value = Number(quick.dataset.quickAmount).toFixed(2);
    updateDepositPreview();
    depositAmount.focus();
    return;
  }
  if (event.target.closest('#deposit-cancel')) {
    clearStudentSelection();
    setCashierStatus('Select the correct student account.');
    searchResults.querySelector('.student-result')?.focus();
  }
});

depositForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!selectedStudent) return;
  const submitButton = depositForm.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  setCashierStatus('Recording deposit…');

  try {
    const response = await fetch('/api/cashier/deposits', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: selectedStudent.username,
        amount: depositAmount.value
      })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Unable to record deposit.');
    // Refresh the balance shown on the student's result card.
    const card = Array.from(searchResults.querySelectorAll('.student-result'))
      .find((item) => item.dataset.username === selectedStudent.username);
    if (card && result.student) {
      card.dataset.balance = String(Number(result.student.balanceCents));
      card.querySelector('[data-balance-label]').textContent = formatCredit(result.student.balanceCents);
    }
    clearStudentSelection();
    setCashierStatus(`${result.message} New balance: ${formatCredit(result.student.balanceCents)}.`, 'success');
    await loadTransactions();
  } catch (error) {
    setCashierStatus(error.message, 'error');
  } finally {
    submitButton.disabled = false;
  }
});

function getOrderLocalDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getTodayLocalDate() {
  return getOrderLocalDate(new Date());
}

function resetOrderFiltersForToday(today) {
  adminOrderDateInput.value = today;
  adminOrderSearchInput.value = '';
  adminOrderStatusSelect.value = '';
}

lastObservedOrderDate = getTodayLocalDate();
resetOrderFiltersForToday(lastObservedOrderDate);

function renderOrders() {
  const today = getTodayLocalDate();
  if (today !== lastObservedOrderDate) {
    lastObservedOrderDate = today;
    resetOrderFiltersForToday(today);
  }
  if (!adminOrderDateInput.value) {
    adminOrderDateInput.value = today;
  }

  const customerSearch = adminOrderSearchInput.value.trim().toLocaleLowerCase();
  const selectedDate = adminOrderDateInput.value;
  const selectedStatus = adminOrderStatusSelect.value;
  const dateOrders = allOrders.filter((order) =>
    !selectedDate || getOrderLocalDate(order.created_at) === selectedDate
  );
  const filteredOrders = dateOrders.filter((order) => {
    const matchesCustomer = !customerSearch ||
      `${order.customer_name} ${order.phone}`.toLocaleLowerCase().includes(customerSearch);
    const matchesStatus = !selectedStatus || order.status === selectedStatus;
    return matchesCustomer && matchesStatus;
  });

  adminOrderResultsMessage.textContent = dateOrders.length
    ? `Showing ${filteredOrders.length} of ${dateOrders.length} orders for ${selectedDate}.`
    : '';

  if (!filteredOrders.length) {
    ordersContainer.innerHTML = allOrders.length
      ? '<div class="empty-state">No orders for this date match the selected filters. Choose another date or clear the filters.</div>'
      : '<div class="empty-state">No orders yet. New customer orders will appear here.</div>';
    return;
  }

  ordersContainer.innerHTML = filteredOrders.map(order => `
    <article class="order-card admin-order-card">
      <button type="button" class="admin-order-summary" data-order-id="${Number(order.id)}" aria-label="View details for order ${Number(order.id)}">
        <span class="admin-order-summary-main">
          <span class="admin-order-number">Order #${Number(order.id)}</span>
          <span class="admin-order-customer">${escapeHtml(order.customer_name)}</span>
        </span>
        <span class="admin-order-summary-end">
          <span class="badge">${escapeHtml(order.status)}</span>
          <strong>${formatCurrency(order.total)}</strong>
        </span>
        <span class="admin-order-open-label">View order</span>
      </button>
    </article>
  `).join('');

  ordersContainer.querySelectorAll('[data-order-id]').forEach((button) => {
    button.addEventListener('click', () => {
      const order = filteredOrders.find((entry) => Number(entry.id) === Number(button.dataset.orderId));
      if (!order) return;
      showOrderDetails(order);
    });
  });
}

function orderDetailsTone(status) {
  if (['Delivered', 'Collected'].includes(status)) return 'done';
  if (status === 'Cancelled') return 'cancelled';
  if (['Ready for Pickup', 'Out for Delivery'].includes(status)) return 'ready';
  if (status === 'Preparing') return 'preparing';
  return 'pending';
}

function showOrderDetails(order, statusMessage = '') {
  activeOrderDetails = order;
  const isDelivery = order.order_type === 'delivery';
  const canMarkCollected = !isDelivery && ['Pending', 'Preparing', 'Ready for Pickup'].includes(order.status);
  const items = order.items || [];
  const itemCount = items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
  const subtotal = items.reduce((sum, item) => sum + Number(item.unit_price) * Number(item.quantity), 0);
  const deliveryFee = Number(order.delivery_fee) || 0;
  const raw = order.created_at;
  const placed = new Date(typeof raw === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw);
  const validDate = !Number.isNaN(placed.getTime());
  const dateText = validDate ? placed.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : 'Date unavailable';
  const timeText = validDate ? placed.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : '';
  const payment = order.order_source === 'kiosk' ? 'Cash at the counter (self-order kiosk)' : order.payment_method === 'monthly' ? 'Monthly account' : order.payment_method === 'credit' ? 'Student credit' : order.payment_method === 'ecocash' ? (order.paid_at ? 'EcoCash (paid)' : 'EcoCash (not paid)') : 'Cash';
  const initials = String(order.customer_name || '?').trim().split(/\s+/).slice(0, 2).map((part) => part[0].toUpperCase()).join('');
  const icon = (path) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;

  orderDialogTitle.textContent = `Order #${Number(order.id)}`;
  orderDialogStatus.textContent = statusMessage;
  orderDialogStatus.classList.remove('error');
  orderDialogContent.innerHTML = `
    <div class="aod-hero">
      <span class="aod-status" data-tone="${orderDetailsTone(order.status)}">${escapeHtml(order.status)}</span>
      <span class="aod-when">${icon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>')}${escapeHtml(dateText)}${timeText ? ` · ${escapeHtml(timeText)}` : ''}</span>
    </div>

    <div class="aod-cards">
      <div class="aod-card aod-customer">
        <span class="aod-avatar" aria-hidden="true">${escapeHtml(initials)}</span>
        <span class="aod-card-text">
          <span class="aod-label">Customer</span>
          <strong>${escapeHtml(order.customer_name)}</strong>
          ${order.phone ? `<span class="aod-sub">${escapeHtml(order.phone)}</span>` : ''}
        </span>
      </div>
      <div class="aod-card">
        <span class="aod-card-icon" data-tone="pay" aria-hidden="true">${icon('<rect x="3" y="6" width="18" height="13" rx="2.5"/><path d="M3 10h18M16 14.5h2"/>')}</span>
        <span class="aod-card-text">
          <span class="aod-label">Payment</span>
          <strong>${payment}</strong>
        </span>
      </div>
      <div class="aod-card${isDelivery ? ' aod-wide' : ''}">
        <span class="aod-card-icon" data-tone="${isDelivery ? 'delivery' : 'pickup'}" aria-hidden="true">${isDelivery
          ? icon('<circle cx="6" cy="17" r="2.5"/><circle cx="18" cy="17" r="2.5"/><path d="M8.5 17h7M15 7h2l3 5v5M3 12h9V7H5"/>')
          : icon('<path d="M5 8h14l-1.2 11.2a2 2 0 0 1-2 1.8H8.2a2 2 0 0 1-2-1.8z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>')}</span>
        <span class="aod-card-text">
          <span class="aod-label">${isDelivery ? 'Delivery to' : 'Order type'}</span>
          <strong>${isDelivery ? escapeHtml(order.address || 'Address not given') : 'Pickup at the counter'}</strong>
          ${isDelivery && order.delivery_code ? `<span class="aod-sub">Delivery code <b>${escapeHtml(order.delivery_code)}</b></span>` : ''}
        </span>
      </div>
    </div>

    ${order.note ? `
      <div class="aod-note">
        ${icon('<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>')}
        <span><span class="aod-label">Customer note</span>${escapeHtml(order.note)}</span>
      </div>` : ''}

    <div class="aod-items">
      <div class="aod-items-head">
        <span>Items</span>
        <span>${itemCount} item${itemCount === 1 ? '' : 's'}</span>
      </div>
      ${items.length ? `
        <ul class="aod-item-list">
          ${items.map((item) => `
            <li>
              <span class="aod-qty">${Number(item.quantity)}×</span>
              <span class="aod-item-name">
                <strong>${escapeHtml(item.item_name)}</strong>
                <span>${formatCurrency(item.unit_price)} each</span>
              </span>
              <strong class="aod-line">${formatCurrency(Number(item.unit_price) * Number(item.quantity))}</strong>
            </li>`).join('')}
        </ul>` : '<p class="aod-empty">No item details are available for this order.</p>'}
      <div class="aod-sums">
        ${deliveryFee ? `
          <div><span>Subtotal</span><span>${formatCurrency(subtotal)}</span></div>
          <div><span>Delivery fee</span><span>${formatCurrency(deliveryFee)}</span></div>` : ''}
        <div class="aod-total"><span>Order total</span><strong>${formatCurrency(order.total)}</strong></div>
      </div>
    </div>

    ${canMarkCollected ? `
      <div class="aod-actions">
        <button type="button" class="submit-btn aod-collect" data-order-id="${Number(order.id)}" data-next-order-status="Collected">
          ${icon('<path d="M5 12.5l4.5 4.5L19 7.5"/>')}
          Mark collected
        </button>
      </div>
    ` : ''}
    ${isDelivery && ['Pending', 'Preparing'].includes(order.status) ? `
      <div class="aod-actions aod-actions--delivery">
        ${order.status === 'Pending' ? `
          <button type="button" class="aod-secondary" data-order-id="${Number(order.id)}" data-next-order-status="Preparing">
            ${icon('<path d="M12 3c1 3.5 5 5.5 5 10a5 5 0 0 1-10 0c0-2.2 1-3.6 2.2-4.8.3 1.6 1.1 2.6 2.3 3 .1-3 .2-5.6.5-8.2z"/>')}
            Start preparing
          </button>` : ''}
        <button type="button" class="submit-btn aod-collect aod-release" data-order-id="${Number(order.id)}" data-next-order-status="Ready for Pickup">
          ${icon('<circle cx="6" cy="17" r="2.5"/><circle cx="18" cy="17" r="2.5"/><path d="M8.5 17h7M15 7h2l3 5v5M3 12h9V7H5"/>')}
          Release to rider
        </button>
      </div>
      <p class="aod-action-hint">Release the order when the food is packed. Riders are told it is ready and can pick it up.</p>
    ` : ''}
    ${isDelivery && order.status === 'Ready for Pickup' ? `
      <div class="aod-state">${icon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>')}<span><strong>Released to riders.</strong> Waiting for a rider to pick it up.</span></div>
    ` : ''}
    ${isDelivery && order.status === 'Out for Delivery' ? `
      <div class="aod-state aod-state--moving">${icon('<circle cx="6" cy="17" r="2.5"/><circle cx="18" cy="17" r="2.5"/><path d="M8.5 17h7M15 7h2l3 5v5M3 12h9V7H5"/>')}<span><strong>On the way.</strong> The rider has the order and confirms delivery with the student's code.</span></div>
    ` : ''}
  `;
  if (!orderDialog.open) orderDialog.showModal();
}

// Today's view loads today's orders plus any still in progress; picking an
// earlier date in the filter loads that day from the history.
async function loadOrders() {
  try {
    const selectedDate = adminOrderDateInput.value;
    const url = selectedDate && selectedDate !== getTodayLocalDate()
      ? `/api/orders?date=${encodeURIComponent(selectedDate)}`
      : '/api/orders';
    const response = await fetch(url);
    const orders = await response.json();
    if (!response.ok) throw new Error(orders.message || 'Unable to load orders.');
    if (adminOrderDateInput.value !== selectedDate) return; // the date changed while loading
    allOrders = orders;
    downloadOrderHistoryButton.disabled = false;
    adminOrderResultsMessage.classList.remove('error');
    renderOrders();
  } catch (error) {
    console.error('Error loading orders:', error);
    adminOrderResultsMessage.textContent = error.message;
    adminOrderResultsMessage.classList.add('error');
  }
}

adminOrderSearchInput.addEventListener('input', renderOrders);
adminOrderDateInput.addEventListener('change', () => {
  renderOrders();
  loadOrders();
});
adminOrderStatusSelect.addEventListener('change', renderOrders);
clearAdminOrderFiltersButton.addEventListener('click', () => {
  adminOrderSearchInput.value = '';
  adminOrderDateInput.value = getTodayLocalDate();
  adminOrderStatusSelect.value = '';
  renderOrders();
  loadOrders();
  adminOrderSearchInput.focus();
});

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  const safeText = /^[\s]*[=+\-@]/.test(text) ? `'${text}` : text;
  return `"${safeText.replace(/"/g, '""')}"`;
}

downloadOrderHistoryButton.addEventListener('click', async () => {
  // The page only holds today's orders, so fetch the full history for the file.
  let historyOrders;
  downloadOrderHistoryButton.disabled = true;
  try {
    const response = await fetch('/api/orders?scope=all');
    historyOrders = await response.json();
    if (!response.ok) throw new Error(historyOrders.message || 'Unable to load the order history.');
  } catch (error) {
    adminOrderResultsMessage.textContent = error.message || 'Unable to load the order history.';
    adminOrderResultsMessage.classList.add('error');
    return;
  } finally {
    downloadOrderHistoryButton.disabled = false;
  }
  if (!historyOrders.length) return;

  const rows = [[
    'Order ID', 'Customer', 'Phone', 'Address', 'Note', 'Date', 'Status',
    'Payment method', 'Item', 'Quantity', 'Unit price', 'Line total', 'Order total'
  ]];

  historyOrders.forEach((order) => {
    const items = Array.isArray(order.items) && order.items.length ? order.items : [null];
    items.forEach((item) => {
      rows.push([
        order.id,
        order.customer_name,
        order.phone,
        order.address,
        order.note,
        new Date(order.created_at).toLocaleString(),
        order.status,
        ({ credit: 'Student credit', monthly: 'Monthly account', ecocash: order.paid_at ? 'EcoCash (paid)' : 'EcoCash (not paid)' })[order.payment_method] || 'Cash',
        item ? item.item_name : '',
        item ? item.quantity : '',
        item ? Number(item.unit_price).toFixed(2) : '',
        item ? (Number(item.unit_price) * Number(item.quantity)).toFixed(2) : '',
        Number(order.total).toFixed(2)
      ].map(csvCell));
    });
  });

  const csv = `\uFEFF${rows.map((row) => row.join(',')).join('\r\n')}`;
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const downloadUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = downloadUrl;
  link.download = `order-history-${getTodayLocalDate()}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
});

async function loadSummary() {
  try {
    const response = await fetch('/api/admin/summary');
    const data = await response.json();

    if (!response.ok) throw new Error(data.message || 'Could not load summary');

    const totals = data.totals || {};
    summaryContainer.innerHTML = `
      <div class="stats-grid">
        <div class="stat-card stat-card-link" data-target="admin-orders" tabindex="0" role="button" aria-label="View today's orders">
          <span>Orders Today</span>
          <strong>${totals.total_orders || 0}</strong>
        </div>
        <div class="stat-card">
          <span>Today's Revenue</span>
          <strong>$${Number(totals.revenue || 0).toFixed(2)}</strong>
        </div>
        <div class="stat-card">
          <span>Pending</span>
          <strong>${totals.pending || 0}</strong>
        </div>
        <div class="stat-card">
          <span>Delivered Today</span>
          <strong>${totals.delivered || 0}</strong>
        </div>
      </div>
    `;

    const users = data.users || [];
    const clientCount = users.filter(user => user.role === 'staff').length;
    const cashierCount = users.filter(user => user.role === 'cashier').length;
    const adminCount = users.filter(user => user.role === 'admin').length;
    const userCategories = [
      { key: 'all', label: 'Total accounts', count: users.length },
      { key: 'staff', label: 'Clients', count: clientCount },
      { key: 'cashier', label: 'Cashiers', count: cashierCount },
      { key: 'admin', label: 'Administrators', count: adminCount }
    ];
    userStatsContainer.innerHTML = userCategories.map(({ key, label, count }) => `
      <button type="button" class="admin-user-stat" data-user-filter="${key}" data-user-label="${label}"
        aria-controls="admin-users" aria-expanded="false">
        <span>${label}</span>
        <strong>${count}</strong>
        <span class="admin-user-stat-hint" aria-hidden="true">View accounts</span>
      </button>
    `).join('');

    directoryUsers = users;
    if (!accountDialog.open) renderUserDirectory();

    const totalOrdersCard = summaryContainer.querySelector('[data-target="admin-orders"]');
    const pendingOrdersCard = Array.from(summaryContainer.querySelectorAll('.stat-card'))
      .find((card) => card.querySelector('span')?.textContent === 'Pending');
    if (pendingOrdersCard) {
      pendingOrdersCard.classList.add('stat-card-link');
      pendingOrdersCard.tabIndex = 0;
      pendingOrdersCard.setAttribute('role', 'button');
      pendingOrdersCard.setAttribute('aria-label', 'View pending orders');
      pendingOrdersCard.addEventListener('click', showPendingOrders);
      pendingOrdersCard.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          showPendingOrders();
        }
      });
    }

    if (totalOrdersCard) {
      const showTotalOrders = async () => {
        totalOrdersStatus.textContent = 'Loading orders…';
        totalOrdersStatus.classList.remove('error');
        totalOrdersList.innerHTML = '';
        totalOrdersDialog.showModal();

        try {
          const response = await fetch('/api/orders');
          const orders = await response.json();
          if (!response.ok) throw new Error(orders.message || 'Unable to load orders.');

          allOrders = orders;
          totalOrdersStatus.textContent = `${orders.length} order${orders.length === 1 ? '' : 's'} today or still in progress, newest first. Older days are in Orders: pick a date there.`;
          totalOrdersList.innerHTML = orders.length
            ? `<div class="aor-list">${orders.map((order) => orderRowHtml(order, 'data-total-order-id')).join('')}</div>`
            : '<div class="aor-empty"><strong>No orders yet</strong><p>Customer orders will appear here.</p></div>';
        } catch (error) {
          totalOrdersStatus.textContent = error.message || 'Unable to load orders.';
          totalOrdersStatus.classList.add('error');
        }
      };

      totalOrdersCard.addEventListener('click', showTotalOrders);
      totalOrdersCard.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          showTotalOrders();
        }
      });
    }

    const revenueCard = Array.from(summaryContainer.querySelectorAll('.stat-card'))
      .find((card) => card.querySelector('span')?.textContent === "Today's Revenue");
    if (revenueCard) {
      revenueCard.classList.add('stat-card-link');
      revenueCard.tabIndex = 0;
      revenueCard.setAttribute('role', 'button');
      revenueCard.setAttribute('aria-label', "View today's collected purchases and revenue details");
      revenueCard.addEventListener('click', showRevenueDetails);
      revenueCard.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          showRevenueDetails();
        }
      });
    }
  } catch (error) {
    summaryContainer.innerHTML = '<div class="empty-state">Unable to load admin data.</div>';
    console.error(error);
  }
}

function parseServerDate(value) {
  return new Date(typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(' ', 'T')}Z` : value);
}

function waitingText(minutes) {
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${minutes % 60} min`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'}`;
}

const ORDER_ROW_ICONS = {
  pickup: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 8h14l-1.2 11.2a2 2 0 0 1-2 1.8H8.2a2 2 0 0 1-2-1.8z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/></svg>',
  delivery: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="17" r="2.5"/><circle cx="18" cy="17" r="2.5"/><path d="M8.5 17h7M15 7h2l3 5v5M3 12h9V7H5"/></svg>',
  chevron: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>'
};

// One order as a clickable row, shared by the Pending and Total orders dialogs.
function orderRowHtml(order, dataAttribute) {
  const isDelivery = order.order_type === 'delivery';
  const placed = parseServerDate(order.created_at);
  const minutes = Number.isNaN(placed.getTime()) ? null : Math.max(0, Math.floor((Date.now() - placed.getTime()) / 60000));
  const open = !['Delivered', 'Collected', 'Cancelled'].includes(order.status);
  const names = (order.items || []).map((item) => `${Number(item.quantity)}× ${item.item_name}`);
  const preview = names.length > 2 ? `${names.slice(0, 2).join(', ')} +${names.length - 2} more` : names.join(', ');
  const when = minutes === null ? ''
    : open ? `<span class="aor-wait${minutes >= 30 ? ' is-late' : minutes >= 15 ? ' is-slow' : ''}">Waiting ${waitingText(minutes)}</span>`
      : `<span>${escapeHtml(placed.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }))} · ${escapeHtml(placed.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }))}</span>`;
  return `
    <button type="button" class="aor-row" ${dataAttribute}="${Number(order.id)}" aria-label="View details for order ${Number(order.id)}">
      <span class="aor-icon" data-type="${isDelivery ? 'delivery' : 'pickup'}">${isDelivery ? ORDER_ROW_ICONS.delivery : ORDER_ROW_ICONS.pickup}</span>
      <span class="aor-main">
        <span class="aor-title"><strong>Order #${Number(order.id)}</strong><span>${escapeHtml(order.customer_name)}</span></span>
        ${preview ? `<span class="aor-items">${escapeHtml(preview)}</span>` : ''}
        <span class="aor-meta">${when}<span>${isDelivery ? 'Delivery' : 'Pickup'}</span></span>
      </span>
      <span class="aod-status aor-status" data-tone="${orderDetailsTone(order.status)}">${escapeHtml(order.status)}</span>
      <strong class="aor-total">${formatCurrency(order.total)}</strong>
      <span class="aor-chevron">${ORDER_ROW_ICONS.chevron}</span>
    </button>`;
}

function orderStatsHtml(orders, label) {
  const value = orders.reduce((sum, order) => sum + (Number(order.total) || 0), 0);
  const waits = orders.map((order) => parseServerDate(order.created_at).getTime()).filter((time) => !Number.isNaN(time));
  const oldest = waits.length ? Math.max(0, Math.floor((Date.now() - Math.min(...waits)) / 60000)) : null;
  const deliveries = orders.filter((order) => order.order_type === 'delivery').length;
  return `
    <div class="aor-stats">
      <div><span>${label}</span><strong>${orders.length}</strong></div>
      <div><span>Value</span><strong>${formatCurrency(value)}</strong></div>
      <div><span>Pickup / delivery</span><strong>${orders.length - deliveries} / ${deliveries}</strong></div>
      ${oldest !== null ? `<div><span>Longest wait</span><strong class="${oldest >= 30 ? 'is-late' : ''}">${waitingText(oldest)}</strong></div>` : ''}
    </div>`;
}

async function showPendingOrders() {
  pendingOrdersStatus.textContent = 'Loading pending orders…';
  pendingOrdersStatus.classList.remove('error');
  pendingOrdersList.innerHTML = '';
  pendingOrdersDialog.showModal();

  try {
    const response = await fetch('/api/orders');
    const orders = await response.json();
    if (!response.ok) throw new Error(orders.message || 'Unable to load pending orders.');

    const pendingOrders = orders.filter((order) => order.status === 'Pending')
      .sort((a, b) => parseServerDate(a.created_at) - parseServerDate(b.created_at));
    if (!pendingOrders.length) {
      pendingOrdersStatus.textContent = '';
      pendingOrdersList.innerHTML = `
        <div class="aor-empty">
          <span class="aor-empty-icon"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></span>
          <strong>All caught up</strong>
          <p>There are no pending orders right now. New orders will show up here.</p>
        </div>`;
      return;
    }

    pendingOrdersStatus.textContent = 'Oldest first. Select an order to see its details.';
    pendingOrdersList.innerHTML = orderStatsHtml(pendingOrders, 'Pending')
      + `<div class="aor-list">${pendingOrders.map((order) => orderRowHtml(order, 'data-pending-order-id')).join('')}</div>`;
  } catch (error) {
    console.error('Error loading pending orders:', error);
    pendingOrdersStatus.textContent = error.message;
    pendingOrdersStatus.classList.add('error');
  }
}

// --- Client feedback: filter tabs, one-click status, stable refreshes ---
const FEEDBACK_STATUSES = [
  { key: 'new', label: 'New' },
  { key: 'reviewing', label: 'Reviewing' },
  { key: 'resolved', label: 'Resolved' }
];
const FEEDBACK_CATEGORIES = {
  food: { label: 'Food', icon: '<path d="M4 3v8a3 3 0 0 0 3 3v7M7 3v6M10 3v8a3 3 0 0 1-3 3"/><path d="M17 21V3c-2.2 1.2-3.5 3.6-3.5 7v4H17"/>' },
  order: { label: 'Order', icon: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2V3z"/><path d="M9 8h6M9 12h6"/>' },
  service: { label: 'Service', icon: '<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4 4 0 0 0 7 0M9 9.5h.01M15 9.5h.01"/>' },
  website: { label: 'Website', icon: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>' },
  other: { label: 'Other', icon: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>' }
};
let feedbackEntries = [];
let feedbackFilter = 'all';
let feedbackSignature = '';

function formatRelativeTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const seconds = Math.round((Date.now() - date.getTime()) / 1000);
  const units = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size) return formatter.format(-Math.round(seconds / size), unit);
  }
  return 'just now';
}

function renderClientFeedback(feedback) {
  feedbackEntries = feedback;
  if (!feedback.length) {
    clientFeedbackList.innerHTML = '<div class="empty-state">No client feedback has been submitted yet.</div>';
    return;
  }

  const counts = { all: feedback.length };
  FEEDBACK_STATUSES.forEach(({ key }) => { counts[key] = feedback.filter((entry) => entry.status === key).length; });
  const visible = feedbackFilter === 'all' ? feedback : feedback.filter((entry) => entry.status === feedbackFilter);

  clientFeedbackList.innerHTML = `
    <div class="feedback-tabs" role="tablist" aria-label="Filter feedback by status">
      ${[{ key: 'all', label: 'All' }, ...FEEDBACK_STATUSES].map(({ key, label }) => `
        <button type="button" role="tab" class="feedback-tab" data-feedback-filter="${key}" data-tone="${key}"
          aria-selected="${feedbackFilter === key}">
          ${label} <span>${counts[key]}</span>
        </button>
      `).join('')}
    </div>
    ${visible.length ? `
      <div class="feedback-grid">
        ${visible.map((entry) => {
          const category = FEEDBACK_CATEGORIES[entry.category] || { label: entry.category, icon: FEEDBACK_CATEGORIES.other.icon };
          const id = Number(entry.id);
          return `
            <article class="feedback-card" data-status="${escapeHtml(entry.status)}">
              <header class="feedback-card-head">
                <span class="credit-avatar" aria-hidden="true">${escapeHtml(getInitials(entry.full_name))}</span>
                <div class="feedback-card-who">
                  <strong>${escapeHtml(entry.full_name)}</strong>
                  <span class="credit-username">@${escapeHtml(entry.username)}</span>
                </div>
                <span class="feedback-category">
                  <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${category.icon}</svg>
                  ${escapeHtml(category.label)}
                </span>
              </header>
              <div class="feedback-card-body${entry.has_photo ? ' has-photo' : ''}">
                <blockquote class="feedback-quote">${escapeHtml(entry.message)}</blockquote>
                ${entry.has_photo ? `
                  <a class="feedback-photo" href="/api/admin/feedback/${id}/photo" target="_blank" rel="noopener noreferrer"
                    title="Open the full photo in a new tab">
                    <img src="/api/admin/feedback/${id}/photo" alt="Photo attached to ${escapeHtml(category.label)} feedback from ${escapeHtml(entry.full_name)}" loading="lazy" />
                    <span>
                      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3h6v6M10 14L21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>
                      Open
                    </span>
                  </a>
                ` : ''}
              </div>
              <footer class="feedback-card-foot">
                <time datetime="${escapeHtml(entry.created_at)}" title="${escapeHtml(formatSaleDate(entry.created_at))}">
                  <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
                  ${escapeHtml(formatRelativeTime(entry.created_at))}
                </time>
                <form class="client-feedback-status-form feedback-status" data-feedback-id="${id}" aria-label="Review status for feedback from ${escapeHtml(entry.full_name)}">
                  ${FEEDBACK_STATUSES.map(({ key, label }) => `
                    <button type="submit" name="status" value="${key}" data-tone="${key}" aria-pressed="${entry.status === key}">${label}</button>
                  `).join('')}
                </form>
              </footer>
            </article>
          `;
        }).join('')}
      </div>
    ` : `<div class="empty-state">No ${escapeHtml(feedbackFilter)} feedback right now.</div>`}
  `;
}

async function loadClientFeedback({ force = false } = {}) {
  try {
    const response = await fetch('/api/admin/feedback');
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Unable to load client feedback.');
    const entries = Array.isArray(result) ? result : [];
    // Only rebuild when something changed, so photos and focus are not reset every 15 seconds.
    const signature = JSON.stringify(entries.map((entry) => [entry.id, entry.status, entry.has_photo]));
    if (force || signature !== feedbackSignature) {
      feedbackSignature = signature;
      renderClientFeedback(entries);
    }
    if (clientFeedbackStatus.classList.contains('error')) {
      clientFeedbackStatus.textContent = '';
      clientFeedbackStatus.classList.remove('error');
    }
  } catch (error) {
    clientFeedbackStatus.textContent = error.message;
    clientFeedbackStatus.classList.add('error');
  }
}

clientFeedbackList.addEventListener('click', (event) => {
  const tab = event.target.closest('[data-feedback-filter]');
  if (!tab) return;
  feedbackFilter = tab.dataset.feedbackFilter;
  renderClientFeedback(feedbackEntries);
  clientFeedbackList.querySelector(`[data-feedback-filter="${feedbackFilter}"]`)?.focus();
});

clientFeedbackList.addEventListener('submit', async (event) => {
  const form = event.target.closest('.client-feedback-status-form');
  if (!form) return;
  event.preventDefault();
  const status = event.submitter?.value;
  if (!status || event.submitter.getAttribute('aria-pressed') === 'true') return;
  const buttons = form.querySelectorAll('button');
  buttons.forEach((button) => { button.disabled = true; });
  clientFeedbackStatus.classList.remove('error', 'is-success');
  clientFeedbackStatus.textContent = 'Updating feedback status…';
  try {
    const response = await fetch(`/api/admin/feedback/${Number(form.dataset.feedbackId)}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Unable to update feedback status.');
    await loadClientFeedback({ force: true });
    clientFeedbackStatus.textContent = result.message;
    clientFeedbackStatus.classList.add('is-success');
  } catch (error) {
    clientFeedbackStatus.textContent = error.message;
    clientFeedbackStatus.classList.add('error');
    buttons.forEach((button) => { button.disabled = false; });
  }
});

function getPreviousBillingPeriod() {
  const date = new Date();
  date.setDate(1);
  date.setMonth(date.getMonth() - 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

monthlyBillingPeriodInput.value = getPreviousBillingPeriod();

// --- Monthly billing: month stepper, totals, statement cards, confirmed payments ---
const billingStats = document.getElementById('billing-stats');
const billingMonthText = document.getElementById('billing-month-text');
const billingPrev = document.getElementById('billing-prev');
const billingNext = document.getElementById('billing-next');
const openInvoiceOrders = new Set();
let billingLoadedPeriod = '';
let billingSignature = '';
let billingInvoices = [];
let pendingPayInvoice = null;

function formatBillingMonth(period) {
  const [year, month] = String(period || '').split('-').map(Number);
  if (!year || !month) return '—';
  return new Date(year, month - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

function shiftBillingMonth(period, delta) {
  const [year, month] = period.split('-').map(Number);
  const date = new Date(year, month - 1 + delta, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function currentBillingMonth() {
  const today = new Date();
  return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;
}

function syncBillingMonth() {
  const period = monthlyBillingPeriodInput.value;
  billingMonthText.textContent = formatBillingMonth(period);
  monthlyBillingPeriodInput.max = currentBillingMonth();
  billingNext.disabled = !period || period >= currentBillingMonth();
}

function setBillingStatus(message, tone = 'info') {
  monthlyBillingStatus.textContent = message;
  monthlyBillingStatus.classList.toggle('error', tone === 'error');
  monthlyBillingStatus.classList.toggle('is-success', tone === 'success');
}

function renderMonthlyInvoices(invoices) {
  billingInvoices = invoices;
  const monthName = formatBillingMonth(monthlyBillingPeriodInput.value);

  if (!invoices.length) {
    billingStats.innerHTML = '';
    monthlyInvoicesContainer.innerHTML = `
      <div class="billing-empty">
        <span class="billing-empty-icon" aria-hidden="true">
          <svg class="icon" viewBox="0 0 24 24"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6z"/><path d="M14 3v6h6M8 13h8M8 17h5"/></svg>
        </span>
        <strong>No statements for ${escapeHtml(monthName)} yet</strong>
        <span>Press <b>Generate statements</b> to create them from this month's completed monthly-account orders.</span>
      </div>
    `;
    return;
  }

  const totalCents = invoices.reduce((sum, invoice) => sum + Number(invoice.total_cents || 0), 0);
  const paidCents = invoices.filter((invoice) => invoice.status === 'paid')
    .reduce((sum, invoice) => sum + Number(invoice.total_cents || 0), 0);
  const unpaidCount = invoices.filter((invoice) => invoice.status !== 'paid').length;
  billingStats.innerHTML = `
    <div class="wallet-stat"><span>Statements</span><strong>${invoices.length}</strong></div>
    <div class="wallet-stat"><span>Total billed</span><strong>${formatCredit(totalCents)}</strong></div>
    <div class="wallet-stat billing-stat-paid"><span>Paid</span><strong>${formatCredit(paidCents)}</strong></div>
    <div class="wallet-stat billing-stat-due"><span>Outstanding${unpaidCount ? ` · ${unpaidCount}` : ''}</span><strong>${formatCredit(totalCents - paidCents)}</strong></div>
  `;

  monthlyInvoicesContainer.innerHTML = invoices.map((invoice) => {
    const id = Number(invoice.id);
    const isPaid = invoice.status === 'paid';
    const isOpen = openInvoiceOrders.has(id);
    const isConfirming = pendingPayInvoice === id;
    return `
      <article class="invoice-card${isPaid ? ' is-paid' : ''}">
        <header class="invoice-head">
          <span class="credit-avatar" aria-hidden="true">${escapeHtml(getInitials(invoice.full_name))}</span>
          <div class="invoice-who">
            <strong>${escapeHtml(invoice.full_name)}</strong>
            <span class="credit-username">@${escapeHtml(invoice.username)}</span>
          </div>
          <span class="invoice-status">${isPaid ? 'Paid' : 'Payment due'}</span>
        </header>
        <div class="invoice-total">
          <div>
            <small>Statement #${id} · ${escapeHtml(formatBillingMonth(invoice.billing_period))}</small>
            <strong>${formatCredit(invoice.total_cents)}</strong>
          </div>
          <span class="invoice-meta">
            ${invoice.orders.length} completed order${invoice.orders.length === 1 ? '' : 's'}
            ${isPaid ? `<br>Paid ${escapeHtml(formatSaleDate(invoice.paid_at))}` : ''}
          </span>
        </div>
        ${invoice.orders.length ? `
          <button type="button" class="invoice-orders-toggle" data-invoice-toggle="${id}"
            aria-expanded="${isOpen}" aria-controls="invoice-orders-${id}">
            ${isOpen ? 'Hide' : 'View'} included orders
          </button>
          <ul class="invoice-orders" id="invoice-orders-${id}" ${isOpen ? '' : 'hidden'}>
            ${invoice.orders.map((order) => `
              <li>
                <span class="invoice-order-id">#${Number(order.order_id)}</span>
                <span class="invoice-order-date">${escapeHtml(formatSaleDate(order.created_at))}</span>
                <span class="invoice-order-status">${escapeHtml(order.status)}</span>
                <strong>${formatCurrency(order.total)}</strong>
              </li>
            `).join('')}
          </ul>
        ` : ''}
        ${isPaid ? '' : `
          <div class="invoice-actions">
            ${isConfirming ? `
              <span class="invoice-confirm-text">Record ${formatCredit(invoice.total_cents)} as received from ${escapeHtml(invoice.full_name)}?</span>
              <button type="button" class="submit-btn invoice-pay is-confirm" data-pay-invoice="${id}">Yes, mark as paid</button>
              <button type="button" class="credit-cancel" data-pay-cancel>Cancel</button>
            ` : `
              <button type="button" class="submit-btn invoice-pay" data-pay-ask="${id}">
                <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.5 2.5L16 9.5"/></svg>
                Mark as paid
              </button>
            `}
          </div>
        `}
      </article>
    `;
  }).join('');
}

async function loadMonthlyInvoices({ force = false } = {}) {
  const period = monthlyBillingPeriodInput.value;
  if (!period) return;
  syncBillingMonth();
  const periodChanged = period !== billingLoadedPeriod;
  if (periodChanged) setBillingStatus('Loading monthly statements…');
  try {
    const response = await fetch(`/api/admin/monthly-invoices?period=${encodeURIComponent(period)}`);
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Unable to load monthly statements.');
    if (monthlyBillingPeriodInput.value !== period) return; // the admin moved on to another month
    const invoices = Array.isArray(result.invoices) ? result.invoices : [];
    // Re-render only when something changed, so open order lists and messages stay put.
    const signature = JSON.stringify([period, invoices.map((invoice) => [
      invoice.id, invoice.status, invoice.total_cents, invoice.orders.length
    ])]);
    if (force || periodChanged || signature !== billingSignature) {
      billingSignature = signature;
      renderMonthlyInvoices(invoices);
    }
    if (periodChanged) setBillingStatus('');
    billingLoadedPeriod = period;
  } catch (error) {
    setBillingStatus(error.message, 'error');
  }
}

generateMonthlyInvoicesButton.addEventListener('click', async () => {
  generateMonthlyInvoicesButton.disabled = true;
  setBillingStatus(`Generating statements for ${formatBillingMonth(monthlyBillingPeriodInput.value)}…`);
  try {
    const response = await fetch('/api/admin/monthly-invoices/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ period: monthlyBillingPeriodInput.value })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Unable to generate monthly statements.');
    await loadMonthlyInvoices({ force: true });
    setBillingStatus(result.message, 'success');
  } catch (error) {
    setBillingStatus(error.message, 'error');
  } finally {
    generateMonthlyInvoicesButton.disabled = false;
  }
});

function changeBillingMonth(period) {
  monthlyBillingPeriodInput.value = period;
  pendingPayInvoice = null;
  openInvoiceOrders.clear();
  loadMonthlyInvoices();
}

monthlyBillingPeriodInput.addEventListener('change', () => changeBillingMonth(monthlyBillingPeriodInput.value));

// Clicking the month name opens the browser's month picker. Browsers without a
// month picker (input.type falls back to "text") show the plain field instead.
const billingMonthCurrent = document.querySelector('.billing-month-current');
if (monthlyBillingPeriodInput.type !== 'month') {
  billingMonthCurrent.classList.add('no-picker');
} else {
  billingMonthCurrent.addEventListener('click', (event) => {
    if (event.target === monthlyBillingPeriodInput) return;
    event.preventDefault();
    try {
      monthlyBillingPeriodInput.showPicker();
    } catch {
      monthlyBillingPeriodInput.focus();
    }
  });
}
billingPrev.addEventListener('click', () => changeBillingMonth(shiftBillingMonth(monthlyBillingPeriodInput.value, -1)));
billingNext.addEventListener('click', () => {
  const next = shiftBillingMonth(monthlyBillingPeriodInput.value, 1);
  if (next <= currentBillingMonth()) changeBillingMonth(next);
});

monthlyInvoicesContainer.addEventListener('click', async (event) => {
  const toggle = event.target.closest('[data-invoice-toggle]');
  if (toggle) {
    const id = Number(toggle.dataset.invoiceToggle);
    const list = document.getElementById(toggle.getAttribute('aria-controls'));
    const open = toggle.getAttribute('aria-expanded') !== 'true';
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = `${open ? 'Hide' : 'View'} included orders`;
    if (list) list.hidden = !open;
    if (open) openInvoiceOrders.add(id);
    else openInvoiceOrders.delete(id);
    return;
  }

  const ask = event.target.closest('[data-pay-ask]');
  if (ask) {
    pendingPayInvoice = Number(ask.dataset.payAsk);
    renderMonthlyInvoices(billingInvoices);
    monthlyInvoicesContainer.querySelector(`[data-pay-invoice="${pendingPayInvoice}"]`)?.focus();
    return;
  }

  if (event.target.closest('[data-pay-cancel]')) {
    const id = pendingPayInvoice;
    pendingPayInvoice = null;
    renderMonthlyInvoices(billingInvoices);
    monthlyInvoicesContainer.querySelector(`[data-pay-ask="${id}"]`)?.focus();
    return;
  }

  const button = event.target.closest('[data-pay-invoice]');
  if (!button) return;
  button.disabled = true;
  setBillingStatus('Recording statement payment…');
  try {
    const response = await fetch(`/api/admin/monthly-invoices/${Number(button.dataset.payInvoice)}/pay`, {
      method: 'PATCH'
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Unable to record statement payment.');
    pendingPayInvoice = null;
    await loadMonthlyInvoices({ force: true });
    setBillingStatus(result.message, 'success');
  } catch (error) {
    setBillingStatus(error.message, 'error');
    button.disabled = false;
  }
});

loadOrders();
loadSummary();
loadClientFeedback();
loadMenuSchedule();
loadInventory();
loadTransactions();
loadMonthlyInvoices();
saveScheduleButton.addEventListener('click', saveMenuSchedule);
saveMenuStockButton.addEventListener('click', saveMenuStock);
setInterval(loadOrders, 8000);
setInterval(loadSummary, 8000);
setInterval(loadClientFeedback, 15000);
setInterval(loadMonthlyInvoices, 15000);
setInterval(loadInventory, 12000);
setInterval(loadTransactions, 12000);

// Self-order kiosk: invalidate every kiosk tablet (e.g. if one goes missing).
const kioskSignOutAllButton = document.getElementById('kiosk-sign-out-all');
if (kioskSignOutAllButton) {
  kioskSignOutAllButton.addEventListener('click', async () => {
    const status = document.getElementById('kiosk-status');
    if (!window.confirm('Sign out every kiosk tablet? Each one will need to be set up again.')) return;
    kioskSignOutAllButton.disabled = true;
    try {
      const response = await fetch('/api/admin/kiosk/sign-out-all', { method: 'POST', credentials: 'same-origin' });
      const data = await response.json().catch(() => ({}));
      status.textContent = data.message || (response.ok ? 'Done.' : 'Unable to sign out the kiosks.');
    } catch {
      status.textContent = 'Unable to reach the server.';
    } finally {
      kioskSignOutAllButton.disabled = false;
    }
  });
}
