# くらしの行政FAQ

[faq.sorane.dev](https://faq.sorane.dev/) は、府省庁の公開FAQを空音で検索・閲覧できるように整形します。質問別ページ、分野別一覧、窓口ディレクトリ、CSV・JSON・OKFC は同じ収集結果から生成します。FAQと窓口は同じ検索欄から探せます。

オンラインではサイトの検索APIに検索語を送ります。質問やIDの完全一致を優先し、自然文ではWorkers AIの意味検索と再ランキングで関連候補を探します。検索APIは掲載済みのFAQや窓口を返します。検索語はURLのフラグメントにも入り、アプリでは検索APIのリクエスト本文を保存しません。

インストールしたアプリを最初にオンラインで開くと、FAQ本文、窓口情報、索引をバックグラウンドで保存します。通常のタブからはフッターの「FAQデータ」（`/data.html`）にある「オフライン用データを保存」からも利用できます。通信できないときには保存済み索引で検索し、FAQ本文や窓口の電話番号・受付時間を閲覧できます。公式サイトのリンクは接続中に開けます。保存データはオンラインで開いたときに確認し、新しい版の保存が完了した時点で切り替えます。

## プロダクトコンセプト

本プロジェクトは、国の共通FAQを土台に自治体・外部サイト・AIエージェントまで共通で使える**「公共FAQのオープン基盤（配信仕様＋リファレンスUI）」**を目指しています。

- **国ベース × 自治体オーバーレイ**: 全国共通の府省庁FAQパック（[Knowledge Pack v1](packs.ts)）の上に、自治体ごとの独自制度・窓口パックを重ねて利用できる構成を前提とします。仕様とビルドCLIは [自治体オーバーレイパック仕様](docs/overlay-pack-spec.md)（`build-overlay-pack.ts`）を参照してください。
- **マルチチャネル展開**: `faq.sorane.dev`（DADS準拠UI・オフラインPWA）と同じ検索API・パックから、1タグ埋め込みウィジェット（`/embed.js`）・ステートレス LINE アダプタ（`channel-adapter/line.mjs`）・WebMCPまで一本化します。仕様は [外部埋め込みウィジェットとチャネルアダプタ仕様](docs/embed-and-channels.md) を参照してください。
- **公共運用の自動品質保証**: 鮮度メタデータ（`verifiedAt` / `expiresAt` / `snapshotAt`）による古いFAQの注意表示、ゼロPIIの評価・ログ、Playwright + `@axe-core/playwright`（`check-a11y.mjs`）による JIS X 8341-3:2016 AA / WCAG 2.1 AA の自動検証を継続実行します。週次運用・差分・リンク切れ点検手順は [継続運用ガイド](docs/operations.md) を参照してください。

あえてやらないこと:
- サーバー側LLMによる自由回答生成・個別判断（根拠は常に公式FAQ原文、要約は端末内AI＋決定的照合ガードに限定）
- 申請手続きやログイン付き個人ポータル化
- 重厚な自治体向けCMS管理画面（静的JSON / CSV / Knowledge Pack 仕様で疎結合に保つ）

## ビルドと確認

リポジトリ直下で実行します。Node.js 26、Python 3 と lxml が必要です。

```sh
npm ci
python3 -m pip install lxml==6.2.1
node crawl.ts
node --import tsx build.ts --collection
npm run dev -- --local --infer-origin-from-routes false --port 4187
# 別のターミナルで実行します。
node check.mjs http://localhost:4187 --multi-source --expanded --webmcp
node check-pwa.mjs http://localhost:4187
```

取得したデータは `.sorane/collection.json`、ビルドしたサイトは `dist/` に生成されます。静的ファイルと検索APIを同じWorkerで配信します。収集せずに既存の Govbot 原本だけを使う場合は `node --import tsx build.ts /path/to/001102261.xlsx` を実行します。このモードでは従来の SHA-256 で原本を検証します。ローカルのプレビューではキーワード検索とオフライン動作を確認できます。

## 文字サイズと音声入力

ヘッダーで選んだ文字サイズは、FAQ本文・窓口・分野別一覧を含むサイト内のページに適用し、このブラウザーに保存します。トップページのチャット入力欄では、日本語を端末内で認識できるブラウザーで音声入力を使えます。初回はブラウザーが日本語の認識データをダウンロードする場合があります。発話は端末内で文字に変わり、入力欄に入ります。送信する前に内容を確認・編集できます。

## 取り込み範囲

[総務省の配布ページ](https://www.soumu.go.jp/main_sosiki/hyouka/soudan_n/kyotsucb_top.html#faq)から現行のGovbot原本と版の日付を取得します。デジタル庁の案内ページ、厚生労働省、個人情報保護委員会のFAQも取り込みます。文部科学省の教科書FAQは、[対応するe-Govデータセット](https://data.e-gov.go.jp/data/ja/dataset/mext_20140912_0825)から原典のURLを取得します。回答には公式ページと利用条件を付け、元のページに質問のアンカーがある場合はそこへリンクします。

「FAQデータ」の出典一覧には、本文を収録した公式ページの名称、掲載元、収録件数、利用条件を載せます。配布JSONの `sources` には同じ出典が入り、各回答の `sourceId` から参照できます。あわせて DCAT-AP 3.0.1（`/catalog-dcat.jsonld`・`/catalog-dcat.ttl`）、Frictionless Data Package v2（`/datapackage.json`）、W3C CSVW（`/csvw/data-metadata.json`）、および利用ポリシー（`/policy.odrl.jsonld`・`/.well-known/tdmrep.json`・`Content-Signal` / `TDM-Reservation` ヘッダー）を出力します。

府省庁・独立行政法人・裁判所や個別の行政サービスの収集候補は `candidate-sources.jsonl` に管理します。各回、HTMLのFAQ本文と確認待ちのページを取得し、年金・マイナポータル・e-Taxの目次から新しい個別ページも探索します。本文の整形・公開に使う利用条件は `candidates.ts` のURL範囲に対応しています。範囲外の候補や解説記事、PDFには原典へのリンクを掲載します。全候補URLと本文の収録状況は [収集対象一覧（JSON）](https://faq.sorane.dev/data/faq-sources-current.json) から取得できます。

公正取引委員会の3資料は、`robots.txt` がHTTP 403で取得できない回に `source-snapshots/jftc.json` の取得済み本文を収録します。検索結果と回答ページに保存版の取得日を表示し、配布JSONの出典には `snapshotAt` を付けます。保存版は公正取引委員会の公式FAQから抽出・整形したものです。 [公正取引委員会の利用条件](https://www.jftc.go.jp/kiyaku/index.html)

e-Gov電子申請・納付（`shinsei.e-gov.go.jp`）のFAQも同様に、`robots.txt` がHTTP 403で取得できない回に `source-snapshots/shinsei-egov.json` の取得済み本文を収録し、配布JSONの出典に `snapshotAt` を付けます。 [e-Govの利用規約](https://www.e-gov.go.jp/terms/)

## FAQデータの点検

`node audit-data.mjs dist/data` は、生成済みの公開FAQと窓口データをWorkers AIで点検します。`CLOUDFLARE_ACCOUNT_ID` と `CLOUDFLARE_API_TOKEN` を使い、候補と今回のAPI使用量を `.sorane/data-audit/` に書きます。参照したIDと原文の引用を記録し、同じ入力の完了済みバッチは再利用します。

質問と無関係な回答や数値の不整合を原典で確認した場合は、掲載ページに注記と所管機関の案内を出します。該当レコードは現行JSON・検索API・WebMCPで `answerStatus: "official-referral"` と、案内先の `answerReferralUrl` を持ちます。配布元や出典URLと元の質問IDも収録します。Govbotの元の回答は版別データで確認できます。

## ブラウザーのAIアシスタント

WebMCPを有効にしたブラウザーでは、トップページを開くと `search_site` が利用できます。FAQ、窓口、公式案内を検索し、画面にも同じ検索結果を表示します。結果には原典URLが含まれ、関連候補には `match: "related"` が付きます。公式リンク型の項目は原典へ遷移します。実装は空音の検索ツール登録と共通です。プレビュー版のChromeで試す場合は [ChromeのWebMCP案内](https://developer.chrome.com/docs/ai/webmcp) を参照してください。

## 窓口データ

総務省 Govbot の「国等の相談窓口はこちら」と、他の分野で同じ窓口形式（「対象業務等」欄）を採用しているレコードを窓口一覧・データページ（`/contact-data.html#contacts`）と `/data/contacts-current.json` に収録します。あわせて、デジタル庁・総務省 Govbot「自治体のチャットボットを探す」（`https://www.govbot.go.jp/scenarios/ja/other_chatbot_ja.json`）に掲載された全国の都道府県・市区町村チャットボット／LINE案内は、個別ページや一覧ページを作らずチャットの検索対象としてのみ収録し、自治体名で質問されたときに公式チャットボットのリンクを直接案内します（未掲載の自治体は各自治体の公式ホームページを確認してください）。チャット回答や窓口検索結果から取扱業務、受付時間、電話やWeb・チャットボットなどの公開された連絡先を確認できます。個別窓口は Govbot の窓口案内を出典とし、各機関の管轄・地域別の一覧は公式リンクで案内します。配布JSONには原文と構造化した窓口情報が入り、`directories` に機関別の一覧を収録します。

電話番号や窓口・相談・チャットボットに関する質問では、チャット回答内に関連する相談窓口や自治体のチャットボットを自動で表示します。対応するFAQに紐づく窓口（例：ねんきんダイヤル）や、`/api/search` の `mode: "contact-routing"`（[窓口検索ベンチマーク](contact-routing/README.md)）で一致した候補もそのまま表示します。

現在のFAQ配布データは `/data/faq-current.json` と対応するCSVです。従来の `/data/faq-YYYY-MM-DD.*` は Govbot の版別配布として扱います。移動した回答ページは元のIDのURLから窓口詳細に移動できます。

Govbotは総務省が配布するデータです。現行JSONとWebMCPの `sourcePublisher`、`sourceRole`、`sourceUrl` で回答本文の出典を示し、`sourceRole: "distribution"` はデータの配布元を表します。農水省の公式案内と照合したGovbotの有機JAS、種苗法、令和8年熊本地震のFAQには、制度の案内機関とURLを `agency`、`agencyUrl` で追加します。

Govbotの原本で「種苗法」に誤分類された質問は、公式案内と照合し、食品ロス削減、食品リサイクル、容器包装の識別表示の分野に掲載します。質問と回答は元のIDのページと整形済みデータに収録し、農林水産省・経済産業省の案内も掲載します。原本のExcelは配布元から取得できます。

## チャットUIとローカル推論（`/`）

トップページ（`/`）は、公式のデジタル庁デザインシステム（`@digital-go-jp/design-tokens` と HTML コンポーネント仕様）を適用したシンプルなチャット専用UIです。見出し・案内文・プレースホルダーは Govbot の表現に寄せつつ、煩雑な階層選択や設定ボタンを省いて即座に入力・検索できる構成としています。利用規約（`/terms.html`）もデジタル庁「国・地方共通相談チャットボット（Govbot）」利用規約（令和7年3月24日改定）に準拠した14条構成で整備しています。ヘッダーにはサイトタイトルと文字サイズ切替のみを配置し、分野別一覧・FAQデータ・オフライン保存設定（`/data.html`）や窓口一覧（`/contact-data.html#contacts`）、方針ページ（`/terms.html`・`/accessibility.html`・`/privacy.html`）への導線はフッターに集約しています。従来の `/chat.html` および `/chat` は `/` へリダイレクトされ、実験ページ `/labs/qa.html` は廃止しました。

入力欄は `Enter` 送信に対応し、右端に端末内音声入力のマイクアイコンボタン（対応ブラウザーのみ表示）を配置しています。発話が終了すると自動で送信され（個人情報ガードは送信前に実行されます）、音声入力から質問した回答はブラウザーの音声合成（`speechSynthesis`）で自動読み上げされます。チャットバーには「自動読み上げ」切替ボタン（`localStorage` 保存・既定オフ）、各回答には「読み上げ／停止」ボタン（URL や記号を整形して読み上げ）を備えます。入力文字がある時だけ送信アイコンボタンを表示します。

オンライン時は `/api/search`（セマンティック検索・窓口ルーティング）と端末内インデックス検索を自動併用し、オフライン時は端末内の保存データ／静的インデックスだけで動作します。

回答方式は端末内AI（Chrome Web Prompt API `LanguageModel`）の利用可否に応じて自動選択します。

- **要約モード（`LanguageModel` が利用可能）**: 検索結果の上位候補をもとに端末内で要点をまとめ、出典リンクと関連窓口を表示しつつ、ブラウザーの設定言語で逐次ストリーミング回答します。
- **厳格モード（`LanguageModel` が利用不可）**: 検索結果から質問に直接答える公式FAQ原文を引用カードとしてそのまま表示し、出典リンクと関連窓口を案内します。ブラウザー設定言語が日本語以外の場合、Chrome の `Translator` API が利用できれば端末内翻訳を併記します。

外国語で質問された場合も、サーバー側に LLM を追加せず、端末内の Web Prompt API（非対応・未準備時は Chrome `Translator` / `LanguageDetector` API）で日本語クエリへ変換してから既存の `/api/search` と端末内検索を再実行します。端末内AI・翻訳 API が使えない環境（iOS Safari や Firefox など）でも、`/api/search` 側で英語・韓国語・中国語などの外国語クエリを多言語埋め込み＋再ランキングで検索し、再ランキングしきい値を満たす公式FAQのみ返します。

信頼性・安全性のガードとして、要約モードの回答に含まれる金額・日数・期限・年齢・年号・電話番号・URL・メールアドレス・引用番号を参照出典と決定的に照合し、出典にない値が含まれる場合は自動的に公式FAQ原文の引用カードへフォールバックします。また、入力欄の送信前にマイナンバー・基礎年金番号・クレジットカード番号・携帯電話番号・個人メールアドレス（`.go.jp` / `.lg.jp` 以外）を端末内で検出し、サーバー送信や画面履歴への表示をブロックします。

推論プロバイダーは [`static/local-ai.mjs`](static/local-ai.mjs) に分離しており、将来の iOS（Apple Foundation Models）/ Android（ML Kit GenAI Prompt API）アプリ化に向けて `globalThis.__soraneLocalAi` ブリッジを最優先で差し替えられる設計です。

### 構造化ログと精度測定

- **サーバー構造化ログ（プライバシー保護）**: `/api/search`（[`worker.mjs`](worker.mjs) / [`aws/handler.mjs`](aws/handler.mjs)）は質問文やクライアント IP を含めず、検索経路（`retrieval` / `routing`）・件数と 0 件フラグ・フォールバック理由（`timeout` / `no-vectors` / `ai-error` 等）・レイテンシ内訳（`corpusMs` / `vectorsMs` / `embedMs` / `rerankMs`）・文字数（`queryLength`）のみを 1 行 JSON（`event: "api.search"`）で出力します。[`wrangler.jsonc`](wrangler.jsonc) では `observability.redact_query_string: true`・`invocation_logs: false` を設定しています。AWS Lambda では `FAQ_LOG_LEVEL=silent` で無効化できます。
- **ゼロPII フィードバックと KPI 集計**: チャット回答フッターの「解決した／解決しなかった／情報が古い・リンク切れ」から `/api/feedback`（[`worker.mjs`](worker.mjs) / [`aws/handler.mjs`](aws/handler.mjs)）へホワイトリスト項目のみ送信し、[`chat-eval/kpi.mjs`](chat-eval/kpi.mjs)（`npm run eval:kpi`）で集計と PII 混入監査を行います。詳細は [ゼロPII フィードバックと KPI 運用仕様](docs/feedback-and-kpi.md) を参照してください。
- **チャット統合パイプライン評価**: 本番共通の検索・窓口自動表示ロジック（[`static/chat-retrieval.mjs`](static/chat-retrieval.mjs)）を [`chat-eval/benchmark.mjs`](chat-eval/benchmark.mjs) で計測できます。詳細は [チャット統合パイプラインの精度評価](chat-eval/README.md) を参照してください。

```sh
npm run eval:chat -- .sorane/chat-eval/assets .sorane/chat-eval/report.json --mode hybrid-lexical --split holdout
```

## 定期更新

GitHub Actions の [Refresh government FAQ](.github/workflows/faq.yml) は既定ブランチで毎週月曜 06:23 JST に実行する設定です。手動実行では `publish` を選んだ場合に公開します。公開時は依存関係のインストールや収集の前に `node cloudflare-auth.mjs` が `CLOUDFLARE_ACCOUNT_ID` と `CLOUDFLARE_API_TOKEN` の書式・有効性・Workers AI / Worker 参照権限を確認し、不備があれば即座に停止します。収集、ビルド、ブラウザー検証、デプロイの dry run が成功した後、`node prepare-semantic.mjs` が公開データの埋め込みを作成します。埋め込みと対応するFAQ・窓口データは同じデプロイで公開します。公開前に、前回20件以上収録し、引き続き対象となる資料で収録件数が半数未満に落ちていないか、原典URLごとと掲載機関ごとに確認します。該当する場合は公開を保留し、原典の移転・掲載終了・取得失敗を確認します。前回の公開版は、新しい版の準備が完了するまで検索できます。公開ステップの `CLOUDFLARE_API_TOKEN` には、対象アカウントに絞った `Account > Workers AI: Read`（または `Edit`）と `Account > Workers Scripts: Edit`（カスタムドメインの更新を伴う場合は対象ゾーンの `Zone > Workers Routes: Edit`）の権限が必要です。シークレット単体の疎通確認は [Cloudflare auth diagnostics](.github/workflows/cloudflare-auth.yml) を手動実行するとデプロイせずに数秒で確認できます。公開後の確認では、今回の収集日時と、意味検索とオフライン検索の動作を照合します。

## AWS サーバーレス構成（ISMAP・国内リージョン向け）

Cloudflare Workers 向けの本番構成を変更せず、Amazon Bedrock・API Gateway (`REGIONAL`)・AWS Lambda (`arm64`)・AWS WAFv2 を用いて東京（`ap-northeast-1`）または大阪（`ap-northeast-3`）の国内リージョン完結でホスティングする構成を併設しています。詳しくは [AWS サーバーレス構成ガイド](aws/README.md)、およびモデル別しきい値調整の [質問検索のしきい値](question-relevance/README.md)・[窓口検索ベンチマーク](contact-routing/README.md) を参照してください。

## 国税庁FAQのSQLiteデータベース

[タックスアンサーコード一覧](https://www.nta.go.jp/taxes/shiraberu/taxanswer/code/index.htm)、[確定申告期のQ&A](https://www.nta.go.jp/taxes/shiraberu/shinkoku/qa/01.htm)、[質疑応答事例](https://www.nta.go.jp/law/shitsugi/01.htm)の全税目別一覧と新規掲載一覧、[インボイス制度Q&Aの目次](https://www.nta.go.jp/taxes/shiraberu/zeimokubetsu/shohi/keigenzeiritsu/qa_invoice_mokuji.htm)を起点に、現行の目次に載る本文を収集します。インボイス制度の一括版・別冊もPDF原本と抽出テキストを保存し、現行の一括版と目次の問番号を照合します。再利用条件は[国税庁の利用規約](https://www.nta.go.jp/chuijiko/copy.htm)を参照してください。

GitHub Actionsの [Refresh National Tax Agency FAQ database](.github/workflows/nta-faq.yml) は毎週木曜05:41 JSTに起動する設定で、手動実行にも対応します。完了した回の成果物 `nta-faq-sqlite` に `nta-faq.sqlite3` が入り、90日間取得できます。初回・再実行とも目次を読み直します。取得・抽出に失敗した回は、データベースの更新と成果物の公開を止めます。

Node.js 26とPopplerの `pdftotext` がある環境で、リポジトリ直下から実行します。

```sh
npm ci
node nta/crawl.ts .sorane/nta-faq.sqlite3
sqlite3 .sorane/nta-faq.sqlite3 \
  'SELECT collection, count(*) FROM nta_faq GROUP BY collection;'
```

- `nta_faq` に質問・回答、記事番号、原典・目次URL、資料に明記された対象年分・法令基準日、取得バイト列のSHA-256を格納します。
- `nta_faq_pdf` にインボイスQ&Aの原本PDFと、段組や表の空白を残して抽出したテキストを格納します。一括版や別冊には `document=1` を付け、目次の質問は `nta_faq.pdf_id` から参照できます。
- `nta_faq_snapshot` に収集時間、件数、利用規約URLを格納します。同じファイルを指定すると、この3テーブルをトランザクションで更新します。
