/**
 * Zero-dependency Chinese (CJK unigram + bigram) + English BM25 search engine.
 * Designed for <10ms ranking across 2,000+ skills with zero external packages.
 */

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const TOKEN_SPLIT_RE = /[a-z0-9]+|[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/gi;

/**
 * Tokenize mixed Traditional/Simplified Chinese and English text.
 * - Latin/digits: lowercase whole words (and split camel/underscore/hyphen naturally)
 * - CJK runs: both individual characters and overlapping 2-grams for high recall
 */
export function tokenize(text) {
  if (!text) return [];
  const matches = String(text).toLowerCase().match(TOKEN_SPLIT_RE);
  if (!matches) return [];
  const tokens = [];
  for (const seg of matches) {
    if (CJK_RE.test(seg)) {
      const chars = Array.from(seg);
      for (let i = 0; i < chars.length; i++) {
        tokens.push(chars[i]);
        if (i + 1 < chars.length) {
          tokens.push(chars[i] + chars[i + 1]);
        }
      }
    } else if (seg.length >= 2 || /^\d+$/.test(seg)) {
      tokens.push(seg);
    }
  }
  return tokens;
}

export class SkillBM25Index {
  constructor(docs) {
    this.k1 = 1.5;
    this.b = 0.75;
    this.docs = [];
    this.df = new Map();
    this.avgLen = 1;

    let totalLen = 0;
    for (const doc of docs) {
      const nameTokens = tokenize(doc.name);
      const descTokens = tokenize(doc.description || "");
      const catTokens = tokenize(doc.libraryName || "");
      const tagTokens = tokenize(Array.isArray(doc.tags) ? doc.tags.join(" ") : "");
      // Weight name matches 3x and tag matches 2.5x so Chinese domain queries match English skills effortlessly
      const tf = new Map();
      let len = 0;
      for (const t of nameTokens) {
        tf.set(t, (tf.get(t) || 0) + 3);
        len += 3;
      }
      for (const t of tagTokens) {
        tf.set(t, (tf.get(t) || 0) + 2.5);
        len += 2.5;
      }
      for (const t of descTokens) {
        tf.set(t, (tf.get(t) || 0) + 1);
        len += 1;
      }
      for (const t of catTokens) {
        tf.set(t, (tf.get(t) || 0) + 0.5);
        len += 0.5;
      }
      for (const term of tf.keys()) {
        this.df.set(term, (this.df.get(term) || 0) + 1);
      }
      totalLen += len;
      this.docs.push({
        doc,
        tf,
        len: len || 1,
        nameLower: String(doc.name || "").toLowerCase(),
        descLower: String(doc.description || "").toLowerCase(),
      });
    }
    this.N = this.docs.length || 1;
    this.avgLen = totalLen / this.N || 1;
  }

  search(query, { limit = 20 } = {}) {
    const q = String(query || "").trim();
    if (!q) {
      return this.docs.slice(0, limit).map((d) => ({ ...d.doc, score: 0 }));
    }
    const qLower = q.toLowerCase();
    const qTokens = Array.from(new Set(tokenize(q)));
    const scored = [];

    for (const entry of this.docs) {
      let score = 0;
      for (const term of qTokens) {
        const freq = entry.tf.get(term);
        if (!freq) continue;
        const df = this.df.get(term) || 0;
        const idf = Math.log(1 + (this.N - df + 0.5) / (df + 0.5));
        const denom = freq + this.k1 * (1 - this.b + this.b * (entry.len / this.avgLen));
        score += idf * ((freq * (this.k1 + 1)) / denom);
      }

      // Exact / prefix / substring boosts for intuitive interactive search
      if (entry.nameLower === qLower) {
        score += 25;
      } else if (entry.nameLower.startsWith(qLower)) {
        score += 12;
      } else if (entry.nameLower.includes(qLower)) {
        score += 6;
      } else if (qLower.length >= 2 && entry.descLower.includes(qLower)) {
        score += 2.5;
      }

      if (score > 0) {
        scored.push({ ...entry.doc, score: Number(score.toFixed(3)) });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    return scored.slice(0, limit);
  }
}
