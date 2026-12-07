// ==UserScript==
// @name         רמי לוי - מילוי עגלה מהשוואת המחירים
// @namespace    https://tzachi9164-spec.github.io/shopping-compare/
// @version      0.1.0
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
 * 2. This script listens to the site's own API requests to pick up the login
 *    headers (authorization, ecomtoken) and the store id. They stay in memory
 *    only and are sent only to rami-levy.co.il. Nothing is stored or sent elsewhere.
 * 3. Each product is looked up by barcode. If it is missing or not available in
 *    the store, the user picks one of up to 3 alternatives (or skips it).
 * 4. The cart is sent to the site, and the browser moves to the checkout page,
 *    where the site merges it into the visible cart. The script never touches payment.
 * 5. On the checkout page a "learning" log records the shape of the site's
 *    requests (no personal values), to build automatic delivery-slot choice later.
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

  // ---------- 1. Capture login headers and store id from the site's own requests ----------
  const auth = { authorization: null, ecomtoken: null, store: null };
  const AUTH_HEADERS = ["authorization", "ecomtoken"];

  function noteHeaders(headers) {
    if (!headers) return;
    const entries = headers instanceof Headers ? [...headers.entries()]
      : Array.isArray(headers) ? headers : Object.entries(headers);
    for (const [k, v] of entries) {
      const key = String(k).toLowerCase();
      if (AUTH_HEADERS.includes(key) && v && !/undefined|null/.test(v) && v !== "Bearer ") auth[key] = v;
    }
  }
  function noteBody(body) {
    if (typeof body !== "string") return;
    try {
      const j = JSON.parse(body);
      if (j && j.store && !auth.store) auth.store = String(j.store);
    } catch (e) { /* not JSON */ }
  }
  const isRamiLevy = url => /(^|\.)rami-levy\.co\.il/.test(new URL(url, location.href).hostname);

  const origOpen = XMLHttpRequest.prototype.open;
  const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this._scx = { method, url: String(url) };
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    if (this._scx && isRamiLevy(this._scx.url)) noteHeaders([[k, v]]);
    return origSetHeader.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    const info = this._scx;
    if (info && isRamiLevy(info.url)) {
      noteBody(body);
      this.addEventListener("load", () => learn(info.method, info.url, body, this.responseText));
    }
    return origSend.apply(this, arguments);
  };
  const origFetch = W.fetch;
  W.fetch = function (input, init) {
    try {
      const url = typeof input === "string" ? input : input.url;
      if (isRamiLevy(url) && !(init && init._scx)) {
        noteHeaders(init && init.headers);
        if (input instanceof Request) noteHeaders(input.headers);
        noteBody(init && init.body);
        const p = origFetch.apply(this, arguments);
        p.then(r => r.clone().text()).then(t => learn((init && init.method) || "GET", url, init && init.body, t)).catch(() => {});
        return p;
      }
    } catch (e) { /* never break the site */ }
    return origFetch.apply(this, arguments);
  };

  // ---------- 2. Learning log (shape only, no personal values) ----------
  function learningActive() { return location.pathname.startsWith(CHECKOUT_PATH); }
  function sanitize(v, depth = 0) {
    if (depth > 4) return "…";
    if (Array.isArray(v)) return v.slice(0, 3).map(x => sanitize(x, depth + 1)).concat(v.length > 3 ? [`…(${v.length})`] : []);
    if (v && typeof v === "object") {
      const o = {};
      for (const k of Object.keys(v).slice(0, 40)) {
        if (/token|auth|password|phone|mail|card|cvv|address|street|name|first|last|id_number|tz/i.test(k)) { o[k] = "<hidden>"; continue; }
        o[k] = sanitize(v[k], depth + 1);
      }
      return o;
    }
    if (typeof v === "string") {
      if (/^\d{4}-\d{2}-\d{2}/.test(v) || /^\d{1,2}:\d{2}/.test(v)) return v;  // dates/times are what we need
      if (v.length > 20 || /@|\d{7,}/.test(v)) return "<str>";
      return v;
    }
    if (typeof v === "number" && String(v).length >= 7) return "<num>";
    return v;
  }
  function learn(method, url, reqBody, respText) {
    if (!learningActive()) return;
    try {
      const u = new URL(url, location.href);
      if (/\.(js|css|png|jpe?g|svg|webp|woff2?)$/i.test(u.pathname)) return;
      let req = null, resp = null;
      try { req = sanitize(JSON.parse(reqBody)); } catch (e) { req = reqBody ? "<non-json>" : null; }
      try { resp = sanitize(JSON.parse(respText)); } catch (e) { resp = respText ? "<non-json>" : null; }
      const log = JSON.parse(localStorage.getItem(KEY_LOG) || "[]");
      log.push({ t: new Date().toISOString().slice(11, 19), m: String(method).toUpperCase(), path: u.host + u.pathname, q: [...u.searchParams.keys()], req, resp: JSON.stringify(resp).slice(0, 1500) });
      localStorage.setItem(KEY_LOG, JSON.stringify(log.slice(-60)));
      updateLogCount();
    } catch (e) { /* ignore */ }
  }

  // ---------- 3. Small UI panel ----------
  let panel, body;
  function ui() {
    if (panel) return;
    panel = document.createElement("div");
    panel.dir = "rtl";
    panel.style.cssText = "position:fixed;z-index:2147483647;left:8px;right:8px;bottom:8px;max-height:70vh;overflow:auto;background:#fff;color:#1d232b;border:2px solid #1f6feb;border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.25);font:15px system-ui,Arial,sans-serif;padding:12px";
    panel.innerHTML = '<div style="display:flex;justify-content:space-between;align-items:center"><b>🛒 מילוי עגלה</b><button data-x style="border:0;background:none;font-size:20px">✕</button></div><div data-body style="margin-top:8px"></div>';
    panel.querySelector("[data-x]").onclick = () => { panel.remove(); panel = null; };
    body = panel.querySelector("[data-body]");
    (document.body || document.documentElement).appendChild(panel);
  }
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const btn = (label, attrs = "") => `<button ${attrs} style="font:inherit;padding:8px 12px;margin:4px 0 0 6px;border-radius:8px;border:1px solid #ccd;background:#f4f6fa">${label}</button>`;
  function say(html) { ui(); body.innerHTML = html; }
  function ask(html, choices) {
    // choices: [{label, value}] -> resolves to the chosen value
    return new Promise(resolve => {
      say(html + "<div>" + choices.map((c, i) => btn(esc(c.label), `data-c="${i}"`)).join("") + "</div>");
      body.querySelectorAll("[data-c]").forEach(b => b.onclick = () => resolve(choices[+b.dataset.c].value));
    });
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const money = n => "₪" + Number(n || 0).toFixed(2);

  // ---------- 4. Rami Levy API calls (with the captured headers) ----------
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
  const available = p => !Array.isArray(p.available_in) || p.available_in.map(String).includes(String(auth.store));

  async function alternatives(wanted, found) {
    // Search by the first words of the name; prefer the same sub-group and a close price.
    const words = (wanted.name || nameOf(found)).replace(/[^֐-׿a-zA-Z0-9 ]/g, " ").split(/\s+/).filter(w => w.length > 1);
    const tries = [words.slice(0, 2).join(" "), words[0]].filter(Boolean);
    let pool = [];
    for (const q of tries) {
      pool = (await search(q)).filter(p => available(p) && String(p.barcode) !== wanted.code);
      if (pool.length >= 3) break;
    }
    const sub = found && found.subGroup && found.subGroup.id;
    const target = found ? priceOf(found) : (wanted.price || 0);
    pool.sort((a, b) => ((b.subGroup && b.subGroup.id === sub) - (a.subGroup && a.subGroup.id === sub)) || (Math.abs(priceOf(a) - target) - Math.abs(priceOf(b) - target)));
    return pool.slice(0, 3);
  }

  // ---------- 5. Main flow ----------
  async function waitForAuth(seconds) {
    for (let i = 0; i < seconds * 2; i++) {
      if (auth.authorization && auth.store) return true;
      await sleep(500);
    }
    return !!(auth.authorization && auth.store);
  }

  async function fillCart(list) {
    say("⏳ מתחבר לחשבון שלך באתר…");
    if (!(await waitForAuth(20))) {
      const again = await ask("❌ לא זוהתה התחברות לאתר.<br>ודא שאתה <b>מחובר לחשבון</b> ושבחרת כתובת למשלוח, גלול קצת בדף או פתח קטגוריה כלשהי, ואז לחץ \"נסה שוב\".",
        [{ label: "נסה שוב", value: true }, { label: "ביטול", value: false }]);
      if (again) return fillCart(list);
      localStorage.removeItem(KEY_PENDING); return;
    }
    const go = await ask(`נמצאו <b>${list.length}</b> מוצרים למילוי.<br>⚠️ לפני שממשיכים: ודא שהעגלה באתר <b>ריקה</b>. מוצרים שכבר בעגלה יישארו בה.`,
      [{ label: "המשך", value: true }, { label: "ביטול", value: false }]);
    if (!go) { localStorage.removeItem(KEY_PENDING); say("בוטל."); return; }

    const items = {}, added = [], replaced = [], missing = [];
    for (let i = 0; i < list.length; i++) {
      const w = list[i];
      say(`🔎 מחפש מוצר ${i + 1} מתוך ${list.length}:<br>${esc(w.name || w.code)}`);
      let found = null;
      try { found = (await search(w.code)).find(p => String(p.barcode) === w.code) || null; }
      catch (e) { return fail(e); }
      if (found && available(found)) {
        items[found.id] = Number(w.qty).toFixed(2);
        added.push({ name: nameOf(found), qty: w.qty, price: priceOf(found) });
        continue;
      }
      let alts = [];
      try { alts = await alternatives(w, found); } catch (e) { return fail(e); }
      const why = found ? "אזל במלאי בסניף שלך" : "לא נמצא באתר";
      const pick = alts.length ? await ask(`⚠️ <b>${esc(w.name || nameOf(found) || w.code)}</b>: ${why}.<br>בחר חלופה:`,
        alts.map(p => ({ label: `${nameOf(p)} · ${money(priceOf(p))}`, value: p })).concat([{ label: "דלג על המוצר", value: null }]))
        : null;
      if (pick) {
        items[pick.id] = Number(w.qty).toFixed(2);
        replaced.push({ from: w.name || w.code, to: nameOf(pick), qty: w.qty, price: priceOf(pick) });
      } else {
        missing.push(w.name || w.code);
      }
    }

    if (!Object.keys(items).length) { say("לא נמצאו מוצרים להוספה."); localStorage.removeItem(KEY_PENDING); return; }
    say("⏳ מכניס לעגלה…");
    const supplyAt = new Date(); supplyAt.setDate(supplyAt.getDate() + 1); supplyAt.setHours(0, 0, 0, 0);
    let res;
    try { res = await api(CART_URL, { store: auth.store, isClub: 0, supplyAt: supplyAt.toISOString(), items, meta: null }); }
    catch (e) { return fail(e); }
    const accepted = new Set((Array.isArray(res.items) ? res.items : []).map(x => String(x.id)));
    const rejected = Object.keys(items).filter(id => !accepted.has(id));
    localStorage.removeItem(KEY_PENDING);
    localStorage.setItem(KEY_SUMMARY, JSON.stringify({ added, replaced, missing, rejected: rejected.length, total: res.price, at: Date.now() }));
    localStorage.setItem(KEY_LOG, "[]");
    say("✅ העגלה מולאה. עובר לעמוד התשלום…");
    await sleep(800);
    location.href = "https://www.rami-levy.co.il" + CHECKOUT_PATH;
  }

  function fail(e) {
    const m = String(e && e.message);
    const text = m === "auth" ? "פג תוקף ההתחברות. התחבר מחדש לאתר ונסה שוב מדף ההשוואה."
      : m === "blocked" ? "האתר חסם את הבקשה (הגנת Cloudflare). רענן את הדף ונסה שוב."
      : "שגיאה בתקשורת עם האתר (" + esc(m) + "). נסה שוב.";
    say("❌ " + text);
  }

  // ---------- 6. Checkout page: summary + learning log ----------
  function updateLogCount() {
    const el = panel && panel.querySelector("[data-logcount]");
    if (el) el.textContent = JSON.parse(localStorage.getItem(KEY_LOG) || "[]").length;
  }
  function showSummary() {
    const s = JSON.parse(localStorage.getItem(KEY_SUMMARY) || "null");
    if (!s || Date.now() - s.at > 6 * 3600 * 1000) return;
    const li = arr => arr.map(x => `<li>${x}</li>`).join("");
    say(`<b>✅ סיכום המילוי</b>
      <div>נכנסו לעגלה: ${s.added.length + s.replaced.length} מוצרים${s.total != null ? ` · סה"כ מוצרים לפי האתר: ${money(s.total)}` : ""}</div>
      ${s.replaced.length ? `<div style="margin-top:6px">🔁 הוחלפו:<ul>${li(s.replaced.map(r => `${esc(r.from)} ← ${esc(r.to)}`))}</ul></div>` : ""}
      ${s.missing.length ? `<div style="margin-top:6px">⛔ חסרים (לא נכנסו):<ul>${li(s.missing.map(esc))}</ul></div>` : ""}
      ${s.rejected ? `<div style="color:#9a5b00">⚠️ ${s.rejected} מוצרים לא התקבלו באתר. בדוק את העגלה.</div>` : ""}
      <div style="margin-top:8px;color:#555">אם העגלה נראית ריקה, רענן את הדף.<br>
      <b>עכשיו:</b> בחר מועד משלוח <b>ידנית</b> כרגיל, ואז לחץ "העתק רישום" ושלח לClaude. בעזרת זה ייבנה בחירת מועד אוטומטית. (נרשמו: <span data-logcount>0</span> פעולות)</div>
      ${btn("📋 העתק רישום", "data-copylog")} ${btn("סגור", "data-close")}
      <div data-copymsg style="font-size:13px;color:#555"></div>`);
    updateLogCount();
    body.querySelector("[data-close]").onclick = () => { localStorage.removeItem(KEY_SUMMARY); panel.remove(); panel = null; };
    body.querySelector("[data-copylog]").onclick = async () => {
      const text = "RL-LOG " + localStorage.getItem(KEY_LOG);
      const msg = body.querySelector("[data-copymsg]");
      try { await navigator.clipboard.writeText(text); msg.textContent = "הועתק ✅ הדבק בצ'אט עם Claude."; }
      catch (e) {
        msg.innerHTML = '<textarea style="width:100%;height:120px" readonly>' + esc(text) + "</textarea>סמן הכול והעתק.";
      }
    };
  }

  // ---------- 7. Start ----------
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
    if (pending && !location.pathname.startsWith(CHECKOUT_PATH)) { fillCart(parseList(pending)); return; }
    if (location.pathname.startsWith(CHECKOUT_PATH)) showSummary();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
