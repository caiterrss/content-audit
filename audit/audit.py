#!/usr/bin/env python3
"""
Content audit: reads a live site map, fetches every page and rates it
against the seven content heuristics where a machine can.

Uses only the Python standard library. If `pyspellchecker` is installed
(the GitHub Action installs it), it also flags possible spelling mistakes.

Usage:
    python audit/audit.py                       # uses config.json
    python audit/audit.py --sitemap my.csv      # a CSV export of the Live site map tab
    python audit/audit.py --sitemap https://www.example.org/sitemap.xml
    python audit/audit.py --team "Team 3" --limit 20
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import csv
import io
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
UNASSIGNED = "Unassigned"

# ---------------------------------------------------------------- tiny DOM

VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
        "param", "source", "track", "wbr"}
DROP = {"script", "style", "noscript", "template", "svg", "iframe"}
BLOCKS = {"p", "li", "h1", "h2", "h3", "h4", "h5", "h6", "td", "th", "dd", "dt",
          "blockquote", "figcaption", "summary", "caption"}


class Node:
    __slots__ = ("tag", "attrs", "children", "parent")

    def __init__(self, tag, attrs=None, parent=None):
        self.tag = tag
        self.attrs = dict(attrs or {})
        self.children = []
        self.parent = parent

    def iter(self, tag=None):
        for c in self.children:
            if isinstance(c, Node):
                if tag is None or c.tag == tag or (isinstance(tag, (set, tuple)) and c.tag in tag):
                    yield c
                yield from c.iter(tag)

    def text(self):
        out = []
        for c in self.children:
            if isinstance(c, str):
                out.append(c)
            elif c.tag not in DROP:
                out.append(" " + c.text() + " " if c.tag in BLOCKS or c.tag in ("br", "div") else c.text())
        return re.sub(r"\s+", " ", "".join(out)).strip()

    def matches(self, sel):
        if sel.startswith("#"):
            return self.attrs.get("id") == sel[1:]
        if sel.startswith("."):
            return sel[1:] in (self.attrs.get("class") or "").split()
        m = re.fullmatch(r"\[(\w[\w-]*)=['\"]?([^'\"\]]+)['\"]?\]", sel)
        if m:
            return self.attrs.get(m.group(1)) == m.group(2)
        return self.tag == sel


class TreeBuilder(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = Node("#root")
        self.cur = self.root

    def handle_starttag(self, tag, attrs):
        node = Node(tag, [(k, v or "") for k, v in attrs], self.cur)
        self.cur.children.append(node)
        if tag not in VOID:
            self.cur = node

    def handle_startendtag(self, tag, attrs):
        self.cur.children.append(Node(tag, [(k, v or "") for k, v in attrs], self.cur))

    def handle_endtag(self, tag):
        n = self.cur
        while n is not None and n.tag != tag:
            n = n.parent
        if n is not None and n.parent is not None:
            self.cur = n.parent

    def handle_data(self, data):
        self.cur.children.append(data)


def parse_html(html: str) -> Node:
    b = TreeBuilder()
    try:
        b.feed(html)
        b.close()
    except Exception:
        pass
    return b.root


def find_first(root: Node, selectors):
    for sel in selectors:
        for n in root.iter():
            if n.matches(sel):
                return n
    return None


def strip_chrome(node: Node, extra=("nav", "aside", "footer")):
    """Remove navigation, footers and scripts so we only judge the content."""
    for n in list(node.iter()):
        if n.tag in DROP or n.tag in extra or n.attrs.get("role") in ("navigation", "contentinfo"):
            if n.parent and n in n.parent.children:
                n.parent.children.remove(n)


# ---------------------------------------------------------------- fetching

class Fetcher:
    def __init__(self, cfg):
        c = cfg["crawl"]
        self.ua = c["userAgent"]
        self.timeout = c["timeoutSeconds"]
        self.cache: dict[str, int | str] = {}

    def get(self, url):
        req = urllib.request.Request(url, headers={"User-Agent": self.ua, "Accept": "text/html,*/*"})
        with urllib.request.urlopen(req, timeout=self.timeout) as r:
            raw = r.read(5_000_000)
            charset = r.headers.get_content_charset() or "utf-8"
            return r.status, raw.decode(charset, "replace"), dict(r.headers), r.geturl()

    def status(self, url):
        """HTTP status for a link or image, cached across the whole run."""
        if url in self.cache:
            return self.cache[url]
        result: int | str = "error"
        for method in ("HEAD", "GET"):
            try:
                req = urllib.request.Request(url, method=method, headers={"User-Agent": self.ua})
                with urllib.request.urlopen(req, timeout=self.timeout) as r:
                    result = r.status
                    break
            except urllib.error.HTTPError as e:
                result = e.code
                if e.code in (403, 405, 429, 501) and method == "HEAD":
                    continue
                break
            except Exception as e:  # timeouts, DNS, TLS
                result = "error: " + type(e).__name__
                if method == "HEAD":
                    continue
        self.cache[url] = result
        return result


def read_source(src: str) -> str:
    if re.match(r"https?://", src):
        req = urllib.request.Request(src, headers={"User-Agent": "ContentAuditBot/1.0"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.read().decode("utf-8-sig", "replace")
    p = Path(src)
    if not p.is_absolute():
        p = ROOT / p
    return p.read_text(encoding="utf-8-sig")


# ---------------------------------------------------------------- inputs

def find_col(header, keys):
    for i, h in enumerate(header):
        h2 = re.sub(r"\s+", " ", (h or "")).strip().lower()
        for k in keys:
            if h2.startswith(k) or k in h2:
                return i
    return None


def xlsx_rows(src: str):
    """Rows from the 'Live site map' sheet of an Excel file (or the first sheet with page URLs)."""
    import openpyxl  # installed by requirements.txt
    p = Path(src) if Path(src).is_absolute() else ROOT / src
    wb = openpyxl.load_workbook(p, read_only=True, data_only=True)
    names = sorted(wb.sheetnames, key=lambda n: "live site map" not in n.lower())
    def cell(v):
        if isinstance(v, datetime):
            return v.strftime("%d/%m/%Y")
        return "" if v is None else str(v)
    for n in names:
        rows = [[cell(v) for v in r] for r in wb[n].iter_rows(values_only=True)]
        if any(re.match(r"https?://", c) for r in rows for c in r[:1]):
            return rows
    return []


def load_site_map(src: str, cfg) -> list[dict]:
    if re.search(r"\.xlsx?m?$", src, re.I):
        if src.lower().endswith(".xls"):
            sys.exit("Old .xls files aren't supported. Save the site map as .xlsx or .csv.")
        rows = xlsx_rows(src)
    else:
        text = read_source(src)
        if text.lstrip().startswith("<"):
            return load_xml_sitemap(text)
        rows = list(csv.reader(io.StringIO(text)))
    cols = cfg["siteMap"]["columns"]
    # find the header row: the first row that names a tracking column or a page column
    hdr_i = next((i for i, r in enumerate(rows)
                  if find_col(r, cols["tracking"]) is not None and find_col(r, cols["url"]) is not None), None)
    if hdr_i is None:
        hdr_i = next((i for i, r in enumerate(rows) if find_col(r, cols["url"]) is not None), 0)
    header = rows[hdr_i]
    idx = {k: find_col(header, v) for k, v in cols.items()}
    pages, seen = [], set()
    for r in rows[hdr_i + 1:]:
        cell = lambda k: (r[idx[k]].strip() if idx[k] is not None and idx[k] < len(r) else "")
        url = cell("url")
        if not re.match(r"https?://", url):
            continue
        if cell("removed"):
            continue  # deleted, archived or moved: nothing to audit
        if url in seen:
            continue
        seen.add(url)
        pages.append({
            "url": url,
            "lastEdited": cell("lastEdited"),
            "publishing": cell("publishing"),
            "editing": cell("editing"),
            "tracking": cell("tracking") or UNASSIGNED,
        })
    return pages


def load_xml_sitemap(text: str) -> list[dict]:
    pages = []
    for block in re.findall(r"<url>(.*?)</url>", text, re.S) or []:
        loc = re.search(r"<loc>\s*(.*?)\s*</loc>", block, re.S)
        mod = re.search(r"<lastmod>\s*(.*?)\s*</lastmod>", block, re.S)
        if loc:
            pages.append({"url": loc.group(1), "lastEdited": mod.group(1) if mod else "",
                          "publishing": "", "editing": "", "tracking": UNASSIGNED})
    if not pages:  # a sitemap index or a bare list of <loc>s
        pages = [{"url": u, "lastEdited": "", "publishing": "", "editing": "", "tracking": UNASSIGNED}
                 for u in re.findall(r"<loc>\s*(.*?)\s*</loc>", text)]
    return pages


def load_tov(cfg):
    """Words to avoid from data/tone-of-voice.xlsx or .csv, if there is one."""
    for name in ("tone-of-voice.xlsx", "tone-of-voice.csv"):
        p = ROOT / "data" / name
        if not p.exists():
            continue
        if name.endswith(".xlsx"):
            import openpyxl
            wb = openpyxl.load_workbook(p, read_only=True, data_only=True)
            sheet = next((wb[n] for n in wb.sheetnames if "avoid" in n.lower() or "word" in n.lower()), wb[wb.sheetnames[0]])
            rows = [["" if v is None else str(v) for v in r] for r in sheet.iter_rows(values_only=True)]
        else:
            rows = list(csv.reader(io.StringIO(p.read_text(encoding="utf-8-sig"))))
        if not rows:
            continue
        h = [c.strip().lower() for c in rows[0]]
        ia = next((i for i, c in enumerate(h) if "avoid" in c or c in ("word", "words", "phrase")), 0)
        iu = next((i for i, c in enumerate(h) if "instead" in c or c.startswith("use")), None)
        words = [{"avoid": r[ia].strip(), "use": (r[iu].strip() if iu is not None and iu < len(r) else "")}
                 for r in rows[1:] if ia < len(r) and r[ia].strip()]
        if words:
            cfg["avoidWords"], cfg["tovSource"] = words, name
            return
    return


def load_analytics(src: str) -> dict[str, dict]:
    try:
        text = read_source(src)
    except (FileNotFoundError, OSError):
        return {}
    rows = list(csv.reader(io.StringIO(text)))
    if not rows:
        return {}
    h = rows[0]
    iu, iusers, ieng = find_col(h, ["page url", "url", "page"]), find_col(h, ["total users", "users"]), find_col(h, ["engagement"])
    out = {}
    for r in rows[1:]:
        if iu is None or iu >= len(r):
            continue
        def num(i):
            try:
                v = r[i].replace(",", "").strip()
                return float(v[:-1]) / 100 if v.endswith("%") else float(v)
            except (TypeError, ValueError, IndexError):
                return None
        out[norm_url(r[iu])] = {"users": num(iusers) if iusers is not None else None,
                                "engagementRate": num(ieng) if ieng is not None else None}
    return out


def norm_url(u: str) -> str:
    u = u.strip()
    p = urllib.parse.urlsplit(u)
    return (p.netloc.lower().removeprefix("www.") + p.path.rstrip("/")) or u


# ---------------------------------------------------------------- text helpers

WORD = re.compile(r"[A-Za-z][A-Za-z'’-]*")


def words(t):
    return WORD.findall(t)


def sentences(t):
    return [s for s in re.split(r"(?<=[.!?])\s+(?=[A-Z0-9“\"‘'])", t) if len(words(s)) >= 3]


def syllables(word):
    w = word.lower().strip("'’-")
    if len(w) <= 3:
        return 1
    w = re.sub(r"(?:[^laeiouy]es|ed|[^laeiouy]e)$", "", w)
    w = re.sub(r"^y", "", w)
    return max(1, len(re.findall(r"[aeiouy]{1,2}", w)))


def reading_ease(text):
    ss = sentences(text) or [text]
    ws = words(text)
    if len(ws) < 30:
        return None
    syl = sum(syllables(w) for w in ws)
    return round(206.835 - 1.015 * (len(ws) / len(ss)) - 84.6 * (syl / len(ws)), 1)


def parse_date(s):
    if not s:
        return None
    s = str(s).strip()
    for cand in (s, s.split(" ")[0], s[:10]):
        for fmt in ("%d/%m/%Y", "%d/%m/%y", "%Y-%m-%d", "%d %B %Y", "%d %b %Y", "%B %d, %Y", "%d-%m-%Y"):
            try:
                return datetime.strptime(cand.strip(), fmt).replace(tzinfo=timezone.utc)
            except ValueError:
                pass
    try:
        d = datetime.fromisoformat(s.replace("Z", "+00:00"))
        return d if d.tzinfo else d.replace(tzinfo=timezone.utc)
    except ValueError:
        pass
    try:
        return parsedate_to_datetime(s)
    except (TypeError, ValueError):
        return None


COMMON_MISSPELLINGS = {
    "accomodate": "accommodate", "acheive": "achieve", "adress": "address", "agressive": "aggressive",
    "alot": "a lot", "apparantly": "apparently", "appearence": "appearance", "arguement": "argument",
    "basicly": "basically", "begining": "beginning", "beleive": "believe", "calender": "calendar",
    "carribean": "Caribbean", "cemetary": "cemetery", "collegue": "colleague", "comming": "coming",
    "commited": "committed", "concious": "conscious", "definately": "definitely", "dissapoint": "disappoint",
    "embarass": "embarrass", "enviroment": "environment", "existance": "existence", "experiance": "experience",
    "familar": "familiar", "finaly": "finally", "foward": "forward", "freind": "friend", "goverment": "government",
    "gaurd": "guard", "happend": "happened", "harrass": "harass", "immediatly": "immediately",
    "independant": "independent", "knowlege": "knowledge", "liason": "liaison", "libary": "library",
    "maintainance": "maintenance", "medecine": "medicine", "millenium": "millennium", "neccessary": "necessary",
    "necessery": "necessary", "noticable": "noticeable", "occassion": "occasion", "occured": "occurred",
    "occurence": "occurrence", "persue": "pursue", "posession": "possession", "prefered": "preferred",
    "privelege": "privilege", "pronounciation": "pronunciation", "publically": "publicly", "recieve": "receive",
    "reccomend": "recommend", "recomend": "recommend", "refered": "referred", "relevent": "relevant",
    "religous": "religious", "remeber": "remember", "repitition": "repetition", "resistence": "resistance",
    "seperate": "separate", "sieze": "seize", "succesful": "successful", "supercede": "supersede",
    "suprise": "surprise", "tendancy": "tendency", "tommorow": "tomorrow", "tounge": "tongue",
    "truely": "truly", "untill": "until", "wierd": "weird", "wich": "which", "teh": "the", "thier": "their",
    "symtoms": "symptoms", "symptons": "symptoms", "medicaton": "medication", "diagnosys": "diagnosis",
    "appointmnet": "appointment", "informaton": "information", "suport": "support", "volunter": "volunteer",
    "fundraisng": "fundraising", "donaton": "donation", "pharmicist": "pharmacist", "excercise": "exercise",
    "excersise": "exercise", "dependant on": "dependent on", "loose weight": "lose weight",
}
PLACEHOLDERS = re.compile(r"lorem ipsum|\bTB[CD]\b|\bXXX+\b|\[insert|\{\{|\}\}|\bundefined\b|\bNaN\b|\bTODO\b", re.I)


def load_spellchecker():
    try:
        from spellchecker import SpellChecker  # type: ignore
    except ImportError:
        return None
    sp = SpellChecker(language="en")
    allow = ROOT / "data" / "allowed-words.txt"
    if allow.exists():
        sp.word_frequency.load_words([w.strip().lower() for w in allow.read_text().splitlines() if w.strip()])
    return sp


def british_ok(sp, w):
    """Don't flag UK spellings that a US dictionary doesn't know."""
    variants = {w, re.sub(r"is(e|ed|es|ing|ation)$", r"iz\1", w), re.sub(r"our(s?)$", r"or\1", w),
                re.sub(r"tre(s?)$", r"ter\1", w), re.sub(r"ys(e|ed|ing)$", r"yz\1", w),
                w.replace("ae", "e").replace("oe", "e"), re.sub(r"ll(ed|ing|er)$", r"l\1", w),
                re.sub(r"ogue$", "og", w), re.sub(r"ence$", "ense", w)}
    return any(v in sp for v in variants)


# ---------------------------------------------------------------- the checks

def clamp(score):
    return int(max(1, min(5, round(score))))


def analyse(page, html, headers, final_url, cfg, fetcher, spell, analytics):
    t = cfg["thresholds"]
    root = parse_html(html)
    html_tag = next(root.iter("html"), None)
    title_node = next(root.iter("title"), None)
    page_title = title_node.text() if title_node else ""

    main = find_first(root, cfg["crawl"]["contentSelectors"])
    if main is None:
        main = next(root.iter("body"), root)
        strip_chrome(main, ("nav", "aside", "footer", "header"))
    else:
        strip_chrome(main)

    blocks = [(n.tag, n.text()) for n in main.iter(BLOCKS)]
    paras = [b for tag, b in blocks if tag == "p" and words(b)]
    body_blocks = [b for tag, b in blocks if tag in ("p", "li", "dd", "td", "blockquote") and b]
    # end every block with a full stop so list items don't run together into one long "sentence"
    body_text = " ".join(b if re.search(r"[.!?:;]$", b) else b + "." for b in body_blocks) or main.text()
    all_text = main.text()
    wc = len(words(all_text))
    headings = [(int(n.tag[1]), n.text()) for n in main.iter({"h1", "h2", "h3", "h4", "h5", "h6"})]
    h1s_page = [n.text() for n in root.iter("h1")]
    h1 = h1s_page[0] if h1s_page else ""

    links = []
    for a in main.iter("a"):
        href = (a.attrs.get("href") or "").strip()
        links.append({"href": href, "text": a.text() or a.attrs.get("aria-label", "") or
                      " ".join(i.attrs.get("alt", "") for i in a.iter("img"))})
    images = [i.attrs for i in main.iter("img")]
    buttons = [b.text() or b.attrs.get("value", "") for b in main.iter("button")] + \
              [i.attrs.get("value", "") for i in main.iter("input") if i.attrs.get("type") in ("submit", "button")]
    forms = list(main.iter("form"))

    H = {}

    # ---- Error-free
    issues, recs, ev = [], [], []
    penalty = 0.0
    broken, unchecked = [], 0
    if cfg["crawl"]["checkLinks"]:
        targets = []
        host = urllib.parse.urlsplit(final_url).netloc
        for l in links:
            h = l["href"]
            if not h or h.startswith(("#", "mailto:", "tel:", "javascript:", "data:")):
                continue
            absu = urllib.parse.urljoin(final_url, h).split("#")[0]
            external = urllib.parse.urlsplit(absu).netloc != host
            if external and not cfg["crawl"]["checkExternalLinks"]:
                continue
            targets.append((absu, l["text"]))
        uniq = list(dict.fromkeys(targets))[: cfg["crawl"]["maxLinksPerPage"]]
        with cf.ThreadPoolExecutor(8) as ex:
            for (u, txt), st in zip(uniq, ex.map(lambda x: fetcher.status(x[0]), uniq)):
                if isinstance(st, int) and st >= 400 and st not in (401, 403, 429):
                    broken.append({"url": u, "text": txt[:80], "status": st})
                elif not isinstance(st, int):
                    unchecked += 1
        ev.append(f"{len(uniq)} links checked, {len(broken)} broken")
    for b in broken[:10]:
        issues.append(f"Broken link ({b['status']}): “{b['text'] or b['url']}” → {b['url']}")
    if broken:
        penalty += min(3, len(broken))
        recs.append("Fix or remove the broken links.")
    if unchecked:
        ev.append(f"{unchecked} links couldn't be checked (timeouts or blocked)")

    missing_imgs = []
    for im in images:
        src = im.get("src") or im.get("data-src") or ""
        if not src:
            missing_imgs.append("(image with no source)")
            continue
        if src.startswith("data:"):
            continue
        st = fetcher.status(urllib.parse.urljoin(final_url, src))
        if isinstance(st, int) and st >= 400:
            missing_imgs.append(src)
    for m in missing_imgs[:5]:
        issues.append(f"Missing image: {m}")
    if missing_imgs:
        penalty += min(2, len(missing_imgs))
        recs.append("Replace or remove the missing images.")
    ev.append(f"{len(images)} images, {len(missing_imgs)} missing")

    typos = []
    low = all_text.lower()
    for bad, good in COMMON_MISSPELLINGS.items():
        if re.search(r"\b" + re.escape(bad) + r"\b", low):
            typos.append(f"“{bad}” → {good}")
    for m in (m for _, b in blocks for m in re.finditer(r"\b([A-Za-z]{2,})\s+\1\b", b, re.I)):
        if m.group(1).lower() not in ("that", "had", "is", "bye", "no", "very", "so"):
            typos.append(f"Repeated word: “{m.group(0)}”")
    if spell:
        cands = {w.lower().strip("'’-") for w in words(body_text) if w.islower() and len(w) >= 4 and "'" not in w and "’" not in w}
        unknown = sorted(w for w in spell.unknown(cands) if not british_ok(spell, w))
        for w in unknown[:8]:
            typos.append(f"Possible typo: “{w}”")
    for ty in typos[:12]:
        issues.append(ty)
    if typos:
        penalty += min(2, 0.5 * len(typos))
        recs.append("Proofread the flagged words (some may be names or terms you use on purpose).")

    cut = [b for tag, b in blocks if re.search(r"(\.\.\.|…)\s*$", b) and len(b) > 15]
    cut += [f"Empty {tag.upper()} heading" for tag, b in blocks if tag.startswith("h") and not b]
    ph = PLACEHOLDERS.findall(all_text)
    for c in cut[:5]:
        issues.append("Possibly cut-off text: “…" + c[-60:] + "”" if not c.startswith("Empty") else c)
    for p in sorted(set(ph))[:5]:
        issues.append(f"Placeholder text left in: “{p}”")
    if cut or ph:
        penalty += min(2, 0.5 * (len(cut) + len(ph)))
        recs.append("Finish or remove cut-off and placeholder text.")
    H["errorFree"] = {"auto": clamp(5 - penalty), "issues": issues, "recommendations": recs, "evidence": ev}

    # ---- Structured
    issues, recs, ev = [], [], []
    penalty = 0.0
    if len(h1s_page) != 1:
        penalty += 1
        issues.append(f"{len(h1s_page)} H1 headings on the page (there should be one)")
        recs.append("Give the page a single, clear H1.")
    skips = [(a, b) for (a, _), (b, _) in zip(headings, headings[1:]) if b > a + 1]
    if skips:
        penalty += 0.5
        issues.append(f"Heading levels skip {len(skips)} time(s), for example H{skips[0][0]} to H{skips[0][1]}")
        recs.append("Use heading levels in order (H2, then H3).")
    sub = [h for h in headings if h[0] >= 2]
    wph = wc / (len(sub) + 1)
    ev.append(f"{len(sub)} subheadings, about {round(wph)} words per section")
    if wc > t["wordsPerHeading"] and wph > t["wordsPerHeading"]:
        penalty += 1
        issues.append(f"Long stretches without a heading (about {round(wph)} words per section)")
        recs.append("Break the page up with descriptive subheadings.")
    plens = [len(words(p)) for p in paras]
    if plens:
        avg = sum(plens) / len(plens)
        longp = [n for n in plens if n > t["longParagraphWords"]]
        ev.append(f"{len(plens)} paragraphs, average {round(avg)} words, longest {max(plens)}")
        if longp:
            penalty += 1 if len(longp) <= 2 else 1.5
            issues.append(f"{len(longp)} paragraph(s) over {t['longParagraphWords']} words")
            recs.append("Shorten long paragraphs to one idea each.")
    lists = len(list(main.iter({"ul", "ol"})))
    ev.append(f"{lists} bulleted or numbered lists")
    if wc > 400 and lists == 0:
        penalty += 0.5
        issues.append("No bullet points on a long page")
        recs.append("Turn lists of things or steps into bullet points.")
    H["structured"] = {"auto": clamp(5 - penalty), "issues": issues, "recommendations": recs, "evidence": ev}

    # ---- Accessible and inclusive
    issues, recs, ev = [], [], []
    penalty = 0.0
    ease = reading_ease(body_text)
    if ease is not None:
        ev.append(f"Reading ease {ease} (aim for {t['targetReadingEase']}+)")
        if ease < t["targetReadingEase"] - 20:
            penalty += 1.5
        elif ease < t["targetReadingEase"]:
            penalty += 0.75
        if ease < t["targetReadingEase"]:
            issues.append(f"Hard to read: reading ease {ease}")
            recs.append("Use shorter words and sentences.")
    ss = sentences(body_text)
    if ss:
        sl = [len(words(s)) for s in ss]
        longs = [s for s in ss if len(words(s)) > t["longSentenceWords"]]
        ev.append(f"Average sentence {round(sum(sl) / len(sl), 1)} words, {len(longs)} over {t['longSentenceWords']}")
        if longs:
            penalty += 0.5 if len(longs) <= 3 else 1
            issues.append(f"{len(longs)} long sentence(s), for example: “{longs[0][:90]}…”")
            recs.append(f"Split sentences over {t['longSentenceWords']} words.")
    no_alt = [im.get("src", "")[-50:] for im in images if "alt" not in im]
    if no_alt:
        penalty += min(1.5, 0.5 * len(no_alt))
        issues.append(f"{len(no_alt)} image(s) with no alt text")
        recs.append("Add alt text (or alt=\"\" for decorative images).")
    vague = [l["text"] for l in links if l["text"].strip().lower().rstrip(".") in cfg["vagueLinkText"]]
    if vague:
        penalty += min(1, 0.5 * len(vague))
        issues.append(f"{len(vague)} vague link(s): " + ", ".join(f"“{v}”" for v in vague[:4]))
        recs.append("Make link text say where it goes.")
    if html_tag is not None and not html_tag.attrs.get("lang"):
        penalty += 0.5
        issues.append("The page doesn't declare its language")
    H["accessible"] = {"auto": clamp(5 - penalty), "issues": issues, "recommendations": recs, "evidence": ev}

    # ---- Informative (partly automatic)
    issues, recs, ev = [], [], []
    penalty = 0.0
    edited = parse_date(page.get("lastEdited"))
    source = "site map"
    if not edited:
        m = re.search(r'(?:article:modified_time|og:updated_time|dateModified)["\']?\s*(?:content=|:)\s*["\']([^"\']+)', html)
        edited, source = (parse_date(m.group(1)), "page metadata") if m else (None, "")
    if not edited and headers.get("Last-Modified"):
        edited, source = parse_date(headers["Last-Modified"]), "server"
    age = None
    if edited:
        age = (datetime.now(timezone.utc) - edited).days / 30.44
        ev.append(f"Last edited {edited.date().isoformat()} ({source}), {round(age)} months ago")
        stale = t["monthsUntilStale"]
        if age > stale * 3:
            penalty += 2.5
        elif age > stale * 2:
            penalty += 1.5
        elif age > stale:
            penalty += 1
        if age > stale:
            issues.append(f"Not edited for {round(age)} months")
            recs.append("Check facts, figures and links are still current, then republish.")
    else:
        ev.append("No last edited date found")
    if wc < t["thinContentWords"]:
        penalty += 1
        issues.append(f"Thin content: {wc} words")
        recs.append("Check the page answers the user's question fully, or merge it with a related page.")
    years = [int(y) for y in re.findall(r"\b(19[5-9]\d|20[0-4]\d)\b", all_text)]
    now_y = datetime.now().year
    if years and max(years) <= now_y - 3:
        penalty += 0.5
        issues.append(f"Most recent year mentioned is {max(years)}")
        recs.append("Update dated references.")
    ev.append(f"{wc} words")
    H["informative"] = {"auto": clamp(5 - penalty), "issues": issues, "recommendations": recs, "evidence": ev}

    # ---- Tone of voice (partly automatic)
    issues, recs, ev = [], [], []
    penalty = 0.0
    avoid = cfg.get("avoidWords") or [{"avoid": j, "use": ""} for j in cfg["jargon"]]
    found = [w for w in avoid if re.search(r"\b" + re.escape(w["avoid"].lower()) + r"\b", low)]
    word_pen = min(2, 0.5 * len(found)) if found else 0
    if found:
        issues.append(("Words to avoid: " if cfg.get("avoidWords") else "Jargon: ") + ", ".join(w["avoid"] for w in found[:8]))
        swaps = [f"“{w['avoid']}” for “{w['use']}”" for w in found if w.get("use")]
        recs.append("Swap " + ", ".join(swaps[:5]) + "." if swaps else "Swap jargon for everyday words.")
    pv = re.compile(r"\b(?:is|are|was|were|be|been|being)\s+(?:\w+ly\s+)?\w+(?:ed|en)\b", re.I)
    passive = [s for s in ss if pv.search(s)]
    if ss:
        rate = len(passive) / len(ss)
        ev.append(f"Passive voice in about {round(rate * 100)}% of sentences")
        if rate > 0.25:
            penalty += 1
            issues.append(f"Lots of passive voice ({len(passive)} of {len(ss)} sentences)")
            recs.append("Say who does what: use active voice.")
    you = len(re.findall(r"\byou(?:r|rs|'re|’re)?\b", low))
    ev.append(f"Says “you” {you} times")
    if wc > 150 and you == 0:
        penalty += 0.5
        issues.append("Never talks to the reader as “you”")
        recs.append("Talk to the reader directly.")
    shouty = [w for w in words(all_text) if len(w) > 3 and w.isupper() and w not in ("NHS", "COVID", "FAQ", "FAQS", "UK")]
    if len(shouty) > 3:
        penalty += 0.5
        issues.append(f"{len(shouty)} words in capitals")
    if all_text.count("!") > 3:
        penalty += 0.5
        issues.append(f"{all_text.count('!')} exclamation marks")
    H["toneOfVoice"] = {"auto": clamp(5 - penalty - word_pen), "issues": issues, "recommendations": recs, "evidence": ev,
                        "base": penalty, "wordIssues": 1 if found else 0}

    # ---- Actionable (partly automatic)
    issues, recs, ev = [], [], []
    verbs = cfg["actionVerbs"]
    def is_cta(txt):
        x = txt.strip().lower()
        return any(x.startswith(v) for v in verbs)
    ctas = [l["text"] for l in links if is_cta(l["text"])] + [b for b in buttons if is_cta(b)]
    ev.append(f"{len(ctas)} action links or buttons, {len(forms)} forms")
    if ctas or forms:
        score = 4 if len(ctas) + len(forms) <= 6 else 3
        if len(ctas) + len(forms) > 6:
            issues.append(f"{len(ctas) + len(forms)} competing calls to action")
            recs.append("Make one next step the obvious one.")
    else:
        score = 2
        issues.append("No clear next step found in the content")
        recs.append("Add a clear next step, like a link, button or contact details.")
    for c in ctas[:5]:
        ev.append(f"Next step: “{c[:60]}”")
    H["actionable"] = {"auto": score, "issues": issues, "recommendations": recs, "evidence": ev}

    # ---- Relevant (your call, with a hint)
    issues, recs, ev = [], [], []
    hint = None
    a = analytics.get(norm_url(page["url"]))
    ac = cfg["analytics"]
    if a:
        if a.get("users") is not None:
            ev.append(f"{int(a['users'])} users")
        if a.get("engagementRate") is not None:
            ev.append(f"{round(a['engagementRate'] * 100)}% engagement rate")
        low_u = a.get("users") is not None and a["users"] < ac["lowUsers"]
        low_e = a.get("engagementRate") is not None and a["engagementRate"] < ac["lowEngagementRate"]
        if low_u and low_e:
            hint = 2
            issues.append("Few people visit and few engage")
            recs.append("Ask whether this page still meets a user need, or could be merged or removed.")
        elif low_u or low_e:
            hint = 3
            issues.append("Low traffic" if low_u else "Low engagement")
        else:
            hint = 4
    H["relevant"] = {"auto": hint, "issues": issues, "recommendations": recs, "evidence": ev}

    for h in cfg["heuristics"]:
        H[h["key"]]["mode"] = h["mode"]

    path = urllib.parse.urlsplit(page["url"]).path.strip("/")
    ptype = path.split("/")[0].replace("-", " ").capitalize() if path else "Home"
    return {
        "_text": all_text[:20000],
        "title": h1 or page_title or page["url"],
        "pageTitle": page_title,
        "type": ptype,
        "words": wc,
        "readingEase": ease,
        "users": (a or {}).get("users"),
        "engagementRate": (a or {}).get("engagementRate"),
        "heuristics": H,
    }


# ---------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser(description="Run the automatic part of the content audit.")
    ap.add_argument("--config", default=str(ROOT / "config.json"))
    ap.add_argument("--sitemap", help="CSV export of the Live site map tab (file or URL), or a sitemap.xml URL")
    ap.add_argument("--analytics", help="Optional CSV: Page URL, Total users, Engagement rate")
    ap.add_argument("--out", default=str(ROOT / "docs" / "data" / "audit.json"))
    ap.add_argument("--team", help="Only audit pages this team tracks")
    ap.add_argument("--limit", type=int, default=0, help="Only audit the first N pages")
    ap.add_argument("--no-links", action="store_true", help="Skip broken link checks (much faster)")
    args = ap.parse_args()

    cfg = json.loads(Path(args.config).read_text())
    if args.no_links:
        cfg["crawl"]["checkLinks"] = False
    src = args.sitemap or cfg["siteMap"].get("csvUrl") or cfg["siteMap"]["csvFile"]
    if not args.sitemap and not cfg["siteMap"].get("csvUrl") and not (ROOT / src).exists() and (ROOT / "data" / "site-map.xlsx").exists():
        src = "data/site-map.xlsx"  # an Excel upload works as well as a CSV
    try:
        pages = load_site_map(src, cfg)
    except FileNotFoundError:
        sys.exit(f"Couldn't find the site map at {src}. Upload the Live site map as data/site-map.csv "
                 "or data/site-map.xlsx, or paste a published CSV link into config.json (siteMap.csvUrl).")
    if not pages:
        sys.exit("The site map had no page URLs in it. Check the first column holds full URLs starting https://")
    if args.team:
        pages = [p for p in pages if p["tracking"].strip().lower() == args.team.strip().lower()]
    limit = args.limit or cfg["crawl"].get("maxPages") or 0
    if limit:
        pages = pages[:limit]
    analytics = load_analytics(args.analytics or cfg["analytics"]["csvFile"])
    load_tov(cfg)
    if cfg.get("avoidWords"):
        print(f"Using your tone of voice word list: {len(cfg['avoidWords'])} words to avoid ({cfg['tovSource']})")
    spell = load_spellchecker()
    fetcher = Fetcher(cfg)
    print(f"Auditing {len(pages)} pages from {src}" + (" (spellcheck on)" if spell else " (spellcheck off: pip install pyspellchecker)"))

    results = []
    for i, p in enumerate(pages, 1):
        rec = {**p}
        try:
            status, html, headers, final = fetcher.get(p["url"])
            rec.update(analyse(p, html, headers, final, cfg, fetcher, spell, analytics))
            rec["status"] = status
            if final.rstrip("/") != p["url"].rstrip("/"):
                rec["redirectsTo"] = final
        except urllib.error.HTTPError as e:
            rec.update(status=e.code, error=f"Page returned {e.code}", title=p["url"], heuristics={})
        except Exception as e:
            rec.update(status=None, error=f"Couldn't load page: {type(e).__name__}", title=p["url"], heuristics={})
        results.append(rec)
        auto = {k: v.get("auto") for k, v in rec.get("heuristics", {}).items()}
        print(f"[{i}/{len(pages)}] {rec.get('status')} {p['url']}  {auto if auto else rec.get('error')}")
        time.sleep(cfg["crawl"]["delaySeconds"])

    out = {
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "source": src if not re.match(r"https?://docs\.google", src) else "Google Sheets (published CSV)",
        "heuristics": cfg["heuristics"],
        "verdict": cfg["verdict"],
        "spellcheck": bool(spell),
        "pages": results,
        "toneOfVoice": cfg.get("tovSource", "default"),
    }
    texts = {r["url"]: r.pop("_text") for r in results if "_text" in r}
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    # page text lets the review site re-check words when someone uploads their own tone of voice
    (Path(args.out).parent / "text.json").write_text(json.dumps(texts, ensure_ascii=False))
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=1))
    teams = sorted({r["tracking"] for r in results})
    print(f"Done. {len(results)} pages across {len(teams)} teams written to {args.out}")


if __name__ == "__main__":
    sys.exit(main())
