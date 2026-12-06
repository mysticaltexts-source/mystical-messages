// GET /blog  (and /blog?page=2) — server-rendered article index, pulled live from HeyCatch.
import { listAllArticles, ORGANIZATION_LD, page, esc, fmtDate, fmtRead, jsonLdScript, send, notFoundHtml, errorHtml, SITE, SITE_NAME } from "./_lib/blog.js";

const PAGE_SIZE = 20;

export default async function handler(req, res) {
  try {
    const url = new URL(req.url, SITE);
    const pageNum = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
    const { articles, total } = await listAllArticles();
    const pages = Math.max(1, Math.ceil(articles.length / PAGE_SIZE));
    if (pageNum > pages) return send(res, 404, notFoundHtml(), "public, s-maxage=60");

    const slice = articles.slice((pageNum - 1) * PAGE_SIZE, pageNum * PAGE_SIZE);
    const path = pageNum > 1 ? `/blog?page=${pageNum}` : "/blog";
    const title = pageNum > 1 ? `Blog (page ${pageNum}) | ${SITE_NAME}` : `Blog | ${SITE_NAME}`;
    const description = "Tips and ideas for parents on keeping the magic of Santa, the Tooth Fairy and more alive with scheduled holiday texts.";

    const list = slice.length
      ? `<ul class="post-list">${slice
          .map(
            (a) => `<li><a class="title" href="/blog/${encodeURIComponent(a.slug)}">${esc(a.title)}</a>
          <p class="meta">${esc(fmtDate(a.published))}${a.read_time != null && fmtDate(a.published) ? " · " : ""}${esc(fmtRead(a.read_time))}</p></li>`
          )
          .join("")}</ul>`
      : `<p class="empty">No articles yet — check back soon.</p>`;

    const pager =
      pages > 1
        ? `<div class="pager"><span>${pageNum > 1 ? `<a rel="prev" href="${pageNum - 1 === 1 ? "/blog" : `/blog?page=${pageNum - 1}`}">← Newer</a>` : ""}</span><span>${
            pageNum < pages ? `<a rel="next" href="/blog?page=${pageNum + 1}">Older →</a>` : ""
          }</span></div>`
        : "";

    const head = [
      pageNum > 1 ? `<link rel="prev" href="${SITE}${pageNum - 1 === 1 ? "/blog" : `/blog?page=${pageNum - 1}`}"/>` : "",
      pageNum < pages ? `<link rel="next" href="${SITE}/blog?page=${pageNum + 1}"/>` : "",
      jsonLdScript({
        "@context": "https://schema.org",
        "@type": "WebPage",
        name: title,
        description,
        url: `${SITE}${path}`,
        isPartOf: { "@type": "WebSite", "@id": `${SITE}/#website`, name: SITE_NAME, url: `${SITE}/` },
        breadcrumb: {
          "@type": "BreadcrumbList",
          itemListElement: [
            { "@type": "ListItem", position: 1, name: "Home", item: `${SITE}/` },
            { "@type": "ListItem", position: 2, name: "Blog", item: `${SITE}/blog` },
          ],
        },
      }),
      jsonLdScript({
        "@context": "https://schema.org",
        "@type": "Blog",
        name: `${SITE_NAME} Blog`,
        url: `${SITE}/blog`,
        publisher: { "@type": "Organization", name: "Mystical Texts LLC", url: SITE },
        blogPost: slice.map((a) => ({
          "@type": "BlogPosting",
          headline: a.title,
          url: `${SITE}/blog/${encodeURIComponent(a.slug)}`,
          ...(a.published ? { datePublished: a.published } : {}),
          ...((a.updated || a.published) ? { dateModified: a.updated || a.published } : {}),
        })),
      }),
      jsonLdScript(ORGANIZATION_LD),
    ].join("\n  ");

    const html = page({
      title,
      description,
      path,
      extraHead: head,
      showBlogLink: total > 0,
      body: `<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> › <span aria-current="page">Blog</span></nav>
  <main>
    <div class="index-head"><p class="label">The Mystical Messages Blog</p><h1>Keep the magic going</h1></div>
    <p class="lead">The Mystical Messages blog is a collection of ideas and how-tos for parents who keep Santa, the Tooth Fairy and the Easter Bunny real at home.</p>
    ${list}
    ${pager}
  </main>`,
    });
    send(res, 200, html);
  } catch (e) {
    console.error("blog index error", e.message);
    send(res, 502, errorHtml(e.status || 502), "no-store");
  }
}
