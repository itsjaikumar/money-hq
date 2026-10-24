// money-hq: the whole app in one file. Plain DOM and no build step: each screen is re-rendered
// from `state` after every change. Supabase row-level security is what keeps the data private;
// this file only ever sees rows belonging to the signed-in owner.
(function () {
  "use strict";

  const cfg = window.MONEY_HQ_CONFIG;
  const db = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: "money-hq-auth" },
  });

  const TZ = "Asia/Kolkata";
  const METHOD_LABEL = { upi: "UPI", card: "Card", netbanking: "Bank transfer", atm: "ATM", cash: "Cash", other: "Other" };
  const SOURCE_LABEL = { sms: "From bank SMS", email: "From email", manual: "Added by you" };
  // The iPhone Shortcut forwards only texts that mention an amount, so personal messages stay on the phone.
  const SMS_FILTER = String.raw`(?i)\b(rs\.?|inr) ?[0-9]|₹ ?[0-9]|debited by [0-9]`;
  const ICON = {
    prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>',
    next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>',
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    gear: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>',
  };

  const app = document.getElementById("app");
  const sheet = document.getElementById("sheet");

  // ---------------------------------------------------------------- formatting

  const ymdFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
  const dayFmt = new Intl.DateTimeFormat("en-IN", { timeZone: TZ, weekday: "short", day: "numeric", month: "short" });
  const timeFmt = new Intl.DateTimeFormat("en-IN", { timeZone: TZ, hour: "numeric", minute: "2-digit" });
  const monthFmt = new Intl.DateTimeFormat("en-IN", { timeZone: "UTC", month: "long", year: "numeric" });
  const moneyFmts = new Map();

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  function money(amount, currency = "INR") {
    const n = Math.round(Number(amount) * 100) / 100;
    const decimals = Number.isInteger(n) ? 0 : 2;
    const key = currency + decimals;
    if (!moneyFmts.has(key)) {
      moneyFmts.set(key, new Intl.NumberFormat("en-IN", {
        style: "currency", currency, minimumFractionDigits: decimals, maximumFractionDigits: decimals,
      }));
    }
    return moneyFmts.get(key).format(n);
  }

  const ymd = (date) => ymdFmt.format(date); // "2026-10-24", in Indian time

  function thisMonth() {
    const [y, m] = ymd(new Date()).split("-").map(Number);
    return { y, m: m - 1 };
  }

  // Month boundaries in Indian time, as UTC instants for the database query.
  function monthRange({ y, m }) {
    const offset = 330 * 60 * 1000;
    return [new Date(Date.UTC(y, m, 1) - offset), new Date(Date.UTC(y, m + 1, 1) - offset)];
  }

  function dayLabel(iso) {
    const key = ymd(new Date(iso));
    if (key === ymd(new Date())) return "Today";
    if (key === ymd(new Date(Date.now() - 86_400_000))) return "Yesterday";
    return dayFmt.format(new Date(iso));
  }

  // Declared after the formatters above, because the starting month needs ymd().
  const state = {
    session: null,
    month: thisMonth(),
    categories: [],
    txns: [],
    filter: null, // null = all, "none" = needs a category, or a category id
    loaded: false,
  };

  let toastTimer = 0;
  function toast(text) {
    const el = document.getElementById("toast");
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3000);
  }

  // ---------------------------------------------------------------- auth and data

  async function start() {
    const { data } = await db.auth.getSession();
    state.session = data.session;
    db.auth.onAuthStateChange((_event, session) => {
      const changed = Boolean(session) !== Boolean(state.session);
      state.session = session;
      if (changed) route();
    });
    route();
    // New bank SMS arrive while the app is in the background; refresh when it comes back.
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.session) load();
    });
    if ("serviceWorker" in navigator && location.protocol === "https:") {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    }
  }

  function route() {
    if (sheet.open) sheet.close();
    if (state.session) {
      state.loaded = false;
      renderHome();
      load();
    } else {
      state.categories = [];
      state.txns = [];
      renderLogin();
    }
  }

  let loadSeq = 0;
  async function load() {
    const seq = ++loadSeq;
    const [from, to] = monthRange(state.month);
    const [cats, txns] = await Promise.all([
      state.categories.length
        ? { data: state.categories }
        : db.from("categories").select("id, name, emoji, kind, sort_order").order("sort_order"),
      db.from("transactions")
        .select("id, occurred_at, amount, direction, currency, merchant, category_id, account, method, source, note, excluded, raw_message_id")
        .gte("occurred_at", from.toISOString())
        .lt("occurred_at", to.toISOString())
        .order("occurred_at", { ascending: false }),
    ]);
    if (seq !== loadSeq || !state.session) return; // a newer load, or logged out meanwhile
    const error = cats.error || txns.error;
    if (error) {
      toast("Couldn't load your data: " + error.message);
      return;
    }
    state.categories = cats.data;
    state.txns = txns.data;
    state.loaded = true;
    renderHome();
  }

  // ---------------------------------------------------------------- login

  function renderLogin() {
    app.innerHTML = `
      <main class="login">
        <div class="brand">
          <img src="icons/icon-192.png" alt="" width="56" height="56">
          <div><h1>money-hq</h1><p>Private to you</p></div>
        </div>
        <form class="card" id="login-form">
          <label class="field">Email
            <input name="email" type="email" autocomplete="username" inputmode="email" autocapitalize="off" spellcheck="false" required>
          </label>
          <label class="field">Password
            <input name="password" type="password" autocomplete="current-password" required>
          </label>
          <button class="primary" type="submit">Log in</button>
          <p class="error" data-error hidden></p>
        </form>
      </main>`;
    const form = document.getElementById("login-form");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = form.elements;
      const button = form.querySelector("button");
      const errorEl = form.querySelector("[data-error]");
      button.disabled = true;
      button.textContent = "Logging in…";
      errorEl.hidden = true;
      const { error } = await db.auth.signInWithPassword({ email: f.email.value.trim(), password: f.password.value });
      if (error) {
        errorEl.textContent = error.message === "Invalid login credentials"
          ? "That email and password don't match."
          : error.message;
        errorEl.hidden = false;
        button.disabled = false;
        button.textContent = "Log in";
      }
    });
  }

  // ---------------------------------------------------------------- home

  function renderHome() {
    const cats = new Map(state.categories.map((c) => [c.id, c]));
    const counted = state.txns.filter((t) => !t.excluded && t.currency === "INR");
    const sum = (list) => list.reduce((s, t) => s + Number(t.amount), 0);
    const spent = sum(counted.filter((t) => t.direction === "debit"));
    const received = sum(counted.filter((t) => t.direction === "credit"));
    const needCategory = state.txns.filter((t) => t.category_id == null && !t.excluded).length;
    const foreign = state.txns.filter((t) => t.currency !== "INR" && !t.excluded && t.direction === "debit");

    const byCategory = new Map();
    for (const t of counted) {
      if (t.direction !== "debit") continue;
      const key = t.category_id ?? "none";
      byCategory.set(key, (byCategory.get(key) || 0) + Number(t.amount));
    }
    const breakdown = [...byCategory].sort((a, b) => b[1] - a[1]);
    const largest = breakdown.length ? breakdown[0][1] : 0;

    const now = thisMonth();
    const atLatest = state.month.y === now.y && state.month.m === now.m;
    const shown = state.filter == null ? state.txns
      : state.filter === "none" ? state.txns.filter((t) => t.category_id == null)
      : state.txns.filter((t) => t.category_id === state.filter);
    const listTitle = state.filter == null ? "Transactions"
      : state.filter === "none" ? "Needs a category"
      : cats.get(state.filter)?.name ?? "Transactions";

    const groups = [];
    for (const t of shown) {
      const key = ymd(new Date(t.occurred_at));
      let group = groups[groups.length - 1];
      if (!group || group.key !== key) {
        group = { key, label: dayLabel(t.occurred_at), items: [] };
        groups.push(group);
      }
      group.items.push(t);
    }

    app.innerHTML = `
      <header class="top">
        <span></span>
        <button class="icon" data-act="prev" aria-label="Previous month">${ICON.prev}</button>
        <h1>${esc(monthFmt.format(new Date(Date.UTC(state.month.y, state.month.m, 1))))}</h1>
        <button class="icon" data-act="next" aria-label="Next month" ${atLatest ? "disabled" : ""}>${ICON.next}</button>
        <button class="icon" data-act="settings" aria-label="Settings">${ICON.gear}</button>
      </header>

      <section class="summary" aria-live="polite">
        <p class="label">Spent</p>
        <p class="big">${state.loaded ? money(spent) : "…"}</p>
        <p class="sub">Received <strong class="pos">${state.loaded ? money(received) : "…"}</strong>${
          foreign.length ? ` · plus ${foreign.length} in other currencies` : ""}</p>
        ${needCategory ? `<button class="chip${state.filter === "none" ? " on" : ""}" data-act="filter" data-id="none">${
          needCategory} need${needCategory === 1 ? "s" : ""} a category</button>` : ""}
      </section>

      ${breakdown.length ? `
      <section>
        <h2>Where it went</h2>
        <ul class="list">${breakdown.map(([id, amount]) => {
          const c = cats.get(id);
          return `<li><button class="cat${state.filter === id ? " on" : ""}" data-act="filter" data-id="${esc(id)}">
            <span class="emoji" aria-hidden="true">${c ? esc(c.emoji) : "❔"}</span>
            <span class="name">${c ? esc(c.name) : "Needs a category"}</span>
            <span class="amt">${money(amount)}</span>
            <span class="bar"><i data-w="${largest ? ((amount / largest) * 100).toFixed(1) : 0}"></i></span>
          </button></li>`;
        }).join("")}</ul>
      </section>` : ""}

      <section>
        <h2>${esc(listTitle)}${state.filter != null ? `<button class="link" data-act="clear-filter">Show all</button>` : ""}</h2>
        ${!state.loaded ? `<p class="empty-state">Loading…</p>`
          : groups.length ? groups.map((g) => `
              <h3 class="day">${esc(g.label)}</h3>
              <ul class="list">${g.items.map((t) => txRow(t, cats)).join("")}</ul>`).join("")
          : `<div class="empty-state"><strong>Nothing here yet</strong>Bank SMS show up here once the iPhone
              Shortcut is set up. Cash spends: tap + to add one.</div>`}
      </section>

      <button class="fab" data-act="add" aria-label="Add a transaction">${ICON.plus}</button>`;

    // Bar widths go through the CSSOM: the site's security policy blocks inline style attributes.
    app.querySelectorAll(".bar i").forEach((el) => { el.style.width = el.dataset.w + "%"; });
  }

  function txRow(t, cats) {
    const c = cats.get(t.category_id);
    const credit = t.direction === "credit";
    const meta = [c ? c.name : credit ? null : "Needs a category", t.account, METHOD_LABEL[t.method]]
      .filter(Boolean).join(" · ");
    return `<li><button class="tx${t.excluded ? " excluded" : ""}" data-act="edit" data-id="${t.id}">
      <span class="avatar${c ? "" : " empty"}" aria-hidden="true">${c ? esc(c.emoji) : esc((t.merchant || "?").charAt(0))}</span>
      <span class="tx-main">
        <span class="tx-name">${esc(t.merchant || "Unknown")}</span>
        <span class="tx-meta${c || credit ? "" : " warn"}">${esc(meta)}</span>
      </span>
      <span class="tx-amt${credit ? " pos" : ""}">${credit ? "+" : ""}${money(t.amount, t.currency)}</span>
    </button></li>`;
  }

  app.addEventListener("click", (e) => {
    const el = e.target.closest("[data-act]");
    if (!el) return;
    switch (el.dataset.act) {
      case "prev": return shiftMonth(-1);
      case "next": return shiftMonth(1);
      case "settings": return openSettings();
      case "add": return openAdd();
      case "edit": return openEdit(Number(el.dataset.id));
      case "clear-filter":
        state.filter = null;
        return renderHome();
      case "filter": {
        const value = el.dataset.id === "none" ? "none" : Number(el.dataset.id);
        state.filter = state.filter === value ? null : value;
        return renderHome();
      }
    }
  });

  function shiftMonth(delta) {
    const d = new Date(Date.UTC(state.month.y, state.month.m + delta, 1));
    const next = { y: d.getUTCFullYear(), m: d.getUTCMonth() };
    const now = thisMonth();
    if (next.y > now.y || (next.y === now.y && next.m > now.m)) return;
    state.month = next;
    state.filter = null;
    state.loaded = false;
    renderHome();
    load();
  }

  // ---------------------------------------------------------------- sheets

  function openSheet(html, wire) {
    sheet.innerHTML = html;
    if (!sheet.open) sheet.showModal();
    sheet.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => sheet.close()));
    wire(sheet);
  }
  // Tapping the dimmed area above the sheet closes it.
  sheet.addEventListener("click", (e) => { if (e.target === sheet) sheet.close(); });

  function sheetHead(title) {
    // autofocus on the title: otherwise the dialog focuses the close button and draws a ring on it.
    return `<div class="sheet-head"><h2 tabindex="-1" autofocus>${esc(title)}</h2>
      <button type="button" class="icon" data-close aria-label="Close">${ICON.close}</button></div>`;
  }

  function categoryGrid(selectedId) {
    return `<fieldset class="cat-grid"><legend>Category</legend>${state.categories.map((c) => `
      <label class="cat-opt"><input type="radio" name="category" value="${c.id}" ${c.id === selectedId ? "checked" : ""}>
        <span><span aria-hidden="true">${esc(c.emoji || "")}</span>${esc(c.name)}</span></label>`).join("")}
    </fieldset>`;
  }

  function selectedCategory(form) {
    const checked = form.querySelector("input[name=category]:checked");
    return checked ? Number(checked.value) : null;
  }

  // Edit one transaction.
  function openEdit(id) {
    const t = state.txns.find((x) => x.id === id);
    if (!t) return;
    const credit = t.direction === "credit";
    const meta = [
      `${dayLabel(t.occurred_at)}, ${timeFmt.format(new Date(t.occurred_at))}`,
      t.account, METHOD_LABEL[t.method], SOURCE_LABEL[t.source],
    ].filter(Boolean).join(" · ");

    openSheet(`
      <form class="sheet-body" id="edit-form" novalidate>
        ${sheetHead(t.merchant || "Transaction")}
        <p class="sheet-amount${credit ? " pos" : ""}">${credit ? "+" : ""}${money(t.amount, t.currency)}</p>
        <p class="sheet-meta">${esc(meta)}</p>
        <label class="field">Merchant
          <input name="merchant" value="${esc(t.merchant || "")}" autocomplete="off" autocapitalize="words">
        </label>
        ${categoryGrid(t.category_id)}
        <label class="check"><input type="checkbox" name="always">
          <span>Always use this category for <strong data-always-name>${esc(t.merchant || "this merchant")}</strong></span></label>
        <label class="field">Note
          <input name="note" value="${esc(t.note || "")}" autocomplete="off">
        </label>
        <label class="check"><input type="checkbox" name="excluded" ${t.excluded ? "checked" : ""}>
          <span>Not spending: leave it out of the totals (for example, moving money between my own accounts)</span></label>
        ${t.raw_message_id ? `<details class="raw"><summary>Original SMS</summary><p data-raw>Loading…</p></details>` : ""}
        <div class="actions">
          <button type="button" class="danger" data-delete>Delete</button>
          <button type="submit" class="primary">Save</button>
        </div>
      </form>`, (root) => {
      const form = root.querySelector("#edit-form");
      const f = form.elements;

      f.merchant.addEventListener("input", () => {
        form.querySelector("[data-always-name]").textContent = f.merchant.value.trim() || "this merchant";
      });

      const raw = form.querySelector("details.raw");
      if (raw) {
        raw.addEventListener("toggle", async () => {
          if (!raw.open || raw.dataset.loaded) return;
          raw.dataset.loaded = "1";
          const { data, error } = await db.from("raw_messages").select("body").eq("id", t.raw_message_id).single();
          raw.querySelector("[data-raw]").textContent = error ? "Couldn't load the original text." : data.body;
        });
      }

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const button = form.querySelector("[type=submit]");
        button.disabled = true;
        const merchant = f.merchant.value.trim() || null;
        const categoryId = selectedCategory(form);
        const always = f.always.checked && merchant && categoryId != null;

        let { error } = await db.from("transactions").update({
          merchant, category_id: categoryId, note: f.note.value.trim() || null, excluded: f.excluded.checked,
        }).eq("id", t.id);

        if (!error && always) {
          // Remember the choice for future SMS, and apply it to this merchant's past transactions.
          ({ error } = await db.from("merchant_rules").upsert(
            { user_id: state.session.user.id, pattern: merchant.toLowerCase(), category_id: categoryId },
            { onConflict: "user_id,pattern" },
          ));
          if (!error) ({ error } = await db.from("transactions").update({ category_id: categoryId }).eq("merchant", merchant));
        }
        if (error) {
          toast("Couldn't save: " + error.message);
          button.disabled = false;
          return;
        }
        sheet.close();
        toast(always ? `Saved. ${merchant} will always go there.` : "Saved");
        load();
      });

      const del = form.querySelector("[data-delete]");
      del.addEventListener("click", async () => {
        if (!del.dataset.armed) {
          del.dataset.armed = "1";
          del.textContent = "Tap again to delete";
          return;
        }
        const { error } = await db.from("transactions").delete().eq("id", t.id);
        if (error) return toast("Couldn't delete: " + error.message);
        sheet.close();
        toast("Deleted");
        load();
      });
    });
  }

  // Add a transaction by hand, mostly for cash.
  function openAdd() {
    const today = ymd(new Date());
    openSheet(`
      <form class="sheet-body" id="add-form" novalidate>
        ${sheetHead("Add a transaction")}
        <div class="seg" role="radiogroup" aria-label="Spent or received">
          <label><input type="radio" name="direction" value="debit" checked><span>Spent</span></label>
          <label><input type="radio" name="direction" value="credit"><span>Received</span></label>
        </div>
        <label class="field">Amount
          <span class="amount-input"><span aria-hidden="true">₹</span>
            <input name="amount" inputmode="decimal" autocomplete="off" placeholder="0" aria-label="Amount in rupees"></span>
        </label>
        <label class="field">What for
          <input name="merchant" autocomplete="off" autocapitalize="sentences" placeholder="e.g. Auto, vegetables, chai">
        </label>
        ${categoryGrid(null)}
        <div class="two">
          <label class="field">Date <input type="date" name="date" value="${today}" max="${today}"></label>
          <label class="field">Paid by
            <select name="method">
              <option value="cash">Cash</option><option value="upi">UPI</option><option value="card">Card</option>
              <option value="netbanking">Bank transfer</option><option value="other">Other</option>
            </select>
          </label>
        </div>
        <p class="error" data-error hidden></p>
        <div class="actions"><button type="submit" class="primary">Save</button></div>
      </form>`, (root) => {
      const form = root.querySelector("#add-form");
      const f = form.elements;
      setTimeout(() => f.amount.focus(), 60);

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const errorEl = form.querySelector("[data-error]");
        const amount = Math.round(Number(f.amount.value.replace(/[,\s₹]/g, "")) * 100) / 100;
        if (!(amount > 0)) {
          errorEl.textContent = "Enter an amount above zero.";
          errorEl.hidden = false;
          return;
        }
        const date = f.date.value || today;
        const occurredAt = date === today ? new Date() : new Date(`${date}T12:00:00+05:30`);
        const button = form.querySelector("[type=submit]");
        button.disabled = true;
        const { error } = await db.from("transactions").insert({
          amount,
          direction: form.querySelector("input[name=direction]:checked").value,
          merchant: f.merchant.value.trim() || null,
          category_id: selectedCategory(form),
          method: f.method.value,
          occurred_at: occurredAt.toISOString(),
          currency: "INR",
          source: "manual",
        });
        if (error) {
          errorEl.textContent = "Couldn't save: " + error.message;
          errorEl.hidden = false;
          button.disabled = false;
          return;
        }
        sheet.close();
        toast("Added");
        const [y, m] = date.split("-").map(Number);
        state.month = { y, m: m - 1 };
        state.filter = null;
        load();
      });
    });
  }

  function openSettings() {
    const copyable = { url: `${cfg.supabaseUrl}/functions/v1/ingest-sms`, token: "", filter: SMS_FILTER };
    const copyRow = (key, label, shown) => `<li><button type="button" class="copy" data-copy="${key}">
      <span><strong>${label}</strong><small data-shown>${esc(shown)}</small></span><span class="link">Copy</span></button></li>`;

    openSheet(`
      <div class="sheet-body">
        ${sheetHead("Settings")}
        <div><p class="muted">Logged in as</p><p><strong>${esc(state.session.user.email)}</strong></p></div>
        <div><h3>Bank SMS</h3>
          <p class="muted">Bank texts reach the app through a Shortcut on your iPhone. Each one is read,
          categorised and added here within a few seconds. The Shortcut needs these three:</p></div>
        <ul class="list">
          ${copyRow("url", "Address", copyable.url)}
          ${copyRow("token", "Token", "Loading…")}
          ${copyRow("filter", "Filter", copyable.filter)}
        </ul>
        <div class="actions"><button type="button" class="danger" data-signout>Log out</button></div>
        <p class="fine">money-hq · private to you</p>
      </div>`, (root) => {
      const tokenRow = root.querySelector('[data-copy="token"]');
      tokenRow.disabled = true;
      // Fetched now rather than on tap: iOS only allows copying straight from the tap itself.
      db.functions.invoke("ingest-sms", { method: "GET" }).then(({ data, error }) => {
        const ok = !error && data && data.token;
        if (ok) copyable.token = data.token;
        tokenRow.disabled = !ok;
        tokenRow.querySelector("[data-shown]").textContent = ok ? "Hidden · tap to copy" : "Couldn't load it";
      });

      root.querySelectorAll("[data-copy]").forEach((row) => row.addEventListener("click", () => {
        const label = row.querySelector("strong").textContent;
        navigator.clipboard.writeText(copyable[row.dataset.copy]).then(
          () => toast(`${label} copied`),
          () => toast("Couldn't copy. Try again."),
        );
      }));
      root.querySelector("[data-signout]").addEventListener("click", async () => {
        await db.auth.signOut();
      });
    });
  }

  start();
})();
