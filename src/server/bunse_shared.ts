import crypto from 'node:crypto';
import type {
  BunseCategory,
  BunseMessage,
  BunseMessageKind,
  BunseParticipant,
  BunseRole,
  BunseRoom,
} from '../types.ts';

export const BUNSE_ROOM_TTL_MS = 24 * 60 * 60 * 1000;
export const BUNSE_MATCH_WAIT_TTL_MS = 15 * 60 * 1000;
export const BUNSE_MATCH_ASSIGNMENT_TTL_MS = 10 * 60 * 1000;
export const BUNSE_MAX_MESSAGES_PER_ROOM = 250;
export const BUNSE_MAX_NICKNAME_LEN = 20;
export const BUNSE_MAX_TITLE_LEN = 48;
export const BUNSE_MAX_INTRO_LEN = 160;
export const BUNSE_MAX_MESSAGE_LEN = 1000;
export const BUNSE_MAX_PASSCODE_LEN = 32;
export const BUNSE_MAX_ROOMS = 200;

export const BUNSE_PARTICIPANT_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

export interface StoredBunseRoom {
  id: string;
  title: string;
  category: BunseCategory;
  intro: string;
  maxParticipants: number;
  passcodeSalt?: string;
  passcodeHash?: string;
  isMatchedPair?: boolean;
  participants: BunseParticipant[];
  messages: BunseMessage[];
  lastMessageAt: number;
  lastMessagePreview?: string;
  createdAt: number;
  expiresAt: number;
}

export interface StoredBunseMatchEntry {
  participantId: string;
  nickname: string;
  role: BunseRole;
  desiredRole: BunseRole;
  tags: string[];
  intro: string;
  waitingSince: number;
  lastSeenAt: number;
}

export interface StoredBunseMatchAssignment {
  roomId: string;
  createdAt: number;
}

export interface BunseDbSchema {
  version: 1;
  rooms: StoredBunseRoom[];
  matchQueue: StoredBunseMatchEntry[];
  matchedAssignments: Record<string, StoredBunseMatchAssignment>;
}

const VALID_CATEGORIES = new Set<BunseCategory>(['1on1', 'group', 'nari', 'free']);
const VALID_ROLES = new Set<BunseRole>(['seme', 'uke', 'liba', 'unspecified']);

export function countCodePoints(text: string): number {
  return Array.from(text).length;
}

export function sliceCodePoints(text: string, maxLen: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxLen) return text;
  return chars.slice(0, maxLen).join('');
}

export function validateBunseCategory(value: unknown): BunseCategory | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim() as BunseCategory;
  return VALID_CATEGORIES.has(clean) ? clean : null;
}

export function validateBunseRole(value: unknown): BunseRole {
  if (typeof value !== 'string') return 'unspecified';
  const clean = value.trim() as BunseRole;
  return VALID_ROLES.has(clean) ? clean : 'unspecified';
}

export function validateBunseMessageKind(value: unknown): BunseMessageKind {
  if (value === 'action') return 'action';
  return 'talk';
}

export function normalizeBunseParticipantId(value: unknown): string {
  if (typeof value !== 'string') return '';
  const clean = value.trim();
  return BUNSE_PARTICIPANT_ID_RE.test(clean) ? clean : '';
}

export function normalizeBunseNickname(value: unknown): string {
  if (typeof value !== 'string') return '匿名さん';
  const clean = sliceCodePoints(value.replace(/[\r\n\t]+/g, ' ').trim(), BUNSE_MAX_NICKNAME_LEN);
  return clean || '匿名さん';
}

export function normalizeBunseTitle(
  value: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof value !== 'string') {
    return { ok: false, error: 'ルームタイトルを入力してください' };
  }
  const clean = value.replace(/[\r\n\t]+/g, ' ').trim();
  if (!clean) {
    return { ok: false, error: 'ルームタイトルを入力してください' };
  }
  if (countCodePoints(clean) > BUNSE_MAX_TITLE_LEN) {
    return {
      ok: false,
      error: `ルームタイトルは${BUNSE_MAX_TITLE_LEN}文字以内にしてください`,
    };
  }
  return { ok: true, value: clean };
}

export function normalizeBunseIntro(value: unknown): string {
  if (typeof value !== 'string') return '';
  return sliceCodePoints(value.replace(/\r\n/g, '\n').trim(), BUNSE_MAX_INTRO_LEN);
}

export function normalizeBunseTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const clean = sliceCodePoints(item.replace(/[\r\n\t]+/g, ' ').trim(), 20);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 5) break;
  }
  return out;
}

export function normalizeBunseMaxParticipants(
  category: BunseCategory,
  rawMax: unknown,
): number {
  if (category === '1on1') return 2;
  const parsed = Number(rawMax);
  if (!Number.isFinite(parsed)) return 8;
  return Math.max(2, Math.min(20, Math.floor(parsed)));
}

export function normalizeBunsePasscode(value: unknown): string {
  if (typeof value !== 'string') return '';
  return sliceCodePoints(value.trim(), BUNSE_MAX_PASSCODE_LEN);
}

export function normalizeBunseMessageBody(
  value: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof value !== 'string') {
    return { ok: false, error: 'メッセージを入力してください' };
  }
  const clean = value.replace(/\r\n/g, '\n').trim();
  if (!clean) {
    return { ok: false, error: 'メッセージを入力してください' };
  }
  if (countCodePoints(clean) > BUNSE_MAX_MESSAGE_LEN) {
    return {
      ok: false,
      error: `メッセージは${BUNSE_MAX_MESSAGE_LEN}文字以内にしてください`,
    };
  }
  return { ok: true, value: clean };
}

export function normalizeBunseClientMsgId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.trim();
  if (!clean) return undefined;
  return BUNSE_PARTICIPANT_ID_RE.test(clean) ? clean : undefined;
}

export function hashBunsePasscode(passcode: string): { salt: string; hash: string } {
  const salt = crypto.randomBytes(8).toString('hex');
  const hash = crypto.createHash('sha256').update(`${salt}:${passcode}`).digest('hex');
  return { salt, hash };
}

export function verifyBunsePasscode(
  passcode: string,
  salt?: string,
  expectedHash?: string,
): boolean {
  if (!expectedHash) return true;
  if (!passcode || !salt) return false;
  const derivedHex = crypto
    .createHash('sha256')
    .update(`${salt}:${passcode}`)
    .digest('hex');
  try {
    const a = Buffer.from(derivedHex, 'hex');
    const b = Buffer.from(expectedHash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function roleMatchesDesired(desired: BunseRole, candidateRole: BunseRole): boolean {
  if (desired === 'unspecified' || candidateRole === 'unspecified') return true;
  if (desired === 'liba' || candidateRole === 'liba') return true;
  return desired === candidateRole;
}

export function areBunseRolesCompatible(
  aRole: BunseRole,
  aDesired: BunseRole,
  bRole: BunseRole,
  bDesired: BunseRole,
): boolean {
  return roleMatchesDesired(aDesired, bRole) && roleMatchesDesired(bDesired, aRole);
}

export function toPublicBunseRoom(stored: StoredBunseRoom): BunseRoom {
  return {
    id: stored.id,
    title: stored.title,
    category: stored.category,
    intro: stored.intro,
    maxParticipants: stored.maxParticipants,
    hasPasscode: Boolean(stored.passcodeHash),
    isMatchedPair: Boolean(stored.isMatchedPair),
    participantCount: stored.participants.length,
    participants: stored.participants.map((p) => ({ ...p })),
    lastMessageAt: stored.lastMessageAt,
    lastMessagePreview: stored.lastMessagePreview,
    createdAt: stored.createdAt,
    expiresAt: stored.expiresAt,
  };
}

export function makeMessagePreview(kind: BunseMessageKind, body: string): string {
  const singleLine = body.replace(/\s+/g, ' ').trim();
  const formatted = kind === 'action' ? `*${singleLine}*` : singleLine;
  return sliceCodePoints(formatted, 60);
}

export function pruneExpiredBunseDb(db: BunseDbSchema, now = Date.now()): boolean {
  let changed = false;

  const activeRooms: StoredBunseRoom[] = [];
  const activeRoomIds = new Set<string>();
  for (const room of db.rooms) {
    if (!room || typeof room.expiresAt !== 'number' || room.expiresAt <= now) {
      changed = true;
      continue;
    }
    if (room.participants.length === 0 && now - room.lastMessageAt > 5 * 60 * 1000) {
      changed = true;
      continue;
    }
    activeRooms.push(room);
    activeRoomIds.add(room.id);
  }

  if (activeRooms.length > BUNSE_MAX_ROOMS) {
    activeRooms.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
    activeRooms.length = BUNSE_MAX_ROOMS;
    activeRoomIds.clear();
    for (const r of activeRooms) activeRoomIds.add(r.id);
    changed = true;
  }

  const activeQueue = db.matchQueue.filter((entry) => {
    const alive =
      entry &&
      typeof entry.lastSeenAt === 'number' &&
      now - entry.lastSeenAt <= BUNSE_MATCH_WAIT_TTL_MS;
    if (!alive) changed = true;
    return alive;
  });

  const nextAssignments: Record<string, StoredBunseMatchAssignment> = {};
  for (const [pid, assignment] of Object.entries(db.matchedAssignments)) {
    if (
      assignment &&
      activeRoomIds.has(assignment.roomId) &&
      now - assignment.createdAt <= BUNSE_MATCH_ASSIGNMENT_TTL_MS
    ) {
      const targetRoom = activeRooms.find((r) => r.id === assignment.roomId);
      if (targetRoom && targetRoom.participants.some((p) => p.participantId === pid)) {
        nextAssignments[pid] = assignment;
        continue;
      }
    }
    changed = true;
  }

  db.rooms = activeRooms;
  db.matchQueue = activeQueue;
  db.matchedAssignments = nextAssignments;
  return changed;
}

export function queryPublicBunseRooms(
  rooms: StoredBunseRoom[],
  opts: { category?: string; q?: string },
): BunseRoom[] {
  const cat = opts.category && opts.category !== 'all' ? validateBunseCategory(opts.category) : null;
  const q = (opts.q || '').trim().toLowerCase();

  return rooms
    .filter((room) => {
      if (room.isMatchedPair) return false;
      if (cat && room.category !== cat) return false;
      if (q) {
        const hay = `${room.title}\n${room.intro}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
    .map(toPublicBunseRoom);
}

export const ROLE_LABELS: Record<BunseRole, string> = {
  seme: '攻め・リード',
  uke: '受け・M',
  liba: 'リバ・両方',
  unspecified: '指定なし',
};
