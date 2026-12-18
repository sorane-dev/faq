# チャット統合パイプラインの精度評価

本番チャットUIの検索・ハイブリッド統合・関連窓口の自動表示（[`static/chat-retrieval.mjs`](../static/chat-retrieval.mjs)）をそのまま評価するハーネスです。

既存の個別ベンチマーク（[`question-relevance`](../question-relevance/README.md)・[`contact-routing`](../contact-routing/README.md)）とチャット固有ケース（[`cases.jsonl`](cases.jsonl)）をまとめて計測できます。

## 計測指標

- **FAQ検索**: `Hit@1` / `Hit@3` / `Hit@5`、`MRR@5`、`StrictPool Hit`、`Zero-Result Rate`、`Outside FP Rate`、`Unanswerable w/ Candidates`、レイテンシ `p50 / p95`
- **関連窓口の自動表示**: `Contact Hit@1`、`Contact Recall@3`、`Contact Precision@1 / @3`、`Local-Office Guard FP`（自治体固有の問い合わせに国の窓口を誤表示した率）、`Contact-Routing Triggered`、レイテンシ `p50 / p95`
- **チャット固有ケース**: 口語エイリアス（例：子ども手当・マイナカード）、FAQ連動窓口（`D-e-03` → `U-15`）、電話番号・メールアドレス直引き、自治体ガード、無意味語

## 実行モード

- `local`: 端末内インデックスのみ（オフライン相当、API 呼び出しなし）
- `hybrid-lexical`（既定）: `/api/search`（キーワード＋完全一致窓口＋自治体ガード）と端末内検索のハイブリッド（API 呼び出しなし）
- `hybrid-semantic`: Workers AI / Bedrock の埋め込み・再ランキング・窓口意味ルーティングを含む本番同等構成（キャッシュは `<asset-dir>/ai-cache`）

## 使い方

```sh
eval_dir=.sorane/chat-eval
mkdir -p "$eval_dir/assets"
curl -fsS https://faq.sorane.dev/offline.json -o "$eval_dir/assets/offline.json"
for file in $(jq -r '.index, .related, .vectors' "$eval_dir/assets/offline.json"); do
  curl -fsS "https://faq.sorane.dev$file" -o "$eval_dir/assets/${file##*/}"
done

# 1. API 不要のハイブリッド（キーワード・完全一致窓口）ベースライン作成
npm run eval:chat -- "$eval_dir/assets" "$eval_dir/baseline-lexical.json" \
  --mode hybrid-lexical --split holdout --markdown "$eval_dir/baseline-lexical.md"

# 2. 変更後の差分比較
npm run eval:chat -- "$eval_dir/assets" "$eval_dir/current-lexical.json" \
  --mode hybrid-lexical --split holdout --baseline "$eval_dir/baseline-lexical.json"

# 3. 本番同等のセマンティック検索評価（要 CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN）
npm run eval:chat -- "$eval_dir/assets" "$eval_dir/semantic.json" \
  --mode hybrid-semantic --split holdout --ai-available
```

Bedrock で比較する場合は `--profile bedrock-amazon --dimensions 256` と `AWS_REGION=ap-northeast-1` を指定します。
