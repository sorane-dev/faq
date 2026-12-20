# 公共FAQ 継続運用ガイド

`faq.sorane.dev` および自治体オーバーレイ基盤を継続運用するための定期確認手順と CLI 一覧です。

## 週次更新（自動・GitHub Actions）

[`.github/workflows/faq.yml`](../.github/workflows/faq.yml) は毎週月曜 06:23 JST に収集・ビルド・自動検証を実行します。

- ユニットテスト（`collector` / `worker` / `bedrock` / `aws/handler` / `local-ai` / `chat-eval` / `packs` / `pack-overlay` / `csv-overlay` / `embed` / `feedback` / `ops-tools`）
- `check.mjs` / `check-pwa.mjs` / `check-a11y.mjs` / `check-public-smoke.mjs`（プレビュー検証＋本番公開後検証）
- `verify-source-coverage.mjs`（前回比で半数未満への急落検知）

## 定期点検 CLI

```sh
# 1. 前回版と最新版の差分サマリ（追加・更新・削除）
npm run ops:diff -- previous-faq.json dist/data/faq-current.json --markdown

# 2. 公式リンクの死活点検（403/429 は WAF として非致命分類）
npm run ops:check-links -- dist/data/faq-current.json --concurrency 6 --markdown

# 3. 公開サイトのセキュリティ・方針・埋め込みスモーク
node check-public-smoke.mjs https://faq.sorane.dev

# 4. アクセシビリティ試験結果 JSON レポート出力（WCAG 2.1 AA / JIS X 8341-3:2016 AA）
node check-a11y.mjs https://faq.sorane.dev --report a11y-report.json

# 5. ゼロ PII ログ（NDJSON / wrangler tail JSON / CloudWatch JSON）からの KPI 集計
npm run eval:kpi -- logs.ndjson --markdown
```

## 関連ドキュメント

- [自治体オーバーレイ Knowledge Pack 仕様](overlay-pack-spec.md)
- [外部埋め込みウィジェットとチャネルアダプタ仕様](embed-and-channels.md)
- [ゼロPII フィードバックと KPI 運用仕様](feedback-and-kpi.md)
- [チャット統合パイプラインの精度評価](../chat-eval/README.md)
- [AWS サーバーレス構成ガイド](../aws/README.md)
