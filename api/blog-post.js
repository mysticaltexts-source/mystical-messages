// GET /blog/:slug — one server-rendered article, pulled live from HeyCatch.
import { getArticle, articleJsonLd, articleTotal, cleanHtml, withToc, page, esc, fmtDate, fmtRead, langAttrs, jsonLdScript, send, notFoundHtml, errorHtml, SITE, SITE_NAME } from "./_lib/blog.js";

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
    const date = fmtDate(article.published);
    const read = fmtRead(article.read_time);
    const total = await articleTotal().catch(() => 1);

    const head = [
      jsonLdScript(article.jsonLd || articleJsonLd(article, `${SITE}${path}`)),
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
      <p class="post-meta">${esc(date)}${date && read ? " · " : ""}${esc(read)}</p>
      <div class="post-body">${body}</div>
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
