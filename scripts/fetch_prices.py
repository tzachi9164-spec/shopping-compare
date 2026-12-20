#!/usr/bin/env python3
"""Download the full price files of the configured online stores and merge
them into docs/data/prices.json (one entry per barcode, one price per chain).

Uses only the Python standard library so it runs anywhere (GitHub Actions too).
"""
import gzip
import html
import http.cookiejar
import io
import json
import re
import sys
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "docs" / "data" / "prices.json"

UA = "Mozilla/5.0 (compatible; shopping-compare/1.0)"

# Chains and stores to compare. "store" is the store id in the chain's files.
CHAINS = [
    {"id": "shufersal", "name": "שופרסל אונליין", "source": "shufersal", "store": "413"},
    {"id": "ramilevy", "name": "רמי לוי אונליין", "source": "cerberus", "user": "RamiLevi", "store": "039"},
    {"id": "yohananof", "name": "יוחננוף (סניף ראשל\"צ)", "source": "cerberus", "user": "yohananof", "store": "028"},
    # Super Dosh publishes under the Fresh Market account; no online store in the files,
    # so the Holon branch (039) stands in for it.
    {"id": "superdosh", "name": "סופר דוש (סניף חולון)", "source": "cerberus", "user": "freshmarket", "store": "039"},
]


def opener():
    jar = http.cookiejar.CookieJar()
    op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    op.addheaders = [("User-Agent", UA)]
    return op


def get(op, url, data=None, timeout=120):
    if data is not None:
        data = urllib.parse.urlencode(data).encode()
    with op.open(url, data=data, timeout=timeout) as r:
        return r.read()


def decompress(raw):
    if raw[:2] == b"\x1f\x8b":
        return gzip.decompress(raw)
    if raw[:2] == b"PK":
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            return z.read(z.namelist()[0])
    head = raw[:64].lstrip(b"\xef\xbb\xbf \r\n\t")
    if not (head.startswith(b"<") or raw[:2] in (b"\xff\xfe", b"\xfe\xff")):
        raise ValueError("not a gzip, zip or XML file")
    return raw


def decode(raw):
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return raw.decode("utf-16")
    return raw.decode("utf-8-sig")


# ---------- Shufersal (prices.shufersal.co.il) ----------
def fetch_shufersal(chain):
    op = opener()
    page = get(op, f"https://prices.shufersal.co.il/FileObject/UpdateCategory?catID=2&storeId={chain['store']}").decode()
    links = [html.unescape(u) for u in re.findall(r'href="(https://pricesprodpublic[^"]+)"', page)]
    links = [u for u in links if "PriceFull" in u]
    if not links:
        raise RuntimeError("no PriceFull file found")
    return decompress(get(op, links[0]))


# ---------- Cerberus (url.publishedprices.co.il) ----------
CERB = "https://url.publishedprices.co.il"


def csrf(page):
    m = re.search(r'name="csrftoken" content="([^"]+)"', page)
    return m.group(1) if m else ""


def fetch_cerberus(chain):
    op = opener()
    token = csrf(get(op, CERB + "/login").decode())
    get(op, CERB + "/login/user",
        {"r": "", "username": chain["user"], "password": "", "Submit": "Sign in", "csrftoken": token})
    token = csrf(get(op, CERB + "/file").decode())
    listing = json.loads(get(op, CERB + "/file/json/dir", {
        "sEcho": "1", "iDisplayStart": "0", "iDisplayLength": "100000",
        "sSearch": "PriceFull", "csrftoken": token, "cd": "/"}))
    # Skip files the server marks as ".locked" (seen Dec 2026: unreadable, encrypted
    # content). Newest first by the date in the file name, not by the listing time,
    # which changes when a file is re-marked.
    store_tag = f"-{chain['store']}-"
    names = [f["name"] for f in listing["aaData"]
             if f["name"].lower().startswith("pricefull") and store_tag in f["name"]
             and f["name"].lower().endswith((".gz", ".xml", ".zip"))]
    if not names:
        raise RuntimeError("no readable PriceFull file found")
    stamp = lambda n: re.sub(r"\D", "", n.split(store_tag, 1)[1])
    names.sort(key=stamp, reverse=True)
    last_err = None
    for name in names[:3]:
        try:
            return decompress(get(op, CERB + "/file/d/" + name))
        except Exception as e:  # damaged file: try the next newest
            last_err = e
            print(f"  {chain['id']}: {name} unreadable ({e}), trying older", file=sys.stderr)
    raise RuntimeError(f"no readable PriceFull file: {last_err}")


FETCHERS = {"shufersal": fetch_shufersal, "cerberus": fetch_cerberus}


def text(el, *names):
    for n in names:
        for child in el:
            if child.tag.lower() == n.lower():
                return (child.text or "").strip()
    return ""


def parse_items(xml_bytes):
    root = ET.fromstring(decode(xml_bytes).lstrip("﻿"))
    for item in root.iter():
        if item.tag.lower() != "item":
            continue
        code = text(item, "ItemCode")
        price = text(item, "ItemPrice")
        if not code or not price:
            continue
        try:
            price = round(float(price), 2)
        except ValueError:
            continue
        yield {
            "code": code.lstrip("0") or code,
            "name": text(item, "ItemName", "ItemNm"),
            "maker": text(item, "ManufacturerName", "ManufactureName"),
            "qty": text(item, "Quantity"),
            "unit": text(item, "UnitQty"),
            "weighted": text(item, "bIsWeighted") == "1",
            "price": price,
        }


def main():
    items = {}
    chains_out = []
    for idx, chain in enumerate(CHAINS):
        try:
            raw = FETCHERS[chain["source"]](chain)
            count = 0
            for it in parse_items(raw):
                # Short codes are chain-internal (e.g. produce) and can't be compared.
                if len(it["code"]) < 7:
                    continue
                e = items.setdefault(it["code"], {
                    "n": it["name"], "m": it["maker"],
                    "q": f"{it['qty']} {it['unit']}".strip(), "w": it["weighted"],
                    "p": [None] * len(CHAINS)})
                e["p"][idx] = it["price"]
                count += 1
            print(f"{chain['id']}: {count} items", file=sys.stderr)
            chains_out.append({"id": chain["id"], "name": chain["name"], "ok": True, "items": count})
        except Exception as exc:  # keep going; one chain failing shouldn't break the rest
            print(f"{chain['id']}: FAILED {exc!r}", file=sys.stderr)
            chains_out.append({"id": chain["id"], "name": chain["name"], "ok": False, "items": 0})

    if not any(c["ok"] for c in chains_out):
        sys.exit("all chains failed; keeping previous data")

    # If a chain failed, keep its prices from the previous run instead of dropping them.
    if OUT.exists() and not all(c["ok"] for c in chains_out):
        old = json.loads(OUT.read_text(encoding="utf-8"))
        old_ids = [c["id"] for c in old.get("chains", [])]
        for idx, c in enumerate(chains_out):
            if c["ok"] or c["id"] not in old_ids:
                continue
            oi = old_ids.index(c["id"])
            for code, oe in old["items"].items():
                if oe["p"][oi] is None:
                    continue
                e = items.setdefault(code, {**oe, "p": [None] * len(CHAINS)})
                e["p"][idx] = oe["p"][oi]
            c["stale"] = True

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({
        "updated": datetime.now(timezone.utc).isoformat(timespec="minutes"),
        "chains": chains_out,
        "items": items,
    }, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {len(items)} products to {OUT}", file=sys.stderr)


if __name__ == "__main__":
    main()
