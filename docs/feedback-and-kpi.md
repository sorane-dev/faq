# ゼロPII フィードバックと KPI 運用仕様

`faq.sorane.dev` の回答品質・鮮度切れを継続的に把握しつつ、質問本文や個人識別子を一切収集しないフィードバック・KPI 基盤の仕様です。

## 1. `/api/feedback` エンドポイント（Cloudflare Workers / AWS Lambda 共通）

- **メソッド**: `POST` のみ（その他は `405`）
- **オリジン検証**: 同一オリジンのみ許可（別オリジン・`Sec-Fetch-Site: cross-site` は `403`）
- **サイズ上限**: 512 バイト以内（超過は `400`）
- **レート制限**: `FEEDBACK_LIMIT`（未設定時は `SEARCH_LIMIT`）を適用。IPアドレスはログに残さずメモリ上の制限キーのみ正規化して使用
- **応答**: `202 Accepted` / `{"ok": true}`

### 許可フィールド（ホワイトリスト方式）

以下以外のキー（`query` / `text` / `comment` / `email` / `userId` / `ip` 等）が1つでも含まれる場合は即座に `400 Bad Request` で拒否します。

| フィールド | 必須 | 制約 |
| --- | --- | --- |
| `outcome` | 必須 | `"helpful"` / `"not_helpful"` / `"outdated"` |
| `faqId` | `outdated` 時必須 | `/^[a-z0-9][a-z0-9_-]{0,63}$/i` |
| `mode` | 必須 | `"strict"` / `"summary"` / `"contact"` |
| `retrieval` | 必須 | `"exact"` / `"short-keyword"` / `"semantic"` / `"semantic-cross-lingual"` / `"lexical"` / `"online"` / `"local"` / `"offline"` / `"overlay"` / `"contact-exact"` / `"contact-semantic"` / `"none"` |
| `locale` | 任意（既定 `"ja"`） | `/^[a-z]{2}(?:-[A-Z]{2})?$/` |
| `packId` | 任意 | `/^[a-z0-9][a-z0-9-]{1,47}$/` |

## 2. 構造化ログ出力例

```json
{"event":"api.feedback","level":"info","status":202,"outcome":"outdated","faqId":"C-e-2","mode":"strict","retrieval":"online","locale":"ja","latencyMs":1}
```

自由入力欄や Cookie・ユーザー ID・質問文・IP アドレスは含みません。クロスオリジン埋め込み（`/embed.html`）内では 403 を避けるため送信を行いません。

## 3. KPI 集計 CLI（`chat-eval/kpi.mjs`）

`api.search` と `api.feedback` の NDJSON ログから、検索0件率・フォールバック率・レイテンシ（p50 / p95）・自己解決率・要点検 FAQ キュー（`outdated + not_helpful` 順）を集計し、あわせて禁止された PII キーの混入を自動監査します。

```sh
# JSON 出力
npm run eval:kpi -- logs.ndjson

# Markdown レポート出力（stdin 可）
cat logs.ndjson | npm run eval:kpi -- --markdown

# Cloudflare Workers ライブログから直接集計
npx wrangler tail sorane-faq --format json | npm run eval:kpi -- --markdown

# AWS CloudWatch Logs から集計
aws logs filter-log-events --log-group-name /aws/lambda/<stack-name> --start-time <epochMs> \
  | npm run eval:kpi -- --markdown
```

`chat-eval/kpi.mjs` は素の NDJSON、`wrangler tail --format json`、CloudWatch `filter-log-events` の3形式を自動判別して集計します。また、レート制限は `SEARCH_LIMIT`（検索）と `FEEDBACK_LIMIT`（フィードバック）で独立に管理します。
