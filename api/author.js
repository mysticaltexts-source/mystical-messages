// GET /author/:slug — the author page: bio, profiles and every article she wrote.
import { listAllArticles, page, esc, fmtDate, jsonLdScript, send, notFoundHtml, authorPerson, AUTHOR, AUTHOR_PATH, AUTHOR_URL, SITE, SITE_NAME } from "./_lib/blog.js";

export default async function handler(req, res) {
  const url = new URL(req.url, SITE);
  const slug = (url.searchParams.get("slug") || "").trim();
  if (slug !== AUTHOR.slug) return send(res, 404, notFoundHtml(), "public, s-maxage=60");

  // Every article is credited to this author. If the blog can't be reached, the bio still shows.
  let articles = [];
  try {
    ({ articles } = await listAllArticles());
  } catch (e) {
    console.error("author page: could not load articles", e.message);
  }

  const list = articles.length
    ? `<h2>Articles by ${esc(AUTHOR.name)}</h2>
      <ul class="post-list">${articles
        .map(
          (a) => `<li><a class="title" href="/blog/${encodeURIComponent(a.slug)}">${esc(a.title)}</a>
          ${fmtDate(a.published) ? `<p class="meta">${esc(fmtDate(a.published))}</p>` : ""}</li>`
        )
        .join("")}</ul>`
    : "";

  const head = jsonLdScript({
    "@context": "https://schema.org",
    "@type": "ProfilePage",
    url: AUTHOR_URL,
    name: `${AUTHOR.name}, founder of Mystical Texts LLC`,
    isPartOf: { "@type": "WebSite", "@id": `${SITE}/#website`, name: SITE_NAME, url: `${SITE}/` },
    mainEntity: authorPerson(),
    breadcrumb: {
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home", item: `${SITE}/` },
        { "@type": "ListItem", position: 2, name: "Blog", item: `${SITE}/blog` },
        { "@type": "ListItem", position: 3, name: AUTHOR.name, item: AUTHOR_URL },
      ],
    },
  });

  const html = page({
    title: `${AUTHOR.name}, founder of Mystical Texts LLC | ${SITE_NAME}`,
    description: `${AUTHOR.name} is the founder of Mystical Texts LLC and the parent behind Mystical Messages. She reviews every article on the Mystical Messages blog.`,
    path: AUTHOR_PATH,
    ogType: "profile",
    extraHead: head,
    showBlogLink: articles.length > 0,
    body: `<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> › <a href="/blog">Blog</a> › <span aria-current="page">${esc(AUTHOR.name)}</span></nav>
  <main>
    <div class="author-head">
      <img class="author-photo" src="/founder.webp" alt="${esc(AUTHOR.name)}, founder of Mystical Texts LLC" width="112" height="112"/>
      <div>
        <h1>${esc(AUTHOR.name)}</h1>
        <p class="author-role">${esc(AUTHOR.jobTitle)}</p>
      </div>
    </div>
    <div class="author-body">
      <p>${esc(AUTHOR.name)} is the founder of Mystical Texts LLC, the company behind Mystical Messages. She is a parent who's passionate about creating magical childhoods.</p>

      <h2>Why she built Mystical Messages</h2>
      <p>“My daughter lost her tooth on a Tuesday night. No cash. Not a single dollar bill in the house.”</p>
      <p>“All I kept thinking was: I wish the Tooth Fairy could just send her a message. That one moment planted a seed, and from it, Mystical Messages grew.”</p>
      <p>For six years before Mystical Messages existed, she sent these messages by hand from her own phone or her husband's while she worked out a better way.</p>

      <h2>Find her online</h2>
      <p><a href="${esc(AUTHOR.sameAs[0])}" rel="me noopener" target="_blank">Facebook</a> · Mystical Messages on <a href="https://www.tiktok.com/@mysticaltexts" rel="noopener" target="_blank">TikTok</a> and <a href="https://www.instagram.com/mysticaltexts" rel="noopener" target="_blank">Instagram</a> · Email <a href="mailto:melissa@mysticaltexts.com">melissa@mysticaltexts.com</a></p>

      ${list}

      <h2>How the blog is written</h2>
      <p>Articles on the Mystical Messages blog are drafted with AI assistance. ${esc(AUTHOR.name)} reviews each one before it is published.</p>
    </div>
  </main>`,
  });
  send(res, 200, html);
}
