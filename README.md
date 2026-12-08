# くらしの行政FAQ

[faq.sorane.dev](https://faq.sorane.dev/) は、府省庁の公開FAQを空音で検索・閲覧できるように整形します。質問別ページ、分野別一覧、窓口ディレクトリ、CSV・JSON・OKFC は同じ収集結果から生成します。FAQと窓口は同じ検索欄から探せます。検索はブラウザー内で実行し、検索語は URL のフラグメントに入ります。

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

## 窓口データ

総務省 Govbot の「国等の相談窓口はこちら」と、他の分野で同じ窓口形式（「対象業務等」欄）を採用しているレコードをトップページの窓口一覧（`/#contacts`）と `/data/contacts-current.json` に収録します。JSONには原典のID、表示名、取扱業務、担当、受付時間、電話・Web・チャットの連絡手段と原文を収録します。対象範囲は Govbot の窓口案内に基づき、地域別の窓口一覧は公式リンクから閲覧できます。

現在のFAQ配布データは `/data/faq-current.json` と対応するCSVです。従来の `/data/faq-YYYY-MM-DD.*` は Govbot の版別配布として扱います。移動した回答ページは元のIDのURLから窓口詳細に移動できます。

## 定期更新

GitHub Actions の [Refresh government FAQ](../.github/workflows/faq.yml) は既定ブランチで毎週月曜 06:23 JST に実行する設定です。手動実行では `publish` を選んだ場合に公開します。収集、ビルド、ローカルのブラウザー検証、デプロイの dry run がすべて成功した回に公開します。取得に失敗した際は、公開済みのサイトから引き続き検索できます。公開ステップは `CLOUDFLARE_API_TOKEN` と `CLOUDFLARE_ACCOUNT_ID` を使います。トークンには `sorane-faq` を更新できる権限が必要です。公開直後の確認は、Cloudflareのキャッシュが切り替わるまで再試行し、公開ページと配布データの収集日時を今回のビルドと照合します。
