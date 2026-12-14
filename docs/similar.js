// Product similarity: decides whether a product is a reasonable substitute
// for another one. Used by the comparison page (and mirrored in the Rami Levy
// userscript). Score is 0..1; below SIM_THRESHOLD a candidate isn't offered.
const SIM_THRESHOLD = 0.55;

// Words that say nothing about what the product is.
const SIM_STOP = new Set(["גרם", "גר", "מל", "ליטר", "יח", "יחידה", "יחידות", "קג", "קילו", "בדצ", "מהדרין",
  "כשר", "מארז", "שקית", "בקבוק", "פחית", "חדש", "ללא", "עם", "של", "בטעם", "לפסח", "מבצע", "ארוז", "ממשק"]);

function simTokens(name) {
  const s = String(name || "").replace(/['"׳״`]/g, "");
  const pct = new Set([...s.matchAll(/(\d+(?:\.\d+)?)\s*%|%\s*(\d+(?:\.\d+)?)/g)].map(m => parseFloat(m[1] || m[2]) + "%"));
  const words = (s.match(/[֐-׿a-zA-Z]{2,}/g) || []).map(w => w.toLowerCase()).filter(w => !SIM_STOP.has(w));
  return { words, set: new Set(words), pct };
}

// Size in base units: grams or millilitres (or count of units).
function simSize(q, name) {
  const unitOf = u => {
    u = String(u || "").replace(/['"׳״]/g, "");
    if (/^(קג|קילו|קילוגרם|kg)/.test(u)) return ["g", 1000];
    if (/^(גרם|גר|ג|g)$/.test(u) || /^גרם/.test(u)) return ["g", 1];
    if (/^(מל|מיליליטר|ml)/.test(u)) return ["ml", 1];
    if (/^(ליטר|ל|l)$/.test(u) || /^ליטר/.test(u)) return ["ml", 1000];
    return null;
  };
  const m1 = String(q || "").match(/(\d+(?:\.\d+)?)\s*(\S+)/);
  if (m1 && parseFloat(m1[1]) > 0) {
    const u = unitOf(m1[2]);
    if (u) return { v: parseFloat(m1[1]) * u[1], u: u[0] };
  }
  const m2 = String(name || "").replace(/['"׳״]/g, "").match(/(\d+(?:\.\d+)?)\s*(קג|קילו|גרם|גר|ג|מל|ליטר|ל)(?![֐-׿])/);
  if (m2) {
    const u = unitOf(m2[2]);
    if (u) return { v: parseFloat(m2[1]) * u[1], u: u[0] };
  }
  return null;
}

// Generic first words that don't say what the product is ("גבינת קוטג" is a cottage).
const SIM_GENERIC = new Set(["גבינת", "גבינה", "מארז", "חבילת", "סלט", "ארוחת"]);
const simType = words => words.find(w => !SIM_GENERIC.has(w)) || words[0];

// a, b: {name, maker, q, price}
function similarity(a, b) {
  const ta = simTokens(a.name), tb = simTokens(b.name);
  if (!ta.words.length || !tb.words.length) return 0;
  const shared = [...ta.set].filter(w => tb.set.has(w)).length;
  if (!shared) return 0;
  const dice = 2 * shared / (ta.set.size + tb.set.size);
  // Same kind of product: the first meaningful word matches ("קוטג" = "קוטג").
  const typeMatch = simType(ta.words) === simType(tb.words) ? 1 : 0;

  let sizeSim = 0.5;
  const sa = simSize(a.q, a.name), sb = simSize(b.q, b.name);
  if (sa && sb) sizeSim = sa.u === sb.u ? Math.min(sa.v, sb.v) / Math.max(sa.v, sb.v) : 0;

  const makerWord = m => String(m || "").replace(/['"׳״]/g, "").split(/\s+/)[0] || "";
  const makerSim = makerWord(a.maker) && makerWord(a.maker) === makerWord(b.maker) ? 1 : 0;

  let unitPriceSim = 0.5;
  if (sa && sb && sa.u === sb.u && a.price && b.price) {
    const ua = a.price / sa.v, ub = b.price / sb.v;
    unitPriceSim = Math.min(ua, ub) / Math.max(ua, ub);
  }

  let score = 0.35 * dice + 0.3 * typeMatch + 0.15 * sizeSim + 0.1 * makerSim + 0.1 * unitPriceSim;
  // Different fat % (3% vs 1%) is a different product; a missing % is a weaker match.
  if (ta.pct.size && tb.pct.size && ![...ta.pct].some(p => tb.pct.has(p))) score *= 0.6;
  else if (ta.pct.size && !tb.pct.size) score *= 0.85;
  return score;
}

// Price per 100 g / 100 ml / unit, for display.
function unitPriceText(price, q, name) {
  const s = simSize(q, name);
  if (!s || !price) return "";
  return `₪${(price / s.v * 100).toFixed(2)} ל-100 ${s.u === "g" ? "גרם" : "מ\"ל"}`;
}

if (typeof module !== "undefined") module.exports = { similarity, simSize, simTokens, unitPriceText, SIM_THRESHOLD };
