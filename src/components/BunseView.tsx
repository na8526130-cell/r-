import {
  ArrowLeft,
  Download,
  Lock,
  MessageSquareHeart,
  Plus,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import type {
  BunseCategory,
  BunseMatchStatus,
  BunseMessage,
  BunseMessageKind,
  BunseRole,
  BunseRoom,
} from '../types';
import { normalizeApiBase } from '../utils/apiBase';
import { apiFetch, isGasRuntime } from '../utils/gasTransport';
import { triggerBlobDownload } from '../utils/mp4Downloader';

interface BunseViewProps {
  apiBaseUrl: string;
  authToken: string;
}

const PARTICIPANT_STORAGE_KEY = 'mist_bunse_pid_v1';
const PROFILE_STORAGE_KEY = 'mist_bunse_profile_v1';

const CATEGORY_LABELS: Record<BunseCategory, string> = {
  '1on1': '1対1募集',
  group: '複数人',
  nari: 'なりきり',
  free: '雑談・自由',
};

const ROLE_LABELS: Record<BunseRole, string> = {
  unspecified: '指定なし',
  seme: '攻め・リード',
  uke: '受け・M',
  liba: 'リバ・両方',
};

const PRESET_TAGS = [
  '甘々',
  'ハード',
  'ロールプレイ',
  'なりきり',
  'ゆっくり長文',
  'テンポ短文',
  'シチュ重視',
];

function createRandomId(prefix: string): string {
  const bytes = new Uint8Array(10);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${hex}`;
}

function getOrCreateParticipantId(): string {
  if (typeof window === 'undefined') return createRandomId('bp');
  try {
    const saved = window.sessionStorage.getItem(PARTICIPANT_STORAGE_KEY);
    if (saved && /^[a-zA-Z0-9_-]{8,64}$/.test(saved)) {
      return saved;
    }
    const created = createRandomId('bp');
    window.sessionStorage.setItem(PARTICIPANT_STORAGE_KEY, created);
    return created;
  } catch {
    return createRandomId('bp');
  }
}

function readStoredProfile(): {
  nickname: string;
  role: BunseRole;
  desiredRole: BunseRole;
} {
  if (typeof window === 'undefined') {
    return { nickname: '匿名さん', role: 'unspecified', desiredRole: 'unspecified' };
  }
  try {
    const raw = window.sessionStorage.getItem(PROFILE_STORAGE_KEY);
    if (!raw) return { nickname: '匿名さん', role: 'unspecified', desiredRole: 'unspecified' };
    const parsed = JSON.parse(raw) as Partial<{
      nickname: string;
      role: BunseRole;
      desiredRole: BunseRole;
    }>;
    return {
      nickname: typeof parsed.nickname === 'string' && parsed.nickname.trim() ? parsed.nickname : '匿名さん',
      role:
        parsed.role === 'seme' || parsed.role === 'uke' || parsed.role === 'liba'
          ? parsed.role
          : 'unspecified',
      desiredRole:
        parsed.desiredRole === 'seme' ||
        parsed.desiredRole === 'uke' ||
        parsed.desiredRole === 'liba'
          ? parsed.desiredRole
          : 'unspecified',
    };
  } catch {
    return { nickname: '匿名さん', role: 'unspecified', desiredRole: 'unspecified' };
  }
}

function formatTimeHm(ts: number): string {
  return new Date(ts).toLocaleTimeString('ja-JP', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

function buildBunseWsUrl(apiBaseUrl: string, authToken: string): string {
  const cleanApiBase = normalizeApiBase(apiBaseUrl);
  let httpBase = '';
  if (cleanApiBase && /^https?:\/\//i.test(cleanApiBase)) {
    httpBase = cleanApiBase;
  } else if (typeof window !== 'undefined' && window.location) {
    httpBase = window.location.origin;
  } else {
    httpBase = 'http://localhost:3000';
  }
  const url = new URL('/ws/bunse', httpBase);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('token', authToken);
  return url.toString();
}

export function BunseView({ apiBaseUrl, authToken }: BunseViewProps) {
  const isGas = isGasRuntime(apiBaseUrl);

  const [participantId, setParticipantId] = useState<string>(() => getOrCreateParticipantId());
  const initialProfile = useMemo(() => readStoredProfile(), []);
  const [nickname, setNickname] = useState<string>(initialProfile.nickname);
  const [role, setRole] = useState<BunseRole>(initialProfile.role);
  const [desiredRole, setDesiredRole] = useState<BunseRole>(initialProfile.desiredRole);

  const [subMode, setSubMode] = useState<'match' | 'rooms'>('match');
  const [errorMessage, setErrorMessage] = useState('');

  // Matchmaking state
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [customTagInput, setCustomTagInput] = useState('');
  const [matchIntro, setMatchIntro] = useState('');
  const [matchState, setMatchState] = useState<BunseMatchStatus>({
    status: 'idle',
    queueCount: 0,
  });
  const [submittingMatch, setSubmittingMatch] = useState(false);

  // Room directory & create modal state
  const [rooms, setRooms] = useState<BunseRoom[]>([]);
  const [loadingRooms, setLoadingRooms] = useState(false);
  const [roomCategoryFilter, setRoomCategoryFilter] = useState<'all' | BunseCategory>('all');
  const [roomSearchInput, setRoomSearchInput] = useState('');
  const [roomSearchApplied, setRoomSearchApplied] = useState('');
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [createTitle, setCreateTitle] = useState('');
  const [createCategory, setCreateCategory] = useState<BunseCategory>('1on1');
  const [createMaxParticipants, setCreateMaxParticipants] = useState(6);
  const [createPasscode, setCreatePasscode] = useState('');
  const [createIntro, setCreateIntro] = useState('');
  const [creatingRoom, setCreatingRoom] = useState(false);

  // Passcode prompt modal for locked rooms
  const [pendingJoinRoom, setPendingJoinRoom] = useState<BunseRoom | null>(null);
  const [joinPasscode, setJoinPasscode] = useState('');
  const [joiningRoomId, setJoiningRoomId] = useState('');

  // Active room chat state
  const [activeRoom, setActiveRoom] = useState<BunseRoom | null>(null);
  const [messages, setMessages] = useState<BunseMessage[]>([]);
  const [composerKind, setComposerKind] = useState<BunseMessageKind>('talk');
  const [composerText, setComposerText] = useState('');
  const [sendingMsg, setSendingMsg] = useState(false);
  const [typingMap, setTypingMap] = useState<Record<string, { nickname: string; at: number }>>({});

  const wsRef = useRef<WebSocket | null>(null);
  const wsReadyRef = useRef(false);
  const activeRoomIdRef = useRef<string>('');
  const participantIdRef = useRef<string>(participantId);
  const lastTypingSentAtRef = useRef<number>(0);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    activeRoomIdRef.current = activeRoom?.id || '';
  }, [activeRoom?.id]);

  useEffect(() => {
    participantIdRef.current = participantId;
  }, [participantId]);

  useEffect(() => {
    try {
      window.sessionStorage.setItem(
        PROFILE_STORAGE_KEY,
        JSON.stringify({ nickname, role, desiredRole }),
      );
    } catch {
      // ignore storage errors
    }
  }, [nickname, role, desiredRole]);

  const buildHeaders = useCallback(
    (includeJson = true): Record<string, string> => {
      const hdrs: Record<string, string> = {};
      if (includeJson) hdrs['Content-Type'] = 'application/json';
      if (authToken) hdrs.Authorization = `Bearer ${authToken}`;
      return hdrs;
    },
    [authToken],
  );

  const mergeIncomingMessage = useCallback((incoming: BunseMessage) => {
    setMessages((prev) => {
      if (prev.some((m) => m.id === incoming.id)) return prev;
      if (incoming.clientMsgId) {
        const optIdx = prev.findIndex(
          (m) => m.clientMsgId && m.clientMsgId === incoming.clientMsgId,
        );
        if (optIdx >= 0) {
          const next = [...prev];
          next[optIdx] = incoming;
          return next;
        }
      }
      return [...prev, incoming];
    });
  }, []);

  const enterRoomDirect = useCallback((room: BunseRoom, initialMessages: BunseMessage[]) => {
    setActiveRoom(room);
    setMessages(initialMessages);
    setTypingMap({});
    setErrorMessage('');
  }, []);

  // Load room directory over HTTP/GAS RPC
  const loadRooms = useCallback(async () => {
    setLoadingRooms(true);
    try {
      const params = new URLSearchParams();
      if (roomCategoryFilter !== 'all') params.set('category', roomCategoryFilter);
      if (roomSearchApplied.trim()) params.set('q', roomSearchApplied.trim());
      const res = await apiFetch(
        `/api/bunse/rooms?${params.toString()}`,
        { headers: buildHeaders(false) },
        apiBaseUrl,
      );
      const data = (await res.json()) as {
        ok?: boolean;
        rooms?: BunseRoom[];
        queueCount?: number;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setErrorMessage(data.error || 'ルーム一覧の取得に失敗しました');
        return;
      }
      setRooms(data.rooms ?? []);
      if (typeof data.queueCount === 'number') {
        const qCount = data.queueCount;
        setMatchState((prev) => ({ ...prev, queueCount: qCount }));
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '通信エラーが発生しました');
    } finally {
      setLoadingRooms(false);
    }
  }, [apiBaseUrl, buildHeaders, roomCategoryFilter, roomSearchApplied]);

  // Sync active room messages & participants
  const syncActiveRoom = useCallback(
    async (roomId: string) => {
      try {
        const params = new URLSearchParams({ participantId: participantIdRef.current });
        const res = await apiFetch(
          `/api/bunse/rooms/${encodeURIComponent(roomId)}?${params.toString()}`,
          { headers: buildHeaders(false) },
          apiBaseUrl,
        );
        const data = (await res.json()) as {
          ok?: boolean;
          room?: BunseRoom;
          messages?: BunseMessage[];
          joined?: boolean;
          typingUsers?: Array<{ participantId: string; nickname: string }>;
          error?: string;
        };
        if (!res.ok || !data.ok || !data.room) {
          setErrorMessage(data.error || 'ルームは終了しました');
          setActiveRoom(null);
          setMessages([]);
          return;
        }
        setActiveRoom(data.room);
        if (data.joined && Array.isArray(data.messages)) {
          setMessages(data.messages);
        }
        if (Array.isArray(data.typingUsers)) {
          const now = Date.now();
          const nextMap: Record<string, { nickname: string; at: number }> = {};
          for (const u of data.typingUsers) {
            nextMap[u.participantId] = { nickname: u.nickname, at: now };
          }
          setTypingMap(nextMap);
        }
      } catch {
        // silent sync error
      }
    },
    [apiBaseUrl, buildHeaders],
  );

  // Establish real WebSocket connection in Node/Web runtime
  useEffect(() => {
    if (isGas || !authToken) return;
    let cancelled = false;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (cancelled) return;
      const wsUrl = buildBunseWsUrl(apiBaseUrl, authToken);
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled) {
          ws.close();
          return;
        }
        wsReadyRef.current = true;
        attempt = 0;
        ws.send(
          JSON.stringify({
            type: 'auth',
            participantId: participantIdRef.current,
          }),
        );
        ws.send(JSON.stringify({ type: 'lobby:subscribe' }));
        if (activeRoomIdRef.current) {
          ws.send(
            JSON.stringify({
              type: 'room:sync',
              roomId: activeRoomIdRef.current,
              participantId: participantIdRef.current,
            }),
          );
        }
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          const type = typeof msg.type === 'string' ? msg.type : '';

          if (type === 'lobby:update') {
            if (Array.isArray(msg.rooms)) {
              setRooms(msg.rooms as BunseRoom[]);
            }
            if (typeof msg.queueCount === 'number') {
              const qCount = msg.queueCount;
              setMatchState((prev) => ({ ...prev, queueCount: qCount }));
            }
            return;
          }

          if (type === 'auth:ok' && msg.matchStatus && typeof msg.matchStatus === 'object') {
            const st = msg.matchStatus as BunseMatchStatus;
            setMatchState(st);
            if (st.status === 'matched' && st.room && !activeRoomIdRef.current) {
              setActiveRoom(st.room);
              ws.send(
                JSON.stringify({
                  type: 'room:sync',
                  roomId: st.room.id,
                  participantId: participantIdRef.current,
                }),
              );
            }
            return;
          }

          if (type === 'match:status') {
            setMatchState({
              status:
                msg.status === 'waiting' || msg.status === 'matched' ? msg.status : 'idle',
              queueCount: typeof msg.queueCount === 'number' ? msg.queueCount : 0,
              waitingSince:
                typeof msg.waitingSince === 'number' ? msg.waitingSince : undefined,
            });
            return;
          }

          if (type === 'match:found' && msg.room && typeof msg.room === 'object') {
            const matchedRoom = msg.room as BunseRoom;
            setMatchState((prev) => ({
              ...prev,
              status: 'matched',
              roomId: matchedRoom.id,
              room: matchedRoom,
            }));
            setActiveRoom(matchedRoom);
            setTypingMap({});
            setErrorMessage('');
            ws.send(
              JSON.stringify({
                type: 'room:sync',
                roomId: matchedRoom.id,
                participantId: participantIdRef.current,
              }),
            );
            return;
          }

          if (type === 'room:state' && msg.room && typeof msg.room === 'object') {
            const rm = msg.room as BunseRoom;
            setActiveRoom(rm);
            if (Array.isArray(msg.messages)) {
              setMessages(msg.messages as BunseMessage[]);
            }
            return;
          }

          if (type === 'room:message' && msg.message && typeof msg.message === 'object') {
            const incoming = msg.message as BunseMessage;
            if (incoming.roomId === activeRoomIdRef.current) {
              mergeIncomingMessage(incoming);
              if (msg.room && typeof msg.room === 'object') {
                setActiveRoom(msg.room as BunseRoom);
              }
              setTypingMap((prev) => {
                if (!prev[incoming.senderId]) return prev;
                const copy = { ...prev };
                delete copy[incoming.senderId];
                return copy;
              });
            }
            return;
          }

          if (type === 'room:ack' && msg.message && typeof msg.message === 'object') {
            mergeIncomingMessage(msg.message as BunseMessage);
            return;
          }

          if (type === 'room:updated') {
            if (msg.roomId === activeRoomIdRef.current) {
              if (msg.deleted) {
                setActiveRoom(null);
                setMessages([]);
                setErrorMessage('ルームが終了しました');
              } else if (msg.room && typeof msg.room === 'object') {
                setActiveRoom(msg.room as BunseRoom);
              }
            }
            return;
          }

          if (type === 'room:typing') {
            const rId = typeof msg.roomId === 'string' ? msg.roomId : '';
            const pId = typeof msg.participantId === 'string' ? msg.participantId : '';
            const pName = typeof msg.nickname === 'string' ? msg.nickname : '相手';
            if (rId !== activeRoomIdRef.current || !pId || pId === participantIdRef.current) return;
            const isTyping = Boolean(msg.isTyping);
            setTypingMap((prev) => {
              const copy = { ...prev };
              if (isTyping) {
                copy[pId] = { nickname: pName, at: Date.now() };
              } else {
                delete copy[pId];
              }
              return copy;
            });
            return;
          }

          if (type === 'room:error' || type === 'error') {
            if (typeof msg.error === 'string' && msg.error) {
              setErrorMessage(msg.error);
            }
            if (msg.deleted && msg.roomId === activeRoomIdRef.current) {
              setActiveRoom(null);
              setMessages([]);
            }
          }
        } catch {
          // ignore malformed ws frame
        }
      };

      ws.onclose = () => {
        wsReadyRef.current = false;
        if (wsRef.current === ws) wsRef.current = null;
        if (!cancelled) {
          const delay = Math.min(8000, 1000 * Math.pow(2, attempt));
          attempt += 1;
          reconnectTimer = window.setTimeout(connect, delay);
        }
      };

      ws.onerror = () => {
        // handled by onclose reconnect
      };
    };

    connect();

    return () => {
      cancelled = true;
      wsReadyRef.current = false;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [apiBaseUrl, authToken, isGas, mergeIncomingMessage]);

  // Initial room list fetch
  useEffect(() => {
    void loadRooms();
  }, [loadRooms]);

  // GAS RPC polling fallback (only active when running on GAS HtmlService without WebSockets)
  useEffect(() => {
    if (!isGas) return;
    const intervalMs = activeRoom || matchState.status === 'waiting' ? 2500 : 6000;
    const timer = window.setInterval(() => {
      if (activeRoomIdRef.current) {
        void syncActiveRoom(activeRoomIdRef.current);
      } else if (matchState.status === 'waiting') {
        void (async () => {
          try {
            const params = new URLSearchParams({ participantId: participantIdRef.current });
            const res = await apiFetch(
              `/api/bunse/match/status?${params.toString()}`,
              { headers: buildHeaders(false) },
              apiBaseUrl,
            );
            const data = (await res.json()) as BunseMatchStatus & { ok?: boolean };
            if (data.ok) {
              setMatchState(data);
              if (data.status === 'matched' && data.room) {
                setActiveRoom(data.room);
                void syncActiveRoom(data.room.id);
              }
            }
          } catch {
            // silent poll error
          }
        })();
      } else if (subMode === 'rooms') {
        void loadRooms();
      }
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [
    activeRoom,
    apiBaseUrl,
    buildHeaders,
    isGas,
    loadRooms,
    matchState.status,
    subMode,
    syncActiveRoom,
  ]);

  // Expire stale typing indicator after 5s
  useEffect(() => {
    const entries = Object.entries(typingMap);
    if (entries.length === 0) return;
    const timer = window.setTimeout(() => {
      const now = Date.now();
      setTypingMap((prev) => {
        const next: Record<string, { nickname: string; at: number }> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (now - v.at < 5000) next[k] = v;
        }
        return next;
      });
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [typingMap]);

  // Auto scroll chat feed
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  const sendWsOrFallback = useCallback((payload: Record<string, unknown>): boolean => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }, []);

  const handleToggleTag = (tag: string) => {
    setSelectedTags((prev) => {
      if (prev.includes(tag)) return prev.filter((t) => t !== tag);
      if (prev.length >= 5) return prev;
      return [...prev, tag];
    });
  };

  const handleAddCustomTag = () => {
    const clean = customTagInput.trim().slice(0, 20);
    if (!clean) return;
    setSelectedTags((prev) => {
      if (prev.includes(clean) || prev.length >= 5) return prev;
      return [...prev, clean];
    });
    setCustomTagInput('');
  };

  const handleStartMatch = async () => {
    setSubmittingMatch(true);
    setErrorMessage('');
    try {
      const res = await apiFetch(
        '/api/bunse/match/join',
        {
          method: 'POST',
          headers: buildHeaders(true),
          body: JSON.stringify({
            participantId,
            nickname: nickname.trim() || '匿名さん',
            role,
            desiredRole,
            tags: selectedTags,
            intro: matchIntro.trim(),
          }),
        },
        apiBaseUrl,
      );
      const data = (await res.json()) as BunseMatchStatus & {
        ok?: boolean;
        messages?: BunseMessage[];
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setErrorMessage(data.error || 'マッチング開始に失敗しました');
        return;
      }
      setMatchState({
        status: data.status,
        queueCount: data.queueCount ?? 0,
        roomId: data.roomId,
        room: data.room,
        waitingSince: data.waitingSince,
      });
      if (data.status === 'matched' && data.room) {
        enterRoomDirect(data.room, data.messages ?? []);
        sendWsOrFallback({
          type: 'room:sync',
          roomId: data.room.id,
          participantId,
        });
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'マッチング開始に失敗しました');
    } finally {
      setSubmittingMatch(false);
    }
  };

  const handleCancelMatch = async () => {
    try {
      const res = await apiFetch(
        '/api/bunse/match/leave',
        {
          method: 'POST',
          headers: buildHeaders(true),
          body: JSON.stringify({ participantId }),
        },
        apiBaseUrl,
      );
      const data = (await res.json()) as BunseMatchStatus & { ok?: boolean };
      if (res.ok && data.ok) {
        setMatchState({ status: 'idle', queueCount: data.queueCount ?? 0 });
      }
    } catch {
      setMatchState((prev) => ({ ...prev, status: 'idle' }));
    }
  };

  const handleCreateRoom = async (e: FormEvent) => {
    e.preventDefault();
    if (!createTitle.trim()) {
      setErrorMessage('ルームタイトルを入力してください');
      return;
    }
    setCreatingRoom(true);
    setErrorMessage('');
    try {
      const res = await apiFetch(
        '/api/bunse/rooms',
        {
          method: 'POST',
          headers: buildHeaders(true),
          body: JSON.stringify({
            participantId,
            nickname: nickname.trim() || '匿名さん',
            role,
            title: createTitle.trim(),
            category: createCategory,
            maxParticipants: createCategory === '1on1' ? 2 : createMaxParticipants,
            passcode: createPasscode.trim(),
            intro: createIntro.trim(),
          }),
        },
        apiBaseUrl,
      );
      const data = (await res.json()) as {
        ok?: boolean;
        room?: BunseRoom;
        messages?: BunseMessage[];
        error?: string;
      };
      if (!res.ok || !data.ok || !data.room) {
        setErrorMessage(data.error || 'ルームの作成に失敗しました');
        return;
      }
      setShowCreateForm(false);
      setCreateTitle('');
      setCreatePasscode('');
      setCreateIntro('');
      enterRoomDirect(data.room, data.messages ?? []);
      sendWsOrFallback({
        type: 'room:sync',
        roomId: data.room.id,
        participantId,
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'ルームの作成に失敗しました');
    } finally {
      setCreatingRoom(false);
    }
  };

  const executeJoinRoom = async (room: BunseRoom, passcode = '') => {
    setJoiningRoomId(room.id);
    setErrorMessage('');
    try {
      const res = await apiFetch(
        `/api/bunse/rooms/${encodeURIComponent(room.id)}/join`,
        {
          method: 'POST',
          headers: buildHeaders(true),
          body: JSON.stringify({
            participantId,
            nickname: nickname.trim() || '匿名さん',
            role,
            passcode,
          }),
        },
        apiBaseUrl,
      );
      const data = (await res.json()) as {
        ok?: boolean;
        room?: BunseRoom;
        messages?: BunseMessage[];
        error?: string;
      };
      if (!res.ok || !data.ok || !data.room) {
        setErrorMessage(data.error || '入室に失敗しました');
        return;
      }
      setPendingJoinRoom(null);
      setJoinPasscode('');
      enterRoomDirect(data.room, data.messages ?? []);
      sendWsOrFallback({
        type: 'room:sync',
        roomId: data.room.id,
        participantId,
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '入室に失敗しました');
    } finally {
      setJoiningRoomId('');
    }
  };

  const handleRoomCardClick = (room: BunseRoom) => {
    const alreadyIn = room.participants.some((p) => p.participantId === participantId);
    if (room.hasPasscode && !alreadyIn) {
      setPendingJoinRoom(room);
      setJoinPasscode('');
      return;
    }
    void executeJoinRoom(room, '');
  };

  const handleLeaveRoom = async (rematchAfter = false) => {
    const leavingId = activeRoom?.id;
    setActiveRoom(null);
    setMessages([]);
    setTypingMap({});
    if (leavingId) {
      try {
        await apiFetch(
          `/api/bunse/rooms/${encodeURIComponent(leavingId)}/leave`,
          {
            method: 'POST',
            headers: buildHeaders(true),
            body: JSON.stringify({ participantId }),
          },
          apiBaseUrl,
        );
      } catch {
        // ignore leave failure
      }
      sendWsOrFallback({
        type: 'room:leave',
        roomId: leavingId,
        participantId,
      });
    }
    setMatchState((prev) => ({ ...prev, status: 'idle', roomId: undefined, room: undefined }));
    void loadRooms();
    if (rematchAfter) {
      setSubMode('match');
      void handleStartMatch();
    }
  };

  const emitTyping = useCallback(
    (isTyping: boolean) => {
      if (!activeRoom) return;
      const now = Date.now();
      if (isTyping && now - lastTypingSentAtRef.current < 2200) return;
      lastTypingSentAtRef.current = now;

      if (
        sendWsOrFallback({
          type: 'room:typing',
          roomId: activeRoom.id,
          participantId,
          nickname: nickname.trim() || '匿名さん',
          isTyping,
        })
      ) {
        return;
      }

      if (isGas) {
        void apiFetch(
          `/api/bunse/rooms/${encodeURIComponent(activeRoom.id)}/typing`,
          {
            method: 'POST',
            headers: buildHeaders(true),
            body: JSON.stringify({
              participantId,
              nickname: nickname.trim() || '匿名さん',
              isTyping,
            }),
          },
          apiBaseUrl,
        ).catch(() => {});
      }
    },
    [activeRoom, apiBaseUrl, buildHeaders, isGas, nickname, participantId, sendWsOrFallback],
  );

  const handleSendMessage = async () => {
    if (!activeRoom || sendingMsg) return;
    const text = composerText.trim();
    if (!text) return;

    const clientMsgId = createRandomId('cm');
    const kind = composerKind;
    setComposerText('');
    setSendingMsg(true);
    setErrorMessage('');
    emitTyping(false);

    const optimistic: BunseMessage = {
      id: `pending_${clientMsgId}`,
      clientMsgId,
      roomId: activeRoom.id,
      senderId: participantId,
      senderName: nickname.trim() || '匿名さん',
      senderRole: role,
      kind,
      body: text,
      createdAt: Date.now(),
    };
    setMessages((prev) => [...prev, optimistic]);

    try {
      if (
        !isGas &&
        sendWsOrFallback({
          type: 'room:message',
          roomId: activeRoom.id,
          participantId,
          kind,
          body: text,
          clientMsgId,
        })
      ) {
        return;
      }

      const res = await apiFetch(
        `/api/bunse/rooms/${encodeURIComponent(activeRoom.id)}/messages`,
        {
          method: 'POST',
          headers: buildHeaders(true),
          body: JSON.stringify({
            participantId,
            kind,
            body: text,
            clientMsgId,
          }),
        },
        apiBaseUrl,
      );
      const data = (await res.json()) as {
        ok?: boolean;
        message?: BunseMessage;
        room?: BunseRoom;
        error?: string;
      };
      if (!res.ok || !data.ok || !data.message) {
        setMessages((prev) => prev.filter((m) => m.id !== optimistic.id));
        setComposerText(text);
        setErrorMessage(data.error || 'メッセージ送信に失敗しました');
        return;
      }
      mergeIncomingMessage(data.message);
      if (data.room) setActiveRoom(data.room);
    } catch (err) {
      setMessages((prev) => prev.filter((m) => m.id !== optimistic.id));
      setComposerText(text);
      setErrorMessage(err instanceof Error ? err.message : '送信に失敗しました');
    } finally {
      setSendingMsg(false);
    }
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSendMessage();
    }
  };

  const handleExportLog = () => {
    if (!activeRoom || messages.length === 0) return;
    const lines = [
      `=== ${activeRoom.title} ===`,
      `エクスポート日時: ${new Date().toLocaleString('ja-JP')}`,
      '',
      ...messages.map((m) => {
        const time = formatTimeHm(m.createdAt);
        if (m.kind === 'system') return `[${time}] --- ${m.body} ---`;
        if (m.kind === 'action') return `[${time}] ${m.senderName}: *${m.body}*`;
        return `[${time}] ${m.senderName}: ${m.body}`;
      }),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
    const safeTitle = activeRoom.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 40) || 'bunse_log';
    const blobUrl = URL.createObjectURL(blob);
    triggerBlobDownload(blobUrl, `${safeTitle}.txt`);
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
  };

  const handleResetIdentity = () => {
    const fresh = createRandomId('bp');
    setParticipantId(fresh);
    try {
      window.sessionStorage.setItem(PARTICIPANT_STORAGE_KEY, fresh);
    } catch {
      // ignore
    }
  };

  const visibleRooms = useMemo(() => {
    const q = roomSearchApplied.trim().toLowerCase();
    return rooms.filter((r) => {
      if (roomCategoryFilter !== 'all' && r.category !== roomCategoryFilter) return false;
      if (q && !`${r.title}\n${r.intro}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [roomCategoryFilter, roomSearchApplied, rooms]);

  const activeTypingUsers = Object.values(typingMap).map((v) => v.nickname);

  // =========================================================================
  // Active Chat Room View
  // =========================================================================
  if (activeRoom) {
    return (
      <section className="mx-auto max-w-4xl space-y-4">
        {errorMessage && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-950/25 px-4 py-3 text-sm text-rose-200 flex items-center justify-between gap-4">
            <span>{errorMessage}</span>
            <button
              type="button"
              onClick={() => setErrorMessage('')}
              className="text-xs text-rose-300 hover:text-white shrink-0"
            >
              閉じる
            </button>
          </div>
        )}

        <div className="rounded-xl border border-zinc-800 bg-[#111520] overflow-hidden flex flex-col h-[calc(100vh-13rem)] min-h-[520px]">
          {/* Room Header */}
          <div className="border-b border-zinc-800/90 bg-[#141926] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-rose-600/20 text-rose-300 border border-rose-500/30">
                  {activeRoom.isMatchedPair ? '1対1マッチ' : CATEGORY_LABELS[activeRoom.category]}
                </span>
                <h2 className="text-base sm:text-lg font-bold text-white truncate">
                  {activeRoom.title}
                </h2>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
                <span className="inline-flex items-center gap-1">
                  <Users className="w-3.5 h-3.5 text-zinc-400" />
                  {activeRoom.participantCount} / {activeRoom.maxParticipants}人
                </span>
                <span className="text-zinc-600">•</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {activeRoom.participants.map((p) => (
                    <span
                      key={p.participantId}
                      className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] ${
                        p.participantId === participantId
                          ? 'bg-rose-950/50 text-rose-200 border border-rose-500/30'
                          : 'bg-zinc-800/80 text-zinc-300'
                      }`}
                    >
                      <span>{p.nickname}</span>
                      {p.role !== 'unspecified' && (
                        <span className="text-[10px] text-zinc-400">({ROLE_LABELS[p.role]})</span>
                      )}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleExportLog}
                disabled={messages.length === 0}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors disabled:opacity-40"
              >
                <Download className="w-3.5 h-3.5" />
                ログ保存
              </button>
              {activeRoom.isMatchedPair && (
                <button
                  type="button"
                  onClick={() => void handleLeaveRoom(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  別の相手を探す
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleLeaveRoom(false)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:text-white hover:bg-zinc-800 transition-colors"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                退室
              </button>
            </div>
          </div>

          {/* Message Feed */}
          <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3 bg-[#0A0D14]">
            {messages.map((m) => {
              if (m.kind === 'system') {
                return (
                  <div key={m.id} className="flex justify-center py-1">
                    <div className="max-w-lg rounded-lg border border-zinc-800/80 bg-[#111520] px-3.5 py-1.5 text-center text-xs text-zinc-400 whitespace-pre-wrap">
                      {m.body}
                    </div>
                  </div>
                );
              }

              const isMine = m.senderId === participantId;
              const isAction = m.kind === 'action';

              return (
                <div
                  key={m.id}
                  className={`flex flex-col ${isMine ? 'items-end' : 'items-start'} space-y-1`}
                >
                  <div className="flex items-center gap-1.5 text-[11px] text-zinc-400 px-1">
                    <span className={isMine ? 'text-rose-300 font-medium' : 'text-zinc-300 font-medium'}>
                      {m.senderName}
                    </span>
                    {m.senderRole !== 'unspecified' && (
                      <span className="text-[10px] text-zinc-500">[{ROLE_LABELS[m.senderRole]}]</span>
                    )}
                    <span className="font-mono text-[10px] text-zinc-500">
                      {formatTimeHm(m.createdAt)}
                    </span>
                  </div>

                  {isAction ? (
                    <div
                      className={`max-w-[85%] sm:max-w-[75%] rounded-xl border-l-2 px-4 py-2.5 text-sm italic leading-relaxed whitespace-pre-wrap break-words ${
                        isMine
                          ? 'border-rose-400 bg-rose-950/35 text-rose-100'
                          : 'border-zinc-500 bg-[#151A28] text-zinc-200'
                      }`}
                    >
                      *{m.body}*
                    </div>
                  ) : (
                    <div
                      className={`max-w-[85%] sm:max-w-[75%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap break-words ${
                        isMine
                          ? 'bg-rose-600 text-white rounded-br-sm'
                          : 'border border-zinc-800 bg-[#111520] text-zinc-100 rounded-bl-sm'
                      }`}
                    >
                      {m.body}
                    </div>
                  )}
                </div>
              );
            })}
            <div ref={messagesEndRef} />
          </div>

          {/* Typing Indicator & Composer */}
          <div className="border-t border-zinc-800/90 bg-[#111520] px-4 py-3 space-y-2.5">
            {activeTypingUsers.length > 0 && (
              <p className="text-xs text-rose-300 animate-pulse">
                {activeTypingUsers.join('・')} が入力中...
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex rounded-lg border border-zinc-800 bg-[#0A0D14] p-0.5">
                <button
                  type="button"
                  onClick={() => setComposerKind('talk')}
                  className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                    composerKind === 'talk'
                      ? 'bg-rose-600 text-white'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  通常発言
                </button>
                <button
                  type="button"
                  onClick={() => setComposerKind('action')}
                  className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                    composerKind === 'action'
                      ? 'bg-rose-600 text-white'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  *行動・描写*
                </button>
              </div>
              <span className="text-[11px] font-mono text-zinc-500">
                {Array.from(composerText).length} / 1000
              </span>
            </div>

            <div className="flex items-end gap-2">
              <textarea
                value={composerText}
                onChange={(e) => {
                  setComposerText(e.target.value);
                  emitTyping(e.target.value.trim().length > 0);
                }}
                onKeyDown={handleComposerKeyDown}
                rows={2}
                maxLength={1000}
                placeholder={
                  composerKind === 'action'
                    ? '行動・仕草・情景描写を入力 (*で囲まれて表示されます)...'
                    : 'セリフやメッセージを入力 (Enterで送信 / Shift+Enterで改行)...'
                }
                className="flex-1 resize-none rounded-xl border border-zinc-800 bg-[#0A0D14] px-3.5 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
              />
              <button
                type="button"
                disabled={sendingMsg || !composerText.trim()}
                onClick={() => void handleSendMessage()}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-rose-600 px-4 py-3 text-xs font-semibold text-white hover:bg-rose-500 transition-colors disabled:opacity-40 shrink-0"
              >
                <Send className="w-4 h-4" />
                送信
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  // =========================================================================
  // Lobby View (Anonymous Profile + 1-on-1 Matchmaking + Room Directory)
  // =========================================================================
  return (
    <section className="mx-auto max-w-5xl space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2 text-xs font-mono tracking-wider text-rose-400">
            <MessageSquareHeart className="w-4 h-4" />
            <span>ANONYMOUS REAL-TIME TEXT CHAT</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white">
            匿名文セ
          </h1>
          <p className="text-sm text-zinc-400">
            アカウント登録不要・完全匿名でリアルタイムに1対1マッチングや募集ルームでの文セを楽しめます。
          </p>
        </div>

        <button
          type="button"
          onClick={handleResetIdentity}
          className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-400 hover:text-white hover:border-zinc-700 transition-colors"
        >
          匿名IDを再発行
        </button>
      </div>

      {errorMessage && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-950/25 px-4 py-3 text-sm text-rose-200 flex items-center justify-between gap-4">
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={() => setErrorMessage('')}
            className="text-xs text-rose-300 hover:text-white shrink-0"
          >
            閉じる
          </button>
        </div>
      )}

      {/* Anonymous Profile Strip */}
      <div className="rounded-xl border border-zinc-800/90 bg-[#111520] p-4 sm:p-5 grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <label htmlFor="bunse-nickname" className="block text-xs font-medium text-zinc-300">
            表示名（完全匿名・いつでも変更可）
          </label>
          <input
            id="bunse-nickname"
            type="text"
            maxLength={20}
            value={nickname}
            onChange={(e) => setNickname(e.target.value)}
            placeholder="匿名さん"
            className="w-full rounded-lg border border-zinc-800 bg-[#0A0D14] px-3.5 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="bunse-own-role" className="block text-xs font-medium text-zinc-300">
            自分の立場・属性
          </label>
          <select
            id="bunse-own-role"
            value={role}
            onChange={(e) => setRole(e.target.value as BunseRole)}
            className="w-full rounded-lg border border-zinc-800 bg-[#0A0D14] px-3.5 py-2 text-sm text-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
          >
            <option value="unspecified">指定なし</option>
            <option value="seme">攻め・リード</option>
            <option value="uke">受け・M</option>
            <option value="liba">リバ・両方</option>
          </select>
        </div>
      </div>

      {/* Mode Switcher */}
      <div className="flex items-center gap-2 border-b border-zinc-800/80 pb-3">
        <button
          type="button"
          onClick={() => setSubMode('match')}
          className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition-colors ${
            subMode === 'match'
              ? 'bg-rose-600 text-white'
              : 'border border-zinc-800 bg-[#111520] text-zinc-300 hover:text-white'
          }`}
        >
          <Sparkles className="w-4 h-4" />
          1対1マッチング
        </button>
        <button
          type="button"
          onClick={() => {
            setSubMode('rooms');
            void loadRooms();
          }}
          className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition-colors ${
            subMode === 'rooms'
              ? 'bg-rose-600 text-white'
              : 'border border-zinc-800 bg-[#111520] text-zinc-300 hover:text-white'
          }`}
        >
          <Users className="w-4 h-4" />
          ルーム一覧・作成 ({rooms.length})
        </button>
      </div>

      {/* Mode 1: 1-on-1 Real-Time Matching */}
      {subMode === 'match' && (
        <div className="rounded-xl border border-zinc-800/90 bg-[#111520] p-5 sm:p-6 space-y-5">
          {matchState.status === 'waiting' ? (
            <div className="py-8 text-center space-y-4">
              <div className="mx-auto w-12 h-12 rounded-full border-2 border-rose-500 border-t-transparent animate-spin" />
              <div className="space-y-1">
                <h2 className="text-lg font-bold text-white">匿名相手をマッチング中...</h2>
                <p className="text-sm text-zinc-400">
                  現在の待機ユーザー数: <span className="font-mono text-rose-400">{matchState.queueCount}</span>人
                </p>
                <p className="text-xs text-zinc-500">
                  条件に合う相手が参加すると、自動で2人だけの専用ルームへ移動します。
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleCancelMatch()}
                className="rounded-lg border border-zinc-700 bg-zinc-900 px-5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors"
              >
                マッチングをキャンセル
              </button>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-lg font-bold text-white">すぐ相手と1対1文セ</h2>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    希望する相手属性や好みタグを選んで、オンライン中の匿名相手と即座にマッチングします。
                  </p>
                </div>
                <span className="text-xs font-mono text-zinc-400">
                  待機中: <strong className="text-rose-400">{matchState.queueCount}</strong>人
                </span>
              </div>

              <div className="space-y-2">
                <label className="block text-xs font-medium text-zinc-300">
                  希望する相手の立場・属性
                </label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {(['unspecified', 'seme', 'uke', 'liba'] as BunseRole[]).map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setDesiredRole(r)}
                      className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                        desiredRole === r
                          ? 'border-rose-500 bg-rose-600/20 text-white'
                          : 'border-zinc-800 bg-[#0A0D14] text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {ROLE_LABELS[r]}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <label className="block text-xs font-medium text-zinc-300">
                  好み・雰囲気タグ（最大5つ）
                </label>
                <div className="flex flex-wrap gap-2">
                  {PRESET_TAGS.map((tag) => {
                    const active = selectedTags.includes(tag);
                    return (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => handleToggleTag(tag)}
                        className={`rounded-lg border px-3 py-1.5 text-xs transition-colors ${
                          active
                            ? 'border-rose-500 bg-rose-600 text-white'
                            : 'border-zinc-800 bg-[#0A0D14] text-zinc-300 hover:border-zinc-700'
                        }`}
                      >
                        {tag}
                      </button>
                    );
                  })}
                </div>
                <div className="flex gap-2 pt-1">
                  <input
                    type="text"
                    maxLength={20}
                    value={customTagInput}
                    onChange={(e) => setCustomTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddCustomTag();
                      }
                    }}
                    placeholder="カスタムタグを追加..."
                    className="flex-1 rounded-lg border border-zinc-800 bg-[#0A0D14] px-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                  />
                  <button
                    type="button"
                    onClick={handleAddCustomTag}
                    className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                  >
                    追加
                  </button>
                </div>
                {selectedTags.filter((t) => !PRESET_TAGS.includes(t)).length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {selectedTags
                      .filter((t) => !PRESET_TAGS.includes(t))
                      .map((t) => (
                        <button
                          key={t}
                          type="button"
                          onClick={() => handleToggleTag(t)}
                          className="inline-flex items-center gap-1 rounded bg-rose-600/25 border border-rose-500/40 px-2 py-0.5 text-xs text-rose-200"
                        >
                          <span>{t}</span>
                          <X className="w-3 h-3" />
                        </button>
                      ))}
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <label htmlFor="bunse-match-intro" className="block text-xs font-medium text-zinc-300">
                  ひとこと設定・シチュ希望（任意・160文字以内）
                </label>
                <input
                  id="bunse-match-intro"
                  type="text"
                  maxLength={160}
                  value={matchIntro}
                  onChange={(e) => setMatchIntro(e.target.value)}
                  placeholder="例：ゆっくり描写多めでイチャラブしたいです"
                  className="w-full rounded-lg border border-zinc-800 bg-[#0A0D14] px-3.5 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                />
              </div>

              <div className="pt-1">
                <button
                  type="button"
                  disabled={submittingMatch}
                  onClick={() => void handleStartMatch()}
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-rose-600 px-6 py-3 text-sm font-semibold text-white hover:bg-rose-500 transition-colors disabled:opacity-50"
                >
                  <Sparkles className="w-4 h-4" />
                  {submittingMatch ? '接続中...' : 'マッチング開始'}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Mode 2: Room Directory & Create */}
      {subMode === 'rooms' && (
        <div className="space-y-4">
          {/* Filter + Search + Create CTA */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'all', label: 'すべて' },
                  { id: '1on1', label: '1対1募集' },
                  { id: 'group', label: '複数人' },
                  { id: 'nari', label: 'なりきり' },
                  { id: 'free', label: '雑談・自由' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setRoomCategoryFilter(tab.id)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                    roomCategoryFilter === tab.id
                      ? 'bg-rose-600 text-white'
                      : 'border border-zinc-800 bg-[#111520] text-zinc-300 hover:text-white'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setRoomSearchApplied(roomSearchInput);
                }}
                className="flex items-center gap-1.5"
              >
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    value={roomSearchInput}
                    onChange={(e) => {
                      setRoomSearchInput(e.target.value);
                      if (!e.target.value) setRoomSearchApplied('');
                    }}
                    placeholder="ルームを検索..."
                    className="w-44 sm:w-56 rounded-lg border border-zinc-800 bg-[#111520] pl-8 pr-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                  />
                </div>
                <button
                  type="submit"
                  className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                >
                  検索
                </button>
              </form>

              <button
                type="button"
                onClick={() => setShowCreateForm((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                ルーム作成
              </button>
            </div>
          </div>

          {/* Create Room Form */}
          {showCreateForm && (
            <form
              onSubmit={(e) => void handleCreateRoom(e)}
              className="rounded-xl border border-rose-500/40 bg-[#111520] p-5 space-y-4"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold text-white">新規匿名ルームを作成</h3>
                <button
                  type="button"
                  onClick={() => setShowCreateForm(false)}
                  className="text-zinc-400 hover:text-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="block text-xs text-zinc-300">タイトル（必須・48文字以内）</label>
                  <input
                    type="text"
                    maxLength={48}
                    required
                    value={createTitle}
                    onChange={(e) => setCreateTitle(e.target.value)}
                    placeholder="例：まったりイチャラブ文セ募集"
                    className="w-full rounded-lg border border-zinc-800 bg-[#0A0D14] px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                  />
                </div>

                <div className="space-y-1">
                  <label className="block text-xs text-zinc-300">カテゴリ</label>
                  <select
                    value={createCategory}
                    onChange={(e) => setCreateCategory(e.target.value as BunseCategory)}
                    className="w-full rounded-lg border border-zinc-800 bg-[#0A0D14] px-3 py-2 text-sm text-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                  >
                    <option value="1on1">1対1募集 (最大2人)</option>
                    <option value="group">複数人</option>
                    <option value="nari">なりきり</option>
                    <option value="free">雑談・自由</option>
                  </select>
                </div>

                {createCategory !== '1on1' && (
                  <div className="space-y-1">
                    <label className="block text-xs text-zinc-300">最大人数</label>
                    <input
                      type="number"
                      min={2}
                      max={20}
                      value={createMaxParticipants}
                      onChange={(e) =>
                        setCreateMaxParticipants(
                          Math.max(2, Math.min(20, Number(e.target.value) || 2)),
                        )
                      }
                      className="w-full rounded-lg border border-zinc-800 bg-[#0A0D14] px-3 py-2 text-sm text-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                    />
                  </div>
                )}

                <div className="space-y-1">
                  <label className="block text-xs text-zinc-300">合言葉（任意・鍵付きにする場合）</label>
                  <input
                    type="text"
                    maxLength={32}
                    value={createPasscode}
                    onChange={(e) => setCreatePasscode(e.target.value)}
                    placeholder="空欄で公開ルーム"
                    className="w-full rounded-lg border border-zinc-800 bg-[#0A0D14] px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label className="block text-xs text-zinc-300">シチュエーション・募集内容（任意）</label>
                <textarea
                  rows={2}
                  maxLength={160}
                  value={createIntro}
                  onChange={(e) => setCreateIntro(e.target.value)}
                  placeholder="希望するプレイや雰囲気を簡単に書けます"
                  className="w-full resize-none rounded-lg border border-zinc-800 bg-[#0A0D14] px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                />
              </div>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowCreateForm(false)}
                  className="rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs text-zinc-300 hover:text-white"
                >
                  キャンセル
                </button>
                <button
                  type="submit"
                  disabled={creatingRoom}
                  className="rounded-lg bg-rose-600 px-5 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                >
                  {creatingRoom ? '作成中...' : '作成して入室'}
                </button>
              </div>
            </form>
          )}

          {/* Passcode Modal */}
          {pendingJoinRoom && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void executeJoinRoom(pendingJoinRoom, joinPasscode);
              }}
              className="rounded-xl border border-amber-500/40 bg-[#151A28] p-4 space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-bold text-white">
                  <Lock className="w-4 h-4 text-amber-400" />
                  <span>「{pendingJoinRoom.title}」の合言葉を入力</span>
                </div>
                <button
                  type="button"
                  onClick={() => setPendingJoinRoom(null)}
                  className="text-zinc-400 hover:text-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="password"
                  required
                  autoFocus
                  value={joinPasscode}
                  onChange={(e) => setJoinPasscode(e.target.value)}
                  placeholder="合言葉を入力..."
                  className="flex-1 rounded-lg border border-zinc-700 bg-[#0A0D14] px-3 py-2 text-sm text-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                />
                <button
                  type="submit"
                  disabled={joiningRoomId === pendingJoinRoom.id}
                  className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                >
                  入室
                </button>
              </div>
            </form>
          )}

          {/* Room Cards */}
          {loadingRooms && visibleRooms.length === 0 ? (
            <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center text-sm text-zinc-400">
              ルームを読み込み中...
            </div>
          ) : visibleRooms.length === 0 ? (
            <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center space-y-3">
              <p className="text-sm text-zinc-400">現在募集中のルームはありません。</p>
              <button
                type="button"
                onClick={() => setShowCreateForm(true)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500"
              >
                <Plus className="w-3.5 h-3.5" />
                最初のルームを作る
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {visibleRooms.map((rm) => {
                const isFull =
                  rm.participantCount >= rm.maxParticipants &&
                  !rm.participants.some((p) => p.participantId === participantId);
                return (
                  <div
                    key={rm.id}
                    className="rounded-xl border border-zinc-800/80 bg-[#111520] p-4 flex flex-col justify-between gap-3 hover:border-zinc-700 transition-colors"
                  >
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-zinc-800 text-zinc-300">
                            {CATEGORY_LABELS[rm.category]}
                          </span>
                          {rm.hasPasscode && (
                            <span className="inline-flex items-center gap-1 text-[11px] text-amber-300">
                              <Lock className="w-3 h-3" />
                              合言葉
                            </span>
                          )}
                        </div>
                        <span className="text-xs font-mono text-zinc-400">
                          {rm.participantCount} / {rm.maxParticipants}人
                        </span>
                      </div>

                      <h3 className="text-base font-bold text-white line-clamp-1">{rm.title}</h3>
                      {rm.intro && (
                        <p className="text-xs text-zinc-400 leading-relaxed line-clamp-2">
                          {rm.intro}
                        </p>
                      )}
                      {rm.lastMessagePreview && (
                        <p className="text-[11px] text-zinc-500 truncate">
                          最新: {rm.lastMessagePreview}
                        </p>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-2 pt-1 border-t border-zinc-800/60">
                      <span className="text-[11px] font-mono text-zinc-500">
                        {formatTimeHm(rm.lastMessageAt)}
                      </span>
                      <button
                        type="button"
                        disabled={isFull || joiningRoomId === rm.id}
                        onClick={() => handleRoomCardClick(rm)}
                        className="rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 transition-colors disabled:opacity-40"
                      >
                        {isFull ? '満員' : joiningRoomId === rm.id ? '入室中...' : '入室する'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
