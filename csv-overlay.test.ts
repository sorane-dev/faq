import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { csvRowsToOverlayInput, parseCsv } from "./csv-overlay.ts";
import { buildOverlayPack } from "./packs.ts";

test("parseCsv handles UTF-8 BOM, CRLF, quoted commas, escaped quotes, and multiline answers", () => {
  const raw = '\uFEFFid,kind,topic,question,answer\r\n'
    + 'f-1,faq,子育て,"転居時, ""児童手当"" は？","1行目\n2行目, 補足"\r\n'
    + ',,,\r\n';
  const rows = parseCsv(raw);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "f-1");
  assert.equal(rows[0].question, '転居時, "児童手当" は？');
  assert.equal(rows[0].answer, "1行目\n2行目, 補足");
});

test("csvRowsToOverlayInput validates lgCode, duplicate IDs, and builds a valid overlay pack", () => {
  const sampleCsv = fs.readFileSync(path.resolve("examples/municipality-overlay-sample.csv"), "utf8");
  const rows = parseCsv(sampleCsv);
  const input = csvRowsToOverlayInput(rows, {
    lgCode: "999997",
    name: "架空モデル市",
    prefecture: "テスト県",
    postalPrefixes: ["999-00", "99901"],
    portalUrl: "https://example.lg.jp/",
  });
  assert.equal(input.faqs.length, 2);
  assert.equal(input.contacts?.length, 1);
  assert.deepEqual(input.municipality.postalPrefixes, ["99900", "99901"]);

  const built = buildOverlayPack(input);
  assert.equal(built.manifest.packId, "lg-999997");
  assert.equal(built.manifest.kind, "overlay");
  assert.equal(built.manifest.counts.total, 3);

  assert.throws(
    () => csvRowsToOverlayInput(rows, { lgCode: "999999", name: "架空モデル市", prefecture: "テスト県" }),
    /Invalid JIS X 0402 lgCode/,
  );
  assert.throws(
    () => csvRowsToOverlayInput([rows[0], rows[0]], { lgCode: "999997", name: "架空モデル市", prefecture: "テスト県" }),
    /duplicate id/,
  );
  assert.throws(
    () => csvRowsToOverlayInput(
      [{ id: "f-bad", kind: "faq", topic: "税", question: "Q", answer: "A", overrideMode: "supplement", pageUrl: "https://example.lg.jp/" }],
      { lgCode: "999997", name: "架空モデル市", prefecture: "テスト県" },
    ),
    /overrides is required/,
  );
});

test("csv-overlay CLI outputs JSON and builds overlay pack directory", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "faq-csv-overlay-"));
  try {
    const outJson = path.join(tmpDir, "overlay.json");
    const buildOut = path.join(tmpDir, "dist");
    execFileSync(process.execPath, [
      "--import", "tsx", "csv-overlay.ts",
      "examples/municipality-overlay-sample.csv",
      "--lg-code", "999997",
      "--name", "架空モデル市",
      "--prefecture", "テスト県",
      "--postal", "99900,99901",
      "--portal", "https://example.lg.jp/",
      "--out-json", outJson,
      "--build-out", buildOut,
    ], { stdio: "pipe" });

    assert.equal(fs.existsSync(outJson), true);
    const manifestPath = path.join(buildOut, "packs", "lg-999997", "manifest.json");
    assert.equal(fs.existsSync(manifestPath), true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.municipality.lgCode, "999997");
    assert.equal(manifest.counts.total, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
