# 自治体オーバーレイパック仕様（Knowledge Pack v1 Overlay）

`sorane-dev/faq` の **Composable Knowledge Pack v1** は、全国共通のベースパック（`govbot-ja`・府省庁FAQ）の上に、自治体独自のFAQ・窓口・申請先上書きを静的ファイルだけで重ねて利用するための仕様です。

> 本番ビルド（`build.ts` の既定動作）にはサンプル自治体パックは含まれません。`examples/municipality-overlay-sample.json` は仕様確認・テスト用の架空データ（`lgCode: "999997"`）です。

## 1. 互換性とマニフェスト構造

既存の `schemaVersion: 1` を維持し、オーバーレイパックでは以下の任意フィールドを追加します。

| フィールド | 必須 | 説明 |
| :--- | :--- | :--- |
| `schemaVersion` | 必須 | `1` 固定 |
| `packId` | 必須 | 既定は `lg-<6桁コード>`（`^[a-z0-9][a-z0-9-]{1,47}$`） |
| `kind` | 必須 | `"overlay"`（ベースパックは省略または `"base"`） |
| `extends` | 必須 | 重ね先のベースパックID（既定 `"govbot-ja"`） |
| `municipality.lgCode` | 必須 | 全国地方公共団体コード 6桁（JIS X 0402 検査数字検証済み） |
| `municipality.name` | 必須 | 自治体名（例：`架空モデル市`） |
| `municipality.prefecture` | 必須 | 都道府県名（例：`テスト県`） |
| `municipality.postalPrefixes` | 任意 | 郵便番号前方一致リスト（3〜7桁数字配列） |
| `municipality.portalUrl` | 任意 | 自治体公式サイトURL（`http:` / `https:` のみ） |
| `files.records` / `files.index` | 必須 | 相対パス・バイト数（`bytes`）・SHA-256（`sha256`） |

### 全国地方公共団体コード（JIS X 0402）の検査数字

6桁コード `d0 d1 d2 d3 d4 d5` はモジュラス11で検証します。

- `sum = d0*6 + d1*5 + d2*4 + d3*3 + d4*2`
- `rem = sum % 11`
- `expected = rem === 0 ? 1 : rem === 1 ? 0 : 11 - rem`
- `d5 === expected`

例: `131041`（新宿区）、`141003`（横浜市）、`271004`（大阪市）、`999997`（架空サンプル）。

## 2. 上書き（`overrides` / `overrideMode`）ルール

各 `PackRecord` に `overrides`（ベースパックのFAQ ID）を指定すると、クライアント側（[`static/pack-overlay.mjs`](../static/pack-overlay.mjs)）で以下のように合成されます。

- **`overrideMode: "supplement"`（既定）**
  - 国の共通回答を残したまま、自治体固有の案内を先頭に連結して表示します。
  - 例: `【架空モデル市の案内】\n...\n\n【国の共通案内】\n...`
  - `relatedContactId` が自治体側に指定されていれば、国の窓口より優先して紐づけます。
- **`overrideMode: "replace"`**
  - ベースFAQの回答を自治体回答で置き換えます（`id` とベースURLは維持し、自治体ページURLを `localUrl` に保持）。
- **`overrides` 未指定（新規追加）**
  - 自治体独自制度・窓口としてベースレコードより先頭に配置され、同順位の検索結果で優先されます。

重複排除（`dedupeRecords`）でも `scope === "municipality"` のレコードが常に優先されるため、オンライン検索（`/api/search`）と併用しても自治体の上書きが国の回答に上書きされることはありません。

## 3. セキュリティと整合性検証

- `loadOverlayPack` はデフォルトで同一オリジンの `/packs/.../manifest.json` のみ許可し、`..` パストラバーサル・認証情報付きURL・非HTTPスキームを拒否します（将来のクロスオリジン埋め込み向けに `allowedOrigins` オプションを用意）。
- `records` JSON は Web Crypto（`crypto.subtle.digest("SHA-256")`）でバイト長と SHA-256 を検証し、1バイトでも不一致があれば読み込みを中止します。
- すべてのURL（`source.url` / `licenseUrl` / `pageUrl` / `portalUrl` / `links` / `channels`）は `safeHttpUrl` でサニタイズされます。

## 4. ビルド方法（CLI）

```sh
node --import tsx build-overlay-pack.ts examples/municipality-overlay-sample.json --out /tmp/overlay-out
```

出力先には `packs/<packId>/manifest.json`・`records-<hash>.json`・`index-<hash>.json`・`packs/registry.json` が生成されます。

## 5. ブラウザでの確認

ローカル開発や検証ビルドで `build.ts --collection ... --overlay-dir examples` のように出力したうえで、以下のURLフラグメントでオーバーレイを有効化できます。

```
/#overlay=/packs/lg-999997/manifest.json
```

また、フォーム属性 `data-overlay-pack="/packs/<packId>/manifest.json"` でも同じローダーが動作するため、外部サイト向け埋め込みウィジェットでも共通仕様として再利用できます。

## 6. CSV からの生成（`csv-overlay.ts`）と自治体選択UI

表計算ソフトの CSV（テンプレート: `examples/municipality-overlay-sample.csv`）から直接オーバーレイパックを生成できます。

```sh
npm run overlay:csv -- examples/municipality-overlay-sample.csv \
  --lg-code 999997 \
  --name 架空モデル市 \
  --prefecture テスト県 \
  --postal 99900,99901 \
  --portal https://example.lg.jp/ \
  --out-json .sorane/overlay/lg-999997.json \
  --build-out dist
```

`/packs/registry.json` に `kind: "overlay"` のパックが登録されている場合のみ、チャット画面上部に郵便番号・自治体名で切り替える UI（`#chat-overlay-picker`）が表示されます。既定の本番ビルド（自治体パック未登録）では非表示のままです。
