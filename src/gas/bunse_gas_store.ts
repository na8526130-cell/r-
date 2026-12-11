import crypto from 'node:crypto';
import type {
  BunseMatchStatus,
  BunseMessage,
  BunseRoom,
} from '../types.ts';
import {
  areBunseRolesCompatible,
  BUNSE_MAX_MESSAGES_PER_ROOM,
  BUNSE_ROOM_TTL_MS,
  hashBunsePasscode,
  makeMessagePreview,
  normalizeBunseClientMsgId,
  normalizeBunseIntro,
  normalizeBunseMaxParticipants,
  normalizeBunseMessageBody,
  normalizeBunseNickname,
  normalizeBunseParticipantId,
  normalizeBunsePasscode,
  normalizeBunseTags,
  normalizeBunseTitle,
  pruneExpiredBunseDb,
  queryPublicBunseRooms,
  ROLE_LABELS,
  toPublicBunseRoom,
  validateBunseCategory,
  validateBunseMessageKind,
  validateBunseRole,
  verifyBunsePasscode,
} from '../server/bunse_shared.ts';
import type { BunseDbSchema, StoredBunseRoom } from '../server/bunse_shared.ts';

interface GasScriptPropertiesLike {
  getProperty(key: string): string | null;
  setProperty(key: string, value: string): void;
  deleteProperty?(key: string): void;
}

interface GasCacheLike {
  get(key: string): string | null;
  put(key: string, value: string, expirationInSeconds?: number): void;
}

const DB_META_KEY = 'bunse_db_meta';
const DB_CHUNK_PREFIX = 'bunse_db_c_';
const PROPS_CHUNK_CHARS = 7800;

function getProps(): GasScriptPropertiesLike | null {
  try {
    const g = globalThis as unknown as {
      PropertiesService?: { getScriptProperties?: () => GasScriptPropertiesLike };
    };
    return g.PropertiesService?.getScriptProperties?.() ?? null;
  } catch {
    return null;
  }
}

function getCache(): GasCacheLike | null {
  try {
    const g = globalThis as unknown as {
      CacheService?: { getScriptCache?: () => GasCacheLike };
    };
    return g.CacheService?.getScriptCache?.() ?? null;
  } catch {
    return null;
  }
}

function withGasLock<T>(fn: () => T): T {
  let lock: { waitLock?: (ms: number) => void; releaseLock?: () => void } | null = null;
  try {
    const g = globalThis as unknown as {
      LockService?: { getScriptLock?: () => { waitLock?: (ms: number) => void; releaseLock?: () => void } };
    };
    lock = g.LockService?.getScriptLock?.() ?? null;
    lock?.waitLock?.(8000);
  } catch {
    lock = null;
  }
  try {
    return fn();
  } finally {
    try {
      lock?.releaseLock?.();
    } catch {
      // ignore unlock error
    }
  }
}

function emptyDb(): BunseDbSchema {
  return { version: 1, rooms: [], matchQueue: [], matchedAssignments: {} };
}

function readDbRaw(): BunseDbSchema {
  const props = getProps();
  if (!props) return emptyDb();

  const metaRaw = props.getProperty(DB_META_KEY);
  if (!metaRaw) return emptyDb();

  try {
    const meta = JSON.parse(metaRaw) as { count?: number };
    const count = Number(meta?.count) || 0;
    if (count <= 0 || count > 80) return emptyDb();
    const parts: string[] = [];
    for (let i = 0; i < count; i++) {
      const part = props.getProperty(`${DB_CHUNK_PREFIX}${i}`);
      if (typeof part !== 'string') return emptyDb();
      parts.push(part);
    }
    const parsed = JSON.parse(parts.join('')) as Partial<BunseDbSchema>;
    return {
      version: 1,
      rooms: Array.isArray(parsed.rooms) ? parsed.rooms : [],
      matchQueue: Array.isArray(parsed.matchQueue) ? parsed.matchQueue : [],
      matchedAssignments:
        parsed.matchedAssignments &&
        typeof parsed.matchedAssignments === 'object' &&
        !Array.isArray(parsed.matchedAssignments)
          ? parsed.matchedAssignments
          : {},
    };
  } catch {
    return emptyDb();
  }
}

function writeDbRaw(db: BunseDbSchema): void {
  const props = getProps();
  if (!props) return;

  const prevMetaRaw = props.getProperty(DB_META_KEY);
  let prevCount = 0;
  if (prevMetaRaw) {
    try {
      prevCount = Number((JSON.parse(prevMetaRaw) as { count?: number })?.count) || 0;
    } catch {
      prevCount = 0;
    }
  }

  const json = JSON.stringify(db);
  const nextCount = Math.max(1, Math.ceil(json.length / PROPS_CHUNK_CHARS));
  for (let i = 0; i < nextCount; i++) {
    props.setProperty(
      `${DB_CHUNK_PREFIX}${i}`,
      json.slice(i * PROPS_CHUNK_CHARS, (i + 1) * PROPS_CHUNK_CHARS),
    );
  }
  props.setProperty(DB_META_KEY, JSON.stringify({ count: nextCount }));
  if (prevCount > nextCount && props.deleteProperty) {
    for (let i = nextCount; i < prevCount; i++) {
      props.deleteProperty(`${DB_CHUNK_PREFIX}${i}`);
    }
  }
}

function loadAndPruneDb(): { db: BunseDbSchema; changed: boolean } {
  const db = readDbRaw();
  const changed = pruneExpiredBunseDb(db, Date.now());
  return { db, changed };
}

const memTypingFallback = new Map<string, { data: Record<string, { nickname: string; at: number }>; exp: number }>();

function getRoomTypingList(roomId: string, excludeParticipantId: string): Array<{ participantId: string; nickname: string }> {
  const now = Date.now();
  const key = `bunse_typ_${roomId}`;
  const cache = getCache();
  let map: Record<string, { nickname: string; at: number }> = {};
  try {
    const raw = cache ? cache.get(key) : (() => {
      const hit = memTypingFallback.get(key);
      return hit && hit.exp > now ? JSON.stringify(hit.data) : null;
    })();
    if (raw) {
      map = JSON.parse(raw) as Record<string, { nickname: string; at: number }>;
    }
  } catch {
    map = {};
  }

  const active: Array<{ participantId: string; nickname: string }> = [];
  for (const [pid, info] of Object.entries(map)) {
    if (pid !== excludeParticipantId && info && now - info.at < 5500) {
      active.push({ participantId: pid, nickname: info.nickname });
    }
  }
  return active;
}

export function gasSetBunseTyping(input: {
  roomId: string;
  participantId: unknown;
  nickname: unknown;
  isTyping: unknown;
}): void {
  const roomId = typeof input.roomId === 'string' ? input.roomId.trim() : '';
  const participantId = normalizeBunseParticipantId(input.participantId);
  if (!roomId || !participantId) return;

  const nickname = normalizeBunseNickname(input.nickname);
  const isTyping = Boolean(input.isTyping);
  const now = Date.now();
  const key = `bunse_typ_${roomId}`;
  const cache = getCache();

  let map: Record<string, { nickname: string; at: number }> = {};
  try {
    const raw = cache ? cache.get(key) : (() => {
      const hit = memTypingFallback.get(key);
      return hit && hit.exp > now ? JSON.stringify(hit.data) : null;
    })();
    if (raw) map = JSON.parse(raw) as Record<string, { nickname: string; at: number }>;
  } catch {
    map = {};
  }

  for (const [pid, info] of Object.entries(map)) {
    if (!info || now - info.at >= 5500) delete map[pid];
  }
  if (isTyping) {
    map[participantId] = { nickname, at: now };
  } else {
    delete map[participantId];
  }

  if (cache) {
    cache.put(key, JSON.stringify(map), 15);
  } else {
    memTypingFallback.set(key, { data: map, exp: now + 15000 });
  }
}

export function gasListBunseRooms(opts: {
  category?: string;
  q?: string;
}): { rooms: BunseRoom[]; queueCount: number } {
  return withGasLock(() => {
    const { db, changed } = loadAndPruneDb();
    if (changed) writeDbRaw(db);
    return {
      rooms: queryPublicBunseRooms(db.rooms, opts),
      queueCount: db.matchQueue.length,
    };
  });
}

export function gasCreateBunseRoom(input: {
  participantId: unknown;
  nickname: unknown;
  role: unknown;
  title: unknown;
  category: unknown;
  intro: unknown;
  maxParticipants: unknown;
  passcode: unknown;
}): { room: BunseRoom; messages: BunseMessage[]; joined: boolean } {
  const participantId = normalizeBunseParticipantId(input.participantId);
  if (!participantId) {
    throw new Error('匿名セッションIDが不正です');
  }
  const category = validateBunseCategory(input.category);
  if (!category) {
    throw new Error('ルーム種別を選択してください');
  }
  const titleRes = normalizeBunseTitle(input.title);
  if (!titleRes.ok) {
    throw new Error(titleRes.error);
  }
  const nickname = normalizeBunseNickname(input.nickname);
  const role = validateBunseRole(input.role);
  const intro = normalizeBunseIntro(input.intro);
  const maxParticipants = normalizeBunseMaxParticipants(category, input.maxParticipants);
  const passcode = normalizeBunsePasscode(input.passcode);
  const passData = passcode ? hashBunsePasscode(passcode) : undefined;

  return withGasLock(() => {
    const { db } = loadAndPruneDb();
    const now = Date.now();
    const roomId = `bs_${crypto.randomBytes(8).toString('hex')}`;
    const sysMsg: BunseMessage = {
      id: `bm_${crypto.randomBytes(8).toString('hex')}`,
      roomId,
      senderId: 'system',
      senderName: 'システム',
      senderRole: 'unspecified',
      kind: 'system',
      body: `${nickname} がルーム「${titleRes.value}」を作成しました`,
      createdAt: now,
    };

    const room: StoredBunseRoom = {
      id: roomId,
      title: titleRes.value,
      category,
      intro,
      maxParticipants,
      passcodeSalt: passData?.salt,
      passcodeHash: passData?.hash,
      isMatchedPair: false,
      participants: [
        {
          participantId,
          nickname,
          role,
          joinedAt: now,
        },
      ],
      messages: [sysMsg],
      lastMessageAt: now,
      lastMessagePreview: sysMsg.body,
      createdAt: now,
      expiresAt: now + BUNSE_ROOM_TTL_MS,
    };

    db.rooms.unshift(room);
    writeDbRaw(db);

    return {
      room: toPublicBunseRoom(room),
      messages: [...room.messages],
      joined: true,
    };
  });
}

export function gasGetBunseRoomDetail(input: {
  roomId: string;
  participantId: unknown;
}): {
  room: BunseRoom;
  messages: BunseMessage[];
  joined: boolean;
  typingUsers: Array<{ participantId: string; nickname: string }>;
} {
  const roomId = typeof input.roomId === 'string' ? input.roomId.trim() : '';
  const participantId = normalizeBunseParticipantId(input.participantId);
  if (!roomId) {
    throw new Error('ルームIDが不正です');
  }

  return withGasLock(() => {
    const { db, changed } = loadAndPruneDb();
    const room = db.rooms.find((r) => r.id === roomId);
    if (!room) {
      if (changed) writeDbRaw(db);
      throw new Error('ルームが見つからないか終了しました');
    }
    const joined = Boolean(
      participantId && room.participants.some((p) => p.participantId === participantId),
    );
    if ((room.isMatchedPair || room.passcodeHash) && !joined) {
      if (changed) writeDbRaw(db);
      return {
        room: toPublicBunseRoom(room),
        messages: [],
        joined: false,
        typingUsers: [],
      };
    }
    if (changed) writeDbRaw(db);
    return {
      room: toPublicBunseRoom(room),
      messages: joined ? [...room.messages] : [],
      joined,
      typingUsers: joined ? getRoomTypingList(roomId, participantId) : [],
    };
  });
}

export function gasJoinBunseRoom(input: {
  roomId: string;
  participantId: unknown;
  nickname: unknown;
  role: unknown;
  passcode?: unknown;
}): { room: BunseRoom; messages: BunseMessage[]; joined: boolean } {
  const roomId = typeof input.roomId === 'string' ? input.roomId.trim() : '';
  const participantId = normalizeBunseParticipantId(input.participantId);
  if (!roomId || !participantId) {
    throw new Error('ルームIDまたは匿名セッションIDが不正です');
  }
  const nickname = normalizeBunseNickname(input.nickname);
  const role = validateBunseRole(input.role);
  const passcode = normalizeBunsePasscode(input.passcode);

  return withGasLock(() => {
    const { db } = loadAndPruneDb();
    const room = db.rooms.find((r) => r.id === roomId);
    if (!room) {
      throw new Error('ルームが見つからないか終了しました');
    }

    const existingIdx = room.participants.findIndex((p) => p.participantId === participantId);
    if (existingIdx >= 0) {
      room.participants[existingIdx] = {
        ...room.participants[existingIdx],
        nickname,
        role,
      };
      writeDbRaw(db);
      return {
        room: toPublicBunseRoom(room),
        messages: [...room.messages],
        joined: true,
      };
    }

    if (room.isMatchedPair) {
      throw new Error('この1対1マッチングルームには参加できません');
    }

    if (room.passcodeHash && !verifyBunsePasscode(passcode, room.passcodeSalt, room.passcodeHash)) {
      throw new Error('合言葉が一致しません');
    }

    if (room.participants.length >= room.maxParticipants) {
      throw new Error('このルームは満員です');
    }

    const now = Date.now();
    room.participants.push({
      participantId,
      nickname,
      role,
      joinedAt: now,
    });
    const sysMsg: BunseMessage = {
      id: `bm_${crypto.randomBytes(8).toString('hex')}`,
      roomId: room.id,
      senderId: 'system',
      senderName: 'システム',
      senderRole: 'unspecified',
      kind: 'system',
      body: `${nickname} が入室しました`,
      createdAt: now,
    };
    room.messages.push(sysMsg);
    if (room.messages.length > BUNSE_MAX_MESSAGES_PER_ROOM) {
      room.messages.splice(0, room.messages.length - BUNSE_MAX_MESSAGES_PER_ROOM);
    }
    room.lastMessageAt = now;
    room.expiresAt = now + BUNSE_ROOM_TTL_MS;

    writeDbRaw(db);
    return {
      room: toPublicBunseRoom(room),
      messages: [...room.messages],
      joined: true,
    };
  });
}

export function gasLeaveBunseRoom(input: {
  roomId: string;
  participantId: unknown;
}): { room: BunseRoom | null; deleted: boolean } {
  const roomId = typeof input.roomId === 'string' ? input.roomId.trim() : '';
  const participantId = normalizeBunseParticipantId(input.participantId);
  if (!roomId || !participantId) {
    return { room: null, deleted: false };
  }

  return withGasLock(() => {
    const { db, changed } = loadAndPruneDb();
    const roomIdx = db.rooms.findIndex((r) => r.id === roomId);
    if (roomIdx < 0) {
      if (changed) writeDbRaw(db);
      return { room: null, deleted: true };
    }
    const room = db.rooms[roomIdx];
    const participantIdx = room.participants.findIndex(
      (p) => p.participantId === participantId,
    );
    if (participantIdx < 0) {
      if (changed) writeDbRaw(db);
      return { room: toPublicBunseRoom(room), deleted: false };
    }

    const [removed] = room.participants.splice(participantIdx, 1);
    if (db.matchedAssignments[participantId]?.roomId === roomId) {
      delete db.matchedAssignments[participantId];
    }

    if (room.participants.length === 0) {
      db.rooms.splice(roomIdx, 1);
      writeDbRaw(db);
      return { room: null, deleted: true };
    }

    const now = Date.now();
    const sysMsg: BunseMessage = {
      id: `bm_${crypto.randomBytes(8).toString('hex')}`,
      roomId: room.id,
      senderId: 'system',
      senderName: 'システム',
      senderRole: 'unspecified',
      kind: 'system',
      body: `${removed.nickname} が退室しました`,
      createdAt: now,
    };
    room.messages.push(sysMsg);
    if (room.messages.length > BUNSE_MAX_MESSAGES_PER_ROOM) {
      room.messages.splice(0, room.messages.length - BUNSE_MAX_MESSAGES_PER_ROOM);
    }
    room.lastMessageAt = now;

    writeDbRaw(db);
    return { room: toPublicBunseRoom(room), deleted: false };
  });
}

export function gasPostBunseMessage(input: {
  roomId: string;
  participantId: unknown;
  kind: unknown;
  body: unknown;
  clientMsgId?: unknown;
}): { message: BunseMessage; room: BunseRoom } {
  const roomId = typeof input.roomId === 'string' ? input.roomId.trim() : '';
  const participantId = normalizeBunseParticipantId(input.participantId);
  if (!roomId || !participantId) {
    throw new Error('ルームIDまたは匿名セッションIDが不正です');
  }
  const kind = validateBunseMessageKind(input.kind);
  const bodyRes = normalizeBunseMessageBody(input.body);
  if (!bodyRes.ok) {
    throw new Error(bodyRes.error);
  }
  const clientMsgId = normalizeBunseClientMsgId(input.clientMsgId);

  return withGasLock(() => {
    const { db } = loadAndPruneDb();
    const room = db.rooms.find((r) => r.id === roomId);
    if (!room) {
      throw new Error('ルームが見つからないか終了しました');
    }
    const participant = room.participants.find((p) => p.participantId === participantId);
    if (!participant) {
      throw new Error('このルームに参加してから送信してください');
    }

    if (clientMsgId) {
      const existing = room.messages.find(
        (m) => m.senderId === participantId && m.clientMsgId === clientMsgId,
      );
      if (existing) {
        return { message: existing, room: toPublicBunseRoom(room) };
      }
    }

    const now = Date.now();
    const msg: BunseMessage = {
      id: `bm_${crypto.randomBytes(8).toString('hex')}`,
      clientMsgId,
      roomId: room.id,
      senderId: participant.participantId,
      senderName: participant.nickname,
      senderRole: participant.role,
      kind,
      body: bodyRes.value,
      createdAt: now,
    };

    room.messages.push(msg);
    if (room.messages.length > BUNSE_MAX_MESSAGES_PER_ROOM) {
      room.messages.splice(0, room.messages.length - BUNSE_MAX_MESSAGES_PER_ROOM);
    }
    room.lastMessageAt = now;
    room.lastMessagePreview = makeMessagePreview(kind, bodyRes.value);
    room.expiresAt = now + BUNSE_ROOM_TTL_MS;

    writeDbRaw(db);
    return { message: msg, room: toPublicBunseRoom(room) };
  });
}

export function gasJoinBunseMatchQueue(input: {
  participantId: unknown;
  nickname: unknown;
  role: unknown;
  desiredRole: unknown;
  tags?: unknown;
  intro?: unknown;
}): BunseMatchStatus & { messages?: BunseMessage[] } {
  const participantId = normalizeBunseParticipantId(input.participantId);
  if (!participantId) {
    throw new Error('匿名セッションIDが不正です');
  }
  const nickname = normalizeBunseNickname(input.nickname);
  const role = validateBunseRole(input.role);
  const desiredRole = validateBunseRole(input.desiredRole);
  const tags = normalizeBunseTags(input.tags);
  const intro = normalizeBunseIntro(input.intro);

  return withGasLock(() => {
    const { db } = loadAndPruneDb();
    const now = Date.now();

    const existingAssignment = db.matchedAssignments[participantId];
    if (existingAssignment) {
      const existingRoom = db.rooms.find(
        (r) =>
          r.id === existingAssignment.roomId &&
          r.participants.some((p) => p.participantId === participantId),
      );
      if (existingRoom) {
        return {
          status: 'matched',
          queueCount: db.matchQueue.length,
          roomId: existingRoom.id,
          room: toPublicBunseRoom(existingRoom),
          messages: [...existingRoom.messages],
        };
      }
      delete db.matchedAssignments[participantId];
    }

    db.matchQueue = db.matchQueue.filter((e) => e.participantId !== participantId);

    const peerIdx = db.matchQueue.findIndex((other) =>
      areBunseRolesCompatible(role, desiredRole, other.role, other.desiredRole),
    );

    if (peerIdx >= 0) {
      const [peer] = db.matchQueue.splice(peerIdx, 1);
      const roomId = `bs_${crypto.randomBytes(8).toString('hex')}`;
      const sharedTags = tags.filter((t) => peer.tags.includes(t));
      const summaryParts = [
        `匿名1対1マッチングが成立しました（${peer.nickname} [${ROLE_LABELS[peer.role]}] × ${nickname} [${ROLE_LABELS[role]}]）`,
      ];
      if (sharedTags.length > 0) summaryParts.push(`共通タグ: ${sharedTags.join('・')}`);
      if (peer.intro || intro) {
        const introBits = [
          peer.intro ? `${peer.nickname}: ${peer.intro}` : '',
          intro ? `${nickname}: ${intro}` : '',
        ].filter(Boolean);
        if (introBits.length > 0) summaryParts.push(introBits.join(' / '));
      }

      const sysMsg: BunseMessage = {
        id: `bm_${crypto.randomBytes(8).toString('hex')}`,
        roomId,
        senderId: 'system',
        senderName: 'システム',
        senderRole: 'unspecified',
        kind: 'system',
        body: summaryParts.join('\n'),
        createdAt: now,
      };

      const room: StoredBunseRoom = {
        id: roomId,
        title: `1対1匿名文セ (${peer.nickname} × ${nickname})`,
        category: '1on1',
        intro: sharedTags.length > 0 ? `タグ: ${sharedTags.join(', ')}` : '1対1ランダムマッチング',
        maxParticipants: 2,
        isMatchedPair: true,
        participants: [
          {
            participantId: peer.participantId,
            nickname: peer.nickname,
            role: peer.role,
            joinedAt: now,
          },
          {
            participantId,
            nickname,
            role,
            joinedAt: now,
          },
        ],
        messages: [sysMsg],
        lastMessageAt: now,
        lastMessagePreview: '匿名1対1マッチングが成立しました',
        createdAt: now,
        expiresAt: now + BUNSE_ROOM_TTL_MS,
      };

      db.rooms.unshift(room);
      db.matchedAssignments[peer.participantId] = { roomId, createdAt: now };
      db.matchedAssignments[participantId] = { roomId, createdAt: now };
      writeDbRaw(db);

      return {
        status: 'matched',
        queueCount: db.matchQueue.length,
        roomId,
        room: toPublicBunseRoom(room),
        messages: [...room.messages],
      };
    }

    db.matchQueue.push({
      participantId,
      nickname,
      role,
      desiredRole,
      tags,
      intro,
      waitingSince: now,
      lastSeenAt: now,
    });
    writeDbRaw(db);

    return {
      status: 'waiting',
      queueCount: db.matchQueue.length,
      waitingSince: now,
    };
  });
}

export function gasLeaveBunseMatchQueue(input: {
  participantId: unknown;
}): BunseMatchStatus {
  const participantId = normalizeBunseParticipantId(input.participantId);
  return withGasLock(() => {
    const { db, changed } = loadAndPruneDb();
    let mutated = changed;
    if (participantId) {
      const before = db.matchQueue.length;
      db.matchQueue = db.matchQueue.filter((e) => e.participantId !== participantId);
      if (db.matchQueue.length !== before) mutated = true;
      if (db.matchedAssignments[participantId]) {
        delete db.matchedAssignments[participantId];
        mutated = true;
      }
    }
    if (mutated) writeDbRaw(db);
    return {
      status: 'idle',
      queueCount: db.matchQueue.length,
    };
  });
}

export function gasGetBunseMatchStatus(input: {
  participantId: unknown;
}): BunseMatchStatus {
  const participantId = normalizeBunseParticipantId(input.participantId);
  return withGasLock(() => {
    const { db, changed } = loadAndPruneDb();
    let mutated = changed;

    if (participantId) {
      const assignment = db.matchedAssignments[participantId];
      if (assignment) {
        const room = db.rooms.find(
          (r) =>
            r.id === assignment.roomId &&
            r.participants.some((p) => p.participantId === participantId),
        );
        if (room) {
          if (mutated) writeDbRaw(db);
          return {
            status: 'matched',
            queueCount: db.matchQueue.length,
            roomId: room.id,
            room: toPublicBunseRoom(room),
          };
        }
        delete db.matchedAssignments[participantId];
        mutated = true;
      }

      const waiting = db.matchQueue.find((e) => e.participantId === participantId);
      if (waiting) {
        waiting.lastSeenAt = Date.now();
        writeDbRaw(db);
        return {
          status: 'waiting',
          queueCount: db.matchQueue.length,
          waitingSince: waiting.waitingSince,
        };
      }
    }

    if (mutated) writeDbRaw(db);
    return {
      status: 'idle',
      queueCount: db.matchQueue.length,
    };
  });
}
