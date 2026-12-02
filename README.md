# MIST (StreamLens) — マルチサイト・プロキシ＆メディアビューア

動画サイトの HLS / MP4 ストリーミング抽出・再生・保存、漫画・画像サイトのサーバー経由 Base64 プロキシ閲覧およびマルチ形式エクスポート、官能小説リーダー、さらにユーザー間メディア共有ボード「おかず共有」を統合したフルスタック Web アプリケーションです。

**Node.js / Express（Render / Vercel / ローカル）**、**Google Apps Script（GAS Web アプリ）**、および **Cloudflare Workers（無料 CDN / NukiBooks エッジプロキシ）** のマルチランタイム構成に対応しています。

> **重要（年齢制限および利用規約）**: 本ソフトウェアおよびこれを用いて公開されるサービスは **18歳以上（居住地域の成人年齢以上）** の方を対象としています。利用およびセルフホスト運用の前に、末尾の [利用規約（利用条約）](#利用規約利用条約) を必ずご確認ください。

---

## 目次

- [主な機能](#主な機能)
- [アクセスフローと認証ゲート](#アクセスフローと認証ゲート)
- [対応サイト・機能一覧（全16外部サイト＋共有機能）](#対応サイト機能一覧全16外部サイト共有機能)
- [システム構成・アーキテクチャ](#システム構成アーキテクチャ)
- [ディレクトリ構成（中身）](#ディレクトリ構成中身)
- [環境変数・スクリプトプロパティ](#環境変数スクリプトプロパティ)
- [主要 API エンドポイント概要](#主要-api-エンドポイント概要)
- [デプロイ手順](#デプロイ手順)
  - [1. Render へのデプロイ（推奨）](#1-render-へのデプロイ推奨)
  - [2. Cloudflare 無料 CDN / Workers 連携構成](#2-cloudflare-無料-cdn--workers-連携構成)
  - [3. Google Apps Script (GAS) へのデプロイ](#3-google-apps-script-gas-へのデプロイ)
  - [4. Vercel へのデプロイ](#4-vercel-へのデプロイ)
- [ローカル開発・ビルドコマンド](#ローカル開発ビルドコマンド)
- [トラブルシューティング（Cloudflare 保護サイト対策など）](#トラブルシューティングcloudflare-保護サイト対策など)
- [利用規約（利用条約）](#利用規約利用条約)

---

## 主な機能

- **動画ストリーミング抽出＆内蔵 HLS/MP4 プレイヤー**
  - 対象サイトから HLS (`.m3u8`) / MP4 ストリームをサーバー側で抽出し、内蔵プレイヤー（`hls.js`）で再生できます。
  - クライアント側の **TS → MP4 トランスマックス**（`mux.js`）および **Service Worker ストリーミング保存**（`public/sw-download.js`）に対応し、大容量動画でもメモリ消費を抑えて保存できます。
  - Node.js 環境ではサーバー側バックグラウンドのダウンロードジョブキュー（`/api/download-jobs`）も利用可能です。
- **漫画・画像ギャラリー閲覧＆マルチ形式エクスポート**
  - 画像 URL やサムネイルをサーバーまたは Cloudflare Workers 経由で取得し、クライアントから外部サイトへ直接リクエストせずに閲覧できます。
  - GAS 環境や保護サイト向けには **Base64 Data URL 変換＋マイクロバッチ取得**、Render 環境では `cdn=1` モードによる静的拡張子付きキャッシュ配信を自動選択します。
  - 閲覧中の漫画・ギャラリーは **CBZ / ZIP / PDF / EPUB / 単一 HTML / 画像一括** の6形式でエクスポートでき、画像フォーマット（原寸 / JPEG / PNG / WebP）の変換にも対応します。
- **小説リーダー＆マルチ形式保存**
  - 本文と記事内挿絵（Base64 埋め込み対応）を整形表示し、**TXT / HTML / EPUB / Markdown** 形式でダウンロードできます。
- **おかず共有（ユーザー投稿・メディア共有ボード）**
  - 画像・漫画・文章・動画（1ファイル最大 50 MiB、1投稿最大 40 ファイル、512 KiB チャンク分割アップロード対応）をタイトル付きで投稿・共有できます。
  - カテゴリ別カウント、ソート（新着・古い順・コメント数順）、キーワード検索、コメント機能を備え、投稿および添付ファイルは **365 日間（1年間）** の保持期限で管理されます。
- **3段階ゲート＆セキュリティ設計**
  - 初回アクセス時は学習ポータル風認証ゲート（`StudyPortal`）が表示され、パスワード認証（PBKDF2 照合・HMAC-SHA256 署名付きトークン）通過後に **18歳以上年齢確認ゲート（`AgeGate`）** と **利用規約同意ゲート（`TermsGate`）** を経てポータルへ進みます。
  - 認証トークンおよび接続設定（Cookie・User-Agent・FlareSolverr URL）はクライアント側 React メモリ上のみで保持し、`localStorage` へ認証情報を保存しません。
  - 外部 URL 取得処理にはプライベート IP（IPv4/IPv6 ループバック、ULA、リンクローカル、クラウドメタデータ IP 等）およびローカルホストを遮断する **SSRF 防御バリデーション** を実装しています。
- **GAS 完全互換シングルファイルビルド**
  - `npm run build:gas` により、ES2017・ASCII 安全化済みのサーバーバンドル `gas/Code.gs` と単一 HTML フロントエンド `gas/Index.html` を自動生成し、Node.js 版と同等の操作性を GAS Web アプリ上で実現します。

---

## アクセスフローと認証ゲート

```text
[1. 学習ポータル画面 (StudyPortal)]
        │  PBKDF2 パスワード認証 + HMAC-SHA256 トークン発行
        ▼
[2. 年齢確認ゲート (AgeGate)]
        │  18歳以上（居住地域の成人年齢以上）の確認
        ▼
[3. 利用規約同意ゲート (TermsGate)]
        │  利用規約（全6条・確認チェックボックス）への同意
        ▼
[4. MIST ポータル (PortalView)]
        └─ 動画 (8) / 漫画 (4) / 画像 (2) / 小説 (2) / おかず共有 (1) / ダウンロード・接続設定
```

> 年齢確認および利用規約の同意状態はブラウザの `sessionStorage` にセッション単位で記録され、認証トークンはメモリ上にのみ保持されます。

---

## 対応サイト・機能一覧（全16外部サイト＋共有機能）

| カテゴリ | 機能 / サイト名 | 対象ドメイン / 概要 | 主な対応機能 |
| --- | --- | --- | --- |
| **VIDEO** | **MissAV** | `missav.ws` | ジャンル・検索・HLS/HTML5 抽出・MP4 保存 |
| **VIDEO** | **XVideos** | `xvideos.com` | 新着・検索・HLS/MP4 抽出・保存 |
| **VIDEO** | **Jable.tv** | `jable.tv` | 最新作品・検索・HLS 抽出・MP4 保存 |
| **VIDEO** | **XSZ-AV** | `jp.xsz-av.com` | 一覧・検索・ストリーム再生・MP4 保存 |
| **VIDEO** | **Twrank** | `twrank.net` | Twitter 動画保存ランキング（日間・週間・月間・新着） |
| **VIDEO** | **Stripchat** | `stripchat.app` | ライブ配信一覧・カテゴリー・検索・HLS/HTML5 視聴 |
| **VIDEO** | **Pornhub** | `jp.pornhub.com` | 動画一覧・検索・HLS 抽出・保存 |
| **VIDEO** | **njavtv** | `njavtv.com` | ジャンル・検索・HLS 抽出・MP4 ダウンロードキュー |
| **MANGA** | **momon-ga** | `momon-ga.com` | 漫画・同人誌（作家別・人気・検索・Base64 / CDN 閲覧） |
| **MANGA** | **Hitomi.la** | `hitomi.la` | 日本語同人誌・漫画・CG（新着・人気・検索・一括保存） |
| **MANGA** | **NukiBooks** | `nukibooks.com` | 漫画・同人誌・CG（ランキング・人気・検索・Worker 連携） |
| **MANGA** | **MangaRaw** | `mangaraw.co.uk` | 漫画（最新更新・ランキング・ジャンル・検索・全ページ閲覧） |
| **IMAGE** | **ぱしゃりずむ** | `pashalism.com` | まとめ記事・カテゴリー・検索・Base64 / CDN 閲覧 |
| **IMAGE** | **エロプル** | `eropuru.com` | 特集・ジャンル・作品ギャラリー高画質表示 |
| **NOVEL** | **エチケン** | `h-ken.net/txt` | 小説ランキング・検索・挿絵 Base64 対応・TXT/HTML/EPUB/MD 保存 |
| **NOVEL** | **みんなのエッチ体験** | `min-h.com` | 体験談検索・閲覧・挿絵 Base64 埋込付き保存 |
| **SHARE** | **おかず共有** | 内蔵共有ボード | 画像・漫画・文章・動画の投稿（365日保持）・コメント・検索 |

---

## システム構成・アーキテクチャ

1. **Node.js / Express 構成（Render / ローカル）**
   - `server.ts` が開発時は Vite Middleware、本番時は `dist/` の静的配信と `/api/*` を同一ポート（既定 `3000`）で提供します。
   - `cdn=1` モードが有効になり、重い画像・動画セグメントを `/api/cdn/*` 経由でキャッシュヘッダ付き配信できます。
   - Cloudflare 保護サイト等で Node `fetch` が弾かれる場合、任意の `http_bridge.py` または外部 `FLARESOLVERR_URL` を介して取得を試行します。
2. **Cloudflare Workers エッジ構成（`cloudflare/cdn-worker.js`）**
   - `/api/cdn/*`・`/api/image-proxy`・`/api/download-jobs/*`・`/assets/*` をエッジキャッシュするリバースプロキシとして動作します（`.m3u8` は `no-store` で自動バイパス）。
   - `/api/cf/nukibooks/*` は `RENDER_ORIGIN` 未設定でも単体 Worker として稼働し、NukiBooks の一覧・作品詳細・各ページ画像の Base64 変換をエッジで完結させます。
3. **Google Apps Script (GAS) 構成（`src/gas/` → `gas/`）**
   - `gasTransport.ts` が実行環境を自動判定し、`google.script.run` 経由で `gas_server.ts` のハンドラを呼び出します。
   - `UrlFetchApp.fetchAll` による並列取得と `CacheService` のチャンク分割キャッシュにより GAS 上でも安定動作するよう設計されています。

---

## ディレクトリ構成（中身）

```text
.
├── server.ts                        # Node.js / Express 本番・開発エントリーポイント (PORT=3000)
├── api/
│   └── index.ts                     # Vercel Serverless Functions エントリーポイント
├── public/
│   └── sw-download.js               # 動画ストリーミング保存用 Service Worker
├── src/
│   ├── App.tsx                      # フロントエンド全体状態管理・ルートコンポーネント
│   ├── types.ts                     # サイト・動画・漫画・小説・共有・ダウンロードの型定義
│   ├── components/                  # UI コンポーネント群
│   │   ├── StudyPortal.tsx          #   学習ポータル風認証ゲート画面
│   │   ├── AgeGate.tsx              #   18+ 年齢確認ゲート
│   │   ├── TermsGate.tsx            #   利用規約同意ゲート（全6条）
│   │   ├── PortalView.tsx           #   ポータル画面（16外部サイト＋おかず共有）
│   │   ├── SiteBrowserView.tsx      #   一覧・検索・ジャンルブラウザ
│   │   ├── HlsPlayer.tsx            #   HLS / MP4 プレイヤー
│   │   ├── MangaReader.tsx          #   漫画・画像リーダー＆形式変換エクスポート
│   │   ├── NovelReader.tsx          #   小説リーダー＆TXT/HTML/EPUB/MD保存
│   │   ├── OkazuShareView.tsx       #   おかず共有投稿・コメント・検索ビュー
│   │   ├── DownloadsView.tsx        #   ダウンロードキュー・履歴管理
│   │   └── CloudflareNotice.tsx     #   Cloudflare 接続状況・案内パネル
│   ├── hooks/
│   │   └── useDownloadManager.ts    # HLS セグメント結合・ダウンロードキュー制御
│   ├── utils/
│   │   ├── apiBase.ts               # API / CDN / NukiBooks Worker ベース URL 解決
│   │   ├── gasTransport.ts          # Node.js fetch / GAS RPC 自動切替＋画像マイクロバッチ
│   │   ├── mangaExporter.ts         # CBZ / ZIP / PDF / EPUB / HTML / 画像一括生成
│   │   ├── mp4Downloader.ts         # クライアント側 MP4 ダウンロード補助
│   │   ├── swStreamDownloader.ts    # Service Worker 経由ストリーミング保存
│   │   ├── tsMp4Transmuxer.ts       # mux.js による MPEG-TS → MP4 変換
│   │   └── tsSync.ts                # TS パケット同期補助
│   ├── server/                      # Node.js バックエンドモジュール群
│   │   ├── app.ts                   # Express API ルーター（認証・各サイト・CDN・共有・DL）
│   │   ├── fetcher.ts               # HTTP クライアント・FlareSolverr 連携・Base64 変換
│   │   ├── extractor.ts             # 共通 HTML / HLS 抽出パーサー
│   │   ├── site_parsers.ts          # 各サイト向け HTML / XML パーサー
│   │   ├── missav_resolver.ts       # MissAV / Recombee / 123av / javgg リゾルバ
│   │   ├── hitomi_resolver.ts       # Hitomi.la データ・画像 URL 解決
│   │   ├── mangaraw_resolver.ts     # MangaRaw API / ページ解決
│   │   ├── stripchat_resolver.ts    # Stripchat ライブ配信・ストリーム解決
│   │   ├── hls_downloader.ts        # HLS セグメント解析・結合ストリーミング
│   │   ├── download_jobs.ts         # サーバー側ダウンロードジョブ管理
│   │   ├── okazu_store.ts           # おかず共有ローカルファイル・チャンク永続化ストア
│   │   ├── okazu_shared.ts          # おかず共有バリデーション・制限定数（50MiB / 365日）
│   │   ├── cache.ts                 # メモリ LRU キャッシュ
│   │   ├── security.ts              # SSRF 防止 URL / プライベート IP バリデーション
│   │   └── http_bridge.py           # Python HTTP ブリッジ（任意利用）
│   └── gas/                         # Google Apps Script 向けバックエンド実装
│       ├── index.ts                 # GAS 公開関数エントリーポイント
│       ├── gas_server.ts            # GAS 版サーバーハンドラ（google.script.run 対応）
│       ├── gas_fetcher.ts           # UrlFetchApp / fetchAll 並列取得・キャッシュ・リトライ
│       ├── gas_cache.ts             # CacheService チャンク分割ラッパー
│       ├── gas_security.ts          # GAS 用 SSRF バリデーション
│       ├── okazu_gas_store.ts       # GAS 環境用おかず共有ストア
│       └── polyfills.ts             # Node API / Fetch / Crypto / URL ポリフィル (ES2017互換)
├── gas/                             # ビルド済み GAS 配布物（そのまま GAS エディタへ貼付可能）
│   ├── Code.gs                      # GAS サーバーコード (ES2017・ASCII安全化済み)
│   ├── Index.html                   # 単一 HTML 化されたフロントエンド (Vite single-file)
│   └── appsscript.json              # GAS マニフェスト (V8 / Asia/Tokyo)
├── gas-sim/                         # ローカル GAS シミュレータ（server.ts / runtime.ts）
├── scripts/
│   ├── build-gas.ts                 # gas/Code.gs と gas/Index.html の生成・AST/Unicode検証
│   └── test-gas.ts                  # GAS ビルド結果の自動テストスイート
├── cloudflare/                      # Cloudflare Workers CDN リバースプロキシ
│   ├── cdn-worker.js                # 画像・動画セグメントキャッシュ + NukiBooks 単体API Worker
│   └── wrangler.toml                # Wrangler デプロイ設定
├── render.yaml                      # Render Blueprint デプロイ設定
├── vercel.json                      # Vercel ルーティング・Functions 設定
├── package.json
└── .env.example
```

---

## 環境変数・スクリプトプロパティ

Node.js 版（Render / Vercel / ローカル）は **環境変数**、GAS 版は GAS エディタの **スクリプト プロパティ** に設定します。

| キー名 | 必須 | 説明 |
| --- | --- | --- |
| `SESSION_SECRET` | 推奨 | 認証トークン署名（HMAC-SHA256）用のランダム文字列。未設定時は起動ごとにランダム生成（Render Blueprint では自動発行）。 |
| `APP_PASSWORD_HASH` | 推奨 | ログイン用パスワードの PBKDF2 ハッシュ（形式: `pbkdf2$10000$<saltHex>$<hashHex>`）。未設定時は内蔵デフォルトハッシュが使用されます。 |
| `FLARESOLVERR_URL` | 任意 | Cloudflare 保護突破用の FlareSolverr エンドポイント URL（例: `https://your-flaresolverr.example/v1`）。 |
| `CDN_BASE_URL` | 任意 (Render用) | Cloudflare 無料 CDN / Workers プロキシの公開ベース URL（例: `https://your-cdn.workers.dev`）。未設定かつカスタムドメインで Cloudflare プロキシ有効化時は同一オリジンの `/api/cdn/*` を使用します。 |
| `VITE_CDN_BASE_URL` | 任意 | フロントエンドビルド時の初期 Cloudflare CDN ベース URL（`CDN_BASE_URL` 未設定時のフォールバック）。 |
| `NUKIBOOKS_WORKER_URL` | 任意 | NukiBooks 専用 Cloudflare Worker の URL。設定時は一覧・作品詳細・ページ画像の Base64 取得を Worker 側へ委譲します。 |
| `VITE_NUKIBOOKS_WORKER_URL` | 任意 | フロントエンドビルド時の初期 NukiBooks Worker URL。 |
| `OKAZU_DATA_DIR` | 任意 | 「おかず共有」の投稿メタデータ・アップロードファイルを保存するディレクトリパス（永続ディスクをマウントする場合に指定）。 |
| `DISABLE_PYTHON_BRIDGE` | 任意 | `true` にすると Node.js 版で `http_bridge.py` を呼び出さず Node 側 `fetch` のみで通信します。 |
| `NODE_VERSION` | Render用 | Render ビルド・実行時の Node バージョン（`render.yaml` では `22.22.0` を指定）。 |

### `APP_PASSWORD_HASH` の生成例（Node.js）

独自パスワードを設定する場合は、ローカルの Node.js で以下のように PBKDF2 ハッシュを生成して環境変数へ設定してください。

```bash
node -e '
const crypto = require("node:crypto");
const password = process.argv[1];
const salt = crypto.randomBytes(16).toString("hex");
const hash = crypto.pbkdf2Sync(password, salt, 10000, 32, "sha256").toString("hex");
console.log(`pbkdf2$10000$${salt}$${hash}`);
' "your-strong-password"
```

---

## 主要 API エンドポイント概要

| カテゴリ | エンドポイント | 用途 |
| --- | --- | --- |
| ヘルスチェック・認証 | `GET /api/health`, `POST /api/auth/login`, `GET /api/auth/verify` | 稼働確認、ログイン認証、署名付きトークン検証 |
| ジャンル・検索・動画抽出 | `GET /api/genres`, `GET /api/genres/:slug`, `GET /api/search`, `GET /api/video` | njavtv / MissAV 等のジャンル取得・検索・HLS/MP4 ストリーム抽出 |
| 各サイト別一覧・詳細 | `GET /api/sites/<site>/list` (`browse`, `detail`, `manga`) | MissAV / XVideos / Jable / XSZ-AV / Twrank / Stripchat / Pornhub / momon-ga / Hitomi / NukiBooks / MangaRaw / ぱしゃりずむ / エロプル / エチケン / みんなのエッチ体験 |
| 画像・漫画バッチ変換 | `POST /api/manga/pages` | 複数ページ画像の並列取得および Base64 Data URL 変換 |
| CDN / メディアプロキシ | `GET /api/image-proxy`, `GET /api/cdn/image.:ext`, `GET /api/cdn/manga/:filename`, `GET /api/hls-proxy`, `GET /api/cdn/media/:filename`, `GET /api/hls-variants` | 画像・HLS マニフェスト・TS セグメントのプロキシおよびエッジキャッシュ配信 |
| ダウンロードジョブ | `GET/POST/DELETE /api/download-jobs`, `GET /api/download-jobs/:id/file` | サーバー側 HLS→MP4 結合ジョブの作成・進捗確認・ファイル取得 |
| おかず共有 | `POST /api/okazu/upload/{begin,chunk,complete,abort}`, `GET/POST /api/okazu/posts`, `POST /api/okazu/posts/:id/comments`, `GET /api/okazu/files/:id` | 512 KiB チャンク分割アップロード、投稿一覧・検索・コメント・添付取得 |

---

## デプロイ手順

### 1. Render へのデプロイ（推奨）

リポジトリ内の [`render.yaml`](./render.yaml) を使ってそのまま Web Service としてデプロイできます。Cloudflare 対策や動画の HLS/MP4 ダウンロード、バックグラウンドジョブの安定性において最も推奨される環境です。

#### 手順 A: Blueprint から自動設定でデプロイする（簡単）

1. このリポジトリを自身の GitHub アカウントへフォーク／プッシュします。
2. [Render ダッシュボード](https://dashboard.render.com/) にログインし、**New +** → **Blueprint** を選択します。
3. 対象の GitHub リポジトリを接続します。
4. `render.yaml` が自動で読み込まれるため、必要に応じて環境変数（`APP_PASSWORD_HASH`、`FLARESOLVERR_URL`、`CDN_BASE_URL` など）を入力し、**Apply** をクリックしてデプロイを開始します。

#### 手順 B: Web Service として手動作成する場合

1. Render ダッシュボードで **New +** → **Web Service** を選び、GitHub リポジトリを接続します。
2. 各設定値を以下のように入力します：
   - **Runtime**: `Node`
   - **Build Command**: `npm install --include=dev && npm run build`
   - **Start Command**: `npm start`
   - **Health Check Path**: `/api/health`
3. **Environment Variables** に以下を追加します：
   - `NODE_ENV` = `production`
   - `NODE_VERSION` = `22.22.0`
   - `SESSION_SECRET` = 任意のランダム文字列
   - （任意）`APP_PASSWORD_HASH` / `FLARESOLVERR_URL` / `CDN_BASE_URL` / `OKAZU_DATA_DIR`
4. **Create Web Service** をクリックするとビルドと起動が行われます。

> **注意**: ビルド時には `vite` や `tsx` などの `devDependencies` が必要なため、Build Command は必ず `npm install --include=dev && npm run build` にしてください。また「おかず共有」の投稿データを再デプロイ後も保持したい場合は、Render の Persistent Disk をマウントしてそのパスを `OKAZU_DATA_DIR` に指定してください。

---

### 2. Cloudflare 無料 CDN / Workers 連携構成

Render（Node.js）上で稼働する場合、フロントエンドは自動的に `cdn=1` モードで動作し、API JSON に重い Base64 画像を埋め込まず、静的拡張子付きの公開エンドポイント（`/api/cdn/manga/page.jpg`・`/api/cdn/image.jpg`・`/api/cdn/media/seg.ts`・`/api/download-jobs/:id/video.mp4`）へ `Cache-Control: public, s-maxage=...` と `CDN-Cache-Control` 付きで配信を切り替えます。

- **方法 A（カスタムドメイン + Cloudflare 無料 DNS プロキシ）**:
  1. Render の Custom Domains に独自ドメインを設定し、Cloudflare DNS のプロキシ（オレンジ雲）を ON にします。
  2. Cloudflare の **Caching → Cache Rules** で URI Path が `/api/cdn/`・`/api/image-proxy`・`/api/download-jobs/`・`/assets/` で始まる GET/HEAD リクエストに対し **Eligible for cache（Edge TTL: 7 days）** を設定します（`.m3u8` は `no-store` 応答のため自動バイパスされます）。
- **方法 B（`.onrender.com` のまま使う場合: Cloudflare Workers 無料プラン）**:
  1. `cloudflare/wrangler.toml` の `RENDER_ORIGIN` に Render サービスの URL（例: `https://mist-streamlens.onrender.com`）を設定し、Cloudflare Workers（無料プラン・10万リクエスト/日）へデプロイします（`npx wrangler deploy --config cloudflare/wrangler.toml`）。
  2. Render 側の環境変数 **`CDN_BASE_URL`**（またはアプリ内「接続設定」の **Cloudflare CDN ベース URL**）に Worker の URL（`https://...workers.dev`）を設定します。
  3. Worker 設定時は **NukiBooks** の一覧・作品詳細・各ページ画像の取得と Base64 変換も Cloudflare Worker（`/api/cf/nukibooks/*`）側で直接実行し、Base64 の結果のみを返却します（`/api/cf/nukibooks/*` は `RENDER_ORIGIN` 未設定の単体 Worker としても動作し、`NUKIBOOKS_WORKER_URL` で単独指定可能です）。
- ※ Google Apps Script（GAS）環境では `cdn=1` は使用されず、従来の Base64 変換・`google.script.run` 方式のまま動作します。

---

### 3. Google Apps Script (GAS) へのデプロイ

リポジトリ内の `gas/` フォルダに事前ビルド済みのファイルが含まれているため、そのまま GAS エディタへ貼り付けて公開できます。ソースを変更した場合は先に `npm run build:gas` を実行してください。

1. [Google Apps Script](https://script.google.com/) を開き、**新しいプロジェクト** を作成します。
2. 左側のプロジェクト設定（歯車アイコン）を開き、**「appsscript.json」マニフェスト ファイルをエディタで表示する** にチェックを入れます。
3. エディタに以下の3ファイルをコピー＆ペーストします：
   - `コード.gs`（または `Code.gs`）← リポジトリの `gas/Code.gs` の内容をすべて貼り付け
   - HTML ファイルを追加し、ファイル名を **`Index`**（`Index.html`）にして `gas/Index.html` の内容をすべて貼り付け
   - `appsscript.json` ← リポジトリの `gas/appsscript.json` の内容で置き換え
4. （任意）プロジェクト設定 → **スクリプト プロパティ** に `SESSION_SECRET`、`APP_PASSWORD_HASH`、`FLARESOLVERR_URL`、`NUKIBOOKS_WORKER_URL` などを追加します。
5. 右上の **デプロイ** → **新しいデプロイ** をクリックします。
6. 種類の選択で **ウェブアプリ** を選び、次のように設定します：
   - **次のユーザーとして実行**: `自分`
   - **アクセスできるユーザー**: `全員`（自分のみ使う場合は `自分のみ` でも可）
7. **デプロイ** をクリックし、表示されたウェブアプリ URL からアクセスします。初回実行時は Google アカウントの承認画面が表示されます。

> **GAS の仕様上の注意**:
> - `gas/Index.html` と `gas/Code.gs` を書き換えたまま手動編集すると構文や ASCII エスケープが崩れるため、変更時は必ず `npm run build:gas` で生成したファイルを貼り付けてください。
> - `UrlFetchApp` の仕様上、長時間の巨大な HLS→MP4 サーバー結合処理や一部の大容量レスポンスはタイムアウト・サイズ制限を受ける場合があります。

---

### 4. Vercel へのデプロイ

[`vercel.json`](./vercel.json) と [`api/index.ts`](./api/index.ts) が用意されているため、Vercel にもデプロイ可能です。

1. Vercel ダッシュボードで **Add New...** → **Project** を選択し、GitHub リポジトリをインポートします。
2. Framework Preset / Build Command は `vercel.json` の設定（`npm run build` / 出力先 `dist`）が適用されます。
3. Environment Variables に `SESSION_SECRET` や必要に応じて `APP_PASSWORD_HASH` / `FLARESOLVERR_URL` / `CDN_BASE_URL` を設定して **Deploy** します。

> **補足**: Vercel Serverless Functions は実行時間上限（設定値 `maxDuration: 60` 秒）および揮発性ファイルシステムのため、バックグラウンドの長尺ダウンロードジョブや「おかず共有」の永続保存には Render 版の利用を推奨します。

---

## ローカル開発・ビルドコマンド

Node.js v20〜22 環境を推奨します。

```bash
# 依存パッケージのインストール
npm install

# 環境変数ファイルをコピーして必要に応じて編集
cp .env.example .env

# 開発サーバー起動 (http://localhost:3000)
npm run dev

# 本番用フロントエンドビルド (dist/ に出力)
npm run build

# 本番サーバー起動 (dist/ を配信しつつ /api/* を実行)
npm start

# TypeScript 型チェック
npm run lint

# GAS 用ファイル (gas/Code.gs, gas/Index.html) のビルド＆構文/Unicode検査
npm run build:gas

# GAS ビルドの自動テスト実行
npm run test:gas

# ローカル GAS シミュレータ起動
npm run sim:gas
```

---

## トラブルシューティング（Cloudflare 保護サイト対策など）

GAS 版では `UrlFetchApp` が Google 側の共有 IP 経由でリクエストするため、Cloudflare 保護のあるサイト（例: `nukibooks.com` や一部動画サイト）では時間帯や経由サーバーによって閲覧できる場合と認証（403）で弾かれる場合があります。リトライ・ヘッダー補強・キャッシュ延命を実装していますが、安定して閲覧したい場合は以下のいずれかをご利用ください：

1. アプリ内の **設定（接続設定）** 画面で、通常ブラウザで該当サイトを開いた際の `cf_clearance` を含む **Cookie** と同じ **User-Agent** を入力する。
2. 自身で用意した **FlareSolverr** の URL を環境変数 / スクリプトプロパティ / アプリ設定の `FLARESOLVERR_URL` に設定する。
3. **Cloudflare Workers (`NUKIBOOKS_WORKER_URL`)** または **Render 版** としてデプロイして利用する。

---

## 利用規約（利用条約）

本利用規約（以下「本規約」または「本利用条約」といいます）は、本ソフトウェア「**MIST (StreamLens)**」（ソースコード、ビルド成果物、GAS スクリプト、Cloudflare Worker スクリプト等を含み、以下「本ソフトウェア」といいます）および本ソフトウェアを用いて提供・運用されるすべての Web サービス（以下「本サービス」といいます）の閲覧・使用・運用に関する条件を定めるものです。

本ソフトウェアを複製・ビルド・デプロイする運用者、および本サービスにアクセス・利用するすべての利用者（以下総称して「利用者」といいます）は、本規約のすべての条項に同意したうえで本ソフトウェアおよび本サービスを利用するものとします。

### 第1条（適用および利用資格・年齢制限）

1. 本サービスは、**18歳以上（または利用者が居住する地域・国における成人年齢以上）** の方に限り閲覧および利用することができます。
2. 18歳未満（または居住地域の成人年齢未満）の者による本サービスへのアクセス、閲覧、ダウンロード、投稿その他一切の利用を固く禁止します。
3. 利用者は、本サービス内の年齢確認ゲート（`AgeGate`）および利用規約同意画面（`TermsGate`）において、真実かつ正確な年齢申告および規約同意を行うものとします。年齢を偽って利用したことにより生じた一切の結果について、開発者および運用者は責任を負いません。

### 第2条（本ソフトウェアおよび本サービスの性質・非ホスティング原則）

1. 本ソフトウェアは、外部 Web サイト上の公開動画ストリーム（HLS / HTML5 / MP4）の解析・再生支援、および画像・漫画・小説コンテンツのサーバー／エッジ経由取得（プロキシ配信・Base64 変換・形式変換エクスポート）を提供する技術的閲覧補助ツールです。
2. 本ソフトウェアの開発者は、外部サイト上の動画・画像・漫画・小説ファイルそのものをホスティング、保有、または一次配信するものではありません。また、特定の外部サイトの閲覧を推奨・保証するものでもありません。
3. 本ソフトウェア内の「おかず共有」機能は、セルフホスト運用者が独自の環境で有効化した場合にのみ動作するローカル／プライベート投稿機能であり、投稿データの管理責任は当該インスタンスの運用者および投稿者に帰属します。

### 第3条（自己責任およびセルフホスト運用者の義務）

1. 本ソフトウェアを Render、Vercel、Google Apps Script、Cloudflare Workers またはローカル環境へデプロイ・公開する運用者は、適用されるすべての法令（著作権法、刑法わいせつ物頒布等の規制、不正アクセス禁止法、個人情報保護法、プロバイダ責任制限法、各種ホスティング事業者の利用規約等）を遵守し、自己の責任において運用するものとします。
2. 不特定多数への公開を意図しない場合は、`APP_PASSWORD_HASH` による認証パスワードの変更、`SESSION_SECRET` の設定、または GAS デプロイ設定におけるアクセス範囲（「自分のみ」等）の限定を行い、適切なアクセス制御を講じるものとします。
3. 外部サイトの利用・閲覧・ダウンロードはすべて利用者自身の判断と責任において行うものとし、利用者が本ソフトウェアを用いて外部サイトへアクセスしたことで生じたトラブル、アカウント停止、IP ブロック等について開発者は一切関与しません。

### 第4条（禁止事項）

利用者は、本ソフトウェアおよび本サービスの利用にあたり、以下の行為を行ってはなりません。

1. **年齢制限違反**: 18歳未満の者による利用、または年齢を偽って利用する行為、ならびに 18歳未満の者へ本サービスの URL・認証情報・取得コンテンツを共有・閲覧させる行為。
2. **法令・公序良俗違反**: 日本国および利用者の居住地域の法令、条例、公序良俗に反する行為、または犯罪行為に関連する行為（児童ポルノ、無断撮影物、リベンジポルノその他違法コンテンツの取得・投稿・拡散を含みますがこれらに限られません）。
3. **著作権・知的財産権の侵害**: 外部サイト等から取得・変換した動画、画像、漫画、小説等のコンテンツを、著作権法上の私的使用の範囲を超えて複製、改変、無断転載、再配布、商用転売、ファイル共有ネットワークでの公開、または公衆送信する行為。
4. **過剰負荷・不正利用**: 過度な連続リクエスト、自動化されたスクレイピング／クローリングの乱用、プロキシ機能・Cloudflare Workers・GAS `UrlFetchApp` 等へ過負荷を与える行為、または SSRF 防御機能・認証ゲート・セキュリティ機構の回避・改ざんを試みる行為。
5. **第三者への迷惑行為**: 運用者、他の利用者、外部サイト運営者、または権利者の名誉・信用・プライバシー権・肖像権を侵害し、または業務を妨害する行為。

### 第5条（「おかず共有」投稿機能に関する規定）

1. 利用者が「おかず共有」機能にテキスト、画像、動画等のコンテンツを投稿する場合、利用者は当該コンテンツについて投稿に必要な正当な権利を有していること、または法令および第三者の権利を侵害していないことを保証するものとします。
2. 違法コンテンツ、児童性的虐待記録物（CSAM）、無許可の個人情報、悪意あるファイル（マルウェア等）、その他公序良俗に反する投稿は一切禁止します。
3. 投稿データおよび添付ファイルは既定で 365 日間の保持期間が設定されていますが、ホスティング環境（Render の揮発ディスク、Vercel、GAS のキャッシュ制限等）の仕様または運用者の判断により、予告なく削除または消失する場合があります。本機能は恒久的なバックアップ用途を保証するものではありません。

### 第6条（知的財産権および権利侵害への対応）

1. 本ソフトウェアのソースコードに関する権利はリポジトリの著作者に帰属します。一方、本サービスを通じて閲覧・取得されるすべての映像、画像、文章および関連データの著作権・著作隣接権その他一切の権利は、各コンテンツの正当な権利者または外部提供元に帰属します。
2. 権利者から外部コンテンツまたは投稿データに関する削除要請・アクセス遮断要請があった場合、各インスタンスの運用者は速やかに該当データの削除または対象サイトへのプロキシ遮断等の適切な措置を講じるものとします。

### 第7条（外部サービスの仕様変更・制限に関する免責）

1. 本サービスが連携・参照する外部サイト、Cloudflare 等のセキュリティ機構、FlareSolverr、Render、Vercel、Google Apps Script 等の外部プラットフォームの仕様変更、アクセス制限（HTTP 403 / 429 等）、リンク切れ、サービス終了、または通信障害等により、コンテンツの表示・抽出・保存ができなくなる場合があります。
2. 前項に起因する表示不可、変換失敗、ダウンロードの中断・破損、データ欠損その他利用者に生じた一切の損害について、開発者および運用者は賠償責任を負いません。

### 第8条（認証情報・アクセスデータ・プライバシー）

1. 本ソフトウェアは設計上、セッション署名トークンや接続設定（Cookie・User-Agent 等）をブラウザのメモリ上またはセッション単位でのみ扱い、`localStorage` に認証パスワードや Cookie を永続保存しません。
2. ただし、利用者が自身で入力した外部サイトの Cookie、User-Agent、パスワード等の管理責任は利用者本人に帰属し、これらが漏洩または第三者に利用されたことによる損害について、開発者および運用者は責任を負いません。
3. セルフホスト環境におけるアクセスログやサーバー側一時ファイル等の取扱いは、当該インスタンスを管理する運用者およびホスティング事業者のプライバシーポリシー・規約に従います。

### 第9条（保証の否認および免責事項）

1. 本ソフトウェアおよび本サービスは **「現状有姿（AS IS）」** で提供され、特定目的への適合性、正確性、完全性、有用性、安全性、継続的稼働、第三者の権利非侵害について、明示黙示を問わずいかなる保証も行いません。
2. 本ソフトウェアの使用、使用不能、変更、または本サービスを通じて得た情報・ファイルに起因して発生した直接的、間接的、付随的、特別、結果的または懲罰的損害（データ損失、機器障害、法的紛争、機会損失等を含みますがこれらに限定されません）について、開発者および運用者は一切の責任を負いません。

### 第10条（本規約およびサービスの変更・停止）

1. 開発者および運用者は、法令の改正、技術仕様の変更、セキュリティ上の必要その他合理的な事由に基づき、利用者への事前の通知なく本規約の内容を変更し、または本ソフトウェア・本サービスの全部もしくは一部を中断・変更・終了できるものとします。
2. 変更後の本規約は、本リポジトリまたは本サービス上に掲示された時点から効力を生じるものとし、利用者が変更後に本サービスを継続して利用した場合は、変更後の規約に同意したものとみなします。

### 第11条（分離可能性）

本規約のいずれかの条項またはその一部が、適用法令により無効または執行不能と判断された場合であっても、本規約の残りの条項および一部が無効または執行不能と判断された条項の残りの部分は、継続して完全に効力を有するものとします。

### 第12条（準拠法および管轄）

1. 本規約の解釈および適用にあたっては、日本法を準拠法とします。
2. 本サービスまたは本規約に関して運用者と利用者との間で紛争が生じた場合、運用者の所在地を管轄する裁判所を第一審の専属的合意管轄裁判所とします（なお、オープンソースソフトウェアのセルフホスト利用に関しては、各利用者が居住・運用する法域の強行法規も併せて遵守するものとします）。

---

### 付則

- 制定日: 2026年12月2日
- 対象リポジトリ: `https://github.com/na8526130-cell/r-`
- アプリ内規約モジュールとの整合: `src/components/TermsGate.tsx`（第1条〜第6条）および `src/components/AgeGate.tsx` の規定を包含・拡張しています。
