// ==UserScript==
// @name         רמי לוי - מילוי עגלה מהשוואת המחירים
// @namespace    https://tzachi9164-spec.github.io/shopping-compare/
// @version      0.2.1
// @description  ממלא את העגלה באתר רמי לוי לפי הסל מדף ההשוואה, ועוצר לפני התשלום.
// @match        https://www.rami-levy.co.il/*
// @run-at       document-start
// @grant        none
// @sandbox      raw
// @inject-into  page
// @downloadURL  https://tzachi9164-spec.github.io/shopping-compare/userscripts/ramilevy-cart.user.js
// @updateURL    https://tzachi9164-spec.github.io/shopping-compare/userscripts/ramilevy-cart.user.js
// ==/UserScript==

/*
 * How it works
 * 1. The comparison page opens https://www.rami-levy.co.il/he#scx=<barcode:qty:name,...>
 *    (substitutes chosen on the comparison page are already in the list).
 * 2. This script listens to the site's own API requests to pick up the login
 *    headers (authorization, ecomtoken) and the store id. They stay in memory
 *    only and are sent only to rami-levy.co.il. Nothing is stored or sent elsewhere.
 * 3. Each product is looked up by barcode. Only if it is out of stock right now,
 *    a dialog offers similar products (or skipping it).
 * 4. The cart is sent to the site and the browser moves to the checkout page,
 *    where the site merges it into the visible cart. The script never touches payment.
 * 5. UI: a small progress note while filling; a dialog only when a decision is
 *    needed; on checkout a small 🛒 button with the summary and the learning log.
 * 6. Learning log (checkout page only, and only after "הפעל מצב למידה"): the shape of
 *    the site's requests, without personal values, to build automatic delivery-slot choice later.
 * 7. Dormant by default: the request hooks are installed only while a fill is pending
 *    or learning mode is on, so normal browsing (and checkout) is left untouched.
 */
(function () {
  "use strict";
  const W = window;
  const KEY_PENDING = "scx.pending";
  const KEY_SUMMARY = "scx.summary";
  const KEY_LOG = "scx.log";
  const CATALOG_URL = "https://www.rami-levy.co.il/api/catalog";
  const CART_URL = "https://www.rami-levy.co.il/api/v2/cart";
  const CHECKOUT_PATH = "/he/dashboard/checkout";
  const KEY_LEARN = "scx.learn";  // sessionStorage: learning mode for this tab only
  const onCheckout = () => location.pathname.startsWith(CHECKOUT_PATH);
  const learning = sessionStorage.getItem(KEY_LEARN) === "1";
  const fillPending = /scx=/.test(location.hash) || (!!localStorage.getItem(KEY_PENDING) && !onCheckout());

  // ---------- 1. Capture login headers and store id from the site's own requests ----------
  const auth = { authorization: null, ecomtoken: null, store: null };
  function noteHeaders(headers) {
    if (!headers) return;
    const entries = headers instanceof Headers ? [...headers.entries()]
      : Array.isArray(headers) ? headers : Object.entries(headers);
    for (const [k, v] of entries) {
      const key = String(k).toLowerCase();
      if ((key === "authorization" || key === "ecomtoken") && v && !/undefined|null/.test(v) && v !== "Bearer ") auth[key] = v;
    }
  }
  function noteBody(body) {
    if (typeof body !== "string") return;
    try { const j = JSON.parse(body); if (j && j.store && !auth.store) auth.store = String(j.store); } catch (e) { /* not JSON */ }
  }
  const isRamiLevy = url => /(^|\.)rami-levy\.co\.il$/.test(new URL(url, location.href).hostname);

  const origFetch = W.fetch;
  if (fillPending || learning) installHooks();
  function installHooks() {
  const origOpen = XMLHttpRequest.prototype.open;
  const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this._scx = { method, url: String(url) };
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    try { if (this._scx && isRamiLevy(this._scx.url)) noteHeaders([[k, v]]); } catch (e) { /* ignore */ }
    return origSetHeader.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    try {
      const info = this._scx;
      if (info && isRamiLevy(info.url)) {
        noteBody(body);
        if (learning) this.addEventListener("load", () => {
          const t = this.responseType === "" || this.responseType === "text" ? this.responseText : null;
          learn(info.method, info.url, body, t);
        });
      }
    } catch (e) { /* ignore */ }
    return origSend.apply(this, arguments);
  };
  W.fetch = function (input, init) {
    try {
      const url = typeof input === "string" ? input : input.url;
      if (isRamiLevy(url) && !(init && init._scx)) {
        noteHeaders(init && init.headers);
        if (input instanceof Request) noteHeaders(input.headers);
        noteBody(init && init.body);
        const p = origFetch.apply(this, arguments);
        if (learning) p.then(r => r.clone().text()).then(t => learn((init && init.method) || "GET", url, init && init.body, t)).catch(() => {});
        return p;
      }
    } catch (e) { /* never break the site */ }
    return origFetch.apply(this, arguments);
  };
  }

  // ---------- 2. Learning log: shape only, no personal values ----------
  const PERSONAL_KEY = /token|auth|password|phone|mail|card|cvv|address|street|apartment|floor|entrance|zip|name|first|last|identity|id_number|tz|birth|accounting|coupon/i;
  // Endpoints whose responses are about the customer, not about delivery: keep the URL only.
  const PERSONAL_PATH = /customer|clubs|user|profile|orders|coupon|wallet|cards|address/i;
  function sanitize(v, depth = 0) {
    if (depth > 4) return "…";
    if (Array.isArray(v)) return v.slice(0, 3).map(x => sanitize(x, depth + 1)).concat(v.length > 3 ? [`…(${v.length})`] : []);
    if (v && typeof v === "object") {
      const o = {};
      for (const k of Object.keys(v).slice(0, 40)) o[k] = PERSONAL_KEY.test(k) ? "<hidden>" : sanitize(v[k], depth + 1);
      return o;
    }
    if (typeof v === "string") {
      if (/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2})?/.test(v) || /^\d{1,2}:\d{2}(:\d{2})?$/.test(v)) return v;  // dates/times are what we need
      if (v.length > 20 || /@|\d{5,}/.test(v)) return "<str>";
      return v;
    }
    if (typeof v === "number" && String(Math.trunc(v)).length >= 5) return "<num>";
    return v;
  }
  function learn(method, url, reqBody, respText) {
    if (!learning || !onCheckout()) return;
    try {
      const u = new URL(url, location.href);
      if (/\.(js|css|png|jpe?g|svg|webp|woff2?|json)$/i.test(u.pathname) || /cdn-cgi|static\/menu|api\/menu/.test(u.pathname)) return;
      const path = u.host + u.pathname.replace(/\/\d{3,}(?=\/|$)/g, "/:n");  // hide ids in the URL
      let req = null, resp = null;
      try { req = sanitize(JSON.parse(reqBody)); } catch (e) { req = reqBody ? "<non-json>" : null; }
      if (PERSONAL_PATH.test(u.pathname)) resp = "<skipped>";
      else { try { resp = sanitize(JSON.parse(respText)); } catch (e) { resp = respText ? "<non-json>" : null; } }
      const log = JSON.parse(localStorage.getItem(KEY_LOG) || "[]");
      log.push({ t: new Date().toISOString().slice(11, 19), m: String(method).toUpperCase(), path, q: [...u.searchParams.keys()], req, resp: JSON.stringify(resp).slice(0, 1500) });
      localStorage.setItem(KEY_LOG, JSON.stringify(log.slice(-80)));
      updateLogCount();
    } catch (e) { /* ignore */ }
  }

  // ---------- 3. UI: progress note, decision dialog, checkout button ----------
  const BASE = "font:15px system-ui,Arial,sans-serif;direction:rtl;color:#1d232b;z-index:2147483647;position:fixed;";
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const money = n => "₪" + Number(n || 0).toFixed(2);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const root = () => document.body || document.documentElement;
  const btnStyle = "font:inherit;padding:8px 12px;margin:4px 0 0 6px;border-radius:8px;border:1px solid #ccd;background:#f4f6fa";

  let toastEl;
  function toast(text) {  // small note at the top; doesn't block the page
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.style.cssText = BASE + "top:8px;left:50%;transform:translateX(-50%);max-width:90vw;background:#1d232b;color:#fff;padding:6px 12px;border-radius:16px;font-size:13px;box-shadow:0 2px 10px rgba(0,0,0,.3);pointer-events:none";
      root().appendChild(toastEl);
    }
    toastEl.textContent = text;
  }
  function hideToast() { if (toastEl) { toastEl.remove(); toastEl = null; } }

  // A dialog that appears only when a decision is needed. Resolves to the chosen value.
  function dialog(html, choices) {
    return new Promise(resolve => {
      const wrap = document.createElement("div");
      wrap.style.cssText = BASE + "inset:0;background:rgba(0,0,0,.35);display:flex;align-items:flex-end;justify-content:center";
      wrap.innerHTML = `<div style="background:#fff;width:100%;max-width:560px;max-height:75vh;overflow:auto;border-radius:12px 12px 0 0;padding:14px">
        <div>${html}</div><div style="margin-top:8px">${choices.map((c, i) =>
          `<button data-c="${i}" style="${btnStyle};display:block;width:100%;text-align:right">${c.label}</button>`).join("")}</div></div>`;
      wrap.querySelectorAll("[data-c]").forEach(b => b.onclick = () => { wrap.remove(); resolve(choices[+b.dataset.c].value); });
      root().appendChild(wrap);
    });
  }

  // ---------- 4. Product similarity (same rules as the comparison page) ----------
  const SIM_THRESHOLD = 0.55;
  const SIM_STOP = new Set(["גרם", "גר", "מל", "ליטר", "יח", "יחידה", "יחידות", "קג", "קילו", "בדצ", "מהדרין",
    "כשר", "מארז", "שקית", "בקבוק", "פחית", "חדש", "ללא", "עם", "של", "בטעם", "לפסח", "מבצע", "ארוז", "ממשק"]);
  const SIM_GENERIC = new Set(["גבינת", "גבינה", "מארז", "חבילת", "סלט", "ארוחת"]);
  function simTokens(name) {
    const s = String(name || "").replace(/['"׳״`]/g, "");
    const pct = new Set([...s.matchAll(/(\d+(?:\.\d+)?)\s*%|%\s*(\d+(?:\.\d+)?)/g)].map(m => parseFloat(m[1] || m[2]) + "%"));
    const words = (s.match(/[֐-׿a-zA-Z]{2,}/g) || []).map(w => w.toLowerCase()).filter(w => !SIM_STOP.has(w));
    return { words, set: new Set(words), pct };
  }
  function simSize(name) {
    const m = String(name || "").replace(/['"׳״]/g, "").match(/(\d+(?:\.\d+)?)\s*(קג|קילו|גרם|גר|ג|מל|ליטר|ל)(?![֐-׿])/);
    if (!m) return null;
    const v = parseFloat(m[1]), u = m[2];
    if (/^(קג|קילו)/.test(u)) return { v: v * 1000, u: "g" };
    if (/^(גרם|גר|ג)$/.test(u)) return { v, u: "g" };
    if (u === "מל") return { v, u: "ml" };
    return { v: v * 1000, u: "ml" };
  }
  function similarity(a, b) {  // a, b: {name, price, subGroup}
    const ta = simTokens(a.name), tb = simTokens(b.name);
    if (!ta.words.length || !tb.words.length) return 0;
    const shared = [...ta.set].filter(w => tb.set.has(w)).length;
    if (!shared) return 0;
    const dice = 2 * shared / (ta.set.size + tb.set.size);
    const type = w => w.find(x => !SIM_GENERIC.has(x)) || w[0];
    const typeMatch = type(ta.words) === type(tb.words) || (a.subGroup && a.subGroup === b.subGroup) ? 1 : 0;
    let sizeSim = 0.5, unitPriceSim = 0.5;
    const sa = simSize(a.name), sb = simSize(b.name);
    if (sa && sb) {
      sizeSim = sa.u === sb.u ? Math.min(sa.v, sb.v) / Math.max(sa.v, sb.v) : 0;
      if (sa.u === sb.u && a.price && b.price) { const ua = a.price / sa.v, ub = b.price / sb.v; unitPriceSim = Math.min(ua, ub) / Math.max(ua, ub); }
    }
    const sameGroup = a.subGroup && a.subGroup === b.subGroup ? 1 : 0;
    let score = 0.3 * dice + 0.25 * typeMatch + 0.15 * sizeSim + 0.15 * sameGroup + 0.15 * unitPriceSim;
    if (ta.pct.size && tb.pct.size && ![...ta.pct].some(p => tb.pct.has(p))) score *= 0.6;
    else if (ta.pct.size && !tb.pct.size) score *= 0.85;
    return score;
  }

  // ---------- 5. Rami Levy API calls (with the captured headers) ----------
  async function api(url, payload) {
    const r = await origFetch(url, {
      _scx: true, method: "POST", credentials: "include",
      headers: { "accept": "application/json, text/plain, */*", "content-type": "application/json;charset=UTF-8", "locale": "he",
        ...(auth.authorization ? { authorization: auth.authorization } : {}), ...(auth.ecomtoken ? { ecomtoken: auth.ecomtoken } : {}) },
      body: JSON.stringify(payload),
    });
    const type = r.headers.get("content-type") || "";
    if (!type.includes("json")) throw new Error("blocked");
    if (r.status === 401 || r.status === 403) throw new Error("auth");
    if (!r.ok) throw new Error("http " + r.status);
    return r.json();
  }
  async function search(q) {
    const j = await api(CATALOG_URL, { q: String(q), aggs: 0, store: auth.store });
    return Array.isArray(j.data) ? j.data : [];
  }
  const priceOf = p => Number(p && p.price && typeof p.price === "object" ? p.price.price : p && p.price) || 0;
  const nameOf = p => (p && (p.name || (p.he && p.he.name) || p.product_name)) || "";
  const groupOf = p => p && p.subGroup && p.subGroup.id;
  const available = p => !Array.isArray(p.available_in) || p.available_in.map(String).includes(String(auth.store));

  async function alternatives(wanted, found) {
    const ref = { name: wanted.name || nameOf(found), price: found ? priceOf(found) : 0, subGroup: groupOf(found) };
    const words = simTokens(ref.name).words;
    const queries = [...new Set([words.slice(0, 2).join(" "), words[0], ref.name].filter(Boolean))];
    const seen = new Map();
    for (const q of queries) {
      for (const p of await search(q)) {
        if (String(p.barcode) === wanted.code || !available(p) || seen.has(p.id)) continue;
        seen.set(p.id, [similarity(ref, { name: nameOf(p), price: priceOf(p), subGroup: groupOf(p) }), p]);
      }
      if ([...seen.values()].filter(x => x[0] >= SIM_THRESHOLD).length >= 3) break;
    }
    return [...seen.values()].filter(x => x[0] >= SIM_THRESHOLD).sort((a, b) => b[0] - a[0]).slice(0, 4).map(x => x[1]);
  }

  // ---------- 6. Main flow ----------
  async function waitForAuth(seconds) {
    for (let i = 0; i < seconds * 2; i++) {
      if (auth.authorization && auth.store) return true;
      await sleep(500);
    }
    return !!(auth.authorization && auth.store);
  }

  async function fillCart(list) {
    toast("🛒 מתחבר לחשבון שלך באתר…");
    if (!(await waitForAuth(20))) {
      hideToast();
      const again = await dialog("❌ <b>לא זוהתה התחברות לאתר.</b><br>ודא שאתה מחובר לחשבון ושבחרת כתובת למשלוח, גלול קצת או פתח קטגוריה כלשהי, ואז לחץ \"נסה שוב\".",
        [{ label: "נסה שוב", value: true }, { label: "ביטול", value: false }]);
      if (again) return fillCart(list);
      localStorage.removeItem(KEY_PENDING); return;
    }

    const items = {}, added = [], replaced = [], missing = [];
    for (let i = 0; i < list.length; i++) {
      const w = list[i];
      toast(`🛒 ממלא עגלה… ${i + 1}/${list.length}`);
      let found = null;
      try { found = (await search(w.code)).find(p => String(p.barcode) === w.code) || null; }
      catch (e) { return fail(e); }
      if (found && available(found)) {
        items[found.id] = Number(w.qty).toFixed(2);
        added.push(nameOf(found));
        continue;
      }
      // Out of stock right now (or not on the site): ask.
      let alts = [];
      try { alts = await alternatives(w, found); } catch (e) { return fail(e); }
      hideToast();
      const why = found ? "אזל במלאי ברגע זה" : "לא נמצא באתר";
      const pick = await dialog(`⚠️ <b>${esc(w.name || nameOf(found) || w.code)}</b>: ${why}.<br>${alts.length ? "בחר מוצר דומה:" : "לא נמצא מוצר מספיק דומה."}`,
        alts.map(p => ({ label: `${esc(nameOf(p))} · <b>${money(priceOf(p))}</b>`, value: p })).concat([{ label: "דלג על המוצר", value: null }]));
      if (pick) {
        items[pick.id] = Number(w.qty).toFixed(2);
        replaced.push({ from: w.name || w.code, to: nameOf(pick) });
      } else {
        missing.push(w.name || w.code);
      }
    }

    if (!Object.keys(items).length) { hideToast(); localStorage.removeItem(KEY_PENDING); await dialog("לא נמצאו מוצרים להוספה.", [{ label: "סגור", value: 0 }]); return; }
    toast("🛒 מכניס לעגלה…");
    const supplyAt = new Date(); supplyAt.setDate(supplyAt.getDate() + 1); supplyAt.setHours(0, 0, 0, 0);
    let res;
    try { res = await api(CART_URL, { store: auth.store, isClub: 0, supplyAt: supplyAt.toISOString(), items, meta: null }); }
    catch (e) { return fail(e); }
    const accepted = new Set((Array.isArray(res.items) ? res.items : []).map(x => String(x.id)));
    const rejected = Object.keys(items).filter(id => !accepted.has(id)).length;
    localStorage.removeItem(KEY_PENDING);
    localStorage.setItem(KEY_SUMMARY, JSON.stringify({ added, replaced, missing, rejected, total: res.price, at: Date.now() }));
    localStorage.setItem(KEY_LOG, "[]");
    toast("✅ העגלה מולאה. עובר לתשלום…");
    await sleep(700);
    location.href = "https://www.rami-levy.co.il" + CHECKOUT_PATH;
  }

  async function fail(e) {
    hideToast();
    const m = String(e && e.message);
    const text = m === "auth" ? "פג תוקף ההתחברות. התחבר מחדש לאתר ונסה שוב מדף ההשוואה."
      : m === "blocked" ? "האתר חסם את הבקשה. רענן את הדף ונסה שוב."
      : "שגיאה בתקשורת עם האתר (" + esc(m) + "). נסה שוב.";
    await dialog("❌ " + text, [{ label: "סגור", value: 0 }]);
  }

  // ---------- 7. Checkout page: small 🛒 button -> summary + learning log ----------
  let fab, sheet;
  function updateLogCount() {
    const n = JSON.parse(localStorage.getItem(KEY_LOG) || "[]").length;
    if (sheet) { const el = sheet.querySelector("[data-logcount]"); if (el) el.textContent = n; }
  }
  function checkoutButton() {
    const s = JSON.parse(localStorage.getItem(KEY_SUMMARY) || "null");
    if (!learning && (!s || Date.now() - s.at > 6 * 3600 * 1000)) return;
    fab = document.createElement("button");
    fab.textContent = "🛒";
    fab.title = "סיכום מילוי העגלה";
    fab.style.cssText = BASE + "left:10px;bottom:90px;width:48px;height:48px;border-radius:50%;border:0;background:#1f6feb;color:#fff;font-size:22px;box-shadow:0 3px 12px rgba(0,0,0,.3)";
    if (learning) fab.style.background = "#c2410c";
    fab.onclick = () => (sheet ? closeSheet() : openSheet(s));
    root().appendChild(fab);
    if (learning) { toast("🔴 מצב למידה פעיל. בחר מועד משלוח, ואז 🛒 ← העתק רישום"); setTimeout(hideToast, 6000); return; }
    if (!s) return;
    const problems = s.missing.length + s.rejected;
    toast(problems ? `⚠️ העגלה מולאה, עם ${problems} בעיות. לחץ 🛒 לפרטים` : `✅ העגלה מולאה (${s.added.length + s.replaced.length} מוצרים)`);
    setTimeout(hideToast, 5000);
  }
  function closeSheet() { if (sheet) { sheet.remove(); sheet = null; } }
  function openSheet(s) {
    const li = arr => arr.map(x => `<li>${x}</li>`).join("");
    sheet = document.createElement("div");
    sheet.style.cssText = BASE + "left:8px;right:8px;bottom:146px;max-height:55vh;overflow:auto;background:#fff;border:2px solid #1f6feb;border-radius:12px;padding:12px;box-shadow:0 6px 24px rgba(0,0,0,.25)";
    sheet.innerHTML = `<div style="display:flex;justify-content:space-between"><b>${s ? "✅ סיכום המילוי" : "🔴 מצב למידה"}</b><button data-min style="${btnStyle};margin:0">מזער ⬇</button></div>
      ${s ? `<div>נכנסו לעגלה: ${s.added.length + s.replaced.length} מוצרים${s.total != null ? ` · מוצרים לפי האתר: ${money(s.total)}` : ""}</div>
      ${s.replaced.length ? `<div style="margin-top:6px">🔁 הוחלפו:<ul style="margin:2px 0;padding-right:18px">${li(s.replaced.map(r => `${esc(r.from)} ← ${esc(r.to)}`))}</ul></div>` : ""}
      ${s.missing.length ? `<div style="margin-top:6px">⛔ לא נכנסו:<ul style="margin:2px 0;padding-right:18px">${li(s.missing.map(esc))}</ul></div>` : ""}
      ${s.rejected ? `<div style="color:#9a5b00">⚠️ ${s.rejected} מוצרים לא התקבלו באתר. בדוק את העגלה.</div>` : ""}
      <div style="margin-top:8px;color:#555;font-size:14px">אם העגלה נראית ריקה, רענן את הדף.</div>` : ""}
      ${learning ? `<div style="margin-top:8px;color:#555;font-size:14px">מזער את החלון, בחר מועד משלוח ידנית, ואז לחץ שוב 🛒 ו"העתק רישום". (נרשמו: <span data-logcount>0</span>)</div>
      <button data-copy style="${btnStyle}">📋 העתק רישום</button><button data-learnoff style="${btnStyle}">כבה מצב למידה</button>`
      : `<div style="margin-top:8px;color:#555;font-size:14px"><b>לבניית בחירת מועד אוטומטית:</b> לחץ "הפעל מצב למידה" (הדף ייטען מחדש).</div>
      <button data-learnon style="${btnStyle}">🔴 הפעל מצב למידה</button>`}
      ${s ? `<button data-done style="${btnStyle}">סיימתי, הסתר</button>` : ""}
      <div data-msg style="font-size:13px;color:#555"></div>`;
    sheet.querySelector("[data-min]").onclick = closeSheet;
    const on = (sel, fn) => { const el = sheet.querySelector(sel); if (el) el.onclick = fn; };
    on("[data-done]", () => { localStorage.removeItem(KEY_SUMMARY); closeSheet(); if (!learning) fab.remove(); });
    on("[data-learnon]", () => { sessionStorage.setItem(KEY_LEARN, "1"); localStorage.setItem(KEY_LOG, "[]"); location.reload(); });
    on("[data-learnoff]", () => { sessionStorage.removeItem(KEY_LEARN); location.reload(); });
    on("[data-copy]", async () => {
      const text = "RL-LOG " + localStorage.getItem(KEY_LOG);
      const msg = sheet.querySelector("[data-msg]");
      try { await navigator.clipboard.writeText(text); msg.textContent = "הועתק ✅ הדבק בצ'אט עם Claude."; }
      catch (e) { msg.innerHTML = '<textarea style="width:100%;height:120px" readonly>' + esc(text) + "</textarea>סמן הכול והעתק."; }
    });
    root().appendChild(sheet);
    updateLogCount();
  }

  // ---------- 8. Start ----------
  function parseList(s) {
    return decodeURIComponent(s).split(",").map(part => {
      const [code, qty, ...name] = part.split(":");
      return { code: (code || "").replace(/^0+/, ""), qty: Math.max(1, parseFloat(qty) || 1), name: name.join(":") };
    }).filter(x => x.code);
  }
  function start() {
    const m = location.hash.match(/scx=([^&]+)/);
    if (m) {
      localStorage.setItem(KEY_PENDING, m[1]);
      history.replaceState(null, "", location.pathname + location.search);
    }
    const pending = localStorage.getItem(KEY_PENDING);
    if (pending && !onCheckout()) { fillCart(parseList(pending)); return; }
    if (onCheckout()) checkoutButton();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
