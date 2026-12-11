import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
} from './bunse_shared.ts';
import type { BunseDbSchema, StoredBunseRoom } from './bunse_shared.ts';

let cachedDefaultDataDir = '';

function getDataDir(): string {
  const configured = (process.env.BUNSE_DATA_DIR || '').trim();
  if (configured) return configured;

  if (cachedDefaultDataDir) return cachedDefaultDataDir;
  const projectLocal = path.join(process.cwd(), '.data', 'bunse');
  try {
    fs.mkdirSync(projectLocal, { recursive: true });
    cachedDefaultDataDir = projectLocal;
    return projectLocal;
  } catch {
    cachedDefaultDataDir = path.join(os.tmpdir(), 'streamlens_bunse');
    return cachedDefaultDataDir;
  }
}

function getDbFilePath(): string {
  return path.join(getDataDir(), 'db.json');
}

let writeChain: Promise<unknown> = Promise.resolve();

function withStoreLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeChain.then(fn, fn);
  writeChain = next.catch(() => {});
  return next;
}

async function ensureDirs(): Promise<void> {
  await fsp.mkdir(getDataDir(), { recursive: true });
}

async function readDbRaw(): Promise<BunseDbSchema> {
  await ensureDirs();
  try {
    const raw = await fsp.readFile(getDbFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<BunseDbSchema>;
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
    return { version: 1, rooms: [], matchQueue: [], matchedAssignments: {} };
  }
}

async function writeDbAtomic(db: BunseDbSchema): Promise<void> {
  await ensureDirs();
  const tmpPath = path.join(getDataDir(), `db.${crypto.randomBytes(6).toString('hex')}.tmp`);
  await fsp.writeFile(tmpPath, JSON.stringify(db), 'utf8');
  await fsp.rename(tmpPath, getDbFilePath());
}

async function loadAndPruneDb(): Promise<{ db: BunseDbSchema; changed: boolean }> {
  const db = await readDbRaw();
  const changed = pruneExpiredBunseDb(db, Date.now());
  return { db, changed };
}

export async function listBunseRoomsFromStore(opts: {
  category?: string;
  q?: string;
}): Promise<{ rooms: BunseRoom[]; queueCount: number }> {
  return withStoreLock(async () => {
    const { db, changed } = await loadAndPruneDb();
    if (changed) {
      await writeDbAtomic(db);
    }
    return {
      rooms: queryPublicBunseRooms(db.rooms, opts),
      queueCount: db.matchQueue.length,
    };
  });
}

export async function createBunseRoomInStore(input: {
  participantId: unknown;
  nickname: unknown;
  role: unknown;
  title: unknown;
  category: unknown;
  intro: unknown;
  maxParticipants: unknown;
  passcode: unknown;
}): Promise<{ room: BunseRoom; messages: BunseMessage[]; joined: boolean }> {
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

  return withStoreLock(async () => {
    const { db } = await loadAndPruneDb();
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
    await writeDbAtomic(db);

    return {
      room: toPublicBunseRoom(room),
      messages: [...room.messages],
      joined: true,
    };
  });
}

export async function getBunseRoomDetailFromStore(input: {
  roomId: string;
  participantId: unknown;
}): Promise<{ room: BunseRoom; messages: BunseMessage[]; joined: boolean }> {
  const roomId = typeof input.roomId === 'string' ? input.roomId.trim() : '';
  const participantId = normalizeBunseParticipantId(input.participantId);
  if (!roomId) {
    throw new Error('ルームIDが不正です');
  }

  return withStoreLock(async () => {
    const { db, changed } = await loadAndPruneDb();
    const room = db.rooms.find((r) => r.id === roomId);
    if (!room) {
      if (changed) await writeDbAtomic(db);
      throw new Error('ルームが見つからないか終了しました');
    }
    const joined = Boolean(
      participantId && room.participants.some((p) => p.participantId === participantId),
    );
    if ((room.isMatchedPair || room.passcodeHash) && !joined) {
      if (changed) await writeDbAtomic(db);
      return {
        room: toPublicBunseRoom(room),
        messages: [],
        joined: false,
      };
    }
    if (changed) await writeDbAtomic(db);
    return {
      room: toPublicBunseRoom(room),
      messages: joined ? [...room.messages] : [],
      joined,
    };
  });
}

export async function joinBunseRoomInStore(input: {
  roomId: string;
  participantId: unknown;
  nickname: unknown;
  role: unknown;
  passcode?: unknown;
}): Promise<{
  room: BunseRoom;
  messages: BunseMessage[];
  joined: boolean;
  newlyJoined: boolean;
  systemMessage?: BunseMessage;
}> {
  const roomId = typeof input.roomId === 'string' ? input.roomId.trim() : '';
  const participantId = normalizeBunseParticipantId(input.participantId);
  if (!roomId || !participantId) {
    throw new Error('ルームIDまたは匿名セッションIDが不正です');
  }
  const nickname = normalizeBunseNickname(input.nickname);
  const role = validateBunseRole(input.role);
  const passcode = normalizeBunsePasscode(input.passcode);

  return withStoreLock(async () => {
    const { db } = await loadAndPruneDb();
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
      await writeDbAtomic(db);
      return {
        room: toPublicBunseRoom(room),
        messages: [...room.messages],
        joined: true,
        newlyJoined: false,
      };
    }

    if (room.isMatchedPair) {
      throw new Error('この1対1マッチングルームには参加できません');
    }

    if (room.passcodeHash) {
      const ok = verifyBunsePasscode(passcode, room.passcodeSalt, room.passcodeHash);
      if (!ok) {
        throw new Error('合言葉が一致しません');
      }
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

    await writeDbAtomic(db);
    return {
      room: toPublicBunseRoom(room),
      messages: [...room.messages],
      joined: true,
      newlyJoined: true,
      systemMessage: sysMsg,
    };
  });
}

export async function leaveBunseRoomInStore(input: {
  roomId: string;
  participantId: unknown;
}): Promise<{
  roomId: string;
  room: BunseRoom | null;
  deleted: boolean;
  systemMessage?: BunseMessage;
}> {
  const roomId = typeof input.roomId === 'string' ? input.roomId.trim() : '';
  const participantId = normalizeBunseParticipantId(input.participantId);
  if (!roomId || !participantId) {
    return { roomId, room: null, deleted: false };
  }

  return withStoreLock(async () => {
    const { db, changed } = await loadAndPruneDb();
    const roomIdx = db.rooms.findIndex((r) => r.id === roomId);
    if (roomIdx < 0) {
      if (changed) await writeDbAtomic(db);
      return { roomId, room: null, deleted: true };
    }

    const room = db.rooms[roomIdx];
    const participantIdx = room.participants.findIndex(
      (p) => p.participantId === participantId,
    );
    if (participantIdx < 0) {
      if (changed) await writeDbAtomic(db);
      return { roomId, room: toPublicBunseRoom(room), deleted: false };
    }

    const [removed] = room.participants.splice(participantIdx, 1);
    if (db.matchedAssignments[participantId]?.roomId === roomId) {
      delete db.matchedAssignments[participantId];
    }

    if (room.participants.length === 0) {
      db.rooms.splice(roomIdx, 1);
      await writeDbAtomic(db);
      return { roomId, room: null, deleted: true };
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

    await writeDbAtomic(db);
    return {
      roomId,
      room: toPublicBunseRoom(room),
      deleted: false,
      systemMessage: sysMsg,
    };
  });
}

export async function postBunseMessageInStore(input: {
  roomId: string;
  participantId: unknown;
  kind: unknown;
  body: unknown;
  clientMsgId?: unknown;
}): Promise<{
  message: BunseMessage;
  room: BunseRoom;
  deduplicated: boolean;
}> {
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

  return withStoreLock(async () => {
    const { db } = await loadAndPruneDb();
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
        return {
          message: existing,
          room: toPublicBunseRoom(room),
          deduplicated: true,
        };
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

    await writeDbAtomic(db);
    return {
      message: msg,
      room: toPublicBunseRoom(room),
      deduplicated: false,
    };
  });
}

export async function joinBunseMatchQueueInStore(input: {
  participantId: unknown;
  nickname: unknown;
  role: unknown;
  desiredRole: unknown;
  tags?: unknown;
  intro?: unknown;
}): Promise<BunseMatchStatus & { peerParticipantId?: string; messages?: BunseMessage[] }> {
  const participantId = normalizeBunseParticipantId(input.participantId);
  if (!participantId) {
    throw new Error('匿名セッションIDが不正です');
  }
  const nickname = normalizeBunseNickname(input.nickname);
  const role = validateBunseRole(input.role);
  const desiredRole = validateBunseRole(input.desiredRole);
  const tags = normalizeBunseTags(input.tags);
  const intro = normalizeBunseIntro(input.intro);

  return withStoreLock(async () => {
    const { db } = await loadAndPruneDb();
    const now = Date.now();

    // Check if already assigned to an active matched room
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

    // Remove own old queue entry if any
    db.matchQueue = db.matchQueue.filter((e) => e.participantId !== participantId);

    // Search compatible real waiting user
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
      if (sharedTags.length > 0) {
        summaryParts.push(`共通タグ: ${sharedTags.join('・')}`);
      }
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
      await writeDbAtomic(db);

      return {
        status: 'matched',
        queueCount: db.matchQueue.length,
        roomId,
        room: toPublicBunseRoom(room),
        peerParticipantId: peer.participantId,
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
    await writeDbAtomic(db);

    return {
      status: 'waiting',
      queueCount: db.matchQueue.length,
      waitingSince: now,
    };
  });
}

export async function leaveBunseMatchQueueInStore(input: {
  participantId: unknown;
  clearAssignment?: boolean;
}): Promise<BunseMatchStatus> {
  const participantId = normalizeBunseParticipantId(input.participantId);
  const clearAssignment = input.clearAssignment !== false;
  return withStoreLock(async () => {
    const { db, changed } = await loadAndPruneDb();
    let mutated = changed;
    if (participantId) {
      const before = db.matchQueue.length;
      db.matchQueue = db.matchQueue.filter((e) => e.participantId !== participantId);
      if (db.matchQueue.length !== before) mutated = true;
      if (clearAssignment && db.matchedAssignments[participantId]) {
        delete db.matchedAssignments[participantId];
        mutated = true;
      }
    }
    if (mutated) {
      await writeDbAtomic(db);
    }
    return {
      status: 'idle',
      queueCount: db.matchQueue.length,
    };
  });
}

export async function getBunseMatchStatusFromStore(input: {
  participantId: unknown;
}): Promise<BunseMatchStatus> {
  const participantId = normalizeBunseParticipantId(input.participantId);
  return withStoreLock(async () => {
    const { db, changed } = await loadAndPruneDb();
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
          if (mutated) await writeDbAtomic(db);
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
        await writeDbAtomic(db);
        return {
          status: 'waiting',
          queueCount: db.matchQueue.length,
          waitingSince: waiting.waitingSince,
        };
      }
    }

    if (mutated) {
      await writeDbAtomic(db);
    }
    return {
      status: 'idle',
      queueCount: db.matchQueue.length,
    };
  });
}
