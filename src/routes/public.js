const router = require('express').Router();
const { q } = require('../db');
const { a, injectToc } = require('../utils');
const { publicWriteLimiter, readerCommentLimiter } = require('../middleware/rateLimit');
const { validUnsubToken } = require('../notifier');
const { sameOrigin, loadReader, requireReader } = require('../middleware/reader');

/* Scheduled posts whose time has come = live */
const PUB = `(p.status = 'published' OR (p.status = 'scheduled' AND p.scheduled_at <= NOW()))`;

/* Newest first. Scheduled posts that have gone live have a NULL published_at, hence the scheduled_at fallback */
const NEWEST = `ORDER BY COALESCE(p.published_at, p.scheduled_at) DESC, p.id DESC`;

const POST_CARD = `
  SELECT p.id, p.title, p.dek, p.slug, p.read_minutes, p.views, p.ghost_glyph, p.glyph_script, p.art_tone,
         p.published_at, p.is_featured, c.name AS category, c.slug AS category_slug,
         b.name AS boli, u.name AS author,
         m.url_path AS image, m.alt AS image_alt, m.width AS image_width, m.height AS image_height
  FROM posts p
  LEFT JOIN categories c ON c.id = p.category_id
  LEFT JOIN categories b ON b.id = p.boli_id
  LEFT JOIN users u ON u.id = p.author_id
  LEFT JOIN media m ON m.id = p.featured_media_id
`;

async function getSettings() {
  const rows = await q('SELECT skey, svalue FROM settings');
  const s = {};
  for (const r of rows) {
    try {
      s[r.skey] = JSON.parse(r.svalue);
    } catch (e) {
      s[r.skey] = r.svalue;
    }
  }
  return s;
}

/* ---------------- HOME: the whole homepage in one call ---------------- */
router.get(
  '/home',
  a(async (req, res) => {
    const [settings, latest, top10, moodsRows, picks, hubs, videos, sessions, calendar, pollRows, quizRows, trending] =
      await Promise.all([
        getSettings(),
        /* Hero + the next 6 (feature 1 + side 3 + row 2) */
        q(`${POST_CARD} WHERE ${PUB} ${NEWEST} LIMIT 7`),
        q(`SELECT rank_no, title, boli, link, glyph, glyph_script, tone FROM chart_items ORDER BY rank_no ASC`),
        q(`SELECT DISTINCT mood FROM watch_picks ORDER BY mood`),
        q(`SELECT title, why, link, mood, glyph, glyph_script, tone FROM watch_picks ORDER BY id`),
        q(`SELECT b.name, b.slug, COUNT(p.id) AS post_count
           FROM categories b
           LEFT JOIN posts p ON p.boli_id = b.id AND (p.status='published' OR (p.status='scheduled' AND p.scheduled_at <= NOW()))
           WHERE b.kind = 'boli' GROUP BY b.id ORDER BY b.id`),
        q(`SELECT title, kind, duration, glyph, glyph_script, tone FROM videos ORDER BY id`),
        q(`SELECT title, meta, glyph_text, tone FROM sessions ORDER BY id`),
        q(`SELECT release_date, title, boli, kind, is_tba FROM calendar_items ORDER BY is_tba ASC, release_date ASC`),
        q(`SELECT * FROM polls WHERE status = 'live' ORDER BY id DESC LIMIT 1`),
        q(`SELECT id, title, config_json, plays FROM quizzes WHERE status = 'live' ORDER BY id DESC LIMIT 1`),
        q(`${POST_CARD} WHERE ${PUB} ORDER BY p.published_at DESC LIMIT 3`),
      ]);

    /* Poll options */
    let poll = null;
    if (pollRows[0]) {
      const opts = await q('SELECT id, label, votes FROM poll_options WHERE poll_id = ? ORDER BY id', [pollRows[0].id]);
      poll = { id: pollRows[0].id, question: pollRows[0].question, options: opts };
    }

    let quiz = null;
    if (quizRows[0]) {
      quiz = { id: quizRows[0].id, title: quizRows[0].title, plays: quizRows[0].plays, ...JSON.parse(quizRows[0].config_json) };
    }

    /* The hero is always the newest live post (is_featured is ignored) */
    const hero = latest[0] || null;
    const rest = latest.slice(1);

    res.json({
      settings,
      trending: trending.map((t) => ({ title: t.title, slug: t.slug })),
      hero,
      top10,
      latest: { feature: rest[0] || null, side: rest.slice(1, 4), row: rest.slice(4, 6) },
      moods: moodsRows.map((m) => m.mood),
      picks,
      hubs,
      videos,
      titleHub: settings.title_hub || null,
      sessions,
      calendar,
      quiz,
      poll,
    });
  })
);

/* ---------------- ARCHIVE (paginated, does not count views) ---------------- */
router.get(
  '/posts',
  a(async (req, res) => {
    const int = (v, def) => {
      const n = parseInt(v, 10);
      return Number.isFinite(n) ? n : def;
    };
    const limit = Math.min(Math.max(int(req.query.limit, 12), 1), 24);
    const page = Math.min(Math.max(int(req.query.page, 1), 1), 100000);
    /* Optional filters: ?category=<slug> and/or ?boli=<slug> (slugs from /api/public/taxonomy) */
    const where = [PUB];
    const args = [];
    for (const [key, col] of [['category', 'c'], ['boli', 'b']]) {
      const v = req.query[key];
      if (typeof v === 'string' && v) {
        where.push(`${col}.slug = ?`);
        args.push(v.slice(0, 80));
      }
    }
    const [posts, [{ total }]] = await Promise.all([
      q(`${POST_CARD} WHERE ${where.join(' AND ')} ${NEWEST} LIMIT ? OFFSET ?`, [...args, limit, (page - 1) * limit]),
      q(
        `SELECT COUNT(*) AS total FROM posts p
         LEFT JOIN categories c ON c.id = p.category_id
         LEFT JOIN categories b ON b.id = p.boli_id
         WHERE ${where.join(' AND ')}`,
        args
      ),
    ]);
    res.json({ posts, page, pages: Math.max(1, Math.ceil(total / limit)), total });
  })
);

/* ---------------- TAXONOMY (category + boli hub pages, home rails, category sitemap) ---------------- */
router.get(
  '/taxonomy',
  a(async (req, res) => {
    const rows = await q(
      `SELECT t.name, t.slug, t.kind, COUNT(p.id) AS post_count,
              MAX(COALESCE(p.updated_at, p.published_at)) AS lastmod
       FROM categories t
       LEFT JOIN posts p ON (p.category_id = t.id OR p.boli_id = t.id)
         AND (p.status = 'published' OR (p.status = 'scheduled' AND p.scheduled_at <= NOW()))
       GROUP BY t.id ORDER BY t.kind, t.id`
    );
    res.json({
      bolis: rows.filter((r) => r.kind === 'boli'),
      categories: rows.filter((r) => r.kind === 'category'),
    });
  })
);

/* ---------------- ARTICLE ---------------- */
router.get(
  '/posts/:slug',
  a(async (req, res) => {
    const rows = await q(
      `SELECT p.*, c.name AS category, c.slug AS category_slug, b.name AS boli, u.name AS author,
              u.name AS author_name, u.bio AS author_bio, m.url_path AS image, m.alt AS image_alt,
              m.width AS image_width, m.height AS image_height
       FROM posts p
       LEFT JOIN categories c ON c.id = p.category_id
       LEFT JOIN categories b ON b.id = p.boli_id
       LEFT JOIN users u ON u.id = p.author_id
       LEFT JOIN media m ON m.id = p.featured_media_id
       WHERE p.slug = ? AND (p.status = 'published' OR (p.status = 'scheduled' AND p.scheduled_at <= NOW()))
       LIMIT 1`,
      [req.params.slug]
    );
    const post = rows[0];
    if (!post) return res.status(404).json({ error: 'Post not found' });

    /* updated_at = updated_at: so ON UPDATE doesn't fire with the view count (sitemap lastmod comes from it) */
    q('UPDATE posts SET views = views + 1, updated_at = updated_at WHERE id = ?', [post.id]).catch(() => {});

    const { html, toc } = injectToc(post.body_html);
    const tags = await q(
      'SELECT t.name FROM tags t JOIN post_tags pt ON pt.tag_id = t.id WHERE pt.post_id = ?',
      [post.id]
    );
    const related = await q(
      `${POST_CARD} WHERE ${PUB} AND p.id != ? ORDER BY (p.boli_id = ?) DESC, p.published_at DESC LIMIT 3`,
      [post.id, post.boli_id]
    );
    const latestList = await q(
      `${POST_CARD} WHERE ${PUB} ORDER BY p.published_at DESC LIMIT 4`
    );

    delete post.body_html;
    res.json({
      post: { ...post, body: html, tags: tags.map((t) => t.name) },
      toc,
      related,
      latest: latestList,
      settings: await getSettings(),
    });
  })
);

/* ---------------- POLL VOTE ---------------- */
router.post(
  '/polls/:id/vote',
  publicWriteLimiter,
  a(async (req, res) => {
    const { optionId } = req.body || {};
    const opt = await q('SELECT id FROM poll_options WHERE id = ? AND poll_id = ?', [optionId, req.params.id]);
    if (!opt[0]) return res.status(400).json({ error: 'Invalid option' });
    await q('UPDATE poll_options SET votes = votes + 1 WHERE id = ?', [optionId]);
    const options = await q('SELECT id, label, votes FROM poll_options WHERE poll_id = ? ORDER BY id', [req.params.id]);
    res.json({ options });
  })
);

/* ---------------- QUIZ PLAY COUNT ---------------- */
router.post(
  '/quizzes/:id/play',
  publicWriteLimiter,
  a(async (req, res) => {
    await q('UPDATE quizzes SET plays = plays + 1 WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
  })
);

/* ---------------- NEWSLETTER ---------------- */
router.post(
  '/newsletter',
  publicWriteLimiter,
  a(async (req, res) => {
    const email = String((req.body || {}).email || '').toLowerCase().trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email' });
    await q('INSERT IGNORE INTO subscribers (email, source) VALUES (?, ?)', [email, 'site']);
    /* Signing up again is a fresh yes — lift an earlier unsubscribe */
    await q('DELETE FROM mail_optouts WHERE email = ?', [email]);
    res.json({ ok: true });
  })
);

/* One-click unsubscribe — from the email link (page) and the List-Unsubscribe header (mail apps POST here).
   The token is an HMAC of the address, so nobody can unsubscribe somebody else. Email + token come from the body or the query. */
router.post(
  '/unsubscribe',
  publicWriteLimiter,
  a(async (req, res) => {
    const email = String((req.body && req.body.email) || req.query.e || '').toLowerCase().trim();
    const token = (req.body && req.body.token) || req.query.t;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160 || !validUnsubToken(email, token)) {
      return res.status(400).json({ error: 'This unsubscribe link is not valid' });
    }
    await q('INSERT IGNORE INTO mail_optouts (email) VALUES (?)', [email]);
    res.json({ ok: true });
  })
);

/* ---------------- COMMENTS ---------------- */
/* Approved comments, oldest first — only name, initial, body, time. Never the email.
   We take the newest 200 and reverse them, so the limit doesn't cut off the newest comments. */
router.get(
  '/posts/:slug/comments',
  a(async (req, res) => {
    const rows = await q(
      `SELECT c.id, c.author_name, c.body, c.created_at
       FROM comments c JOIN posts p ON p.id = c.post_id
       WHERE p.slug = ? AND ${PUB} AND c.status = 'approved'
       ORDER BY c.created_at DESC, c.id DESC LIMIT 200`,
      [req.params.slug]
    );
    res.json({
      comments: rows.reverse().map((c) => ({
        id: c.id,
        author_name: c.author_name,
        initial: (Array.from(String(c.author_name || '').trim())[0] || '?').toUpperCase(),
        body: c.body,
        created_at: c.created_at,
      })),
    });
  })
);

/* Submit — logged-in readers only; the name comes from the reader account (any name in the body is ignored). Goes to the moderation queue. */
router.post(
  '/posts/:slug/comments',
  sameOrigin,
  publicWriteLimiter,
  loadReader,
  requireReader('Please log in to comment'),
  readerCommentLimiter,
  a(async (req, res) => {
    const body = typeof (req.body || {}).body === 'string' ? req.body.body.trim() : '';
    if (!body) return res.status(400).json({ error: 'Comment is empty' });
    if (body.length > 1000) return res.status(400).json({ error: 'Comment can be at most 1000 characters' });
    const rows = await q(`SELECT p.id FROM posts p WHERE p.slug = ? AND ${PUB}`, [req.params.slug]);
    if (!rows[0]) return res.status(404).json({ error: 'Post not found' });
    await q(
      "INSERT INTO comments (post_id, reader_id, author_name, body, status) VALUES (?, ?, ?, ?, 'pending')",
      [rows[0].id, req.reader.id, req.reader.name, body]
    );
    res.json({ ok: true, message: 'Comment sent to the review queue' });
  })
);

/* ---------------- WEB PUSH public key ---------------- */
router.get('/push/key', (req, res) => {
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  if (!publicKey) return res.status(503).json({ error: 'Push is not configured' });
  res.json({ publicKey });
});

/* ---------------- SITEMAP DATA (the frontend /sitemap.xml uses this) ---------------- */
router.get(
  '/sitemap',
  a(async (req, res) => {
    const posts = await q(
      `SELECT slug, updated_at FROM posts p WHERE ${PUB} ORDER BY published_at DESC`
    );
    res.json({ posts });
  })
);

/* ---------------- OLD URL REDIRECTS (WordPress rankings preserve) ---------------- */
router.get(
  '/redirect',
  a(async (req, res) => {
    const p = String(req.query.path || '');
    const rows = await q('SELECT to_path, code FROM redirects WHERE from_path = ? LIMIT 1', [p]);
    if (!rows[0]) return res.json({ found: false });
    q('UPDATE redirects SET hits = hits + 1 WHERE from_path = ?', [p]).catch(() => {});
    res.json({ found: true, to: rows[0].to_path, code: rows[0].code });
  })
);

module.exports = router;
