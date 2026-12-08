# くらしの行政FAQ

[faq.sorane.dev](https://faq.sorane.dev/) は、府省庁の公開FAQを空音で検索・閲覧できるように整形します。質問別ページ、分野別一覧、窓口ディレクトリ、CSV・JSON・OKFC は同じ収集結果から生成します。FAQと窓口は同じ検索欄から探せます。検索はブラウザー内で実行し、検索語は URL のフラグメントに入ります。

ID・質問の完全一致を優先します。一致する結果が少ないときは、日本語の単語と行政用語の言い換えから候補を補います。追加の候補には「関連候補」と表示します。単語検索の索引は定期更新時に配布データと一緒に作成し、ブラウザーは必要になった時点で取得します。

## ビルドと確認

リポジトリ直下で実行します。Node.js 26、Python 3 と lxml が必要です。

```sh
npm ci
npm ci --prefix faq
python3 -m pip install lxml==6.1.1
node faq/crawl.ts
node faq/build.ts --collection
npm run dev --prefix faq -- --port 4187
# 別のターミナルで実行します。
node faq/check.mjs http://localhost:4187 --multi-source --expanded --webmcp
```

取得したデータは `faq/.sorane/collection.json`、ビルドしたサイトは `faq/dist/` に生成されます。後者だけを Cloudflare Workers Static Assets に配置します。収集せずに既存の Govbot 原本だけを使う場合は `node faq/build.ts /path/to/001102261.xlsx` を実行します。このモードでは従来の SHA-256 で原本を検証します。

## 取り込み範囲

[総務省の配布ページ](https://www.soumu.go.jp/main_sosiki/hyouka/soudan_n/kyotsucb_top.html#faq)から現行のGovbot原本と版の日付を取得します。デジタル庁の案内ページ、厚生労働省、個人情報保護委員会のFAQも取り込みます。文部科学省の教科書FAQは、[対応するe-Govデータセット](https://data.e-gov.go.jp/data/ja/dataset/mext_20140912_0825)から原典のURLを取得します。回答には公式ページと利用条件を付け、元のページに質問のアンカーがある場合はそこへリンクします。

「FAQデータ」の出典一覧には、本文を収録した公式ページの名称、掲載元、収録件数、利用条件を載せます。配布JSONの `sources` には同じ出典が入り、各回答の `sourceId` から参照できます。

府省庁・独立行政法人・裁判所や個別の行政サービスの収集候補は `candidate-sources.jsonl` に管理します。各回、HTMLのFAQ本文と確認待ちのページを取得し、年金・マイナポータル・e-Taxの目次から新しい個別ページも探索します。本文の整形・公開に使う利用条件は `candidates.ts` のURL範囲に対応しています。範囲外の候補や解説記事、PDFには原典へのリンクを掲載します。全候補URLと本文の収録状況は [収集対象一覧（JSON）](https://faq.sorane.dev/data/faq-sources-current.json) から取得できます。

## ブラウザーのAIアシスタント

WebMCPを有効にしたブラウザーでは、トップページを開くと `search_site` が利用できます。FAQ、窓口、公式案内を検索し、画面にも同じ検索結果を表示します。結果には原典URLが含まれ、関連候補には `match: "related"` が付きます。公式リンク型の項目は原典へ遷移します。実装は空音の検索ツール登録と共通です。プレビュー版のChromeで試す場合は [ChromeのWebMCP案内](https://developer.chrome.com/docs/ai/webmcp) を参照してください。

## 窓口データ

総務省 Govbot の「国等の相談窓口はこちら」と、他の分野で同じ窓口形式（「対象業務等」欄）を採用しているレコードをトップページの窓口一覧（`/#contacts`）と `/data/contacts-current.json` に収録します。JSONには原典のID、表示名、取扱業務、担当、受付時間、電話・Web・チャットの連絡手段と原文を収録します。個別窓口は Govbot の窓口案内を出典とし、各機関の管轄・地域別の一覧は公式リンクで案内します。配布JSONでは `directories` に窓口一覧の出典を収録します。

現在のFAQ配布データは `/data/faq-current.json` と対応するCSVです。従来の `/data/faq-YYYY-MM-DD.*` は Govbot の版別配布として扱います。移動した回答ページは元のIDのURLから窓口詳細に移動できます。

Govbotは総務省が配布するデータです。現行JSONとWebMCPの `sourcePublisher`、`sourceRole`、`sourceUrl` で回答本文の出典を示し、`sourceRole: "distribution"` はデータの配布元を表します。農水省の公式案内と照合したGovbotの有機JAS、種苗法、令和8年熊本地震のFAQには、制度の案内機関とURLを `agency`、`agencyUrl` で追加します。

Govbotの原本で「種苗法」に誤分類された質問は、公式案内と照合し、食品ロス削減、食品リサイクル、容器包装の識別表示の分野に掲載します。質問と回答は元のIDのページと整形済みデータに収録し、農林水産省・経済産業省の案内も掲載します。原本のExcelは配布元から取得できます。

## ChromeのAIでFAQを探す実験

[`/labs/qa.html`](https://faq.sorane.dev/labs/qa.html) は「FAQデータ」の下部から開けます。既存の静的検索インデックスから関連FAQを最大4件取得し、質問中の用語と対応する候補をChromeの [Prompt API](https://developer.chrome.com/docs/ai/prompt-api) に渡します。モデルは質問に直接答えるFAQを最大1件選びます。回答欄には選ばれたFAQの掲載本文とリンクを表示します。質問や回答の送信・保存は行いません。日本語のモデルを利用できないブラウザーでは関連FAQを表示します。

`node faq/eval-qa.mjs http://localhost:4187` で、例題14件について通常検索と実験ページの上位4件を比較できます。AIが選んだFAQも記録する場合は、モデルの準備が済んだ検証用ChromeのCDP URLを `FAQ_CHROME_CDP` に指定します。

## 定期更新

GitHub Actions の [Refresh government FAQ](../.github/workflows/faq.yml) は既定ブランチで毎週月曜 06:23 JST に実行する設定です。手動実行では `publish` を選んだ場合に公開します。収集、ビルド、ローカルのブラウザー検証、デプロイの dry run がすべて成功した回に公開します。既存の必須収集元や拡張後のFAQ全体を確認できなかった回は、前回公開したサイトを提供します。個別候補の取得結果も出典一覧に記録します。公開ステップは `CLOUDFLARE_API_TOKEN` と `CLOUDFLARE_ACCOUNT_ID` を使います。トークンには `sorane-faq` を更新できる権限が必要です。公開直後の確認は、Cloudflareのキャッシュが切り替わるまで再試行し、公開ページと配布データの収集日時を今回のビルドと照合します。

## 国税庁FAQのSQLiteデータベース

[タックスアンサーコード一覧](https://www.nta.go.jp/taxes/shiraberu/taxanswer/code/index.htm)、[確定申告期のQ&A](https://www.nta.go.jp/taxes/shiraberu/shinkoku/qa/01.htm)、[質疑応答事例](https://www.nta.go.jp/law/shitsugi/01.htm)の全税目別一覧と新規掲載一覧、[インボイス制度Q&Aの目次](https://www.nta.go.jp/taxes/shiraberu/zeimokubetsu/shohi/keigenzeiritsu/qa_invoice_mokuji.htm)を起点に、現行の目次に載る本文を収集します。インボイス制度の一括版・別冊もPDF原本と抽出テキストを保存し、現行の一括版と目次の問番号を照合します。再利用条件は[国税庁の利用規約](https://www.nta.go.jp/chuijiko/copy.htm)を参照してください。

GitHub Actionsの [Refresh National Tax Agency FAQ database](../.github/workflows/nta-faq.yml) は毎週木曜05:41 JSTに起動する設定で、手動実行にも対応します。完了した回の成果物 `nta-faq-sqlite` に `nta-faq.sqlite3` が入り、90日間取得できます。初回・再実行とも目次を読み直します。取得・抽出に失敗した回は、データベースの更新と成果物の公開を止めます。

Node.js 26とPopplerの `pdftotext` がある環境で、リポジトリ直下から実行します。

```sh
npm ci --prefix faq
node faq/nta/crawl.ts faq/.sorane/nta-faq.sqlite3
sqlite3 faq/.sorane/nta-faq.sqlite3 \
  'SELECT collection, count(*) FROM nta_faq GROUP BY collection;'
```

- `nta_faq` に質問・回答、記事番号、原典・目次URL、資料に明記された対象年分・法令基準日、取得バイト列のSHA-256を格納します。
- `nta_faq_pdf` にインボイスQ&Aの原本PDFと、段組や表の空白を残して抽出したテキストを格納します。一括版や別冊には `document=1` を付け、目次の質問は `nta_faq.pdf_id` から参照できます。
- `nta_faq_snapshot` に収集時間、件数、利用規約URLを格納します。同じファイルを指定すると、この3テーブルをトランザクションで更新します。
