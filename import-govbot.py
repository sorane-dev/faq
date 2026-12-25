"""Read the published Govbot XLSX snapshot and emit its rows as JSON."""

import argparse
import datetime
import hashlib
import io
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, build_opener
from xml.etree import ElementTree as ET
from zipfile import ZipFile

MAX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024


class _GovJpRedirectHandler(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        _validate_govjp_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _validate_govjp_url(raw_url):
    parsed = urlparse(raw_url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or (host != "go.jp" and not host.endswith(".go.jp")):
        raise SystemExit(f"Unsafe or non-government URL: {raw_url}")


def _read_bounded_zip_member(archive, member_name, remaining_budget):
    info = archive.getinfo(member_name)
    if info.file_size > remaining_budget:
        raise SystemExit("Govbot workbook uncompressed size exceeds safety limit")
    chunks = []
    total = 0
    with archive.open(info, "r") as stream:
        while True:
            chunk = stream.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if total > remaining_budget:
                raise SystemExit("Govbot workbook uncompressed size exceeds safety limit")
            chunks.append(chunk)
    return b"".join(chunks), remaining_budget - total


SITE_SOURCE = "https://www.soumu.go.jp/main_sosiki/hyouka/soudan_n/kyotsucb_top.html#faq"
WORKBOOK_URL = "https://www.soumu.go.jp/main_content/001102261.xlsx"
SNAPSHOT_DATE = "2026-12-02"
SHA256 = "7c577275c66ed62fbfd1f84edff91a2a176b83eca015d20c3f7127244523b9a0"
NS = {"x": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


def text_runs(node):
    return "".join(run.text or "" for run in node.findall("x:t", NS) + node.findall("x:r/x:t", NS))


def read_rows(workbook):
    with ZipFile(io.BytesIO(workbook)) as archive:
        budget = MAX_UNCOMPRESSED_BYTES
        strings_bytes, budget = _read_bounded_zip_member(archive, "xl/sharedStrings.xml", budget)
        strings_xml = ET.fromstring(strings_bytes)
        strings = [text_runs(item) for item in strings_xml.findall("x:si", NS)]
        sheet_bytes, _ = _read_bounded_zip_member(archive, "xl/worksheets/sheet1.xml", budget)
        sheet = ET.fromstring(sheet_bytes)
        for row in sheet.findall("x:sheetData/x:row", NS):
            cells = {}
            for cell in row.findall("x:c", NS):
                column = re.sub(r"\d+$", "", cell.attrib["r"])
                value = cell.findtext("x:v", default="", namespaces=NS)
                if cell.get("t") == "s":
                    value = strings[int(value)]
                cells[column] = value.strip()
            yield tuple(cells.get(column, "") for column in "ABCD")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workbook", type=Path, nargs="?")
    parser.add_argument("--published", nargs=2, metavar=("URL", "DATE"))
    args = parser.parse_args()
    if args.published and not args.workbook:
        parser.error("--published requires a workbook downloaded from the official release page")

    url, date = args.published or (WORKBOOK_URL, SNAPSHOT_DATE)
    _validate_govjp_url(url)
    datetime.date.fromisoformat(date)
    if args.workbook:
        data = args.workbook.read_bytes()
    else:
        opener = build_opener(_GovJpRedirectHandler())
        with opener.open(WORKBOOK_URL, timeout=30) as response:
            data = response.read(2 * 1024 * 1024)
    digest = hashlib.sha256(data).hexdigest()
    if (not args.published or date <= SNAPSHOT_DATE) and digest != SHA256:
        raise SystemExit("The workbook differs from the published snapshot configured in import-govbot.py")

    rows = read_rows(data)
    if next(rows) != ("ID", "第一階層", "問い", "回答"):
        raise SystemExit("Unexpected Govbot FAQ headers")

    entries = []
    seen = set()
    ended = False
    for source_id, topic, question, answer in rows:
        if (source_id, topic, question, answer) in (("EOF", "0", "", ""), ("EOF", "", "", "")) and not ended:
            ended = True
            continue
        if ended and (source_id, topic, question, answer) in (("", "0", "", ""), ("", "", "", "")):
            continue
        if ended or not re.fullmatch(r"[A-Za-z][A-Za-z0-9-]*", source_id) or not all((topic, question, answer)):
            raise SystemExit(f"Invalid FAQ row for {source_id!r}")
        key = source_id.lower()
        if key in seen:
            raise SystemExit(f"Duplicate FAQ ID {source_id}")
        seen.add(key)
        entries.append({"id": source_id, "topic": topic, "question": question, "answer": answer})
    if not ended or not entries:
        raise SystemExit("The FAQ worksheet is incomplete")

    json.dump({
        "source": SITE_SOURCE,
        "workbook": url,
        "date": date,
        "sha256": digest,
        "entries": entries,
    }, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
