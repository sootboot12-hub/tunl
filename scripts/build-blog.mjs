// Static Blog Generator for https://tunl.ac/blog/
// Renders public/blog/index.html, public/blog/<slug>/index.html, public/sitemap.xml, and public/robots.txt

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { POSTS_PART_1 } from './blog-posts-1.mjs';
import { POSTS_PART_2 } from './blog-posts-2.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const BLOG_DIR = path.join(PUBLIC_DIR, 'blog');
const SITE_ORIGIN = 'https://tunl.ac';

const GTM_HEAD_SNIPPET = `  <script async src="https://www.googletagmanager.com/gtm.js?id=GTM-MJZBX3P4"></script>
  <script>
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    gtag('js', new Date());
  </script>`;

const ALL_POSTS = [...POSTS_PART_1, ...POSTS_PART_2];

function escHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function catTagClass(cat) {
  if (cat === 'Streaming') return 'cat-tag cyan';
  if (cat === 'Engineering') return 'cat-tag green';
  if (cat === 'Scale & Vision') return 'cat-tag amber';
  return 'cat-tag';
}

function navHtml(relRoot) {
  return `<header class="blog-nav">
  <div class="blog-nav-inner">
    <a class="blog-brand" href="${relRoot}">
      <span class="blog-brand-mark" aria-hidden="true">t</span>
      <span>tunl.ac</span>
      <span class="blog-brand-tag">Blog</span>
    </a>
    <nav class="blog-nav-links" aria-label="Blog navigation">
      <a class="nav-link" href="${relRoot}play/">Play List</a>
      <a class="nav-link" href="${relRoot}blog/">All Posts</a>
      <a class="nav-link hide-sm" href="${relRoot}pricing/">Pricing</a>
      <a class="nav-link hide-sm" href="${relRoot}rooms/">War Room</a>
      <a class="nav-link hide-sm" href="${relRoot}contact/">Contact</a>
      <a class="btn-cta" href="${relRoot}">Launch 3D Room →</a>
    </nav>
  </div>
</header>`;
}

function footerHtml(relRoot) {
  return `<footer class="blog-footer">
  <div class="blog-footer-inner">
    <span>© 2026 tunl.ac — Live Browser 3D AI Game Studio · Payments processed by Dodo Payments (Merchant of Record)</span>
    <div class="blog-footer-links">
      <a href="${relRoot}">Studio</a>
      <a href="${relRoot}play/">Play List</a>
      <a href="${relRoot}pricing/">Pricing</a>
      <a href="${relRoot}blog/">Blog</a>
      <a href="${relRoot}rooms/">War Room</a>
      <a href="${relRoot}terms/">Terms</a>
      <a href="${relRoot}privacy/">Privacy</a>
      <a href="${relRoot}refund-policy/">Refund Policy</a>
      <a href="${relRoot}contact/">Contact</a>
      <a href="mailto:support@tunl.ac">support@tunl.ac</a>
    </div>
  </div>
</footer>`;
}

function resolveCoverFile(slug) {
  const imgDir = path.join(BLOG_DIR, 'images');
  for (const ext of ['.webp', '.jpg', '.jpeg', '.png']) {
    if (fs.existsSync(path.join(imgDir, `${slug}${ext}`))) {
      return `${slug}${ext}`;
    }
  }
  return `${slug}.png`;
}

function renderArticlePage(post, index) {
  const relRoot = '../../';
  const coverFile = resolveCoverFile(post.slug);
  const coverRel = `../images/${coverFile}`;
  const coverAbs = `${SITE_ORIGIN}/blog/images/${coverFile}`;
  const canonical = `${SITE_ORIGIN}/blog/${post.slug}/`;

  // Pick 2 distinct related posts (next 2 in ring order)
  const related = [
    ALL_POSTS[(index + 1) % ALL_POSTS.length],
    ALL_POSTS[(index + 2) % ALL_POSTS.length],
  ];

  const jsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: post.title,
    description: post.description,
    image: [coverAbs],
    datePublished: post.date,
    dateModified: post.date,
    author: { '@type': 'Organization', name: 'tunl.ac', url: SITE_ORIGIN },
    publisher: { '@type': 'Organization', name: 'tunl.ac', url: SITE_ORIGIN },
    mainEntityOfPage: { '@type': 'WebPage', '@id': canonical },
  });

  const relatedCards = related
    .map((rp) => {
      const rCover = `../images/${resolveCoverFile(rp.slug)}`;
      return `<a class="post-card" href="../${rp.slug}/">
        <div class="post-thumb"><img src="${rCover}" alt="${escHtml(rp.title)}" loading="lazy" decoding="async" /></div>
        <div class="post-card-body">
          <div class="post-meta">
            <span class="${catTagClass(rp.category)}">${escHtml(rp.category)}</span>
            <span>${escHtml(rp.readTime)}</span>
          </div>
          <h3>${escHtml(rp.title)}</h3>
          <span class="read-more">Read article →</span>
        </div>
      </a>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
${GTM_HEAD_SNIPPET}
  <title>${escHtml(post.title)} — tunl.ac Blog</title>
  <meta name="description" content="${escHtml(post.description)}" />
  <link rel="canonical" href="${canonical}" />
  <meta name="theme-color" content="#9147ff" />
  <meta property="og:type" content="article" />
  <meta property="og:site_name" content="tunl.ac" />
  <meta property="og:title" content="${escHtml(post.title)}" />
  <meta property="og:description" content="${escHtml(post.description)}" />
  <meta property="og:url" content="${canonical}" />
  <meta property="og:image" content="${coverAbs}" />
  <meta property="og:image:alt" content="${escHtml(post.coverAlt || post.title)}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${escHtml(post.title)}" />
  <meta name="twitter:description" content="${escHtml(post.description)}" />
  <meta name="twitter:image" content="${coverAbs}" />
  <link rel="icon" href="../../favicon.ico?v=2" sizes="48x48" />
  <link rel="icon" href="../../icons/icon.svg?v=2" type="image/svg+xml" />
  <link rel="icon" type="image/png" sizes="32x32" href="../../icons/favicon-32x32.png?v=2" />
  <link rel="apple-touch-icon" sizes="180x180" href="../../icons/apple-touch-icon.png?v=2" />
  <link rel="stylesheet" href="../blog.css" />
  <script type="application/ld+json">${jsonLd}</script>
</head>
<body>
${navHtml(relRoot)}
<main class="article-wrap">
  <a class="breadcrumb" href="../">← Back to all articles</a>
  <article>
    <header class="article-header">
      <div class="post-meta">
        <span class="${catTagClass(post.category)}">${escHtml(post.category)}</span>
        <span>${escHtml(post.dateLabel)}</span>
        <span>·</span>
        <span>${escHtml(post.readTime)}</span>
      </div>
      <h1>${escHtml(post.title)}</h1>
      <p class="article-lead">${escHtml(post.description)}</p>
    </header>

    <figure class="article-cover">
      <img src="${coverRel}" alt="${escHtml(post.coverAlt || post.title)}" loading="eager" decoding="async" />
    </figure>

    <div class="prose">
${post.bodyHtml}
    </div>

    <section class="article-cta">
      <h3>Build your next 3D game live in 30 seconds</h3>
      <p>Zero downloads, zero accounts. Open a live room, click <strong>Connect AI</strong>, paste into Claude Code, Cursor, Codex, or Antigravity—or paste any API key—and watch your 3D world come alive.</p>
      <div class="article-cta-actions">
        <a class="btn-cta" href="../../">Open Live 3D Studio →</a>
        <a class="btn-ghost" href="../../rooms/">Open Swarm War Room</a>
      </div>
    </section>

    <section class="related-section">
      <h2>Keep reading</h2>
      <div class="related-grid">
${relatedCards}
      </div>
    </section>
  </article>
</main>
${footerHtml(relRoot)}
</body>
</html>`;
}

function renderIndexPage() {
  const relRoot = '../';
  const featured = ALL_POSTS[0];
  const rest = ALL_POSTS.slice(1);
  const featCover = `./images/${resolveCoverFile(featured.slug)}`;
  const ogImage = `${SITE_ORIGIN}/blog/images/${resolveCoverFile(featured.slug)}`;

  const categories = ['All', ...new Set(ALL_POSTS.map((p) => p.category))];
  const filterButtons = categories
    .map(
      (cat, idx) =>
        `<button class="filter-pill${idx === 0 ? ' active' : ''}" type="button" data-filter="${escHtml(cat)}">${escHtml(cat)}</button>`,
    )
    .join('\n  ');

  const cardsHtml = rest
    .map((p) => {
      const cFile = `./images/${resolveCoverFile(p.slug)}`;
      return `<a class="post-card" href="./${p.slug}/" data-category="${escHtml(p.category)}">
      <div class="post-thumb">
        <img src="${cFile}" alt="${escHtml(p.coverAlt || p.title)}" loading="lazy" decoding="async" />
      </div>
      <div class="post-card-body">
        <div class="post-meta">
          <span class="${catTagClass(p.category)}">${escHtml(p.category)}</span>
          <span>${escHtml(p.dateLabel)}</span>
          <span>·</span>
          <span>${escHtml(p.readTime)}</span>
        </div>
        <h3>${escHtml(p.title)}</h3>
        <p>${escHtml(p.description)}</p>
        <span class="read-more">Read article →</span>
      </div>
    </a>`;
    })
    .join('\n    ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
${GTM_HEAD_SNIPPET}
  <title>tunl.ac Blog — AI 3D Game Dev, Live Stream Games &amp; Multi-Agent Swarms</title>
  <meta name="description" content="Playbooks, deep-dive engineering posts, and creator guides on making live 3D AI games, xQc-style chat-built stream games, and coordinated multi-AI swarms on tunl.ac." />
  <link rel="canonical" href="${SITE_ORIGIN}/blog/" />
  <meta name="theme-color" content="#9147ff" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="tunl.ac" />
  <meta property="og:title" content="tunl.ac Blog — AI 3D Game Dev &amp; Multi-Agent Swarms" />
  <meta property="og:description" content="How creators, streamers, and multi-AI swarms are building playable browser 3D games in minutes on tunl.ac." />
  <meta property="og:url" content="${SITE_ORIGIN}/blog/" />
  <meta property="og:image" content="${ogImage}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="tunl.ac Blog — AI 3D Game Dev &amp; Multi-Agent Swarms" />
  <meta name="twitter:description" content="How creators, streamers, and multi-AI swarms are building playable browser 3D games in minutes on tunl.ac." />
  <meta name="twitter:image" content="${ogImage}" />
  <link rel="icon" href="../favicon.ico?v=2" sizes="48x48" />
  <link rel="icon" href="../icons/icon.svg?v=2" type="image/svg+xml" />
  <link rel="icon" type="image/png" sizes="32x32" href="../icons/favicon-32x32.png?v=2" />
  <link rel="apple-touch-icon" sizes="180x180" href="../icons/apple-touch-icon.png?v=2" />
  <link rel="stylesheet" href="./blog.css" />
</head>
<body>
${navHtml(relRoot)}
<section class="blog-hero">
  <div class="blog-kicker">✦ ${ALL_POSTS.length} Deep Dives · Playbooks &amp; Engineering</div>
  <h1>Build Playable 3D Worlds at the Speed of Chat</h1>
  <p>Real playbooks on live AI game creation, chaotic chat-built stream games, multi-AI swarm coordination, and zero-install WebGL architecture.</p>
</section>

<div class="filter-bar" role="tablist" aria-label="Filter articles by category">
  ${filterButtons}
</div>

<main class="blog-container">
  <a class="featured-card" href="./${featured.slug}/" data-category="${escHtml(featured.category)}">
    <div class="featured-media">
      <img src="${featCover}" alt="${escHtml(featured.coverAlt || featured.title)}" loading="eager" decoding="async" />
    </div>
    <div class="featured-body">
      <div class="post-meta">
        <span class="${catTagClass(featured.category)}">${escHtml(featured.category)}</span>
        <span>Featured</span>
        <span>·</span>
        <span>${escHtml(featured.readTime)}</span>
      </div>
      <h2>${escHtml(featured.title)}</h2>
      <p>${escHtml(featured.description)}</p>
      <span class="read-more">Read featured guide →</span>
    </div>
  </a>

  <section class="posts-grid" id="posts-grid">
    ${cardsHtml}
  </section>
</main>
${footerHtml(relRoot)}
<script>
(function(){
  var pills = document.querySelectorAll('.filter-pill');
  var cards = document.querySelectorAll('[data-category]');
  pills.forEach(function(btn){
    btn.addEventListener('click', function(){
      var cat = btn.getAttribute('data-filter');
      pills.forEach(function(p){ p.classList.toggle('active', p === btn); });
      cards.forEach(function(c){
        var match = cat === 'All' || c.getAttribute('data-category') === cat;
        c.classList.toggle('hidden', !match);
      });
    });
  });
})();
</script>
</body>
</html>`;
}

function renderSitemap() {
  const staticUrls = [
    { loc: `${SITE_ORIGIN}/`, priority: '1.0' },
    { loc: `${SITE_ORIGIN}/play/`, priority: '0.95' },
    { loc: `${SITE_ORIGIN}/pricing/`, priority: '0.9' },
    { loc: `${SITE_ORIGIN}/blog/`, priority: '0.9' },
    { loc: `${SITE_ORIGIN}/rooms/`, priority: '0.8' },
    { loc: `${SITE_ORIGIN}/terms/`, priority: '0.6' },
    { loc: `${SITE_ORIGIN}/privacy/`, priority: '0.6' },
    { loc: `${SITE_ORIGIN}/refund-policy/`, priority: '0.6' },
    { loc: `${SITE_ORIGIN}/contact/`, priority: '0.7' },
    { loc: `${SITE_ORIGIN}/ai.md`, priority: '0.7' },
    { loc: `${SITE_ORIGIN}/SKILL.md`, priority: '0.7' },
    { loc: `${SITE_ORIGIN}/plugins.md`, priority: '0.6' },
  ];
  const postUrls = ALL_POSTS.map((p) => ({
    loc: `${SITE_ORIGIN}/blog/${p.slug}/`,
    lastmod: p.date,
    priority: '0.8',
  }));
  const entries = [...staticUrls, ...postUrls]
    .map(
      (u) => `  <url>
    <loc>${u.loc}</loc>${u.lastmod ? `\n    <lastmod>${u.lastmod}</lastmod>` : ''}
    <priority>${u.priority}</priority>
  </url>`,
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries}
</urlset>
`;
}

// Write index + all 10 post directories + sitemap.xml + robots.txt
fs.mkdirSync(BLOG_DIR, { recursive: true });
fs.writeFileSync(path.join(BLOG_DIR, 'index.html'), renderIndexPage(), 'utf8');

for (let i = 0; i < ALL_POSTS.length; i++) {
  const post = ALL_POSTS[i];
  const dir = path.join(BLOG_DIR, post.slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), renderArticlePage(post, i), 'utf8');
}

fs.writeFileSync(path.join(PUBLIC_DIR, 'sitemap.xml'), renderSitemap(), 'utf8');
fs.writeFileSync(
  path.join(PUBLIC_DIR, 'robots.txt'),
  `User-agent: *\nAllow: /\n\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`,
  'utf8',
);

console.log(`Built ${ALL_POSTS.length} blog posts + /blog/index.html + sitemap.xml + robots.txt`);
