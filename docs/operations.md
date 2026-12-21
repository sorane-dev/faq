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

## 配信記録と推論停止

- FAQ の CI は npm の署名検証、高以上の監査、CycloneDX SBOM 作成を実行する。非公開プロジェクトの 0.0.0 は SBOM 用の固定値で、配信版は Git SHA と Worker Version ID で特定する。
- Actions の `faq-evidence-実行ID-試行番号` を30日保存する。preview は検証ビルド、predeploy はベクトル生成後、deployed は Wrangler の公開成功後である。Cloudflare の稼働版と workerVersion を照合する。dryRunBundle はローカルでコンパイルした検査用成果物。静的ファイルのハッシュは dist 全体が対象で、配信先からの再取得検証は含まない。
- `scripts/artifact-digest.mjs` は sorane-dev/sites の f8dbb4483916ea77c5098424d66bb302ce6b5e49 から同名ファイルを取り込んだ。更新時は同じファイルをコピーし、cmp で一致を確認する。
- 運用担当はリリース時に合成の相談文で通常応答と入力拒否を確認し、Worker、転送先、AI 事業者のログについて本文・IP の有無、保存期間、閲覧者を記録する。FAQ_LOG_LEVEL=silent は API のアプリログのみを停止する。停止中は KPI が欠測になる。
- 運用担当は事業者の請求画面で予算、通知先、当番を設定し、通知をテストする。検索 KPI の試行数はログがある範囲の参考値。課金額や全拠点共通の上限は示さない。
- 予算超過時は Worker の環境変数 FAQ_DISABLE_AI を文字列 true にして反映し、キーワード検索と電話番号の完全一致を確認する。意味検索を要する窓口案内は unavailable となる。定期更新のベクトル生成は別に動くため、停止中は Refresh government FAQ の公開実行も止める。復旧時は変数を解除し、公開実行と意味検索の確認を再開する。Wrangler 再配信時は変数の保持を確認する。
