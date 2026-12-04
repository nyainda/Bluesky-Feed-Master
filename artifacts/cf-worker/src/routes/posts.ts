import { Hono } from "hono";
import type { Env } from "../index";
import { recordD1Meta } from "../lib/d1-metrics";

const route = new Hono<{ Bindings: Env }>();

let cachedTotalPosts: { total: number; fetchedAt: number } | null = null;
const TOTAL_CACHE_TTL_MS = 60_000;

interface RawPostRow {
  id: number;
  uri: string;
  cid: string;
  author: string;
  text: string;
  algo_tags: string;
  indexed_at: string;
  likes: number;
  reposts: number;
  replies: number;
  quotes: number;
  langs: string;
  has_media: number;
  has_alt_text: number;
  is_reply: number;
}

route.get("/posts", async (c) => {
  const limit = Math.min(Math.max(parseInt(c.req.query("limit") || "50", 10) || 50, 1), 100);
  const cursor = c.req.query("cursor")?.trim();
  const search = c.req.query("search")?.trim();
  const feedIdParam = c.req.query("feedId")?.trim();
  const mediaOnly = c.req.query("mediaOnly")?.trim();
  const hasAltTextParam = c.req.query("hasAltText")?.trim();
  const lang = c.req.query("lang")?.trim().toLowerCase();

  let tagFilter: string | null = null;
  if (feedIdParam) {
    if (/^\d+$/.test(feedIdParam)) {
      const feedRow = await c.env.DB.prepare("SELECT record_name FROM feeds WHERE id = ?")
        .bind(parseInt(feedIdParam, 10))
        .first<{ record_name: string }>();
      if (!feedRow) {
        return c.json({ posts: [], cursor: undefined, total: 0 });
      }
      tagFilter = feedRow.record_name;
    } else {
      tagFilter = feedIdParam;
    }
  }

  const joins: string[] = [];
  const wheres: string[] = [];
  const binds: unknown[] = [];

  if (tagFilter) {
    joins.push("INNER JOIN post_tags pt ON pt.uri = p.uri");
    wheres.push("pt.tag = ?");
    binds.push(tagFilter);
  }

  if (cursor) {
    if (cursor.includes("::")) {
      const [ts, cid] = cursor.split("::");
      if (cid && /^\d+$/.test(cid)) {
        wheres.push("(p.indexed_at < ? OR (p.indexed_at = ? AND p.id < ?))");
        binds.push(ts, ts, parseInt(cid, 10));
      } else {
        wheres.push("p.indexed_at < ?");
        binds.push(ts);
      }
    } else if (/^\d+$/.test(cursor)) {
      wheres.push("p.id < ?");
      binds.push(parseInt(cursor, 10));
    }
  }

  if (search) {
    wheres.push("p.text LIKE ?");
    binds.push(`%${search}%`);
  }

  if (mediaOnly === "images") {
    wheres.push("(p.has_media & 1) != 0");
  } else if (mediaOnly === "video") {
    wheres.push("(p.has_media & 2) != 0");
  } else if (mediaOnly === "links") {
    wheres.push("(p.has_media & 4) != 0");
  } else if (mediaOnly === "any") {
    wheres.push("p.has_media != 0");
  } else if (mediaOnly === "alt_text") {
    wheres.push("p.has_alt_text = 1");
  }

  if (hasAltTextParam === "1" || hasAltTextParam === "true") {
    wheres.push("p.has_alt_text = 1");
  }

  if (lang) {
    wheres.push("instr(',' || p.langs || ',', ',' || ? || ',') > 0");
    binds.push(lang);
  }

  const whereSql = wheres.length > 0 ? `WHERE ${wheres.join(" AND ")}` : "";
  const orderSql = tagFilter ? "ORDER BY pt.indexed_at DESC, p.id DESC" : "ORDER BY p.indexed_at DESC, p.id DESC";

  const sql = `
    SELECT
      p.id, p.uri, p.cid, p.author, p.text, p.algo_tags, p.indexed_at,
      p.likes, p.reposts, p.replies, p.quotes,
      p.langs, p.has_media, p.has_alt_text, p.is_reply
    FROM indexed_posts p
    ${joins.join(" ")}
    ${whereSql}
    ${orderSql}
    LIMIT ?
  `;

  try {
    const res = await c.env.DB.prepare(sql).bind(...binds, limit).all<RawPostRow>();
    await recordD1Meta(c.env, res.meta, 1);
    const rows = res.results ?? [];

    let total = 0;
    if (tagFilter && !search && !mediaOnly && !hasAltTextParam && !lang) {
      // Index-only lookup on idx_post_tags_tag_indexed (avoids scanning full indexed_posts table)
      const cntRes = await c.env.DB.prepare("SELECT COUNT(*) AS total FROM post_tags WHERE tag = ?")
        .bind(tagFilter)
        .first<{ total: number }>();
      total = Number(cntRes?.total ?? rows.length);
    } else if (!tagFilter && !search && !mediaOnly && !hasAltTextParam && !lang) {
      // Serve cached count within 60s window so infinite scroll doesn't repeat full table counts
      if (cachedTotalPosts && Date.now() - cachedTotalPosts.fetchedAt < TOTAL_CACHE_TTL_MS) {
        total = cachedTotalPosts.total;
      } else {
        const cntRes = await c.env.DB.prepare("SELECT COUNT(*) AS total FROM indexed_posts")
          .first<{ total: number }>();
        total = Number(cntRes?.total ?? rows.length);
        cachedTotalPosts = { total, fetchedAt: Date.now() };
      }
    } else {
      total = rows.length;
    }

    let nextCursor: string | undefined;
    if (rows.length >= limit) {
      const last = rows[rows.length - 1];
      nextCursor = `${last.indexed_at}::${last.id}`;
    }

    return c.json({
      posts: rows.map((r) => ({
        id: r.id,
        uri: r.uri,
        cid: r.cid,
        author: r.author,
        text: r.text,
        algoTags: r.algo_tags,
        indexedAt: r.indexed_at,
        likes: Number(r.likes ?? 0),
        reposts: Number(r.reposts ?? 0),
        replies: Number(r.replies ?? 0),
        quotes: Number(r.quotes ?? 0),
        langs: r.langs ?? "",
        hasMedia: Number(r.has_media ?? 0),
        hasAltText: Number(r.has_alt_text ?? 0),
        isReply: Number(r.is_reply ?? 0),
      })),
      cursor: nextCursor,
      total,
    });
  } catch (err) {
    console.error("[posts] query failed:", err);
    return c.json(
      { error: "Failed to fetch posts", message: err instanceof Error ? err.message : String(err) },
      500,
    );
  }
});

export default route;
