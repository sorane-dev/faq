# 外部埋め込みウィジェットとチャネルアダプタ仕様

`faq.sorane.dev` の検索・FAQ・自治体オーバーレイ基盤を、自治体サイトや外部メッセージングチャネルへ最小限のコストで組み込むための仕様です。

## 1. 1タグ埋め込みウィジェット（`/embed.js`・`/embed.html`）

### インライン埋め込み（基本）

```html
<script
  src="https://faq.sorane.dev/embed.js"
  data-overlay-pack="/packs/lg-999997/manifest.json"
  data-height="640px"
  data-title="架空モデル市 よくある質問チャット"
  defer
></script>
```

### フローティングボタン埋め込み

```html
<script
  src="https://faq.sorane.dev/embed.js"
  data-mode="floating"
  data-button-label="FAQで質問する"
  data-title="くらしの行政FAQチャット"
  data-overlay-pack="https://city.example.lg.jp/packs/manifest.json"
  defer
></script>
```

### 主な `data-*` 属性

| 属性 | 既定値 | 説明 |
| --- | --- | --- |
| `data-mode` | `inline` | `inline`（ページ内埋め込み）または `floating`（右下ボタン＋開閉ダイアログ） |
| `data-overlay-pack` | なし | 自治体オーバーレイの `manifest.json`。FAQホスト上の `/packs/.../manifest.json`、または埋め込み元ホストと同一オリジンの `https://.../manifest.json` のみ許可 |
| `data-height` | `640px` | インライン時の高さ（`px`: 320–1200、`rem`: 20–75、`vh`/`dvh`: 40–100、`%`: 50–100） |
| `data-target` | なし | インライン埋め込み先の CSS セレクタ（未指定時は `<script>` 直後に挿入） |
| `data-title` | `くらしの行政FAQチャット` | `iframe` の `title` およびダイアログ見出し（`aria-label`） |
| `data-button-label` | `FAQで質問する` | フローティング起動ボタンのラベル |
| `data-query` | なし | 初期検索クエリ（最大160文字、`#q=` として渡しサーバーログに残さない） |

### セキュリティ・アクセシビリティ設計

- **`_headers` の最小緩和**: 通常ページ（`/*`）は `X-Frame-Options: DENY` / `frame-ancestors 'none'` を維持し、`/embed.html` のみ `frame-ancestors https: http://localhost:* http://127.0.0.1:*` を許可します。`/embed.js` のみ `Cross-Origin-Resource-Policy: cross-origin` を付与します。
- **`iframe` サンドボックス**: `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"` と `referrerPolicy="strict-origin-when-cross-origin"` を固定付与します。
- **クロスオリジン安全動作**: 埋め込み元と異なるオリジンから読み込まれた場合、`/api/search` の 403 を避けるため端末内インデックス検索（オーバーレイ合成含む）へ自動切替し、回答内のリンクは `target="_blank" rel="noopener noreferrer"`（`tel:` を除く）で開きます。
- **キーボード操作**: フローティングダイアログは `aria-expanded` / `aria-controls` / `role="dialog"` を備え、`Escape` キーで閉じて起動ボタンへフォーカスを戻します。起動ボタンは高さ 48px、閉じるボタンは 44×44px 以上で、DADS 互換の黒＋黄二層フォーカスリングを表示します。

## 2. ステートレス LINE Messaging API アダプタ（`channel-adapter/line.mjs`）

`node:` 非依存の純粋 ESM モジュールです。Cloudflare Workers・AWS Lambda のどちらからもそのまま利用できます。

- **署名検証**: `verifyLineSignature(rawBody, signatureHeader, channelSecret)` が Web Crypto API（HMAC-SHA256）と定数時間比較で `X-Line-Signature` を検証します。
- **ゼロ PII 抽出**: `extractLineTextEvents(payload)` は `replyToken` とテキスト本文のみを取り出し、`source.userId` / `groupId` / `roomId` は破棄します。
- **送信前個人情報ガード**: 検索前に `detectSensitiveInput` を実行し、マイナンバー等の入力が疑われる場合は検索を行わず注意メッセージのみ返します。
- **回答整形**: `formatLineReplyMessages` が公式FAQの自治体案内ラベル・鮮度注意（期限超過／保存版／確認日経過）・関連窓口・曖昧質問の分野絞り込み `quickReply` を LINE 文字数上限（メッセージ最大5件・ラベル最大20文字等）に収めて返します。
- **構造化ログ**: `createLineWebhookHandler` は `event: "channel.line"` として件数・ブロック件数・レイテンシのみを記録し、質問文・`replyToken`・`userId` は出力しません。

```js
import { createLineWebhookHandler } from "./channel-adapter/line.mjs";

const line = createLineWebhookHandler({
  channelSecret: env.LINE_CHANNEL_SECRET,
  baseUrl: "https://faq.sorane.dev",
  search: ({ query }) => searchFaq(query),
  replyClient: async (replyToken, messages) => {
    // LINE Reply API へ送信
  },
});
```

最小の Cloudflare Worker 1 ファイル構成の雛形は [`examples/line-worker/`](../examples/line-worker/README.md) に同梱しています。

