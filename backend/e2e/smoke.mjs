#!/usr/bin/env node
// End-to-end check of the new backend and frontend in a real browser.
// Starts a feed server (including a hostile feed), runs the Worker locally,
// and drives the UI. Run from the repo root: npm run test:backend:e2e
import { spawn, execFileSync } from "node:child_process";
import http from "node:http";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const FEED_PORT = 3077;
const APP_PORT = 8797;
const APP = `http://localhost:${APP_PORT}`;
const SHOTS = process.env.SMOKE_SCREENSHOT_DIR;
const state = mkdtempSync(path.join(tmpdir(), "rss-smoke-"));
const wrangler = ["wrangler", "--config", "backend/wrangler.toml"];

const hostileBody = [
  "<p>Safe <strong>paragraph</strong> with a <a href='/relative/link'>relative link</a>.</p>",
  "<script>window.__pwned = 'script'</script>",
  "<img src='/pixel.png' onerror=\"window.__pwned = 'onerror'\">",
  "<a href='javascript:window.__pwned=`href`' id='js-link'>js link</a>",
  "<iframe src='https://example.com/'></iframe>",
  "<form action='https://evil.example/'><input name='q'><button>go</button></form>",
  "<p style='position:fixed;inset:0;background:red' class='overlay'>styled</p>",
  "<svg><script>window.__pwned = 'svg'</script></svg>",
].join("");
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const feedXml = (title, items) => `<?xml version="1.0"?><rss version="2.0"><channel><title>${esc(title)}</title><link>http://localhost:${FEED_PORT}/</link>
${items.map((i) => `<item><title>${esc(i.title)}</title><link>http://localhost:${FEED_PORT}/posts/${i.slug}</link><guid>${i.slug}</guid><pubDate>${new Date(i.at).toUTCString()}</pubDate><description>${esc(i.body)}</description></item>`).join("")}
</channel></rss>`;
const now = Date.now();
const feeds = {
  "/news.xml": feedXml("Plain News", [
    { title: "First post", slug: "first", at: now - 3600e3, body: "<p>Hello from the first post.</p>" },
    { title: "Second post", slug: "second", at: now - 60e3, body: "<p>Hello from the second post.</p>" },
  ]),
  "/hostile.xml": feedXml("Hostile <b>Feed</b>", [
    { title: "<img src=x onerror=\"window.__pwned='title'\">Attack", slug: "attack", at: now - 30e3, body: hostileBody },
  ]),
};

const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

const failures = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`);
  if (!ok) failures.push(name);
};

// A worker left over from an earlier run would answer in place of the one
// started below and make the checks fail for reasons unrelated to the code.
if (await fetch(`http://localhost:${APP_PORT}/`).then(() => true, () => false)) {
  console.error(`Port ${APP_PORT} is already in use. Stop that process and run again.`);
  process.exit(2);
}

const feedServer = http.createServer((req, res) => {
  if (req.url === "/pixel.png") return res.writeHead(200, { "Content-Type": "image/png" }).end(PIXEL);
  if (req.url.startsWith("/posts/")) return res.writeHead(200, { "Content-Type": "text/html" }).end("<p>original article</p>");
  const body = feeds[req.url];
  res.writeHead(body ? 200 : 404, { "Content-Type": "application/rss+xml" }).end(body ?? "");
}).listen(FEED_PORT);

execFileSync("npx", [...wrangler, "d1", "migrations", "apply", "rss", "--local", "--persist-to", state], { stdio: "ignore", env: { ...process.env, CI: "1" } });
const worker = spawn("npx", [...wrangler, "dev", "--port", String(APP_PORT), "--persist-to", state,
  "--var", "DEV_USER_EMAIL:owner@example.com", "--var", "ALLOW_PRIVATE_HOSTS:true"], { stdio: "ignore", detached: true });

async function waitFor(fn, what, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    try { if (await fn()) return; } catch { /* not ready */ }
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

let browser;
try {
  await waitFor(async () => (await fetch(`${APP}/api/me`)).ok, "the worker");
  // CHROMIUM_PATH selects a browser other than the one Playwright downloads.
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: SHOTS ? 2 : 1 });
  const problems = [];
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  // Chrome reports the hostile feed's inline handlers to the console when the
  // sanitizer parses them in its inert document. That report is the policy
  // working, not a handler running, so it is not counted as a problem.
  const expectedNoise = /inline event handler violates/;
  page.on("console", (m) => { if (m.type() === "error" && !expectedNoise.test(m.text())) problems.push(`console: ${m.text()}`); });
  page.on("dialog", (d) => d.accept());
  const requests = [];
  page.on("request", (r) => requests.push(r.url()));
  const shot = async (name) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };

  const res = await page.goto(APP);
  check("serves a Content-Security-Policy with Trusted Types", /require-trusted-types-for 'script'/.test(res.headers()["content-security-policy"] ?? ""));
  await page.getByText("Add a feed to get started.").waitFor();
  check("first login is the admin", (await page.locator("#account").textContent()).startsWith("owner@example.com"));

  // Subscribe to both feeds through the UI.
  for (const feed of ["news.xml", "hostile.xml"]) {
    await page.getByLabel("Add a feed").fill(`http://localhost:${FEED_PORT}/${feed}`);
    await page.getByRole("button", { name: "Subscribe", exact: true }).click();
    await waitFor(async () => (await page.locator("#feed-url").inputValue()) === "", "the subscribe form to clear");
  }
  // The queue consumer fetches them; reload until articles are in.
  await waitFor(async () => {
    await page.goto(`${APP}/#/all`);
    await page.reload();
    await page.locator(".view-header").waitFor();
    return (await page.locator(".item").count()) === 3;
  }, "fetched articles");
  check("timeline lists articles from both feeds, newest first",
    JSON.stringify(await page.locator(".item .title").allTextContents()) === JSON.stringify(["Attack", "Second post", "First post"]),
    JSON.stringify(await page.locator(".item .title").allTextContents()));
  check("feed titles are shown as text, not markup", await page.getByRole("link", { name: /Hostile Feed/ }).count() === 1 && await page.locator("nav b").count() === 0);
  check("sidebar shows unread counts", (await page.locator("nav a", { hasText: "All articles" }).locator(".count").textContent()) === "3");
  check("no stray text is rendered between the header and the list", (await page.locator("#view").evaluate((v) => [...v.childNodes].filter((n) => n.nodeType === 3).length)) === 0);
  check("the subscribe form fits inside the sidebar", await page.evaluate(() => document.querySelector(".sidebar").scrollWidth <= document.querySelector(".sidebar").clientWidth));
  await shot("1-timeline");

  // Expanded view is the default: articles are shown in full and are marked
  // read once they have been scrolled past.
  check("articles are expanded by default", (await page.getByLabel("Expanded").isChecked())
    && (await page.locator(".item details").evaluateAll((all) => all.every((d) => d.open))));
  await page.locator(".item .content strong").first().waitFor();
  await page.waitForTimeout(500);
  check("expanded hostile article runs no script", (await page.evaluate(() => window.__pwned)) === undefined);
  check("article bodies are fetched together, ahead of reading",
    requests.some((u) => /\/api\/articles\/bodies\?ids=\d+,\d+/.test(u)) && !requests.some((u) => /\/api\/articles\/\d+$/.test(u)),
    requests.filter((u) => u.includes("/api/articles/")).join(" "));
  await waitFor(async () => (await page.locator(".item .content").evaluateAll((all) => all.every((c) => c.hasChildNodes()))), "every article to be rendered");
  check("all articles are rendered before they are scrolled to", true);
  check("showing an article does not mark it read", (await page.locator(".item.unread").count()) === 3);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await waitFor(async () => (await page.locator(".item.unread").count()) === 0
    && (await page.locator("nav a", { hasText: "All articles" }).locator(".count").count()) === 0, "scrolled-past articles to be marked read");
  check("scrolling past articles marks them read", true);
  // An article marked unread by hand stays unread when scrolled past again.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator(".item").first().getByRole("button", { name: "Mark unread" }).click();
  await waitFor(async () => (await page.locator(".item.unread").count()) === 1, "mark unread");
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(800);
  check("an article marked unread by hand stays unread", (await page.locator(".item.unread").count()) === 1);
  await shot("1b-expanded");

  // Opening a view while the window is scrolled far down must not mark its
  // articles read. The window is at the bottom here; the articles are made
  // unread again on the server, then another view is opened.
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.evaluate(async () => {
    const { articles } = await (await fetch("/api/articles")).json();
    for (const a of articles) {
      await fetch(`/api/articles/${a.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ read: false }) });
    }
  });
  check("the window is scrolled down before the view changes", (await page.evaluate(() => scrollY)) > 200);
  await page.getByRole("link", { name: /Plain News/ }).click();
  await page.getByRole("heading", { name: "Plain News" }).waitFor();
  await waitFor(async () => (await page.locator(".item").count()) === 2, "the feed's articles");
  await page.waitForTimeout(1000);
  check("a view opened from a scrolled-down page starts at the top", (await page.evaluate(() => scrollY)) === 0);
  check("opening a view does not mark its articles read", (await page.locator(".item.unread").count()) === 2);
  await page.goto(`${APP}/#/all`);

  // The checks below use the list view, starting from three unread articles.
  await page.evaluate(async () => {
    const { articles } = await (await fetch("/api/articles")).json();
    for (const a of articles) {
      await fetch(`/api/articles/${a.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ read: false }) });
    }
    window.scrollTo(0, 0);
  });
  await page.reload();
  await page.getByLabel("Expanded").uncheck();
  await waitFor(async () => (await page.locator(".item.unread").count()) === 3
    && (await page.locator(".item details").evaluateAll((all) => all.every((d) => !d.open))), "the list view");
  check("the list view shows closed articles", true);

  // Open the hostile article.
  const hostile = page.locator(".item").first();
  await hostile.locator("summary").click();
  await hostile.locator(".content p").first().waitFor();
  await page.waitForTimeout(500); // give any injected handler time to fire
  const content = hostile.locator(".content");
  check("no injected script ran", (await page.evaluate(() => window.__pwned)) === undefined, String(await page.evaluate(() => window.__pwned)));
  check("script, iframe, form, svg and style are removed",
    (await content.locator("script, iframe, form, input, button, svg, style, [style], [class], [id], [onerror]").count()) === 0,
    await content.innerHTML());
  check("javascript: link loses its href", (await content.getByText("js link").getAttribute("href")) === null);
  check("safe markup is kept", (await content.locator("strong").textContent()) === "paragraph");
  const rel = content.getByRole("link", { name: "relative link" });
  check("relative links resolve against the article and open safely",
    (await rel.getAttribute("href")) === `http://localhost:${FEED_PORT}/relative/link` && (await rel.getAttribute("target")) === "_blank" && (await rel.getAttribute("rel")) === "noopener noreferrer");
  check("images load lazily without a referrer", (await content.locator("img").getAttribute("referrerpolicy")) === "no-referrer" && (await content.locator("img").getAttribute("loading")) === "lazy");
  check("no request went to the form or iframe targets", !requests.some((u) => u.includes("evil.example") || u.startsWith("https://example.com")));
  await waitFor(async () => !(await hostile.getAttribute("class")).includes("unread"), "the article to be marked read");
  check("opening an article marks it read", (await page.locator("nav a", { hasText: "All articles" }).locator(".count").textContent()) === "2");
  await shot("2-hostile-article-sanitized");

  // Star, then check the Starred view.
  await hostile.getByRole("button", { name: /Star/ }).click();
  await hostile.getByRole("button", { name: "★ Starred" }).waitFor();
  await page.getByRole("link", { name: "Starred" }).click();
  await page.getByRole("heading", { name: "Starred" }).waitFor();
  await waitFor(async () => (await page.locator(".item").count()) === 1, "the starred list");
  check("starred view lists the starred article", true);

  // Unread-only filter and mark all read in a feed.
  await page.getByRole("link", { name: /Plain News/ }).click();
  await page.getByRole("heading", { name: "Plain News" }).waitFor();
  await waitFor(async () => (await page.locator(".item").count()) === 2, "the feed's articles");
  await page.getByRole("button", { name: "Mark all read" }).click();
  await waitFor(async () => (await page.locator(".item.unread").count()) === 0 && (await page.locator("nav a", { hasText: "Plain News" }).locator(".count").count()) === 0, "mark all read");
  check("mark all read clears the feed's unread count", true);
  await page.getByLabel("Unread only").check();
  await page.getByText("Nothing unread.").waitFor();
  check("unread-only filter hides read articles", true);
  await page.getByLabel("Unread only").uncheck();

  // Manual refresh inside the cooldown is refused with a message.
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.getByText(/Fetched recently/).waitFor();
  check("refresh inside the cooldown is refused", true);

  // Invite a user.
  await page.getByRole("link", { name: "People" }).click();
  await page.getByLabel("Invite by email").fill("friend@example.com");
  await page.getByRole("button", { name: "Invite" }).click();
  await page.getByRole("cell", { name: "friend@example.com" }).waitFor();
  check("admin can invite a user", (await page.getByRole("row", { name: /friend@example.com/ }).textContent()).includes("Invited"));
  const friendRow = page.getByRole("row", { name: /friend@example.com/ });
  await friendRow.getByLabel("Feed limit for friend@example.com").fill("5");
  await friendRow.getByRole("button", { name: "Save" }).click();
  await page.getByText("friend@example.com can now have 5 feeds.").waitFor();
  await waitFor(async () => (await page.getByLabel("Feed limit for friend@example.com").inputValue()) === "5", "the saved limit");
  check("admin can change a person's feed limit", true);
  await shot("3-people");

  // System page. The local test server runs no crons, so no run is recorded.
  await page.getByRole("link", { name: "System" }).click();
  await page.getByRole("heading", { name: "Queue workers" }).waitFor();
  check("the system page shows crons, queue workers and feeds",
    (await page.getByRole("heading", { level: 2 }).allTextContents()).map((t) => t.split(" ")[0]).join() === "Feed,Daily,Queue,Feeds"
      && /Fetched, last 24 h\s*[1-9]/.test(await page.locator(".system").innerText()), await page.locator(".system").innerText());
  await shot("8-system");

  // OPML: export downloads the current subscriptions; importing a file adds feeds.
  check("OPML controls are not in the sidebar", (await page.locator(".sidebar").getByText(/OPML/).count()) === 0);
  await page.locator("#account").click();
  await page.getByRole("heading", { name: "Profile" }).waitFor();
  check("the profile page shows the account", (await page.getByRole("row", { name: /Email/ }).textContent()).includes("owner@example.com"));
  check("/profile/me redirects to the address with the user's email", new URL(page.url()).pathname === "/profile/owner@example.com", page.url());
  check("the profile page keeps the Content-Security-Policy", /require-trusted-types-for/.test((await (await page.request.get(page.url())).headers())["content-security-policy"] ?? ""));
  await page.goto(`${APP}/profile/friend@example.com`);
  await page.getByRole("row", { name: /Status/ }).waitFor();
  check("an admin can open another person's profile", (await page.getByRole("row", { name: /Email/ }).textContent()).includes("friend@example.com"));
  await page.goto(`${APP}/profile/nobody%40example.com`);
  await page.getByText("There is no such profile.").waitFor();
  check("an unknown profile address says so", true);
  await page.goto(`${APP}/profile/me`);
  await page.getByRole("heading", { name: "Profile" }).waitFor();
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Export OPML" }).click()]);
  const exported = (await (await download.createReadStream()).toArray()).join("");
  check("OPML export downloads the subscriptions", download.suggestedFilename() === "subscriptions.opml"
    && exported.includes(`xmlUrl="http://localhost:${FEED_PORT}/news.xml"`) && exported.includes('text="Hostile Feed"'), exported);
  await page.getByLabel("Import OPML").setInputFiles({
    name: "feeds.opml", mimeType: "text/x-opml",
    buffer: Buffer.from(`<?xml version="1.0"?><opml version="2.0"><body>
      <outline text="Existing" xmlUrl="http://localhost:${FEED_PORT}/news.xml"/>
      <outline text="Folder"><outline text="Imported &lt;i&gt;Feed&lt;/i&gt;" xmlUrl="http://localhost:${FEED_PORT}/imported.xml"/></outline>
      <outline text="Bad" xmlUrl="ftp://example.com/feed"/></body></opml>`),
  });
  await page.getByText("Imported 1 of 3 feeds. 1 already subscribed. 1 had an unusable address.").waitFor();
  await page.getByRole("link", { name: "Imported Feed" }).waitFor();
  check("OPML import adds new feeds and reports the rest", true);

  // Categories: the import put "Imported Feed" in "Folder"; move another feed there.
  const folder = page.locator("nav .folder", { hasText: "Folder" });
  check("imported categories appear in the sidebar with their feeds", await folder.getByRole("link", { name: "Imported Feed" }).count() === 1);
  await page.getByRole("link", { name: /Plain News/ }).click();
  await page.getByRole("heading", { name: "Plain News" }).waitFor();
  await page.getByLabel("Category").fill("Folder");
  await page.getByRole("button", { name: "Move" }).click();
  await folder.getByRole("link", { name: /Plain News/ }).waitFor();
  check("a feed can be moved into a category", true);
  await folder.getByRole("link", { name: /^Folder/ }).click();
  await page.getByRole("heading", { name: "Folder" }).waitFor();
  await waitFor(async () => (await page.locator(".item").count()) === 2, "the category's articles");
  check("a category view lists only its feeds' articles", (await page.locator(".item .meta").allTextContents()).every((m) => m.startsWith("Plain News")));
  await folder.locator("summary").click({ position: { x: 4, y: 10 } });
  check("a category collapses and stays collapsed after reload", !(await folder.locator("details").evaluate((d) => d.open)));
  // The toggle event that saves the state fires after the click returns.
  await waitFor(() => page.evaluate(() => (localStorage.getItem("collapsedFolders") ?? "").includes("Folder")), "the collapsed state to be saved");
  await page.reload();
  await page.locator("nav .folder").first().waitFor();
  check("collapsed state persists", !(await page.locator("nav .folder details").first().evaluate((d) => d.open)));
  await page.locator("nav .folder summary").first().click({ position: { x: 4, y: 10 } });
  await shot("4-categories");
  await page.getByRole("link", { name: /Plain News/ }).click();
  await page.getByLabel("Category").fill("");
  await page.getByRole("button", { name: "Move" }).click();
  await page.getByText("Removed from its category.").waitFor();
  check("a feed can be removed from its category", true);

  // Keyboard shortcuts.
  await page.goto(`${APP}/#/all`);
  await waitFor(async () => (await page.locator(".item").count()) === 3, "the timeline");
  const isCurrent = (i) => page.locator(".item").nth(i).evaluate((n) => n.classList.contains("current"));
  const isOpen = (i) => page.locator(".item").nth(i).locator("details").evaluate((d) => d.open);
  await page.keyboard.press("j");
  check("j opens the first article", (await isCurrent(0)) && (await isOpen(0)));
  await page.keyboard.press("j");
  check("j again opens the next and closes the previous", (await isCurrent(1)) && (await isOpen(1)) && !(await isOpen(0)));
  // In a short window, the opened article's top must be brought to the top edge.
  await page.setViewportSize({ width: 1200, height: 260 });
  await page.keyboard.press("j");
  await page.locator(".item").nth(2).locator(".content").getByText(/./).first().waitFor();
  const top = await page.locator(".item").nth(2).evaluate((n) => n.getBoundingClientRect().top);
  const canScroll = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight - scrollY);
  check("j scrolls the opened article to the top of the window", (top >= 0 && top < 20) || canScroll < 1, `top=${top} canScroll=${canScroll}`);
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.keyboard.press("k");
  await page.keyboard.press("k");
  check("k goes back", (await isCurrent(0)) && (await isOpen(0)) && !(await isOpen(1)));
  await page.keyboard.press("n");
  check("n selects the next without opening it", (await isCurrent(1)) && !(await isOpen(1)));
  await page.keyboard.press("o");
  check("o opens the selected article", await isOpen(1));
  const second = page.locator(".item").nth(1);
  await page.keyboard.press("s");
  await second.getByRole("button", { name: "★ Starred" }).waitFor();
  await page.keyboard.press("s");
  await second.getByRole("button", { name: "☆ Star" }).waitFor();
  check("s stars and unstars the selected article", true);
  await page.keyboard.press("m");
  await second.getByRole("button", { name: "Mark read" }).waitFor();
  check("m toggles read", true);
  const [popup] = await Promise.all([page.waitForEvent("popup"), page.keyboard.press("v")]);
  await popup.waitForURL(/\/posts\//, { timeout: 5000 }).catch(() => {});
  check("v opens the original in a new tab", popup.url().includes("/posts/"), popup.url());
  // Whether the tab stays in the background is up to the browser and cannot be observed here.
  const [popup2] = await Promise.all([page.context().waitForEvent("page"), page.keyboard.press("b")]);
  await popup2.waitForURL(/\/posts\//, { timeout: 5000 }).catch(() => {});
  check("b opens the original in another tab", popup2.url().includes("/posts/"), popup2.url());
  await popup2.close();
  await popup.close();
  await page.keyboard.press("g");
  await page.keyboard.press("s");
  await page.getByRole("heading", { name: "Starred" }).waitFor();
  await page.keyboard.press("g");
  await page.keyboard.press("a");
  await page.getByRole("heading", { name: "All articles" }).waitFor();
  check("g then s / g then a switch views", true);
  await page.keyboard.press("Shift+N");
  await waitFor(async () => /#\/feed\/\d+/.test(page.url()), "Shift+N to open a feed");
  check("Shift+N goes to a feed", true);
  await page.keyboard.press("?");
  await page.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor();
  await page.keyboard.press("j"); // ignored while the dialog is open
  await page.getByRole("button", { name: "Close" }).click();
  check("? shows the shortcut list", !(await page.locator("#shortcuts").evaluate((d) => d.open)));
  await page.keyboard.press("a");
  check("a focuses the add-feed field", await page.locator("#feed-url").evaluate((n) => n === document.activeElement));
  const before = page.url();
  await page.keyboard.type("jgs");
  check("typing in a field does not trigger shortcuts", page.url() === before && (await page.locator("#feed-url").inputValue()) === "jgs");
  await page.locator("#feed-url").fill("");
  await page.locator("h1").click();
  await page.goto(`${APP}/#/all`);
  await waitFor(async () => (await page.locator(".item.unread").count()) > 0, "unread items");
  await page.keyboard.press("Shift+A");
  await waitFor(async () => (await page.locator(".item.unread").count()) === 0, "Shift+A to mark all read");
  check("Shift+A marks all read", true);

  // A feed whose address returns 404 is shown as broken.
  await page.locator("#feed-url").fill(`http://localhost:${FEED_PORT}/missing.xml`);
  await page.getByRole("button", { name: "Subscribe", exact: true }).click();
  // Let the page finish its own reload of the sidebar before reloading it here.
  await page.locator("nav a", { hasText: "missing.xml" }).waitFor();
  await waitFor(async () => {
    await page.reload();
    await page.locator("nav ul").first().waitFor();
    return (await page.getByRole("link", { name: /Broken feeds/ }).count()) === 1;
  }, "the failed fetch to be recorded");
  const brokenLink = page.locator("nav a.broken", { hasText: "missing.xml" });
  check("a broken feed is marked in the sidebar", (await brokenLink.locator(".broken-mark").getAttribute("aria-label")).startsWith("Broken: No feed at this address"));
  await page.getByRole("link", { name: /Broken feeds/ }).click();
  await page.getByRole("heading", { name: "Broken feeds" }).waitFor();
  const brokenRow = page.getByRole("row", { name: /missing\.xml/ });
  check("the broken feeds page explains the problem", (await brokenRow.textContent()).includes("No feed at this address (404)") && (await brokenRow.textContent()).includes("Never"));
  // Cleanup tools: filter by problem, select, and correct an address.
  check("the problem filter counts each kind", (await page.getByLabel("Show").locator("option").allTextContents()).includes("Not found (404) (1)"));
  check("bulk actions are off until something is selected", await page.getByRole("button", { name: "Unsubscribe selected" }).isDisabled());
  await page.getByLabel("Select all listed feeds").check();
  check("select all selects the listed feeds", (await page.getByText(/^\d+ of \d+ selected$/).textContent()).startsWith("1 of 1")
    && await page.getByRole("button", { name: "Retry selected" }).isEnabled());
  await shot("5-broken");
  await brokenRow.getByRole("button", { name: "Change address" }).click();
  await brokenRow.getByLabel(/New address for/).fill(`http://localhost:${FEED_PORT}/moved.xml`);
  await brokenRow.getByRole("button", { name: "Save" }).click();
  await page.getByText(/in place of the broken address/).waitFor();
  await waitFor(async () => (await page.locator("nav a", { hasText: "missing.xml" }).count()) === 0
    && (await page.locator("nav a", { hasText: "moved.xml" }).count()) === 1, "the sidebar to show the new address");
  check("changing the address replaces the broken subscription", true);
  // moved.xml does not exist either, so it shows up as broken; put the original back for the checks below.
  await waitFor(async () => {
    await page.reload();
    await page.locator("nav ul").first().waitFor();
    return (await page.getByRole("row", { name: /moved\.xml/ }).count()) === 1;
  }, "the replacement to be fetched");
  await page.getByLabel("Select all listed feeds").check();
  await page.getByRole("button", { name: "Unsubscribe selected" }).click();
  await page.getByText("No broken feeds.").waitFor();
  check("bulk unsubscribe removes the selected feeds", (await page.getByRole("link", { name: /Broken feeds/ }).count()) === 0);
  await page.locator("#feed-url").fill(`http://localhost:${FEED_PORT}/missing.xml`);
  await page.getByRole("button", { name: "Subscribe", exact: true }).click();
  await page.locator("nav a", { hasText: "missing.xml" }).waitFor();
  await waitFor(async () => {
    await page.reload();
    await page.locator("nav ul").first().waitFor();
    return (await page.getByRole("link", { name: /Broken feeds/ }).count()) === 1;
  }, "the failed fetch to be recorded again");
  await page.getByRole("link", { name: /Broken feeds/ }).click();
  await page.getByRole("heading", { name: "Broken feeds" }).waitFor();
  await brokenRow.getByRole("link", { name: /missing\.xml/ }).first().click();
  await page.getByText(/This feed is broken\. No feed at this address/).waitFor();
  await page.getByText("No articles: this feed has never been fetched successfully.").waitFor();
  check("a broken feed's page says it is broken, not that nothing is unread", true);
  await page.getByRole("button", { name: "Unsubscribe" }).click();
  await waitFor(async () => (await page.getByRole("link", { name: /Broken feeds/ }).count()) === 0, "the broken feed to go");
  check("the broken feeds entry disappears when none are left", true);

  // Unsubscribe.
  await page.getByRole("link", { name: /Plain News/ }).click();
  await page.getByRole("button", { name: "Unsubscribe" }).click();
  await waitFor(async () => (await page.locator("nav a", { hasText: "Plain News" }).count()) === 0, "unsubscribe");
  check("unsubscribe removes the feed", true);

  check("no page errors", problems.length === 0, problems.join(" | "));

  // Signed out (Google sign-in mode): the API answers 401 with the sign-in address.
  const anon = await browser.newContext();
  const page3 = await anon.newPage();
  const errors3 = [];
  page3.on("pageerror", (e) => errors3.push(e.message));
  await page3.route("**/api/**", (r) => r.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "unauthenticated", message: "Sign in to continue", signIn: "/auth/login" }) }));
  await page3.goto(`${APP}/?signin=disabled`);
  const signInLink = page3.getByRole("link", { name: "Sign in with Google" });
  await signInLink.waitFor();
  check("a signed-out visitor gets a sign-in link and the reason the last attempt failed",
    (await signInLink.getAttribute("href")) === "/auth/login" && (await page3.getByRole("alert").textContent()) === "This account is disabled."
      && !(await page3.locator(".sidebar").isVisible()) && errors3.length === 0, errors3.join(" | "));
  if (SHOTS) await page3.screenshot({ path: `${SHOTS}/6-sign-in.png` });
  // The policy pages are public documents linked from the sign-in page and from Google's consent screen.
  for (const [path, heading] of [["/privacy", "Privacy policy"], ["/tos", "Terms of service"]]) {
    const res = await page3.goto(APP + path);
    check(`${path} is served`, res.status() === 200 && (await page3.getByRole("heading", { level: 1 }).textContent()) === heading && errors3.length === 0);
  }
  if (SHOTS) await page3.screenshot({ path: `${SHOTS}/7-tos.png` });
  // Installing as an app needs a manifest the page links to, with icons that load.
  await page3.goto(`${APP}/`);
  const manifestHref = await page3.locator('link[rel="manifest"]').getAttribute("href");
  const manifestRes = await page3.request.get(APP + manifestHref);
  const manifest = await manifestRes.json();
  const iconResults = await Promise.all(manifest.icons.map((icon) => page3.request.get(APP + icon.src)));
  check("the web app manifest and its icons are served",
    manifestRes.status() === 200 && manifest.display === "standalone" && manifest.start_url === "/"
      && manifest.icons.some((icon) => icon.sizes === "192x192") && manifest.icons.some((icon) => icon.sizes === "512x512")
      && iconResults.every((r) => r.status() === 200 && r.headers()["content-type"] === "image/png")
      && errors3.length === 0, errors3.join(" | "));
  await anon.close();

  // The sanitizer must hold on its own: repeat the hostile article with the
  // Content-Security-Policy switched off.
  const bare = await browser.newContext({ bypassCSP: true });
  const page2 = await bare.newPage();
  const errors2 = [];
  page2.on("pageerror", (e) => errors2.push(e.message));
  await page2.goto(`${APP}/#/starred`);
  // A new browser context starts in the expanded view, so the article is already shown.
  await page2.locator(".item .content p").first().waitFor();
  await page2.waitForTimeout(500);
  check("without the CSP, the sanitizer alone stops every injected script",
    (await page2.evaluate(() => window.__pwned)) === undefined && errors2.length === 0
      && (await page2.locator(".content").locator("script, iframe, form, svg, [onerror], [style]").count()) === 0,
    `${await page2.evaluate(() => window.__pwned)} ${errors2.join(" | ")}`);
  await bare.close();
} catch (err) {
  check(`run completed (${err.message})`, false);
} finally {
  await browser?.close();
  try { process.kill(-worker.pid); } catch { /* already gone */ }
  feedServer.close();
  rmSync(state, { recursive: true, force: true });
}
console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nAll checks passed");
process.exit(failures.length ? 1 : 0);
