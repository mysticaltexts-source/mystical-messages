// GET /sitemap.xml — your existing pages plus /blog and every /blog/{slug} (lastmod from `updated`).
import { listAllArticles, esc, SITE } from "./_lib/blog.js";

const STATIC = ["/", "/pricing", "/privacy", "/terms", "/sms-optin", "/author/melissa-hipp"];
const STATIC_LASTMOD = "2026-12-05";

export default async function handler(req, res) {
  let articles = [];
  try {
    ({ articles } = await listAllArticles());
  } catch (e) {
    console.error("sitemap: could not load articles", e.message);
  }
  const day = (iso) => (iso ? String(iso).slice(0, 10) : "");
  const rows = STATIC.map((p) => `  <url><loc>${SITE}${p === "/" ? "/" : p}</loc><lastmod>${STATIC_LASTMOD}</lastmod></url>`);
  if (articles.length) {
    const newest = articles.map((a) => day(a.updated || a.published)).sort().pop();
    rows.push(`  <url><loc>${SITE}/blog</loc>${newest ? `<lastmod>${newest}</lastmod>` : ""}</url>`);
    for (const a of articles) {
      const lm = day(a.updated || a.published);
      rows.push(`  <url><loc>${SITE}/blog/${esc(encodeURIComponent(a.slug))}</loc>${lm ? `<lastmod>${lm}</lastmod>` : ""}</url>`);
    }
  }
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.setHeader("Cache-Control", "public, s-maxage=300, stale-while-revalidate=600");
  res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows.join("\n")}\n</urlset>\n`);
}
