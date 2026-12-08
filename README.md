# くらしの行政FAQ

[faq.sorane.dev](https://faq.sorane.dev/) は、府省庁の公開FAQを空音で検索・閲覧できるように整形します。質問別ページ、分野別一覧、CSV・JSON・OKFC は同じ収集結果から生成します。検索はブラウザー内で実行し、検索語は URL のフラグメントに入ります。

## ビルドと確認

リポジトリ直下で実行します。Node.js 26 と Python 3 が必要です。

```sh
npm ci
npm ci --prefix faq
node faq/crawl.ts
node faq/build.ts --collection
npm run dev --prefix faq -- --port 4187
# 別のターミナルで実行します。
node faq/check.mjs http://localhost:4187 --multi-source
```

取得したデータは `faq/.sorane/collection.json`、ビルドしたサイトは `faq/dist/` に生成されます。後者だけを Cloudflare Workers Static Assets に配置します。収集せずに既存の Govbot 原本だけを使う場合は `node faq/build.ts /path/to/001102261.xlsx` を実行します。このモードでは従来の SHA-256 で原本を検証します。

## 取り込み範囲

[総務省の配布ページ](https://www.soumu.go.jp/main_sosiki/hyouka/soudan_n/kyotsucb_top.html#faq)から現行のGovbot原本と版の日付を取得します。デジタル庁の案内ページ、厚生労働省、個人情報保護委員会のFAQも取り込みます。文部科学省の教科書FAQは、[対応するe-Govデータセット](https://data.e-gov.go.jp/data/ja/dataset/mext_20140912_0825)から原典のURLを取得します。回答には公式ページと利用条件を付け、元のページに質問のアンカーがある場合はそこへリンクします。

「FAQデータ」の出典一覧には、本文を収録した公式ページの名称、掲載元、収録件数、利用条件を載せます。配布JSONの `sources` には同じ出典が入り、各回答の `sourceId` から参照できます。

## 定期更新

GitHub Actions の [Refresh government FAQ](../.github/workflows/faq.yml) は既定ブランチで毎週月曜 06:23 JST に実行する設定です。手動実行では `publish` を選んだ場合に公開します。収集、ビルド、ローカルのブラウザー検証、デプロイの dry run がすべて成功した回に公開します。取得に失敗した際は、公開済みのサイトから引き続き検索できます。公開ステップは `CLOUDFLARE_API_TOKEN` と `CLOUDFLARE_ACCOUNT_ID` を使います。トークンには `sorane-faq` を更新できる権限が必要です。公開直後の確認は、Cloudflareのキャッシュが切り替わるまで再試行し、公開ページと配布データの収集日時を今回のビルドと照合します。

## 国税庁FAQのSQLiteデータベース

[タックスアンサーコード一覧](https://www.nta.go.jp/taxes/shiraberu/taxanswer/code/index.htm)、[確定申告期のQ&A](https://www.nta.go.jp/taxes/shiraberu/shinkoku/qa/01.htm)、[質疑応答事例](https://www.nta.go.jp/law/shitsugi/01.htm)の全税目別一覧、[インボイス制度Q&Aの目次](https://www.nta.go.jp/taxes/shiraberu/zeimokubetsu/shohi/keigenzeiritsu/qa_invoice_mokuji.htm)を起点に、現行の目次に載る本文を収集します。インボイス制度の一括版・別冊もPDF原本と抽出テキストを保存します。再利用条件は[国税庁の利用規約](https://www.nta.go.jp/chuijiko/copy.htm)を参照してください。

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
- `nta_faq_snapshot` に収集時間、件数、利用規約URLを格納します。同じファイルを指定すると、この3テーブルをトランザクションで更新します。既存件数が大幅に減った場合は確認のため更新を止めます。
