// Shared helpers for the /blog pages. Files in api/_lib are NOT deployed as their own endpoints.
// Articles are fetched live from HeyCatch on every (cached) request — nothing is copied into the database.
import sanitizeHtml from "sanitize-html";

export const SITE = "https://www.mysticaltexts.com";
export const SITE_NAME = "Mystical Messages";
const API_BASE = process.env.HEYCATCH_API_BASE || "https://api.heycatch.ai/v1";
const SITE_LANG = "en";
const RTL_LANGS = new Set(["ar", "he", "fa", "ur", "ps", "sd", "yi", "dv", "ku", "ug"]);

export const esc = (s = "") =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// ── HeyCatch API ──────────────────────────────────────────────────────────────
async function hc(path, params = {}, retried = false) {
  const key = process.env.HEYCATCH_API_KEY;
  if (!key) throw Object.assign(new Error("HEYCATCH_API_KEY is not set"), { status: 500 });
  const qs = new URLSearchParams({ ...params, key });
  const res = await fetch(`${API_BASE}${path}?${qs}`, { headers: { Accept: "application/json" } });
  if (res.status === 429 && !retried) {
    const wait = Math.min(Number(res.headers.get("retry-after")) || 1, 5);
    await new Promise((r) => setTimeout(r, wait * 1000));
    return hc(path, params, true);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw Object.assign(new Error(`HeyCatch ${res.status}`), { status: res.status });
  return res.json();
}

// Pages through /articles until we have `total` (or hit a safety cap).
export async function listAllArticles() {
  const limit = 50;
  let offset = 0;
  let total = Infinity;
  const articles = [];
  while (offset < total && offset < 5000) {
    const data = await hc("/articles", { limit, offset });
    if (!data) break;
    total = data.total ?? 0;
    articles.push(...(data.articles || []));
    if (!data.articles?.length) break;
    offset += limit;
  }
  return { articles, total: total === Infinity ? 0 : total };
}

// The single-article reply may wrap the article ({ article: {...} } or { data: {...} }).
// Unwrap it, then fill any missing fields from the list entry, which is known to render.
// Returns null (a 404) when there is no article text, so a blank page is never served.
export async function getArticle(slug) {
  const raw = await hc(`/articles/${encodeURIComponent(slug)}`);
  if (!raw) return null;
  let a = raw.article || raw.data?.article || raw.data || raw;
  if (Array.isArray(a)) a = a[0] || {};
  const content = a.content_html || a.html || a.content || a.body_html || a.body || "";
  let merged = { ...a, content_html: typeof content === "string" ? content : "" };
  if (!merged.title || !merged.published || !merged.slug) {
    const { articles } = await listAllArticles().catch(() => ({ articles: [] }));
    const listed = articles.find((x) => x.slug === slug || x.id === slug);
    if (listed) merged = { ...listed, ...Object.fromEntries(Object.entries(merged).filter(([, v]) => v != null && v !== "")) };
  }
  if (!String(merged.content_html || "").trim()) return null;
  return merged;
}

// Fallback BlogPosting JSON-LD, used when HeyCatch sends none of its own.
export function articleJsonLd(article, url) {
  const org = { "@type": "Organization", name: "Mystical Texts LLC", url: SITE, logo: { "@type": "ImageObject", url: `${SITE}/logo-round.webp` } };
  return {
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    headline: article.title,
    ...(article.meta_description ? { description: article.meta_description } : {}),
    author: authorPerson(),
    publisher: org,
    ...(article.published ? { datePublished: article.published } : {}),
    ...((article.updated || article.published) ? { dateModified: article.updated || article.published } : {}),
    mainEntityOfPage: { "@type": "WebPage", "@id": url },
    url,
    image: `${SITE}/og-card.jpg`,
  };
}

// The one author every blog post is credited to. She reviews each AI-assisted draft.
export const AUTHOR = {
  slug: "melissa-hipp",
  name: "Melissa Hipp",
  jobTitle: "Founder, Mystical Texts LLC",
  image: `${SITE}/founder.webp`,
  sameAs: ["https://www.facebook.com/melissa.hipp.3"],
};
export const AUTHOR_PATH = `/author/${AUTHOR.slug}`;
export const AUTHOR_URL = `${SITE}${AUTHOR_PATH}`;

// Person JSON-LD for the author, used as the author of every BlogPosting and on the author page.
export const authorPerson = () => ({
  "@type": "Person",
  "@id": `${AUTHOR_URL}#person`,
  name: AUTHOR.name,
  url: AUTHOR_URL,
  jobTitle: AUTHOR.jobTitle,
  image: AUTHOR.image,
  sameAs: AUTHOR.sameAs,
  worksFor: { "@type": "Organization", "@id": `${SITE}/#organization`, name: "Mystical Texts LLC", url: `${SITE}/` },
});

// Organization JSON-LD shared by the blog pages; matches the block on the homepage.
export const ORGANIZATION_LD = {
  "@context": "https://schema.org",
  "@type": "Organization",
  "@id": `${SITE}/#organization`,
  name: "Mystical Messages",
  legalName: "Mystical Texts LLC",
  url: `${SITE}/`,
  logo: `${SITE}/logo-round.webp`,
  email: "hello@mysticaltexts.com",
  sameAs: ["https://www.tiktok.com/@mysticaltexts", "https://www.instagram.com/mysticaltexts", "https://www.facebook.com/share/1TxxRNpwU1/"],
};

// Total count only (cheap) — used to decide whether to show the "Blog" nav link.
export async function articleTotal() {
  const data = await hc("/articles", { limit: 1, offset: 0 });
  return data?.total ?? 0;
}

// ── HTML sanitising ───────────────────────────────────────────────────────────
export function cleanHtml(html = "") {
  return sanitizeHtml(html, {
    allowedTags: [
      "h2", "h3", "h4", "p", "ul", "ol", "li", "a", "strong", "b", "em", "i", "u", "blockquote",
      "code", "pre", "br", "hr", "table", "thead", "tbody", "tr", "th", "td", "sup", "sub", "div", "span", "section",
      "details", "summary", "figure", "figcaption", "dl", "dt", "dd",
    ],
    allowedAttributes: { "*": ["id"], a: ["href", "title", "rel", "target"], th: ["colspan", "rowspan"], td: ["colspan", "rowspan"] },
    allowedSchemes: ["http", "https", "mailto", "tel"],
    allowProtocolRelative: false,
    // h1 is reserved for the page title; demote any stray h1 in the body.
    transformTags: {
      h1: "h2",
      a: (tag, attribs) => {
        const a = { ...attribs };
        if (a.target === "_blank") a.rel = "noopener noreferrer";
        return { tagName: "a", attribs: a };
      },
    },
  });
}

// Inserts a table of contents (links to every h2 that has an id, except FAQ)
// right after the "Key takeaways" list; falls back to before the first h2.
export function withToc(html) {
  const items = [];
  const re = /<h2\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/h2>/gi;
  let m;
  while ((m = re.exec(html))) {
    const text = m[2].replace(/<[^>]+>/g, "").trim();
    if (!text || /\b(faq|frequently asked)/i.test(text) || /^faq/i.test(m[1])) continue;
    items.push({ id: m[1], text });
  }
  if (items.length < 2) return html;
  const toc =
    `<nav class="toc" aria-label="Table of contents"><p class="toc-title">In this article</p><ul>` +
    items.map((i) => `<li><a href="#${esc(i.id)}">${i.text}</a></li>`).join("") +
    `</ul></nav>`;
  const tk = html.match(/<h[23][^>]*>[^<]*key takeaways[^<]*<\/h[23]>\s*(<ul[\s\S]*?<\/ul>)/i);
  if (tk) {
    const end = tk.index + tk[0].length;
    return html.slice(0, end) + toc + html.slice(end);
  }
  const first = html.search(/<h2\b/i);
  return first === -1 ? html : html.slice(0, first) + toc + html.slice(first);
}

// ── Formatting ────────────────────────────────────────────────────────────────
export function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return isNaN(d) ? "" : d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
}
export function fmtRead(rt) {
  if (rt == null || rt === "") return "";
  const n = typeof rt === "number" ? rt : parseInt(rt, 10);
  return Number.isFinite(n) && n > 0 ? `${n} min read` : String(rt);
}
export const langAttrs = (lang) => {
  if (!lang || lang.toLowerCase().split("-")[0] === SITE_LANG) return "";
  const base = lang.toLowerCase().split("-")[0];
  return ` lang="${esc(lang)}"${RTL_LANGS.has(base) ? ' dir="rtl"' : ""}`;
};

// JSON-LD must have "<" escaped so article text can never close the script tag.
export const jsonLdScript = (obj) =>
  `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, "\\u003c")}</script>`;

// ── Page shell (matches public/pricing: navy header, parchment body, gold accents) ──
export function page({ title, description, path, ogType = "website", extraHead = "", body, showBlogLink = true, noindex = false }) {
  const url = `${SITE}${path}`;
  return `<!DOCTYPE html>
<html lang="${SITE_LANG}">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>${esc(title)}</title>
  ${description ? `<meta name="description" content="${esc(description)}"/>` : ""}
  <link rel="canonical" href="${esc(url)}"/>
  ${noindex ? '<meta name="robots" content="noindex"/>' : ""}
  <meta property="og:type" content="${ogType}"/>
  <meta property="og:site_name" content="${SITE_NAME}"/>
  <meta property="og:title" content="${esc(title)}"/>
  ${description ? `<meta property="og:description" content="${esc(description)}"/>` : ""}
  <meta property="og:url" content="${esc(url)}"/>
  <meta property="og:image" content="${SITE}/og-card.jpg"/>
  <meta property="og:image:width" content="1200"/>
  <meta property="og:image:height" content="630"/>
  <meta name="twitter:card" content="summary_large_image"/>
  <script src="/mm-attribution.js" defer></script>
  <link rel="preconnect" href="https://fonts.googleapis.com"/>
  <link href="https://fonts.googleapis.com/css2?family=Cinzel+Decorative:wght@700;900&family=Playfair+Display:wght@700&family=Lora&family=DM+Sans:wght@400;600&display=swap" rel="stylesheet"/>
  <style>${CSS}</style>
  <script type="module">
    import { analytics } from 'https://esm.sh/@heycatch/sdk@0.8.5';
    analytics.init({ projectKey: 'hck_pk_ZzKUJUSLBhs6lLEyrB9WCHcDu0h-UjXQ', requestBatching: false });
  </script>
  ${extraHead}
</head>
<body>
  <header>
    <a href="/" class="logo">✦ <span>Mystical</span> Messages</a>
    <nav>
      <a href="/pricing" class="nav-link">Pricing</a>
      ${showBlogLink ? `<a href="/blog" class="nav-link${path.startsWith("/blog") ? " current" : ""}">Blog</a>` : ""}
      <a href="/login" class="sign-in-btn">Sign In</a>
    </nav>
  </header>
  ${body}
  <footer>
    © 2026 Mystical Texts LLC &nbsp;·&nbsp;
    <a href="/">Home</a>
    <a href="/pricing">Pricing</a>
    ${showBlogLink ? '<a href="/blog">Blog</a>' : ""}
    <a href="/login">Sign In</a>
    <a href="/terms">Terms of Service</a>
    <a href="/privacy">Privacy Policy</a>
    <a href="/sms-optin">SMS Consent &amp; Opt-In</a>
  </footer>
</body>
</html>`;
}

const CSS = `
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
body { background: #fdf8f0; color: #2c1e0f; font-family: 'DM Sans', sans-serif; }
header { background: #0d1b2a; padding: 18px 24px; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.logo { font-family: 'Cinzel Decorative', 'Playfair Display', serif; font-size: 16px; font-weight: 700; letter-spacing: 0.02em; color: #fdf8f0; text-decoration: none; white-space: nowrap; }
.logo span { color: #e8c97a; }
header nav { display: flex; align-items: center; gap: 18px; }
.nav-link { font-size: 13px; color: rgba(255,255,255,0.75); text-decoration: none; }
.nav-link.current { color: #e8c97a; font-weight: 600; }
.sign-in-btn { background: #d89a34; color: #20140a; font-size: 13px; font-weight: 600; padding: 8px 18px; border-radius: 8px; text-decoration: none; white-space: nowrap; }
.crumbs { max-width: 720px; margin: 0 auto; padding: 14px 24px; font-size: 13px; color: #8a7466; }
.crumbs a { color: #a86f1d; }
main { max-width: 720px; margin: 0 auto; padding: 32px 24px 72px; }
.label { font-size: 11px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; color: #c5852a; margin-bottom: 12px; text-align: center; }
h1 { font-family: 'Playfair Display', serif; font-size: 34px; font-weight: 700; line-height: 1.2; margin-bottom: 14px; }
.index-head h1 { text-align: center; }
.lead { font-family: 'Lora', serif; font-size: 16px; line-height: 1.75; color: #4a3728; text-align: center; max-width: 620px; margin: 0 auto 36px; }
.post-list { list-style: none; display: grid; gap: 14px; }
.post-list li { background: #fff9f0; border: 1px solid rgba(197,138,43,0.2); border-radius: 14px; padding: 18px 22px; }
.post-list a.title { font-family: 'Playfair Display', serif; font-size: 20px; font-weight: 700; color: #2c1e0f; text-decoration: none; line-height: 1.3; }
.post-list a.title:hover { color: #a86f1d; }
.meta { font-size: 13px; color: #8a7466; margin-top: 6px; }
.empty { text-align: center; font-family: 'Lora', serif; color: #4a3728; padding: 32px 0; }
.pager { display: flex; justify-content: space-between; margin-top: 28px; font-size: 14px; }
.pager a { color: #a86f1d; font-weight: 600; text-decoration: none; }
.post-meta { font-size: 13px; color: #8a7466; margin-bottom: 28px; }
.post-meta a { color: #a86f1d; font-weight: 600; text-decoration: none; }
.ai-note { font-size: 14px; color: #6b5646; font-style: italic; border-top: 1px solid rgba(197,138,43,0.2); padding-top: 16px; margin-top: 28px; }
.ai-note a { color: #a86f1d; }
.author-head { display: flex; gap: 20px; align-items: center; margin-bottom: 24px; }
.author-photo { width: 112px; height: 112px; border-radius: 50%; object-fit: cover; flex-shrink: 0; }
.author-role { font-size: 14px; color: #8a7466; margin-top: -6px; }
.author-body p { font-family: 'Lora', serif; font-size: 16.5px; line-height: 1.8; color: #3a2a1b; margin-bottom: 16px; }
.author-body h2 { font-family: 'Playfair Display', serif; font-size: 22px; color: #2c1e0f; margin: 32px 0 12px; }
.author-body a { color: #a86f1d; }
.author-body .meta { font-family: 'DM Sans', sans-serif; font-size: 13px; line-height: 1.4; color: #8a7466; margin: 6px 0 0; }
.post-body { font-family: 'Lora', serif; font-size: 16.5px; line-height: 1.8; color: #3a2a1b; }
.post-body h2 { font-family: 'Playfair Display', serif; font-size: 24px; color: #2c1e0f; margin: 36px 0 12px; line-height: 1.3; scroll-margin-top: 16px; }
.post-body h3 { font-family: 'Playfair Display', serif; font-size: 19px; color: #2c1e0f; margin: 26px 0 8px; }
.post-body p { margin-bottom: 16px; }
.post-body ul, .post-body ol { margin: 0 0 18px 1.3em; }
.post-body li { margin-bottom: 6px; }
.post-body a { color: #a86f1d; }
.post-body blockquote { border-left: 3px solid #c5852a; padding: 4px 0 4px 16px; margin: 0 0 18px; color: #4a3728; }
.post-body table { width: 100%; border-collapse: collapse; margin-bottom: 18px; font-size: 15px; display: block; overflow-x: auto; }
.post-body th, .post-body td { border: 1px solid rgba(197,138,43,0.25); padding: 8px 10px; text-align: left; }
.post-body th { background: #f6ead3; font-family: 'Playfair Display', serif; }
.post-body code { background: #f6ead3; padding: 1px 5px; border-radius: 4px; font-size: 0.9em; }
.post-body pre { background: #f6ead3; padding: 12px 14px; border-radius: 8px; overflow-x: auto; margin-bottom: 18px; }
.toc { background: #fff9f0; border: 1px solid rgba(197,138,43,0.2); border-radius: 12px; padding: 14px 20px; margin: 20px 0 8px; font-family: 'DM Sans', sans-serif; }
.toc-title { font-weight: 600; font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; color: #c5852a; margin-bottom: 8px; }
.toc ul { list-style: none; margin: 0; }
.toc li { margin-bottom: 4px; font-size: 15px; }
.toc a { color: #4a3728; text-decoration: none; }
.toc a:hover { color: #a86f1d; text-decoration: underline; }
.back { display: inline-block; margin-top: 36px; color: #a86f1d; font-weight: 600; text-decoration: none; font-size: 14px; }
footer { text-align: center; padding: 24px 16px; font-size: 13px; color: #9a8478; border-top: 1px solid rgba(197,138,43,0.15); margin-top: 24px; }
footer a { color: #c5852a; margin: 0 10px; text-decoration: none; }
footer a:hover { text-decoration: underline; }
@media (max-width: 560px) { h1 { font-size: 28px; } .nav-link { display: none; } .nav-link.current { display: inline; } }
`;

// ── Response helpers ──────────────────────────────────────────────────────────
// Cached at Vercel's edge for 2 minutes, then served stale while it refreshes in the background.
export const CACHE = "public, s-maxage=120, stale-while-revalidate=300";

export function send(res, status, html, cache = CACHE) {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", cache);
  res.end(html);
}

export function notFoundHtml() {
  return page({
    title: `Page not found | ${SITE_NAME}`,
    path: "/blog/not-found",
    noindex: true,
    showBlogLink: false,
    body: `<main><h1 style="text-align:center">This page isn't here.</h1><p class="empty"><a href="/blog">Back to the blog</a> · <a href="/">Home</a></p></main>`,
  });
}

export function errorHtml(status) {
  return page({
    title: `Blog unavailable | ${SITE_NAME}`,
    path: "/blog",
    noindex: true,
    showBlogLink: false,
    body: `<main><h1 style="text-align:center">The blog is taking a quick nap.</h1><p class="empty">Please try again in a minute. (${status})</p></main>`,
  });
}
