import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import {
  GasSimulatorEnvironment,
  type MockUpstreamRequest,
  type MockUpstreamResponse,
} from '../gas-sim/runtime.ts';
import { createApiApp, verifyAuthToken } from '../src/server/app.ts';
import { attachBunseWebSocketServer } from '../src/server/bunse_ws.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

// Tiny valid 1x1 PNG binary
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

// Disguised PNG header + 3 consecutive MPEG-TS packets (188 * 3 = 564 bytes + 8 byte PNG = 572 bytes >= 400 bytes)
const tsPacket = () => {
  const p = Buffer.alloc(188, 0xaa);
  p[0] = 0x47;
  p[1] = 0x40;
  p[2] = 0x11;
  p[3] = 0x10;
  return p;
};
const DISGUISED_PNG_TS = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  tsPacket(),
  tsPacket(),
  tsPacket(),
]);

function makeTestPasswordHash(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.pbkdf2Sync(password, salt, 10000, 32, 'sha256');
  return `pbkdf2$10000$${salt.toString('hex')}$${derived.toString('hex')}`;
}

interface TestCase {
  name: string;
  run: () => void | Promise<void>;
}

const tests: TestCase[] = [];
function test(name: string, run: () => void | Promise<void>) {
  tests.push({ name, run });
}

interface ApiResult {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  bodyText: string;
  json: Record<string, any>;
}

function authHeader(token: string) {
  return { Authorization: `Bearer ${token}` };
}

function loginInSim(sim: GasSimulatorEnvironment, password: string): string {
  const res = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/auth/login',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
    ip: '198.51.100.1',
  });
  assert.equal(res.status, 200, `Login failed: ${res.bodyText}`);
  assert.equal(res.json.ok, true);
  assert.ok(typeof res.json.token === 'string' && res.json.token.includes('.'));
  return res.json.token;
}

// Track dynamic counts/behaviors per URL in test suite
function createComprehensiveMockUpstream(state: {
  njavCalls: number;
  hkenSolved: boolean;
  cfSolved: boolean;
  failNukibooks: boolean;
  pashalismEmpty: boolean;
  bigListCount: number;
}) {
  return (req: MockUpstreamRequest): MockUpstreamResponse => {
    const u = new URL(req.url);
    const host = u.hostname.toLowerCase();

    // 0. HLS Playlists & Disguised PNG/TS segments (must precede generic .jpeg/.png check)
    if (host.includes('surrit.com') || host.includes('cdn.123av.com')) {
      if (u.pathname.endsWith('/playlist.m3u8')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          body: [
            '#EXTM3U',
            '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720',
            '720p/video.m3u8',
            '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
            '360p/video.m3u8',
          ].join('\n'),
        };
      }
      if (u.pathname.endsWith('/video.m3u8')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          body: [
            '#EXTM3U',
            '#EXT-X-TARGETDURATION:6',
            '#EXT-X-KEY:METHOD=AES-128,URI="enc.key"',
            '#EXTINF:6.0,',
            'seg0.jpeg',
            '#EXT-X-ENDLIST',
          ].join('\n'),
        };
      }
      if (u.pathname.endsWith('/seg0.jpeg')) {
        return {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
          body: DISGUISED_PNG_TS,
        };
      }
    }

    // 1. Images everywhere
    if (
      /\.(png|jpg|jpeg|webp|gif)(\?|$)/i.test(u.pathname) ||
      host.includes('thumb.') ||
      host.includes('cdn-img.')
    ) {
      return {
        status: 200,
        headers: { 'content-type': 'image/png' },
        body: TINY_PNG,
      };
    }

    // 1b. Binary image served as application/octet-stream -> magic-byte MIME sniff
    if (host.includes('octet-img.example')) {
      return {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
        body: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
      };
    }

    // 1c. Range-capable MP4 media test endpoint
    if (host.includes('mp4-range.example')) {
      const fullPayload = Buffer.from('0123456789ABCDEF');
      const rangeHeader = req.headers.Range || req.headers.range || '';
      const m = rangeHeader.match(/bytes=(\d+)-(\d+)/i);
      if (m) {
        const start = Number.parseInt(m[1], 10);
        const end = Math.min(fullPayload.length - 1, Number.parseInt(m[2], 10));
        return {
          status: 206,
          headers: {
            'content-type': 'video/mp4',
            'content-range': `bytes ${start}-${end}/${fullPayload.length}`,
            'accept-ranges': 'bytes',
          },
          body: fullPayload.subarray(start, end + 1),
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'accept-ranges': 'bytes' },
        body: fullPayload,
      };
    }

    // 2. Test FlareSolverr mock (public-looking non-.local domain for SSRF test compatibility)
    if (host === 'solver.example.test' && u.pathname === '/v1') {
      const ct = req.headers['Content-Type'] || req.headers['content-type'] || '';
      assert.ok(ct.includes('application/json'), `Expected application/json contentType on POST, got "${ct}"`);
      const parsed = JSON.parse(String(req.payload || '{}')) as { url?: string };
      const requestedUrl = parsed.url || 'https://twrank.net/';
      state.cfSolved = true;

      if (requestedUrl.includes('njavtv.com')) {
        state.njavCalls++;
        const count = state.bigListCount > 0 ? state.bigListCount : 2;
        const pad = 'X'.repeat(state.bigListCount > 0 ? 450 : 12);
        const cards: string[] = [];
        for (let i = 1; i <= count; i++) {
          const slug = `vr-test-${String(i).padStart(3, '0')}`;
          cards.push(`
            <div class="thumbnail group">
              <a href="/ja/${slug}">
                <img data-src="https://cdn-img.njavtv.com/t${i}.png" alt="Video ${i}" />
              </a>
              <a class="text-secondary" href="/ja/${slug}">TEST-${i} ${pad}</a>
              <span class="absolute bottom-1 right-1">12:34</span>
            </div>
          `);
        }
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            status: 'ok',
            solution: {
              url: requestedUrl,
              status: 200,
              userAgent: 'Mozilla/5.0 SolvedUA',
              cookies: [{ name: 'cf_clearance', value: 'mock-njav-token' }],
              response: `<html><body>${cards.join('')}</body></html>`,
            },
          }),
        };
      }

      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          status: 'ok',
          solution: {
            url: requestedUrl,
            status: 200,
            userAgent: 'Mozilla/5.0 SolvedUA',
            cookies: [{ name: 'cf_clearance', value: 'mock-cf-token-xyz' }],
            response: `
              <html><body>
                <a href="/videos/190001">
                  <img src="https://cdn-img.twrank.net/tw1.png" />
                  <span>Solved Twrank Video Title</span>
                </a>
              </body></html>
            `,
          },
        }),
      };
    }

    // 3. njavtv
    if (host.includes('njavtv.com')) {
      state.njavCalls++;
      if (u.pathname.includes('/genres')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `
            <html><body>
              <a href="/ja/genres/vr">VR作品 <span class="text-nord10">123</span></a>
              <a href="/ja/genres/hd">高画質</a>
            </body></html>
          `,
        };
      }
      if (u.pathname.includes('/vr-test-001')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `
            <html>
              <head>
                <meta property="og:title" content="NJAV-001 テスト動画タイトル" />
                <meta property="og:image" content="https://cdn-img.njavtv.com/p1.png" />
              </head>
              <body>
                <script>
                  const src = "https://surrit.com/abc-123/playlist.m3u8";
                </script>
              </body>
            </html>
          `,
        };
      }
      const count = state.bigListCount > 0 ? state.bigListCount : 2;
      const cards: string[] = [];
      const pad = 'X'.repeat(state.bigListCount > 0 ? 450 : 12);
      for (let i = 1; i <= count; i++) {
        const slug = `vr-test-${String(i).padStart(3, '0')}`;
        cards.push(`
          <div class="thumbnail group">
            <a href="/ja/${slug}">
              <img data-src="https://cdn-img.njavtv.com/t${i}.png" alt="Video ${i}" />
            </a>
            <a class="text-secondary" href="/ja/${slug}">TEST-${i} ${pad}</a>
            <span class="absolute bottom-1 right-1">12:34</span>
          </div>
        `);
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `<html><body>${cards.join('')}</body></html>`,
      };
    }

    // 4. Recombee (MissAV fallback)
    if (host.includes('recombee.com')) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          recomms: [
            {
              id: 'ssis-001-ja',
              values: {
                title_ja: 'SSIS-001 MissAV Recombeeテスト',
                dvd_id: 'SSIS-001',
                duration: 3600,
                genres: ['ハイビジョン'],
              },
            },
          ],
        }),
      };
    }

    // 5. 123av / javgg / f4jav fallback (MissAV + XSZ-AV + Video extraction)
    if (host.includes('f4jav.xyz')) {
      if (u.pathname.includes('/api/play/')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            src: 'https://surrit.com/ssis-001/playlist.m3u8',
            type: 'hls',
          }),
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: '<html><body><div id="player" data-api="/api/play/ssis001"></div></body></html>',
      };
    }

    if (host.includes('123av.com') || host.includes('javgg.net')) {
      if (host.includes('javgg.net') && u.pathname.includes('/jav/')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `
            <html>
              <head><meta property="og:title" content="SSIS-001 テスト" /></head>
              <body>
                <h1>SSIS-001 テスト</h1>
                <iframe src="https://f4jav.xyz/e/ssis001"></iframe>
              </body>
            </html>
          `,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `
          <html><body>
            <div class="box-item">
              <a class="thumb" href="/ja/v/ssis-001">
                <img src="https://cdn-img.123av.com/s1.png" />
                <div class="duration">60:00</div>
              </a>
              <div class="detail"><a href="/ja/v/ssis-001">SSIS-001 テスト</a></div>
            </div>
            <script>const m = "https://cdn.123av.com/hls/ssis001/master.m3u8";</script>
          </body></html>
        `,
      };
    }

    // 6. XVideos
    if (host.includes('xvideos.com')) {
      if (u.pathname.includes('/video.')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `
            <html><body>
              <script>
                html5player.setVideoTitle('XV Test Video Title');
                html5player.setThumbUrl('https://cdn-img.xvideos.com/th1.png');
                html5player.setVideoHLS('https://hls-cdn.xvideos.com/v1/hls.m3u8');
              </script>
            </body></html>
          `,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `
          <html><body>
            <div id="video_9911" data-id="9911" class="thumb-block">
              <div class="thumb"><a href="/video.abcd9911/xv_test"><img data-src="https://cdn-img.xvideos.com/xv1.png" /></a></div>
              <p class="title"><a href="/video.abcd9911/xv_test" title="XV Video Title">XV Video Title</a><span class="duration">10 min</span></p>
            </div>
          </body></html>
        `,
      };
    }

    // 7. Jable.tv (RSS + detail)
    if (host.includes('jable.tv')) {
      if (u.pathname.includes('/rss')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/xml' },
          body: `
            <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
              <channel>
                <item>
                  <title>JABLE-001 Jableテスト動画</title>
                  <link>https://jable.tv/videos/jable-001/</link>
                  <media:thumbnail url="https://cdn-img.jable.tv/j1.png" />
                </item>
              </channel>
            </rss>
          `,
        };
      }
      if (u.pathname.includes('/videos/')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: `
            <html><head><meta property="og:title" content="JABLE-001 Detail" /></head>
            <body><script>var hlsUrl = 'https://cdn.jable.tv/jable001/playlist.m3u8';</script></body></html>
          `,
        };
      }
      // Main page returns 403 so RSS fallback is exercised automatically!
      return {
        status: 403,
        headers: { 'content-type': 'text/html' },
        body: 'Just a moment...',
      };
    }

    // 8. XSZ-AV
    if (host.includes('xsz-av.com')) {
      return {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: `
          <html><body>
            <article class="loop-video">
              <a href="https://jp.xsz-av.com/videos/xsz-99/" title="XSZ Video 99">
                <img src="https://cdn-img.xsz-av.com/x99.png" />
              </a>
              <span class="duration">15:20</span>
            </article>
          </body></html>
        `,
      };
    }

    // 9. Twrank (challenges with CF 403 until solved!)
    if (host.includes('twrank.net')) {
      const cookieHeader = req.headers.Cookie || req.headers.cookie || '';
      if (!state.cfSolved && !cookieHeader.includes('mock-cf-token-xyz')) {
        return {
          status: 403,
          headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
          body: '<html><title>Just a moment...</title></html>',
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: `
          <html><body>
            <a href="/videos/190001">
              <img src="https://cdn-img.twrank.net/tw1.png" />
              <span>Twrank Video After CF</span>
            </a>
          </body></html>
        `,
      };
    }

    // 10. Pornhub JP
    if (host.includes('pornhub.com')) {
      return {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: `
          <html><body>
            <li class="pcVideoListItem" data-video-vkey="ph12345">
              <a href="/view_video.php?viewkey=ph12345" title="PHテスト動画">
                <img data-src="https://cdn-img.pornhub.com/ph1.png" />
              </a>
              <var class="duration">08:12</var>
              <span class="title"><a href="/view_video.php?viewkey=ph12345">PHテスト動画</a></span>
            </li>
          </body></html>
        `,
      };
    }

    // 11. momon-ga.la + momonga-km.com + legacy momon-ga.com
    if (host.includes('momon-ga.la')) {
      if (u.pathname.includes('/fanzine/mo4401578')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `
            <html><body>
              <h1>モモンガ最新同人</h1>
              <div id="post-tag">
                <a href="/cartoonist/test_author/">テスト作家</a>
                <a href="/tag/giant_breasts/">巨乳</a>
              </div>
              <div id="post-hentai">
                <img src="https://z3.momon-ga.me/galleries/4401578/1.webp" />
                <img src="https://z3.momon-ga.me/galleries/4401578/2.webp" />
              </div>
            </body></html>
          `,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `
          <html><body>
            <div class="post-list">
              <a href="https://momon-ga.la/fanzine/mo4401578/">
                <div class="post-list-image">
                  <img src="https://z3.momon-ga.me/galleries/4401578/1.webp" />
                  <div class="post-list-wpulike">12+</div>
                </div>
                <span>モモンガ最新同人</span>
                <div class="post-list-time">2026年12月15日</div>
              </a>
            </div>
            <a class="nextpostslink" rel="next" href="https://momon-ga.la/fanzine/page/2/">›</a>
          </body></html>
        `,
      };
    }

    if (host.includes('momonga-km.com')) {
      if (u.pathname.includes('/d_850360')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `
            <html><body>
              <h1 class="entry-title">テスト作品名 | 無料エロ漫画 momon:GA</h1>
              <div class="entry-categories"><a href="/cat/circle1/">テストサークル</a></div>
              <div class="entry-tags"><a href="/tag/巨乳/">巨乳</a><a href="/tag/中出し/">中出し</a></div>
              <div class="entry-content">
                <img src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E" data-src="https://momonga-km.com/wp-content/uploads/2026/12/d_850360pl.jpg" />
                <img src="https://doujin-assets.dmm.co.jp/digital/comic/d_850360/d_850360pl.jpg" />
                <img src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E" data-src="https://doujin-assets.dmm.co.jp/digital/comic/d_850360/d_850360jp-001.jpg" />
                <img src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E" data-src="https://doujin-assets.dmm.co.jp/digital/comic/d_850360/d_850360jp-002.jpg" />
              </div>
            </body></html>
          `,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `
          <html><body>
            <div class="list">
              <a href="https://momonga-km.com/d_850360/" class="entry-card-wrap" title="テスト作品名">
                <article class="entry-card">
                  <figure class="entry-card-thumb">
                    <img src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E" data-src="https://momonga-km.com/wp-content/uploads/2026/12/d_850360pl.jpg" />
                    <span class="cat-label">テストサークル</span>
                  </figure>
                  <div class="entry-card-content">
                    <h2 class="entry-card-title">テスト作品名</h2>
                    <span class="entry-date">2026.12.13</span>
                  </div>
                </article>
              </a>
            </div>
            <div class="pagination"><a class="next page-numbers" href="https://momonga-km.com/page/2/">次</a></div>
          </body></html>
        `,
      };
    }

    if (host.includes('momon-ga.com')) {
      if (u.pathname.includes('/fanzine/9001')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: `
            <html><body>
              <h1>モモンガテスト同人</h1>
              <div id="post-hentai">
                <img src="https://cdn-img.momon-ga.com/galleries/p1.png" />
                <img src="https://cdn-img.momon-ga.com/galleries/p2.png" />
              </div>
            </body></html>
          `,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: `
          <html><body>
            <div class="post-list">
              <a href="https://momon-ga.com/fanzine/9001/">
                <img src="https://cdn-img.momon-ga.com/cov.png" />
                <span>モモンガテスト同人</span>
              </a>
            </div>
          </body></html>
        `,
      };
    }

    // 12. Hitomi.la / gold-usergeneratedcontent.net (binary .nozomi + gg.js + galleryinfo.js!)
    if (host.includes('gold-usergeneratedcontent.net') || host.includes('hitomi.la')) {
      if (u.pathname.endsWith('.nozomi')) {
        // Two gallery IDs: 200001 and 200002 in big-endian uint32
        const buf = Buffer.alloc(8);
        buf.writeUInt32BE(200001, 0);
        buf.writeUInt32BE(200002, 4);
        return {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
          body: buf,
        };
      }
      if (u.pathname.endsWith('/gg.js')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/javascript' },
          body: `
            gg = {};
            gg.b = '1700000000/';
            gg.m = function(g) { return 0; };
            gg.s = function(h) {
              var m = /(..)(.)$/.exec(h);
              return parseInt(m[2] + m[1], 16).toString(10);
            };
          `,
        };
      }
      if (u.pathname.includes('/galleries/')) {
        const gid = u.pathname.match(/(\d+)\.js/)?.[1] || '200001';
        const jsonObj = {
          id: gid,
          title: `Hitomi Gallery ${gid}`,
          language: 'japanese',
          type: 'doujinshi',
          tags: [{ tag: 'original' }],
          files: [
            {
              name: '01.png',
              hash: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
              hasavif: 0,
              haswebp: 1,
              width: 800,
              height: 1200,
            },
          ],
        };
        return {
          status: 200,
          headers: { 'content-type': 'application/javascript' },
          body: `var galleryinfo = ${JSON.stringify(jsonObj)};`,
        };
      }
    }

    // 13. NukiBooks
    if (host.includes('nukibooks.com')) {
      if (state.failNukibooks) {
        return { status: 500, headers: {}, body: 'Upstream 500 error' };
      }
      if (u.pathname.includes('/articles/5001')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: `
            <html><body>
              <h1 class="detail-ttl">ヌキブックス作品5001</h1>
              <div class="article-page-list">
                <img src="https://cdn-img.nukibooks.com/pg1.png" />
                <img src="https://cdn-img.nukibooks.com/pg2.png" />
              </div>
            </body></html>
          `,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: `
          <html><body>
            <a class="gallery-item" href="https://nukibooks.com/articles/5001/">
              <div class="gallery-item-figure"><img src="https://cdn-img.nukibooks.com/b1.png" /></div>
              <div class="gallery-item-ttl">ヌキブックス作品5001</div>
            </a>
          </body></html>
        `,
      };
    }

    // 14. MangaRaw API (api.mangarw.com/api/v1)
    if (host.includes('mangarw.com') || host.includes('mangaraw.co.uk')) {
      if (u.pathname.startsWith('/api/v1/genres')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [{ id: 1, name: 'ファンタジー', mangaCount: 12 }],
          }),
        };
      }
      if (u.pathname === '/api/v1/manga/777') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 777,
              title: 'テスト漫画RAW作品',
              image: 'https://cdn-img.mangarw.com/c777.png',
              description: 'あらすじテスト',
              status: 'ongoing',
              genres: [{ id: 1, name: 'ファンタジー' }],
              chapterCount: 1,
            },
          }),
        };
      }
      if (u.pathname === '/api/v1/manga/777/chapters') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [{ id: 77701, title: '第1話', index: 1, createdAt: '2026-01-01T00:00:00Z' }],
          }),
        };
      }
      if (u.pathname === '/api/v1/chapter/77701') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 77701,
              title: '第1話',
              mangaId: 777,
              manga: { id: 777, title: 'テスト漫画RAW作品' },
              storageUrl: '',
              content: [
                {
                  type: 'hotlink',
                  data: [
                    'https://cdn-img.mangarw.com/p1.png',
                    'https://cdn-img.mangarw.com/p2.png',
                  ],
                },
              ],
            },
          }),
        };
      }
      if (u.pathname.startsWith('/api/v1/browse') || u.pathname.startsWith('/api/v1/search')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                id: 777,
                title: 'テスト漫画RAW作品',
                image: 'https://cdn-img.mangarw.com/c777.png',
                latestChapter: { id: 77701, title: '第1話' },
                updatedAt: '2026-01-01T00:00:00Z',
              },
            ],
            pagination: { page: 1, hasMore: true },
          }),
        };
      }
    }

    // 15. Pashalism
    if (host.includes('pashalism.com')) {
      if (state.pashalismEmpty) {
        return { status: 200, headers: { 'content-type': 'text/html' }, body: '<html><body></body></html>' };
      }
      if (u.pathname.includes('/archives/101')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: `
            <html><body>
              <h1 class="entry-title">ぱしゃりずむ記事101</h1>
              <div class="entry-content">
                <a href="https://cdn-img.pashalism.com/full1.png"><img src="https://cdn-img.pashalism.com/th1.png" /></a>
              </div>
            </body></html>
          `,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: `
          <html><body>
            <article class="post">
              <img src="https://cdn-img.pashalism.com/th1.png" />
              <h2 class="post-title"><a href="https://pashalism.com/archives/101">ぱしゃりずむ記事101</a></h2>
            </article>
          </body></html>
        `,
      };
    }

    // 16. Eropuru
    if (host.includes('eropuru.com')) {
      if (u.pathname.includes('/package/202')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: `
            <html><body>
              <h1 class="dmm-box__title">エロプル記事202</h1>
              <ul class="photo-grid">
                <li><img class="photo-grid__img" src="https://www.eropuru.com/img/e1.png" /></li>
              </ul>
            </body></html>
          `,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: `
          <html><body>
            <article class="dmm-box">
              <button data-dmm-link="202">詳細</button>
              <div class="dmm-box__title">エロプル記事202</div>
              <ul class="photo-grid">
                <li><img class="photo-grid__img" src="https://cdn-img.eropuru.com/ec1.png" /></li>
              </ul>
            </article>
          </body></html>
        `,
      };
    }

    // 18. h-ken
    if (host.includes('h-ken.net')) {
      if (u.pathname.includes('/txt/contents/88')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: `
            <html><body>
              <h1 class="contentsTitle">エチケン小説タイトル</h1>
              <div class="sentenceBox">
                <p>第一段落のテスト本文です。</p>
                <p>第二段落のテスト本文です。</p>
              </div>
            </body></html>
          `,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: `
          <html><body>
            <ul>
              <li class="searchRow">
                <a href="https://www.h-ken.net/txt/contents/88/">エチケン小説タイトル</a>
                <a href="https://www.h-ken.net/txt/user/1/">著者A</a>
              </li>
            </ul>
          </body></html>
        `,
      };
    }

    // 19. min-h
    if (host.includes('min-h.com')) {
      if (u.pathname.includes('/story/44')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: `
            <html><body>
              <h1>min-h 小説44</h1>
              <div class="post_content">
                <p>みんエチテスト本文1。</p>
                <p>みんエチテスト本文2。</p>
              </div>
            </body></html>
          `,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: `
          <html><body>
            <article>
              <h2><a href="https://min-h.com/story/44/">min-h 小説44</a></h2>
            </article>
          </body></html>
        `,
      };
    }

    // 20. ポッカキット (po-kaki-to.com)
    if (host.includes('po-kaki-to.com')) {
      if (host.includes('f2-movie.po-kaki-to.com') && u.pathname.includes('movie.php')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: '<html><body><video controls><source src="https://movie2.po-kaki-to.com/41142.mp4" /></video></body></html>',
        };
      }
      if (host.includes('movie2.po-kaki-to.com') && u.pathname.endsWith('.mp4')) {
        const mp4Payload = Buffer.from('00000018ftypmp42', 'utf8');
        const rangeHeader = req.headers.Range || req.headers.range || '';
        const m = rangeHeader.match(/bytes=(\d+)-(\d+)/i);
        if (m) {
          const start = Number.parseInt(m[1], 10);
          const end = Math.min(mp4Payload.length - 1, Number.parseInt(m[2], 10));
          return {
            status: 206,
            headers: {
              'content-type': 'video/mp4',
              'content-range': `bytes ${start}-${end}/${mp4Payload.length}`,
              'accept-ranges': 'bytes',
            },
            body: mp4Payload.subarray(start, end + 1),
          };
        }
        return {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'accept-ranges': 'bytes' },
          body: mp4Payload,
        };
      }
      if (u.pathname.includes('/archives/taglist')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `
            <html><body>
              <a href="https://www.po-kaki-to.com/archives/tag/%E3%83%86%E3%82%B9%E3%83%88/">テストタグ</a>
              <a href="https://www.po-kaki-to.com/archives/tag/ero/">エロ動画</a>
            </body></html>
          `,
        };
      }
      if (u.pathname.includes('/archives/41142.html')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `
            <html><body>
              <h1 class="entry-title">ポッカキットテスト記事41142</h1>
              <span class="entry-date">2026-12-01</span>
              <div class="post-categories"><a href="/archives/" rel="category tag">エロ</a></div>
              <div class="tag-links"><a href="https://www.po-kaki-to.com/archives/tag/ero/" rel="tag">エロ動画</a></div>
              <div class="entry-content">
                <p>本文のテスト段落です。</p>
                <img src="http://img.po-kaki-to.com/pic1.jpg" />
                <iframe src="https://f2-movie.po-kaki-to.com/movie.php?name=41142.mp4"></iframe>
                <a href="https://f2-movie.po-kaki-to.com/movie.php?name=41142.mp4">動画が見れない方はこちら</a>
              </div>
              <ul class="sp-post-shita">
                <li>
                  <a href="https://www.po-kaki-to.com/archives/41143.html">
                    <img src="https://img.po-kaki-to.com/rel1.jpg" />
                    関連記事41143
                  </a>
                </li>
              </ul>
            </body></html>
          `,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `
          <html><body>
            <div id="content">
              <div class="post">
                <h2 class="entry-title"><a href="https://www.po-kaki-to.com/archives/41142.html">ポッカキットテスト記事41142</a></h2>
                <span class="entry-date">2026-12-01</span>
                <div class="post-categories"><a href="/archives/" rel="category tag">エロ</a></div>
                <div class="entry-content">
                  <img src="https://img.po-kaki-to.com/th41142.jpg" />
                  <p>記事要約テキスト</p>
                  <a href="https://f2-movie.po-kaki-to.com/movie.php?name=41142.mp4">動画が見れない方はこちら</a>
                </div>
              </div>
            </div>
          </body></html>
        `,
      };
    }

    // 21. ASMR.one (works + tracks + Range Base64 audio)
    if (host.includes('asmr-200.com') || host.includes('asmr.one')) {
      if (u.pathname.includes('/api/works/100501')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id: 100501,
            source_id: 'RJ100501',
            title: 'テスト耳かきASMR作品',
            name: 'テストサークル',
            vas: [{ name: '声優A' }],
            tags: [{ name: '耳かき', i18n: { 'ja-jp': { name: '耳かき' } } }],
            mainCoverUrl: 'https://cdn-img.asmr-200.com/cover100501.png',
            dl_count: 4200,
            duration: 1800,
            rate_average_2dp: 4.9,
          }),
        };
      }
      if (u.pathname.includes('/api/tracks/100501')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify([
            {
              type: 'folder',
              title: 'MP3',
              children: [
                {
                  type: 'audio',
                  title: 'track01.mp3',
                  hash: '100501/0',
                  duration: 120,
                  size: 16,
                  mediaStreamUrl: 'https://api.asmr-200.com/api/media/stream/100501/0',
                },
              ],
            },
          ]),
        };
      }
      if (u.pathname.includes('/api/media/stream/100501/0')) {
        const audioPayload = Buffer.alloc(300 * 1024, 0x41);
        Buffer.from('ID3_ASMR_AUDIO_300K').copy(audioPayload);
        const rangeHeader = req.headers.Range || req.headers.range || '';
        const m = rangeHeader.match(/bytes=(\d+)-(\d+)/i);
        if (m) {
          const start = Number.parseInt(m[1], 10);
          const end = Math.min(audioPayload.length - 1, Number.parseInt(m[2], 10));
          return {
            status: 206,
            headers: {
              'content-type': 'audio/mpeg',
              'content-range': `bytes ${start}-${end}/${audioPayload.length}`,
              'accept-ranges': 'bytes',
            },
            body: audioPayload.subarray(start, end + 1),
          };
        }
        return {
          status: 200,
          headers: { 'content-type': 'audio/mpeg', 'accept-ranges': 'bytes' },
          body: audioPayload,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          works: [
            {
              id: 100501,
              source_id: 'RJ100501',
              title: 'テスト耳かきASMR作品',
              name: 'テストサークル',
              vas: [{ name: '声優A' }],
              tags: [{ name: '耳かき', i18n: { 'ja-jp': { name: '耳かき' } } }],
              mainCoverUrl: 'https://cdn-img.asmr-200.com/cover100501.png',
              dl_count: 4200,
              duration: 1800,
              rate_average_2dp: 4.9,
            },
          ],
          pagination: { currentPage: 1, pageSize: 20, totalCount: 1 },
        }),
      };
    }

    // 22. Eporner
    if (host.includes('eporner.com')) {
      if (u.pathname.includes('/api/v2/video/search')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            total_pages: 2,
            videos: [
              {
                id: 'ep123abc',
                title: 'Eporner HD テスト動画',
                url: 'https://www.eporner.com/video-ep123abc/test-video/',
                length_min: '18:45',
                default_thumb: { src: 'https://cdn-img.eporner.com/ep1.png' },
              },
            ],
          }),
        };
      }
      if (u.pathname.includes('/xhr/video/ep123abc')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            duration: 1125,
            sources: {
              mp4: {
                '1080p': { src: 'https://cdn.eporner.com/1080p.mp4', labelShort: '1080p' },
                '720p': { src: 'https://cdn.eporner.com/720p.mp4', labelShort: '720p' },
              },
            },
          }),
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `
          <html>
            <head>
              <meta property="og:title" content="Eporner HD テスト動画" />
              <meta property="og:image" content="https://cdn-img.eporner.com/ep1.png" />
            </head>
            <body>
              <script>
                EP.video.player.vid = 'ep123abc';
                EP.video.player.hash = '0123456789abcdef0123456789abcdef';
              </script>
            </body>
          </html>
        `,
      };
    }

    // 23. xHamster
    if (host.includes('xhamster.com')) {
      if (u.pathname.includes('/videos/')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `
            <html>
              <head><meta property="og:title" content="xHamster 動画詳細" /></head>
              <body>
                <script>
                  window.initials={"videoModel":{"duration":605,"tags":[{"name":"Japanese"}]},"xplayerSettings":{"sources":{"hls":{"h264":{"url":"https://cdn.xhamster.com/master.m3u8"}}}}};
                </script>
              </body>
            </html>
          `,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `
          <html><body>
            <script>
              window.initials={"layoutPage":{"videoThumbProps":[{"id":555,"title":"xHamster テスト動画","pageURL":"https://jp.xhamster.com/videos/test-xh-555","thumbURL":"https://cdn-img.xhamster.com/xh555.png","duration":605}]}};
            </script>
          </body></html>
        `,
      };
    }

    // 24. Rule34Video
    if (host.includes('rule34video.com')) {
      if (u.pathname.includes('/video/88801/')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `
            <html>
              <head><meta property="og:image" content="https://cdn-img.rule34video.com/r34p.png" /></head>
              <body>
                <h1>3D アニメテスト作品</h1>
                <script>var v="https://rule34video.com/get_file/1/abc/88801_720p.mp4";</script>
              </body>
            </html>
          `,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `
          <html><body>
            <div class="item thumb">
              <a href="https://rule34video.com/video/88801/test-3d/" title="3D アニメテスト作品">
                <img data-original="https://cdn-img.rule34video.com/r34.png" />
              </a>
              <div class="time">03:15</div>
            </div>
          </body></html>
        `,
      };
    }

    // 25. Twidouga
    if (host.includes('twidouga.net')) {
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `
          <html><body>
            <div class="rank-item" data-id="1" data-video="https://video.twimg.com/ext_tw_video/999/pu/vid/720x1280/sample.mp4" data-image="https://cdn-img.twidouga.net/t1.png" data-url="https://x.com/user/status/999">
              <img src="https://cdn-img.twidouga.net/t1.png" />
            </div>
          </body></html>
        `,
      };
    }

    // 26. RedGIFs
    if (host.includes('redgifs.com')) {
      if (u.pathname.includes('/v2/auth/temporary')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: 'mock_redgifs_guest_jwt' }),
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          pages: 3,
          gifs: [
            {
              id: 'rgtest001',
              description: 'RedGIFs 縦ループテスト',
              duration: 12.4,
              hasAudio: true,
              likes: 320,
              userName: 'creatorA',
              tags: ['anime', 'loop'],
              urls: {
                hd: 'https://media.redgifs.com/RgTest001.mp4',
                sd: 'https://media.redgifs.com/RgTest001-mobile.mp4',
                poster: 'https://cdn-img.redgifs.com/RgTest001-poster.png',
              },
            },
          ],
        }),
      };
    }

    // 27. Booru (Xbooru & Yande.re)
    if (host.includes('xbooru.com') || host.includes('yande.re')) {
      const tagParam = u.searchParams.get('tags') || '';
      if (tagParam.includes('emptyzero')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: '',
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([
          {
            id: 7001,
            tags: 'maid stockings',
            rating: host.includes('yande.re') ? 'e' : 'explicit',
            width: 1200,
            height: 1600,
            score: 88,
            source: host.includes('yande.re') ? 'https://www.pixiv.net/artworks/990011' : '',
            preview_url: `https://cdn-img.${host.includes('yande.re') ? 'yande.re' : 'xbooru.com'}/prev7001.png`,
            sample_url: `https://img.xbooru.com/sample7001.png`,
            file_url: `https://img.xbooru.com/full7001.gif`,
          },
        ]),
      };
    }

    // 28. nhentai
    if (host.includes('nhentai.net')) {
      if (u.pathname.includes('/api/v2/galleries/450001')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id: 450001,
            title: { japanese: 'nhentai テスト同人誌', english: 'nhentai Test' },
            tags: [{ name: 'japanese', type: 'language' }, { name: 'sensei', type: 'artist' }],
            pages: [{ path: 'galleries/99001/1.png' }, { path: 'galleries/99001/2.png' }],
          }),
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          num_pages: 5,
          result: [
            {
              id: 450001,
              japanese_title: 'nhentai テスト同人誌',
              thumbnail: 'galleries/99001/thumb.png',
              num_pages: 2,
              num_favorites: 150,
            },
          ],
        }),
      };
    }

    // 29. E-Hentai
    if (host.includes('e-hentai.org')) {
      if (u.pathname.startsWith('/s/')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: '<html><body><img id="img" src="https://cdn-img.ehgt.org/page1.png" /></body></html>',
        };
      }
      if (u.pathname.includes('/g/300001/')) {
        const ehPage = u.searchParams.get('p') || '0';
        if (ehPage === '1') {
          return {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            body: `
              <html><body>
                <h1 id="gj">E-Hentai テストCG集</h1>
                <div id="gdt"><a href="https://e-hentai.org/s/2222222222/300001-9">9</a></div>
              </body></html>
            `,
          };
        }
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `
            <html><body>
              <h1 id="gj">E-Hentai テストCG集</h1>
              <div id="taglist"><table><tr><td class="tc">artist:</td><td><a>cg_artist</a></td></tr></table></div>
              <table class="ptt"><tr><td><a href="https://e-hentai.org/g/300001/abcdef1234/?p=1">2</a></td></tr></table>
              <div id="gdt"><a href="https://e-hentai.org/s/1111111111/300001-1">1</a></div>
            </body></html>
          `,
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `
          <html><body>
            <table class="itg">
              <tr>
                <td><div class="cn">Artist CG</div></td>
                <td class="glthumb"><img data-src="https://cdn-img.e-hentai.org/eh300001.png" /></td>
                <td><a href="https://e-hentai.org/g/300001/abcdef1234/"><div class="glink">E-Hentai テストCG集</div></a></td>
              </tr>
            </table>
          </body></html>
        `,
      };
    }

    // 30. Long R18 Novel + Pixiv R-18 Illusts
    if (host.includes('pixiv.net')) {
      if (u.pathname.includes('/touch/ajax/illust/details')) {
        const pid = u.searchParams.get('illust_id') || '990011';
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            error: false,
            body: {
              illust_details: {
                id: pid,
                title: 'Pixiv R18 テストイラスト',
                comment: 'テストコメント',
                user_id: '55501',
                author_details: { user_name: 'ピクシブ絵師' },
                x_restrict: '1',
                page_count: '2',
                width: 1200,
                height: 1600,
                bookmark_user_total: 420,
                url: 'https://i.pximg.net/c/600x1200_90/img-master/img/2026/01/01/990011_p0_master1200.jpg',
                url_s: 'https://i.pximg.net/c/250x250_80_a2/img-master/img/2026/01/01/990011_p0_square1200.jpg',
                url_big: 'https://i.pximg.net/img-original/img/2026/01/01/990011_p0.png',
                tags: ['R-18', 'オリジナル'],
                manga_a: [
                  {
                    url: 'https://i.pximg.net/c/1200x1200/img-master/img/2026/01/01/990011_p0_master1200.jpg',
                    url_big: 'https://i.pximg.net/img-original/img/2026/01/01/990011_p0.png',
                  },
                  {
                    url: 'https://i.pximg.net/c/1200x1200/img-master/img/2026/01/01/990011_p1_master1200.jpg',
                    url_big: 'https://i.pximg.net/img-original/img/2026/01/01/990011_p1.png',
                  },
                ],
              },
            },
          }),
        };
      }
      if (u.pathname.includes('/ajax/search/artworks/')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            error: false,
            body: {
              illustManga: {
                total: 1,
                data: [
                  {
                    id: '990022',
                    title: '検索テストR18',
                    userId: '55502',
                    userName: '検索絵師',
                    url: 'https://i.pximg.net/c/250x250_80_a2/img-master/img/2026/01/01/990022_p0_square1200.jpg',
                    tags: ['R-18'],
                    xRestrict: 1,
                    pageCount: 1,
                    width: 1000,
                    height: 1400,
                  },
                ],
              },
            },
          }),
        };
      }
      if (u.pathname.includes('/ajax/novel/series_content/')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            body: {
              page: {
                seriesContents: [
                  { id: '9001', title: '第1話 序章' },
                  { id: '9002', title: '第2話 展開' },
                ],
              },
            },
          }),
        };
      }
      if (u.pathname.includes('/ajax/novel/9001')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            body: {
              id: '9001',
              title: '第1話 序章',
              userName: 'ピクシブ作者',
              content: '本文の第一段落です。[newpage]次ページの本文です。',
              seriesNavData: { seriesId: '8001', title: '長編テストシリーズ' },
              tags: { tags: [{ tag: 'R-18' }] },
            },
          }),
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          body: {
            novel: {
              total: 1,
              data: [
                {
                  id: '9001',
                  title: '長編テスト小説',
                  userName: 'ピクシブ作者',
                  description: 'あらすじテスト',
                  tags: ['R-18', '純愛'],
                  seriesId: '8001',
                  seriesTitle: '長編テストシリーズ',
                  textCount: 12000,
                },
              ],
            },
          },
        }),
      };
    }

    if (host.includes('kakuyomu.jp')) {
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `
          <html><body>
            <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
              props: {
                pageProps: {
                  __APOLLO_STATE__: {
                    'UserAccount:1': { name: 'kakuyomu_user', activityName: 'カクヨム作家' },
                    'Work:168001': {
                      id: '168001',
                      title: 'カクヨム連載小説',
                      author: { __ref: 'UserAccount:1' },
                      tagLabels: ['恋愛', '長編'],
                      publicEpisodeCount: 12,
                      totalCharacterCount: 54000,
                      catchphrase: '連載テストあらすじ',
                    },
                  },
                },
              },
            })}</script>
          </body></html>
        `,
      };
    }

    return {
      status: 404,
      headers: { 'content-type': 'text/plain' },
      body: `Unmocked URL: ${req.url}`,
    };
  };
}

// =========================================================================
// Test Definitions
// =========================================================================

test('1. Build artifacts integrity & exact UI/copy preservation', () => {
  const manifestPath = path.join(ROOT_DIR, 'gas/appsscript.json');
  const codeGsPath = path.join(ROOT_DIR, 'gas/Code.gs');
  const indexHtmlPath = path.join(ROOT_DIR, 'gas/Index.html');

  assert.ok(fs.existsSync(manifestPath), 'gas/appsscript.json missing');
  assert.ok(fs.existsSync(codeGsPath), 'gas/Code.gs missing');
  assert.ok(fs.existsSync(indexHtmlPath), 'gas/Index.html missing');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.runtimeVersion, 'V8');
  assert.equal(manifest.webapp.access, 'ANYONE_ANONYMOUS');

  const html = fs.readFileSync(indexHtmlPath, 'utf8');
  assert.ok(!/src=["']\/?assets\//i.test(html), 'Found uninlined /assets/ script in Index.html');
  assert.ok(!/href=["']\/?assets\//i.test(html), 'Found uninlined /assets/ link in Index.html');
  assert.ok(html.includes('<title>中学・学習サイト — 5教科 要点まとめ・一問一答・確認テスト</title>'));

  // Ensure all 15 site names and exact UI labels survived untouched
  for (const label of [
    '中学・学習サイト',
    'MissAV',
    'XVideos',
    'Jable.tv',
    'XSZ-AV',
    'Twrank',
    'Pornhub',
    'njavtv',
    'momon-ga',
    'Hitomi.la',
    'NukiBooks',
    'MangaRaw',
    'ぱしゃりずむ',
    'エロプル',
    'ポッカキット',
    '匿名文セ',
    'エチケン',
    'min-h',
    'おかず共有',
    'ASMR.one',
    'Rule34Video',
    'Eporner',
    'xHamster',
    'Twidouga',
    'RedGIFs',
    'nhentai',
    'E-Hentai',
    'Pixiv R-18',
    '長編R18小説',
  ]) {
    assert.ok(html.includes(label), `Missing exact UI label "${label}" in gas/Index.html`);
  }
  assert.ok(!html.includes('どこでもエロゲーム'), 'どこでもエロゲーム should be removed from gas/Index.html');

  const codeGs = fs.readFileSync(codeGsPath, 'utf8');
  for (const fn of [
    'function doGet(',
    'function doPost(',
    'function gasApiDispatch(',
    'function gasProxyImageBase64(',
    'function gasProxyImagesBatch(',
    'function gasHlsProxy(',
    'function gasFetchBinaryBase64(',
  ]) {
    assert.ok(codeGs.includes(fn), `Missing top-level Apps Script entrypoint: ${fn}`);
  }

  const hiddenOrControlRe =
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u0600-\u0605\u061C\u115F\u1160\u17B4\u17B5\u180E\u2000-\u200F\u2028-\u202F\u205F-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFF\u{E0000}-\u{E007F}\p{Cf}]/u;
  assert.ok(!hiddenOrControlRe.test(codeGs), 'gas/Code.gs contains hidden/bidi/control Unicode');
  assert.ok(!hiddenOrControlRe.test(html), 'gas/Index.html contains hidden/bidi/control Unicode');
});

test('2. doGet HTML output, doGet JSON API mode, and doPost JSON dispatch', () => {
  const sim = new GasSimulatorEnvironment();

  const htmlOut = sim.invoke<{
    getTitle(): string;
    getXFrameOptionsMode(): string;
    getContent(): string;
  }>('doGet', { parameter: {} });

  assert.equal(
    htmlOut.getTitle(),
    '中学・学習サイト — 5教科 要点まとめ・一問一答・確認テスト',
  );
  assert.equal(htmlOut.getXFrameOptionsMode(), 'ALLOWALL');
  assert.ok(htmlOut.getContent().includes('<!doctype html>'));

  const apiGetOut = sim.invoke<{ getContent(): string }>('doGet', {
    parameter: { api: '1', path: '/api/health' },
  });
  assert.equal(JSON.parse(apiGetOut.getContent()).ok, true);

  const postOut = sim.invoke<{ getContent(): string }>('doPost', {
    postData: { contents: JSON.stringify({ method: 'GET', path: '/api/health' }) },
  });
  assert.equal(JSON.parse(postOut.getContent()).ok, true);
});

test('3. Auth PBKDF2 login, stateless cross-VM token verification, 401 & 429 rate-limit', () => {
  const pw = 'streamlens-sim-pass-2026';
  const sim = new GasSimulatorEnvironment({
    initialScriptProperties: {
      APP_PASSWORD_HASH: makeTestPasswordHash(pw),
    },
  });

  // Unauthenticated access -> 401
  const unauth = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/genres?site=njavtv',
  });
  assert.equal(unauth.status, 401);

  // Wrong password -> 401
  const bad = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/auth/login',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wrong' }),
    ip: '203.0.113.9',
  });
  assert.equal(bad.status, 401);

  // Valid login -> token, then verify in brand new VM context via PropertiesService SESSION_SECRET
  const token = loginInSim(sim, pw);
  const verified = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/auth/verify',
    headers: authHeader(token),
  });
  assert.equal(verified.status, 200);
  assert.equal(verified.json.ok, true);

  // Rate-limit -> 12th attempt triggers 429
  for (let i = 0; i < 12; i++) {
    sim.invokeRpc<ApiResult>('gasApiDispatch', {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
      ip: '203.0.113.55',
    });
  }
  const throttled = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/auth/login',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: pw }),
    ip: '203.0.113.55',
  });
  assert.equal(throttled.status, 429);
});

test('4. CacheService >100KB chunking, >250 char key hashing, ?refresh=1, and skipCache on empty', () => {
  const state = {
    njavCalls: 0,
    hkenSolved: false,
    cfSolved: false,
    failNukibooks: false,
    pashalismEmpty: true,
    bigListCount: 240,
  };
  const pw = 'cache-test-pw';
  const sim = new GasSimulatorEnvironment({
    initialScriptProperties: {
      APP_PASSWORD_HASH: makeTestPasswordHash(pw),
      FLARESOLVERR_URL: 'https://solver.example.test/v1',
    },
    upstreamHandler: createComprehensiveMockUpstream(state),
  });
  const token = loginInSim(sim, pw);

  // 4a. Long search query (>250 chars) + large payload (>100KB) chunks across CacheService
  const longQuery = 'longquery_'.repeat(30);
  const r1 = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/search?q=${encodeURIComponent(longQuery)}`,
    headers: authHeader(token),
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.ok, true);
  assert.equal(r1.json.cached, false);
  assert.ok(r1.bodyText.length > 105 * 1024, `Expected >105KB payload, got ${r1.bodyText.length}`);

  const cacheSnapshot = sim.getCacheSnapshot();
  assert.ok(
    Array.from(cacheSnapshot.keys()).some((k) => k.includes('__chunk_meta')),
    'Expected >100KB CacheService entry to be chunked',
  );

  // Second invocation hits chunked CacheService in a fresh VM without touching upstream!
  const prevCalls = state.njavCalls;
  const r2 = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/search?q=${encodeURIComponent(longQuery)}`,
    headers: authHeader(token),
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.cached, true);
  assert.equal(r2.json.videos.length, r1.json.videos.length);
  assert.equal(r2.json.videos[0]?.code, r1.json.videos[0]?.code);
  assert.equal(state.njavCalls, prevCalls, 'Cache hit should not call upstream');

  // ?refresh=1 bypasses cache
  const r3 = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/search?q=${encodeURIComponent(longQuery)}&refresh=1`,
    headers: authHeader(token),
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.json.cached, false);
  assert.equal(state.njavCalls, prevCalls + 1);

  // 4b. Empty list result must skipCache
  const p1 = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/pashalism/list?page=1',
    headers: authHeader(token),
  });
  assert.equal(p1.status, 200);
  assert.equal(p1.json.items.length, 0);

  state.pashalismEmpty = false;
  const p2 = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/pashalism/list?page=1',
    headers: authHeader(token),
  });
  assert.equal(p2.status, 200);
  assert.equal(p2.json.cached, false);
  assert.equal(p2.json.items.length, 1, 'Empty result should not have been cached');
});

test('5. All 16 sites, details, fallbacks, Base64 thumbnails, and forbidden header check', () => {
  const state = {
    njavCalls: 0,
    hkenSolved: false,
    cfSolved: false,
    failNukibooks: false,
    pashalismEmpty: false,
    bigListCount: 0,
  };
  const pw = 'all-sites-pw';
  const sim = new GasSimulatorEnvironment({
    initialScriptProperties: {
      APP_PASSWORD_HASH: makeTestPasswordHash(pw),
    },
    upstreamHandler: createComprehensiveMockUpstream(state),
  });
  const token = loginInSim(sim, pw);
  const hdrs = authHeader(token);

  // 1. njavtv
  const njavGenres = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/genres?site=njavtv',
    headers: hdrs,
  });
  assert.equal(njavGenres.json.ok, true);
  assert.ok(njavGenres.json.genres.length > 0);

  // 2. MissAV (Recombee + curated genres + Base64 thumbnails)
  const missav = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/missav/browse?mode=genres&page=1',
    headers: hdrs,
  });
  assert.equal(missav.json.ok, true);
  assert.ok(missav.json.videos.length > 0);
  assert.ok(String(missav.json.videos[0].thumbnail).startsWith('data:image/png;base64,'));

  // 3. XVideos
  const xv = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/xvideos/list?page=1',
    headers: hdrs,
  });
  assert.equal(xv.json.ok, true);
  assert.equal(xv.json.videos.length, 1);

  // 4. Jable (RSS fallback when HTML is 403)
  const jable = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/jable/list?page=1',
    headers: hdrs,
  });
  assert.equal(jable.json.ok, true);
  assert.equal(jable.json.videos.length, 1);

  // 5. XSZ-AV
  const xszav = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/xszav/list?page=1',
    headers: hdrs,
  });
  assert.equal(xszav.json.ok, true);
  assert.equal(xszav.json.videos.length, 1);

  // 6. Pornhub
  const ph = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/pornhub/list?page=1',
    headers: hdrs,
  });
  assert.equal(ph.json.ok, true);
  assert.equal(ph.json.videos.length, 1);

  // 7. momon-ga (momon-ga.la primary + momonga-km.com backward compatibility)
  const momo = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/momon-ga/list?category=latest&page=1',
    headers: hdrs,
  });
  assert.equal(momo.json.ok, true);
  assert.equal(momo.json.items.length, 1);
  assert.equal(momo.json.items[0].title, 'モモンガ最新同人');
  assert.equal(momo.json.pagination.hasNext, true);
  assert.ok(String(momo.json.items[0].thumbnail).startsWith('data:image/png;base64,'));

  const momoDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/momon-ga/detail?url=https://momon-ga.la/fanzine/mo4401578/',
    headers: hdrs,
  });
  assert.equal(momoDetail.json.ok, true);
  assert.equal(momoDetail.json.manga.title, 'モモンガ最新同人');
  assert.equal(momoDetail.json.manga.referer, 'https://momon-ga.la/');
  assert.equal(momoDetail.json.manga.pageUrls.length, 2);
  assert.ok(momoDetail.json.manga.pageUrls[0].includes('z3.momon-ga.me/galleries/4401578/1.webp'));
  assert.ok(momoDetail.json.manga.pageUrls[1].includes('z3.momon-ga.me/galleries/4401578/2.webp'));

  // Backward compatibility check for momonga-km.com detail URLs
  const momoKmDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/momon-ga/detail?url=https://momonga-km.com/d_850360/',
    headers: hdrs,
  });
  assert.equal(momoKmDetail.json.ok, true);
  assert.equal(momoKmDetail.json.manga.title, 'テスト作品名');
  assert.equal(momoKmDetail.json.manga.referer, 'https://momonga-km.com/');
  assert.equal(momoKmDetail.json.manga.pageUrls.length, 3);

  // 8. Hitomi.la (.nozomi binary big-endian + galleries/*.js + gg.js)
  const hitomi = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/hitomi/list?language=japanese&page=1',
    headers: hdrs,
  });
  assert.equal(hitomi.json.ok, true);
  assert.equal(hitomi.json.items.length, 2);

  const hitomiDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/hitomi/detail?id=200001',
    headers: hdrs,
  });
  assert.equal(hitomiDetail.json.ok, true);
  assert.equal(hitomiDetail.json.manga.pageUrls.length, 1);

  // 9. NukiBooks list + detail
  const nuki = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/nukibooks/list?page=1',
    headers: hdrs,
  });
  assert.equal(nuki.json.ok, true);
  assert.equal(nuki.json.items.length, 1);

  const nukiDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/nukibooks/detail?url=https://nukibooks.com/articles/5001/',
    headers: hdrs,
  });
  assert.equal(nukiDetail.json.ok, true);
  assert.equal(nukiDetail.json.manga.pageUrls.length, 2);

  // 10. MangaRaw list + manga + detail
  const mrawList = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/mangaraw/list?page=1&includeGenres=1',
    headers: hdrs,
  });
  assert.equal(mrawList.json.ok, true);
  assert.equal(mrawList.json.items.length, 1);
  assert.equal(mrawList.json.genres.length, 1);

  const mrawManga = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/mangaraw/manga?id=777',
    headers: hdrs,
  });
  assert.equal(mrawManga.json.ok, true);
  assert.equal(mrawManga.json.manga.chapters.length, 1);

  const mrawDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/mangaraw/detail?chapterId=77701',
    headers: hdrs,
  });
  assert.equal(mrawDetail.json.ok, true);
  assert.equal(mrawDetail.json.manga.initialImages.length, 2);

  // 11. Pashalism
  const pasha = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/pashalism/list?page=1',
    headers: hdrs,
  });
  assert.equal(pasha.json.ok, true);
  assert.equal(pasha.json.items.length, 1);

  // 12. Eropuru
  const eropuru = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/eropuru/list?page=1',
    headers: hdrs,
  });
  assert.equal(eropuru.json.ok, true);
  assert.equal(eropuru.json.items.length, 1);

  // 13. h-ken
  const hken = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/hken/list?page=1',
    headers: hdrs,
  });
  assert.equal(hken.json.ok, true);
  assert.equal(hken.json.items.length, 1);

  const hkenDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/hken/detail?url=https://www.h-ken.net/txt/contents/88/',
    headers: hdrs,
  });
  assert.equal(hkenDetail.json.ok, true);
  assert.ok(hkenDetail.json.novel.blocks.length >= 2);

  // 15. min-h
  const minh = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/minh/list?page=1',
    headers: hdrs,
  });
  assert.equal(minh.json.ok, true);
  assert.equal(minh.json.items.length, 1);

  const minhDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/minh/detail?url=https://min-h.com/story/44/',
    headers: hdrs,
  });
  assert.equal(minhDetail.json.ok, true);
  assert.equal(minhDetail.json.novel.blocks.length, 2);

  // 16. Video extraction + batch manga pages + HLS variants
  const videoRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/video?site=missav&slug=ssis-001',
    headers: hdrs,
  });
  assert.equal(videoRes.json.ok, true);
  assert.ok(videoRes.json.video.streams.length > 0);

  const batchPages = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/manga/pages',
    headers: { 'Content-Type': 'application/json', ...hdrs },
    body: JSON.stringify({
      urls: ['https://cdn-img.momon-ga.com/p1.png'],
      referer: 'https://momon-ga.com/',
    }),
  });
  assert.equal(batchPages.json.ok, true);
  assert.ok(batchPages.json.images[0].base64.startsWith('data:image/png;base64,'));

  const variantsRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/hls-variants?url=${encodeURIComponent('https://surrit.com/abc-123/playlist.m3u8')}`,
    headers: hdrs,
  });
  assert.equal(variantsRes.json.ok, true);
  assert.equal(variantsRes.json.variants.length, 2);
});

test('6. gasProxyImageBase64 & gasHlsProxy manifest rewrite + disguised PNG TS strip', () => {
  const state = {
    njavCalls: 0,
    hkenSolved: false,
    cfSolved: false,
    failNukibooks: false,
    pashalismEmpty: false,
    bigListCount: 0,
  };
  const sim = new GasSimulatorEnvironment({
    upstreamHandler: createComprehensiveMockUpstream(state),
  });

  const imgDto = sim.invokeRpc<{ ok: boolean; dataUrl: string }>(
    'gasProxyImageBase64',
    'https://cdn-img.hitomi.la/1.png',
  );
  assert.equal(imgDto.ok, true);
  assert.ok(imgDto.dataUrl.startsWith('data:image/png;base64,'));

  // Verify Referer header mapping for Hitomi
  const imgCall = sim.upstreamCallLog.find((c) => c.url.includes('cdn-img.hitomi.la'));
  assert.equal(imgCall?.headers.Referer, 'https://hitomi.la/');

  // Master playlist rewrite
  const m3u8Master = sim.invokeRpc<{ ok: boolean; isM3u8: boolean; bodyText: string }>(
    'gasHlsProxy',
    { url: 'https://surrit.com/abc-123/playlist.m3u8' },
  );
  assert.equal(m3u8Master.ok, true);
  assert.equal(m3u8Master.isM3u8, true);
  assert.ok(m3u8Master.bodyText.includes('/api/hls-proxy?url=https%3A%2F%2Fsurrit.com%2Fabc-123%2F720p%2Fvideo.m3u8'));

  // Media playlist rewrite (AES key URI & segment URI)
  const m3u8Media = sim.invokeRpc<{ ok: boolean; isM3u8: boolean; bodyText: string }>(
    'gasHlsProxy',
    { url: 'https://surrit.com/abc-123/720p/video.m3u8' },
  );
  assert.equal(m3u8Media.ok, true);
  assert.ok(
    m3u8Media.bodyText.includes('URI="/api/hls-proxy?url=https%3A%2F%2Fsurrit.com%2Fabc-123%2F720p%2Fenc.key'),
  );
  assert.ok(
    m3u8Media.bodyText.includes('/api/hls-proxy?url=https%3A%2F%2Fsurrit.com%2Fabc-123%2F720p%2Fseg0.jpeg'),
  );

  // Disguised PNG header before TS sync byte 0x47 -> stripped cleanly!
  const seg = sim.invokeRpc<{
    ok: boolean;
    contentType: string;
    bodyBase64: string;
  }>('gasHlsProxy', { url: 'https://surrit.com/abc-123/720p/seg0.jpeg' });
  assert.equal(seg.ok, true);
  assert.equal(seg.contentType, 'video/mp2t');
  const decoded = Buffer.from(seg.bodyBase64, 'base64');
  assert.equal(decoded[0], 0x47);
  assert.equal(decoded.length, 564);

  // Magic-byte sniffing when Content-Type is application/octet-stream
  const sniffedImg = sim.invokeRpc<{ ok: boolean; dataUrl: string }>(
    'gasProxyImageBase64',
    'https://octet-img.example/bin',
  );
  assert.equal(sniffedImg.ok, true);
  assert.ok(sniffedImg.dataUrl.startsWith('data:image/jpeg;base64,'));

  // /api/image-proxy JSON route in gasApiDispatch
  const apiImgProxy = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/image-proxy?url=${encodeURIComponent('https://octet-img.example/bin')}`,
  });
  assert.equal(apiImgProxy.status, 200);
  assert.ok(String(apiImgProxy.json.dataUrl).startsWith('data:image/jpeg;base64,'));

  // 206 Range forwarding in gasHlsProxy
  const rangeRes = sim.invokeRpc<{
    ok: boolean;
    status: number;
    contentRange?: string;
    bodyBase64?: string;
  }>('gasHlsProxy', {
    url: 'https://mp4-range.example/video.mp4',
    range: 'bytes=0-3',
  });
  assert.equal(rangeRes.ok, true);
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.contentRange, 'bytes 0-3/16');
  assert.equal(Buffer.from(rangeRes.bodyBase64 || '', 'base64').toString('utf8'), '0123');

  // Batched parallel image proxy RPC
  const batchImgs = sim.invokeRpc<{ ok: boolean; results: Record<string, string> }>(
    'gasProxyImagesBatch',
    ['https://cdn-img.hitomi.la/1.png', 'https://octet-img.example/bin'],
  );
  assert.equal(batchImgs.ok, true);
  assert.ok(batchImgs.results['https://cdn-img.hitomi.la/1.png']?.startsWith('data:image/png;base64,'));
  assert.ok(batchImgs.results['https://octet-img.example/bin']?.startsWith('data:image/jpeg;base64,'));
});

test('7. FlareSolverr 403 challenge solve & cf_v1 persistence across VM invocations', () => {
  const state = {
    njavCalls: 0,
    hkenSolved: false,
    cfSolved: false,
    failNukibooks: false,
    pashalismEmpty: false,
    bigListCount: 0,
  };
  const pw = 'cf-test-pw';
  const sim = new GasSimulatorEnvironment({
    initialScriptProperties: {
      APP_PASSWORD_HASH: makeTestPasswordHash(pw),
    },
    upstreamHandler: createComprehensiveMockUpstream(state),
  });
  const token = loginInSim(sim, pw);

  // Without FlareSolverr -> returns cloudflareBlocked: true
  const blocked = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/twrank/list?period=daily&page=1',
    headers: authHeader(token),
  });
  assert.equal(blocked.json.ok, false);
  assert.equal(blocked.json.cloudflareBlocked, true);

  // With FlareSolverr header -> solves & stores cf_clearance in GasScriptCache
  const solved = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/twrank/list?period=daily&page=1&refresh=1',
    headers: {
      ...authHeader(token),
      'x-flaresolverr-url': 'https://solver.example.test/v1',
    },
  });
  assert.equal(solved.json.ok, true, `Expected solver to succeed: ${solved.bodyText}`);
  assert.equal(solved.json.videos.length, 1);

  // Fresh page (page=2) WITHOUT solver header succeeds using persisted cf_clearance!
  const solverCallsBefore = sim.upstreamCallLog.filter((c) =>
    c.url.includes('solver.example.test'),
  ).length;
  const page2 = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/twrank/list?period=daily&page=2',
    headers: authHeader(token),
  });
  assert.equal(page2.json.ok, true);
  assert.equal(page2.json.videos.length, 1);
  const solverCallsAfter = sim.upstreamCallLog.filter((c) =>
    c.url.includes('solver.example.test'),
  ).length;
  assert.equal(solverCallsAfter, solverCallsBefore);
});

test('8. SSRF protection blocks localhost, private IPs, metadata IPs, and non-HTTP schemes', () => {
  const dangerous = [
    'http://127.0.0.1/secret',
    'https://localhost/admin',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/internal',
    'https://[::1]/loopback',
    'ftp://example.com/file',
  ];
  const sim = new GasSimulatorEnvironment();

  for (const target of dangerous) {
    const imgRes = sim.invokeRpc<{ ok: boolean }>('gasProxyImageBase64', target);
    assert.equal(imgRes.ok, false, `Expected gasProxyImageBase64 to block ${target}`);

    const hlsRes = sim.invokeRpc<{ ok: boolean; status: number }>('gasHlsProxy', {
      url: target,
    });
    assert.equal(hlsRes.ok, false, `Expected gasHlsProxy to block ${target}`);
    assert.equal(hlsRes.status, 400);
  }
});

test('9. Polyfills: GasURL opaque data: URLs, dot-segment normalization, default ports & GasBuffer', async () => {
  const vm = await import('node:vm');
  const codeGs = fs.readFileSync(path.join(ROOT_DIR, 'gas/Code.gs'), 'utf8');
  const sandbox: Record<string, unknown> = {
    Logger: { log: () => {} },
    console: { log: () => {}, warn: () => {}, error: () => {} },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(codeGs, ctx, { filename: 'gas/Code.gs' });

  const UrlCtor = ctx.URL as new (input: string, base?: string) => {
    protocol: string;
    host: string;
    port: string;
    pathname: string;
    href: string;
    toString(): string;
  };
  const BufCtor = ctx.Buffer as {
    from(input: string | number[], enc?: string): Uint8Array & {
      toString(enc?: string): string;
      readUInt16BE(off?: number): number;
      writeUInt16BE(val: number, off?: number): number;
      includes(val: string | number): boolean;
    };
    alloc(len: number): Uint8Array & {
      writeUInt16BE(val: number, off?: number): number;
      readUInt16BE(off?: number): number;
    };
  };

  // Opaque data: URL resolved with base must preserve data: URI
  const dataUrl = new UrlCtor('data:image/png;base64,abc', 'https://example.com/a/b');
  assert.equal(dataUrl.protocol, 'data:');
  assert.equal(dataUrl.toString(), 'data:image/png;base64,abc');

  // Dot-segments + default port stripping
  const normUrl = new UrlCtor('../seg/0.ts', 'https://cdn.example.com:443/hls/720p/video.m3u8');
  assert.equal(normUrl.port, '');
  assert.equal(normUrl.host, 'cdn.example.com');
  assert.equal(normUrl.toString(), 'https://cdn.example.com/hls/seg/0.ts');

  const httpDefaultPort = new UrlCtor('http://example.org:80/foo/../bar');
  assert.equal(httpDefaultPort.port, '');
  assert.equal(httpDefaultPort.toString(), 'http://example.org/bar');

  // GasBuffer binary helpers
  const b = BufCtor.alloc(4);
  b.writeUInt16BE(0x1234, 0);
  assert.equal(b.readUInt16BE(0), 0x1234);
  assert.equal(BufCtor.from('hello world').includes('world'), true);
});

test('10. GAS Simulator Runtime: Cache isolation, TTL=0 clamp, PropertiesService, fetchAll string URLs, Charset & signed payloads', () => {
  const capturedPayloads: Array<{ url: string; payload: unknown }> = [];
  const sim = new GasSimulatorEnvironment({
    upstreamHandler: (req) => {
      capturedPayloads.push({ url: req.url, payload: req.payload });
      return {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: `ok:${req.url}`,
      };
    },
  });

  sim.setCodeGs(`
    function verifyRuntime() {
      var sc = CacheService.getScriptCache();
      var uc = CacheService.getUserCache();
      sc.put('shared-key', 'script-val', 0);
      uc.put('shared-key', 'user-val', 60);

      var sp = PropertiesService.getScriptProperties();
      sp.setProperties({ A: '1', B: '2' });
      var keysBefore = sp.getKeys().slice().sort();
      sp.setProperties({ C: '3' }, true);
      var propsAfter = sp.getProperties();
      sp.deleteAllProperties();
      var keysAfterDelete = sp.getKeys();

      var batch = UrlFetchApp.fetchAll([
        'https://198.51.100.1/one',
        { url: 'https://198.51.100.1/two', method: 'post', payload: [-128, 65, 66] }
      ]);

      var asciiBlob = Utilities.newBlob('hello');
      console.info('info-msg');
      console.debug('debug-msg');
      console.time('t1');
      console.timeEnd('t1');

      return {
        scriptVal: sc.get('shared-key'),
        userVal: uc.get('shared-key'),
        keysBefore: keysBefore,
        propsAfter: propsAfter,
        keysAfterDelete: keysAfterDelete,
        b0: batch[0].getContentText(),
        b1Status: batch[1].getResponseCode(),
        usAscii: Utilities.Charset.US_ASCII,
        iso88591: Utilities.Charset.ISO_8859_1,
        blobText: asciiBlob.getDataAsString(Utilities.Charset.ISO_8859_1)
      };
    }
  `);

  const out = sim.invoke<{
    scriptVal: string;
    userVal: string;
    keysBefore: string[];
    propsAfter: Record<string, string>;
    keysAfterDelete: string[];
    b0: string;
    b1Status: number;
    usAscii: string;
    iso88591: string;
    blobText: string;
  }>('verifyRuntime');

  assert.equal(out.scriptVal, 'script-val');
  assert.equal(out.userVal, 'user-val');
  assert.equal(sim.getCacheSnapshot().get('shared-key'), 'script-val');
  assert.deepEqual(out.keysBefore, ['A', 'B']);
  assert.deepEqual(out.propsAfter, { C: '3' });
  assert.deepEqual(out.keysAfterDelete, []);
  assert.equal(out.b0, 'ok:https://198.51.100.1/one');
  assert.equal(out.b1Status, 200);
  assert.deepEqual(Array.from(capturedPayloads[1].payload as number[]), [-128, 65, 66]);
  assert.equal(out.usAscii, 'US_ASCII');
  assert.equal(out.iso88591, 'ISO_8859_1');
  assert.equal(out.blobText, 'hello');
  assert.ok(sim.getLogs().some((l) => l.includes('[INFO] info-msg')));
  assert.ok(sim.getLogs().some((l) => l.includes('t1:')));
});

test('11. GAS Simulator HTTP Server: HTML bridge, GET ?api=1 JSON, /__gas_rpc batch & /doPost text/plain', async () => {
  const { createGasSimApp } = await import('../gas-sim/server.ts');
  const sim = new GasSimulatorEnvironment({
    upstreamHandler: (req) => {
      if (req.url === 'https://198.51.100.1/a.png') {
        return {
          status: 200,
          headers: { 'content-type': 'image/png' },
          body: TINY_PNG,
        };
      }
      return { status: 404, headers: { 'content-type': 'text/plain' }, body: 'not found' };
    },
  });
  const { app } = createGasSimApp({ env: sim });
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    // 1. HTML entry injects __gas_rpc client bridge into <head>
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('/__gas_rpc'));

    // 2. GET /?api=1&path=/api/health returns ContentService JSON cleanly (not HTML)
    const apiGetRes = await fetch(`${base}/?api=1&path=${encodeURIComponent('/api/health')}`);
    assert.equal(apiGetRes.status, 200);
    assert.ok((apiGetRes.headers.get('content-type') || '').includes('application/json'));
    const apiJson = (await apiGetRes.json()) as { ok?: boolean };
    assert.equal(apiJson.ok, true);

    // 3. POST /__gas_rpc allows gasProxyImagesBatch
    const rpcRes = await fetch(`${base}/__gas_rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fnName: 'gasProxyImagesBatch',
        args: [['https://198.51.100.1/a.png']],
      }),
    });
    assert.equal(rpcRes.status, 200);
    const rpcJson = (await rpcRes.json()) as {
      ok?: boolean;
      result?: { ok?: boolean; results?: Record<string, string> };
    };
    assert.equal(rpcJson.ok, true);
    assert.equal(rpcJson.result?.ok, true);
    assert.ok(rpcJson.result?.results?.['https://198.51.100.1/a.png']?.startsWith('data:image/png;base64,'));

    // 4. POST /doPost accepts text/plain JSON payload (GAS CORS workaround)
    const doPostRes = await fetch(`${base}/doPost`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: JSON.stringify({
        method: 'GET',
        path: '/api/health',
      }),
    });
    assert.equal(doPostRes.status, 200);
    const doPostJson = (await doPostRes.json()) as {
      ok?: boolean;
      hasServerFlareSolverr?: boolean;
    };
    assert.equal(doPostJson.ok, true);
    assert.equal(typeof doPostJson.hasServerFlareSolverr, 'boolean');
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('12. Render Cloudflare Free CDN Offloading: static CDN routes, ETag 304, HLS rewrite, URL helpers & Worker edge cache', async () => {
  const prevDisableBridge = process.env.DISABLE_PYTHON_BRIDGE;
  const prevCdnBase = process.env.CDN_BASE_URL;
  process.env.DISABLE_PYTHON_BRIDGE = '1';
  process.env.CDN_BASE_URL = 'https://cdn.example.workers.dev/';

  const originalFetch = globalThis.fetch;
  const { createApiApp } = await import('../src/server/app.ts');
  const { buildCdnImageUrl, buildCdnMediaUrl, buildCdnDownloadUrl } = await import(
    '../src/utils/apiBase.ts'
  );
  const cdnWorkerMod = (await import('../cloudflare/cdn-worker.js')) as {
    default: {
      fetch(
        request: Request,
        env: { RENDER_ORIGIN: string },
        ctx: { waitUntil: (p: Promise<unknown>) => void },
      ): Promise<Response>;
    };
  };

  const app = createApiApp();
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  let originHits = 0;
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    // Stub upstream public-IP URLs while forwarding localhost requests to our Express origin
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const targetUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (targetUrl.startsWith(base)) {
        originHits++;
        return originalFetch(input, init);
      }
      if (targetUrl === 'https://198.51.100.1/manga/page1.jpg') {
        return new Response(TINY_PNG, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }
      if (targetUrl === 'https://198.51.100.1/hls/video.m3u8') {
        return new Response(
          [
            '#EXTM3U',
            '#EXT-X-TARGETDURATION:6',
            '#EXT-X-KEY:METHOD=AES-128,URI="enc.key"',
            '#EXTINF:6.0,',
            'seg0.jpeg',
            '#EXT-X-ENDLIST',
          ].join('\n'),
          {
            status: 200,
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          },
        );
      }
      if (targetUrl === 'https://198.51.100.1/hls/seg0.jpeg') {
        return new Response(DISGUISED_PNG_TS, {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    // 1. /api/health exposes normalized cdnBaseUrl
    const healthRes = await originalFetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { ok?: boolean; cdnBaseUrl?: string };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.cdnBaseUrl, 'https://cdn.example.workers.dev');

    // 2. Frontend URL builders target static CDN endpoints on non-GAS environments
    assert.equal(
      buildCdnImageUrl('https://198.51.100.1/manga/01.webp', {
        kind: 'manga',
        referer: 'https://momon-ga.la/',
        cdnBaseUrl: 'https://cdn.example.workers.dev/',
      }),
      'https://cdn.example.workers.dev/api/cdn/manga/page.webp?url=https%3A%2F%2F198.51.100.1%2Fmanga%2F01.webp&ref=https%3A%2F%2Fmomon-ga.la%2F',
    );
    assert.equal(
      buildCdnMediaUrl('/api/hls-proxy?url=x', { cdnBaseUrl: 'https://cdn.example.workers.dev' }),
      'https://cdn.example.workers.dev/api/hls-proxy?url=x',
    );
    assert.equal(
      buildCdnDownloadUrl('/api/download-jobs/job1/video.mp4', {
        cdnBaseUrl: 'https://cdn.example.workers.dev',
      }),
      'https://cdn.example.workers.dev/api/download-jobs/job1/video.mp4',
    );

    // 3. Public CDN manga image endpoint (no Authorization needed, Cloudflare headers, ETag + 304)
    const mangaImgPath = `/api/cdn/manga/page.png?url=${encodeURIComponent('https://198.51.100.1/manga/page1.jpg')}&ref=${encodeURIComponent('https://momon-ga.la/')}`;
    const imgRes1 = await originalFetch(`${base}${mangaImgPath}`);
    assert.equal(imgRes1.status, 200);
    assert.equal(imgRes1.headers.get('content-type'), 'image/png');
    assert.equal(imgRes1.headers.get('access-control-allow-origin'), '*');
    assert.equal(imgRes1.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.ok((imgRes1.headers.get('cache-control') || '').includes('public'));
    assert.ok((imgRes1.headers.get('cdn-cache-control') || '').includes('public'));
    assert.ok((imgRes1.headers.get('cloudflare-cdn-cache-control') || '').includes('public'));
    const etag = imgRes1.headers.get('etag');
    assert.ok(etag);
    const bytes1 = Buffer.from(await imgRes1.arrayBuffer());
    assert.deepEqual(bytes1, TINY_PNG);

    const imgRes304 = await originalFetch(`${base}${mangaImgPath}`, {
      headers: { 'If-None-Match': etag },
    });
    assert.equal(imgRes304.status, 304);

    // 4. HLS playlist must NOT be cached by Cloudflare & must rewrite segments to /api/cdn/media/*.ts
    const playlistRes = await originalFetch(
      `${base}/api/hls-proxy?url=${encodeURIComponent('https://198.51.100.1/hls/video.m3u8')}`,
    );
    assert.equal(playlistRes.status, 200);
    assert.ok((playlistRes.headers.get('cache-control') || '').includes('no-store'));
    assert.equal(playlistRes.headers.get('cdn-cache-control'), 'no-store');
    const playlistText = await playlistRes.text();
    assert.ok(playlistText.includes('/api/cdn/media/key.bin?url='));
    assert.ok(playlistText.includes('/api/cdn/media/seg.ts?url='));

    // 5. /api/cdn/media/seg.ts strips disguised PNG header & returns public Cloudflare headers
    const segRes = await originalFetch(
      `${base}/api/cdn/media/seg.ts?url=${encodeURIComponent('https://198.51.100.1/hls/seg0.jpeg')}`,
    );
    assert.equal(segRes.status, 200);
    assert.equal(segRes.headers.get('content-type'), 'video/mp2t');
    assert.ok((segRes.headers.get('cdn-cache-control') || '').includes('public'));
    const segBuf = Buffer.from(await segRes.arrayBuffer());
    assert.equal(segBuf[0], 0x47);
    assert.equal(segBuf.length, 564);

    // 6. Cloudflare Worker reverse proxy caches manga image on 1st fetch (MISS) and serves 2nd fetch from edge (HIT)
    const edgeStore = new Map<string, { status: number; headers: [string, string][]; body: ArrayBuffer }>();
    const pendingWaits: Promise<unknown>[] = [];
    (globalThis as unknown as Record<string, unknown>).caches = {
      default: {
        async match(req: Request) {
          const hit = edgeStore.get(req.url);
          if (!hit) return undefined;
          return new Response(hit.body.slice(0), { status: hit.status, headers: hit.headers });
        },
        async put(req: Request, res: Response) {
          const buf = await res.arrayBuffer();
          edgeStore.set(req.url, {
            status: res.status,
            headers: Array.from(res.headers.entries()),
            body: buf,
          });
        },
      },
    };
    const ctx = {
      waitUntil: (p: Promise<unknown>) => {
        pendingWaits.push(p);
      },
    };
    const workerUrl = `https://cdn.example.workers.dev${mangaImgPath}&v=worker-test`;
    originHits = 0;

    const w1 = await cdnWorkerMod.default.fetch(
      new Request(workerUrl),
      { RENDER_ORIGIN: base },
      ctx,
    );
    await Promise.all(pendingWaits.splice(0));
    assert.equal(w1.status, 200);
    assert.equal(w1.headers.get('x-streamlens-edge'), 'MISS');
    assert.equal(originHits, 1);
    assert.deepEqual(Buffer.from(await w1.arrayBuffer()), TINY_PNG);

    const w2 = await cdnWorkerMod.default.fetch(
      new Request(workerUrl),
      { RENDER_ORIGIN: base },
      ctx,
    );
    assert.equal(w2.status, 200);
    assert.equal(w2.headers.get('x-streamlens-edge'), 'HIT');
    assert.equal(originHits, 1); // Render origin NOT hit again!
    assert.deepEqual(Buffer.from(await w2.arrayBuffer()), TINY_PNG);
  } finally {
    delete (globalThis as unknown as Record<string, unknown>).caches;
    globalThis.fetch = originalFetch;
    if (prevDisableBridge === undefined) delete process.env.DISABLE_PYTHON_BRIDGE;
    else process.env.DISABLE_PYTHON_BRIDGE = prevDisableBridge;
    if (prevCdnBase === undefined) delete process.env.CDN_BASE_URL;
    else process.env.CDN_BASE_URL = prevCdnBase;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('13. h-ken.net POST search without wsidchk challenge & modern searchRowBody/#sentenceBox parsing (GAS + Node)', async () => {
  const seenCookies: string[] = [];
  const searchHtml = `
    <html><body>
      <form id="contentsSearch" method="POST" action=""></form>
      <ul class="resultList">
        <li class="searchRow">
          <a class="searchBox isNew" href="/txt/contents/202610291745299373/" aria-hidden="true"><b>新作</b></a>
          <div class="searchRowBody">
            <p><a class="searchPostNameLink" href="/txt/postname/authorA/"><span class="postNamePink">作者テスト◆abc</span></a></p>
            <a href="/txt/contents/202610291745299373/">本番構造タイトル</a>
            <p>2026-10-29 03:55:55</p>
          </div>
        </li>
      </ul>
      <a href="/txt/ranking/">ランキング</a>
    </body></html>
  `;
  const detailHtml = `
    <html><body>
      <h1 class="pageTitle">本番構造タイトル</h1>
      <div class="authorNameRow"><span class="authorNameText">作者テスト◆abc</span></div>
      <div id="sentenceBox">
        <div class="sdSwBox">装飾</div>
        <button id="sdFloat">切替</button>
        <p data-l="0">本文一行目です。</p>
        <p data-l="1">本文二行目です。</p>
      </div>
    </body></html>
  `;

  // A. GAS runtime test
  const pw = 'hken-search-pw';
  const sim = new GasSimulatorEnvironment({
    initialScriptProperties: { APP_PASSWORD_HASH: makeTestPasswordHash(pw) },
    upstreamHandler: (req): MockUpstreamResponse => {
      if (req.url === 'https://www.h-ken.net/txt/' && req.method === 'GET') {
        return {
          status: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'set-cookie': ['PHPSESSID=sess123; path=/', 'ucs=u123; path=/'],
          },
          body: '<html><body><form class="skinDrawerSearch" method="POST" action="/txt/search/"></form></body></html>',
        };
      }
      if (req.url === 'https://www.h-ken.net/txt/search/' && req.method === 'POST') {
        seenCookies.push(req.headers.Cookie || req.headers.cookie || '');
        return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: searchHtml };
      }
      if (req.url.includes('/txt/contents/202610291745299373')) {
        return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: detailHtml };
      }
      return { status: 404, headers: { 'content-type': 'text/plain' }, body: 'not found' };
    },
  });
  const token = loginInSim(sim, pw);

  const gasSearch = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/sites/hken/list?q=${encodeURIComponent('ショタ')}&page=1`,
    headers: authHeader(token),
  });
  assert.equal(gasSearch.status, 200);
  assert.equal(gasSearch.json.ok, true, `GAS hken search failed: ${gasSearch.bodyText}`);
  assert.equal(gasSearch.json.items.length, 1);
  assert.equal(gasSearch.json.items[0].title, '本番構造タイトル');
  assert.equal(gasSearch.json.items[0].author, '作者テスト◆abc');
  assert.equal(gasSearch.json.items[0].date, '2026-10-29 03:55:55');
  assert.equal(gasSearch.json.pagination.hasNext, false);
  assert.ok(seenCookies.some((c) => c.includes('PHPSESSID=sess123')));

  const gasDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/hken/detail?url=https://www.h-ken.net/txt/contents/202610291745299373/',
    headers: authHeader(token),
  });
  assert.equal(gasDetail.status, 200);
  assert.equal(gasDetail.json.ok, true);
  assert.equal(gasDetail.json.novel.title, '本番構造タイトル');
  assert.equal(gasDetail.json.novel.author, '作者テスト◆abc');
  assert.deepEqual(
    gasDetail.json.novel.blocks.map((b: { text?: string }) => b.text),
    ['本文一行目です。', '本文二行目です。'],
  );

  // B. Node fetcher + parser test
  const prevDisableBridge = process.env.DISABLE_PYTHON_BRIDGE;
  process.env.DISABLE_PYTHON_BRIDGE = '1';
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();
      if (url === 'https://www.h-ken.net/txt/' && method === 'GET') {
        return new Response('<html><body>ok</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html', 'set-cookie': 'PHPSESSID=node123; path=/' },
        });
      }
      if (url === 'https://www.h-ken.net/txt/search/' && method === 'POST') {
        return new Response(searchHtml, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      return new Response('not found', { status: 404 });
    }) as typeof globalThis.fetch;

    const { fetchHkenPage } = await import('../src/server/fetcher.ts');
    const { parseHkenListFromHtml, parseHkenDetailPageFromHtml } = await import(
      '../src/server/site_parsers.ts'
    );
    const nodeRes = await fetchHkenPage('https://www.h-ken.net/txt/search/', {
      method: 'POST',
      body: 'searchTitle=%E3%82%B7%E3%83%A7%E3%82%BF&searchStart=1',
    });
    assert.equal(nodeRes.ok, true, `Node hken search failed: ${nodeRes.error}`);
    const parsedList = parseHkenListFromHtml(nodeRes.html, 1);
    assert.equal(parsedList.items[0]?.title, '本番構造タイトル');
    const parsedDetail = parseHkenDetailPageFromHtml(
      detailHtml,
      'https://www.h-ken.net/txt/contents/202610291745299373/',
    );
    assert.equal(parsedDetail.blocks.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (prevDisableBridge === undefined) delete process.env.DISABLE_PYTHON_BRIDGE;
    else process.env.DISABLE_PYTHON_BRIDGE = prevDisableBridge;
  }
});

test('14. Cloudflare Worker standalone NukiBooks Base64-only edge endpoints, cache HIT, CORS & SSRF guard', async () => {
  const originalFetch = globalThis.fetch;
  const cdnWorkerMod = (await import('../cloudflare/cdn-worker.js')) as {
    default: {
      fetch(
        request: Request,
        env?: { RENDER_ORIGIN?: string; FLARESOLVERR_URL?: string },
        ctx?: { waitUntil: (p: Promise<unknown>) => void },
      ): Promise<Response>;
    };
  };
  const { buildCdnNukibooksUrl } = await import('../src/utils/apiBase.ts');
  assert.equal(
    buildCdnNukibooksUrl('/pages', 'https://nuki-cf.example.workers.dev/'),
    'https://nuki-cf.example.workers.dev/api/cf/nukibooks/pages',
  );

  const edgeStore = new Map<string, { status: number; headers: [string, string][]; body: ArrayBuffer }>();
  const pendingWaits: Promise<unknown>[] = [];
  (globalThis as unknown as Record<string, unknown>).caches = {
    default: {
      async match(req: Request) {
        const hit = edgeStore.get(req.url);
        if (!hit) return undefined;
        return new Response(hit.body.slice(0), { status: hit.status, headers: hit.headers });
      },
      async put(req: Request, res: Response) {
        const buf = await res.arrayBuffer();
        edgeStore.set(req.url, {
          status: res.status,
          headers: Array.from(res.headers.entries()),
          body: buf,
        });
      },
    },
  };
  const ctx = {
    waitUntil: (p: Promise<unknown>) => {
      pendingWaits.push(p);
    },
  };

  let imgFetchCount = 0;
  let forceCfChallenge = false;
  let lastImgReferer = '';

  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const targetUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );

      if (targetUrl === 'https://nukibooks.com/' || targetUrl.startsWith('https://nukibooks.com/?')) {
        if (forceCfChallenge) {
          return new Response('<html><title>Just a moment...</title></html>', {
            status: 403,
            headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
          });
        }
        return new Response(
          `<html><body>
            <a class="gallery-item" href="/articles/7777">
              <div class="gallery-item-figure"><img data-src="https://198.51.100.10/thumb7777.jpg" alt="thumb" /></div>
              <div class="gallery-item-ttl">Nuki Edge テスト &amp; Vol.1</div>
            </a>
            <div class="pagination"><a class="next" href="/?page=2">2</a></div>
          </body></html>`,
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }

      if (targetUrl === 'https://nukibooks.com/articles/7777') {
        return new Response(
          `<html><body>
            <h1 class="detail-ttl">Nuki Edge テスト &amp; Vol.1 - NukiBooks</h1>
            <div class="detail-tags">
              <a href="/artists/1"><span class="name">テスト作家</span></a>
              <a class="tag" href="/tags/1"><span class="name">フルカラー</span></a>
            </div>
            <div class="article-page-list">
              <div class="page-wrap">
                <img data-src="https://198.51.100.10/p1.png" />
                <img src="https://nukibooks.com/img/nukibooks.png" />
                <img data-original="https://198.51.100.10/p2.png" />
              </div>
            </div>
          </body></html>`,
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }

      if (
        targetUrl === 'https://198.51.100.10/thumb7777.jpg' ||
        targetUrl === 'https://198.51.100.10/p1.png' ||
        targetUrl === 'https://198.51.100.10/p2.png'
      ) {
        imgFetchCount++;
        lastImgReferer = hdrs.get('referer') || '';
        return new Response(TINY_PNG, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }

      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const standaloneEnv = { RENDER_ORIGIN: '' }; // Works without Render!

    // 1. CORS Preflight + Health
    const optRes = await cdnWorkerMod.default.fetch(
      new Request('https://nuki-cf.example.workers.dev/api/cf/nukibooks/pages', { method: 'OPTIONS' }),
      standaloneEnv,
      ctx,
    );
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    const healthRes = await cdnWorkerMod.default.fetch(
      new Request('https://nuki-cf.example.workers.dev/api/cf/health'),
      standaloneEnv,
      ctx,
    );
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as {
      ok?: boolean;
      nukibooksBase64Edge?: boolean;
      hasOrigin?: boolean;
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.nukibooksBase64Edge, true);
    assert.equal(healthJson.hasOrigin, false);

    // 2. List returns parsed cards with Base64 thumbnail directly from Cloudflare Worker
    const listRes = await cdnWorkerMod.default.fetch(
      new Request('https://nuki-cf.example.workers.dev/api/cf/nukibooks/list?page=1'),
      standaloneEnv,
      ctx,
    );
    await Promise.all(pendingWaits.splice(0));
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      ok?: boolean;
      source?: string;
      items: Array<{ id: string; title: string; thumbnail: string; url: string }>;
      pagination: { hasNext: boolean };
    };
    assert.equal(listJson.ok, true);
    assert.equal(listJson.source, 'cloudflare-worker');
    assert.equal(listJson.items.length, 1);
    assert.equal(listJson.items[0].id, '7777');
    assert.equal(listJson.items[0].title, 'Nuki Edge テスト & Vol.1');
    assert.ok(listJson.items[0].thumbnail.startsWith('data:image/png;base64,'));
    assert.equal(listJson.pagination.hasNext, true);
    assert.equal(lastImgReferer, 'https://nukibooks.com/');

    // 3. Detail fetches article + converts initial page(s) to Base64 ONLY (filters nukibooks.png)
    const detailRes = await cdnWorkerMod.default.fetch(
      new Request(
        `https://nuki-cf.example.workers.dev/api/cf/nukibooks/detail?url=${encodeURIComponent('https://nukibooks.com/articles/7777')}&limit=1`,
      ),
      standaloneEnv,
      ctx,
    );
    await Promise.all(pendingWaits.splice(0));
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as {
      ok?: boolean;
      manga: {
        title: string;
        artist?: string;
        tags: string[];
        pageUrls: string[];
        initialImages: Array<{ url: string; base64: string }>;
      };
    };
    assert.equal(detailJson.ok, true);
    assert.equal(detailJson.manga.title, 'Nuki Edge テスト & Vol.1');
    assert.equal(detailJson.manga.artist, 'テスト作家');
    assert.deepEqual(detailJson.manga.tags, ['フルカラー']);
    assert.deepEqual(detailJson.manga.pageUrls, [
      'https://198.51.100.10/p1.png',
      'https://198.51.100.10/p2.png',
    ]);
    assert.equal(detailJson.manga.initialImages.length, 1);
    assert.ok(detailJson.manga.initialImages[0].base64.startsWith('data:image/png;base64,'));

    // 4. POST /api/cf/nukibooks/pages converts remaining pages & caches Base64 on Cloudflare edge
    const beforeP2Fetch = imgFetchCount;
    const pagesRes1 = await cdnWorkerMod.default.fetch(
      new Request('https://nuki-cf.example.workers.dev/api/cf/nukibooks/pages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          urls: ['https://198.51.100.10/p1.png', 'https://198.51.100.10/p2.png'],
          referer: 'https://nukibooks.com/',
        }),
      }),
      standaloneEnv,
      ctx,
    );
    await Promise.all(pendingWaits.splice(0));
    assert.equal(pagesRes1.status, 200);
    const pagesJson1 = (await pagesRes1.json()) as {
      ok?: boolean;
      images: Array<{ url: string; base64: string }>;
    };
    assert.equal(pagesJson1.ok, true);
    assert.equal(pagesJson1.images.length, 2);
    // p1 was already cached during detail -> only p2 fetched!
    assert.equal(imgFetchCount, beforeP2Fetch + 1);

    // 2nd POST call serves both Base64 entries from edge cache without touching upstream!
    const pagesRes2 = await cdnWorkerMod.default.fetch(
      new Request('https://nuki-cf.example.workers.dev/api/cf/nukibooks/pages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          urls: ['https://198.51.100.10/p1.png', 'https://198.51.100.10/p2.png'],
          referer: 'https://nukibooks.com/',
        }),
      }),
      standaloneEnv,
      ctx,
    );
    assert.equal(pagesRes2.status, 200);
    assert.equal(pagesRes2.headers.get('x-streamlens-edge'), 'HIT');
    assert.equal(imgFetchCount, beforeP2Fetch + 1);

    // 5. GET /api/cf/nukibooks/image?url=... returns Base64 JSON result
    const singleRes = await cdnWorkerMod.default.fetch(
      new Request(
        `https://nuki-cf.example.workers.dev/api/cf/nukibooks/image?url=${encodeURIComponent('https://198.51.100.10/p2.png')}`,
      ),
      standaloneEnv,
      ctx,
    );
    assert.equal(singleRes.status, 200);
    const singleJson = (await singleRes.json()) as { ok?: boolean; dataUrl?: string };
    assert.equal(singleJson.ok, true);
    assert.ok(singleJson.dataUrl?.startsWith('data:image/png;base64,'));

    // 6. SSRF guard rejects private IP
    const ssrfRes = await cdnWorkerMod.default.fetch(
      new Request(
        `https://nuki-cf.example.workers.dev/api/cf/nukibooks/image?url=${encodeURIComponent('http://127.0.0.1/secret.png')}`,
      ),
      standaloneEnv,
      ctx,
    );
    assert.equal(ssrfRes.status, 400);

    // 7. Cloudflare challenge error is reported cleanly
    forceCfChallenge = true;
    const cfErrRes = await cdnWorkerMod.default.fetch(
      new Request('https://nuki-cf.example.workers.dev/api/cf/nukibooks/list?page=1'),
      standaloneEnv,
      ctx,
    );
    assert.equal(cfErrRes.status, 200);
    const cfErrJson = (await cfErrRes.json()) as { ok?: boolean; cloudflareBlocked?: boolean };
    assert.equal(cfErrJson.ok, false);
    assert.equal(cfErrJson.cloudflareBlocked, true);
  } finally {
    delete (globalThis as unknown as Record<string, unknown>).caches;
    globalThis.fetch = originalFetch;
  }
});

test('15. おかず共有 (Okazu Share): chunked upload, 50-char title, 100-char MIST愛用者 comments, 1-year retention & dedicated search', async () => {
  const pw = 'okazu-share-pw';
  const sim = new GasSimulatorEnvironment({
    initialScriptProperties: {
      APP_PASSWORD_HASH: makeTestPasswordHash(pw),
    },
  });

  // Unauthenticated access rejected
  const unauthPosts = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/okazu/posts',
  });
  assert.equal(unauthPosts.status, 401);

  const token = loginInSim(sim, pw);
  const hdrs = { 'Content-Type': 'application/json', ...authHeader(token) };

  // 1. Chunked upload (begin -> chunk -> complete)
  const beginRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/okazu/upload/begin',
    headers: hdrs,
    body: JSON.stringify({
      fileName: 'sample_okazu.png',
      mimeType: 'image/png',
      fileSize: TINY_PNG.length,
    }),
  });
  assert.equal(beginRes.status, 200);
  assert.equal(beginRes.json.ok, true);
  assert.ok(beginRes.json.uploadId);
  assert.equal(beginRes.json.chunkCount, 1);

  const chunkRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/okazu/upload/chunk',
    headers: hdrs,
    body: JSON.stringify({
      uploadId: beginRes.json.uploadId,
      index: 0,
      dataBase64: TINY_PNG.toString('base64'),
    }),
  });
  assert.equal(chunkRes.status, 200);
  assert.equal(chunkRes.json.received, 1);

  const completeRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/okazu/upload/complete',
    headers: hdrs,
    body: JSON.stringify({ uploadId: beginRes.json.uploadId }),
  });
  assert.equal(completeRes.status, 200);
  assert.equal(completeRes.json.ok, true);
  const fileId = completeRes.json.file.id as string;
  assert.ok(fileId.startsWith('f_'));

  // 1b. Enforce poster checkmark attestation (attested === true)
  const unattestedRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/okazu/posts',
    headers: hdrs,
    body: JSON.stringify({
      category: 'image',
      title: 'チェックなしテスト',
      body: 'キャプション',
      fileIds: [fileId],
      attested: false,
    }),
  });
  assert.equal(unattestedRes.status, 400);
  assert.equal(unattestedRes.json.ok, false);

  // 2. Enforce 50-char title limit
  const overTitleRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/okazu/posts',
    headers: hdrs,
    body: JSON.stringify({
      category: 'image',
      title: 'あ'.repeat(51),
      body: 'キャプション',
      fileIds: [fileId],
      attested: true,
    }),
  });
  assert.equal(overTitleRes.status, 400);
  assert.equal(overTitleRes.json.ok, false);

  // Valid 50-char image post
  const exactTitle = 'あ'.repeat(50);
  const imgPostRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/okazu/posts',
    headers: hdrs,
    body: JSON.stringify({
      category: 'image',
      title: exactTitle,
      body: 'テスト画像の説明文',
      fileIds: [fileId],
      attested: true,
    }),
  });
  assert.equal(imgPostRes.status, 201);
  const imgPost = imgPostRes.json.post;
  assert.equal(imgPost.title, exactTitle);
  const yearDiffMs = imgPost.expiresAt - imgPost.createdAt;
  assert.equal(yearDiffMs, 365 * 24 * 60 * 60 * 1000);

  // Text post
  const textPostRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/okazu/posts',
    headers: hdrs,
    body: JSON.stringify({
      category: 'text',
      title: 'テキスト投稿テスト',
      body: 'これは専用検索でヒットする本文キーワードXYZ987です。',
      fileIds: [],
      attested: true,
    }),
  });
  assert.equal(textPostRes.status, 201);

  // 3. Comments: default author MIST愛用者 + editable author + 100-char limit
  const overCommentRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: `/api/okazu/posts/${imgPost.id}/comments`,
    headers: hdrs,
    body: JSON.stringify({
      author: '',
      body: 'い'.repeat(101),
    }),
  });
  assert.equal(overCommentRes.status, 400);

  const defaultAuthorCmt = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: `/api/okazu/posts/${imgPost.id}/comments`,
    headers: hdrs,
    body: JSON.stringify({
      author: '',
      body: 'デフォルト名コメント100文字OK',
    }),
  });
  assert.equal(defaultAuthorCmt.status, 201);
  assert.equal(defaultAuthorCmt.json.comment.author, 'MIST愛用者');
  assert.equal(
    defaultAuthorCmt.json.comment.expiresAt - defaultAuthorCmt.json.comment.createdAt,
    365 * 24 * 60 * 60 * 1000,
  );

  const customAuthorCmt = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: `/api/okazu/posts/${imgPost.id}/comments`,
    headers: hdrs,
    body: JSON.stringify({
      author: 'カスタム投稿主',
      body: '特定コメントキーワードCMT456',
    }),
  });
  assert.equal(customAuthorCmt.status, 201);
  assert.equal(customAuthorCmt.json.comment.author, 'カスタム投稿主');

  // 4. Dedicated search (across title, body, filenames, comments, comment authors)
  const searchBodyRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/okazu/posts?q=${encodeURIComponent('XYZ987')}`,
    headers: authHeader(token),
  });
  assert.equal(searchBodyRes.status, 200);
  assert.equal(searchBodyRes.json.total, 1);
  assert.equal(searchBodyRes.json.posts[0].category, 'text');

  const searchCommentRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/okazu/posts?q=${encodeURIComponent('CMT456')}&category=image`,
    headers: authHeader(token),
  });
  assert.equal(searchCommentRes.status, 200);
  assert.equal(searchCommentRes.json.total, 1);
  assert.equal(searchCommentRes.json.posts[0].id, imgPost.id);

  // 5. Retrieve uploaded image via GAS base64 file route
  const fileGetRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/okazu/files/${fileId}?format=base64`,
    headers: authHeader(token),
  });
  assert.equal(fileGetRes.status, 200);
  assert.ok(String(fileGetRes.json.dataUrl).startsWith('data:image/png;base64,'));

  // 6. Node Express server route & HTTP Range 206 smoke test in isolated temp dir
  const osMod = await import('node:os');
  const httpMod = await import('node:http');
  const tmpDataDir = fs.mkdtempSync(path.join(osMod.default.tmpdir(), 'okazu-test-'));
  const prevAppHash = process.env.APP_PASSWORD_HASH;
  const nodePw = 'okazu-node-pw';
  process.env.OKAZU_DATA_DIR = tmpDataDir;
  process.env.APP_PASSWORD_HASH = makeTestPasswordHash(nodePw);
  try {
    const { createApiApp } = await import('../src/server/app.ts');
    const app = createApiApp();
    const server = httpMod.default.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      // Unauthenticated request denied
      const noAuth = await fetch(`${base}/api/okazu/posts`);
      assert.equal(noAuth.status, 401);

      // Login using test password
      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: nodePw }),
      });
      const loginJson = (await loginRes.json()) as { token?: string };
      const nodeToken = loginJson.token || '';
      assert.ok(nodeToken, `Expected nodeToken, got ${JSON.stringify(loginJson)}`);

      // Chunked video upload + 206 Partial Content stream check
      const fakeMp4 = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
      const bRes = await fetch(`${base}/api/okazu/upload/begin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${nodeToken}` },
        body: JSON.stringify({
          fileName: 'clip.mp4',
          mimeType: 'video/mp4',
          fileSize: fakeMp4.length,
        }),
      });
      const bJson = (await bRes.json()) as { uploadId: string };
      await fetch(`${base}/api/okazu/upload/chunk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${nodeToken}` },
        body: JSON.stringify({
          uploadId: bJson.uploadId,
          index: 0,
          dataBase64: fakeMp4.toString('base64'),
        }),
      });
      const cRes = await fetch(`${base}/api/okazu/upload/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${nodeToken}` },
        body: JSON.stringify({ uploadId: bJson.uploadId }),
      });
      const cJson = (await cRes.json()) as { file: { id: string } };
      const nodeFileId = cJson.file.id;

      // Range 206 streaming via query token (as used by <video src>)
      const rangeRes = await fetch(
        `${base}/api/okazu/files/${nodeFileId}?token=${encodeURIComponent(nodeToken)}`,
        { headers: { Range: 'bytes=0-9' } },
      );
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get('content-range'), `bytes 0-9/${fakeMp4.length}`);
      assert.equal(await rangeRes.text(), '0123456789');

      // Node Express poster attestation gate
      const nodeUnattested = await fetch(`${base}/api/okazu/posts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${nodeToken}` },
        body: JSON.stringify({
          category: 'text',
          title: '未チェック投稿',
          body: '本文',
          fileIds: [],
        }),
      });
      assert.equal(nodeUnattested.status, 400);

      const nodeAttested = await fetch(`${base}/api/okazu/posts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${nodeToken}` },
        body: JSON.stringify({
          category: 'text',
          title: 'チェック済み投稿',
          body: '本文',
          fileIds: [],
          attested: true,
        }),
      });
      assert.equal(nodeAttested.status, 201);

      const indexHtmlText = fs.readFileSync(path.join(process.cwd(), 'gas/Index.html'), 'utf8');
      assert.ok(
        indexHtmlText.includes('投稿するコンテンツが利用規約（第5条）に違反しないこと'),
        'GAS Index.html should include poster confirmation checkbox text',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    delete process.env.OKAZU_DATA_DIR;
    if (prevAppHash === undefined) delete process.env.APP_PASSWORD_HASH;
    else process.env.APP_PASSWORD_HASH = prevAppHash;
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test('16. Regression fixes for momon-ga HTTP, Hitomi gg.js, Pornhub get_media, NukiBooks Worker in GAS, Twrank 403', async () => {
  const pw = 'reg-pass';
  let sawPornhubCookie = '';
  const workerCalls: string[] = [];

  const sim = new GasSimulatorEnvironment({
    initialScriptProperties: {
      APP_PASSWORD_HASH: makeTestPasswordHash(pw),
      SESSION_SECRET: 'regression-secret',
    },
    upstreamHandler: (req): MockUpstreamResponse => {
      const u = new URL(req.url);
      const host = u.hostname.toLowerCase();

      if (/\.(png|jpg|jpeg|webp|gif)(\?|$)/i.test(u.pathname)) {
        return {
          status: 200,
          headers: { 'content-type': 'image/png' },
          body: TINY_PNG,
        };
      }

      if (host.includes('momon-ga.com')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: `
            <html><body>
              <h1>モモンガHTTPS正規化テスト</h1>
              <div id="post-hentai">
                <img src="http://z3.momon-ga.me/galleries/99/01.png" />
              </div>
            </body></html>
          `,
        };
      }

      if (host === 'ltn.gold-usergeneratedcontent.net' && u.pathname.endsWith('/gg.js')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/javascript' },
          body: `
            'use strict';
            var gg = {
              m: function(g) {
                var o = 0;
                switch (g) {
                  case 2704: o = 1; break;
                }
                return o;
              },
              b: '1796212801/'
            };
          `,
        };
      }

      if (host === 'ltn.gold-usergeneratedcontent.net' && u.pathname.includes('/galleries/900001.js')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/javascript' },
          body: `var galleryinfo = ${JSON.stringify({
            id: '900001',
            title: 'Hitomi Switch Case Test',
            language: 'japanese',
            type: 'doujinshi',
            tags: [{ tag: 'original' }],
            files: [
              {
                name: '01.png',
                hash: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abc90a',
                hasavif: 0,
                haswebp: 1,
                width: 800,
                height: 1200,
              },
            ],
          })};`,
        };
      }

      if (host === 'jp.pornhub.com' && u.pathname.includes('/view_video.php')) {
        return {
          status: 200,
          headers: {
            'content-type': 'text/html',
            'set-cookie': 'bs=phsession123; Path=/; HttpOnly',
          },
          body: `
            <html><body>
              <h1>Pornhub GetMedia Fallback</h1>
              <script>
                var flashvars_12345 = ${JSON.stringify({
                  video_title: 'Pornhub GetMedia Fallback',
                  image_url: 'https://cdn-img.pornhub.com/thumb.png',
                  mediaDefinitions: [
                    {
                      format: 'hls',
                      quality: '1080',
                      videoUrl: 'https://hv-h.phncdn.com/hls/videos/dead/1080P.m3u8',
                    },
                    {
                      format: 'mp4',
                      quality: ['1080', '720'],
                      videoUrl: 'https://jp.pornhub.com/video/get_media?s=sig123',
                    },
                  ],
                })};
              </script>
            </body></html>
          `,
        };
      }

      if (host === 'jp.pornhub.com' && u.pathname === '/video/get_media') {
        sawPornhubCookie = req.headers.Cookie || req.headers.cookie || '';
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify([
            {
              format: 'mp4',
              quality: '1080',
              videoUrl: 'https://ev.phncdn.com/videos/ev_1080p.mp4',
            },
            {
              format: 'mp4',
              quality: '720',
              videoUrl: 'https://ev.phncdn.com/videos/ev_720p.mp4',
            },
          ]),
        };
      }

      if (host === 'hv-h.phncdn.com') {
        return { status: 410, headers: { 'content-type': 'text/plain' }, body: 'Gone' };
      }

      if (host === 'nuki.a226219171717.workers.dev') {
        workerCalls.push(u.pathname);
        if (u.pathname === '/api/cf/nukibooks/list') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              ok: true,
              items: [
                {
                  id: '3641944',
                  title: 'Worker NukiBooks Item',
                  thumbnail: `data:image/png;base64,${TINY_PNG.toString('base64')}`,
                  url: 'https://nukibooks.com/articles/3641944',
                },
              ],
              pagination: { currentPage: 1, hasNext: true, hasPrev: false },
            }),
          };
        }
      }

      if (host === 'twrank.net') {
        return {
          status: 403,
          headers: { 'content-type': 'text/html' },
          body: '<html><title>403 Forbidden</title><body>Copyright XSERVER Inc.</body></html>',
        };
      }

      return { status: 404, headers: {}, body: 'not found' };
    },
  });

  const token = loginInSim(sim, pw);

  // 1. Health exposes nukibooksWorkerUrl
  const health = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/health',
  });
  assert.equal(health.status, 200);
  assert.equal(health.json.nukibooksWorkerUrl, 'https://nuki.a226219171717.workers.dev');

  // 2. momon-ga http:// detail URL & http:// page URL normalize cleanly
  const mmDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/sites/momon-ga/detail?url=${encodeURIComponent('http://momon-ga.com/fanzine/99/')}`,
    headers: authHeader(token),
  });
  assert.equal(mmDetail.status, 200);
  assert.equal(mmDetail.json.ok, true);
  assert.equal(mmDetail.json.manga.pageUrls[0], 'https://z3.momon-ga.me/galleries/99/01.png');

  const mmPages = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/manga/pages',
    headers: { 'Content-Type': 'application/json', ...authHeader(token) },
    body: JSON.stringify({
      urls: ['http://z3.momon-ga.me/galleries/99/01.png'],
      referer: 'http://momon-ga.com/',
    }),
  });
  assert.equal(mmPages.status, 200);
  assert.equal(mmPages.json.ok, true);
  assert.equal(mmPages.json.images[0].url, 'https://z3.momon-ga.me/galleries/99/01.png');

  // 3. Hitomi switch(g) -> w2 subdomain (never aa.) + current b path
  const hitDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/hitomi/detail?id=900001',
    headers: authHeader(token),
  });
  assert.equal(hitDetail.status, 200);
  assert.equal(hitDetail.json.ok, true);
  const page0 = String(hitDetail.json.manga.pageUrls[0]);
  assert.ok(!page0.includes('aa.gold-usergeneratedcontent.net'), `Unexpected aa subdomain: ${page0}`);
  assert.ok(
    page0.startsWith('https://w2.gold-usergeneratedcontent.net/1796212801/'),
    `Expected w2 with 1796212801/, got ${page0}`,
  );

  // 4. Pornhub 410 hv-h HLS falls back to get_media with Set-Cookie -> ev.phncdn.com MP4
  const phDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/video?site=pornhub&slug=phdead410',
    headers: authHeader(token),
  });
  assert.equal(phDetail.status, 200);
  assert.equal(phDetail.json.ok, true);
  assert.ok(sawPornhubCookie.includes('bs=phsession123'), `Expected cookie passed, got ${sawPornhubCookie}`);
  assert.ok(
    phDetail.json.video.streams.some((s: { url: string }) =>
      s.url.includes('ev.phncdn.com/videos/ev_1080p.mp4'),
    ),
    `Expected ev.phncdn.com stream, got ${JSON.stringify(phDetail.json.video.streams)}`,
  );
  assert.ok(
    !phDetail.json.video.streams.some((s: { url: string }) => s.url.includes('hv-h.phncdn.com')),
    'Dead hv-h stream should be stripped',
  );

  // 5. NukiBooks GAS uses Cloudflare Worker first
  const nukiList = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/nukibooks/list?page=1',
    headers: authHeader(token),
  });
  assert.equal(nukiList.status, 200);
  assert.equal(nukiList.json.ok, true);
  assert.equal(nukiList.json.items[0].title, 'Worker NukiBooks Item');
  assert.ok(workerCalls.includes('/api/cf/nukibooks/list'));

  // 6. Twrank 403 gives clear non-CF restriction error
  const twList = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/twrank/list?period=daily&page=1',
    headers: authHeader(token),
  });
  assert.equal(twList.status, 200);
  assert.equal(twList.json.ok, false);
  assert.equal(twList.json.cloudflareBlocked, false);
  assert.ok(String(twList.json.error).includes('403'));
});

test('17. Stripchat live list, detail extraction & Mouflon PSCH v2 HLS proxy in GAS', () => {
  const pw = 'stripchat-test-pw';
  const sim = new GasSimulatorEnvironment({
    initialScriptProperties: {
      APP_PASSWORD_HASH: makeTestPasswordHash(pw),
      SESSION_SECRET: 'stripchat-gas-secret',
    },
    upstreamHandler: (req): MockUpstreamResponse => {
      const u = new URL(req.url);
      const host = u.hostname.toLowerCase();

      if (host.includes('doppiocdn.') && u.pathname.endsWith('.jpg')) {
        return {
          status: 200,
          headers: { 'content-type': 'image/png' },
          body: TINY_PNG,
        };
      }
      if (host.includes('doppiocdn.') && u.pathname.includes('/thumbs/')) {
        return {
          status: 200,
          headers: { 'content-type': 'image/png' },
          body: TINY_PNG,
        };
      }
      if (host === 'stripchat.com' && u.pathname === '/api/front/models') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            models: [
              {
                id: 987654,
                username: 'sample_model_01',
                status: 'public',
                isLive: true,
                isHd: true,
                country: 'jp',
                groupShowTopic: 'テストライブ配信',
                snapshotTimestamp: 1733100000,
                viewersCount: 321,
              },
            ],
            filteredCount: 1,
          }),
        };
      }
      if (host === 'stripchat.com' && u.pathname === '/sample_model_01') {
        const state = {
          viewCam: {
            streamName: '987654',
            topic: 'テストライブ配信',
            tags: ['tagLanguageJapanese', 'ageTeen'],
            model: {
              id: 987654,
              username: 'sample_model_01',
              status: 'public',
              country: 'jp',
              previewUrl: 'https://img.doppiocdn.org/thumbs/1733100000/987654',
            },
          },
        };
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `<html><script>window.__PRELOADED_STATE__ = ${JSON.stringify(state)};</script></html>`,
        };
      }
      if (host.includes('doppiocdn.') && u.pathname.endsWith('_auto.m3u8')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          body: [
            '#EXTM3U',
            '#EXT-X-MOUFLON:PSCH:v2:Zokee2OhPh9kugh4',
            '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720',
            'https://edge-hls.doppiocdn.media/hls/987654/987654_720p.m3u8',
          ].join('\n'),
        };
      }
      if (host.includes('doppiocdn.') && u.pathname.endsWith('_720p.m3u8')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          body: [
            '#EXTM3U',
            '#EXT-X-TARGETDURATION:2',
            '#EXT-X-MOUFLON:PSCH:v2:Zokee2OhPh9kugh4',
            '#EXTINF:2.0,',
            '987654_720p_100.mp4',
          ].join('\n'),
        };
      }
      return { status: 404, body: 'not found' };
    },
  });

  const token = loginInSim(sim, pw);

  const listRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/stripchat/list?category=teen&page=1',
    headers: authHeader(token),
  });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.ok, true);
  assert.equal(listRes.json.videos.length, 1);
  assert.equal(listRes.json.videos[0].slug, 'sample_model_01');
  assert.ok(String(listRes.json.videos[0].thumbnail).startsWith('data:image/png;base64,'));

  const detailRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/video?site=stripchat&slug=sample_model_01',
    headers: authHeader(token),
  });
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.json.ok, true);
  assert.equal(detailRes.json.video.slug, 'sample_model_01');
  assert.ok(detailRes.json.video.streams.length >= 1);
  assert.ok(
    detailRes.json.video.streams.every(
      (s: { url: string }) => !s.url.startsWith('/api/cdn/stripchat-live/'),
    ),
    'GAS detail should omit Node-only /api/cdn/stripchat-live/ stream',
  );

  const masterUrl = detailRes.json.video.streams[0].url;
  const proxyMaster = sim.invokeRpc<{ ok: boolean; isM3u8: boolean; bodyText?: string }>(
    'gasHlsProxy',
    { url: masterUrl, ref: 'https://stripchat.com/' },
  );
  assert.equal(proxyMaster.ok, true);
  assert.equal(proxyMaster.isM3u8, true);
  assert.ok(
    proxyMaster.bodyText?.includes('psch%3Dv2') && proxyMaster.bodyText?.includes('pkey%3DZokee2OhPh9kugh4'),
    `Expected Mouflon PSCH v2 query params in rewritten master playlist, got:\n${proxyMaster.bodyText}`,
  );
});

test('18. MangaRaw 429 retry, persistent cooldown & Cloud-moon-mirror HTML cluster failover', () => {
  const pw = 'mangaraw-mirror-pw';
  let browseApiAttempts = 0;
  let apiHitsDuringCooldown = 0;
  let primaryWorkerHits = 0;
  let secondaryWorkerHits = 0;
  let inCooldownPhase = false;

  const browseHtml = `
    <html><body>
      <nav>
        <a href="/browse?genres=1">アクション</a>
        <a href="/browse?genres=2">ファンタジー</a>
      </nav>
      <ul class="grid">
        <li>
          <a href="/manga/m/73" title="ワンピース Raw">
            <img data-src="/_img_proxy_/cdn.mangaraw123.com/covers/wanpi-su.jpg" alt="ワンピース" />
            <h3>ワンピース</h3>
          </a>
          <a href="/read?id=444945">
            <span>第1100話</span>
            <span>2026年11月20日</span>
          </a>
        </li>
      </ul>
      <div class="pagination"><a href="/browse?page=2&sort=latest">2</a></div>
    </body></html>
  `;

  const mangaHtml = `
    <html>
      <head>
        <meta property="og:title" content="ワンピース Raw Free" />
        <meta property="og:image" content="/_img_proxy_/cdn.mangaraw123.com/covers/wanpi-su.jpg" />
      </head>
      <body>
        <h1>ワンピース Raw Free</h1>
        <p class="leading-relaxed">海賊王に俺はなる</p>
        <div><span>連載中</span></div>
        <a href="/browse?genres=1">アクション</a>
        <a href="/read?id=444945">
          <h4>第1100話</h4>
          <span>1100</span>
          <span>2026-11-20</span>
        </a>
      </body>
    </html>
  `;

  const chapterHtml = `
    <html><body>
      <h1>第1100話</h1>
      <script>window.__INITIAL_STATE__ = {"mangaTitle":"ワンピース","chapterTitle":"第1100話"};</script>
      <img class="page-img" src="/_img_proxy_/storage.mangabuzz.org/abc-123/0.webp" />
      <img class="page-img" data-src="/_img_proxy_/storage.mangabuzz.org/abc-123/1.webp" />
    </body></html>
  `;

  const sim = new GasSimulatorEnvironment({
    initialScriptProperties: {
      APP_PASSWORD_HASH: makeTestPasswordHash(pw),
      SESSION_SECRET: 'mangaraw-mirror-secret',
    },
    upstreamHandler: (req): MockUpstreamResponse => {
      const u = new URL(req.url);
      const host = u.hostname.toLowerCase();

      if (host === 'cdn.mangaraw123.com' || host === 'storage.mangabuzz.org') {
        return {
          status: 200,
          headers: { 'content-type': 'image/png' },
          body: TINY_PNG,
        };
      }

      if (host === 'api.mangarw.com') {
        if (inCooldownPhase) {
          apiHitsDuringCooldown++;
        }
        if (u.pathname.startsWith('/api/v1/genres/')) {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 1, name: 'アクション' }] }),
          };
        }
        browseApiAttempts++;
        return {
          status: 429,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: { message: 'Too Many Requests' } }),
        };
      }

      if (host === 'api-nemu.myproxy0108.workers.dev') {
        primaryWorkerHits++;
        return { status: 500, headers: { 'content-type': 'text/html' }, body: 'worker busy' };
      }

      if (host === 'tuneninemui.nemu0001.workers.dev') {
        secondaryWorkerHits++;
        if (u.pathname.startsWith('/browse')) {
          return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: browseHtml };
        }
        if (u.pathname === '/manga/m/73') {
          return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: mangaHtml };
        }
        if (u.pathname === '/read') {
          return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: chapterHtml };
        }
      }

      return { status: 404, body: 'not found' };
    },
  });

  const token = loginInSim(sim, pw);
  const hdrs = authHeader(token);

  // 1. /browse hits 429 twice (retry), trips cooldown, fails over from primary worker (500) -> secondary worker (200)
  const listRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/mangaraw/list?page=1&includeGenres=1',
    headers: hdrs,
  });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.ok, true, `Expected mirror failover success: ${listRes.bodyText}`);
  assert.equal(browseApiAttempts, 2, 'Expected 1 retry on 429 before failover');
  assert.equal(primaryWorkerHits, 2);
  assert.equal(secondaryWorkerHits, 2);
  assert.equal(listRes.json.items.length, 1);
  assert.equal(listRes.json.items[0].id, '73');
  assert.equal(listRes.json.items[0].title, 'ワンピース');
  assert.equal(listRes.json.items[0].label, '第1100話');
  assert.equal(listRes.json.items[0].date, '2026-11-20');
  assert.ok(String(listRes.json.items[0].thumbnail).startsWith('data:image/png;base64,'));
  assert.equal(listRes.json.pagination.hasNext, true);
  assert.ok(listRes.json.genres.some((g: { id: number; name: string }) => g.id === 2 && g.name === 'ファンタジー'));

  // 2. Subsequent manga info & chapter detail across new VM calls respect persisted 429 cooldown (zero api.mangarw.com hits!)
  inCooldownPhase = true;
  const mangaRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/mangaraw/manga?id=73',
    headers: hdrs,
  });
  assert.equal(mangaRes.status, 200);
  assert.equal(mangaRes.json.ok, true, `Expected mirror manga detail: ${mangaRes.bodyText}`);
  assert.equal(mangaRes.json.manga.title, 'ワンピース');
  assert.equal(mangaRes.json.manga.status, '連載中');
  assert.equal(mangaRes.json.manga.chapters.length, 1);
  assert.equal(mangaRes.json.manga.chapters[0].id, 444945);

  const chapterRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/mangaraw/detail?chapterId=444945',
    headers: hdrs,
  });
  assert.equal(chapterRes.status, 200);
  assert.equal(chapterRes.json.ok, true, `Expected mirror chapter detail: ${chapterRes.bodyText}`);
  assert.equal(chapterRes.json.manga.title, 'ワンピース — 第1100話');
  assert.deepEqual(chapterRes.json.manga.pageUrls, [
    'https://storage.mangabuzz.org/abc-123/0.webp',
    'https://storage.mangabuzz.org/abc-123/1.webp',
  ]);
  assert.equal(apiHitsDuringCooldown, 0, 'Persisted cooldown must skip api.mangarw.com calls');
});

test('19. GAS HLS fast Base64 path & client/server Stripchat Mouflon + TS strip parity', async () => {
  const { preprocessStripchatM3u8 } = await import('../src/server/stripchat_resolver.ts');
  const { stripDisguisedPngHeader } = await import('../src/server/missav_resolver.ts');
  const {
    preprocessStripchatM3u8Client,
    stripDisguisedPngHeaderClient,
  } = await import('../src/utils/gasTransport.ts');

  // Verify Stripchat Mouflon v2 variant URI decoding parity between server crypto.createHash and browser pure-JS SHA-256
  const samplePart = Buffer.from('ab12cd34', 'utf8');
  const hash = crypto.createHash('sha256').update('Quean4cai9boJa5a').digest();
  const xored = Buffer.alloc(samplePart.length);
  for (let i = 0; i < samplePart.length; i++) {
    xored[i] = samplePart[i] ^ hash[i % 32];
  }
  const encodedSegPart = xored.toString('base64').replace(/=+$/, '').split('').reverse().join('');
  const variantM3u8 = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MOUFLON:PSCH:v2:Zokee2OhPh9kugh4',
    `#EXT-X-MOUFLON:URI:https://edge-hls.doppiocdn.media/hls/987654/987654_720p_100_${encodedSegPart}_0.mp4`,
    '987654_720p_100_placeholder.mp4',
  ].join('\n');
  const playlistUrl = 'https://edge-hls.doppiocdn.media/hls/987654/987654_720p.m3u8?psch=v2&pkey=Zokee2OhPh9kugh4';

  const serverDecoded = preprocessStripchatM3u8(variantM3u8, playlistUrl);
  const clientDecoded = preprocessStripchatM3u8Client(variantM3u8, playlistUrl);
  assert.equal(clientDecoded, serverDecoded);
  assert.ok(clientDecoded.includes('/987654_720p_100_ab12cd34_0.mp4'));

  // Verify disguised PNG header stripping parity
  const serverStripped = stripDisguisedPngHeader(DISGUISED_PNG_TS);
  const clientStripped = stripDisguisedPngHeaderClient(DISGUISED_PNG_TS);
  assert.equal(serverStripped.stripped, true);
  assert.equal(clientStripped.stripped, true);
  assert.deepEqual(Buffer.from(clientStripped.bytes), serverStripped.buffer);

  // Verify gasHlsProxy native Base64 fast-path returns exact MP4 segment bytes
  const fakeFmp4 = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // ftyp box
    0x69, 0x73, 0x6f, 0x35, 0x00, 0x00, 0x00, 0x01,
    0x69, 0x73, 0x6f, 0x35, 0x61, 0x76, 0x63, 0x31,
  ]);
  const sim = new GasSimulatorEnvironment({
    upstreamHandler: (req): MockUpstreamResponse => {
      if (req.url === 'https://edge-hls.doppiocdn.media/hls/987654/seg.mp4') {
        return {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
          body: fakeFmp4,
        };
      }
      return { status: 404, body: 'not found' };
    },
  });

  const proxySeg = sim.invokeRpc<{
    ok: boolean;
    status: number;
    contentType: string;
    bodyBase64?: string;
  }>('gasHlsProxy', {
    url: 'https://edge-hls.doppiocdn.media/hls/987654/seg.mp4',
    ref: 'https://stripchat.com/',
  });
  assert.equal(proxySeg.ok, true);
  assert.equal(proxySeg.status, 200);
  assert.equal(proxySeg.contentType, 'video/mp4');
  assert.deepEqual(Buffer.from(proxySeg.bodyBase64 || '', 'base64'), fakeFmp4);
});

test('20. Pokakito (po-kaki-to.com) GAS routes, movie.php resolution, Base64 conversion & Range stream proxy', () => {
  const state = {
    njavCalls: 0,
    hkenSolved: false,
    cfSolved: false,
    failNukibooks: false,
    pashalismEmpty: false,
    bigListCount: 0,
  };
  const pw = 'pokakito-gas-test-pw';
  const sim = new GasSimulatorEnvironment({
    initialScriptProperties: {
      APP_PASSWORD_HASH: makeTestPasswordHash(pw),
    },
    upstreamHandler: createComprehensiveMockUpstream(state),
  });
  const token = loginInSim(sim, pw);
  const hdrs = authHeader(token);

  // 1. List endpoint returns Base64 thumbnails
  const listRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/pokakito/list?page=1',
    headers: hdrs,
  });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.ok, true);
  assert.equal(listRes.json.items.length, 1);
  assert.equal(listRes.json.items[0].id, '41142');
  assert.equal(listRes.json.items[0].hasVideo, true);
  assert.ok(String(listRes.json.items[0].thumbnail).startsWith('data:image/png;base64,'));

  // 2. Tags endpoint
  const tagsRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/pokakito/tags',
    headers: hdrs,
  });
  assert.equal(tagsRes.status, 200);
  assert.equal(tagsRes.json.ok, true);
  assert.equal(tagsRes.json.tags.length, 2);

  // 3. Detail endpoint resolves movie.php -> movie2.po-kaki-to.com/41142.mp4 & Base64 images/related
  const detailRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/sites/pokakito/detail?url=${encodeURIComponent('https://www.po-kaki-to.com/archives/41142.html')}`,
    headers: hdrs,
  });
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.json.ok, true);
  const article = detailRes.json.article;
  assert.equal(article.title, 'ポッカキットテスト記事41142');
  assert.equal(article.streams.length, 1);
  assert.equal(article.streams[0].url, 'https://movie2.po-kaki-to.com/41142.mp4');
  assert.equal(article.streams[0].type, 'mp4');
  assert.ok(article.images.length === 1 && String(article.images[0].base64).startsWith('data:image/png;base64,'));
  assert.ok(article.related.length === 1 && String(article.related[0].thumbnail).startsWith('data:image/png;base64,'));

  // 4. POST /api/manga/pages normalizes http://po-kaki-to.com images to https://
  const batchRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/manga/pages',
    headers: { 'Content-Type': 'application/json', ...hdrs },
    body: JSON.stringify({
      urls: ['http://img.po-kaki-to.com/pic1.jpg'],
      referer: 'https://www.po-kaki-to.com/',
    }),
  });
  assert.equal(batchRes.status, 200);
  assert.equal(batchRes.json.ok, true);
  assert.ok(String(batchRes.json.images[0].base64).startsWith('data:image/png;base64,'));

  // 5. GET /api/video extraction for po-kaki-to.com
  const videoRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/video?url=${encodeURIComponent('https://www.po-kaki-to.com/archives/41142.html')}`,
    headers: hdrs,
  });
  assert.equal(videoRes.status, 200);
  assert.equal(videoRes.json.ok, true);
  assert.equal(videoRes.json.video.streams[0].url, 'https://movie2.po-kaki-to.com/41142.mp4');
  assert.ok(String(videoRes.json.video.poster).startsWith('data:image/png;base64,'));

  // 6. gasHlsProxy forwards Referer: https://www.po-kaki-to.com/ and Range 206 for MP4 downloads/playback
  const mp4Range = sim.invokeRpc<{
    ok: boolean;
    status: number;
    contentRange?: string;
    bodyBase64?: string;
  }>('gasHlsProxy', {
    url: 'https://movie2.po-kaki-to.com/41142.mp4',
    range: 'bytes=0-7',
  });
  assert.equal(mp4Range.ok, true);
  assert.equal(mp4Range.status, 206);
  assert.equal(mp4Range.contentRange, 'bytes 0-7/16');
  assert.equal(Buffer.from(mp4Range.bodyBase64 || '', 'base64').toString('utf8'), '00000018');
  const mp4UpstreamCall = sim.upstreamCallLog.find((c) => c.url.includes('movie2.po-kaki-to.com/41142.mp4'));
  assert.equal(mp4UpstreamCall?.headers.Referer, 'https://www.po-kaki-to.com/');
});

test('21. 匿名文セ (Bunse): GAS RPC routes & real Node WebSocket 1-on-1 matching / rooms / typing / isolation', async () => {
  const pw = 'bunse-gas-ws-test-pw';
  const sim = new GasSimulatorEnvironment({
    initialScriptProperties: {
      APP_PASSWORD_HASH: makeTestPasswordHash(pw),
    },
    upstreamHandler: createComprehensiveMockUpstream({
      njavCalls: 0,
      hkenSolved: false,
      cfSolved: false,
      failNukibooks: false,
      pashalismEmpty: false,
      bigListCount: 0,
    }),
  });
  const token = loginInSim(sim, pw);
  const hdrs = { 'Content-Type': 'application/json', ...authHeader(token) };

  // 1. GAS RPC: Create passcode-protected room & verify passcodeHash is never exposed
  const createRes = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/bunse/rooms',
    headers: hdrs,
    body: JSON.stringify({
      participantId: 'gas_user_alpha_01',
      nickname: 'アルファ',
      role: 'seme',
      title: '秘密のロールプレイルーム',
      category: 'nari',
      maxParticipants: 4,
      passcode: 'secret123',
      intro: '甘々シチュ歓迎',
    }),
  });
  assert.equal(createRes.status, 201);
  assert.equal(createRes.json.ok, true);
  assert.equal(createRes.json.room.hasPasscode, true);
  assert.equal(createRes.json.room.passcodeHash, undefined);
  assert.equal(createRes.json.room.passcodeSalt, undefined);
  const gasRoomId = createRes.json.room.id as string;

  // Wrong passcode rejected
  const badJoin = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: `/api/bunse/rooms/${gasRoomId}/join`,
    headers: hdrs,
    body: JSON.stringify({
      participantId: 'gas_user_beta_02',
      nickname: 'ベータ',
      role: 'uke',
      passcode: 'wrong',
    }),
  });
  assert.equal(badJoin.status, 400);
  assert.equal(badJoin.json.ok, false);

  // Correct passcode succeeds
  const goodJoin = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: `/api/bunse/rooms/${gasRoomId}/join`,
    headers: hdrs,
    body: JSON.stringify({
      participantId: 'gas_user_beta_02',
      nickname: 'ベータ',
      role: 'uke',
      passcode: 'secret123',
    }),
  });
  assert.equal(goodJoin.status, 200);
  assert.equal(goodJoin.json.ok, true);
  assert.equal(goodJoin.json.room.participantCount, 2);

  // Idempotent message + typing indicator in GAS
  const msg1 = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: `/api/bunse/rooms/${gasRoomId}/messages`,
    headers: hdrs,
    body: JSON.stringify({
      participantId: 'gas_user_beta_02',
      kind: 'action',
      body: 'そっと近づく',
      clientMsgId: 'client_msg_01',
    }),
  });
  assert.equal(msg1.status, 201);
  const msg1Dup = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: `/api/bunse/rooms/${gasRoomId}/messages`,
    headers: hdrs,
    body: JSON.stringify({
      participantId: 'gas_user_beta_02',
      kind: 'action',
      body: 'そっと近づく',
      clientMsgId: 'client_msg_01',
    }),
  });
  assert.equal(msg1Dup.json.message.id, msg1.json.message.id);

  // 1-on-1 matching in GAS pairs compatible real users & keeps matched room out of public directory
  const m1 = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/bunse/match/join',
    headers: hdrs,
    body: JSON.stringify({
      participantId: 'gas_match_user_1',
      nickname: '待ち人A',
      role: 'seme',
      desiredRole: 'uke',
      tags: ['甘々'],
    }),
  });
  assert.equal(m1.json.status, 'waiting');

  const m2 = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/bunse/match/join',
    headers: hdrs,
    body: JSON.stringify({
      participantId: 'gas_match_user_2',
      nickname: '待ち人B',
      role: 'uke',
      desiredRole: 'seme',
      tags: ['甘々'],
    }),
  });
  assert.equal(m2.json.status, 'matched');
  assert.ok(m2.json.roomId);

  const listAfterMatch = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/bunse/rooms',
    headers: authHeader(token),
  });
  assert.ok(
    !listAfterMatch.json.rooms.some((r: { id: string }) => r.id === m2.json.roomId),
    'Matched private 1-on-1 room must not leak into public directory',
  );

  // 2. Real Node.js Express + WebSocket integration test
  const prevDataDir = process.env.BUNSE_DATA_DIR;
  const prevAppPwHash = process.env.APP_PASSWORD_HASH;
  const tmpBunseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunse_ws_test_'));
  process.env.BUNSE_DATA_DIR = tmpBunseDir;
  process.env.APP_PASSWORD_HASH = makeTestPasswordHash(pw);

  const apiApp = createApiApp();
  const server = http.createServer(apiApp);
  attachBunseWebSocketServer(server, verifyAuthToken);

  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const wsBase = `ws://127.0.0.1:${addr.port}/ws/bunse`;

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pw }),
    });
    const loginJson = (await loginRes.json()) as { ok: boolean; token: string };
    assert.equal(loginJson.ok, true);
    const nodeToken = loginJson.token;

    // Unauthorized WebSocket upgrade is rejected
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const badWs = new WebSocket(`${wsBase}?token=invalid_token`);
          badWs.on('open', () => {
            badWs.close();
            resolve();
          });
          badWs.on('error', (err) => reject(err));
        }),
    );

    const openWs = (pid: string) =>
      new Promise<{ ws: WebSocket; queue: Array<Record<string, unknown>> }>((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}?token=${encodeURIComponent(nodeToken)}`);
        const queue: Array<Record<string, unknown>> = [];
        ws.on('message', (buf) => {
          queue.push(JSON.parse(buf.toString('utf8')) as Record<string, unknown>);
        });
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'auth', participantId: pid }));
          resolve({ ws, queue });
        });
        ws.on('error', reject);
      });

    const waitForEvent = async (
      queue: Array<Record<string, unknown>>,
      pred: (ev: Record<string, unknown>) => boolean,
    ) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const idx = queue.findIndex(pred);
        if (idx >= 0) return queue.splice(idx, 1)[0];
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('Timed out waiting for WebSocket event');
    };

    const peerA = await openWs('ws_peer_alpha_01');
    const peerB = await openWs('ws_peer_beta_02');

    await waitForEvent(peerA.queue, (e) => e.type === 'auth:ok');
    await waitForEvent(peerB.queue, (e) => e.type === 'auth:ok');

    // Peer A enters 1-on-1 match queue -> waiting
    peerA.ws.send(
      JSON.stringify({
        type: 'match:join',
        participantId: 'ws_peer_alpha_01',
        nickname: 'ユーザーA',
        role: 'seme',
        desiredRole: 'uke',
        tags: ['甘々'],
      }),
    );
    const waitingEv = await waitForEvent(peerA.queue, (e) => e.type === 'match:status');
    assert.equal(waitingEv.status, 'waiting');

    // Peer B enters compatible match queue -> BOTH receive match:found with same private room
    peerB.ws.send(
      JSON.stringify({
        type: 'match:join',
        participantId: 'ws_peer_beta_02',
        nickname: 'ユーザーB',
        role: 'uke',
        desiredRole: 'seme',
        tags: ['甘々'],
      }),
    );
    const matchA = await waitForEvent(peerA.queue, (e) => e.type === 'match:found');
    const matchB = await waitForEvent(peerB.queue, (e) => e.type === 'match:found');
    assert.equal(matchA.roomId, matchB.roomId);
    const matchedRoomId = String(matchA.roomId);

    // Sync both sockets into the room
    peerA.ws.send(
      JSON.stringify({ type: 'room:sync', roomId: matchedRoomId, participantId: 'ws_peer_alpha_01' }),
    );
    peerB.ws.send(
      JSON.stringify({ type: 'room:sync', roomId: matchedRoomId, participantId: 'ws_peer_beta_02' }),
    );
    await waitForEvent(peerA.queue, (e) => e.type === 'room:state');
    await waitForEvent(peerB.queue, (e) => e.type === 'room:state');

    // 3rd unauthorized user cannot join private matched room
    const outsiderRes = await fetch(`${baseUrl}/api/bunse/rooms/${matchedRoomId}/join`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${nodeToken}`,
      },
      body: JSON.stringify({
        participantId: 'ws_outsider_99',
        nickname: '部外者',
        role: 'unspecified',
      }),
    });
    assert.equal(outsiderRes.status, 400);

    // Typing broadcast reaches Peer B
    peerA.ws.send(
      JSON.stringify({
        type: 'room:typing',
        roomId: matchedRoomId,
        participantId: 'ws_peer_alpha_01',
        nickname: 'ユーザーA',
        isTyping: true,
      }),
    );
    const typingEv = await waitForEvent(peerB.queue, (e) => e.type === 'room:typing');
    assert.equal(typingEv.isTyping, true);

    // Real-time message reaches Peer B & idempotent resend returns ack without duplicating
    peerA.ws.send(
      JSON.stringify({
        type: 'room:message',
        roomId: matchedRoomId,
        participantId: 'ws_peer_alpha_01',
        kind: 'talk',
        body: 'こんばんは、よろしくね',
        clientMsgId: 'ws_cmsg_001',
      }),
    );
    const msgEvB = await waitForEvent(
      peerB.queue,
      (e) =>
        e.type === 'room:message' &&
        (e.message as { body?: string })?.body === 'こんばんは、よろしくね',
    );
    assert.equal((msgEvB.message as { senderName?: string }).senderName, 'ユーザーA');

    peerA.ws.send(
      JSON.stringify({
        type: 'room:message',
        roomId: matchedRoomId,
        participantId: 'ws_peer_alpha_01',
        kind: 'talk',
        body: 'こんばんは、よろしくね',
        clientMsgId: 'ws_cmsg_001',
      }),
    );
    const ackEv = await waitForEvent(peerA.queue, (e) => e.type === 'room:ack');
    assert.equal(ackEv.clientMsgId, 'ws_cmsg_001');

    const closeWs = (ws: WebSocket) =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        ws.once('close', () => resolve());
        ws.close();
      });

    await Promise.all([closeWs(peerA.ws), closeWs(peerB.ws)]);
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpBunseDir, { recursive: true, force: true });
    if (prevDataDir === undefined) delete process.env.BUNSE_DATA_DIR;
    else process.env.BUNSE_DATA_DIR = prevDataDir;
    if (prevAppPwHash === undefined) delete process.env.APP_PASSWORD_HASH;
    else process.env.APP_PASSWORD_HASH = prevAppPwHash;
  }
});

test('22. New sites integration (ASMR Base64 audio, Eporner, xHamster, Rule34Video, Twidouga, RedGIFs, Booru, nhentai, E-Hentai, LongNovel)', () => {
  const pw = 'new-sites-gas-test-pw';
  const sim = new GasSimulatorEnvironment({
    initialScriptProperties: {
      APP_PASSWORD_HASH: makeTestPasswordHash(pw),
    },
    upstreamHandler: createComprehensiveMockUpstream({
      njavCalls: 0,
      hkenSolved: false,
      cfSolved: false,
      failNukibooks: false,
      pashalismEmpty: false,
      bigListCount: 0,
    }),
  });
  const token = loginInSim(sim, pw);
  const hdrs = authHeader(token);

  // 1. ASMR.one works + detail + Range Base64 audio chunk
  const asmrList = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/asmr/list?q=%E8%80%B3%E3%81%8B%E3%81%8D&page=1',
    headers: hdrs,
  });
  assert.equal(asmrList.status, 200);
  assert.equal(asmrList.json.ok, true);
  assert.equal(asmrList.json.works[0].sourceId, 'RJ100501');
  assert.ok(String(asmrList.json.works[0].thumbnail).startsWith('data:image/png;base64,'));

  const asmrDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/asmr/detail?id=100501',
    headers: hdrs,
  });
  assert.equal(asmrDetail.status, 200);
  assert.equal(asmrDetail.json.ok, true);
  assert.equal(asmrDetail.json.detail.tracks[0].children[0].title, 'track01.mp3');

  const asmrAudio1 = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/sites/asmr/audio-base64?url=${encodeURIComponent('https://api.asmr-200.com/api/media/stream/100501/0')}&start=0&chunkSize=${256 * 1024}`,
    headers: hdrs,
  });
  assert.equal(asmrAudio1.status, 200);
  assert.equal(asmrAudio1.json.ok, true);
  assert.equal(asmrAudio1.json.totalBytes, 300 * 1024);
  assert.equal(asmrAudio1.json.start, 0);
  assert.equal(asmrAudio1.json.end, 256 * 1024 - 1);
  assert.equal(asmrAudio1.json.hasMore, true);
  const chunk1Buf = Buffer.from(asmrAudio1.json.base64, 'base64');
  assert.equal(chunk1Buf.length, 256 * 1024);
  assert.equal(chunk1Buf.subarray(0, 19).toString('utf8'), 'ID3_ASMR_AUDIO_300K');

  const asmrAudio2 = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/sites/asmr/audio-base64?url=${encodeURIComponent('https://api.asmr-200.com/api/media/stream/100501/0')}&start=${asmrAudio1.json.end + 1}&chunkSize=${256 * 1024}`,
    headers: hdrs,
  });
  assert.equal(asmrAudio2.status, 200);
  assert.equal(asmrAudio2.json.ok, true);
  assert.equal(asmrAudio2.json.start, 256 * 1024);
  assert.equal(asmrAudio2.json.end, 300 * 1024 - 1);
  assert.equal(asmrAudio2.json.hasMore, false);
  const chunk2Buf = Buffer.from(asmrAudio2.json.base64, 'base64');
  assert.equal(chunk1Buf.length + chunk2Buf.length, 300 * 1024);

  // 2. Eporner list + video detail XHR extraction
  const epList = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/eporner/list?page=1',
    headers: hdrs,
  });
  assert.equal(epList.status, 200);
  assert.equal(epList.json.videos[0].slug, 'ep123abc');

  const epVideo = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/video?site=eporner&url=${encodeURIComponent('https://www.eporner.com/video-ep123abc/test-video/')}`,
    headers: hdrs,
  });
  assert.equal(epVideo.status, 200);
  assert.equal(epVideo.json.video.streams[0].quality, '1080p');

  // 3. xHamster list + video detail extraction
  const xhList = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/xhamster/list?page=1',
    headers: hdrs,
  });
  assert.equal(xhList.status, 200);
  assert.equal(xhList.json.videos[0].title, 'xHamster テスト動画');

  const xhVideo = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/video?site=xhamster&url=${encodeURIComponent('https://jp.xhamster.com/videos/test-xh-555')}`,
    headers: hdrs,
  });
  assert.equal(xhVideo.status, 200);
  assert.equal(xhVideo.json.video.streams[0].type, 'hls');

  // 4. Rule34Video list + video detail extraction
  const r34List = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/rule34video/list?page=1',
    headers: hdrs,
  });
  assert.equal(r34List.status, 200);
  assert.equal(r34List.json.videos[0].code, 'R34-88801');

  const r34Video = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/video?site=rule34video&url=${encodeURIComponent('https://rule34video.com/video/88801/test-3d/')}`,
    headers: hdrs,
  });
  assert.equal(r34Video.status, 200);
  assert.equal(r34Video.json.video.streams[0].quality, '720p');

  // 5. Twidouga list + video resolution
  const twdList = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/twidouga/list?period=daily',
    headers: hdrs,
  });
  assert.equal(twdList.status, 200);
  assert.equal(twdList.json.videos.length, 1);

  const twdVideo = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/video?site=twidouga&slug=${encodeURIComponent(twdList.json.videos[0].slug)}`,
    headers: hdrs,
  });
  assert.equal(twdVideo.status, 200);
  assert.ok(twdVideo.json.video.streams[0].url.includes('video.twimg.com'));

  // 6. RedGIFs list
  const rgList = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/redgifs/list?order=trending&page=1',
    headers: hdrs,
  });
  assert.equal(rgList.status, 200);
  assert.equal(rgList.json.items[0].id, 'rgtest001');
  assert.equal(rgList.json.items[0].hasAudio, true);

  // 7. Booru (Xbooru & Yande.re) + full image Base64 proxy
  const booruList = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/booru/list?source=xbooru&tags=maid&page=1',
    headers: hdrs,
  });
  assert.equal(booruList.status, 200);
  assert.equal(booruList.json.posts[0].isAnimated, true);

  const booruImg = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/sites/booru/image?source=xbooru&url=${encodeURIComponent('https://img.xbooru.com/full7001.gif')}`,
    headers: hdrs,
  });
  assert.equal(booruImg.status, 200);
  assert.ok(String(booruImg.json.base64).startsWith('data:image/png;base64,'));

  // 8. nhentai list + detail
  const nhList = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/nhentai/list?page=1',
    headers: hdrs,
  });
  assert.equal(nhList.status, 200);
  assert.equal(nhList.json.items[0].id, '450001');

  const nhDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/nhentai/detail?id=450001',
    headers: hdrs,
  });
  assert.equal(nhDetail.status, 200);
  assert.equal(nhDetail.json.manga.pageUrls.length, 2);

  // 9. E-Hentai list + detail + /s/ reader page Base64 resolution in /api/manga/pages
  const ehList = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/ehentai/list?page=1',
    headers: hdrs,
  });
  assert.equal(ehList.status, 200);
  assert.equal(ehList.json.items[0].id, '300001');

  const ehDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/sites/ehentai/detail?url=${encodeURIComponent('https://e-hentai.org/g/300001/abcdef1234/')}`,
    headers: hdrs,
  });
  assert.equal(ehDetail.status, 200);
  assert.equal(ehDetail.json.manga.pageUrls.length, 2);
  assert.equal(ehDetail.json.manga.pageUrls[0], 'https://e-hentai.org/s/1111111111/300001-1');
  assert.equal(ehDetail.json.manga.pageUrls[1], 'https://e-hentai.org/s/2222222222/300001-9');

  const ehPages = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'POST',
    path: '/api/manga/pages',
    headers: { 'Content-Type': 'application/json', ...hdrs },
    body: JSON.stringify({
      urls: [
        'https://e-hentai.org/s/1111111111/300001-1',
        'https://e-hentai.org/s/2222222222/300001-9',
      ],
      referer: 'https://e-hentai.org/',
    }),
  });
  assert.equal(ehPages.status, 200);
  assert.equal(ehPages.json.images.length, 2);
  assert.ok(String(ehPages.json.images[0].base64).startsWith('data:image/png;base64,'));

  // 10. LongNovel (Pixiv + Kakuyomu)
  const lnPixivList = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/longnovel/list?source=pixiv&page=1',
    headers: hdrs,
  });
  assert.equal(lnPixivList.status, 200);
  assert.equal(lnPixivList.json.items[0].seriesId, '8001');

  const lnPixivDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/longnovel/detail?source=pixiv&id=9001',
    headers: hdrs,
  });
  assert.equal(lnPixivDetail.status, 200);
  assert.equal(lnPixivDetail.json.novel.chapters.length, 2);

  const lnKakuyomuList = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/longnovel/list?source=kakuyomu&page=1',
    headers: hdrs,
  });
  assert.equal(lnKakuyomuList.status, 200);
  assert.equal(lnKakuyomuList.json.items[0].id, '168001');

  // 11. Booru empty 0-result response returns empty list cleanly
  const booruEmpty = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/booru/list?source=xbooru&tags=emptyzero&page=1',
    headers: hdrs,
  });
  assert.equal(booruEmpty.status, 200);
  assert.equal(booruEmpty.json.ok, true);
  assert.equal(booruEmpty.json.posts.length, 0);

  // 12. Pixiv R-18 pickup + detail + Base64 image proxy + host validation
  const pixivPickup = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/pixiv/list?mode=pickup&page=1',
    headers: hdrs,
  });
  assert.equal(pixivPickup.status, 200);
  assert.equal(pixivPickup.json.ok, true);
  assert.equal(pixivPickup.json.items[0].id, '990011');
  assert.equal(pixivPickup.json.items[0].xRestrict, 1);
  assert.ok(String(pixivPickup.json.items[0].thumbnail).startsWith('data:image/png;base64,'));

  const pixivSearch = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/sites/pixiv/list?mode=search&q=${encodeURIComponent('オリジナル')}&page=1`,
    headers: { ...hdrs, 'x-pixiv-cookie': 'PHPSESSID=testsession_token' },
  });
  assert.equal(pixivSearch.status, 200);
  assert.equal(pixivSearch.json.ok, true);
  assert.equal(pixivSearch.json.items[0].id, '990022');

  const pixivDetail = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: '/api/sites/pixiv/detail?id=990011',
    headers: hdrs,
  });
  assert.equal(pixivDetail.status, 200);
  assert.equal(pixivDetail.json.ok, true);
  assert.equal(pixivDetail.json.detail.pages.length, 2);
  assert.ok(String(pixivDetail.json.detail.initialBase64).startsWith('data:image/png;base64,'));

  const pixivImg = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/sites/pixiv/image?id=990011&url=${encodeURIComponent('https://i.pximg.net/img-original/img/2026/01/01/990011_p0.png')}`,
    headers: hdrs,
  });
  assert.equal(pixivImg.status, 200);
  assert.equal(pixivImg.json.ok, true);
  assert.ok(String(pixivImg.json.base64).startsWith('data:image/png;base64,'));

  const pixivBlockedImg = sim.invokeRpc<ApiResult>('gasApiDispatch', {
    method: 'GET',
    path: `/api/sites/pixiv/image?id=990011&url=${encodeURIComponent('https://evil.example.com/payload.png')}`,
    headers: hdrs,
  });
  assert.equal(pixivBlockedImg.status, 400);
});

async function main() {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.run();
      console.log(`PASS: ${t.name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL: ${t.name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }
  console.log(`\n[test-gas] ${passed}/${tests.length} test suites passed`);
  if (passed !== tests.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
