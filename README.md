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

[総務省の配布ページ](https://www.soumu.go.jp/main_sosiki/hyouka/soudan_n/kyotsucb_top.html#faq)から現行のGovbot原本と版の日付を取得します。デジタル庁の案内ページからFAQを探し、厚生労働省・個人情報保護委員会のFAQと、[e-Govデータポータル](https://data.e-gov.go.jp/data/ja/api_guide)に登録された文部科学省のFAQも取り込みます。対象ページと利用条件は `crawl.ts` に記載しています。回答には公式ページと利用条件を付け、元のページに質問のアンカーがある場合はそこへリンクします。

`/sources/index.html` では e-Gov の全公開データセットを掲載元別に表示し、各データセットの e-Gov ページと `go.jp` の配布・掲載URLをたどれます。カタログのメタデータにFAQを示す文言がある資料は `/sources/faq.html` に表示します。PDF、旧式の表計算ファイル、抽出器を用意していないサイトなどは、公式リンクから閲覧できます。

## 定期更新

GitHub Actions の [Refresh government FAQ](../.github/workflows/faq.yml) は既定ブランチで毎週月曜 06:23 JST に実行する設定です。手動実行では `publish` を選んだ場合に公開します。収集、ビルド、ローカルのブラウザー検証、デプロイの dry run がすべて成功した回に公開します。取得に失敗した際は、公開済みのサイトから引き続き検索できます。公開ステップは `CLOUDFLARE_API_TOKEN` と `CLOUDFLARE_ACCOUNT_ID` を使います。トークンには `sorane-faq` を更新できる権限が必要です。公開直後の確認は、Cloudflareのキャッシュが切り替わるまで再試行し、公開ページと配布データの収集日時を今回のビルドと照合します。
