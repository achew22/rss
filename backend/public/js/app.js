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

/** Thrown when the server asks for a sign-in; `url` starts it. */
class SignInRequired extends ApiError {
  constructor(message, url) {
    super(message);
    this.url = url;
  }
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (res.status === 401 && data?.signIn) throw new SignInRequired(data.message, data.signIn);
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

// Requests still in flight when the page is reloaded or closed fail; that
// is not an error worth reporting.
let leaving = false;
window.addEventListener("pagehide", () => { leaving = true; });
window.addEventListener("beforeunload", () => { leaving = true; });
window.addEventListener("pageshow", () => { leaving = false; });

/** Runs an action and reports its failure to the user. */
async function attempt(action) {
  try {
    return await action();
  } catch (err) {
    if (leaving) return undefined;
    // The session ended while the page was open.
    if (err instanceof SignInRequired) {
      renderSignIn(err.url);
      return undefined;
    }
    showStatus(err instanceof ApiError ? err.message : "Something went wrong. Try again.", true);
    if (!(err instanceof ApiError)) console.error(err);
    return undefined;
  }
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const formatDate = (seconds) => dateFormat.format(new Date(seconds * 1000));

// ---- state and routing -----------------------------------------------------

const state = {
  me: null,
  subscriptions: [],
  unreadOnly: localStorage.getItem("unreadOnly") === "1",
  // Expanded: every article is shown in full and is marked read when it is
  // scrolled past. Otherwise the list shows titles that open on demand.
  expanded: localStorage.getItem("expanded") !== "0",
};
const view = document.getElementById("view");

function route() {
  // Profiles have real addresses (/profile/<email>); every other view is a hash under "/".
  const profile = /^\/profile\/([^/]+)$/.exec(location.pathname);
  if (profile && !location.hash) {
    try {
      return { kind: "profile", email: decodeURIComponent(profile[1]).toLowerCase() };
    } catch {
      return { kind: "profile", email: "" };
    }
  }
  const [, kind, id] = location.hash.split("/");
  if (kind === "feed" && Number(id) > 0) return { kind: "feed", feedId: Number(id) };
  if (kind === "folder" && id) {
    try {
      return { kind: "folder", folder: decodeURIComponent(id) };
    } catch {
      return { kind: "all" };
    }
  }
  if (kind === "starred" || kind === "admin" || kind === "broken" || kind === "system") return { kind };
  return { kind: "all" };
}

async function loadSidebar() {
  const [me, subs] = await Promise.all([api("GET", "/api/me"), api("GET", "/api/subscriptions")]);
  state.me = me;
  state.subscriptions = subs.subscriptions;
  renderSidebar();
  return true;
}

// ---- feed health -----------------------------------------------------------

const isBroken = (s) => s.status === "broken" || s.status === "gone";

/** The stored fetch error in words a reader can act on. */
function explainError(s) {
  const error = s.lastError ?? "";
  const http = /^HTTP (\d{3})$/.exec(error);
  const code = http ? Number(http[1]) : null;
  if (s.status === "gone" || code === 410) return "The site says this feed was removed for good. It is no longer checked.";
  if (code === 404) return "No feed at this address (404). It was probably moved or deleted.";
  if (code === 401 || code === 403) return `The site refuses to serve this feed to the reader (${code}).`;
  if (code === 429) return "The site says it is being asked too often (429). It will be tried again later.";
  if (code >= 500) return `The site's server returned an error (${code}).`;
  if (code) return `The site answered with an unexpected status (${code}).`;
  if (error === "Not an RSS, Atom or JSON feed") return "This address returns something that is not a feed, usually a web page.";
  if (error.startsWith("Invalid XML")) return "The feed's XML is malformed and could not be read.";
  if (error.startsWith("Timed out")) return "The site took too long to answer.";
  if (error.startsWith("Feed is larger")) return "The feed is too large to fetch.";
  if (error.startsWith("Fetch did not complete")) return "The feed could not be processed. It may be too large.";
  return error ? `The fetch failed: ${error}.` : "The fetch failed.";
}

/** One sentence on the feed's health for the feed page, or null when it is fine. */
function healthNotice(s) {
  if (s.status === "pending") return "This feed has not been fetched yet. A large import can take up to an hour to work through.";
  if (s.status === "ok") return null;
  const since = s.lastSuccessAt ? `It last worked on ${formatDate(s.lastSuccessAt)}.` : "It has never been fetched successfully.";
  if (s.status === "gone") return `${explainError(s)} ${since} Use Refresh to check it once more.`;
  const tries = `${s.consecutiveFailures} failed ${s.consecutiveFailures === 1 ? "try" : "tries"} in a row`;
  const next = s.nextFetchAt ? ` Next try: ${formatDate(s.nextFetchAt)}.` : "";
  return `${s.status === "broken" ? "This feed is broken." : "The last fetch failed."} ${explainError(s)} ${since} (${tries}.)${next}`;
}

const folderHref = (name) => `#/folder/${encodeURIComponent(name)}`;
const collapsedFolders = new Set(JSON.parse(localStorage.getItem("collapsedFolders") || "[]"));

/** Category names in display order. */
function folderNames() {
  return [...new Set(state.subscriptions.map((s) => s.folder).filter(Boolean))].sort((x, y) => x.localeCompare(y, undefined, { sensitivity: "base" }));
}

/** Subscriptions in the order the sidebar shows them: unfiled feeds, then each category. */
function sidebarOrder() {
  const of = (folder) => state.subscriptions.filter((s) => (s.folder ?? null) === folder);
  return [...of(null), ...folderNames().flatMap(of)];
}

function renderSidebar() {
  const current = route();
  // `warning` is the text read out and shown on hover for the broken marker.
  const link = (href, label, count, active, { title = null, warning = null, className = null } = {}) =>
    el("a", { href, title, className, "aria-current": active ? "page" : null },
      warning ? el("span", { className: "broken-mark", role: "img", "aria-label": warning, title: warning }, "!") : null,
      el("span", { className: "label" }, label),
      count ? el("span", { className: "count", "aria-label": `${count} unread` }, String(count)) : null);
  const feedLink = (s) =>
    el("li", {}, link(`#/feed/${s.feedId}`, s.title, s.unread, current.kind === "feed" && current.feedId === s.feedId, {
      warning: isBroken(s) ? `Broken: ${explainError(s)}` : null,
      className: isBroken(s) ? "broken" : null,
      title: s.status === "failing" ? `Last fetch failed: ${explainError(s)}` : s.status === "pending" ? "Not fetched yet" : null,
    }));
  const brokenCount = state.subscriptions.filter(isBroken).length;
  const unreadIn = (subs) => subs.reduce((sum, s) => sum + s.unread, 0);

  const items = [
    el("li", {}, link("#/all", "All articles", unreadIn(state.subscriptions), current.kind === "all")),
    el("li", {}, link("#/starred", "Starred", 0, current.kind === "starred")),
    brokenCount ? el("li", {}, el("a", { href: "#/broken", className: "broken", "aria-current": current.kind === "broken" ? "page" : null },
      el("span", { className: "label" }, "Broken feeds"),
      el("span", { className: "count", "aria-label": `${brokenCount} broken` }, String(brokenCount)))) : null,
    ...state.subscriptions.filter((s) => !s.folder).map(feedLink),
  ];
  for (const name of folderNames()) {
    const subs = state.subscriptions.filter((s) => s.folder === name);
    // A category stays open while one of its feeds is being viewed.
    const holdsCurrent = current.kind === "feed" && subs.some((s) => s.feedId === current.feedId);
    const details = el("details", {
      open: holdsCurrent || !collapsedFolders.has(name),
      on: {
        toggle: () => {
          if (details.open) collapsedFolders.delete(name);
          else collapsedFolders.add(name);
          localStorage.setItem("collapsedFolders", JSON.stringify([...collapsedFolders]));
        },
      },
    },
      el("summary", {}, link(folderHref(name), name, unreadIn(subs), current.kind === "folder" && current.folder === name, {
        warning: subs.some(isBroken) ? `${subs.filter(isBroken).length} broken in this category` : null,
      })),
      el("ul", {}, ...subs.map(feedLink)));
    items.push(el("li", { className: "folder" }, details));
  }
  if (state.me.role === "admin") {
    const waiting = state.me.pendingUsers;
    items.push(el("li", {}, el("a", { href: "#/admin", "aria-current": current.kind === "admin" ? "page" : null },
      el("span", { className: "label" }, "People"),
      waiting ? el("span", { className: "count", "aria-label": `${waiting} waiting for approval` }, String(waiting)) : null)));
    items.push(el("li", {}, link("#/system", "System", 0, current.kind === "system")));
  }
  document.getElementById("nav").replaceChildren(el("ul", {}, ...items.filter(Boolean)));

  const q = state.me.quota.subscriptions;
  const account = document.getElementById("account");
  account.textContent = `${state.me.email} · ${q.used} of ${q.limit} feeds`;
  if (current.kind === "profile") account.setAttribute("aria-current", "page");
  else account.removeAttribute("aria-current");
}

// ---- article list ----------------------------------------------------------

// Expanded view: how many articles' bodies are fetched together, starting
// at the one that comes near the window. Must not exceed the server's limit.
const READ_AHEAD = 10;

/** Resolves when the browser has spare time, or after 150 ms at the latest. */
const idlePeriod = () => new Promise((resolve) => {
  if (window.requestIdleCallback) requestIdleCallback(() => resolve(), { timeout: 150 });
  else setTimeout(resolve, 0);
});

// Per-item controls, and the actions of the view on screen, for keyboard use.
const controls = new WeakMap();
let activeView = null;

// The article last opened from the keyboard. Its top is kept at the top of
// the window, also after its content has loaded and changed the page height.
let alignedItem = null;

/** `scroll` is false, "nearest" (just bring it on screen) or "start" (put its top at the top of the window). */
function setCurrent(item, scroll = "nearest") {
  view.querySelector(".item.current")?.classList.remove("current");
  item.classList.add("current");
  alignedItem = scroll === "start" ? item : null;
  if (scroll) item.scrollIntoView({ block: scroll });
}

/** `watch`, when given, starts observing the item for the expanded view. */
function articleItem(article, watch) {
  const item = el("article", { className: `item${article.read ? "" : " unread"}` });
  const body = el("div", { className: "content" });
  let loaded = false;
  // In the expanded view the content is fetched only once the item is near
  // the window, so a page of 50 articles does not make 50 requests at once.
  let near = false;
  // Set when the reader marks the article unread by hand, so that scrolling
  // past it does not mark it read again.
  let keepUnread = false;

  const showBody = (contentHtml) => {
    loaded = true;
    // The only place feed HTML enters the page: always through the sanitizer.
    body.replaceChildren(sanitizeArticleHtml(contentHtml, article.url));
    if (!body.hasChildNodes()) body.textContent = "This article has no content in the feed.";
    if (alignedItem === item) item.scrollIntoView({ block: "start" });
  };
  const loadBody = async () => {
    if (loaded) return;
    loaded = true;
    body.textContent = "Loading…";
    const full = await attempt(() => api("GET", `/api/articles/${article.id}`));
    if (full) return showBody(full.contentHtml);
    loaded = false;
    body.textContent = "";
  };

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

  const readButton = el("button", { type: "button", on: { click: () => { keepUnread = article.read; setRead(!article.read); } } },
    article.read ? "Mark unread" : "Mark read");

  const details = el("details", {
    open: Boolean(watch),
    on: {
      toggle: async () => {
        if (!details.open) return;
        if (watch) {
          if (near) await loadBody();
          return;
        }
        await loadBody();
        if (loaded) setRead(true);
      },
    },
  },
    el("summary", {},
      el("span", { className: "title" }, article.title || "(untitled)"),
      el("span", { className: "meta" }, [article.feedTitle, article.author, formatDate(article.publishedAt)].filter(Boolean).join(" · "))),
    body);

  const original = article.url ? el("a", { href: article.url, target: "_blank", rel: "noopener noreferrer" }, "Open original") : null;
  item.append(details, el("p", { className: "actions" }, original, starButton, readButton));
  // On click, not on toggle: toggle events arrive late, and one from an
  // earlier keyboard move would take the selection back from a newer one.
  details.querySelector("summary").addEventListener("click", () => setCurrent(item, false));
  controls.set(item, {
    details, original, starButton, readButton,
    markRead: () => setRead(true),
    cameNear: () => { near = true; if (details.open) loadBody(); },
    // Reading ahead: the body arrives in a batch and is rendered before the
    // article is scrolled to.
    id: article.id,
    needsBody: () => !loaded,
    claimBody: () => { loaded = true; near = true; },
    releaseBody: () => { loaded = false; },
    showBody,
    scrolledPast: () => { if (!keepUnread) setRead(true); },
  });
  watch?.(item);
  return item;
}

/** Asks for a fetch now. Returns true when one was queued. */
async function requestRefresh(feedId) {
  const result = await attempt(() => api("POST", `/api/subscriptions/${feedId}/refresh`));
  if (!result) return false;
  if (result.queued) showStatus("Fetch queued. The result shows up within a minute.");
  else if (result.reason === "recently_fetched") showStatus(`Fetched recently. Try again in ${Math.ceil(result.retryAfter / 60)} min.`);
  else showStatus("This feed cannot be refreshed right now.");
  return Boolean(result.queued);
}

async function unsubscribeFrom(sub) {
  if (!confirm(`Unsubscribe from “${sub.title}”?`)) return false;
  return (await attempt(() => api("DELETE", `/api/subscriptions/${sub.feedId}`))) !== undefined;
}

/** Groups the stored fetch error into a few kinds, for filtering the broken feeds list. */
function problemKind(s) {
  const error = s.lastError ?? "";
  const code = Number(/^HTTP (\d{3})$/.exec(error)?.[1] ?? 0);
  if (s.status === "gone" || code === 410) return "Removed by the site";
  if (code === 404) return "Not found (404)";
  if (code === 401 || code === 403) return "Access refused";
  if (code === 429) return "Asked too often (429)";
  if (code >= 500) return "Server error";
  if (error === "Not an RSS, Atom or JSON feed") return "Not a feed";
  if (error.startsWith("Invalid XML")) return "Malformed feed";
  if (error.startsWith("Timed out")) return "Timed out";
  if (error.startsWith("Feed is larger") || error.startsWith("Fetch did not complete")) return "Too large";
  return "Other";
}

// The problem kind shown on the broken feeds page; kept while the page is re-rendered.
let brokenFilter = "";

async function renderBroken() {
  const broken = state.subscriptions.filter(isBroken);
  const header = el("header", { className: "view-header" }, el("h1", {}, "Broken feeds"));
  if (!broken.length) {
    view.replaceChildren(header, el("p", { className: "empty" }, "No broken feeds."));
    return;
  }
  const kinds = new Map();
  for (const s of broken) kinds.set(problemKind(s), (kinds.get(problemKind(s)) ?? 0) + 1);
  if (!kinds.has(brokenFilter)) brokenFilter = "";
  const listed = broken.filter((s) => !brokenFilter || problemKind(s) === brokenFilter);

  const selected = new Set();
  const boxes = new Map();
  const count = el("span", { className: "hint", role: "status" });
  const retryAll = el("button", { type: "button" }, "Retry selected");
  const removeAll = el("button", { type: "button", className: "danger" }, "Unsubscribe selected");
  const selectAll = el("input", { type: "checkbox", "aria-label": "Select all listed feeds" });
  const sync = () => {
    count.textContent = `${selected.size} of ${listed.length} selected`;
    retryAll.disabled = removeAll.disabled = selected.size === 0;
    selectAll.checked = selected.size === listed.length;
    selectAll.indeterminate = selected.size > 0 && selected.size < listed.length;
  };
  selectAll.addEventListener("change", () => {
    for (const s of listed) {
      if (selectAll.checked) selected.add(s);
      else selected.delete(s);
      boxes.get(s).checked = selectAll.checked;
    }
    sync();
  });

  retryAll.addEventListener("click", async () => {
    let queued = 0;
    let recent = 0;
    for (const s of selected) {
      let result;
      try {
        result = await api("POST", `/api/subscriptions/${s.feedId}/refresh`);
      } catch (err) {
        // Most likely the hourly limit on manual refreshes.
        showStatus(`Queued ${queued} of ${selected.size}. Stopped: ${err instanceof ApiError ? err.message : "the request failed"}.`, true);
        return;
      }
      if (result.queued) queued++;
      else if (result.reason === "recently_fetched") recent++;
    }
    showStatus(`Queued ${queued} feed${queued === 1 ? "" : "s"} for another try.${recent ? ` ${recent} were tried in the last 5 minutes and were skipped.` : ""} Reload in a minute to see the result.`);
  });

  removeAll.addEventListener("click", async () => {
    if (!confirm(`Unsubscribe from ${selected.size} feed${selected.size === 1 ? "" : "s"}? Their read and unread state is deleted; starred articles are kept.`)) return;
    let done = 0;
    for (const s of selected) {
      showStatus(`Unsubscribing ${done + 1} of ${selected.size}…`);
      if ((await attempt(() => api("DELETE", `/api/subscriptions/${s.feedId}`))) === undefined) break;
      done++;
    }
    if (done === selected.size) showStatus(`Unsubscribed from ${done} feed${done === 1 ? "" : "s"}.`);
    await refresh();
  });

  /** Subscribes to the corrected address, keeps the category, and drops the broken subscription. */
  const changeAddress = async (s, url) => {
    const created = await attempt(() => api("POST", "/api/subscriptions", { url }));
    if (!created) return;
    if (created.feedId === s.feedId) return showStatus("That is the address this feed already has.", true);
    if (s.folder && !created.folder) await attempt(() => api("PATCH", `/api/subscriptions/${created.feedId}`, { folder: s.folder }));
    if ((await attempt(() => api("DELETE", `/api/subscriptions/${s.feedId}`))) === undefined) return;
    showStatus(`Now following ${created.url} in place of the broken address. Its articles appear within a minute.`);
    await refresh();
  };

  const rows = listed.map((s) => {
    const box = el("input", {
      type: "checkbox", "aria-label": `Select ${s.title}`,
      on: { change: () => { if (box.checked) selected.add(s); else selected.delete(s); sync(); } },
    });
    boxes.set(s, box);
    const urlInput = el("input", { type: "text", inputMode: "url", value: s.url, required: true, "aria-label": `New address for ${s.title}`, autocomplete: "off" });
    const form = el("form", {
      className: "address-form", hidden: true,
      on: { submit: (e) => { e.preventDefault(); changeAddress(s, urlInput.value); } },
    }, urlInput, el("button", { type: "submit" }, "Save"), el("button", { type: "button", on: { click: () => { form.hidden = true; } } }, "Cancel"));
    return el("tr", {},
      el("td", {}, box),
      el("td", {},
        el("a", { href: `#/feed/${s.feedId}` }, s.title),
        s.folder ? el("span", { className: "hint" }, ` · ${s.folder}`) : null,
        el("div", { className: "feed-url" }, el("a", { href: s.url, target: "_blank", rel: "noopener noreferrer" }, s.url)),
        form),
      el("td", {}, explainError(s)),
      el("td", {}, s.lastSuccessAt ? formatDate(s.lastSuccessAt) : "Never"),
      el("td", { className: "row-actions" },
        el("button", { type: "button", on: { click: () => requestRefresh(s.feedId) } }, "Retry"),
        el("button", { type: "button", on: { click: () => { form.hidden = false; urlInput.focus(); urlInput.select(); } } }, "Change address"),
        el("button", { type: "button", className: "danger", on: { click: async () => { if (await unsubscribeFrom(s)) await refresh(); } } }, "Unsubscribe")));
  });

  const filter = el("select", { id: "broken-filter", on: { change: () => { brokenFilter = filter.value; render(); } } },
    el("option", { value: "" }, `All problems (${broken.length})`),
    ...[...kinds].sort((a, b) => b[1] - a[1]).map(([kind, n]) => el("option", { value: kind, selected: kind === brokenFilter }, `${kind} (${n})`)));

  sync();
  view.replaceChildren(
    header,
    el("p", { className: "hint" }, "These feeds have never been fetched successfully, have failed at least 3 times in a row, or were removed by their site. Failing feeds are retried less and less often, at most once a day."),
    el("div", { className: "bulk" },
      el("label", { htmlFor: "broken-filter" }, "Show"), filter,
      retryAll, removeAll, count),
    el("table", { className: "broken-table" },
      el("thead", {}, el("tr", {}, el("th", { scope: "col" }, selectAll), ...["Feed", "Problem", "Last worked", ""].map((h) => el("th", { scope: "col" }, h)))),
      el("tbody", {}, ...rows)));
}

async function renderArticles(current) {
  const sub = current.kind === "feed" ? state.subscriptions.find((s) => s.feedId === current.feedId) : null;
  if (current.kind === "feed" && !sub) {
    view.replaceChildren(el("p", { className: "empty" }, "You are not subscribed to this feed."));
    return;
  }
  const inFolder = current.kind === "folder" ? state.subscriptions.filter((s) => s.folder === current.folder) : null;
  if (inFolder && !inFolder.length) {
    view.replaceChildren(el("p", { className: "empty" }, "This category has no feeds."));
    return;
  }
  const heading = { feed: sub?.title, folder: current.folder, starred: "Starred", all: "All articles" }[current.kind];
  const list = el("div", { className: "articles" });
  const more = el("button", { type: "button", className: "more", hidden: true }, "Load more");
  const shown = [];
  let cursor = null;

  const query = () => {
    const q = new URLSearchParams();
    if (current.kind === "feed") q.set("feed", current.feedId);
    if (current.kind === "folder") q.set("folder", current.folder);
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
    list.append(...page.articles.map((a) => articleItem(a, watch)));
    cursor = page.nextCursor;
    more.hidden = !cursor;
    if (!shown.length) list.replaceChildren(el("p", { className: "empty" }, emptyMessage(current, sub)));
  };
  more.addEventListener("click", loadPage);

  /** Fetches, in one request, the bodies of `from` and the articles after it that are not loaded yet. */
  const readAhead = async (from) => {
    const items = [...list.children];
    const start = items.indexOf(from);
    if (start < 0) return;
    const wanted = items.slice(start, start + READ_AHEAD).map((i) => controls.get(i)).filter((c) => c?.needsBody());
    if (!wanted.length) return;
    wanted.forEach((c) => c.claimBody());
    const data = await attempt(() => api("GET", `/api/articles/bodies?ids=${wanted.map((c) => c.id).join(",")}`));
    const bodies = new Map((data?.articles ?? []).map((a) => [a.id, a.contentHtml]));
    for (const c of wanted) {
      if (!bodies.has(c.id)) {
        c.releaseBody(); // left out of the response or the request failed: asked for again later
        continue;
      }
      // Sanitizing and laying out a long article takes a few milliseconds.
      // One article per idle period keeps that work out of the scroll frames.
      await idlePeriod();
      c.showBody(bodies.get(c.id));
    }
    // Keep going while the article that started this is still near the window.
    if (data?.articles.length && wanted.some((c) => c.needsBody())) readAhead(from);
  };

  // Expanded view: three observers, all released when the view is replaced.
  let watch = null;
  const observers = [];
  if (state.expanded) {
    const observer = (callback, options) => {
      const o = new IntersectionObserver((entries) => entries.forEach(callback), options);
      observers.push(o);
      return o;
    };
    // An article that comes near the window triggers the fetch of the ones
    // after it, so their content is in place before they are reached.
    const nearby = observer((e) => { if (e.isIntersecting) readAhead(e.target); }, { rootMargin: "1500px 0px" });
    // Read once the whole article has gone above the top edge of the window,
    // but only if it was on screen first. An article that was never shown
    // (the window was already scrolled below it when it was added) is not read.
    const shown = new WeakSet();
    const passed = observer((e) => {
      if (e.isIntersecting) shown.add(e.target);
      else if (e.boundingClientRect.bottom <= 0 && shown.has(e.target)) controls.get(e.target)?.scrolledPast();
    });
    watch = (item) => { nearby.observe(item); passed.observe(item); };
    // Reaching the end of the list loads the next page.
    observer((e) => { if (e.isIntersecting && !more.hidden && !more.disabled) loadPage(); }, { rootMargin: "4000px 0px" }).observe(more);
  }

  const markAllRead = async () => {
    if (current.kind === "starred") return;
    // Mark read only up to the newest article on screen, per feed.
    const newest = new Map();
    for (const a of shown) newest.set(a.feedId, Math.max(newest.get(a.feedId) ?? 0, a.id));
    const feeds = current.kind === "feed" ? [current.feedId] : (inFolder ?? state.subscriptions).filter((s) => s.unread).map((s) => s.feedId);
    const done = await attempt(() => Promise.all(feeds.map((feedId) =>
      api("POST", `/api/subscriptions/${feedId}/read`, current.kind === "feed" && newest.has(feedId) ? { throughId: newest.get(feedId) } : {}))));
    if (done) await refresh();
  };
  activeView = { markAllRead, loadMore: async () => { if (cursor) await loadPage(); }, dispose: () => observers.forEach((o) => o.disconnect()) };

  const tools = el("div", { className: "tools" });
  tools.append(el("label", {}, el("input", {
    type: "checkbox", checked: state.expanded,
    on: { change: (e) => { state.expanded = e.target.checked; localStorage.setItem("expanded", state.expanded ? "1" : "0"); render(); } },
  }), " Expanded"));
  if (current.kind !== "starred") {
    tools.append(
      el("label", {}, el("input", {
        type: "checkbox", checked: state.unreadOnly,
        on: { change: (e) => { state.unreadOnly = e.target.checked; localStorage.setItem("unreadOnly", state.unreadOnly ? "1" : "0"); render(); } },
      }), " Unread only"),
      el("button", { type: "button", on: { click: () => markAllRead() } }, "Mark all read"));
  }
  if (current.kind === "feed") {
    const folderInput = el("input", { id: "feed-folder", type: "text", value: sub.folder ?? "", placeholder: "None", maxLength: 100, autocomplete: "off" });
    folderInput.setAttribute("list", "folder-names");
    tools.append(
      el("form", {
        className: "folder-form",
        on: {
          submit: async (e) => {
            e.preventDefault();
            const updated = await attempt(() => api("PATCH", `/api/subscriptions/${current.feedId}`, { folder: folderInput.value }));
            if (!updated) return;
            showStatus(updated.folder ? `Moved to “${updated.folder}”.` : "Removed from its category.");
            await refresh();
          },
        },
      },
        el("label", { htmlFor: "feed-folder" }, "Category"), folderInput,
        el("datalist", { id: "folder-names" }, ...folderNames().map((name) => el("option", { value: name }))),
        el("button", { type: "submit" }, "Move")));
    tools.append(
      el("button", {
        type: "button",
        on: {
          click: () => requestRefresh(current.feedId),
        },
      }, "Refresh"),
      el("button", {
        type: "button", className: "danger",
        on: {
          click: async () => {
            if (!(await unsubscribeFrom(sub))) return;
            location.hash = "#/all";
            await refresh();
          },
        },
      }, "Unsubscribe"));
  }

  const header = el("header", { className: "view-header" }, el("h1", {}, heading), tools);
  const health = sub ? healthNotice(sub) : null;
  const notice = health ? el("p", { className: sub.status === "pending" ? "notice pending" : "notice", role: "status" }, health) : null;
  // The space after the last article lets it be scrolled past, and so marked read.
  const spacer = state.expanded ? el("div", { className: "end-spacer" }, "End of the list.") : null;
  view.replaceChildren(...[header, notice, list, more, spacer].filter(Boolean));
  // A new list starts at its top, whatever the scroll position of the view before it.
  window.scrollTo(0, 0);
  await loadPage();
}

function emptyMessage(current, sub) {
  if (current.kind === "starred") return "No starred articles yet.";
  if (state.me.pendingApproval) return "Your account is waiting for approval. You can add feeds once an admin approves it.";
  if (!state.subscriptions.length) return "Add a feed to get started.";
  // A feed that has never been fetched has no articles; "Nothing unread" would be misleading.
  if (sub && !sub.lastSuccessAt) return sub.status === "pending" ? "No articles yet: waiting for the first fetch." : "No articles: this feed has never been fetched successfully.";
  return state.unreadOnly ? "Nothing unread." : "No articles yet. New feeds are fetched within a minute.";
}

// ---- signing in and out ----------------------------------------------------

const SIGN_IN_PROBLEMS = {
  failed: "Signing in did not work. Try again.",
  unverified: "Google has not verified that email address, so it cannot be used to sign in.",
  disabled: "This account is disabled.",
  closed: "Too many accounts are waiting for approval. Try again later.",
};

function renderSignIn(url) {
  activeView?.dispose();
  activeView = null;
  document.body.classList.add("signed-out");
  const problem = SIGN_IN_PROBLEMS[new URLSearchParams(location.search).get("signin")];
  statusEl.hidden = true;
  view.replaceChildren(
    el("div", { className: "sign-in" },
      el("h1", {}, "RSS Reader"),
      problem ? el("p", { className: "notice", role: "alert" }, problem) : null,
      el("p", {}, "Sign in to read your feeds. A new account can add feeds once an admin has approved it."),
      el("p", {}, el("a", { className: "button", href: url }, "Sign in with Google")),
      el("p", { className: "hint" }, el("a", { href: "/privacy" }, "Privacy policy"), " · ", el("a", { href: "/tos" }, "Terms of service"))));
}

async function signOut() {
  const res = await attempt(() => fetch("/auth/logout", { method: "POST" }));
  if (res?.ok) location.assign("/");
  else if (res) showStatus("Signing out did not work. Try again.", true);
}

// ---- profile ---------------------------------------------------------------

async function importOpmlFile(e) {
  const input = e.target;
  const file = input.files[0];
  if (!file) return;
  const result = await attempt(async () => {
    const res = await fetch("/api/opml", { method: "POST", headers: { "Content-Type": "text/x-opml" }, body: await file.text() });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(data?.message || `Import failed (${res.status})`);
    return data;
  });
  input.value = "";
  if (!result) return;
  const parts = [`Imported ${result.imported} of ${result.found} feeds.`];
  if (result.alreadySubscribed) parts.push(`${result.alreadySubscribed} already subscribed.`);
  if (result.overLimit) parts.push(`${result.overLimit} skipped: your limit is ${result.limit} feeds.`);
  if (result.invalidCount) parts.push(`${result.invalidCount} had an unusable address.`);
  if (result.imported) parts.push("Articles appear within a few minutes.");
  // Skipped feeds are a partial failure, so the message stays until dismissed by the next action.
  showStatus(parts.join(" "), Boolean(result.overLimit || result.invalidCount));
  await refresh();
}

/** Someone else's profile. Only an admin can see one; for anyone else it does not exist. */
async function renderOtherProfile(email, isLatest) {
  const row = (label, value) => el("tr", {}, el("th", { scope: "row" }, label), el("td", {}, value));
  const header = el("header", { className: "view-header" }, el("h1", {}, "Profile"));
  const missing = () => view.replaceChildren(header, el("p", { className: "empty" }, "There is no such profile."));
  if (state.me.role !== "admin") return missing();
  const data = await attempt(() => api("GET", "/api/admin/users"));
  if (!data || !isLatest()) return;
  const u = data.users.find((x) => x.email === email);
  if (!u) return missing();
  view.replaceChildren(
    header,
    el("table", { className: "profile" }, el("tbody", {},
      row("Email", u.email),
      row("Role", u.role === "admin" ? "Admin" : "Member"),
      row("Status", u.disabled ? "Disabled" : u.pendingApproval ? "Waiting for approval" : u.firstLoginAt ? "Active" : "Invited"),
      row("Feeds", `${u.subscriptions} of ${u.maxSubscriptions ?? "the default limit"}`))),
    el("p", {}, el("a", { href: "/#/admin" }, "Manage on the People page")));
}

async function renderProfile(email, isLatest) {
  const me = state.me;
  if (email !== me.email) return renderOtherProfile(email, isLatest);
  const q = me.quota;
  const row = (label, value) => el("tr", {}, el("th", { scope: "row" }, label), el("td", {}, value));
  const file = el("input", { id: "opml-file", type: "file", accept: ".opml,.xml,text/xml,text/x-opml,application/xml", on: { change: importOpmlFile } });
  view.replaceChildren(
    el("header", { className: "view-header" }, el("h1", {}, "Profile")),
    me.pendingApproval ? el("p", { className: "notice" }, "Your account is waiting for approval. You can add feeds once an admin approves it.") : null,
    el("table", { className: "profile" }, el("tbody", {},
      row("Email", me.email),
      row("Role", me.role === "admin" ? "Admin" : "Member"),
      row("Feeds", `${q.subscriptions.used} of ${q.subscriptions.limit}`),
      row("Feeds added this hour", `${q.subscribePerHour.used} of ${q.subscribePerHour.limit}`),
      row("Manual refreshes this hour", `${q.refreshPerHour.used} of ${q.refreshPerHour.limit}`),
      row("Imports this hour", `${q.importPerHour.used} of ${q.importPerHour.limit}`))),
    me.auth === "google" ? el("p", {}, el("button", { type: "button", on: { click: signOut } }, "Sign out")) : null,
    el("section", { className: "opml" },
      el("h2", {}, "Import and export"),
      el("p", { className: "hint" }, "OPML is the file format feed readers use to exchange subscription lists. Importing adds the feeds in the file, with their categories; feeds you already have are skipped."),
      el("p", {}, el("label", { htmlFor: "opml-file" }, "Import OPML"), " ", file),
      el("p", {}, el("a", { href: "/api/opml", download: "subscriptions.opml" }, "Export OPML"))));
}

// ---- admin -----------------------------------------------------------------

/** Per-person feed limit. An empty field means the default limit. */
function quotaForm(u) {
  const input = el("input", {
    type: "number", min: 0, max: 10000, step: 1, value: u.maxSubscriptions ?? "", placeholder: "Default",
    "aria-label": `Feed limit for ${u.email}`,
  });
  return el("form", {
    className: "quota-form",
    on: {
      submit: async (e) => {
        e.preventDefault();
        const maxSubscriptions = input.value.trim() === "" ? null : Number(input.value);
        const updated = await attempt(() => api("PATCH", `/api/admin/users/${u.id}`, { maxSubscriptions }));
        if (!updated) return;
        showStatus(maxSubscriptions === null ? `${u.email} now has the default feed limit.` : `${u.email} can now have ${maxSubscriptions} feeds.`);
        await refresh();
      },
    },
  }, input, el("button", { type: "submit" }, "Save"));
}

async function renderAdmin(isLatest) {
  if (state.me.role !== "admin") {
    view.replaceChildren(el("p", { className: "empty" }, "Only admins can manage people."));
    return;
  }
  const data = await attempt(() => api("GET", "/api/admin/users"));
  // The user may have navigated away while the list was loading.
  if (!data || !isLatest()) return;
  const rows = data.users.map((u) =>
    el("tr", {},
      el("td", {}, el("a", { href: `/profile/${encodeURIComponent(u.email).replaceAll("%40", "@")}` }, u.email)),
      el("td", {}, u.role),
      el("td", {}, u.disabled ? "Disabled" : u.pendingApproval ? "Waiting for approval" : u.firstLoginAt ? "Active" : "Invited"),
      el("td", {}, String(u.subscriptions)),
      el("td", {}, quotaForm(u)),
      el("td", { className: "row-actions" }, u.id === state.me.id ? null : u.pendingApproval && !u.disabled ? el("button", {
        type: "submit",
        on: {
          // Approving gives the default feed limit; the limit field sets another.
          click: async () => {
            if (!(await attempt(() => api("PATCH", `/api/admin/users/${u.id}`, { maxSubscriptions: null })))) return;
            showStatus(`Approved ${u.email}.`);
            await refresh();
          },
        },
      }, "Approve") : null, u.id === state.me.id ? null : el("button", {
        type: "button",
        on: { click: async () => { if (await attempt(() => api("PATCH", `/api/admin/users/${u.id}`, { disabled: !u.disabled }))) render(); } },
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
        render();
      },
    },
  }, el("label", { htmlFor: "invite-email" }, "Invite by email"), email, el("button", { type: "submit" }, "Invite"));

  view.replaceChildren(
    el("header", { className: "view-header" }, el("h1", {}, "People")),
    form,
    el("table", {},
      el("thead", {}, el("tr", {}, ...["Email", "Role", "Status", "Feeds", "Feed limit", ""].map((h) => el("th", { scope: "col" }, h)))),
      el("tbody", {}, ...rows)));
}

// ---- system status (admins) ------------------------------------------------

const STATE_TEXT = {
  ok: "OK",
  never: "No run recorded yet",
  late: "Late",
  failing: "Last run failed",
  stalled: "Stalled",
  errors: "Running, with errors",
};

const badge = (state) => el("span", { className: `state state-${state === "ok" ? "ok" : state === "never" ? "unknown" : "bad"}` }, STATE_TEXT[state] ?? state);

/** "3 min ago", "in 2 h". */
function relativeTime(seconds, now) {
  if (seconds == null) return "never";
  const diff = seconds - now;
  const abs = Math.abs(diff);
  const text = abs < 90 ? `${abs} s` : abs < 5400 ? `${Math.round(abs / 60)} min` : abs < 172800 ? `${Math.round(abs / 3600)} h` : `${Math.round(abs / 86400)} days`;
  return diff > 0 ? `in ${text}` : `${text} ago`;
}

const describeRun = (job, run) => {
  if (!run.ok) return `Failed: ${run.detail?.error ?? "unknown error"}`;
  const d = run.detail ?? {};
  if (job === "scheduler") return `${d.enqueued ?? 0} of ${d.due ?? 0} due feeds sent to the queue`;
  return `${d.articlesDeleted ?? 0} old articles and ${d.feedsDeleted ?? 0} unused feeds deleted`;
};

async function renderSystem(isLatest) {
  const data = await attempt(() => api("GET", "/api/admin/system"));
  if (!data || !isLatest()) return;
  const { now, queue, feeds } = data;
  const th = (h) => el("th", { scope: "col" }, h);
  const kv = (rows) => el("table", { className: "profile" }, el("tbody", {}, ...rows.map(([k, v]) => el("tr", {}, el("th", { scope: "row" }, k), el("td", {}, v)))));
  const time = (s) => (s == null ? "never" : `${relativeTime(s, now)} (${formatDate(s)})`);

  const jobs = data.jobs.map((j) => el("section", {},
    el("h2", {}, j.label, " ", badge(j.state)),
    kv([
      ["Schedule", j.every],
      ["Last run", j.last ? time(j.last.startedAt) : "none recorded"],
      ["Result", j.last ? describeRun(j.job, j.last) : "—"],
      ["Took", j.last ? `${j.last.durationMs} ms` : "—"],
    ]),
    j.runs.length > 1 ? el("details", {},
      el("summary", {}, `Last ${j.runs.length} runs`),
      el("table", {},
        el("thead", {}, el("tr", {}, th("Started"), th("Result"), th("Took"))),
        el("tbody", {}, ...j.runs.map((r) => el("tr", {},
          el("td", {}, formatDate(r.startedAt)), el("td", {}, describeRun(j.job, r)), el("td", {}, `${r.durationMs} ms`)))))) : null));

  const t = queue.last24h;
  const queueSection = el("section", {},
    el("h2", {}, "Queue workers ", badge(queue.state)),
    kv([
      ["Last feed fetched", time(feeds.lastFetchAt)],
      ["Waiting in the queue", `about ${queue.waiting}`],
      ["Sent to the queue, last 24 h", String(t.enqueued)],
      ["Fetched, last 24 h", `${t.processed} (${t.updated} with changes, ${t.notModified} unchanged, ${t.failed} failed, ${t.gone} gone)`],
      ["New articles, last 24 h", String(t.newArticles)],
      ["Average fetch", queue.averageFetchMs == null ? "—" : `${queue.averageFetchMs} ms`],
      ["Retried after a storage error", String(t.retried)],
      ["Given up on (dead-lettered)", String(t.deadLettered)],
    ]),
    el("p", { className: "hint" }, "“Waiting” is an estimate: what was sent minus what the workers have reported, counted per hour. Cloudflare does not tell the app the real queue length."),
    queue.hours.length ? el("details", {},
      el("summary", {}, "By hour"),
      el("table", {},
        el("thead", {}, el("tr", {}, ...["Hour", "Sent", "Fetched", "Failed", "New articles", "Retried", "Given up"].map(th))),
        el("tbody", {}, ...queue.hours.map((h) => el("tr", {},
          ...[formatDate(h.hour), h.enqueued, h.processed, h.failed, h.newArticles, h.retried, h.deadLettered].map((v) => el("td", {}, String(v)))))))) : null);

  const feedSection = el("section", {},
    el("h2", {}, "Feeds"),
    kv([
      ["Subscribed feeds", String(feeds.total)],
      ["Due now", `${feeds.due} (${feeds.overdue} overdue by more than 15 min)`],
      ["Next scheduled fetch", time(feeds.nextFetchAt)],
      ["Broken", String(feeds.broken)],
      ["Failing", String(feeds.failing)],
      ["Removed by their site", String(feeds.gone)],
      ["Not fetched yet", String(feeds.pending)],
    ]));

  view.replaceChildren(
    el("header", { className: "view-header" }, el("h1", {}, "System"),
      el("div", { className: "tools" }, el("button", { type: "button", on: { click: () => render() } }, "Reload"))),
    el("p", { className: "hint" }, `As of ${formatDate(now)}. Records are kept for 7 days.`),
    el("div", { className: "system" }, ...jobs, queueSection, feedSection));
}

// ---- wiring ----------------------------------------------------------------

let renderSeq = 0;

async function render() {
  // Renders can overlap (navigation during a slow load); only the newest
  // one may write to the page.
  const seq = ++renderSeq;
  renderSidebar();
  activeView?.dispose();
  activeView = null;
  const current = route();
  // For a member the People page does not exist: its address shows the timeline.
  if ((current.kind === "admin" || current.kind === "system") && state.me.role !== "admin") await renderArticles({ kind: "all" });
  else if (current.kind === "system") await renderSystem(() => seq === renderSeq);
  else if (current.kind === "admin") await renderAdmin(() => seq === renderSeq);
  else if (current.kind === "broken") await renderBroken();
  else if (current.kind === "profile") await renderProfile(current.email, () => seq === renderSeq);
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

// ---- keyboard shortcuts (after Google Reader) -------------------------------

const shortcutsDialog = document.getElementById("shortcuts");
document.getElementById("show-shortcuts").addEventListener("click", () => shortcutsDialog.showModal());

/** Moves the selection by `step` items; with `open`, shows that item and closes the previous one. */
async function moveSelection(step, open) {
  let items = [...view.querySelectorAll(".item")];
  const from = items.findIndex((i) => i.classList.contains("current"));
  let to = from + step;
  if (to >= items.length && activeView) {
    await activeView.loadMore();
    items = [...view.querySelectorAll(".item")];
  }
  to = Math.max(0, Math.min(to, items.length - 1));
  const target = items[to];
  if (!target) return;
  if (open) {
    // In the expanded view everything stays open and moving to an article reads it.
    if (!state.expanded && from >= 0 && from !== to) controls.get(items[from]).details.open = false;
    controls.get(target).details.open = true;
    if (state.expanded) controls.get(target).markRead();
  }
  // An opened article is read from its top, so it goes to the top of the
  // window; "nearest" would leave most of it below the bottom edge.
  setCurrent(target, open ? "start" : "nearest");
}

function goToFeed(step) {
  const subs = sidebarOrder();
  if (!subs.length) return;
  const current = route();
  const at = current.kind === "feed" ? subs.findIndex((s) => s.feedId === current.feedId) : -1;
  const next = at < 0 ? (step > 0 ? 0 : subs.length - 1) : (at + step + subs.length) % subs.length;
  location.hash = `#/feed/${subs[next].feedId}`;
}

let goPending = false;
let goTimer;

document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || shortcutsDialog.open || !state.me) return;
  const target = e.target;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target.isContentEditable) return;

  if (goPending) {
    goPending = false;
    clearTimeout(goTimer);
    const destination = { a: "#/all", s: "#/starred" }[e.key];
    if (destination) {
      e.preventDefault();
      location.hash = destination;
    }
    return;
  }

  const current = view.querySelector(".item.current");
  const c = current && controls.get(current);
  const actions = {
    j: () => moveSelection(1, true),
    k: () => moveSelection(-1, true),
    n: () => moveSelection(1, false),
    p: () => moveSelection(-1, false),
    o: () => c && (c.details.open = !c.details.open),
    s: () => c?.starButton.click(),
    m: () => c?.readButton.click(),
    v: () => c?.original?.click(),
    // A page cannot ask for a background tab directly. A click that carries
    // the modifier key the browser uses for "open in background tab" (Cmd on
    // macOS, Ctrl elsewhere) is the closest there is; the browser decides.
    b: () => {
      const mac = /Mac|iPhone|iPad/.test(navigator.platform);
      c?.original?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window, ctrlKey: !mac, metaKey: mac }));
    },
    r: () => refresh(),
    a: () => document.getElementById("feed-url").focus(),
    A: () => activeView?.markAllRead(),
    N: () => goToFeed(1),
    P: () => goToFeed(-1),
    g: () => { goPending = true; goTimer = setTimeout(() => (goPending = false), 1500); },
    "?": () => shortcutsDialog.showModal(),
  };
  // Enter toggles the selected item only when no button or link has focus,
  // so it never replaces a control's own activation.
  if (e.key === "Enter" && target === document.body) actions.Enter = actions.o;
  const action = actions[e.key];
  if (!action) return;
  e.preventDefault();
  action();
});

window.addEventListener("hashchange", () => {
  // The old profile address, and hash views opened from a profile page, belong under "/".
  if (location.hash === "#/profile") location.replace("/profile/me");
  else if (location.pathname !== "/") location.replace(`/${location.hash}`);
  else render();
});
if (location.hash === "#/profile") location.replace("/profile/me");

loadSidebar().then(render, (err) => {
  if (err instanceof SignInRequired) return renderSignIn(err.url);
  view.replaceChildren(el("p", { className: "empty" }, err instanceof ApiError ? err.message : "Could not load the reader."));
});
