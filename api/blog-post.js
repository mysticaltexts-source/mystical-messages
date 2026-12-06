// GET /blog/:slug — one server-rendered article, pulled live from HeyCatch.
import { INTROS } from "./_lib/intros.js";
import { getArticle, articleJsonLd, authorPerson, AUTHOR, AUTHOR_PATH, articleTotal, cleanHtml, withToc, page, esc, fmtDate, fmtRead, langAttrs, jsonLdScript, send, notFoundHtml, errorHtml, SITE, SITE_NAME } from "./_lib/blog.js";

export default async function handler(req, res) {
  try {
    const url = new URL(req.url, SITE);
    const slug = (url.searchParams.get("slug") || "").trim();
    if (!slug) return send(res, 404, notFoundHtml(), "public, s-maxage=60");

    const article = await getArticle(slug);
    if (!article) return send(res, 404, notFoundHtml(), "public, s-maxage=60");

    // Canonical URL uses the article's own slug (the API also accepts ids).
    const canonicalSlug = article.slug || slug;
    const path = `/blog/${encodeURIComponent(canonicalSlug)}`;
    const body = withToc(cleanHtml(article.content_html || ""));
    const intro = INTROS[canonicalSlug] || INTROS[slug] || "";
    const date = fmtDate(article.published);
    const read = fmtRead(article.read_time);
    const total = await articleTotal().catch(() => 1);

    const head = [
      // Keep HeyCatch's own BlogPosting data when it sends one, but always credit the real author.
      jsonLdScript({ ...(article.jsonLd || articleJsonLd(article, `${SITE}${path}`)), author: authorPerson() }),
      article.published ? `<meta property="article:published_time" content="${esc(article.published)}"/>` : "",
      article.updated ? `<meta property="article:modified_time" content="${esc(article.updated)}"/>` : "",
    ].join("\n  ");

    const html = page({
      title: `${article.title} | ${SITE_NAME}`,
      description: article.meta_description || "",
      path,
      ogType: "article",
      extraHead: head,
      showBlogLink: total > 0,
      body: `<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> › <a href="/blog">Blog</a> › <span aria-current="page">${esc(article.title)}</span></nav>
  <main>
    <article${langAttrs(article.language)}>
      <h1>${esc(article.title)}</h1>
      <div class="post-meta">By <a href="${AUTHOR_PATH}" rel="author">${esc(AUTHOR.name)}</a>${date ? ` · ${esc(date)}` : ""}${read ? ` · ${esc(read)}` : ""}</div>
      <div class="post-body">${intro ? `<p>${esc(intro)}</p>` : ""}${body}</div>
      <p class="ai-note">This article was drafted with AI assistance and reviewed by <a href="${AUTHOR_PATH}">${esc(AUTHOR.name)}</a>, founder of Mystical Texts LLC.</p>
    </article>
    <a class="back" href="/blog">← All articles</a>
  </main>`,
    });
    send(res, 200, html);
  } catch (e) {
    console.error("blog post error", e.message);
    send(res, 502, errorHtml(e.status || 502), "no-store");
  }
}
