# FAQの質問検索のしきい値

公開中の検索索引 `search-c8d6362881523d17.json` と埋め込みを使って、用件語の一致を通過した候補の表示条件を比較します。通常検索とFAQ絞り込みでは、最低コサイン類似度を満たし、再ランキングのしきい値または高い方のコサイン類似度を満たした候補を表示します。

| 条件 | 前回の試作 | 今回の調整 |
| --- | ---: | ---: |
| 最低コサイン類似度 | 0.72 | 0.70 |
| 再ランキングのしきい値 | 0.10 | 0.40 |
| 再ランキングがしきい値未満でも表示できるコサイン類似度 | 0.79 | 0.78 |

## 選定と結果

調整用169問は前回までのテストから採りました。728通りを同じ候補集合で評価し、対象外・個別照会への表示を増やさず、正解1位の件数も保った34通りから、正解5位以内が最多のものを選びました。同数なら正解1位が多いもの、個別照会への表示が少ないもの、総表示件数が少ないものを優先しました。正解5位以内は75/103問から77/103問になりました。新規72問は調整前に固定しました。両セットで質問文と指定した正解IDは重複しません。

| 新規72問での測定 | 通常検索・前回 | 通常検索・今回 | FAQ絞り込み・前回 | FAQ絞り込み・今回 |
| --- | ---: | ---: | ---: | ---: |
| 正解が1位／36問 | 19 | 20 | 20 | 21 |
| 正解が5位以内／36問 | 32 | 33 | 32 | 33 |
| 正解ありで候補なし／36問 | 1 | 0 | 1 | 0 |
| 明らかな対象外でも候補を表示／18問 | 3 | 3 | 3 | 3 |
| 個別照会などでも候補を表示／18問 | 10 | 9 | 8 | 8 |

新規セットの「有機食品をEUに売りたい」では、関連度スコアが0.065の正解FAQを残せました。一方、月面の土地の登記や夢で生まれた子の出生届は、行政用語の一致と高い再ランキングスコアで両方式とも通過しました。今回の測定は作成した質問に対する結果です。個別照会などへの候補表示は関連資料の有無を数えたもので、内容の間違いを直接計測した指標ではありません。

## 再実行

Node.js 26でリポジトリのルートから実行します。未取得のモデル応答には `CLOUDFLARE_ACCOUNT_ID` と `CLOUDFLARE_API_TOKEN` が必要です。同じ入力の応答は `ai-cache` に保存されます。

```sh
work=faq/.sorane/question-relevance/tuning
mkdir -p "$work/assets"
curl -fsS https://faq.sorane.dev/offline.json -o "$work/assets/offline.json"
for file in $(jq -r '.index, .related, .vectors' "$work/assets/offline.json"); do
  curl -fsS "https://faq.sorane.dev$file" -o "$work/assets/${file##*/}"
done
node faq/question-relevance/benchmark.mjs tune "$work/assets" "$work/policy.json" "$work/calibration.json"
node faq/question-relevance/benchmark.mjs verify "$work/assets" "$work/policy.json" "$work/holdout.json"
```

`calibration.json` には全しきい値の集計、`holdout.json` には質問ごとの上位候補とスコアが入ります。検証では同じ索引・関連語・埋め込みを照合し、再生結果が実際のWorkerの既定値と一致することも確認します。

### Amazon Bedrock（東京リージョン `ap-northeast-1`）での再評価

AWS 標準モデル（`amazon.titan-embed-text-v2:0` + `amazon.rerank-v1:0`）や `bedrock-cohere`（`cohere.embed-v4:0` + `cohere.rerank-v3-5:0`）を比較する場合は、`AWS_REGION=ap-northeast-1` と AWS 認証情報（環境変数または `aws sso login` 済みのプロファイル）を用意して以下を実行します。埋め込みファイル（`--profile bedrock-amazon` 用）は既存の Cloudflare 用 `.f32` と別名で保存されます。

```sh
work=faq/.sorane/question-relevance/bedrock-amazon-256
mkdir -p "$work/assets"
curl -fsS https://faq.sorane.dev/offline.json -o "$work/assets/offline.json"
for file in $(jq -r '.index, .related' "$work/assets/offline.json"); do
  curl -fsS "https://faq.sorane.dev$file" -o "$work/assets/${file##*/}"
done
AWS_REGION=ap-northeast-1 node faq/prepare-semantic.mjs --profile bedrock-amazon --dimensions 256 --assets "$work/assets"
AWS_REGION=ap-northeast-1 node faq/question-relevance/benchmark.mjs tune "$work/assets" "$work/policy.json" "$work/calibration.json" --profile bedrock-amazon --dimensions 256
AWS_REGION=ap-northeast-1 node faq/question-relevance/benchmark.mjs verify "$work/assets" "$work/policy.json" "$work/holdout.json" --profile bedrock-amazon --dimensions 256
```

512次元を試す場合は `--dimensions 512` を、Cohere を比較する場合は `--profile bedrock-cohere` を指定します。ここで校正したしきい値（`minCosine` / `minReranker` / `strongCosine`）は、[AWS サーバーレス構成ガイド](../aws/README.md) の SAM パラメータ `QuestionMinCosine` / `QuestionMinReranker` / `QuestionStrongCosine` へそのまま反映できます。

