export type SourceSite = 'njavtv' | 'missav';

export interface GenreItem {
  slug: string;
  name: string;
  count?: string;
  url: string;
  site?: SourceSite;
}

export interface VideoCardItem {
  slug: string;
  code: string;
  title: string;
  thumbnail: string;
  duration: string;
  url: string;
  badge?: string;
  site?: SourceSite;
}

export interface MangaCardItem {
  id: string;
  title: string;
  thumbnail: string;
  url: string;
  date?: string;
  likes?: string;
  label?: string;
  countText?: string;
  isCollection?: boolean;
}

export interface MangaPageImage {
  url: string;
  base64: string;
}

export interface MangaDetail {
  title: string;
  url: string;
  artist?: string;
  tags: string[];
  pageUrls: string[];
  initialImages: MangaPageImage[];
  referer?: string;
}

export interface MangarawGenre {
  id: number;
  name: string;
  mangaCount?: number;
}

export interface MangarawChapter {
  id: number;
  title: string;
  index?: number;
  createdAt?: string;
}

export interface MangarawMangaInfo {
  id: number;
  title: string;
  alternative?: string;
  description?: string;
  thumbnail: string;
  status?: string;
  genres: MangarawGenre[];
  chapterCount?: number;
  chapters: MangarawChapter[];
}

export interface NovelBlock {
  type: 'text' | 'image';
  text?: string;
  url?: string;
  base64?: string;
}

export interface NovelCardItem {
  id: string;
  site: 'hken' | 'minh';
  title: string;
  author?: string;
  category?: string;
  excerpt?: string;
  date?: string;
  thumbnail?: string;
  url: string;
  readTime?: string;
}

export interface NovelDetail {
  id: string;
  site: 'hken' | 'minh';
  title: string;
  author?: string;
  category?: string;
  date?: string;
  url: string;
  tags: string[];
  blocks: NovelBlock[];
}

export interface PaginationInfo {
  currentPage: number;
  hasNext: boolean;
  hasPrev: boolean;
  totalPages?: number;
}

export interface ExtractedStream {
  label: string;
  quality: string;
  url: string;
  type: 'hls' | 'mp4';
  sourceType: 'master' | 'variant' | 'direct';
  referer?: string;
}

export interface ExtractedVideoDetail {
  slug: string;
  code: string;
  title: string;
  poster: string;
  duration: string;
  releaseDate: string;
  actresses: string[];
  genres: GenreItem[];
  maker: string;
  description: string;
  sourceUrl: string;
  streams: ExtractedStream[];
  site?: SourceSite;
}

export interface ConnectionConfig {
  apiBaseUrl: string;
  cdnBaseUrl: string;
  nukibooksWorkerUrl: string;
  flareSolverrUrl: string;
  userAgent: string;
  cookie: string;
}

export interface PokakitoTagItem {
  name: string;
  slug: string;
  url: string;
}

export interface PokakitoArticleItem {
  id: string;
  title: string;
  url: string;
  thumbnail: string;
  date?: string;
  categories: string[];
  commentCount?: string;
  pvCount?: string;
  hasVideo?: boolean;
  excerpt?: string;
}

export interface PokakitoImageItem {
  url: string;
  base64: string;
}

export interface PokakitoArticleDetail {
  id: string;
  title: string;
  url: string;
  date?: string;
  categories: string[];
  tags: string[];
  bodyParagraphs: string[];
  imageUrls: string[];
  images: PokakitoImageItem[];
  streams: ExtractedStream[];
  related: PokakitoArticleItem[];
  referer: string;
}

export type SiteId =
  | 'missav'
  | 'xvideos'
  | 'jable'
  | 'xszav'
  | 'twrank'
  | 'twidouga'
  | 'stripchat'
  | 'eporner'
  | 'xhamster'
  | 'rule34video'
  | 'redgifs'
  | 'asmr'
  | 'momonga'
  | 'hitomi'
  | 'nukibooks'
  | 'mangaraw'
  | 'nhentai'
  | 'ehentai'
  | 'pashalism'
  | 'eropuru'
  | 'pokakito'
  | 'booru'
  | 'pixiv'
  | 'hken'
  | 'minh'
  | 'longnovel'
  | 'pornhub'
  | 'njavtv';

export interface AsmrWorkItem {
  id: number;
  sourceId: string;
  title: string;
  circleName: string;
  vas: string[];
  tags: string[];
  thumbnail: string;
  releaseDate?: string;
  dlCount?: number;
  durationSec?: number;
  rateAvg?: number;
  hasSubtitle?: boolean;
}

export interface AsmrTrackNode {
  type: 'folder' | 'audio' | 'text' | 'image' | 'other';
  title: string;
  hash?: string;
  durationSec?: number;
  sizeBytes?: number;
  mediaStreamUrl?: string;
  mediaDownloadUrl?: string;
  children?: AsmrTrackNode[];
}

export interface AsmrDetail {
  work: AsmrWorkItem;
  tracks: AsmrTrackNode[];
}

export interface RedgifItem {
  id: string;
  title: string;
  thumbnail: string;
  hdUrl: string;
  sdUrl: string;
  durationSec: number;
  hasAudio: boolean;
  tags: string[];
  userName: string;
  likes?: number;
}

export interface BooruPostItem {
  id: string;
  source: 'xbooru' | 'yandere';
  title: string;
  thumbnail: string;
  imageUrl: string;
  rating: 'explicit' | 'questionable' | 'safe';
  width: number;
  height: number;
  score: number;
  tags: string[];
  isAnimated: boolean;
}

export interface LongNovelItem {
  id: string;
  source: 'pixiv' | 'kakuyomu';
  title: string;
  author: string;
  synopsis: string;
  tags: string[];
  seriesId?: string;
  seriesTitle?: string;
  episodeCount: number;
  charCount?: number;
  url: string;
  thumbnail?: string;
  updatedAt?: string;
}

export interface LongNovelChapter {
  id: string;
  title: string;
  order: number;
  url: string;
}

export interface LongNovelDetail {
  id: string;
  source: 'pixiv' | 'kakuyomu';
  title: string;
  author: string;
  seriesId?: string;
  seriesTitle?: string;
  tags: string[];
  url: string;
  chapterTitle: string;
  chapterOrder: number;
  chapters: LongNovelChapter[];
  paragraphs: string[];
}

export interface PixivIllustItem {
  id: string;
  title: string;
  userId: string;
  userName: string;
  thumbnail: string;
  tags: string[];
  xRestrict: number;
  pageCount: number;
  width: number;
  height: number;
  illustType: number;
  bookmarkCount?: number;
  aiType?: number;
  url: string;
}

export interface PixivIllustPage {
  page: number;
  regularUrl: string;
  originalUrl: string;
  thumbUrl: string;
}

export interface PixivIllustDetail {
  id: string;
  title: string;
  caption: string;
  userId: string;
  userName: string;
  xRestrict: number;
  pageCount: number;
  width: number;
  height: number;
  tags: string[];
  bookmarkCount: number;
  likeCount: number;
  url: string;
  pages: PixivIllustPage[];
  initialBase64?: string;
}

export type ActiveTab =
  | 'portal'
  | 'browse'
  | 'okazu'
  | 'bunse'
  | 'manga'
  | 'novel'
  | 'player'
  | 'downloads'
  | 'settings';

export type BunseCategory = '1on1' | 'group' | 'nari' | 'free';

export type BunseRole = 'seme' | 'uke' | 'liba' | 'unspecified';

export type BunseMessageKind = 'talk' | 'action' | 'system';

export interface BunseParticipant {
  participantId: string;
  nickname: string;
  role: BunseRole;
  joinedAt: number;
}

export interface BunseMessage {
  id: string;
  clientMsgId?: string;
  roomId: string;
  senderId: string;
  senderName: string;
  senderRole: BunseRole;
  kind: BunseMessageKind;
  body: string;
  createdAt: number;
}

export interface BunseRoom {
  id: string;
  title: string;
  category: BunseCategory;
  intro: string;
  maxParticipants: number;
  hasPasscode: boolean;
  isMatchedPair?: boolean;
  participantCount: number;
  participants: BunseParticipant[];
  lastMessageAt: number;
  lastMessagePreview?: string;
  createdAt: number;
  expiresAt: number;
}

export interface BunseRoomDetailResponse {
  ok: boolean;
  room: BunseRoom;
  messages: BunseMessage[];
  joined: boolean;
  error?: string;
}

export interface BunseMatchStatus {
  status: 'idle' | 'waiting' | 'matched';
  queueCount: number;
  roomId?: string;
  room?: BunseRoom;
  waitingSince?: number;
}

export type OkazuCategory = 'image' | 'manga' | 'text' | 'video';

export type OkazuSort = 'newest' | 'oldest' | 'most_commented';

export interface OkazuFileRef {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: number;
  expiresAt: number;
}

export interface OkazuComment {
  id: string;
  postId: string;
  author: string;
  body: string;
  createdAt: number;
  expiresAt: number;
}

export interface OkazuPost {
  id: string;
  category: OkazuCategory;
  title: string;
  body: string;
  files: OkazuFileRef[];
  comments: OkazuComment[];
  createdAt: number;
  expiresAt: number;
}

export interface OkazuCategoryCounts {
  all: number;
  image: number;
  manga: number;
  text: number;
  video: number;
}

export interface OkazuListResponse {
  ok: boolean;
  posts: OkazuPost[];
  total: number;
  page: number;
  hasNext: boolean;
  counts: OkazuCategoryCounts;
  error?: string;
}

export type DownloadStatus =
  | 'queued'
  | 'resolving'
  | 'preparing'
  | 'downloading'
  | 'finalizing'
  | 'completed'
  | 'error'
  | 'cancelled';

export interface DownloadQueueItem {
  id: string;
  title: string;
  code: string;
  slug?: string;
  site?: SourceSite;
  pageUrl?: string;
  thumbnail?: string;
  m3u8Url: string;
  qualityLabel: string;
  filename: string;
  status: DownloadStatus;
  completedSegments: number;
  totalSegments: number;
  downloadedBytes: number;
  bytesPerSec: number;
  sizeBytes?: number;
  blobUrl?: string;
  error?: string;
  createdAt: number;
  completedAt?: number;
}

export interface DownloadHistoryItem {
  id: string;
  title: string;
  code: string;
  slug?: string;
  site?: SourceSite;
  pageUrl?: string;
  m3u8Url: string;
  qualityLabel: string;
  filename: string;
  sizeBytes: number;
  status: 'completed' | 'error' | 'cancelled';
  error?: string;
  createdAt: number;
  completedAt: number;
}
