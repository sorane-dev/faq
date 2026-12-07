"""Read the published Govbot XLSX snapshot and emit its rows as JSON."""

import argparse
import datetime
import hashlib
import io
import json
import re
import sys
from pathlib import Path
from urllib.request import urlopen
from xml.etree import ElementTree as ET
from zipfile import ZipFile


SITE_SOURCE = "https://www.soumu.go.jp/main_sosiki/hyouka/soudan_n/kyotsucb_top.html#faq"
WORKBOOK_URL = "https://www.soumu.go.jp/main_content/001102261.xlsx"
SNAPSHOT_DATE = "2026-12-02"
SHA256 = "7c577275c66ed62fbfd1f84edff91a2a176b83eca015d20c3f7127244523b9a0"
NS = {"x": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


def text_runs(node):
    return "".join(run.text or "" for run in node.findall("x:t", NS) + node.findall("x:r/x:t", NS))


def read_rows(workbook):
    with ZipFile(io.BytesIO(workbook)) as archive:
        strings_xml = ET.fromstring(archive.read("xl/sharedStrings.xml"))
        strings = [text_runs(item) for item in strings_xml.findall("x:si", NS)]
        sheet = ET.fromstring(archive.read("xl/worksheets/sheet1.xml"))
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
    datetime.date.fromisoformat(date)
    if args.workbook:
        data = args.workbook.read_bytes()
    else:
        with urlopen(WORKBOOK_URL, timeout=30) as response:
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
        if (source_id, topic, question, answer) == ("EOF", "0", "", "") and not ended:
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
