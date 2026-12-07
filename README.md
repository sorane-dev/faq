# くらしの行政FAQ

[faq.sorane.dev](https://faq.sorane.dev/) は、総務省の公開 FAQ を空音で検索・閲覧できる形に整えた試作です。質問の個別ページ、分野別一覧、CSV・JSON・OKFC を同じスナップショットから生成します。検索はブラウザーで実行し、検索語は URL のフラグメントに入ります。

リポジトリ直下から実行します。Python 3 とルートの npm 依存が必要です。

```sh
npm ci
node faq/build.ts
npm exec -- wrangler dev --config faq/wrangler.jsonc
# 別のターミナルで実行します。
node faq/check.mjs http://localhost:8787
```

`node faq/build.ts /path/to/001102261.xlsx` で原本のローカルコピーを指定できます。ダウンロード版とローカル版は `import-govbot.py` の SHA-256 で同じ版に固定します。更新する場合は、[総務省の配布ページ](https://www.soumu.go.jp/main_sosiki/hyouka/soudan_n/kyotsucb_top.html#faq)で日付と原本を確認し、URL・日付・SHA-256 を一緒に更新します。

Cloudflare Workers Static Assets へ公開するには、ビルドと確認を済ませてから `npm exec -- wrangler deploy --config faq/wrangler.jsonc` を実行します。公開物は `faq/dist/` に生成されます。
