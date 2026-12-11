import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { BunseMessage, BunseRoom } from '../types.ts';
import { normalizeBunseParticipantId } from './bunse_shared.ts';
import {
  getBunseMatchStatusFromStore,
  getBunseRoomDetailFromStore,
  joinBunseMatchQueueInStore,
  joinBunseRoomInStore,
  leaveBunseMatchQueueInStore,
  leaveBunseRoomInStore,
  listBunseRoomsFromStore,
  postBunseMessageInStore,
} from './bunse_store.ts';

interface BunseClientMeta {
  ws: WebSocket;
  participantId: string;
  subscribedLobby: boolean;
  subscribedRooms: Set<string>;
  alive: boolean;
}

const clients = new Set<BunseClientMeta>();

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // ignore closed socket error
  }
}

function broadcastToRoom(
  roomId: string,
  payload: Record<string, unknown>,
  excludeClient?: BunseClientMeta,
): void {
  for (const client of clients) {
    if (excludeClient && client === excludeClient) continue;
    if (client.subscribedRooms.has(roomId)) {
      sendJson(client.ws, payload);
    }
  }
}

function sendToParticipant(participantId: string, payload: Record<string, unknown>): void {
  if (!participantId) return;
  for (const client of clients) {
    if (client.participantId === participantId) {
      sendJson(client.ws, payload);
    }
  }
}

export function notifyBunseLobbyUpdate(rooms: BunseRoom[], queueCount: number): void {
  const payload = { type: 'lobby:update', rooms, queueCount };
  for (const client of clients) {
    if (client.subscribedLobby) {
      sendJson(client.ws, payload);
    }
  }
}

export async function broadcastCurrentLobbyState(): Promise<void> {
  try {
    const { rooms, queueCount } = await listBunseRoomsFromStore({});
    notifyBunseLobbyUpdate(rooms, queueCount);
  } catch {
    // ignore broadcast error
  }
}

export function notifyBunseRoomMessage(
  roomId: string,
  message: BunseMessage,
  room: BunseRoom,
): void {
  broadcastToRoom(roomId, {
    type: 'room:message',
    roomId,
    message,
    room,
  });
}

export function notifyBunseRoomUpdate(
  roomId: string,
  room: BunseRoom | null,
  deleted: boolean,
  systemMessage?: BunseMessage,
): void {
  if (systemMessage && room) {
    broadcastToRoom(roomId, {
      type: 'room:message',
      roomId,
      message: systemMessage,
      room,
    });
  }
  broadcastToRoom(roomId, {
    type: 'room:updated',
    roomId,
    room,
    deleted,
  });
}

export function notifyBunseMatchFound(
  participantIds: string[],
  room: BunseRoom,
): void {
  for (const pid of participantIds) {
    sendToParticipant(pid, {
      type: 'match:found',
      roomId: room.id,
      room,
    });
  }
}

async function handleWsMessage(client: BunseClientMeta, rawText: string): Promise<void> {
  let msg: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    msg = parsed as Record<string, unknown>;
  } catch {
    sendJson(client.ws, { type: 'error', error: '不正なJSON形式です' });
    return;
  }

  const type = typeof msg.type === 'string' ? msg.type : '';
  const pidFromMsg = normalizeBunseParticipantId(msg.participantId);
  if (pidFromMsg) {
    client.participantId = pidFromMsg;
  }
  const activePid = client.participantId;

  if (type === 'ping') {
    sendJson(client.ws, { type: 'pong', ts: Date.now() });
    return;
  }

  if (type === 'auth') {
    if (!activePid) {
      sendJson(client.ws, { type: 'error', error: '匿名セッションIDが不正です' });
      return;
    }
    const status = await getBunseMatchStatusFromStore({ participantId: activePid });
    sendJson(client.ws, { type: 'auth:ok', participantId: activePid, matchStatus: status });
    return;
  }

  if (type === 'lobby:subscribe') {
    client.subscribedLobby = true;
    const { rooms, queueCount } = await listBunseRoomsFromStore({
      category: typeof msg.category === 'string' ? msg.category : undefined,
      q: typeof msg.q === 'string' ? msg.q : undefined,
    });
    sendJson(client.ws, { type: 'lobby:update', rooms, queueCount });
    return;
  }

  if (type === 'lobby:unsubscribe') {
    client.subscribedLobby = false;
    return;
  }

  if (type === 'room:join') {
    const roomId = typeof msg.roomId === 'string' ? msg.roomId.trim() : '';
    try {
      const joined = await joinBunseRoomInStore({
        roomId,
        participantId: activePid,
        nickname: msg.nickname,
        role: msg.role,
        passcode: msg.passcode,
      });
      client.subscribedRooms.add(joined.room.id);
      sendJson(client.ws, {
        type: 'room:state',
        roomId: joined.room.id,
        room: joined.room,
        messages: joined.messages,
        joined: true,
      });
      if (joined.newlyJoined) {
        if (joined.systemMessage) {
          broadcastToRoom(
            joined.room.id,
            {
              type: 'room:message',
              roomId: joined.room.id,
              message: joined.systemMessage,
              room: joined.room,
            },
            client,
          );
        }
        broadcastToRoom(
          joined.room.id,
          {
            type: 'room:updated',
            roomId: joined.room.id,
            room: joined.room,
            deleted: false,
          },
          client,
        );
        void broadcastCurrentLobbyState();
      }
    } catch (err) {
      sendJson(client.ws, {
        type: 'room:error',
        roomId,
        error: err instanceof Error ? err.message : '入室に失敗しました',
      });
    }
    return;
  }

  if (type === 'room:sync') {
    const roomId = typeof msg.roomId === 'string' ? msg.roomId.trim() : '';
    try {
      const detail = await getBunseRoomDetailFromStore({
        roomId,
        participantId: activePid,
      });
      if (detail.joined) {
        client.subscribedRooms.add(detail.room.id);
      }
      sendJson(client.ws, {
        type: 'room:state',
        roomId: detail.room.id,
        room: detail.room,
        messages: detail.messages,
        joined: detail.joined,
      });
    } catch (err) {
      sendJson(client.ws, {
        type: 'room:error',
        roomId,
        deleted: true,
        error: err instanceof Error ? err.message : 'ルーム同期に失敗しました',
      });
    }
    return;
  }

  if (type === 'room:leave') {
    const roomId = typeof msg.roomId === 'string' ? msg.roomId.trim() : '';
    if (!roomId) return;
    client.subscribedRooms.delete(roomId);
    const left = await leaveBunseRoomInStore({
      roomId,
      participantId: activePid,
    });
    sendJson(client.ws, {
      type: 'room:left',
      roomId,
    });
    notifyBunseRoomUpdate(roomId, left.room, left.deleted, left.systemMessage);
    void broadcastCurrentLobbyState();
    return;
  }

  if (type === 'room:message') {
    const roomId = typeof msg.roomId === 'string' ? msg.roomId.trim() : '';
    try {
      const res = await postBunseMessageInStore({
        roomId,
        participantId: activePid,
        kind: msg.kind,
        body: msg.body,
        clientMsgId: msg.clientMsgId,
      });
      if (res.deduplicated) {
        sendJson(client.ws, {
          type: 'room:ack',
          roomId,
          clientMsgId: res.message.clientMsgId,
          message: res.message,
        });
      } else {
        notifyBunseRoomMessage(roomId, res.message, res.room);
        if (!res.room.isMatchedPair) {
          void broadcastCurrentLobbyState();
        }
      }
    } catch (err) {
      sendJson(client.ws, {
        type: 'room:error',
        roomId,
        error: err instanceof Error ? err.message : '送信に失敗しました',
      });
    }
    return;
  }

  if (type === 'room:typing') {
    const roomId = typeof msg.roomId === 'string' ? msg.roomId.trim() : '';
    if (!roomId || !activePid || !client.subscribedRooms.has(roomId)) return;
    const nickname = typeof msg.nickname === 'string' ? msg.nickname.trim().slice(0, 20) : '匿名さん';
    const isTyping = Boolean(msg.isTyping);
    broadcastToRoom(
      roomId,
      {
        type: 'room:typing',
        roomId,
        participantId: activePid,
        nickname,
        isTyping,
      },
      client,
    );
    return;
  }

  if (type === 'match:join') {
    try {
      const res = await joinBunseMatchQueueInStore({
        participantId: activePid,
        nickname: msg.nickname,
        role: msg.role,
        desiredRole: msg.desiredRole,
        tags: msg.tags,
        intro: msg.intro,
      });
      if (res.status === 'matched' && res.room) {
        const targets = [activePid];
        if (res.peerParticipantId) targets.push(res.peerParticipantId);
        notifyBunseMatchFound(targets, res.room);
      } else {
        sendJson(client.ws, {
          type: 'match:status',
          status: res.status,
          queueCount: res.queueCount,
          waitingSince: res.waitingSince,
        });
      }
      void broadcastCurrentLobbyState();
    } catch (err) {
      sendJson(client.ws, {
        type: 'error',
        error: err instanceof Error ? err.message : 'マッチング開始に失敗しました',
      });
    }
    return;
  }

  if (type === 'match:leave') {
    const res = await leaveBunseMatchQueueInStore({ participantId: activePid });
    sendJson(client.ws, {
      type: 'match:status',
      status: res.status,
      queueCount: res.queueCount,
    });
    void broadcastCurrentLobbyState();
    return;
  }
}

function hasOtherSocketForParticipant(pid: string, exclude: BunseClientMeta): boolean {
  for (const c of clients) {
    if (c !== exclude && c.participantId === pid && c.ws.readyState === WebSocket.OPEN) {
      return true;
    }
  }
  return false;
}

export function attachBunseWebSocketServer(
  server: http.Server,
  verifyAuthToken: (token: string) => boolean,
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  wss.on('connection', (ws: WebSocket) => {
    const client: BunseClientMeta = {
      ws,
      participantId: '',
      subscribedLobby: false,
      subscribedRooms: new Set<string>(),
      alive: true,
    };
    clients.add(client);

    ws.on('pong', () => {
      client.alive = true;
    });

    ws.on('message', (data) => {
      const raw = typeof data === 'string' ? data : data.toString('utf8');
      void handleWsMessage(client, raw).catch((err) => {
        sendJson(ws, {
          type: 'error',
          error: err instanceof Error ? err.message : '処理中にエラーが発生しました',
        });
      });
    });

    ws.on('close', () => {
      clients.delete(client);
      if (client.participantId && !hasOtherSocketForParticipant(client.participantId, client)) {
        void leaveBunseMatchQueueInStore({
          participantId: client.participantId,
          clearAssignment: false,
        })
          .then(() => broadcastCurrentLobbyState())
          .catch(() => {});
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) {
        client.ws.terminate();
        clients.delete(client);
        continue;
      }
      client.alive = false;
      try {
        client.ws.ping();
      } catch {
        // ignore
      }
    }
  }, 25_000);
  heartbeat.unref();

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    let token = '';
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      pathname = url.pathname;
      token = url.searchParams.get('token')?.trim() || '';
    } catch {
      return;
    }

    if (pathname !== '/ws/bunse') {
      return;
    }

    if (!token) {
      const auth = req.headers.authorization || '';
      if (auth.toLowerCase().startsWith('bearer ')) {
        token = auth.slice(7).trim();
      }
    }

    if (!token || !verifyAuthToken(token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  server.on('close', () => {
    clearInterval(heartbeat);
    wss.close();
  });

  return wss;
}
