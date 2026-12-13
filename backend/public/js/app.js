import { sanitizeArticleHtml } from "./sanitize.js";

// ---- helpers ---------------------------------------------------------------

/** Creates an element. Children are nodes or strings; strings become text. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === "on") for (const [event, handler] of Object.entries(value)) node.addEventListener(event, handler);
    else if (key in node && key !== "list") node[key] = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

class ApiError extends Error {}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(data?.message || `Request failed (${res.status})`);
  return data;
}

const statusEl = document.getElementById("status");
let statusTimer;
function showStatus(message, isError = false) {
  clearTimeout(statusTimer);
  statusEl.textContent = message;
  statusEl.classList.toggle("error", isError);
  statusEl.hidden = false;
  if (!isError) statusTimer = setTimeout(() => (statusEl.hidden = true), 4000);
}

/** Runs an action and reports its failure to the user. */
async function attempt(action) {
  try {
    return await action();
  } catch (err) {
    showStatus(err instanceof ApiError ? err.message : "Something went wrong. Try again.", true);
    if (!(err instanceof ApiError)) console.error(err);
    return undefined;
  }
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const formatDate = (seconds) => dateFormat.format(new Date(seconds * 1000));

// ---- state and routing -----------------------------------------------------

const state = { me: null, subscriptions: [], unreadOnly: localStorage.getItem("unreadOnly") === "1" };
const view = document.getElementById("view");

function route() {
  const [, kind, id] = location.hash.split("/");
  if (kind === "feed" && Number(id) > 0) return { kind: "feed", feedId: Number(id) };
  if (kind === "starred" || kind === "admin") return { kind };
  return { kind: "all" };
}

async function loadSidebar() {
  const [me, subs] = await Promise.all([api("GET", "/api/me"), api("GET", "/api/subscriptions")]);
  state.me = me;
  state.subscriptions = subs.subscriptions;
  renderSidebar();
  return true;
}

function renderSidebar() {
  const current = route();
  const link = (href, label, count, active, title) =>
    el("li", {},
      el("a", { href, title, "aria-current": active ? "page" : null },
        el("span", { className: "label" }, label),
        count ? el("span", { className: "count", "aria-label": `${count} unread` }, String(count)) : null));

  const total = state.subscriptions.reduce((sum, s) => sum + s.unread, 0);
  const items = [
    link("#/all", "All articles", total, current.kind === "all"),
    link("#/starred", "Starred", 0, current.kind === "starred"),
    ...state.subscriptions.map((s) =>
      link(`#/feed/${s.feedId}`, s.title, s.unread, current.kind === "feed" && current.feedId === s.feedId,
        s.lastError ? `Last fetch failed: ${s.lastError}` : null)),
  ];
  if (state.me.role === "admin") items.push(link("#/admin", "People", 0, current.kind === "admin"));
  document.getElementById("nav").replaceChildren(el("ul", {}, ...items));

  const q = state.me.quota.subscriptions;
  document.getElementById("account").textContent = `${state.me.email} · ${q.used} of ${q.limit} feeds`;
}

// ---- article list ----------------------------------------------------------

function articleItem(article) {
  const item = el("article", { className: `item${article.read ? "" : " unread"}` });
  const body = el("div", { className: "content" });
  let loaded = false;

  const setRead = async (read) => {
    if (article.read === read) return;
    const updated = await attempt(() => api("PATCH", `/api/articles/${article.id}`, { read }));
    if (!updated) return;
    article.read = updated.read;
    item.classList.toggle("unread", !article.read);
    readButton.textContent = article.read ? "Mark unread" : "Mark read";
    const sub = state.subscriptions.find((s) => s.feedId === article.feedId);
    if (sub) sub.unread = Math.max(0, sub.unread + (read ? -1 : 1));
    renderSidebar();
  };

  const starButton = el("button", {
    type: "button", "aria-pressed": String(article.starred),
    on: {
      click: async () => {
        const updated = await attempt(() => api("PATCH", `/api/articles/${article.id}`, { starred: !article.starred }));
        if (!updated) return;
        article.starred = updated.starred;
        starButton.setAttribute("aria-pressed", String(article.starred));
        starButton.textContent = article.starred ? "★ Starred" : "☆ Star";
      },
    },
  }, article.starred ? "★ Starred" : "☆ Star");

  const readButton = el("button", { type: "button", on: { click: () => setRead(!article.read) } },
    article.read ? "Mark unread" : "Mark read");

  const details = el("details", {
    on: {
      toggle: async () => {
        if (!details.open || loaded) return;
        loaded = true;
        body.textContent = "Loading…";
        const full = await attempt(() => api("GET", `/api/articles/${article.id}`));
        if (!full) {
          loaded = false;
          body.textContent = "";
          return;
        }
        // The only place feed HTML enters the page: always through the sanitizer.
        body.replaceChildren(sanitizeArticleHtml(full.contentHtml, article.url));
        if (!body.hasChildNodes()) body.textContent = "This article has no content in the feed.";
        setRead(true);
      },
    },
  },
    el("summary", {},
      el("span", { className: "title" }, article.title || "(untitled)"),
      el("span", { className: "meta" }, [article.feedTitle, article.author, formatDate(article.publishedAt)].filter(Boolean).join(" · "))),
    body);

  item.append(details, el("p", { className: "actions" },
    article.url ? el("a", { href: article.url, target: "_blank", rel: "noopener noreferrer" }, "Open original") : null,
    starButton, readButton));
  return item;
}

async function renderArticles(current) {
  const sub = current.kind === "feed" ? state.subscriptions.find((s) => s.feedId === current.feedId) : null;
  if (current.kind === "feed" && !sub) {
    view.replaceChildren(el("p", { className: "empty" }, "You are not subscribed to this feed."));
    return;
  }
  const heading = current.kind === "feed" ? sub.title : current.kind === "starred" ? "Starred" : "All articles";
  const list = el("div", { className: "articles" });
  const more = el("button", { type: "button", className: "more", hidden: true }, "Load more");
  const shown = [];
  let cursor = null;

  const query = () => {
    const q = new URLSearchParams();
    if (current.kind === "feed") q.set("feed", current.feedId);
    if (current.kind === "starred") q.set("starred", "1");
    else if (state.unreadOnly) q.set("unread", "1");
    if (cursor) q.set("cursor", cursor);
    return `/api/articles?${q}`;
  };
  const loadPage = async () => {
    more.disabled = true;
    const page = await attempt(() => api("GET", query()));
    more.disabled = false;
    if (!page) return;
    shown.push(...page.articles);
    list.append(...page.articles.map(articleItem));
    cursor = page.nextCursor;
    more.hidden = !cursor;
    if (!shown.length) list.replaceChildren(el("p", { className: "empty" }, emptyMessage(current)));
  };
  more.addEventListener("click", loadPage);

  const tools = el("div", { className: "tools" });
  if (current.kind !== "starred") {
    tools.append(
      el("label", {}, el("input", {
        type: "checkbox", checked: state.unreadOnly,
        on: { change: (e) => { state.unreadOnly = e.target.checked; localStorage.setItem("unreadOnly", state.unreadOnly ? "1" : "0"); render(); } },
      }), " Unread only"),
      el("button", {
        type: "button",
        on: {
          click: async () => {
            // Mark read only up to the newest article on screen, per feed.
            const newest = new Map();
            for (const a of shown) newest.set(a.feedId, Math.max(newest.get(a.feedId) ?? 0, a.id));
            const feeds = current.kind === "feed" ? [current.feedId] : state.subscriptions.filter((s) => s.unread).map((s) => s.feedId);
            const done = await attempt(() => Promise.all(feeds.map((feedId) =>
              api("POST", `/api/subscriptions/${feedId}/read`, current.kind === "feed" && newest.has(feedId) ? { throughId: newest.get(feedId) } : {}))));
            if (done) await refresh();
          },
        },
      }, "Mark all read"));
  }
  if (current.kind === "feed") {
    tools.append(
      el("button", {
        type: "button",
        on: {
          click: async () => {
            const result = await attempt(() => api("POST", `/api/subscriptions/${current.feedId}/refresh`));
            if (!result) return;
            if (result.queued) showStatus("Refresh queued. New articles appear within a minute.");
            else if (result.reason === "recently_fetched") showStatus(`Fetched recently. Try again in ${Math.ceil(result.retryAfter / 60)} min.`);
            else showStatus("This feed cannot be refreshed right now.");
          },
        },
      }, "Refresh"),
      el("button", {
        type: "button", className: "danger",
        on: {
          click: async () => {
            if (!confirm(`Unsubscribe from “${sub.title}”?`)) return;
            if ((await attempt(() => api("DELETE", `/api/subscriptions/${current.feedId}`))) === undefined) return;
            location.hash = "#/all";
            await refresh();
          },
        },
      }, "Unsubscribe"));
  }

  const header = el("header", { className: "view-header" }, el("h1", {}, heading), tools);
  const notice = sub?.lastError ? el("p", { className: "notice" }, `The last fetch of this feed failed: ${sub.lastError}`) : null;
  view.replaceChildren(...[header, notice, list, more].filter(Boolean));
  await loadPage();
}

function emptyMessage(current) {
  if (current.kind === "starred") return "No starred articles yet.";
  if (!state.subscriptions.length) return "Add a feed to get started.";
  return state.unreadOnly ? "Nothing unread." : "No articles yet. New feeds are fetched within a minute.";
}

// ---- admin -----------------------------------------------------------------

async function renderAdmin() {
  if (state.me.role !== "admin") {
    view.replaceChildren(el("p", { className: "empty" }, "Only admins can manage people."));
    return;
  }
  const data = await attempt(() => api("GET", "/api/admin/users"));
  if (!data) return;
  const rows = data.users.map((u) =>
    el("tr", {},
      el("td", {}, u.email),
      el("td", {}, u.role),
      el("td", {}, u.disabled ? "Disabled" : u.firstLoginAt ? "Active" : "Invited"),
      el("td", {}, `${u.subscriptions} of ${u.maxSubscriptions ?? state.me.quota.subscriptions.limit}`),
      el("td", {}, u.id === state.me.id ? null : el("button", {
        type: "button",
        on: { click: async () => { if (await attempt(() => api("PATCH", `/api/admin/users/${u.id}`, { disabled: !u.disabled }))) renderAdmin(); } },
      }, u.disabled ? "Enable" : "Disable"))));

  const email = el("input", { id: "invite-email", type: "email", required: true, placeholder: "name@example.com", autocomplete: "off" });
  const form = el("form", {
    className: "invite",
    on: {
      submit: async (e) => {
        e.preventDefault();
        const invited = await attempt(() => api("POST", "/api/admin/users", { email: email.value }));
        if (!invited) return;
        showStatus(`Invited ${invited.email}. They can log in now.`);
        renderAdmin();
      },
    },
  }, el("label", { htmlFor: "invite-email" }, "Invite by email"), email, el("button", { type: "submit" }, "Invite"));

  view.replaceChildren(
    el("header", { className: "view-header" }, el("h1", {}, "People")),
    form,
    el("table", {},
      el("thead", {}, el("tr", {}, ...["Email", "Role", "Status", "Feeds", ""].map((h) => el("th", { scope: "col" }, h)))),
      el("tbody", {}, ...rows)));
}

// ---- wiring ----------------------------------------------------------------

async function render() {
  renderSidebar();
  const current = route();
  if (current.kind === "admin") await renderAdmin();
  else await renderArticles(current);
}

async function refresh() {
  if (await attempt(loadSidebar)) await render();
}

document.getElementById("add-feed").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = e.target.elements.url;
  const sub = await attempt(() => api("POST", "/api/subscriptions", { url: input.value }));
  if (!sub) return;
  input.value = "";
  showStatus("Subscribed. Articles appear within a minute.");
  await attempt(loadSidebar);
  if (location.hash === `#/feed/${sub.feedId}`) render();
  else location.hash = `#/feed/${sub.feedId}`;
});

window.addEventListener("hashchange", render);

loadSidebar().then(render, (err) => {
  view.replaceChildren(el("p", { className: "empty" }, err instanceof ApiError ? err.message : "Could not load the reader."));
});
