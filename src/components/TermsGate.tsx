import { CheckSquare, FileText, Square } from 'lucide-react';
import { useState } from 'react';

interface TermsGateProps {
  onAccept: () => void;
  onDecline: () => void;
}

export const TERMS_OF_SERVICE_ARTICLES = [
  {
    title: '第1条（適用および利用資格・年齢制限）',
    body:
      '1. 本サービスは、18歳以上（または利用者が居住する地域・国における成人年齢以上）の方に限り閲覧および利用することができます。\n' +
      '2. 18歳未満（または居住地域の成人年齢未満）の者による本サービスへのアクセス、閲覧、ダウンロード、投稿その他一切の利用を固く禁止します。\n' +
      '3. 利用者は、本サービス内の年齢確認ゲート（AgeGate）および利用規約同意画面（TermsGate）において、真実かつ正確な年齢申告および規約同意を行うものとします。年齢を偽って利用したことにより生じた一切の結果について、開発者および運用者は責任を負いません。',
  },
  {
    title: '第2条（本ソフトウェアおよび本サービスの性質・非ホスティング原則）',
    body:
      '1. 本ソフトウェアは、外部 Web サイト上の公開動画ストリーム（HLS / HTML5 / MP4）の解析・再生支援、および画像・漫画・小説コンテンツのサーバー／エッジ経由取得（プロキシ配信・Base64 変換・形式変換エクスポート）を提供する技術的閲覧補助ツールです。\n' +
      '2. 本ソフトウェアの開発者は、外部サイト上の動画・画像・漫画・小説ファイルそのものをホスティング、保有、または一次配信するものではありません。また、特定の外部サイトの閲覧を推奨・保証するものでもありません。\n' +
      '3. 本ソフトウェア内の「おかず共有」機能は、セルフホスト運用者が独自の環境で有効化した場合にのみ動作するローカル／プライベート投稿機能であり、投稿データの管理責任は当該インスタンスの運用者および投稿者に帰属します。',
  },
  {
    title: '第3条（自己責任およびセルフホスト運用者の義務）',
    body:
      '1. 本ソフトウェアを Render、Vercel、Google Apps Script、Cloudflare Workers またはローカル環境へデプロイ・公開する運用者は、適用されるすべての法令（著作権法、刑法わいせつ物頒布等の規制、不正アクセス禁止法、個人情報保護法、プロバイダ責任制限法、各種ホスティング事業者の利用規約等）を遵守し、自己の責任において運用するものとします。\n' +
      '2. 不特定多数への公開を意図しない場合は、APP_PASSWORD_HASH による認証パスワードの変更、SESSION_SECRET の設定、または GAS デプロイ設定におけるアクセス範囲（「自分のみ」等）の限定を行い、適切なアクセス制御を講じるものとします。\n' +
      '3. 外部サイトの利用・閲覧・ダウンロードはすべて利用者自身の判断と責任において行うものとし、利用者が本ソフトウェアを用いて外部サイトへアクセスしたことで生じたトラブル、アカウント停止、IP ブロック等について開発者は一切関与しません。',
  },
  {
    title: '第4条（禁止事項）',
    body:
      '利用者は、本ソフトウェアおよび本サービスの利用にあたり、以下の行為を行ってはなりません。\n' +
      '1. 年齢制限違反: 18歳未満の者による利用、または年齢を偽って利用する行為、ならびに 18歳未満の者へ本サービスの URL・認証情報・取得コンテンツを共有・閲覧させる行為。\n' +
      '2. 法令・公序良俗違反: 日本国および利用者の居住地域の法令、条例、公序良俗に反する行為、または犯罪行為に関連する行為（児童ポルノ、無断撮影物、リベンジポルノその他違法コンテンツの取得・投稿・拡散を含みますがこれらに限られません）。\n' +
      '3. 著作権・知的財産権の侵害: 外部サイト等から取得・変換した動画、画像、漫画、小説等のコンテンツを、著作権法上の私的使用の範囲を超えて複製、改変、無断転載、再配布、商用転売、ファイル共有ネットワークでの公開、または公衆送信する行為。\n' +
      '4. 過剰負荷・不正利用: 過度な連続リクエスト、自動化されたスクレイピング／クローリングの乱用、プロキシ機能・Cloudflare Workers・GAS UrlFetchApp 等へ過負荷を与える行為、または SSRF 防御機能・認証ゲート・セキュリティ機構の回避・改ざんを試みる行為。\n' +
      '5. 第三者への迷惑行為: 運用者、他の利用者、外部サイト運営者、または権利者の名誉・信用・プライバシー権・肖像権を侵害し、または業務を妨害する行為。',
  },
  {
    title: '第5条（「おかず共有」投稿機能に関する規定）',
    body:
      '1. 利用者が「おかず共有」機能にテキスト、画像、動画等のコンテンツを投稿する場合、利用者は当該コンテンツについて投稿に必要な正当な権利を有していること、または法令および第三者の権利を侵害していないことを保証するものとします。\n' +
      '2. 違法コンテンツ、児童性的虐待記録物（CSAM）、無許可の個人情報、悪意あるファイル（マルウェア等）、その他公序良俗に反する投稿は一切禁止します。\n' +
      '3. 投稿データおよび添付ファイルは既定で 365 日間の保持期間が設定されていますが、ホスティング環境（Render の揮発ディスク、Vercel、GAS のキャッシュ制限等）の仕様または運用者の判断により、予告なく削除または消失する場合があります。本機能は恒久的なバックアップ用途を保証するものではありません。',
  },
  {
    title: '第6条（知的財産権および権利侵害への対応）',
    body:
      '1. 本ソフトウェアのソースコードに関する権利はリポジトリの著作者に帰属します。一方、本サービスを通じて閲覧・取得されるすべての映像、画像、文章および関連データの著作権・著作隣接権その他一切の権利は、各コンテンツの正当な権利者または外部提供元に帰属します。\n' +
      '2. 権利者から外部コンテンツまたは投稿データに関する削除要請・アクセス遮断要請があった場合、各インスタンスの運用者は速やかに該当データの削除または対象サイトへのプロキシ遮断等の適切な措置を講じるものとします。',
  },
  {
    title: '第7条（外部サービスの仕様変更・制限に関する免責）',
    body:
      '1. 本サービスが連携・参照する外部サイト、Cloudflare 等のセキュリティ機構、FlareSolverr、Render、Vercel、Google Apps Script 等の外部プラットフォームの仕様変更、アクセス制限（HTTP 403 / 429 等）、リンク切れ、サービス終了、または通信障害等により、コンテンツの表示・抽出・保存ができなくなる場合があります。\n' +
      '2. 前項に起因する表示不可、変換失敗、ダウンロードの中断・破損、データ欠損その他利用者に生じた一切の損害について、開発者および運用者は賠償責任を負いません。',
  },
  {
    title: '第8条（認証情報・アクセスデータ・プライバシー）',
    body:
      '1. 本ソフトウェアは設計上、セッション署名トークンや接続設定（Cookie・User-Agent 等）をブラウザのメモリ上またはセッション単位でのみ扱い、localStorage に認証パスワードや Cookie を永続保存しません。\n' +
      '2. ただし、利用者が自身で入力した外部サイトの Cookie、User-Agent、パスワード等の管理責任は利用者本人に帰属し、これらが漏洩または第三者に利用されたことによる損害について、開発者および運用者は責任を負いません。\n' +
      '3. セルフホスト環境におけるアクセスログやサーバー側一時ファイル等の取扱いは、当該インスタンスを管理する運用者およびホスティング事業者のプライバシーポリシー・規約に従います。',
  },
  {
    title: '第9条（保証の否認および免責事項）',
    body:
      '1. 本ソフトウェアおよび本サービスは「現状有姿（AS IS）」で提供され、特定目的への適合性、正確性、完全性、有用性、安全性、継続的稼働、第三者の権利非侵害について、明示黙示を問わずいかなる保証も行いません。\n' +
      '2. 本ソフトウェアの使用、使用不能、変更、または本サービスを通じて得た情報・ファイルに起因して発生した直接的、間接的、付随的、特別、結果的または懲罰的損害（データ損失、機器障害、法的紛争、機会損失等を含みますがこれらに限定されません）について、開発者および運用者は一切の責任を負いません。',
  },
  {
    title: '第10条（本規約およびサービスの変更・停止）',
    body:
      '1. 開発者および運用者は、法令の改正、技術仕様の変更、セキュリティ上の必要その他合理的な事由に基づき、利用者への事前の通知なく本規約の内容を変更し、または本ソフトウェア・本サービスの全部もしくは一部を中断・変更・終了できるものとします。\n' +
      '2. 変更後の本規約は、本リポジトリまたは本サービス上に掲示された時点から効力を生じるものとし、利用者が変更後に本サービスを継続して利用した場合は、変更後の規約に同意したものとみなします。',
  },
  {
    title: '第11条（分離可能性）',
    body:
      '本規約のいずれかの条項またはその一部が、適用法令により無効または執行不能と判断された場合であっても、本規約の残りの条項および一部が無効または執行不能と判断された条項の残りの部分は、継続して完全に効力を有するものとします。',
  },
  {
    title: '第12条（準拠法および管轄）',
    body:
      '1. 本規約の解釈および適用にあたっては、日本法を準拠法とします。\n' +
      '2. 本サービスまたは本規約に関して運用者と利用者との間で紛争が生じた場合、運用者の所在地を管轄する裁判所を第一審の専属的合意管轄裁判所とします（なお、オープンソースソフトウェアのセルフホスト利用に関しては、各利用者が居住・運用する法域の強行法規も併せて遵守するものとします）。',
  },
];

export function TermsGate({ onAccept, onDecline }: TermsGateProps) {
  const [agreed, setAgreed] = useState(false);

  return (
    <div className="min-h-screen bg-[#0A0D14] text-zinc-100 flex items-center justify-center p-4 sm:p-6">
      <div className="max-w-2xl w-full rounded-xl border border-zinc-800/90 bg-[#111520] p-6 sm:p-8 space-y-6">
        <div className="space-y-2 border-b border-zinc-800/80 pb-5">
          <div className="flex items-center gap-2 text-xs font-mono tracking-wider text-rose-400">
            <FileText className="w-4 h-4 shrink-0" />
            <span>利用規約（利用条約）</span>
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-white">
            利用規約への同意
          </h1>
          <p className="text-sm text-zinc-400 leading-relaxed">
            年齢確認が完了しました。サイトをご利用になる前に、以下の利用規約（全12条）をご確認のうえ同意してください。
          </p>
        </div>

        <div className="max-h-80 overflow-y-auto rounded-lg border border-zinc-800/80 bg-[#0A0D14] p-4 sm:p-5 space-y-4 text-xs sm:text-sm text-zinc-300 leading-relaxed">
          <p className="text-zinc-400">
            本利用規約（以下「本規約」または「本利用条約」といいます）は、本ソフトウェア「MIST (StreamLens)」および本ソフトウェアを用いて提供・運用されるすべての Web サービス（以下「本サービス」といいます）の閲覧・使用・運用に関する条件を定めるものです。利用者は、本規約のすべての条項に同意したうえで本サービスを利用するものとします。
          </p>
          {TERMS_OF_SERVICE_ARTICLES.map((article) => (
            <div key={article.title} className="space-y-1.5">
              <h2 className="font-semibold text-white">{article.title}</h2>
              <p className="whitespace-pre-line text-zinc-400">{article.body}</p>
            </div>
          ))}
          <div className="pt-2 border-t border-zinc-800/80 text-xs text-zinc-500">
            付則 — 制定日: 2026年12月2日
          </div>
        </div>

        <button
          type="button"
          onClick={() => setAgreed((prev) => !prev)}
          className="w-full flex items-center gap-3 rounded-lg border border-zinc-800 bg-[#0A0D14] px-4 py-3 text-left text-sm text-zinc-200 hover:border-zinc-700 transition-colors"
        >
          {agreed ? (
            <CheckSquare className="w-4 h-4 text-rose-500 shrink-0" />
          ) : (
            <Square className="w-4 h-4 text-zinc-500 shrink-0" />
          )}
          <span>上記の利用規約の内容を確認し、すべての条項に同意します</span>
        </button>

        <div className="flex flex-col sm:flex-row gap-3 pt-1">
          <button
            type="button"
            disabled={!agreed}
            onClick={onAccept}
            className="flex-1 rounded-lg bg-rose-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-rose-500 transition-colors disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
          >
            同意してサイトに入る
          </button>
          <button
            type="button"
            onClick={onDecline}
            className="sm:w-40 rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2.5 text-sm font-medium text-zinc-300 hover:bg-zinc-800 hover:text-white transition-colors whitespace-nowrap"
          >
            同意しない（戻る）
          </button>
        </div>
      </div>
    </div>
  );
}
