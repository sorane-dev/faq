import html as entities
import json
import re
import sys
from urllib.parse import urljoin, urlsplit
import unicodedata

from lxml import etree, html


FAQ = re.compile(r"FAQ|Q\s*[&＆﹠]\s*A|よくある.{0,7}(?:質問|お問い合[わせ]+)|よく(?:いただく|寄せられる|お寄せいただく|ある).{0,9}質問|よく.{0,6}質問(?:と|・)回答|質問(?:と|・)回答|質問応答集|問答集|カスタムスアンサー", re.I)
FAQ_PATH = re.compile(r"[/_-](?:faq|q[-_]?a|question(?:s)?|yokuaru|c-answer)(?=[/_.-]|\d|$)", re.I)

def clean(value):
    return re.sub(r"\s+", " ", value).strip()

def normalized(value):
    return clean(unicodedata.normalize("NFKC", value))

def label(node):
    return clean(node.text_content())

def main_area(doc):
    nodes = doc.xpath('//main|//*[@role="main"]')
    if nodes:
        return nodes[0]
    ids = ('contents', 'main', 'main-content', 'content', 'content-main', 'main_contents', 'mainContents', 'contentbody', 'mainArea', 'main_content', 'mainContents', 'rightArea', 'tmp_contents', 'main_body')
    for id_value in ids:
        nodes = doc.xpath('//*[@id=$id]', id=id_value)
        if nodes:
            return nodes[0]
    return doc.find("body") if doc.find("body") is not None else doc

Q = re.compile(r"^(?:Q(?:uestion)?\s*(?:\d+(?:[-–]\d+)*)?\s*[.:：、)]\s*|Q\s*\d+(?:[-–]\d+)*\s*|問\s*\d+(?:-\d+)*(?:[.:：、)]\s*)?)", re.I)
A = re.compile(r"^(?:A(?:nswer)?\s*(?:\d+(?:[-–]\d+)*)?\s*[.:：、)]\s*|A\s*\d+(?:[-–]\d+)*\s*|答(?:え|えは)?\s*[:：]\s*)", re.I)
MARK_Q = re.compile(r"^(?:Q\s*\d+(?:-\d+)*|問\s*\d+)\s*[:.：、]?\s*$", re.I)
MARK_A = re.compile(r"^(?:A(?:\s*\d+(?:-\d+)*)?|答)\s*[:.：、]?\s*$", re.I)
END = re.compile(r"^(?:この(?:ページ|情報)について|関連(?:リンク|情報)|お問い合わせ先|お問合せ先|連絡先|ページの先頭|質問(?:リスト|一覧)へ|戻る$|シェア$)")
JUST_LINK = re.compile(r"^(?:詳しくは|詳細は|以下を|次のページ|こちら|下記).{0,120}(?:ご覧|参照|確認|クリック|\(PDF\))")
INTERROGATIVE = re.compile(r"[？?]|(?:ですか|ますか|ませんか|でしょうか|教えてください|知りたい|どのような).{0,4}$")
SKIP_TEXT = {'script', 'style', 'noscript', 'nav', 'header', 'footer', 'template', 'svg'}
BLOCK = {'p', 'div', 'section', 'table', 'tr', 'dl', 'dt', 'dd', 'li', 'ul', 'ol', 'blockquote', 'pre'}

def class_test(name):
    return f'contains(concat(" ", normalize-space(@class), " "), " {name} ")'

def with_class(node, name):
    return node.xpath(f'.//*[{class_test(name)}]')

def render_text(element, base=None):
    if element is None or not isinstance(element.tag, str) or element.tag in SKIP_TEXT:
        return ""
    if element.tag == "br":
        return "\n"
    if element.tag == "img":
        return " " + (element.get("alt") or "") + " "
    parts = [element.text or ""]
    for child in element:
        parts.extend((render_text(child, base), child.tail or ""))
    content = "".join(parts)
    if element.tag == "a" and base and (href := element.get("href")) and (title := clean(content)):
        try:
            url = urljoin(base, href)
            target = urlsplit(url)
        except ValueError:
            return content
        if (target.scheme in {"https", "http"} and target.netloc == target.hostname
            and target.hostname.endswith(".go.jp") and not re.search(r'[\s<>]', url)):
            return f"<{title.replace('<', '').replace('>', '')}, {url}>"
    if element.tag in ("th", "td"):
        return " " + content + " "
    return "\n" + content + "\n" if element.tag in BLOCK else content

def clean_lines(value):
    return "\n".join(line for raw in value.splitlines() if (line := clean(raw)))

def node_text(node, base=None):
    return clean_lines(render_text(node, base))

def group_text(nodes, base=None):
    return "\n".join(text for node in nodes if (text := node_text(node, base)))

def anchor(node):
    if node is None:
        return None
    value = node.get("id") or node.get("name")
    if value:
        return value
    anchors = node.xpath('.//a[@id or @name]')
    if anchors:
        return anchors[0].get("id") or anchors[0].get("name")
    return None

def item(q, a, kind, fragment=None):
    question = Q.sub("", normalized(q)).strip()
    lines = a.splitlines()
    if not lines:
        return None
    lines[0] = A.sub("", normalized(lines[0])).strip()
    answer = "\n".join(lines).strip()
    plain_answer = re.sub(r"<([^<>]+?),\s*https?://[^<>\s]+>", r"\1", answer)
    if (len(question) < 5 or len(question) > 320 or len(answer) < 12 or len(answer) > 18000
        or "�" in question or answer.count("�") > 1 or END.match(question) or question == answer
        or (len(plain_answer) < 100 and JUST_LINK.match(normalized(plain_answer)))):
        return None
    return {"question": question, "answer": answer, "method": kind, "anchor": fragment}

def siblings(node, level):
    for sibling in node.itersiblings():
        if not isinstance(sibling.tag, str):
            continue
        if re.fullmatch(r"h[1-6]", sibling.tag) and int(sibling.tag[1]) <= level:
            break
        if END.match(label(sibling)[:45]):
            break
        yield sibling

def schema(doc, url):
    def walk(value):
        if isinstance(value, dict):
            if value.get("@type") == "FAQPage":
                questions = value.get("mainEntity", [])
                for entry in questions if isinstance(questions, list) else [questions]:
                    if not isinstance(entry, dict) or entry.get("@type") != "Question":
                        continue
                    q = entry.get("name")
                    a = entry.get("acceptedAnswer", {})
                    a = a.get("text") if isinstance(a, dict) else None
                    if isinstance(q, str) and isinstance(a, str):
                        try:
                            yield item(entities.unescape(q), node_text(html.fromstring(a), url), "schema.org FAQPage")
                        except (ValueError, TypeError, etree.ParserError):
                            pass
            elif "@graph" in value:
                yield from walk(value["@graph"])
        elif isinstance(value, list):
            for node in value:
                yield from walk(node)
    for script in doc.xpath('//script[@type="application/ld+json"]/text()'):
        try:
            yield from walk(json.loads(script))
        except (ValueError, RecursionError):
            continue

def mhlw_benefits(area, url):
    wrapper_classes = {"m-hdgLv4", "m-hdgLv5"}
    section_classes = {"m-hdgLv2", "m-hdgLv3", "heading-lv3"} | wrapper_classes
    for backlink in area.xpath('.//a[@href="#質問一覧"]'):
        if label(backlink) == "質問一覧に戻る":
            backlink.drop_tree()
    for heading in area.xpath('.//h4 | .//h5'):
        question = label(heading)
        wrapper = heading.getparent()
        if not (wrapper_classes.intersection((wrapper.get("class") or "").split())
                and re.match(r"^Q\s*\d", normalized(question))):
            continue
        legacy = wrapper.xpath(f'ancestor::div[{class_test("heading-lv3")}][1]')
        wrapper = legacy[0] if legacy else wrapper
        # Some pages put the answer between heading wrappers as text and <br> elements.
        parts = [wrapper.tail or ""]
        for sibling in wrapper.itersiblings():
            if isinstance(sibling.tag, str):
                if (section_classes.intersection((sibling.get("class") or "").split())
                    or re.fullmatch(r"h[1-6]|nav|footer", sibling.tag) or END.match(label(sibling))):
                    break
                parts.append(render_text(sibling, url))
            parts.append(sibling.tail or "")
        yield item(question, clean_lines("".join(parts)), "厚生労働省の給付Q&A", anchor(heading))

def special(doc, url):
    host = urlsplit(url).hostname
    if host == "www.nenkin.go.jp" and "/section/faq/" in url:
        titles = with_class(doc, "faq_title")
        answers = with_class(doc, "answer_h2")
        if titles and answers:
            content = []
            for sibling in answers[0].itersiblings():
                if not isinstance(sibling.tag, str):
                    continue
                if "wysiwyg_wp" in (sibling.get("class") or "").split():
                    content.append(sibling)
                elif content:
                    break
            yield item(label(titles[0]), group_text(content, url), "年金機構の質問ページ")
    if host == "faq.myna.go.jp" and "/faq/show/" in url:
        titles = with_class(doc, "faq_qstCont_ttl")
        answers = with_class(doc, "faq_ans_col")
        if titles and answers:
            yield item(label(titles[0]), node_text(answers[0], url), "マイナポータルの質問ページ")
    if host == "shinsei.e-gov.go.jp":
        for answer in with_class(doc, "egovui-sg-mod-accordion-answer"):
            block = answer.getparent().getparent()
            question = with_class(block, "egovui-sg-mod-accordion-ttl-text")
            if len(question) == 1:
                yield item(label(question[0]), node_text(answer, url), "e-GovのQ&Aアコーディオン", anchor(block))
    if host == "www.hellowork.mhlw.go.jp":
        for table in with_class(doc, "faq"):
            rows = table.xpath("./tbody/tr|./tr")
            if len(rows) == 2 and Q.match(normalized(label(rows[0]))) and A.match(normalized(label(rows[1]))):
                yield item(label(rows[0]), node_text(rows[1], url), "ハローワークのQ&A表", anchor(table.getparent()))
    if host == "www.e-tax.nta.go.jp":
        for question in with_class(doc, "m_bg_gry_cnts"):
            answer = question.getnext()
            if answer is not None and "m_bdr_blk" in (answer.get("class") or "").split():
                yield item(label(question), node_text(answer, url), "e-Taxの質問ページ")
    if host == "www.moj.go.jp":
        for box in with_class(doc, "qa_box"):
            terms = box.xpath('./dl[dt]/dd')
            if len(terms) >= 2:
                yield item(label(terms[0]), group_text(terms[1:], url), "入管庁のQ&Aブロック", anchor(box))
        for link in doc.xpath('//dl[dt and dd/a[@href]]'):
            term = link.find("dt")
            if not MARK_Q.match(normalized(label(term))):
                continue
            link_nodes = link.xpath('./dd/a[starts-with(@href,"#")]')
            if len(link_nodes) != 1:
                continue
            asked = link_nodes[0]
            fragment = asked.get("href")[1:]
            targets = doc.xpath('//*[@id=$frag or @name=$frag]', frag=fragment)
            if len(targets) != 1:
                continue
            for container in [targets[0], *list(targets[0].iterancestors())[:3]]:
                if not isinstance(container.tag, str) or container.tag not in ("div", "dl"):
                    continue
                pairs = container.xpath('./dt/following-sibling::dd[1]|./dl[dt]/dd')
                if len(pairs) not in (1, 2):
                    continue
                possible = pairs[-1]
                answer_term = possible.getprevious()
                if answer_term is not None and MARK_A.match(normalized(label(answer_term))):
                    yield item(label(asked), node_text(possible, url), "入管庁の質問リンクと回答", fragment)
                    break
    if host == "www.data.jma.go.jp" and "/risk/obsdl/top/faq.html" in url:
        for question in doc.xpath('.//h3'):
            answer = question.getnext()
            if answer is not None and answer.get("class") == "l3":
                yield item(label(question), node_text(answer, url), "気象データの質問見出し", anchor(question))

def generic(doc, url, title):
    faq_page = bool(FAQ.search(title) or FAQ_PATH.search(urlsplit(url).path))
    for details in doc.xpath('.//details[summary]'):
        summary = details.find("summary")
        question = label(summary)
        if Q.match(normalized(question)) or (faq_page and INTERROGATIVE.search(question)):
            body = [n for n in details if n != summary]
            answer = group_text(body, url)
            links = [a for n in body for a in n.xpath('self::a[@href]|.//a[@href]')]
            unlinked = normalized(group_text(body))
            for link in links:
                unlinked = unlinked.replace(normalized(label(link)), "", 1)
            unlinked = re.sub(r"\bA\d*\b|関連リンク|詳しくは|をご覧ください|を参照してください|を紹介しております|について紹介しております|[・•、。:：『』「」\s]", "", unlinked)
            if links and len(unlinked) < 15:
                continue
            yield item(question, answer, "details/summary", anchor(details))
    for dt in doc.xpath('.//dl/dt'):
        dd = dt.getnext()
        if dd is None or dd.tag != "dd":
            continue
        q = normalized(label(dt))
        court = urlsplit(url).hostname == "www.courts.go.jp" and "basic-parts-item-title" in (dt.get("class") or "")
        if court or Q.match(q) or (faq_page and INTERROGATIVE.search(q)):
            yield item(q, node_text(dd, url), "Q&A定義リスト", anchor(dt) or anchor(dd))
        if MARK_Q.match(q):
            for next_node in dd.itersiblings():
                if not isinstance(next_node.tag, str):
                    continue
                if next_node.tag == "dt":
                    answer = next_node.getnext()
                    if MARK_A.match(normalized(label(next_node))) and answer is not None and answer.tag == "dd":
                        yield item(label(dd), node_text(answer, url), "Q/Aラベル付き定義リスト", anchor(dt))
                    break
            neighbor = dt.getparent().getnext()
            if neighbor is not None and neighbor.tag == "dl":
                term = neighbor.find("dt")
                answer = neighbor.find("dd")
                if term is not None and answer is not None and MARK_A.match(normalized(label(term))):
                    yield item(label(dd), node_text(answer, url), "Q/Aラベル付き定義リスト", anchor(dt) or anchor(neighbor))
    for heading in doc.xpath('.//h2|.//h3|.//h4|.//h5|.//h6'):
        question = label(heading)
        q = normalized(question)
        direct = Q.match(q)
        jma = urlsplit(url).hostname == "www.jma.go.jp" and "/know/faq/" in url and INTERROGATIVE.search(q)
        if not direct and not jma:
            continue
        nodes = list(siblings(heading, int(heading.tag[1])))
        if not nodes:
            continue
        first = nodes[0]
        if jma or A.match(normalized(label(first))) or MARK_A.match(normalized(label(first))) or (urlsplit(url).hostname == "wwwtb.mlit.go.jp" and faq_page):
            yield item(question, group_text(nodes, url), "質問見出しと回答", anchor(heading) or (heading.getprevious().get("id") if heading.getprevious() is not None and heading.getprevious().tag == "a" else None))


RIGHTS_NOTICE = re.compile(r"無断転載(?:を禁|禁止)|転載(?:を禁|禁止)|第三者が(?:著作権を有|権利を有)|(?:©|All Rights Reserved)[^\n]{0,60}", re.I)

def extract(page):
    url = page["url"]
    with open(page["file"], encoding="utf-8") as source:
        doc = html.fromstring(source.read())
    title = clean(" ".join(doc.xpath("//title/text()"))) or page["title"]
    area = main_area(doc)
    if page["kind"] == "index":
        links = []
        for link in area.xpath('.//a[@href]'):
            text = label(link)
            if text and (href := link.get("href")):
                links.append({"href": href, "title": text[:300]})
        return {"url": url, "title": title, "questions": [], "links": links}
    per_question = {}
    records = (mhlw_benefits(area, url) if page.get("layout") == "mhlw-benefits"
               else [*special(doc, url), *generic(area, url, title), *schema(doc, url)])
    for record in records:
        if not record:
            continue
        anchor = record["anchor"]
        if anchor and not doc.xpath('//*[@id=$anchor]|//a[@name=$anchor]', anchor=anchor):
            record["anchor"] = None
        if RIGHTS_NOTICE.search(record["answer"]) or RIGHTS_NOTICE.search(record["question"]):
            continue
        per_question.setdefault(normalized(record["question"]), record)
    return {"url": url, "title": title, "questions": list(per_question.values())}


for line in sys.stdin:
    page = json.loads(line)
    try:
        result = extract(page)
    except (ValueError, etree.ParserError):
        result = {"url": page["url"], "questions": []}
    print(json.dumps(result, ensure_ascii=False))
