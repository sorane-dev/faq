# `faq.sorane.dev` AWS サーバーレス構成ガイド

`faq/` を ISMAP 対象・日本国内リージョン（東京 `ap-northeast-1` / 大阪 `ap-northeast-3`）完結の AWS 構成へデプロイするためのアダプター・パッケージャ・AWS SAM テンプレート群です。既存の Cloudflare Workers (`faq/wrangler.jsonc`) 向け実装・本番デプロイ経路と完全に併存でき、追加の npm 依存は不要です。

## アーキテクチャ構成

```mermaid
flowchart LR
  User["利用者のブラウザー"] -->|"HTTPS"| Apigw["Amazon API Gateway REST (REGIONAL)"]
  Waf["AWS WAFv2 (REGIONAL): /api/search 60秒レート制限 + マネージドルール"] -.->|"関連付け"| Apigw
  Apigw -->|"Proxy Event (v1) + Binary *~1*"| Lambda["AWS Lambda arm64 Node.js 24 (handler.mjs)"]
  Lambda -->|"静的配信 (_headers/_redirects/ETag/404)"| Dist["同梱 dist/ + offline-vectors (.f32)"]
  Lambda -->|"POST /api/search 推論 (SigV4 + aws:RequestedRegion)"| Bedrock["Amazon Bedrock (ap-northeast-1): Titan V2 + Rerank v1"]
  Apigw -.->|"メタデータのみ (DataTrace: false)"| CwlApi["CloudWatch Logs (/aws/apigateway/...)"]
  Lambda -.->|"システム・エラーログ"| CwlFn["CloudWatch Logs (/aws/lambda/...)"]
```

## ISMAP・国内リージョン完結・プライバシー設計

| 要件・観点 | 実装・制御内容 | 該当コンポーネント |
| --- | --- | --- |
| 国内リージョン固定 | SAM のリージョン検証、`FAQ_AWS_ALLOWED_REGIONS`、および IAM ポリシーの `aws:RequestedRegion` を `ap-northeast-1` に固定 | [`bedrock.mjs`](../bedrock.mjs), [`template.yaml`](./template.yaml) |
| エッジ分散の回避 | API Gateway REST API を `REGIONAL` エンドポイントで構成し、CloudFront を経由せず単一国内リージョンで終端 | [`template.yaml`](./template.yaml) |
| 検索語のログ制御 | API Gateway の本文ログを無効化。アクセスログは IP・パス・ステータス等のメタデータを保存する。Lambda は検索語を埋め込む直前に Bedrock の呼び出しログ設定を読み、記録が有効か確認に失敗した場合はキーワード検索に戻る | [`template.yaml`](./template.yaml) |
| オリジン・CSRF 保護 | `POST /api/search` で `Origin` と `Sec-Fetch-Site: cross-site` を検証し、他サイトからの直接送信を `403` で遮断 | [`worker.mjs`](../worker.mjs) |
| 多層レート制限 | WAFv2（IP 単位・`EvaluationWindowSec: 60`・`POST` + `/api/search` 末尾で `429`）と Lambda メモリ制限（IPv6 `/64` 正規化）を併用 | [`template.yaml`](./template.yaml), [`handler.mjs`](./handler.mjs) |
| ランタイム分離 | Cloudflare 用コア（`worker.mjs`, `semantic.mjs`, `bedrock.mjs` 等）には `node:*` 依存を持ち込まず純 Web 標準 ESM を維持 | [`worker.mjs`](../worker.mjs), [`bedrock.mjs`](../bedrock.mjs) |

## 前提条件

- **Node.js 24 以降**（ローカルの `--test` 検証およびサーバー起動は Node.js 22.23+ でも動作確認済み）
- **AWS CLI v2** および **AWS SAM CLI**
- デプロイ対象リージョン（`ap-northeast-1` など）で Amazon Bedrock の利用権限があること
- Docker または Podman（バンドル解凍サイズが 200 MB を超え、[Dockerfile](./Dockerfile) でコンテナデプロイする場合のみ）

## ビルド・ベクトル生成・ローカル検証

以下のコマンドブロックはすべて bash / zsh のどちらでもそのまま実行できます。

### 1. サイトビルド（`offline.json` を Bedrock 用に生成）

`FAQ_AI_PROFILE=bedrock-amazon` を指定して `faq/build.ts` を実行します（環境変数を付けない通常の `faq/build.ts` は Cloudflare 向け出力をそのまま維持します）。

```sh
FAQ_AI_PROFILE=bedrock-amazon FAQ_EMBEDDING_MODEL=amazon.titan-embed-text-v2:0 FAQ_EMBEDDING_DIMENSIONS=256 node faq/build.ts
```

### 2. セマンティックベクトルの生成（Amazon Bedrock）

ローカルの AWS 認証情報（環境変数、`AWS_BEARER_TOKEN_BEDROCK`、または `aws sso login` 済みプロファイル）を使って `faq/dist` にベクトルを生成します。既存の Cloudflare 用 `.f32` ファイルとは別名で出力されるため上書きされません。

```sh
AWS_REGION=ap-northeast-1 node faq/prepare-semantic.mjs --profile bedrock-amazon --dimensions 256
```

### 3. ローカル Lambda エミュレータでの動作確認（Playwright E2E 含む）

`faq/aws/dev-server.mjs` は HTTP リクエストを API Gateway REST (v1) プロキシイベントへ変換し、`handler.mjs` をローカルで実行します。

AI 呼び出しを無効化して静的配信（`_headers` / `_redirects` / `ETag` / WebMCP）・キーワード検索・窓口案内フォールバック（`routing: "unavailable"`）を確認する場合は `--no-ai` を指定します。

```sh
node faq/aws/dev-server.mjs --no-ai
```

別ターミナルから既存の Playwright スモークテスト一式をそのまま実行し、Cloudflare Workers 版と同等の動作をローカルで検証できます。

```sh
node faq/check.mjs http://127.0.0.1:4187 --multi-source --expect-current --expanded --webmcp
node faq/check-pwa.mjs http://127.0.0.1:4187
```

実際の Amazon Bedrock 呼び出し（`POST /api/search` の意味検索・再ランキング・窓口ルーティング）を検証する場合は `--no-ai` を外します。環境変数の認証情報だけでなく `aws sso login` / `AWS_PROFILE`（`aws configure export-credentials --format process`）も自動で利用します。

```sh
AWS_REGION=ap-northeast-1 node faq/aws/dev-server.mjs
```

また、外部サイトのクロール結果や AWS 実認証情報に依存せず、合成コーパスでのサイトビルド・`package.mjs` バンドル化・単体 Lambda ハンドラの挙動・SigV4 署名付きモック Bedrock 推論・Playwright PWA／セマンティック E2E（[check-pwa.mjs](../check-pwa.mjs)）を一括検証したい場合は [verify-parity.mjs](./verify-parity.mjs) を実行します。

```sh
node faq/aws/verify-parity.mjs
```

### 4. Lambda デプロイバンドルの作成

実行に必要な `.mjs` ファイル群・ワークスペース共通スクリプト（`@sorane/search/assets/webmcp.mjs`・`ai-answer.mjs` へのパッケージ参照も単体動作向けに書き換え済み）・`faq/dist/` を `faq/aws/build/` にステージングし、`offline.json` / `index` / `related` / `vectors` の整合性と解凍サイズ（200 MB 上限警告）を検証します。

```sh
node faq/aws/package.mjs
```

## SAM パラメータと Lambda 環境変数リファレンス

### [template.yaml](./template.yaml) パラメータ

| パラメータ名 | 既定値 | 説明 |
| --- | --- | --- |
| `StageName` | `prod` | API Gateway ステージ名（`^[A-Za-z0-9_-]+$`） |
| `NodeRuntime` | `nodejs24.x` | Lambda ランタイム（`nodejs24.x` / `nodejs22.x`） |
| `DomainName` | `""` | カスタムドメイン名（例: `faq.sorane.dev`）。空欄時は作成しない |
| `CertificateArn` | `""` | デプロイリージョンで発行した REGIONAL API Gateway 用 ACM 証明書 ARN |
| `EnableWaf` | `true` | AWS WAFv2 WebACL（レート制限 + マネージドルール）を関連付けるか |
| `AiProfile` | `bedrock-amazon` | [semantic.mjs](../semantic.mjs) のプロファイル（`bedrock-amazon` / `bedrock-cohere`） |
| `EmbeddingModelId` | `amazon.titan-embed-text-v2:0` | Bedrock 埋め込みモデル ID |
| `RerankerModelId` | `amazon.rerank-v1:0` | Bedrock リランカーモデル ID |
| `EmbeddingDimensions` | `256` | `dist/` 側ベクトルと一致する埋め込み次元数 |
| `BedrockTimeoutMs` | `2500` | Bedrock API 1 呼出あたりのタイムアウト（ミリ秒、500〜9000） |
| `QuestionMinCosine` | `""` | `FAQ_QUESTION_MIN_COSINE` 上書き値（空欄時はコード既定値） |
| `QuestionMinReranker` | `""` | `FAQ_QUESTION_MIN_RERANKER` 上書き値（空欄時はコード既定値） |
| `QuestionStrongCosine` | `""` | `FAQ_QUESTION_STRONG_COSINE` 上書き値（空欄時はコード既定値） |
| `ContactMinCosine` | `""` | `FAQ_CONTACT_MIN_COSINE` 上書き値（空欄時はコード既定値） |
| `ContactMinMargin` | `""` | `FAQ_CONTACT_MIN_MARGIN` 上書き値（空欄時はコード既定値） |
| `SearchRateLimitPerMinute` | `30` | WAFv2 IP 単位 60 秒レート制限の上限値（最小 10） |
| `LambdaRateLimitPerMinute` | `30` | Lambda インスタンス内のフォールバック 60 秒レート制限値 |
| `LogRetentionDays` | `30` | CloudWatch Logs の保持日数 |

### Lambda・ローカル実行向け追加環境変数（[handler.mjs](./handler.mjs)）

- `FAQ_ASSETS_DIR`: 静的アセットディレクトリ（SAM 既定 `./dist`）。
- `FAQ_AWS_ALLOWED_REGIONS`: カンマ区切りの許可リージョン一覧（SAM では `ap-northeast-1` に固定）。
- `FAQ_LAMBDA_RATE_WINDOW_SEC`: Lambda 内メモリレート制限ウィンドウ秒数（既定 `60`）。
- `FAQ_REQUIRE_NO_BEDROCK_LOGGING`: SAM では `true`。各検索の直前にログ設定を確認する。運用アカウント側でも Bedrock の呼び出しログを無効に保つ。
- `FAQ_DISABLE_AI`: `"true"` で Bedrock 呼び出しを無効化（通常検索はキーワード検索へフォールバック）。
- `AWS_BEARER_TOKEN_BEDROCK`: ローカル開発時に Bedrock Bearer Token を利用する場合に指定（IAM アクセスキー未設定時）。

## AWS SAM デプロイ・動作確認・クリーンアップ

### デプロイ前チェック

東京リージョンで対象モデルが利用可能か、および API Gateway 用の CloudWatch Logs ロールがアカウントに登録済みかを確認します。API イベントの `ResponseTransferMode: RESPONSE_STREAM` に対応した AWS SAM CLI を使います。ロールが未設定の場合はアクセスログ作成時にエラーとなるため、事前に AWS アカウント設定へ CloudWatch ロール ARN を登録してください。

```sh
aws bedrock list-foundation-models --region ap-northeast-1 --query 'modelSummaries[].modelId'
aws bedrock get-model-invocation-logging-configuration --region ap-northeast-1
aws apigateway get-account --region ap-northeast-1 --query cloudwatchRoleArn
```

### ビルド・デプロイ

`node faq/aws/package.mjs` で `faq/aws/build/` を生成したあと、SAM でビルド・デプロイします。

```sh
sam build --template-file faq/aws/template.yaml
sam deploy --guided --region ap-northeast-1 --capabilities CAPABILITY_IAM
```

カスタムドメインを使う場合は、`DomainName` と同一リージョンの `CertificateArn` を指定すると出力される `CustomDomainTarget` / `CustomDomainHostedZoneId` を Route 53 Alias レコードに設定します。API Gateway 既定の `execute-api` URL にはステージ接頭辞（`/<StageName>`、例: `/prod`）が含まれるため、そのまま `curl` によるエンドポイント確認には利用できますが、生成サイトが前提とするルート相対パス（`/assets/...` や `/api/search`）を使ったフルブラウザー遷移を行うには、ルート `/` へマッピングされたカスタムドメインを紐づけてください。

### デプロイ後のスモーク確認

デプロイ出力の `ApiEndpoint` を使って、静的配信・バイナリ応答・意味検索・他オリジン拒否 (`403`) を確認します。

```sh
api="https://example.execute-api.ap-northeast-1.amazonaws.com/prod"
curl -fsSI "$api/"
curl -fsSI "$api/favicon.ico"
index=$(curl -fsS "$api/offline.json" | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).index')
curl -fsS "$api$index" -o /tmp/sorane-faq-search.json
curl -fsS -X POST "$api/api/search" -H "Content-Type: application/json" -H "Origin: https://example.execute-api.ap-northeast-1.amazonaws.com" -d '{"query":"住民票をコンビニで取りたいです"}'
curl -i -sS -X POST "$api/api/search" -H "Content-Type: application/json" -H "Origin: https://evil.example" -d '{"query":"住民票"}'
```

### スタック削除

検証用スタックを撤去する場合は SAM CLI から削除できます。

```sh
sam delete --region ap-northeast-1
```

## 200 MB を超える場合（コンテナイメージデプロイ）

静的アセットやベクトルデータの増加により Lambda ZIP の解凍サイズ上限（250 MB、パッケージャ警告しきい値 200 MB）を超える場合は、[Dockerfile](./Dockerfile) で `public.ecr.aws/lambda/nodejs:24-arm64` ベースのコンテナイメージとしてビルド・デプロイできます。

```sh
node faq/aws/package.mjs
docker build -f faq/aws/Dockerfile faq/aws/build -t sorane-faq-aws
```

## Cloudflare Workers 版との差分・運用上の注意

| 項目 | Cloudflare Workers | AWS 構成 (`faq/aws/`) |
| --- | --- | --- |
| 埋め込み・再ランキングモデル | Workers AI (`embeddinggemma-2` + `bge-reranker-base`) | Amazon Bedrock (`titan-embed-text-v2:0` + `rerank-v1:0` 等)。モデル特性に応じて [質問検索ベンチマーク](../question-relevance/README.md) と [窓口検索ベンチマーク](../contact-routing/README.md) でしきい値を校正してください |
| ペイロードサイズ上限 | Worker メモリ・アセット配信上限に準拠 | REST API Gateway 上限 10 MB / Lambda 同期応答上限 6 MB。静的 HTML・JSON・ベクトル本体は分割配信しつつ、巨大な単一応答を避けてください |
| バイナリメディア処理 | Cloudflare Assets が透過配信 | API Gateway REST のレスポンスストリーミングを使用し、索引もバイナリアセットも Lambda から生のバイト列で返す。ブラウザーの `Accept` や同期レスポンスの 6 MB 上限に依存しない |
| ルーティングとステージ接頭辞 | 独自ドメイン・`workers.dev` ともルート `/` で配信 | API Gateway 既定の `execute-api` URL には `/<StageName>`（例: `/prod`）が付くため `curl` 検証向けとなり、`/assets/...` や `/api/search` を含むフルブラウザー遷移には `/` へベースパスマッピングしたカスタムドメイン（`DomainName` + `CertificateArn`）を利用 |
| レート制限 | Cloudflare Workers Rate Limiting (エッジ分散共有) | グローバル IP 制限はフロントの AWS WAFv2 (`EvaluationWindowSec: 60`)、Lambda 内の `SEARCH_LIMIT`（`FAQ_LAMBDA_RATE_LIMIT`）は単一実行環境インスタンス単位の防御として機能 |
| コールドスタートとキャッシュ | Worker インスタンス単位でメモリ保持 | Lambda 実行環境 (`worker.mjs`) が `/offline.json`・索引・`.f32` ベクトルと `_headers`/`_redirects`/ETag をメモリにキャッシュし、ウォーム状態では高速応答 |
