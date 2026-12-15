# 質問から問い合わせ先を探す試作

トップページで用件を入力して「問い合わせ先を探す」を押すと、FAQ検索と同じAPIに `{"query":"…","mode":"contact-routing"}` を送ります。窓口ID、名称、掲載電話番号の完全一致は直接返します。それ以外の入力では、既存の EmbeddingGemma 2 のクエリベクトルと、掲載窓口・機関別の公式一覧のベクトルをコサイン類似度で比較します。候補は掲載済みのレコードから取り、受付時間や電話番号は掲載値を表示します。

類似度0.70以上かつ2位との差が0.018以上の場合に限り、1位を関連候補として表示します。収録対象外の個別行政窓口を直接探す一部の表現でも案内を見送ります。モデルや埋め込みファイルを利用できない場合、画面からキーワード検索や窓口一覧へ移れます。APIの状態は `matched`、`no-match`、`unavailable` です。

## 2026年12月11日の測定

2026年12月9日確認分の[公開窓口データ](https://faq.sorane.dev/data/contacts-current.json)に含まれる窓口360件と公式一覧11件を使用しました。公開索引の版は `6cdcb91d39d00645` です。[質問と正解](cases.jsonl)は掲載内容に照らして作成した88件です。36件で判定条件を調整し、残りの52件で測定しました。利用者の検索履歴、電話がつながるかどうか、掲載情報の現時点での有効性は測定対象外です。

| 方法 | 正解が1位 / 34 | 正解が3位以内 / 34 | 正解ありで1位が不適合 | 正解ありで候補なし | 正解なしで候補あり / 18 |
| --- | ---: | ---: | ---: | ---: | ---: |
| キーワード・関連語 | 23 | 26 | 11 | 0 | 15 |
| 既存コードのオンライン窓口絞り込み | 19 | 27 | 15 | 0 | 18 |
| 窓口だけのベクトル順位 | 29 | 32 | 5 | 0 | 18 |
| 試作の候補表示 | 22 | 22 | 1 | 11 | 3 |

正解あり34件のうち、自然文22件の正解1位は、現行10件、ベクトル順位19件、試作14件でした。キーワード12件では現行9件、ベクトル順位10件、試作8件でした。「奨学金」という語を使わずに学費返済の猶予を聞く質問では、日本学生支援機構の奨学金相談センターを案内しました。「ドローン 登録 手続き」には登録の問い合わせ先に代わり飛行禁止区域の窓口が出ました。正解なしの誤提示3件は、民間事業者への直接連絡、大阪市の住民票発行部署への直接連絡、用件を指定しない「予約専用番号」でした。類似度の差が小さく、公害調停など正解が1位でも案内を見送った例もあります。

既存コードのオンライン窓口絞り込みは `kind: "contact"` を使う、試作着手時点の `origin/main`（`8657d3f`）のWorker経路です。「キーワード・関連語」はそのローカル検索経路です。4方式を同じデータ版で比較し、現行の再ランキングとベクトル化には実際の Workers AI を使いました。正解は許容する窓口IDまたは公式一覧URLの集合です。

## 再計測

リポジトリのルートで実行します。初回の推論に `CLOUDFLARE_ACCOUNT_ID` と `CLOUDFLARE_API_TOKEN` が必要です。以降は同じモデル入力の結果を作業ディレクトリ内で再利用します。公開データが更新された場合は、ケースで期待する窓口の変更を確認してください。

```sh
contact_bench=faq/.sorane/contact-routing
mkdir -p "$contact_bench"
curl -fsS https://faq.sorane.dev/offline.json -o "$contact_bench/offline.json"
for file in $(jq -r '.index, .related, .vectors' "$contact_bench/offline.json"); do
  curl -fsS "https://faq.sorane.dev$file" -o "$contact_bench/${file##*/}"
done
node faq/contact-routing/benchmark.mjs "$contact_bench" "$contact_bench/dev.json" dev
node faq/contact-routing/benchmark.mjs "$contact_bench" "$contact_bench/holdout.json" holdout
```

JSONのレポートには、方式別の上位候補、類似度、窓口の正解ID、データ版とファイルのハッシュが入ります。

### Amazon Bedrock（東京リージョン `ap-northeast-1`）での再計測

`AWS_REGION=ap-northeast-1` と AWS 認証情報を用意し、`--profile bedrock-amazon`（`amazon.titan-embed-text-v2:0`）や `--profile bedrock-cohere`（`cohere.embed-v4:0`）で計測します。`dev` 分割ではしきい値（`minCosine` / `minMargin`）の推奨探索結果 `recommendedThresholds` が出力されるため、その値を `--min-cosine` / `--min-margin` で `holdout` に適用して比較できます。

```sh
contact_bench=faq/.sorane/contact-routing-bedrock
mkdir -p "$contact_bench"
curl -fsS https://faq.sorane.dev/offline.json -o "$contact_bench/offline.json"
for file in $(jq -r '.index, .related' "$contact_bench/offline.json"); do
  curl -fsS "https://faq.sorane.dev$file" -o "$contact_bench/${file##*/}"
done
AWS_REGION=ap-northeast-1 node faq/prepare-semantic.mjs --profile bedrock-amazon --dimensions 256 --assets "$contact_bench"
AWS_REGION=ap-northeast-1 node faq/contact-routing/benchmark.mjs "$contact_bench" "$contact_bench/dev.json" dev --profile bedrock-amazon --dimensions 256
```

`dev.json` の `recommendedThresholds.thresholds` の値を指定して holdout で検証します。

```sh
AWS_REGION=ap-northeast-1 node faq/contact-routing/benchmark.mjs "$contact_bench" "$contact_bench/holdout.json" holdout --profile bedrock-amazon --dimensions 256 --min-cosine 0.50 --min-margin 0.02
```

検証で確定した `minCosine` / `minMargin` は、[AWS サーバーレス構成ガイド](../aws/README.md) の SAM パラメータ `ContactMinCosine` / `ContactMinMargin` で本番設定に反映できます。

