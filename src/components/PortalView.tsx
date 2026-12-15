import type { ActiveTab, SiteId } from '../types';

interface PortalSiteCard {
  id: string;
  category: 'VIDEO' | 'AUDIO' | 'MANGA' | 'IMAGE' | 'NOVEL' | 'SHARE' | 'BUNSE' | 'TOOL';
  name: string;
  description: string;
  siteId?: SiteId;
  tabTarget?: ActiveTab;
}

const PORTAL_CARDS: PortalSiteCard[] = [
  {
    id: 'missav',
    category: 'VIDEO',
    name: 'MissAV',
    description:
      'missav.ws のジャンル・検索からHLS/HTML5ストリームを抽出して視聴・MP4保存できます。',
    siteId: 'missav',
  },
  {
    id: 'xvideos',
    category: 'VIDEO',
    name: 'XVideos',
    description:
      'xvideos.com の新着・検索からHLS (.m3u8) および高画質MP4ストリームを抽出して視聴・保存できます。',
    siteId: 'xvideos',
  },
  {
    id: 'jable',
    category: 'VIDEO',
    name: 'Jable.tv',
    description:
      'jable.tv の最新作品・検索からHLSストリームを抽出し、高画質プレイヤーで再生・MP4保存できます。',
    siteId: 'jable',
  },
  {
    id: 'xszav',
    category: 'VIDEO',
    name: 'XSZ-AV',
    description:
      'jp.xsz-av.com の無修正・AV作品を一覧・検索からストリーム再生・MP4保存できます。',
    siteId: 'xszav',
  },
  {
    id: 'eporner',
    category: 'VIDEO',
    name: 'Eporner',
    description:
      'eporner.com の高画質・長尺・4K海外動画を検索・並べ替えして最大1080p MP4/HLSで再生・保存できます。',
    siteId: 'eporner',
  },
  {
    id: 'xhamster',
    category: 'VIDEO',
    name: 'xHamster',
    description:
      'jp.xhamster.com の素人・日本人・人気ランキングからHLS/MP4ストリームを抽出して再生・保存できます。',
    siteId: 'xhamster',
  },
  {
    id: 'rule34video',
    category: 'VIDEO',
    name: 'Rule34Video',
    description:
      'rule34video.com の2Dエロアニメ・3Dアニメ特化動画をタグ検索し、高画質MP4で再生・保存できます。',
    siteId: 'rule34video',
  },
  {
    id: 'twrank',
    category: 'VIDEO',
    name: 'Twrank',
    description:
      'twrank.net のTwitter動画保存ランキング（日間・週間・月間・新着）をそのまま再生・保存できます。',
    siteId: 'twrank',
  },
  {
    id: 'twidouga',
    category: 'VIDEO',
    name: 'Twidouga',
    description:
      'twidouga.net のTwitter動画保存ランキング（24時間・リアルタイム・週間・月間）を予備枠として再生・保存できます。',
    siteId: 'twidouga',
  },
  {
    id: 'redgifs',
    category: 'VIDEO',
    name: 'RedGIFs',
    description:
      'redgifs.com のループショート動画を縦スワイプ連続再生・タグ検索・MP4保存できます。',
    siteId: 'redgifs',
  },
  {
    id: 'stripchat',
    category: 'VIDEO',
    name: 'Stripchat',
    description:
      'stripchat.app のライブ配信一覧・カテゴリー・検索から HLS / HTML5 ストリームで視聴できます。',
    siteId: 'stripchat',
  },
  {
    id: 'asmr',
    category: 'AUDIO',
    name: 'ASMR.one',
    description:
      'asmr.one のバイノーラル音声・同人ASMRを検索し、音声をBase64変換して連続・ループ・スリープタイマー再生できます。',
    siteId: 'asmr',
  },
  {
    id: 'momonga',
    category: 'MANGA',
    name: 'momon-ga',
    description:
      'momon-ga.la の漫画・同人誌（新着・同人誌・商業誌・人気・検索）をサーバー経由のBase64画像で安全に閲覧できます。',
    siteId: 'momonga',
  },
  {
    id: 'hitomi',
    category: 'MANGA',
    name: 'Hitomi.la',
    description:
      'hitomi.la の日本語同人誌・商業漫画・CGを新着・人気・キーワード検索から選び、すべてBase64画像で閲覧できます。',
    siteId: 'hitomi',
  },
  {
    id: 'nhentai',
    category: 'MANGA',
    name: 'nhentai',
    description:
      'nhentai.net の同人誌・商業漫画・CG集を検索・新着から開き、Base64画像リーダーで閲覧・CBZ/PDF保存できます。',
    siteId: 'nhentai',
  },
  {
    id: 'ehentai',
    category: 'MANGA',
    name: 'E-Hentai',
    description:
      'e-hentai.org のフルカラーCG集・同人誌・漫画を検索・カテゴリー絞り込みし、Base64変換で閲覧・保存できます。',
    siteId: 'ehentai',
  },
  {
    id: 'nukibooks',
    category: 'MANGA',
    name: 'NukiBooks',
    description:
      'nukibooks.com のエロ漫画・同人誌・アーティストCG（ランキング・人気・検索）をすべてBase64画像で閲覧できます。',
    siteId: 'nukibooks',
  },
  {
    id: 'mangaraw',
    category: 'MANGA',
    name: 'MangaRaw',
    description:
      'mangaraw.co.uk の漫画（最新更新・人気ランキング・ジャンル・検索）から全ページをBase64画像として閲覧・保存できます。',
    siteId: 'mangaraw',
  },
  {
    id: 'booru',
    category: 'IMAGE',
    name: 'Xbooru / Yande.re',
    description:
      'キャラ名・シチュ・フェチタグの組み合わせ検索で二次元イラストやアニメGIFを大量に探し、高解像度Base64で閲覧・保存できます。',
    siteId: 'booru',
  },
  {
    id: 'pixiv',
    category: 'IMAGE',
    name: 'Pixiv R-18',
    description:
      'PixivのR-18イラスト・漫画投稿をピックアップ・タグ検索・作品ID直リンク・ランキングから全ページBase64で閲覧・保存できます。',
    siteId: 'pixiv',
  },
  {
    id: 'pashalism',
    category: 'IMAGE',
    name: 'ぱしゃりずむ',
    description:
      'pashalism.com のエロ画像まとめ記事をカテゴリー・検索から選び、すべてBase64画像として安全に閲覧できます。',
    siteId: 'pashalism',
  },
  {
    id: 'eropuru',
    category: 'IMAGE',
    name: 'エロプル',
    description:
      'eropuru.com の特集・ジャンル・作品ギャラリーから全サンプル画像をBase64変換して高画質表示します。',
    siteId: 'eropuru',
  },
  {
    id: 'pokakito',
    category: 'IMAGE',
    name: 'ポッカキット',
    description:
      'po-kaki-to.com の記事・検索・タグから画像をBase64変換し、動画をストリーム抽出・再生・保存できます。',
    siteId: 'pokakito',
  },
  {
    id: 'longnovel',
    category: 'NOVEL',
    name: 'Pixiv小説 / カクヨム',
    description:
      '長編R18小説・連載シリーズを章ごとに読み進め、シリーズ全話を一括EPUB/TXT/HTMLで保存できます。',
    siteId: 'longnovel',
  },
  {
    id: 'hken',
    category: 'NOVEL',
    name: 'エチケン',
    description:
      'h-ken.net/txt の官能小説をランキング・キーワード検索から全文読込（挿絵Base64対応）し、TXT/HTML/EPUB等で保存できます。',
    siteId: 'hken',
  },
  {
    id: 'minh',
    category: 'NOVEL',
    name: 'みんなのエッチ体験',
    description:
      'min-h.com の体験談を検索・閲覧し、記事内画像のBase64埋込付きでTXT/HTML/EPUB/Markdown保存できます。',
    siteId: 'minh',
  },
  {
    id: 'pornhub',
    category: 'VIDEO',
    name: 'Pornhub',
    description:
      'jp.pornhub.com の動画一覧・検索からHLSストリームを取得し、高画質プレイヤーで再生・保存します。',
    siteId: 'pornhub',
  },
  {
    id: 'njavtv',
    category: 'VIDEO',
    name: 'njavtv',
    description:
      'njavtv.com のジャンル一覧・作品検索・HLS抽出およびMP4バックグラウンドキューを利用できます。',
    siteId: 'njavtv',
  },
  {
    id: 'okazu',
    category: 'SHARE',
    name: 'おかず共有',
    description:
      '画像・漫画・文章・動画をタイトル付きで投稿・共有できます（1年間保存・コメント・専用検索対応）。',
    tabTarget: 'okazu',
  },
  {
    id: 'bunse',
    category: 'BUNSE',
    name: '匿名文セ',
    description:
      '登録不要・完全匿名でリアルタイムに1対1マッチングやルームでの文セ・なりきりを楽しめます。',
    tabTarget: 'bunse',
  },
];

interface PortalViewProps {
  onSelectSite: (site: SiteId) => void;
  onSelectTab: (tab: ActiveTab) => void;
}

export function PortalView({ onSelectSite, onSelectTab }: PortalViewProps) {
  return (
    <section className="mx-auto max-w-6xl py-4 md:py-8 space-y-10">
      <div className="space-y-3 max-w-2xl">
        <p className="text-xs font-mono tracking-wider text-zinc-400">
          ADULT MEDIA PROXY &amp; STREAM PLAYER
        </p>
        <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-white">
          MIST
        </h1>
        <p className="text-sm sm:text-base text-zinc-400 leading-relaxed">
          利用するサイトを選択してください。動画サイトはサーバープロキシ経由でストリーミング再生・MP4保存でき、漫画・画像・小説サイトはサーバーで画像を取得し Base64 変換して安全に表示します。
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
        {PORTAL_CARDS.map((card) => (
          <button
            key={card.id}
            type="button"
            onClick={() => {
              if (card.siteId) {
                onSelectSite(card.siteId);
              } else if (card.tabTarget) {
                onSelectTab(card.tabTarget);
              }
            }}
            className="group text-left rounded-xl border border-zinc-800/80 bg-[#111520] p-6 space-y-3 transition-colors hover:border-zinc-600 hover:bg-[#151A28] focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-mono tracking-wider text-zinc-400">
                {card.category}
              </span>
            </div>

            <h2 className="text-xl font-bold tracking-tight text-white group-hover:text-rose-400 transition-colors">
              {card.name}
            </h2>

            <p className="text-sm text-zinc-400 leading-relaxed">
              {card.description}
            </p>
          </button>
        ))}
      </div>
    </section>
  );
}
