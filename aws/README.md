# `faq.sorane.dev` AWS サーバーレス構成ガイド

`faq/` を ISMAP 対象・日本国内リージョン（東京 `ap-northeast-1` / 大阪 `ap-northeast-3`）完結の AWS 構成へデプロイするためのアダプターおよび AWS SAM テンプレートです。既存の Cloudflare Workers (`faq/wrangler.jsonc`) 向け実装を変更せず併存できます。

## 構成概要

- **API Gateway (`REGIONAL`) + AWS Lambda (`arm64` / Node.js 24)**:
  Cloudflare Assets (`_headers`, `_redirects`, `404.html`, `ETag`) と同等の静的配信および `POST /api/search` を単一 Lambda 関数 (`faq/aws/handler.mjs`) で処理します。REGIONAL エンドポイントを使うためエッジネットワークへ配信が分散しません。
- **Amazon Bedrock (`ap-northeast-1` 既定)**:
  `amazon.titan-embed-text-v2:0`（既定 256 次元）と `amazon.rerank-v1:0` を Web 標準 API + AWS SigV4 (`faq/bedrock.mjs`) で呼び出します。`FAQ_AWS_ALLOWED_REGIONS` と IAM ポリシーの `aws:RequestedRegion` 条件でデプロイ先リージョン外への推論通信を禁止しています。
- **AWS WAFv2 (`REGIONAL`)**:
  `POST` かつ `/api/search` 末尾パスに対し 60 秒単位の IP レート制限（既定 30 回、超過時 429 JSON）と AWS マネージドルール（IP レピュテーション / KnownBadInputs）を適用します。

## 前提条件

- Node.js 24 以降（ローカル検証のみなら Node.js 22.23+ でも動作確認可能）
- AWS CLI / AWS SAM CLI
- デプロイ対象リージョン（例: `ap-northeast-1`）で Amazon Bedrock の基盤モデルアクセスが利用可能であること

対象リージョンで Bedrock モデルが利用可能か確認するコマンド例です。

```sh
aws bedrock list-foundation-models --region ap-northeast-1 --query 'modelSummaries[].modelId'
```

## ビルド・ベクトル生成・ローカル検証

### 1. サイトビルド（`offline.json` を Bedrock プロファイル用に生成）

`bedrock-amazon` プロファイルを指定して `faq/build.ts` を実行します（環境変数を指定しない通常の `faq/build.ts` は Cloudflare 向け出力をそのまま維持します）。

```sh
FAQ_AI_PROFILE=bedrock-amazon FAQ_EMBEDDING_MODEL=amazon.titan-embed-text-v2:0 FAQ_EMBEDDING_DIMENSIONS=256 node faq/build.ts
```

### 2. セマンティックベクトルの生成（Amazon Bedrock）

ローカルの AWS 認証情報（IAM ロール / SSO / `AWS_BEARER_TOKEN_BEDROCK` など）を使って `faq/dist` にベクトルを生成します。

```sh
AWS_REGION=ap-northeast-1 node faq/prepare-semantic.mjs --profile bedrock-amazon --dimensions 256
```

### 3. ローカル Lambda エミュレータでの動作確認

AI 呼び出しを無効化して静的配信とキーワード検索フォールバック（通常検索 200 / 窓口案内 `routing: "unavailable"`）を確認する場合は `--no-ai` を指定します。

```sh
node faq/aws/dev-server.mjs --no-ai
```

実際の Amazon Bedrock 呼び出しを含めて `POST /api/search` をテストする場合は `--no-ai` を外し、リージョンを指定して起動します。

```sh
AWS_REGION=ap-northeast-1 node faq/aws/dev-server.mjs
```

### 4. Lambda デプロイバンドルの作成

実行に必要な `.mjs` ファイルと `faq/dist` を `faq/aws/build/` にステージングし、`offline.json` / `vectors` の整合性と解凍サイズ（200 MB 上限警告）を検証します。

```sh
node faq/aws/package.mjs
```

## AWS SAM デプロイ

`faq/aws/build/` を生成したあと、SAM でビルド・デプロイします。

```sh
sam build --template-file faq/aws/template.yaml
sam deploy --guided --region ap-northeast-1 --capabilities CAPABILITY_IAM
```

カスタムドメイン（REGIONAL API Gateway 用 ACM 証明書）を紐づける場合は `DomainName` と `CertificateArn`（対象リージョン発行）を指定します。未指定時はカスタムドメイン関連リソースは作成されません。

API Gateway のアクセスログおよび Lambda 実行ログには検索クエリ本文やリクエストボディを含めず（`DataTraceEnabled: false`）、メタデータのみ記録する設定になっています。なお AWS アカウント単位で API Gateway の CloudWatch Logs IAM ロールが未設定の場合は、API Gateway アカウント設定に CloudWatch ロール ARN を登録したうえでデプロイしてください。

## 200 MB を超える場合（コンテナイメージデプロイ）

静的アセットやベクトルデータの肥大化により Lambda ZIP の解凍サイズ上限（250 MB、警告しきい値 200 MB）に近づいた場合は、[Dockerfile](./Dockerfile) を使ってコンテナイメージでデプロイしてください。

```sh
node faq/aws/package.mjs
docker build -f faq/aws/Dockerfile faq/aws/build -t sorane-faq-aws
```

## しきい値チューニングと運用メモ

- **質問判定・窓口ルーティングしきい値の校正**:
  Amazon Bedrock（`amazon.titan-embed-text-v2:0` + `amazon.rerank-v1:0`）の実データ精度に合わせて、`faq/question-relevance/benchmark.mjs` および `faq/contact-routing/benchmark.mjs` の結果から SAM パラメータ（`QuestionMinCosine`, `QuestionMinReranker`, `QuestionStrongCosine`, `ContactMinCosine`, `ContactMinMargin`）を上書きできます。
- **レート制限の役割分担**:
  Lambda 内のメモリレート制限（`FAQ_LAMBDA_RATE_LIMIT`）は単一実行環境インスタンス単位の防御として動作します。バーストトラフィックに対するグローバルな IP レート制限はフロントの AWS WAFv2（`RateLimitSearchApi`、`EvaluationWindowSec: 60`）が担います。
