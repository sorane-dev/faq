# LINE Messaging API ステートレス Worker 雛形

[`channel-adapter/line.mjs`](../../channel-adapter/line.mjs) を Cloudflare Workers 1 ファイルで動かす最小構成サンプルです。ユーザー ID・`replyToken`・質問本文を保存せず、署名検証・送信前 PII ガード・公式 FAQ 検索・Reply API 送信のみを行います。

## セットアップ手順

```sh
cd examples/line-worker
npx wrangler secret put LINE_CHANNEL_SECRET
npx wrangler secret put LINE_CHANNEL_ACCESS_TOKEN
npx wrangler deploy
```

## 注意事項

- `FAQ_BASE_URL` に自社・自治体のホスティング URL を指定できます（既定: `https://faq.sorane.dev`）。
- 自治体独自 FAQ も返したい場合は、Knowledge Pack を組み合わせた自前の検索 API URL を `FAQ_BASE_URL` に設定してください。
- `observability.logs.invocation_logs: false` と `redact_query_string: true` を維持し、ゼロ PII 運用を行ってください。
