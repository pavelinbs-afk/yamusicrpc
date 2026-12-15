#!/usr/bin/env node
'use strict';

/**
 * Программа для отображения в Discord статуса «Слушает … в Яндекс.Музыке».
 * Источник трека по умолчанию — десктопный клиент Windows (заголовок окна, см. scripts/read-yandex-desktop-title.ps1).
 * HTTP POST /track оставлен для совместимости; в сборке Electron веб-версия не используется.
 * Discord Application ID: встроенный, config.discordClientId или DISCORD_RPC_CLIENT_ID.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { Client } = require('discord-rpc');
const { loadConfig, saveConfig, getConfigDir } = require('./lib/config');
const { createLogger } = require('./lib/logging');
const {
  BUILTIN_DISCORD_CLIENT_ID,
  DISCORD_CLIENT_ID_PRESETS,
  normalizeClientId,
  resolveDiscordClientId,
  clientIdSource,
} = require('./lib/discord-client-id');

/** Заголовок окна нашего Electron-приложения не должен уходить в Discord как название трека. */
function isRpcAppWindowTitle(t) {
  if (!t || typeof t !== 'string') return false;
  const s = t.trim();
  return /^Yandex\s*Music\s*RPC$/i.test(s) || /^Яндекс\s*Музыка\s*RPC$/i.test(s);
}

/** Discord ограничивает поля по длине; режем по кодовым точкам, не посередине суррогатной пары. */
function discordClampText(s, maxChars = 128) {
  if (s == null || s === '') return '';
  const chars = Array.from(String(s));
  return chars.length <= maxChars ? chars.join('') : chars.slice(0, maxChars).join('');
}

/**
 * Discord отклоняет весь SET_ACTIVITY, если large_text короче 2 символов
 * (обложка тогда не применяется и остаётся иконка приложения).
 */
function discordAssetText(s, fallback = 'Яндекс.Музыка') {
  const t = discordClampText(s == null || s === '' ? fallback : s, 128);
  if (!t || Array.from(t).length < 2) return fallback;
  return t;
}

/** Число из JSON (PowerShell ConvertTo-Json иногда отдаёт строку). */
function parseFiniteNumber(v) {
  if (v == null) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Заголовок UI/навигации без реального трека — не Rich Presence. */
function isYandexAppMarketingTitle(title, artist, album) {
  const t = (title || '').trim();
  const a = (artist || '').trim();
  const al = (album || '').trim();
  const blob = `${t}\n${a}\n${al}`;
  if (/собираем\s+музыку|музыку\s+для\s+вас/i.test(blob)) return true;
  if (/^яндекс[.\u00A0\s]*музыка$/i.test(t) || /^яндекс[.\u00A0\s]*музыка$/i.test(a)) return true;
  if (/^яндекс\.музыка$/i.test(t) || /^яндекс\.музыка$/i.test(a) || /^яндекс\.музыка$/i.test(al)) return true;
  if (/^yandex\s*music$/i.test(t) || /^yandex\s*music$/i.test(a)) return true;
  // Разделы клиента / Media Session / заголовок окна (не трек).
  if (
    /^(коллекция|моя\s*волна|главная|главное|поиск|podcasts?|подкасты|детям|для\s*вас|волна|radio|радио|concerts?|концерты|trends?|тренды|new\s*releases|новинки|collection)$/i.test(
      t,
    )
  ) {
    return true;
  }
  // Плейлисты / подборки («Лучшее: Artist») вместо названия трека.
  if (/^лучшее\s*:/i.test(t) || /^best of\b/i.test(t)) return true;
  if (/^(плейлист|playlist|альбом|album|сборник)\b/i.test(t)) return true;
  // Одинаковые title=artist=playlist — типичный глюк при открытой странице плейлиста.
  if (t && a && t === a && (/^лучшее\s*:/i.test(t) || /playlist|плейлист/i.test(t))) return true;
  // «Коллекция» без артиста — почти всегда хром UI, не трек.
  if (!a && /^(коллекция|моя\s*волна|главная|главное|поиск)$/i.test(t)) return true;
  return false;
}


/**
 * Как YandexMusicBetaMod: эмодзи на обеих кнопках.
 * Если Discord отвергнет комбо — fallback на track без бана из‑за IPC.
 */
const DISCORD_FIXED_TRACK_BTN_LABEL = '🎵 Слушать трек';
const DISCORD_FIXED_MOD_BTN_LABEL = '💻 Yandex Music RPC';
const DISCORD_FIXED_MOD_BTN_URL = 'https://github.com/pavelinbs-afk/yamusicrpc';

const HTTP_PORT = 8765;
const CLOCK_SYNC_URL = 'https://worldtimeapi.org/api/timezone/Etc/UTC'; 
const CLOCK_SYNC_INTERVAL_MS = 5 * 60 * 1000; // сверка часов раз в 5 минут
/** Нет входящих обновлений трека (приложение закрыто и т.п.) — сброс статуса */
const IDLE_CLEAR_MS = 5 * 60 * 1000;
/** Пауза: один раз при входе в паузу; не сбрасывать при каждом тике поллера */
const PAUSED_CLEAR_MS = 5 * 60 * 1000;
// Discord rate-limit ~1 SET_ACTIVITY / 15 с. Для playing с тайм-баром НЕ шлём heartbeat каждые 15с:
// каждый setActivity с пересчитанным start/end сбрасывает полоску. Discord сам анимирует её.
const DISCORD_UPDATE_INTERVAL_MS = 15000;
/** Редкий heartbeat без смены якоря start/end (на случай дропа presence). */
const DISCORD_PLAYING_HEARTBEAT_MS = 120000;
/**
 * Клиентский мост (как YandexMusicBetaMod ACTIVITY_COOLDOWN=10s):
 * периодически подтягиваем start/end от живой позиции — учитывает перемотку и дрейф.
 */
const CLIENT_ACTIVITY_RESYNC_MS = 10000;
/** Для client/browser: скачок сверх ожидаемого хода (см. детект ниже). */
const CLIENT_SEEK_JUMP_SEC = 2.25;
// В paused-состоянии не нужно спамить одинаковым payload на каждом тике поллера.
const DISCORD_PAUSED_UPDATE_INTERVAL_MS = 15000;
/** Если Discord не отвечает на SET_ACTIVITY, иначе Promise висит навсегда и вся очередь RPC замирает. */
const RPC_WRITE_TIMEOUT_MS = 15000;
/**
 * После таймаута с HTTPS-обложкой коротко уходим на ассет, потом снова пробуем URL.
 * Раньше 30 мин — долго висела иконка приложения / плейсхолдер «?».
 */
const HTTPS_COVER_BLOCK_MS = 75 * 1000;

let rpc = null;
let idleTimer = null;
let pausedClearTimer = null;
/** Последовательная очередь записей в Discord RPC (защита от гонок set/clear при частых POST). */
let rpcWriteChain = Promise.resolve();
/**
 * Поколение IPC: при обрыве Discord / timeout bump → старые write в очереди no-op,
 * иначе clearActivity зависает 15с и спамит reconnect после Alt+F4 Discord.
 */
let rpcWriteGeneration = 0;
let currentTrackKey = null;
let currentTrackStart = null;
let currentTrackDurationSec = null; // фиксируем длительность трека один раз при старте
let lastSentTrackKey = null;
let lastSentButtonUrl = null;
/** @type {'track+mod'|'track'|'none'|null} */
let lastLoggedButtonMode = null;
/** Последний largeImageKey, ушедший в Discord — чтобы форсить апдейт при появлении обложки. */
let lastSentCoverKey = '';
/** Последний largeImageText (альбом) — форс апдейт когда доехал альбом. */
let lastSentLargeText = '';
/** Уже отправили в Discord activity с валидным start/end (тайм-бар). */
let lastSentHadTimestamps = false;
let lastDiscordActivityAt = 0;
let hasLoggedFirstMsg = false;
/** Разница локальных часов и UTC в мс: localNow - realUtc. Коррекция таймштампов для Discord. */
let clockOffsetMs = 0;
/** Какой presence должен быть активен после реконнекта Discord RPC. */
let desiredPresence = { kind: 'clear', track: null };
let rpcTimeoutRecoveryInProgress = false;
/**
 * Текущая запись в Discord использует HTTPS largeImageKey (внешняя обложка).
 * Нужно, чтобы на RPC_WRITE_TIMEOUT временно отключить такие обложки для этого App ID.
 */
let pendingRpcWriteHttpsCover = false;
/** clientId → timestamp до которого HTTPS-обложки выключены. */
const httpsCoverBlockedUntilByClientId = new Map();
/** Момент ready — для диагностики; HTTPS больше не глушим grace-периодом (это давало долгую иконку приложения). */
let rpcReadyAtMs = 0;
/**
 * Поправка часов для Rich Presence.
 * |offset| > 10с почти всегда сбой worldtimeapi (иначе тайм-бар уезжает на десятки секунд).
 */
function clampedDiscordClockOffsetMs() {
  if (!Number.isFinite(clockOffsetMs)) return 0;
  if (Math.abs(clockOffsetMs) > 10000) return 0;
  return clockOffsetMs;
}
let suppressUntilMs = 0;
let discordReconnectInProgress = false;
/** Для корректного выхода при встраивании в Electron (без второго процесса). */
let rpcShutdownStarted = false;
/** Последний пост от приоритетного источника (client / browser). */
let lastPrioritySourcePostAt = 0;
/** Последний пост именно от моста в клиенте (source=client). */
let lastClientBridgePostAt = 0;
let lastActiveSource = 'none';
let lastDesktopTrackKey = null;
/** Совместимость со старыми ссылками в коде. */
let lastBrowserPostAt = 0;
/** GSMTC часто отдаёт «залипшую» позицию; для сглаживания таймера */
let lastGsmtcRawPosSec = null;
let lastGsmtcPollWallMs = null;
let gsmtcPosStableSinceMs = null;
/** Кандидат на loop/repeat: подтверждаем только если сырой pos начинает стабильно расти. */
let pendingLoopRestartRawSec = null;
let pendingLoopRestartAtMs = null;
/** Для полоски RPC в окне Electron */
let lastNowPlaying = { title: '', artist: '' };
/** Уже отправили в Discord режим «конец трека» без таймстампов (чтобы не блокировало DISCORD_UPDATE_INTERVAL_MS). */
let lastDiscordTimelineAtEnd = false;
/** После авто-сброса паузы блокируем повторный paused для этого же трека до resume/смены трека. */
let pausedClearBlockedTrackKey = null;
/** Антидребезг: Vibe UI иногда мигает paused=true и сносит тайм-бар. */
let pausedSinceMs = null;
const PAUSE_CONFIRM_MS = 1100;
/**
 * После clear на паузе не поднимаем Discord от одного мигания paused=false
 * (YM/мост так делают при обновлении UI) — ждём стабильный resume или рост позиции.
 */
let resumePendingSinceMs = null;
const RESUME_CONFIRM_MS = 1200;
/** После clear на паузе GSMTC ещё может врать Playing — не поднимаем desktop сразу. */
let pauseClearedAtMs = 0;
const PAUSE_DESKTOP_HOLD_MS = 20000;
/** Позиция не двигается — считаем паузой/залипанием и скрываем status. */
let positionStuckSinceMs = null;
const POSITION_STUCK_CLEAR_MS = 2000;
/** Как часто проверяем, жив ли процесс Яндекс.Музыки. */
const YM_PROCESS_CHECK_MS = 1000;
/** Последнее наблюдаемое положение таймлайна для детекта нового цикла repeat при том же key. */
let lastObservedTimelineKey = null;
let lastObservedElapsedSec = null;
let lastObservedWallMs = null;
/** Порог скачка позиции (сек), считаем перемоткой и шлём новый start/end в Discord. */
const SEEK_JUMP_SEC = 3.5;

const LOG_DIR = path.join(__dirname, 'logs');
const LOG_PATH = path.join(LOG_DIR, 'discord-rpc.log');
const ERR_LOG_PATH = path.join(LOG_DIR, 'discord-rpc.err.log');
const SERVER_LOCK_PATH = path.join(LOG_DIR, 'server.lock');
try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
} catch (_) {}

let runtimeConfig = loadConfig();
const loggerApi = createLogger({ logPath: LOG_PATH, errLogPath: ERR_LOG_PATH });
function log(...args) {
  loggerApi.log(runtimeConfig, ...args);
}
function logErr(...args) {
  loggerApi.logErr(runtimeConfig, ...args);
}
function getMemoryLogSnapshot() {
  return loggerApi.getMemoryLines();
}
function reloadRuntimeConfig() {
  runtimeConfig = loadConfig();
}

function isProcessAlive(pid) {
  if (!pid || !Number.isFinite(pid)) return false;
  try {
    // On Windows, process.kill(pid, 0) works as existence check.
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

function getActiveClientId() {
  return resolveDiscordClientId(runtimeConfig);
}

function describeClientIdSource() {
  const src = clientIdSource(runtimeConfig);
  if (src === 'env') return 'переменная DISCORD_RPC_CLIENT_ID';
  if (src === 'config') return 'настройка в приложении';
  return 'встроенный в проект';
}

function isPortListening(port, host = '127.0.0.1', timeoutMs = 250) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
    socket.setTimeout(timeoutMs, () => {
      try { socket.destroy(); } catch {}
      resolve(false);
    });
  });
}

async function checkDiscordIpcPipes(maxId = 10) {
  if (process.platform !== 'win32') return;
  const found = [];
  for (let id = 0; id <= maxId; id++) {
    const pipePath = `\\\\?\\pipe\\discord-ipc-${id}`;
    // Try to connect very briefly; if the pipe doesn't exist, it will error.
    /* eslint-disable no-await-in-loop */
    const ok = await new Promise((resolve) => {
      const sock = net.createConnection(pipePath);
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        try { sock.destroy(); } catch (_) {}
        resolve(v);
      };
      sock.once('connect', () => finish(true));
      sock.once('error', () => finish(false));
      sock.setTimeout(250, () => finish(false));
    });
    if (ok) found.push(id);
  }
  if (found.length) {
    log('IPC check: found discord-ipc pipes for ids:', found.join(','));
  } else {
    logErr('WARN: IPC check: discord-ipc pipes not found (discord-rpc ipc transport will fail).');
  }
}

async function tryAcquireServerLock() {
  try {
    // Внутри Electron уже есть single-instance; не даём «чужому» server.lock
    // прервать main() до runHttpServer() — иначе порт 8765 не поднимается и UI пустой.
    if (process.env.RPC_EMBEDDED_IN_ELECTRON === '1') {
      try {
        fs.mkdirSync(LOG_DIR, { recursive: true });
      } catch (_) {}
      fs.writeFileSync(SERVER_LOCK_PATH, String(process.pid), 'utf8');
      process.on('exit', () => {
        try {
          const raw = fs.readFileSync(SERVER_LOCK_PATH, 'utf8').trim();
          if (Number(raw) === process.pid) fs.unlinkSync(SERVER_LOCK_PATH);
        } catch (_) {}
      });
      return true;
    }

    let existingPid = null;
    if (fs.existsSync(SERVER_LOCK_PATH)) {
      const raw = fs.readFileSync(SERVER_LOCK_PATH, 'utf8').trim();
      const pid = Number(raw);
      existingPid = Number.isFinite(pid) ? pid : null;
      if (existingPid && isProcessAlive(existingPid)) {
        const listening = await isPortListening(HTTP_PORT);
        if (listening) {
          log('server.lock: another instance seems alive (pid=', existingPid, '), exiting.');
          process.exit(0);
        }
        log('server.lock: pid is alive but port is closed -> stale lock, overwriting.', { pid: existingPid });
      }
    }

    fs.writeFileSync(SERVER_LOCK_PATH, String(process.pid), 'utf8');
    process.on('exit', () => {
      try {
        const raw = fs.readFileSync(SERVER_LOCK_PATH, 'utf8').trim();
        if (Number(raw) === process.pid) fs.unlinkSync(SERVER_LOCK_PATH);
      } catch (_) {}
    });
    return true;
  } catch (_) {
    return true;
  }
}

function rotateLogFile(filePath, kind) {
  try {
    if (!fs.existsSync(filePath)) return;
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const dst = `${filePath}.${kind}.bak.${ts}`;
    fs.renameSync(filePath, dst);
  } catch (_) {}
}

function formatLocalTimestampCompact(d = new Date()) {
  const pad2 = (n) => String(n).padStart(2, '0');
  const yyyy = d.getFullYear();
  const MM = pad2(d.getMonth() + 1);
  const dd = pad2(d.getDate());
  const HH = pad2(d.getHours());
  const mm = pad2(d.getMinutes());
  const ss = pad2(d.getSeconds());
  return `${yyyy}${MM}${dd}_${HH}${mm}${ss}`;
}

function cleanupLogSet(keepLatest, matcher) {
  try {
    const entries = fs.readdirSync(LOG_DIR)
      .filter((f) => matcher(f))
      .map((f) => {
        try {
          return { file: f, mtimeMs: fs.statSync(path.join(LOG_DIR, f)).mtimeMs };
        } catch (_) {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    if (entries.length <= keepLatest) return;
    const toRemove = entries.slice(keepLatest);
    for (const e of toRemove) {
      try { fs.unlinkSync(path.join(LOG_DIR, e.file)); } catch (_) {}
    }
  } catch (_) {}
}

function archiveAndCleanupLogsOnExit(keepLatest = 15) {
  // Avoid re-archiving on multiple exit listeners.
  if (archiveAndCleanupLogsOnExit._didRun) return;
  archiveAndCleanupLogsOnExit._didRun = true;

  try {
    // Move current logs away so next startup won't create `.utf8.bak.*` for them.
    const ts = formatLocalTimestampCompact();
    if (fs.existsSync(LOG_PATH)) {
      const dst = path.join(LOG_DIR, `discord-rpc_exit_${ts}.log`);
      try { fs.renameSync(LOG_PATH, dst); } catch (_) {}
    }
    if (fs.existsSync(ERR_LOG_PATH)) {
      const dst2 = path.join(LOG_DIR, `discord-rpc_exit_${ts}.err.log`);
      try { fs.renameSync(ERR_LOG_PATH, dst2); } catch (_) {}
    }
  } catch (_) {}

  // Clean old archives/backups (keeps `logs/` directory size under control).
  try {
    cleanupLogSet(keepLatest, (f) => f.startsWith('discord-rpc_exit_') && f.endsWith('.log') && !f.endsWith('.err.log'));
    cleanupLogSet(keepLatest, (f) => f.startsWith('discord-rpc_exit_') && f.endsWith('.err.log'));
    cleanupLogSet(keepLatest, (f) => f.startsWith('discord-rpc.log.utf8.bak.'));
    cleanupLogSet(keepLatest, (f) => f.startsWith('discord-rpc.err.log.utf8.bak.'));
  } catch (_) {}
}

function initLogFilesIfNeeded() {
  const mode = runtimeConfig.logging && runtimeConfig.logging.mode;
  if (mode !== 'file' && mode !== 'both') return;
  try {
    rotateLogFile(LOG_PATH, 'utf8');
    rotateLogFile(ERR_LOG_PATH, 'utf8');
  } catch (_) {}
  try {
    const bom = Buffer.from([0xEF, 0xBB, 0xBF]);
    fs.writeFileSync(LOG_PATH, bom, { encoding: 'utf8' });
    fs.writeFileSync(ERR_LOG_PATH, bom, { encoding: 'utf8' });
  } catch (_) {}
}

process.on('exit', () => {
  try { archiveAndCleanupLogsOnExit(15); } catch {}
});

process.on('uncaughtException', (err) => {
  logErr('uncaughtException', err && err.stack ? err.stack : String(err));
});
process.on('unhandledRejection', (reason) => {
  logErr('unhandledRejection', reason && reason.stack ? reason.stack : String(reason));
});

function clearIdleTimerOnly() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function clearPausedClearTimerOnly() {
  if (pausedClearTimer) {
    clearTimeout(pausedClearTimer);
    pausedClearTimer = null;
  }
}

function clearAllPresenceTimers() {
  clearIdleTimerOnly();
  clearPausedClearTimerOnly();
}

function resetTrackSessionState() {
  currentTrackKey = null;
  currentTrackStart = null;
  currentTrackDurationSec = null;
  lastGsmtcRawPosSec = null;
  lastGsmtcPollWallMs = null;
  gsmtcPosStableSinceMs = null;
  pendingLoopRestartRawSec = null;
  pendingLoopRestartAtMs = null;
  lastSentTrackKey = null;
  lastSentButtonUrl = null;
  lastLoggedButtonMode = null;
  lastSentCoverKey = '';
  lastSentLargeText = '';
  lastSentHadTimestamps = false;
  lastDiscordActivityAt = 0;
  lastNowPlaying = { title: '', artist: '' };
  lastDiscordTimelineAtEnd = false;
  lastObservedTimelineKey = null;
  lastObservedElapsedSec = null;
  lastObservedWallMs = null;
}

async function clearActivityAndResetTrackSession(opts = {}) {
  try {
    await clearActivity(opts);
  } catch (_) {}
  resetTrackSessionState();
}

/** Таймаут «нет входящих /track с воспроизведением» — не привязывать к setActivity, иначе сброс никогда не наступит при залипшем треке. */
function schedulePlayingIdleFromHttp() {
  clearIdleTimerOnly();
  idleTimer = setTimeout(() => {
    idleTimer = null;
    (async () => {
      try {
        await clearActivityAndResetTrackSession({ silent: false });
        log('Статус сброшен: нет данных о треке (воспроизведение) дольше', Math.round(IDLE_CLEAR_MS / 60000), 'мин.');
      } catch (_) {}
    })();
  }, IDLE_CLEAR_MS);
}

function schedulePausedClear() {
  const blockedKey = currentTrackKey || null;
  clearAllPresenceTimers();
  pausedClearTimer = setTimeout(() => {
    pausedClearTimer = null;
    (async () => {
      try {
        await clearActivityAndResetTrackSession({ silent: false });
        pausedClearBlockedTrackKey = blockedKey;
        log('Статус сброшен: пауза без возобновления дольше', Math.round(PAUSED_CLEAR_MS / 60000), 'мин.');
      } catch (_) {}
    })();
  }, PAUSED_CLEAR_MS);
}

/** Получает поправку к системным часам (NTP/UTC), чтобы тайм-бар в Discord совпадал у всех. */
function fetchClockOffset() {
  const before = Date.now();
  const req = https.get(CLOCK_SYNC_URL, (res) => {
    let data = '';
    res.on('data', (chunk) => { data += chunk; });
    res.on('end', () => {
      try {
        const j = JSON.parse(data);
        const unixSec = j && typeof j.unixtime === 'number' ? j.unixtime : null;
        if (unixSec == null) return;
        const realUtcMs = unixSec * 1000;
        const after = Date.now();
        const rtt = after - before;
        const localAtMid = before + rtt / 2;
        const newOffset = localAtMid - realUtcMs;
        if (Number.isFinite(newOffset)) {
          clockOffsetMs = newOffset;
          const sec = (clockOffsetMs / 1000).toFixed(1);
          log('Часы: поправка', clockOffsetMs >= 0 ? `+${sec}` : sec, 'сек (относительно UTC)');
        }
      } catch (_) {}
    });
  });
  req.on('error', () => {});
  req.setTimeout(5000, () => { req.destroy(); });
}

function formatTime(sec) {
  if (sec == null || !Number.isFinite(sec)) return null;
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const rs = s % 60;
  return `${m}:${rs.toString().padStart(2, '0')}`;
}

function presenceAlreadyClearedLocally() {
  return (
    !lastSentTrackKey ||
    lastSentTrackKey === '__cleared__' ||
    lastSentTrackKey === '__cleared_pause__' ||
    lastSentTrackKey === '__paused__'
  );
}

let rpcInvalidating = false;

/** Обрыв IPC: инвалидируем очередь и client, чтобы поллер не долбил clearActivity. */
function invalidateRpcTransport(reason) {
  if (rpcInvalidating) return;
  rpcInvalidating = true;
  try {
    rpcWriteGeneration += 1;
    const oldRpc = rpc;
    rpc = null;
    rpcWriteChain = Promise.resolve();
    if (reason) log('Discord IPC сброшен:', reason);
    safeDestroyRpc(oldRpc);
  } finally {
    rpcInvalidating = false;
  }
}

/**
 * @returns {Promise<{ skipped: boolean, result?: * }>}
 */
function runSerializedRpcWrite(task) {
  const gen = rpcWriteGeneration;
  const gated = async () => {
    if (!rpc || gen !== rpcWriteGeneration) return { skipped: true };
    let timer;
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error('RPC_WRITE_TIMEOUT')), RPC_WRITE_TIMEOUT_MS);
      if (timer.unref) timer.unref();
    });
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => {
          if (!rpc || gen !== rpcWriteGeneration) return { __skipped: true };
          return task();
        }),
        timeout,
      ]);
      if (result && result.__skipped) return { skipped: true };
      if (!rpc || gen !== rpcWriteGeneration) return { skipped: true };
      return { skipped: false, result };
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const next = rpcWriteChain.then(gated, gated).then(
    (v) => v,
    (e) => {
      // Не рвём очередь: таймаут → skip+reconnect; остальное → error для fallback кнопок.
      if (e && e.message === 'RPC_WRITE_TIMEOUT') {
        if (gen === rpcWriteGeneration) {
          if (pendingRpcWriteHttpsCover) {
            const cid = typeof getActiveClientId === 'function' ? getActiveClientId() : '';
            if (cid) {
              httpsCoverBlockedUntilByClientId.set(cid, Date.now() + HTTPS_COVER_BLOCK_MS);
              log(
                'HTTPS-обложка: таймаут SET_ACTIVITY — для App ID',
                cid,
                'временно ассет (~75с), потом снова URL.',
              );
            }
            pendingRpcWriteHttpsCover = false;
          }
          logErr(
            'Discord RPC: таймаут записи',
            RPC_WRITE_TIMEOUT_MS,
            'мс — запускаю переподключение RPC и восстановление статуса.',
          );
          forceRpcReconnectFromTimeout();
        }
        return { skipped: true, timeout: true };
      }
      return { skipped: false, error: e };
    },
  );
  rpcWriteChain = next.catch(() => ({ skipped: true }));
  return next;
}

/** true, если write реально ушёл в Discord (не no-op из‑за реконнекта). */
function rpcWriteDidSend(out) {
  return Boolean(out && out.skipped === false && !out.error);
}

/** Проброс ошибки Discord SET_ACTIVITY из очереди записи. */
function throwIfRpcWriteError(out) {
  if (out && out.error) throw out.error;
}

/**
 * discord-rpc destroy() → Promise; при «Could not connect» socket=null и
 * IPCTransport.close падает на write → unhandledRejection. try/catch это не ловит.
 */
function safeDestroyRpc(client) {
  if (!client) return Promise.resolve();
  try {
    const p = client.destroy();
    if (p && typeof p.then === 'function') {
      return Promise.resolve(p).catch(() => {});
    }
  } catch (_) {}
  return Promise.resolve();
}

function forceRpcReconnectFromTimeout() {
  if (rpcTimeoutRecoveryInProgress || rpcShutdownStarted) return;
  rpcTimeoutRecoveryInProgress = true;
  try {
    invalidateRpcTransport('write timeout');
    startDiscordReconnectLoop();
  } finally {
    setTimeout(() => { rpcTimeoutRecoveryInProgress = false; }, 2500);
  }
}

function normalizeTrackUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const u = rawUrl.trim();
  if (!u) return null;
  if (/^https?:\/\//i.test(u)) return u;
  if (u.startsWith('//')) return `https:${u}`;
  if (u.startsWith('/')) return `https://music.yandex.ru${u}`;
  if (/^music\.yandex\.ru\//i.test(u)) return `https://${u}`;
  return `https://music.yandex.ru/${u.replace(/^\/+/, '')}`;
}

function isAllowedCoverUrl(u) {
  if (!u || typeof u !== 'string') return false;
  try {
    const url = new URL(u);
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return (
      host.endsWith('yandex.ru') ||
      host.endsWith('yandex.net') ||
      host.endsWith('yandex.com') ||
      host.endsWith('yandex.by') ||
      host.endsWith('yandex.kz') ||
      host.endsWith('dzcdn.net') ||       // Deezer CDN
      host.endsWith('mzstatic.com')       // Apple / iTunes artwork
    );
  } catch (_) {
    return false;
  }
}

/**
 * Размер обложки для Discord media proxy.
 * BetaMod шлёт 100×100; 1000×1000 у нас часто зависал (таймаут → плейсхолдер «?»).
 * 400×400 — баланс резкости и скорости прокси.
 */
const COVER_HD_SIZE = '400x400';

/**
 * Поднять размер в CDN-URL (%% / NxN / cover_big → целевой).
 * Discord тянет external HTTPS через свой proxy — слишком большой файл = долго «?».
 */
function upgradeCoverUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let u = raw.trim();
  if (!u) return '';
  if (u.startsWith('//')) u = 'https:' + u;
  else if (!/^https?:\/\//i.test(u)) u = 'https://' + u.replace(/^\/+/, '');

  // Яндекс: плейсхолдер %% или явный размер в пути
  u = u.replace(/%%/g, COVER_HD_SIZE);
  u = u.replace(/\/\d{2,4}x\d{2,4}(?=\/|$|\?)/g, '/' + COVER_HD_SIZE);

  // Deezer: cover_small/medium/big → cover_xl (~1000)
  u = u.replace(/\/cover_(?:small|medium|big)\b/gi, '/cover_xl');
  // Deezer иногда: .../500x500-000000-80-0-0.jpg
  u = u.replace(/\/\d{2,4}x\d{2,4}(?=-)/g, '/' + COVER_HD_SIZE);

  // iTunes / Apple Music: artworkUrl100 → 1000x1000 (или крупнее в том же шаблоне)
  u = u.replace(/\/\d+x\d+bb(?:-\d+)?(\.[a-z]+)$/i, '/' + COVER_HD_SIZE + 'bb$1');
  u = u.replace(/\/\d+x\d+(\.[a-z]+)$/i, '/' + COVER_HD_SIZE + '$1');

  return u;
}

/** Оценка «крупности» по размеру в URL (для выбора лучшего источника). */
function coverUrlSizeScore(u) {
  if (!u || typeof u !== 'string') return 0;
  if (/cover_xl/i.test(u)) return 1000;
  if (/cover_big/i.test(u)) return 500;
  if (/cover_medium/i.test(u)) return 250;
  if (/cover_small/i.test(u)) return 56;
  const m = u.match(/(\d{2,4})x(\d{2,4})/);
  if (m) return Math.min(Number(m[1]), Number(m[2]));
  if (/%%/.test(u)) return 0;
  return 400; // неизвестный HTTPS — средний приоритет
}

function isLowResCoverUrl(u) {
  const score = coverUrlSizeScore(u);
  return score > 0 && score < 600;
}

/** Выбрать более крупную обложку из двух URL. */
function preferSharperCover(a, b) {
  const ua = a ? upgradeCoverUrl(a) : '';
  const ub = b ? upgradeCoverUrl(b) : '';
  if (!ua) return ub || '';
  if (!ub) return ua;
  return coverUrlSizeScore(ub) > coverUrlSizeScore(ua) ? ub : ua;
}

/** Хранилище сессионных кук для Яндекс.Музыки (один сессионный jar на все запросы) */
const yandexCookieJar = new Map();
let yandexSessionWarmedUp = false;

/** «Прогрев» сессии: заходим на главную Яндекс.Музыки, получаем куки */
function warmupYandexSession() {
  if (yandexSessionWarmedUp) return Promise.resolve();
  return httpsGetWithRedirects('https://music.yandex.ru/', {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'ru-RU,ru;q=0.9',
  }, 5).then(({ statusCode, data }) => {
    yandexSessionWarmedUp = true;
    log('DEBUG yandex session warmup:', statusCode, 'bodyLen:', data.length);
    // Если ответ не капча — сессия установлена успешно
    if (!data.includes('showcaptcha') && !data.includes('Вы не робот')) {
      log('DEBUG yandex session warmup OK');
    } else {
      log('DEBUG yandex session warmup got captcha, will retry later');
      yandexSessionWarmedUp = false;
    }
  }).catch((e) => {
    log('DEBUG yandex session warmup error:', e.message);
    yandexSessionWarmedUp = false;
  });
}

/**
 * HTTPS GET с автоматическим следованием редиректам (до maxRedirects) и сбором кук.
 * Возвращает Promise<{ statusCode, data, finalUrl }>.
 */
function httpsGetWithRedirects(url, headers, maxRedirects) {
  const max = maxRedirects || 5;
  return new Promise((resolve, reject) => {
    // Собираем куки в заголовок Cookie
    const cookieHeader = Array.from(yandexCookieJar.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    const reqHeaders = { ...headers };
    if (cookieHeader) reqHeaders['Cookie'] = cookieHeader;

    let settled = false;
    const settleReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    function doRequest(currentUrl, redirectsLeft) {
      const req = https.get(currentUrl, { headers: reqHeaders }, (res) => {
        // Сохраняем куки из ответа
        const setCookie = res.headers['set-cookie'];
        if (setCookie && Array.isArray(setCookie)) {
          for (const c of setCookie) {
            const parts = c.split(';')[0].split('=');
            if (parts.length === 2) {
              const key = parts[0].trim();
              const val = parts[1].trim();
              if (!['Domain', 'Path', 'Expires', 'Max-Age', 'Secure', 'HttpOnly', 'SameSite'].includes(key)) {
                yandexCookieJar.set(key, val);
              }
            }
          }
        }

        // Редирект?
        if ((res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308) && redirectsLeft > 0) {
          const loc = res.headers.location;
          if (loc) {
            // Коротко дренируем тело ответа
            res.resume();
            // Строим абсолютный URL если location относительный
            let nextUrl = loc;
            if (loc.startsWith('/')) {
              const u = new URL(currentUrl);
              nextUrl = `${u.protocol}//${u.host}${loc}`;
            } else if (!loc.startsWith('http')) {
              const u = new URL(currentUrl);
              nextUrl = `${u.protocol}//${u.host}/${loc}`;
            }
            return doRequest(nextUrl, redirectsLeft - 1);
          }
        }

        // Не редирект — собираем тело
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({ statusCode: res.statusCode, data, finalUrl: currentUrl });
        });
      });
      req.on('error', (e) => settleReject(e));
      req.setTimeout(8000, () => { req.destroy(); settleReject(new Error('timeout')); });
    }

    doRequest(url, max);
  });
}

/** Кеш обложек: key → { url, ts } */
const coverCache = new Map();
const COVER_CACHE_TTL_MS = 30 * 60 * 1000; // успешный результат — 30 минут
const COVER_CACHE_NULL_TTL_MS = 30 * 1000; // null — 30 сек (ретрай при временном фейле)

/** Дедупликация одновременных запросов обложек: key → Promise */
const pendingCoverFetches = new Map();

/** Установить URL в кеш (без перезаписи валидного url на null); всегда HD-апгрейд. */
function coverCacheSetSafe(cacheKey, url, ts) {
  if (url) {
    const hd = upgradeCoverUrl(url);
    if (!hd || !isAllowedCoverUrl(hd)) {
      coverCache.set(cacheKey, { url: null, ts });
      return;
    }
    const existing = coverCache.get(cacheKey);
    if (existing && existing.url && Date.now() - existing.ts < COVER_CACHE_TTL_MS) {
      const better = preferSharperCover(existing.url, hd);
      coverCache.set(cacheKey, { url: better, ts });
      return;
    }
    coverCache.set(cacheKey, { url: hd, ts });
    return;
  }
  // Не перезаписываем валидный кеш null'ом
  const existing = coverCache.get(cacheKey);
  if (existing && existing.url && Date.now() - existing.ts < COVER_CACHE_TTL_MS) {
    return;
  }
  coverCache.set(cacheKey, { url: null, ts });
}

/**
 * Извлекает сбалансированный JSON-объект начиная с позиции startPos.
 * Отслеживает глубину скобок и состояние кавычек.
 */
function extractBalancedJson(str, startPos) {
  const openIdx = str.indexOf('{', startPos);
  if (openIdx === -1) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === '\\') {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return str.slice(openIdx, i + 1);
    }
  }
  return null;
}

/**
 * Ищет coverUri во вложенных полях объекта (рекурсивно, но с ограничением глубины).
 * Возвращает первый найденный URI или null.
 */
function findCoverUriInJson(obj, maxDepth) {
  if (!obj || typeof obj !== 'object' || maxDepth <= 0) return null;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const r = findCoverUriInJson(item, maxDepth - 1);
      if (r) return r;
    }
    return null;
  }
  // Прямые поля
  const direct = obj.coverUri || obj.ogImage;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  // Вложенные альбомы
  if (obj.albums && Array.isArray(obj.albums) && obj.albums[0]) {
    const albumCover = obj.albums[0].coverUri || obj.albums[0].ogImage;
    if (typeof albumCover === 'string' && albumCover.trim()) return albumCover.trim();
  }
  // Обходим значения
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      const r = findCoverUriInJson(val, maxDepth - 1);
      if (r) return r;
    }
  }
  return null;
}

function finishParse(raw, resolve, cacheKey) {
  try {
    let j;
    // Пробуем чистый JSON
    try {
      j = JSON.parse(raw);
    } catch (_) {
      // Стратегия 1: <script id="store-state" type="application/json">
      let m = raw.match(/<script[^>]*\bid\s*=\s*["']store-state["'][^>]*>([\s\S]*?)<\/script>/i)
           || raw.match(/<script[^>]*\btype\s*=\s*["']application\/json["'][^>]*>([\s\S]*?)<\/script>/i);

      // Стратегия 2: window.__INITIAL_STATE__ = {...} — ищем сбалансированный JSON
      if (!m) {
        const initMatch = raw.match(/window\.__INITIAL_STATE__\s*=\s*/);
        if (initMatch) {
          const json = extractBalancedJson(raw, initMatch.index + initMatch[0].length);
          if (json) m = ['__init__', json];
        }
      }

      // Стратегия 3: data-state="..." — сбалансированный JSON
      if (!m) {
        const dsMatch = raw.match(/data-state\s*=\s*["']/i);
        if (dsMatch) {
          const json = extractBalancedJson(raw, dsMatch.index + dsMatch[0].length);
          if (json) m = ['__datastate__', json];
        }
      }

      // Стратегия 4: window.__PRELOADED_STATE__ = {...}
      if (!m) {
        const psMatch = raw.match(/window\.__PRELOADED_STATE__\s*=\s*/);
        if (psMatch) {
          const json = extractBalancedJson(raw, psMatch.index + psMatch[0].length);
          if (json) m = ['__preloaded__', json];
        }
      }

      if (m && m[1]) {
        try { j = JSON.parse(m[1].trim().replace(/&quot;/g, '"')); } catch (_2) {}
      }
    }

    if (j) {
      // Ищем coverUri в JSON — сначала items, потом рекурсивно во всём объекте
      let uri = null;
      const items = (j.tracks && j.tracks.items) || [];
      if (items.length > 0) {
        for (const item of items) {
          uri = item.coverUri
            || (item.albums && item.albums[0] && item.albums[0].coverUri)
            || item.ogImage;
          if (uri) break;
        }
      }
      if (!uri) {
        uri = findCoverUriInJson(j, 8);
      }
      if (uri) {
        const coverUrl = upgradeCoverUrl(`https://${uri.replace(/^\/+/, '')}`);
        log('DEBUG cover FOUND:', { cacheKey, coverUrl });
        coverCacheSetSafe(cacheKey, coverUrl, Date.now());
        return resolve(coverUrl);
      }
      log('DEBUG cover: JSON parsed but no coverUri found', { cacheKey });
    }

    // Фолбек: ищем coverUri или og:image прямо в сыром HTML
    const htmlCoverMatch = raw.match(/coverUri["']?\s*:\s*["']([^"']+\.(?:jpg|png|jpeg|webp)[^"']*)/i)
      || raw.match(/["']coverUri["']\s*:\s*["']([^"']+)["']/i)
      || raw.match(/<meta\s+[^>]*property\s*=\s*["']og:image["'][^>]*content\s*=\s*["']([^"']+)["'][^>]*\/?>/i)
      || raw.match(/<meta\s+[^>]*content\s*=\s*["']([^"']+)["'][^>]*property\s*=\s*["']og:image["'][^>]*\/?>/i);
    if (htmlCoverMatch && htmlCoverMatch[1]) {
      let coverUrl = upgradeCoverUrl(htmlCoverMatch[1].trim());
      if (isAllowedCoverUrl(coverUrl)) {
        log('DEBUG cover from HTML fallback:', { cacheKey, coverUrl });
        coverCacheSetSafe(cacheKey, coverUrl, Date.now());
        return resolve(coverUrl);
      }
    }

    log('DEBUG cover parse FAIL:', { cacheKey, rawLen: raw.length, rawPrefix: raw.slice(0, 200) });
    coverCacheSetSafe(cacheKey, null, Date.now());
    resolve(null);
  } catch (_) {
    coverCacheSetSafe(cacheKey, null, Date.now());
    resolve(null);
  }
}

/**
 * Ищет обложку трека: Яндекс + Deezer XL + iTunes HD (параллельно).
 * Яндекс — приоритет по совпадению; при мелком URL или таймауте — более крупный внешний.
 * Возвращает HTTPS-URL или null.
 */
function fetchCoverFromYandexApi(title, artist, album) {
  const q = [title, artist, album].filter((x) => x && String(x).trim()).join(' ').trim();
  if (!q) return Promise.resolve(null);
  const cacheKey = q.toLowerCase();
  const cached = coverCache.get(cacheKey);
  if (cached) {
    const ttl = cached.url ? COVER_CACHE_TTL_MS : COVER_CACHE_NULL_TTL_MS;
    if (Date.now() - cached.ts < ttl) {
      const hd = cached.url ? upgradeCoverUrl(cached.url) : null;
      if (hd && !isLowResCoverUrl(hd)) return Promise.resolve(hd);
      // Мелкий кэш — не отдаём сразу, добираем HD ниже
    }
  }

  // Дедупликация: если запрос для этого же cacheKey уже в процессе — ждём его
  const inFlight = pendingCoverFetches.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  // Прогреваем сессию Яндекса при первой возможности
  if (!yandexSessionWarmedUp) {
    warmupYandexSession();
  }

  const promise = (async () => {
    const yandexPromise = fetchCoverWithRetries(q, cacheKey, Date.now() + 20000);
    const deezerPromise = fetchCoverFromDeezerApi(title, artist, cacheKey);
    const itunesPromise = fetchCoverFromItunesApi(title, artist, cacheKey);

    const YANDEX_PRIORITY_TIMEOUT_MS = 8000;

    const yandexWithTimeout = Promise.race([
      yandexPromise,
      new Promise((r) => {
        const t = setTimeout(() => r('__timeout__'), YANDEX_PRIORITY_TIMEOUT_MS);
        if (t.unref) t.unref();
      }),
    ]);

    const yandexResult = await yandexWithTimeout;
    const pickExternal = async () => {
      const [d, i] = await Promise.all([deezerPromise, itunesPromise]);
      return preferSharperCover(d, i) || d || i || null;
    };

    if (yandexResult === '__timeout__') {
      const external = await pickExternal();
      if (external) {
        log('DEBUG cover: Yandex too slow, using external HD for', cacheKey);
        yandexPromise.then((url) => {
          if (url) {
            const best = preferSharperCover(url, external);
            log('DEBUG cover: Yandex found later, updating cache for', cacheKey);
            coverCacheSetSafe(cacheKey, best, Date.now());
          }
        }).catch(() => {});
        coverCacheSetSafe(cacheKey, external, Date.now());
        return upgradeCoverUrl(external);
      }
      log('DEBUG cover: all slow, waiting for Yandex to finish for', cacheKey);
      const yandexLate = await yandexPromise;
      return yandexLate ? upgradeCoverUrl(yandexLate) : null;
    }

    if (yandexResult) {
      const ya = upgradeCoverUrl(yandexResult);
      if (!isLowResCoverUrl(ya)) {
        coverCacheSetSafe(cacheKey, ya, Date.now());
        return ya;
      }
      // Яндекс дал мелкий URL — добираем HD снаружи
      const external = await pickExternal();
      const best = preferSharperCover(ya, external);
      coverCacheSetSafe(cacheKey, best, Date.now());
      return best || ya;
    }

    log('DEBUG cover: Yandex returned null, trying Deezer/iTunes for', cacheKey);
    const external = await pickExternal();
    if (external) coverCacheSetSafe(cacheKey, external, Date.now());
    return external ? upgradeCoverUrl(external) : null;
  })().finally(() => {
    pendingCoverFetches.delete(cacheKey);
  });
  pendingCoverFetches.set(cacheKey, promise);
  return promise;
}

/** Кэш названия альбома (когда мост не прислал album). */
const albumNameCache = new Map();

/** Достать название альбома из Deezer (для 3-й строки Discord). */
function fetchAlbumTitleFromDeezer(title, artist) {
  const key = [title, artist].filter(Boolean).join(' ').trim().toLowerCase();
  if (!key) return Promise.resolve('');
  const cached = albumNameCache.get(key);
  if (cached && Date.now() - cached.ts < COVER_CACHE_TTL_MS) {
    return Promise.resolve(cached.album || '');
  }
  const q = encodeURIComponent(`${title} ${artist}`.trim());
  const url = `https://api.deezer.com/search?q=${q}&limit=1`;
  return new Promise((resolve) => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'YandexMusicRPC/2.0' },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) {
            albumNameCache.set(key, { album: '', ts: Date.now() });
            resolve('');
            return;
          }
          const j = JSON.parse(data);
          const track = j.data && j.data[0];
          const album = track && track.album && track.album.title ? String(track.album.title).trim() : '';
          albumNameCache.set(key, { album, ts: Date.now() });
          resolve(album);
        } catch (_) {
          albumNameCache.set(key, { album: '', ts: Date.now() });
          resolve('');
        }
      });
    });
    req.on('error', () => {
      albumNameCache.set(key, { album: '', ts: Date.now() });
      resolve('');
    });
    req.setTimeout(4000, () => {
      try { req.destroy(); } catch (_) {}
      resolve('');
    });
  });
}

/** Фолбек: поиск обложки через публичное API Deezer (cover_xl ~1000px). */
function fetchCoverFromDeezerApi(title, artist, cacheKey) {
  const q = encodeURIComponent(`${title} ${artist}`.trim());
  const url = `https://api.deezer.com/search?q=${q}&limit=1`;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = https.get(url, {
      headers: { 'User-Agent': 'YandexMusicRPC/2.0' },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          log('DEBUG deezer API status:', res.statusCode);
          finish(null);
          return;
        }
        try {
          const j = JSON.parse(data);
          const track = j.data && j.data[0];
          if (track && track.album && track.album.title) {
            const ak = [title, artist].filter(Boolean).join(' ').trim().toLowerCase();
            if (ak) albumNameCache.set(ak, { album: String(track.album.title).trim(), ts: Date.now() });
          }
          const album = track && track.album;
          const raw =
            (album && (album.cover_xl || album.cover_big || album.cover_medium)) || '';
          const coverUrl = raw ? upgradeCoverUrl(raw) : '';
          if (coverUrl && isAllowedCoverUrl(coverUrl)) {
            log('DEBUG cover from Deezer:', { cacheKey, coverUrl });
            coverCacheSetSafe(cacheKey, coverUrl, Date.now());
            finish(coverUrl);
          } else {
            log('DEBUG deezer: no cover in response for', cacheKey);
            finish(null);
          }
        } catch (_) {
          log('DEBUG deezer parse error for', cacheKey);
          finish(null);
        }
      });
    });
    req.on('error', (e) => {
      log('DEBUG deezer API error:', e.message);
      finish(null);
    });
    req.setTimeout(5000, () => {
      req.destroy();
      log('DEBUG deezer API timeout for', cacheKey);
      finish(null);
    });
  });
}

/** Фолбек HD: iTunes Search API (artworkUrl100 → 1000x1000). */
function fetchCoverFromItunesApi(title, artist, cacheKey) {
  const term = encodeURIComponent(`${title} ${artist}`.trim());
  if (!term) return Promise.resolve(null);
  const url = `https://itunes.apple.com/search?term=${term}&media=music&entity=song&limit=1`;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = https.get(url, {
      headers: { 'User-Agent': 'YandexMusicRPC/2.0' },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          log('DEBUG itunes API status:', res.statusCode);
          finish(null);
          return;
        }
        try {
          const j = JSON.parse(data);
          const track = j.results && j.results[0];
          const raw = track && (track.artworkUrl100 || track.artworkUrl60);
          const coverUrl = raw ? upgradeCoverUrl(raw) : '';
          if (coverUrl && isAllowedCoverUrl(coverUrl)) {
            log('DEBUG cover from iTunes:', { cacheKey, coverUrl });
            coverCacheSetSafe(cacheKey, coverUrl, Date.now());
            finish(coverUrl);
          } else {
            log('DEBUG itunes: no cover in response for', cacheKey);
            finish(null);
          }
        } catch (_) {
          log('DEBUG itunes parse error for', cacheKey);
          finish(null);
        }
      });
    });
    req.on('error', (e) => {
      log('DEBUG itunes API error:', e.message);
      finish(null);
    });
    req.setTimeout(5000, () => {
      req.destroy();
      log('DEBUG itunes API timeout for', cacheKey);
      finish(null);
    });
  });
}

/** Пытаемся достать обложку из поисковой страницы. Повторяем каждые 5 сек, пока не истечёт deadline (20 сек от старта трека). */
function fetchCoverWithRetries(q, cacheKey, deadline, attemptNum) {
  const attempt = attemptNum || 0;
  const searchUrl = `https://music.yandex.ru/search?text=${encodeURIComponent(q)}`;
  const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) YandexMusicRPC/2.0' };

  return new Promise((resolve) => {
    httpsGetWithRedirects(searchUrl, headers, 5)
      .then(({ statusCode, data }) => {
        if (attempt === 0) {
          log('DEBUG cover search page #0 status:', statusCode, 'bodyLen:', data.length, 'prefix:', data.slice(0, 300));
        }

        // Проверяем не капча ли
        if (data.includes('showcaptcha') || data.includes('captcha')) {
          if (Date.now() < deadline) {
            const left = Math.round((deadline - Date.now()) / 1000);
            log('DEBUG cover retry (captcha):', { cacheKey, secLeft: left, status: statusCode });
            setTimeout(() => fetchCoverWithRetries(q, cacheKey, deadline, attempt + 1).then(resolve), 5000);
          } else {
            log('DEBUG cover: deadline expired (captcha loop), trying API for', cacheKey);
            tryApiSearch(q, cacheKey, resolve);
          }
          return;
        }

        // Ищем URL обложки в HTML
        let m = data.match(/avatars\.(?:yandex\.net|yandex\.ru|mds\.yandex\.net)\/get-music-content\/[^\s"'><]+/i);
        if (!m) {
          m = data.match(/<meta\s+[^>]*property\s*=\s*["']og:image["'][^>]*content\s*=\s*["']([^"']+)["'][^>]*\/?>/i)
           || data.match(/<meta\s+[^>]*content\s*=\s*["']([^"']+)["'][^>]*property\s*=\s*["']og:image["'][^>]*\/?>/i);
        }
        if (!m) {
          m = data.match(/https?:\/\/avatars\.(?:yandex\.net|yandex\.ru)\/[^\s"'><]+/i);
        }

        if (m) {
          let coverUrl;
          if (m[1] !== undefined) {
            coverUrl = m[1].trim();
          } else {
            coverUrl = m[0].replace(/[,;]+$/, '');
          }
          coverUrl = upgradeCoverUrl(coverUrl);
          if (isAllowedCoverUrl(coverUrl)) {
            log('DEBUG cover from search page:', { cacheKey, coverUrl });
            coverCacheSetSafe(cacheKey, coverUrl, Date.now());
            return resolve(coverUrl);
          }
        }

        if (Date.now() < deadline) {
          const left = Math.round((deadline - Date.now()) / 1000);
          log('DEBUG cover retry:', { cacheKey, secLeft: left, status: statusCode });
          setTimeout(() => fetchCoverWithRetries(q, cacheKey, deadline, attempt + 1).then(resolve), 5000);
        } else {
          log('DEBUG cover: deadline expired, trying API for', cacheKey);
          tryApiSearch(q, cacheKey, resolve);
        }
      })
      .catch((e) => {
        log('DEBUG cover search error:', e.message);
        if (Date.now() < deadline) {
          setTimeout(() => fetchCoverWithRetries(q, cacheKey, deadline, attempt + 1).then(resolve), 5000);
        } else {
          tryApiSearch(q, cacheKey, resolve);
        }
      });
  });
}

function tryApiSearch(q, cacheKey, resolve) {
  const apiUrl = `https://music.yandex.ru/handlers/music-search.jsx?text=${encodeURIComponent(q)}&type=track&page=0`;
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) YandexMusicRPC/2.0',
    'Accept': 'application/json, text/plain, */*',
    'Referer': 'https://music.yandex.ru/search',
    'Accept-Language': 'ru-RU,ru;q=0.9',
  };

  httpsGetWithRedirects(apiUrl, headers, 3)
    .then(({ statusCode, data }) => {
      if (statusCode === 200 && data.length > 100) {
        finishParse(data, (result) => {
          if (result) {
            resolve(result);
          } else {
            log('DEBUG cover: .jsx parsed but no coverUri, bodyLen:', data.length);
            tryDirectTrackPage(q, cacheKey, resolve);
          }
        }, cacheKey);
      } else {
        log('DEBUG cover: .jsx API status', statusCode, 'bodyLen:', data.length);
        tryDirectTrackPage(q, cacheKey, resolve);
      }
    })
    .catch((e) => {
      log('DEBUG cover: .jsx API error:', e.message);
      tryDirectTrackPage(q, cacheKey, resolve);
    });
}

/** Прямой запрос страницы поиска для извлечения обложек из HTML */
function tryDirectTrackPage(q, cacheKey, resolve) {
  const searchUrl = `https://music.yandex.ru/search?text=${encodeURIComponent(q)}`;
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) YandexMusicRPC/2.0',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'ru-RU,ru;q=0.9',
  };

  httpsGetWithRedirects(searchUrl, headers, 3)
    .then(({ statusCode, data }) => {
      log('DEBUG cover: direct search page status', statusCode, 'bodyLen:', data.length);
      if (statusCode === 200 && data.length > 200) {
        finishParse(data, resolve, cacheKey);
      } else {
        log('DEBUG cover: all strategies exhausted for', cacheKey, '(status:', statusCode, 'bodyLen:', data.length, ')');
        coverCacheSetSafe(cacheKey, null, Date.now());
        resolve(null);
      }
    })
    .catch((e) => {
      log('DEBUG cover: all strategies exhausted for', cacheKey, '(error:', e.message, ')');
      coverCacheSetSafe(cacheKey, null, Date.now());
      resolve(null);
    });
}

/**
 * 3-я строка Listening (largeImageText рядом с обложкой): название альбома.
 * 1-я строка (details) — трек; 2-я (state) — артист.
 */
function discordCoverCaption(track) {
  const junk = isYandexAppMarketingTitle(
    track && track.title,
    track && track.artist,
    track && track.album,
  );
  const album = !junk && track && track.album ? String(track.album).trim() : '';
  if (album) return discordAssetText(album);
  return discordAssetText('Яндекс.Музыка');
}

function isHttpsCoverBlockedForActiveClient() {
  const activeId = typeof getActiveClientId === 'function' ? getActiveClientId() : '';
  if (!activeId) return false;
  const until = httpsCoverBlockedUntilByClientId.get(activeId) || 0;
  if (!until) return false;
  if (Date.now() >= until) {
    httpsCoverBlockedUntilByClientId.delete(activeId);
    return false;
  }
  return true;
}

/** Снять бан внешних обложек (после успешного HTTPS или смены App ID). */
function clearHttpsCoverBlock(clientId) {
  const cid = clientId || (typeof getActiveClientId === 'function' ? getActiveClientId() : '');
  if (cid) httpsCoverBlockedUntilByClientId.delete(cid);
}

function pickLargeImage(track) {
  const coverRaw = track && track.coverUrl;
  const cover = coverRaw ? upgradeCoverUrl(coverRaw) : '';
  const caption = discordCoverCaption(track || {});
  const httpsCoverBlocked = isHttpsCoverBlockedForActiveClient();
  if (
    runtimeConfig.coverArtEnabled &&
    cover &&
    isAllowedCoverUrl(cover) &&
    !httpsCoverBlocked
  ) {
    return { key: cover.slice(0, 512), text: caption };
  }
  if (cover && !httpsCoverBlocked) {
    log('DEBUG cover rejected:', { coverArtEnabled: runtimeConfig.coverArtEnabled, coverLen: cover.length, coverPrefix: cover.slice(0, 80) });
  }
  // Ассет yandex_music_icon есть у основного Application ID (builtin / тот же ID в config).
  // На чужом приложении неизвестный key ломает activity — лучше без картинки
  // или явный ключ из настроек (Rich Presence → Art Assets).
  const customAsset = (runtimeConfig.discordLargeImageKey || '').trim();
  if (customAsset) {
    return { key: customAsset.slice(0, 256), text: caption };
  }
  const activeId = typeof getActiveClientId === 'function' ? getActiveClientId() : '';
  if (
    clientIdSource(runtimeConfig) === 'builtin' ||
    activeId === BUILTIN_DISCORD_CLIENT_ID
  ) {
    return { key: 'yandex_music_icon', text: caption };
  }
  return { key: '', text: caption };
}

function discordModButtonSpec() {
  const modUrl = DISCORD_FIXED_MOD_BTN_URL.trim();
  return modUrl && /^https?:\/\//i.test(modUrl)
    ? { label: DISCORD_FIXED_MOD_BTN_LABEL.slice(0, 32), url: modUrl }
    : null;
}

function discordTrackButtonSpec(trackUrl) {
  return trackUrl
    ? { label: DISCORD_FIXED_TRACK_BTN_LABEL.slice(0, 32), url: trackUrl }
    : null;
}

function isDiscordShowTrackButton() {
  if (typeof runtimeConfig.discordShowTrackButton === 'boolean') {
    return runtimeConfig.discordShowTrackButton;
  }
  return runtimeConfig.discordTryButtonsWithTimeline !== false;
}

/**
 * Режимы кнопок Discord (независимы):
 *  - track — только «Слушать трек»
 *  - mod — только мод
 *  - track+mod — обе
 * @param {object} payload
 * @param {string} trackUrl
 * @param {'track'|'mod'|'track+mod'} [mode]
 */
function applyDiscordButtonsToPayload(payload, trackUrl, mode = 'track') {
  if (!payload) return;
  stripDiscordButtonsFromPayload(payload);
  const modBtn = discordModButtonSpec();
  const trackBtn = discordTrackButtonSpec(trackUrl);

  /** @type {{ label: string, url: string }[]} */
  const buttons = [];
  if ((mode === 'track' || mode === 'track+mod') && trackBtn) buttons.push(trackBtn);
  if ((mode === 'mod' || mode === 'track+mod') && modBtn) buttons.push(modBtn);
  if (!buttons.length) return;

  payload.buttons = buttons;
  payload.button1_label = buttons[0].label;
  payload.button1_url = buttons[0].url;
  if (buttons[1]) {
    payload.button2_label = buttons[1].label;
    payload.button2_url = buttons[1].url;
  }
}

function stripDiscordButtonsFromPayload(payload) {
  if (!payload) return;
  delete payload.buttons;
  delete payload.button1_label;
  delete payload.button1_url;
  delete payload.button2_label;
  delete payload.button2_url;
}

/**
 * После нескольких отказов Discord на «тайм-бар + кнопки» временно не пробуем комбинацию,
 * чтобы не мигать статусом. Сброс через ~10 мин или при смене трека/URL.
 */
let buttonsWithTimelineBlockedUntil = 0;
let buttonsWithTimelineFailStreak = 0;
let lastButtonsComboTrackUrl = '';
/**
 * Короткий cooldown только на комбо track+mod (не блокирует мод отдельно).
 * Раньше 10 мин «бан мода» после fallback на track фактически выключал 2-ю кнопку.
 */
let modComboBlockedUntil = 0;

/** Обрыв IPC / таймаут — не бан комбо кнопок (это не отказ Discord по payload). */
function isRpcTransportError(err) {
  const msg = err && err.message ? String(err.message) : String(err || '');
  return /RPC_WRITE_TIMEOUT|RPC_TRANSPORT|connection closed|Could not connect|EPIPE|ENOENT|not connected|socket|disconnected|\bnull\b/i.test(
    msg,
  );
}

/**
 * Таймстампы для Discord Listening (type=2): нужна пара start/end (см. discord-rpc #227, Lachee).
 *
 * Два режима: (1) стабильные start/end с сервера (`discordStartMs` / `discordEndMs` = сессия трека) —
 * Discord интерполирует полоску между вызовами setActivity; постоянно пересчитывать start от
 * `Date.now() − position` на каждом тике даёт «дёрганую» привязку и в ряде клиентов — залипание UI.
 * (2) Если end уже в прошлом или якорь не сходится с позицией (repeat/баги) — fallback:
 * `start = now − position`, `end = start + duration`.
 * Не удлиняем только end (это откатывало полоску). В хвосте вызывающий код должен clear, не «без тайм-бара».
 */
function computeDiscordListeningTimestamps(elapsedSec, durationSec, nowMs, offsetMs) {
  if (
    !Number.isFinite(durationSec) ||
    durationSec < 0.5 ||
    !Number.isFinite(elapsedSec) ||
    !Number.isFinite(nowMs) ||
    !Number.isFinite(offsetMs)
  ) {
    return { startAdjusted: null, endAdjusted: null };
  }
  const durMs = Math.max(durationSec * 1000, 2000);
  const posMs = Math.min(Math.max(0, elapsedSec * 1000), durMs);
  let startLocal = nowMs - posMs;
  let endLocal = startLocal + durMs;
  // Discord молча дропает activity, если end уже в прошлом или почти сейчас.
  // Держим span = duration: сдвигаем пару start/end, не удлиняем только end.
  if (endLocal <= nowMs + 1500) {
    const remainMs = Math.max(durMs - posMs, 500);
    endLocal = nowMs + remainMs;
    startLocal = endLocal - durMs;
  }
  const startAdjusted = startLocal - offsetMs;
  const endAdjusted = endLocal - offsetMs;
  if (!Number.isFinite(startAdjusted) || !Number.isFinite(endAdjusted)) {
    return { startAdjusted: null, endAdjusted: null };
  }
  if (endAdjusted - startAdjusted < 1500) {
    return { startAdjusted: null, endAdjusted: null };
  }
  return { startAdjusted, endAdjusted };
}

/** Unix ms для RPC (число, не Date — одинаковый путь в discord-rpc). */
function toDiscordRpcUnixMs(ms) {
  if (!Number.isFinite(ms)) return undefined;
  return Math.round(ms);
}

function resolveDiscordListeningTimestamps(track, elapsedSec, totalSec, nowMs, offsetMs) {
  // Client/seek: как BetaMod — всегда start/end от живой позиции.
  if (track && track.forceTimelineFromPosition) {
    return computeDiscordListeningTimestamps(elapsedSec, totalSec, nowMs, offsetMs);
  }
  const s = track && track.discordStartMs;
  const e = track && track.discordEndMs;
  if (
    typeof s === 'number' &&
    typeof e === 'number' &&
    Number.isFinite(s) &&
    Number.isFinite(e) &&
    Number.isFinite(offsetMs) &&
    Number.isFinite(elapsedSec) &&
    Number.isFinite(nowMs)
  ) {
    const durMs = e - s;
    const startAdjusted = s - offsetMs;
    const endAdjusted = e - offsetMs;
    const nowAdj = nowMs - offsetMs;
    if (durMs >= 1500 && endAdjusted > nowAdj + 400) {
      const elapsedFromAnchorSec = (nowMs - s) / 1000;
      /*
       * Держим стабильный start/end: Discord сам двигает полоску.
       * Пересчёт от now−position только при явном seek, иначе полоска «сбрасывается».
       */
      if (Math.abs(elapsedFromAnchorSec - elapsedSec) <= SEEK_JUMP_SEC + 0.75) {
        return { startAdjusted, endAdjusted };
      }
    }
  }
  return computeDiscordListeningTimestamps(elapsedSec, totalSec, nowMs, offsetMs);
}

/**
 * Таймстампы считаем в момент реальной отправки в Discord.
 * Если считать раньше и write зависнет в очереди — Discord покажет «уже +N сек».
 * @returns {{ timestampsOk: boolean }}
 */
function applyFreshListeningTimestamps(payload, track, elapsedSec, totalSec) {
  const now = Date.now();
  const off = clampedDiscordClockOffsetMs();
  const { startAdjusted, endAdjusted } = resolveDiscordListeningTimestamps(
    track,
    elapsedSec,
    totalSec,
    now,
    off,
  );
  const hasValidEnd = startAdjusted != null && endAdjusted != null;
  let startMs = hasValidEnd ? toDiscordRpcUnixMs(startAdjusted) : undefined;
  let endMs = hasValidEnd ? toDiscordRpcUnixMs(endAdjusted) : undefined;
  if (typeof endMs === 'number' && typeof startMs === 'number' && endMs <= now + 1500) {
    const durMs = Math.max(endMs - startMs, Math.round(totalSec * 1000), 2000);
    const remainMs = Math.max(durMs - Math.max(0, elapsedSec * 1000), 500);
    endMs = now + remainMs;
    startMs = endMs - durMs;
  }
  const timestampsOk =
    typeof startMs === 'number' &&
    typeof endMs === 'number' &&
    endMs > startMs + 1500 &&
    endMs > now + 1000;
  if (timestampsOk) {
    payload.startTimestamp = startMs;
    payload.endTimestamp = endMs;
  } else {
    delete payload.startTimestamp;
    delete payload.endTimestamp;
  }
  return { timestampsOk };
}

/**
 * @returns {Promise<boolean>} true — activity реально ушёл в Discord
 */
async function setActivity(track) {
  // Сначала якорим desired — иначе трек до rpc.ready теряется и после ready не восстанавливается.
  desiredPresence = { kind: 'playing', track: { ...track } };
  if (!rpc || !runtimeConfig.rpcEnabled) return false;
  const { title = '', artist = '', url: trackUrl, positionSec, durationSec } = track;

  const p = typeof positionSec === 'number' && Number.isFinite(positionSec) ? Math.max(0, positionSec) : 0;
  const d = typeof durationSec === 'number' && Number.isFinite(durationSec) ? Math.max(0, durationSec) : 0;
  const elapsedSec = d > 0 ? Math.min(p, d) : p;
  const totalSec = d > 0 ? d : Math.max(p, d);

  const posStr = formatTime(elapsedSec);
  const durStr = totalSec > 0 ? formatTime(totalSec) : null;
  const timePart = posStr && durStr ? `${posStr}/${durStr}` : posStr || '';
  const details = discordClampText(title || 'Яндекс.Музыка', 128);
  const artistLine = (artist || '').trim();
  const state = artistLine ? discordClampText(artistLine, 128) : undefined;
  const img = pickLargeImage(track);
  try {
    // Предварительная оценка таймстампов — только для выбора кнопок (с тайм-баром или нет).
    const preview = applyFreshListeningTimestamps({}, track, elapsedSec, totalSec);
    const timestampsOkPreview = preview.timestampsOk;

    const payload = {
      details,
      state,
      type: 2,
    };
    if (img.key) {
      payload.largeImageKey = img.key;
      payload.largeImageText = discordAssetText(img.text);
    }

    const wantTrack = isDiscordShowTrackButton() && Boolean(trackUrl);
    const wantMod =
      runtimeConfig.discordShowModButton === true && Boolean(discordModButtonSpec());
    const buttonsBlocked = Date.now() < buttonsWithTimelineBlockedUntil;
    const tryButtonsWithTimeline =
      (wantTrack || wantMod) &&
      timestampsOkPreview &&
      !buttonsBlocked;
    // С тайм-баром: кнопки только если не в temporary block. Без тайм-бара — всегда, если включены.
    const wantButtons = (wantTrack || wantMod) && (
      !timestampsOkPreview || tryButtonsWithTimeline
    );

    if (trackUrl && trackUrl !== lastButtonsComboTrackUrl) {
      lastButtonsComboTrackUrl = trackUrl;
      if (buttonsWithTimelineFailStreak > 0 && Date.now() >= buttonsWithTimelineBlockedUntil) {
        buttonsWithTimelineFailStreak = 0;
      }
      // Смена трека — снова пробуем комбо, не копим «бан».
      if (wantMod) modComboBlockedUntil = 0;
    }
    const comboAllowedNow = wantTrack && wantMod && Date.now() >= modComboBlockedUntil;

    /** @type {Array<'track+mod'|'track'|'mod'>} */
    const buttonModes = [];
    if (wantButtons) {
      if (comboAllowedNow) buttonModes.push('track+mod');
      if (wantTrack) buttonModes.push('track');
      // мод отдельно — только если трек выключен (не заменяет track при падении комбо)
      if (wantMod && !wantTrack) buttonModes.push('mod');
    }

    let usedTimestamps = timestampsOkPreview;
    let usedButtons = false;
    /** @type {'track+mod'|'track'|'mod'|'none'} */
    let usedButtonMode = 'none';
    let lastBtnErr = null;
    let activityOk = false;
    let triedComboThisCall = false;
    /** Discord реально отверг payload комбо (не обрыв IPC). */
    let comboRejectedByDiscord = false;

    const preferredButtonMode = () => {
      if (comboAllowedNow) return 'track+mod';
      if (wantTrack) return 'track';
      if (wantMod) return 'mod';
      return 'none';
    };

    const commitPayload = async (opts = {}) => {
      const forceNoTimestamps = opts.forceNoTimestamps === true;
      const httpsCover =
        Boolean(payload.largeImageKey) && /^https:\/\//i.test(String(payload.largeImageKey));
      pendingRpcWriteHttpsCover = httpsCover;
      const out = await runSerializedRpcWrite(() => {
        if (!rpc) return;
        if (forceNoTimestamps) {
          delete payload.startTimestamp;
          delete payload.endTimestamp;
          usedTimestamps = false;
        } else {
          const fresh = applyFreshListeningTimestamps(payload, track, elapsedSec, totalSec);
          usedTimestamps = fresh.timestampsOk;
        }
        return rpc.setActivity(payload);
      });
      if (out && out.timeout) {
        pendingRpcWriteHttpsCover = false;
        return false;
      }
      if (rpcWriteDidSend(out)) {
        pendingRpcWriteHttpsCover = false;
        if (httpsCover) clearHttpsCoverBlock();
      }
      throwIfRpcWriteError(out);
      return rpcWriteDidSend(out);
    };

    if (buttonModes.length) {
      for (const mode of buttonModes) {
        if (mode === 'track+mod') triedComboThisCall = true;
        applyDiscordButtonsToPayload(payload, trackUrl, mode);
        try {
          if (!(await commitPayload())) {
            // Таймаут/реконнект — не крутим остальные режимы кнопок на мёртвом IPC.
            if (!rpc) break;
            continue;
          }
          usedButtons = true;
          usedButtonMode = mode;
          activityOk = true;
          if (tryButtonsWithTimeline) buttonsWithTimelineFailStreak = 0;
          if (mode === 'track+mod') {
            modComboBlockedUntil = 0;
          } else if (mode === 'track' && wantMod && comboRejectedByDiscord) {
            // Бан только если Discord отверг комбо, не из‑за connection closed.
            modComboBlockedUntil = Date.now() + 45 * 1000;
            log(
              'Комбо «Слушать трек»+мод не принято — оставлен track. Повтор комбо через ~45с.',
              'label=',
              DISCORD_FIXED_MOD_BTN_LABEL,
              'url=',
              DISCORD_FIXED_MOD_BTN_URL,
            );
          }
          break;
        } catch (e) {
          lastBtnErr = e;
          if (mode === 'track+mod') {
            if (isRpcTransportError(e) || !rpc) {
              log('setActivity «Слушать трек» + мод: обрыв IPC, комбо не баним:', e && e.message ? e.message : e);
              break;
            }
            // Сначала пробуем обе кнопки без тайм-бара (Discord часто режет 2 кнопки + timestamps).
            try {
              applyDiscordButtonsToPayload(payload, trackUrl, 'track+mod');
              if (await commitPayload({ forceNoTimestamps: true })) {
                usedButtons = true;
                usedButtonMode = 'track+mod';
                activityOk = true;
                modComboBlockedUntil = 0;
                log('Кнопки Discord: Слушать трек + мод (без тайм-бара, комбо с тайм-баром отклонено)');
                break;
              }
            } catch (eNoTs) {
              lastBtnErr = eNoTs;
              if (isRpcTransportError(eNoTs) || !rpc) {
                log('setActivity комбо без тайм-бара: обрыв IPC, не баним:', eNoTs && eNoTs.message ? eNoTs.message : eNoTs);
                break;
              }
            }
            comboRejectedByDiscord = true;
            modComboBlockedUntil = Date.now() + 45 * 1000;
            log('setActivity «Слушать трек» + мод отклонены:', e && e.message ? e.message : e);
          } else if (mode === 'mod') {
            log('setActivity кнопка мода отклонена:', e && e.message ? e.message : e);
          } else {
            log('setActivity «Слушать трек» отклонена:', e && e.message ? e.message : e);
          }
        }
      }
    } else {
      try {
        activityOk = await commitPayload();
      } catch (e) {
        lastBtnErr = e;
      }
    }

    // Обложка/asset иногда роняет весь SET_ACTIVITY (особенно на основном App ID).
    // После таймаута IPC уже сброшен — каскад retry только спамит лог.
    if (!activityOk && payload.largeImageKey && rpc) {
      const prevKey = payload.largeImageKey;
      const wasHttps = /^https:\/\//i.test(String(prevKey));
      delete payload.largeImageKey;
      delete payload.largeImageText;
      log('setActivity retry без largeImageKey (было:', String(prevKey).slice(0, 64), ')');
      try {
        const mode = preferredButtonMode();
        if (mode !== 'none') applyDiscordButtonsToPayload(payload, trackUrl, mode);
        else stripDiscordButtonsFromPayload(payload);
        if (await commitPayload()) {
          activityOk = true;
          usedButtons = mode !== 'none';
          usedButtonMode = mode === 'none' ? 'none' : mode;
          if (wasHttps) {
            const cid = getActiveClientId();
            if (cid) {
              httpsCoverBlockedUntilByClientId.set(cid, Date.now() + HTTPS_COVER_BLOCK_MS);
              log('HTTPS-обложка отклонена Discord — временно ассет/без картинки для App ID', cid);
            }
          }
        }
      } catch (eImg) {
        lastBtnErr = eImg;
        // Вернём asset основного ID, если был HTTPS cover.
        if (rpc && getActiveClientId() === BUILTIN_DISCORD_CLIENT_ID) {
          payload.largeImageKey = 'yandex_music_icon';
          payload.largeImageText = discordAssetText(img.text || 'Яндекс.Музыка');
          try {
            if (await commitPayload()) {
              activityOk = true;
              usedButtons = preferredButtonMode() !== 'none';
              usedButtonMode = preferredButtonMode();
              log('setActivity ok с ассетом yandex_music_icon');
              if (wasHttps) {
                httpsCoverBlockedUntilByClientId.set(
                  BUILTIN_DISCORD_CLIENT_ID,
                  Date.now() + HTTPS_COVER_BLOCK_MS,
                );
              }
            }
          } catch (eAsset) {
            lastBtnErr = eAsset;
          }
        }
      }
    }

    if (!activityOk && rpc && timestampsOkPreview && wantButtons) {
      stripDiscordButtonsFromPayload(payload);
      usedButtons = false;
      usedButtonMode = 'none';
      try {
        if (await commitPayload()) {
          activityOk = true;
          buttonsWithTimelineFailStreak += 1;
          if (triedComboThisCall) {
            modComboBlockedUntil = Date.now() + 45 * 1000;
          }
          if (buttonsWithTimelineFailStreak >= 2) {
            buttonsWithTimelineBlockedUntil = Date.now() + 10 * 60 * 1000;
            log('Кнопки с тайм-баром временно отключены на 10 мин (Discord отклоняет комбинацию).');
          }
        }
      } catch (e2) {
        log('setActivity только тайм-бар failed, retry без тайм-бара:', e2.message);
        usedTimestamps = false;
        const mode = preferredButtonMode();
        if (mode !== 'none') {
          applyDiscordButtonsToPayload(payload, trackUrl, mode);
          usedButtons = true;
          usedButtonMode = mode;
        }
        try {
          activityOk = rpc ? await commitPayload({ forceNoTimestamps: true }) : false;
        } catch (e3) {
          lastBtnErr = e3;
        }
      }
    } else if (!activityOk && rpc && timestampsOkPreview) {
      log('setActivity с тайм-баром failed, retry without timestamps:', lastBtnErr && lastBtnErr.message);
      usedTimestamps = false;
      const mode = preferredButtonMode();
      if (mode !== 'none') {
        applyDiscordButtonsToPayload(payload, trackUrl, mode);
        usedButtons = true;
        usedButtonMode = mode;
      }
      try {
        activityOk = await commitPayload({ forceNoTimestamps: true });
      } catch (e4) {
        lastBtnErr = e4;
      }
    } else if (!activityOk && lastBtnErr) {
      throw lastBtnErr;
    }

    if (!activityOk) return false;

    if (trackUrl !== lastSentButtonUrl || usedButtonMode !== lastLoggedButtonMode) {
      lastSentButtonUrl = trackUrl || lastSentButtonUrl;
      lastLoggedButtonMode = usedButtonMode;
      const modeLabel =
        usedButtonMode === 'track+mod' ? 'Слушать трек + мод'
          : usedButtonMode === 'track' ? 'Слушать трек'
            : usedButtonMode === 'mod' ? 'мод'
              : 'без кнопок';
      log(
        'Кнопки Discord:',
        modeLabel,
        usedTimestamps ? '(с тайм-баром)' : '(без тайм-бара)',
      );
    }
    lastSentCoverKey = img.key || '';
    lastSentLargeText = img.text || '';
    lastSentHadTimestamps = usedTimestamps;
    log(
      'Статус обновлён в Discord',
      `(${timePart || '—'})`,
      usedTimestamps ? '(тайм-бар)' : '(без тайм-бара)',
      usedButtons ? `(кнопки:${usedButtonMode})` : '(без кнопок)',
      lastSentLargeText ? `coverText=${lastSentLargeText}` : '',
    );
    return true;
  } catch (e) {
    log('Ошибка setActivity:', e.message);
    return false;
  }
}

/** Пауза больше не публикуется в Discord — только сброс presence. */
async function setPausedActivity(_track) {
  desiredPresence = { kind: 'clear', track: null };
  await clearActivity({ silent: true });
  lastSentCoverKey = '';
  lastSentLargeText = '';
  log('Статус скрыт: пауза (без отдельного статуса приостановки)');
}

async function clearActivity(opts = {}) {
  desiredPresence = { kind: 'clear', track: null };
  lastSentHadTimestamps = false;
  const silent = opts && opts.silent === true;
  const force = opts && opts.force === true;
  // Локально уже сброшено — не спамим Discord IPC и логи (поллер ~0.5с).
  if (!force && presenceAlreadyClearedLocally()) {
    lastSentButtonUrl = null;
    lastLoggedButtonMode = null;
    return;
  }
  if (!rpc) {
    lastSentTrackKey = '__cleared__';
    lastSentButtonUrl = null;
    lastLoggedButtonMode = null;
    return;
  }
  try {
    const out = await runSerializedRpcWrite(() => {
      if (!rpc || typeof rpc.clearActivity !== 'function') return undefined;
      return rpc.clearActivity();
    });
    // Локально считаем сброшенным даже при skip (реконнект) — не спамим очередь.
    lastSentTrackKey = '__cleared__';
    lastSentButtonUrl = null;
    lastLoggedButtonMode = null;
    if (rpcWriteDidSend(out) && !silent) log('Статус сброшен.');
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    // Обрыв Discord / реконнект — не засоряем лог.
    if (/RPC_WRITE_TIMEOUT|connection closed|Could not connect|null/i.test(msg)) {
      lastSentTrackKey = '__cleared__';
      return;
    }
    logErr('clearActivity error', msg);
    log('Ошибка clearActivity:', msg);
  }
}

async function restoreDesiredPresenceAfterReconnect() {
  if (!rpc || !runtimeConfig.rpcEnabled) return;
  const snap = desiredPresence || { kind: 'clear', track: null };
  try {
    // Не поднимаем статус, если локально уже пауза/clear — иначе после reconnect
    // на 0.5–5с снова вспыхивает «играет».
    if (
      snap.kind === 'playing' &&
      snap.track &&
      lastSentTrackKey !== '__cleared_pause__' &&
      lastSentTrackKey !== '__paused__'
    ) {
      await setActivity(snap.track);
      return;
    }
    await clearActivity({ silent: true });
  } catch (e) {
    logErr('restoreDesiredPresenceAfterReconnect error', e && e.message ? e.message : String(e));
  }
}

function initDiscordRpc(timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    // Новая попытка: гасим хвост старой очереди (после kill Discord).
    rpcWriteGeneration += 1;
    rpcWriteChain = Promise.resolve();
    rpc = null;

    const client = new Client({ transport: 'ipc' });
    rpc = client;

    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      safeDestroyRpc(client);
      rpc = null;
      reject(new Error(`Discord RPC ready timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    const finishResolve = (msg) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      rpcReadyAtMs = Date.now();
      // После реконнекта снова пробуем две кнопки и HTTPS-обложку.
      modComboBlockedUntil = 0;
      clearHttpsCoverBlock();
      if (msg) log(msg);
      else log('Discord RPC подключён.');
      resolve();
    };

    // Some discord-rpc versions may not emit "ready" reliably.
    // We'll also consider login() resolution as "connected".
    client.on('ready', () => finishResolve('Discord RPC ready event received.'));

    client.on('disconnected', () => {
      // Резкое закрытие Discord (обновление / Alt+F4): сразу гасим очередь write.
      log('Discord RPC отключён.');
      if (rpc === client || rpc == null) {
        invalidateRpcTransport('disconnected');
      }
      startDiscordReconnectLoop();
    });

    const clientId = getActiveClientId();
    client.login({ clientId })
      .then(() => {
        finishResolve('Discord RPC login() resolved.');
      })
      .catch((err) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        safeDestroyRpc(client).finally(() => {
          rpc = null;
          log('Не удалось подключиться к Discord. Убедись, что Discord запущен и Application ID верный.');
          reject(err);
        });
      });
  });
}

/** Переподключение к Discord с новым Application ID (после смены в настройках). */
async function reconnectDiscordWithNewClientId() {
  log('Application ID изменён → переподключаю Discord RPC…');
  httpsCoverBlockedUntilByClientId.clear();
  try {
    if (rpc) {
      try { await clearActivity({ silent: true }); } catch (_) {}
    }
  } catch (_) {}
  invalidateRpcTransport('client id changed');
  startDiscordReconnectLoop();
}

async function connectDiscordWithRetry() {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      await initDiscordRpc(20000);
      await restoreDesiredPresenceAfterReconnect();
      // keep process alive; HTTP server already running
      return;
    } catch (e) {
      logErr('Discord connect attempt failed:', e && e.message ? e.message : String(e));
      const delay = Math.min(15000, 1500 * attempt);
      log(`Retry Discord connect in ${delay}ms (attempt ${attempt})`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

function startDiscordReconnectLoop() {
  if (discordReconnectInProgress) return;
  discordReconnectInProgress = true;
  connectDiscordWithRetry()
    .catch((e) => {
      logErr('connectDiscordWithRetry (reconnect loop) failed:', e && e.message ? e.message : String(e));
    })
    .finally(() => {
      discordReconnectInProgress = false;
    });
}

function publicConfigSnapshot() {
  const c = JSON.parse(JSON.stringify(runtimeConfig));
  if (c.logging && c.logging.remoteUrl) {
    c.logging.remoteUrl = '(указан)';
  }
  delete c.discordTrackButtonLabel;
  delete c.discordModButtonLabel;
  delete c.discordModButtonUrl;
  return c;
}

/** Состояние автоустановки моста (для UI /api/bridge). */
let bridgeAutoState = {
  lastCheckAt: 0,
  lastStatus: null,
  lastAutoAttemptAt: 0,
  lastAutoOk: null,
  lastAutoError: null,
  inProgress: false,
};

/** Один автозапуск «Яндекс Музыка (RPC)» за жизнь процесса RPC. */
let ymStartupLaunchDone = false;

/**
 * Запуск клиента с CDP (ярлык / exe + порт), если ещё не открыт.
 * @returns {Promise<{ok?: boolean, launchedYandexMusic?: boolean, alreadyRunning?: boolean, error?: string}>}
 */
async function launchYandexMusicForRpc() {
  if (process.platform !== 'win32') {
    return { ok: false, launchedYandexMusic: false, error: 'not_windows' };
  }
  // Не опираемся на optimistic-кэш процессов (null → «уже запущена»).
  // Решает install-client-bridge --launch-if-needed (CDP / CIM / Start-Process).
  try {
    return await runBridgeCli(['--launch-if-needed']);
  } catch (e) {
    return { ok: false, launchedYandexMusic: false, error: String(e && e.message ? e.message : e) };
  }
}

function enrichBridgeStatus(st) {
  const base = st && typeof st === 'object' ? st : { ok: false, installed: false };
  const liveMs = clientBridgeFreshMs();
  const bridgeLive =
    lastClientBridgePostAt > 0 && Date.now() - lastClientBridgePostAt < liveMs;
  const bridgeLiveAgeSec =
    lastClientBridgePostAt > 0
      ? Math.round((Date.now() - lastClientBridgePostAt) / 1000)
      : null;
  const ymAlive = (() => {
    try { return isYandexMusicAlive(); } catch (_) { return false; }
  })();
  let health = 'unknown';
  if (!base.ok && base.error && !base.asarPath) {
    health = 'error';
  } else if (base.installed && bridgeLive) {
    health = 'ok';
  } else if (base.installed && !bridgeLive) {
    health = ymAlive ? 'installed_idle' : 'installed_offline';
  } else if (!base.installed) {
    health = 'missing';
  }
  return {
    ...base,
    bridgeAutoInstall: runtimeConfig.bridgeAutoInstall !== false,
    bridgeLive,
    bridgeLiveAgeSec,
    ymAlive,
    activeSource: lastActiveSource,
    health,
    healthLabel:
      health === 'ok' ? 'работает корректно'
        : health === 'installed_idle' ? 'установлен, ждёт воспроизведение'
          : health === 'installed_offline' ? 'установлен, Яндекс.Музыка не шлёт данные'
            : health === 'missing' ? 'не установлен'
              : health === 'error' ? 'ошибка проверки'
                : 'неизвестно',
    auto: {
      ...bridgeAutoState,
      lastStatus: undefined, // не дублируем весь статус
    },
  };
}

/**
 * Проверить мост и при необходимости установить (тихий фон при старте).
 * @param {{ force?: boolean, reason?: string }} [opts]
 */
async function ensureClientBridgeInstalled(opts = {}) {
  if (bridgeAutoState.inProgress) {
    return { ok: false, skipped: true, reason: 'in_progress' };
  }
  const force = opts.force === true;
  const autoEnabled = runtimeConfig.bridgeAutoInstall !== false;
  if (!force && !autoEnabled) {
    return { ok: true, skipped: true, reason: 'auto_disabled' };
  }
  bridgeAutoState.inProgress = true;
  try {
    let st;
    try {
      st = await runBridgeCli(['--status']);
    } catch (e) {
      bridgeAutoState.lastCheckAt = Date.now();
      bridgeAutoState.lastAutoError = String(e && e.message ? e.message : e);
      return { ok: false, error: bridgeAutoState.lastAutoError };
    }
    bridgeAutoState.lastCheckAt = Date.now();
    bridgeAutoState.lastStatus = st;
    if (st && st.installed) {
      log(
        'Мост в клиенте: уже установлен',
        st.mode || '',
        st.launcher || st.asarPath || '',
      );
      let launchedYandexMusic = false;
      const wantLaunch =
        !ymStartupLaunchDone &&
        (opts.launchYm === true ||
          opts.reason === 'startup' ||
          opts.reason === 'retry_after_busy');
      if (wantLaunch) {
        ymStartupLaunchDone = true;
        try {
          const launchRes = await launchYandexMusicForRpc();
          launchedYandexMusic = !!(launchRes && launchRes.launchedYandexMusic);
          if (launchedYandexMusic) {
            log('Яндекс.Музыка: запущена через ярлык RPC (CDP)');
          } else if (launchRes && launchRes.alreadyRunning) {
            log('Яндекс.Музыка: уже запущена');
          } else if (launchRes && launchRes.error) {
            log('Яндекс.Музыка: не удалось запустить —', launchRes.error);
          }
        } catch (e) {
          log('Яндекс.Музыка: ошибка запуска —', e && e.message ? e.message : e);
        }
      }
      return { ok: true, installed: true, already: true, launchedYandexMusic, ...st };
    }
    if (!force && !autoEnabled) {
      return { ok: true, installed: false, skipped: true };
    }
    log('Мост в клиенте: автоустановка…', opts.reason || '');
    bridgeAutoState.lastAutoAttemptAt = Date.now();
    const result = await runBridgeCli([]);
    bridgeAutoState.lastStatus = result;
    if (result && result.ok !== false && result.installed !== false) {
      bridgeAutoState.lastAutoOk = true;
      bridgeAutoState.lastAutoError = null;
      log(
        'Мост в клиенте: установлен автоматически',
        result.mode || 'cdp',
        result.launcher || '',
      );
      if (result.message) log(result.message);
      let launchedYandexMusic = false;
      const wantLaunch =
        !ymStartupLaunchDone &&
        (opts.launchYm === true ||
          opts.reason === 'startup' ||
          opts.reason === 'retry_after_busy');
      if (wantLaunch) {
        ymStartupLaunchDone = true;
        try {
          const launchRes = await launchYandexMusicForRpc();
          launchedYandexMusic = !!(launchRes && launchRes.launchedYandexMusic);
          if (launchedYandexMusic) {
            log('Яндекс.Музыка: запущена через ярлык RPC (CDP)');
          }
        } catch (e) {
          log('Яндекс.Музыка: ошибка запуска —', e && e.message ? e.message : e);
        }
      }
      return { ok: true, installed: true, auto: true, launchedYandexMusic, ...result };
    }
    const err = (result && result.error) || 'bridge install failed';
    bridgeAutoState.lastAutoOk = false;
    bridgeAutoState.lastAutoError = err;
    log('Мост в клиенте: автоустановка не удалась —', err);
    return { ok: false, error: err, ...(result || {}) };
  } catch (e) {
    const err = String(e && e.message ? e.message : e);
    bridgeAutoState.lastAutoOk = false;
    bridgeAutoState.lastAutoError = err;
    log('Мост в клиенте: ошибка автоустановки —', err);
    // Если Яндекс.Музыка держит asar — повторим через несколько минут.
    if (/EBUSY|busy|locked|занят/i.test(err)) {
      setTimeout(() => {
        ensureClientBridgeInstalled({ reason: 'retry_after_busy' }).catch(() => {});
      }, 3 * 60 * 1000);
    }
    return { ok: false, error: err };
  } finally {
    bridgeAutoState.inProgress = false;
  }
}

function mergeConfigPatch(patch) {
  const base = loadConfig();
  const p = { ...patch };
  delete p.discordTrackButtonLabel;
  delete p.discordModButtonLabel;
  delete p.discordModButtonUrl;
  if (Object.prototype.hasOwnProperty.call(p, 'discordClientId')) {
    const raw = p.discordClientId == null ? '' : String(p.discordClientId).trim();
    if (!raw) {
      p.discordClientId = '';
    } else {
      const n = normalizeClientId(raw);
      if (!n) {
        throw new Error('Неверный Discord Application ID: ожидаются 16–20 цифр.');
      }
      p.discordClientId = n;
    }
  }
  const out = { ...base, ...p };
  if (p.logging && typeof p.logging === 'object') {
    out.logging = { ...base.logging, ...p.logging };
  }
  return out;
}

/**
 * Установка моста в отдельном процессе (Electron UI иначе зависает на упаковке asar).
 * @param {string[]} args
 * @returns {Promise<object>}
 */
function runBridgeCli(args) {
  return new Promise((resolve, reject) => {
    const candidates = [];
    if (process.env.RPC_SCRIPTS_DIR) {
      candidates.push(path.join(process.env.RPC_SCRIPTS_DIR, 'install-client-bridge.js'));
    }
    if (process.resourcesPath) {
      candidates.push(path.join(process.resourcesPath, 'scripts', 'install-client-bridge.js'));
      candidates.push(path.join(process.resourcesPath, 'app.asar.unpacked', 'scripts', 'install-client-bridge.js'));
    }
    candidates.push(path.join(__dirname, 'scripts', 'install-client-bridge.js'));
    const script = candidates.find((p) => {
      try { return fs.existsSync(p); } catch (_) { return false; }
    });
    if (!script) {
      reject(new Error(
        'Нет scripts/install-client-bridge.js. Пересоберите приложение или выполните: pnpm run bridge:install',
      ));
      return;
    }
    const bridgeDirCandidates = [];
    if (process.resourcesPath) {
      bridgeDirCandidates.push(path.join(process.resourcesPath, 'client-bridge'));
      bridgeDirCandidates.push(path.join(process.resourcesPath, 'app.asar.unpacked', 'client-bridge'));
    }
    bridgeDirCandidates.push(path.join(__dirname, 'client-bridge'));
    const bridgeDir = bridgeDirCandidates.find((p) => {
      try { return fs.existsSync(path.join(p, 'ym-rpc-bridge.js')); } catch (_) { return false; }
    });
    if (!bridgeDir) {
      reject(new Error(
        'Нет файла моста client-bridge/ym-rpc-bridge.js. Пересоберите приложение или: pnpm run bridge:install',
      ));
      return;
    }

    const nodePathParts = [];
    try {
      nodePathParts.push(path.join(__dirname, 'node_modules'));
    } catch (_) {}
    if (process.resourcesPath) {
      nodePathParts.push(path.join(process.resourcesPath, 'app.asar', 'node_modules'));
      nodePathParts.push(path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules'));
      nodePathParts.push(path.join(process.resourcesPath, 'node_modules'));
    }
    const existingNodePath = process.env.NODE_PATH ? String(process.env.NODE_PATH) : '';
    const nodePath = [...nodePathParts, ...existingNodePath.split(path.delimiter)]
      .filter((p) => p && (() => { try { return fs.existsSync(p); } catch (_) { return false; } })())
      .join(path.delimiter);

    const env = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      YM_RPC_BRIDGE_DIR: bridgeDir,
      NODE_PATH: nodePath,
    };
    const child = spawn(process.execPath, [script, ...args], {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { err += String(d); });
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      reject(new Error('Таймаут установки моста (120с). Закройте Яндекс.Музыку и повторите.'));
    }, 120000);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const text = (out || '').trim();
      // Ищем последний JSON-объект в stdout
      let parsed = null;
      const brace = text.lastIndexOf('{');
      if (brace >= 0) {
        try { parsed = JSON.parse(text.slice(brace)); } catch (_) {}
      }
      if (parsed) {
        resolve(parsed);
        return;
      }
      if (code === 0) {
        resolve({ ok: true, raw: text });
        return;
      }
      reject(new Error((err || text || `bridge cli exit ${code}`).trim()));
    });
  });
}

function resolveScriptPath(filename) {
  if (process.env.RPC_SCRIPTS_DIR) {
    const p = path.join(process.env.RPC_SCRIPTS_DIR, filename);
    if (fs.existsSync(p)) return p;
  }
  const rel = path.join(__dirname, 'scripts', filename);
  const unpacked = rel.replace(/app\.asar([\\/])/g, 'app.asar.unpacked$1');
  if (fs.existsSync(unpacked)) return unpacked;
  return rel;
}

function getPsScriptPath() {
  return resolveScriptPath('read-yandex-desktop-title.ps1');
}

function getGsmtcScriptPath() {
  return resolveScriptPath('read-yandex-gsmtc.ps1');
}

function runPowerShellFile(scriptPath, timeoutMs = 15000) {
  return new Promise((resolve) => {
    if (!fs.existsSync(scriptPath)) return resolve(null);
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (ps.exitCode === null) ps.kill(); } catch (_) {}
      resolve(val);
    };
    const ps = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      { windowsHide: true },
    );
    let out = '';
    ps.stdout.on('data', (d) => { out += d.toString('utf8'); });
    ps.stderr.on('data', () => {});
    ps.on('close', () => {
      try {
        const line = out.trim().split(/\r?\n/).filter(Boolean).pop();
        if (!line) return finish(null);
        finish(JSON.parse(line));
      } catch (_) {
        finish(null);
      }
    });
    ps.on('error', () => finish(null));
    const timer = setTimeout(() => {
      if (!settled) {
        logErr('PowerShell script timed out after', timeoutMs, 'ms:', scriptPath);
      }
      finish(null);
    }, timeoutMs);
    if (timer.unref) timer.unref();
  });
}

/** Кэш: запущен ли процесс Яндекс.Музыки (Windows). */
let ymProcessCache = { at: 0, running: null };
/** Чтобы poller и watchdog не чистили статус одновременно. */
let ymGoneClearInFlight = false;
/** Счётчик постов моста — clear не должен затереть более свежий тик. */
let clientBridgePostEpoch = 0;

function clientBridgeFreshMs() {
  return Math.max(Number(runtimeConfig.desktopBrowserPriorityMs) || 12000, 15000);
}

/** После закрытия YM ещё чуть ждём долетающие POST моста. */
const YM_GONE_BRIDGE_GRACE_MS = 2500;

function isClientBridgeFresh(now = Date.now()) {
  const liveMs = clientBridgeFreshMs();
  return lastClientBridgePostAt > 0 && now - lastClientBridgePostAt < liveMs;
}

function clientBridgeAgeMs(now = Date.now()) {
  if (!(lastClientBridgePostAt > 0)) return Number.POSITIVE_INFINITY;
  return Math.max(0, now - lastClientBridgePostAt);
}

/**
 * Async spawn с захватом stdout/stderr. Не блокирует event loop (в отличие от spawnSync).
 * @returns {Promise<{ status: number, stdout: string, stderr: string, timedOut?: boolean }>}
 */
function spawnCaptured(command, args, opts = {}) {
  const timeoutMs = Math.max(500, Number(opts.timeout) || 8000);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(command, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...opts,
        timeout: undefined,
      });
    } catch (e) {
      finish({ status: 1, stdout: '', stderr: String(e && e.message ? e.message : e) });
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      finish({ status: -1, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('error', (e) => {
      finish({ status: 1, stdout, stderr: String(e && e.message ? e.message : e) });
    });
    child.on('close', (code) => {
      finish({ status: code == null ? 1 : code, stdout, stderr });
    });
  });
}

let ymProcessRefreshInFlight = null;

/**
 * Только кэш — никогда не блокирует UI/HTTP.
 * Пока кэш пуст: optimistic true (не срываем статус на старте).
 */
function isYandexMusicProcessRunning() {
  if (process.platform !== 'win32') return true;
  if (ymProcessCache.running == null) return true;
  return ymProcessCache.running === true;
}

/** Фоновый опрос процессов YM (tasklist / CIM) без spawnSync. */
async function refreshYandexMusicProcessRunning() {
  if (process.platform !== 'win32') {
    ymProcessCache = { at: Date.now(), running: true };
    return true;
  }
  if (ymProcessRefreshInFlight) return ymProcessRefreshInFlight;
  ymProcessRefreshInFlight = (async () => {
    let running = false;
    try {
      // Один CIM-запрос вместо 3×tasklist + CIM — меньше нагрузка на UI.
      const ps =
        "$ErrorActionPreference='SilentlyContinue'; " +
        "$p = Get-CimInstance Win32_Process | Where-Object { " +
        "$_.Name -eq 'Y.Music.exe' -or $_.Name -eq 'YandexMusic.exe' -or $_.Name -eq 'Яндекс Музыка.exe' -or " +
        "($_.ExecutablePath -and ($_.ExecutablePath -match '[\\\\/]YandexMusic[\\\\/]') -and ($_.ExecutablePath -notmatch 'discord-rpc|Yandex Music RPC')) " +
        '} | Select-Object -First 1 -ExpandProperty ProcessId; if ($p) { Write-Output $p }';
      const b64 = Buffer.from(ps, 'utf16le').toString('base64');
      const r = await spawnCaptured(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64],
        { timeout: 6000 },
      );
      if ((r.stdout || '').trim()) running = true;
    } catch (_) {
      running = ymProcessCache.running === true;
    }
    ymProcessCache = { at: Date.now(), running };
    return running;
  })();
  try {
    return await ymProcessRefreshInFlight;
  } finally {
    ymProcessRefreshInFlight = null;
  }
}

function startYandexMusicProcessWatch() {
  if (process.platform !== 'win32') return;
  refreshYandexMusicProcessRunning().catch(() => {});
  // Не чаще 4с: CIM/tasklist на каждом тике 1с грузили систему и вешали Electron.
  setInterval(() => {
    refreshYandexMusicProcessRunning().catch(() => {});
  }, Math.max(4000, YM_PROCESS_CHECK_MS * 4));
}

/**
 * YM «жива», если процесс найден.
 * Мост даёт короткий grace только когда процесс уже не виден (долетающие POST),
 * а не 12–15с удержания статуса после закрытия клиента.
 */
function isYandexMusicAlive() {
  if (isYandexMusicProcessRunning()) return true;
  return clientBridgeAgeMs() < YM_GONE_BRIDGE_GRACE_MS;
}

async function clearBecauseYandexMusicGone(reason) {
  if (ymGoneClearInFlight) return;
  await refreshYandexMusicProcessRunning();
  if (isYandexMusicProcessRunning()) return;
  // Долетающие POST моста — коротко; не держим статус 12–15с после закрытия.
  if (clientBridgeAgeMs() < YM_GONE_BRIDGE_GRACE_MS) return;

  const hadPresence =
    !presenceAlreadyClearedLocally() ||
    Boolean(lastDesktopTrackKey) ||
    lastActiveSource === 'client' ||
    lastActiveSource === 'desktop';
  if (!hadPresence && lastClientBridgePostAt <= 0) return;

  const epochAtStart = clientBridgePostEpoch;
  const stampAtStart = lastClientBridgePostAt;
  ymGoneClearInFlight = true;
  try {
    // Повторная проверка перед clear (процесс мог «найтись», мост — успеть написать).
    if (clientBridgePostEpoch !== epochAtStart) return;
    if (clientBridgeAgeMs() < YM_GONE_BRIDGE_GRACE_MS) return;
    await refreshYandexMusicProcessRunning();
    if (isYandexMusicProcessRunning()) return;

    // Таймеры гасим до await, иначе idle/pause могут снова поднять presence.
    clearAllPresenceTimers();
    await clearActivityAndResetTrackSession({ silent: false });

    // Пока чистили статус, мост уже прислал новый тик — оставляем его.
    if (clientBridgePostEpoch !== epochAtStart || lastClientBridgePostAt > stampAtStart) {
      return;
    }
    await refreshYandexMusicProcessRunning();
    if (isYandexMusicProcessRunning() || clientBridgeAgeMs() < YM_GONE_BRIDGE_GRACE_MS) return;

    lastDesktopTrackKey = null;
    lastPrioritySourcePostAt = 0;
    lastActiveSource = 'none';
    lastNowPlaying = { title: '', artist: '' };
    lastClientBridgePostAt = 0;
    log('Статус сброшен:', reason || 'Яндекс.Музыка не запущена');
  } finally {
    ymGoneClearInFlight = false;
  }
}

async function desktopPollOnce() {
  if (process.platform !== 'win32') return null;
  // Нет живого YM (процесс / свежий мост) — GSMTC часто врёт «ещё играет».
  if (!isYandexMusicAlive()) {
    return { ok: false, ymGone: true };
  }
  const gsmtcPath = getGsmtcScriptPath();
  if (fs.existsSync(gsmtcPath)) {
    const g = await runPowerShellFile(gsmtcPath);
    if (g && g.ok && (g.title || g.artist)) {
      const album = typeof g.album === 'string' ? g.album : '';
      if (!isYandexAppMarketingTitle(g.title || '', g.artist || '', album)) {
        const pos = parseFiniteNumber(g.positionSec);
        const dur = parseFiniteNumber(g.durationSec);
        const hasTimeline =
          pos != null &&
          dur != null &&
          dur > 0.5 &&
          pos >= 0 &&
          pos <= dur + 2;
        return {
          ok: true,
          title: g.title || '',
          artist: g.artist || '',
          album,
          source: 'desktop',
          positionSec: hasTimeline ? pos : undefined,
          durationSec: hasTimeline ? dur : undefined,
          paused: g.paused === true,
          coverPath: typeof g.coverPath === 'string' ? g.coverPath : undefined,
        };
      }
    }
  }
  return runPowerShellFile(getPsScriptPath());
}

function postLocalTrackJson(payload) {
  return new Promise((resolve) => {
    const body = JSON.stringify(payload);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: HTTP_PORT,
        path: '/track',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body, 'utf8'),
        },
      },
      (r) => {
        try {
          r.resume();
        } catch (_) {}
        resolve();
      },
    );
    req.on('error', () => resolve());
    req.write(body);
    req.end();
  });
}

function startDesktopPoller() {
  let busy = false;
  /** Момент когда busy стал true – для детекта зависания */
  let busySinceMs = 0;
  const POLLER_HANG_TIMEOUT_MS = 30000;

  const tick = async () => {
    if (busy) {
      // Страховка: если поллер висит дольше лимита — принудительно сбрасываем
      if (busySinceMs && Date.now() - busySinceMs >= POLLER_HANG_TIMEOUT_MS) {
        logErr('DESKTOP POLLER: busy >', POLLER_HANG_TIMEOUT_MS, 'ms — force reset (PowerShell hang?).');
        busy = false;
        busySinceMs = 0;
      }
      return;
    }
    if (!runtimeConfig.desktopPollingEnabled || process.platform !== 'win32') return;
    if (runtimeConfig.preferredSource === 'browser') return;
    busy = true;
    busySinceMs = Date.now();
    try {
      // Процесс закрыт — моментальный clear (не ждём idle 5 мин / resync 10с).
      // Если мост только что писал — isYandexMusicAlive() = true, clear не делаем.
      if (!isYandexMusicAlive()) {
        await clearBecauseYandexMusicGone('Яндекс.Музыка закрыта');
        return;
      }
      // Свежий мост (в т.ч. paused) важнее GSMTC — иначе на паузе через ~12с
      // desktop снова поднимает «играет» на 0.5–5с.
      const priorityFresh =
        isClientBridgeFresh() ||
        Date.now() - Math.max(lastPrioritySourcePostAt, lastBrowserPostAt) <
          runtimeConfig.desktopBrowserPriorityMs;
      if (runtimeConfig.preferredSource === 'auto' && priorityFresh) {
        return;
      }
      const data = await desktopPollOnce();
      const shouldOwnDesktop =
        runtimeConfig.preferredSource === 'desktop' ||
        (runtimeConfig.preferredSource === 'auto' && !priorityFresh);
      if (data && data.ymGone) {
        await clearBecauseYandexMusicGone('Яндекс.Музыка не запущена');
        return;
      }
      if (!data || !data.ok) {
        if (shouldOwnDesktop && lastDesktopTrackKey) {
          lastDesktopTrackKey = null;
          await postLocalTrackJson({ clear: true, source: 'desktop' });
        }
        return;
      }
      if (isRpcAppWindowTitle(data.title)) {
        if (lastDesktopTrackKey) {
          lastDesktopTrackKey = null;
          await postLocalTrackJson({ clear: true, source: 'desktop' });
        }
        return;
      }
      const key = `${data.title} — ${data.artist || ''}`.trim();
      lastDesktopTrackKey = key;
      const payload = {
        title: data.title,
        artist: data.artist || '',
        album: typeof data.album === 'string' ? data.album : '',
        source: 'desktop',
        paused: data.paused === true,
        coverPath: data.coverPath,
      };
      if (typeof data.positionSec === 'number' && Number.isFinite(data.positionSec)) {
        payload.positionSec = data.positionSec;
      }
      if (typeof data.durationSec === 'number' && Number.isFinite(data.durationSec)) {
        payload.durationSec = data.durationSec;
      }
      await postLocalTrackJson(payload);
    } finally {
      busy = false;
      busySinceMs = 0;
    }
  };
  const pollMs = Math.max(250, Number(runtimeConfig.desktopPollIntervalMs) || 500);
  setInterval(tick, pollMs);
  setTimeout(tick, 400);

  // Отдельный сторож процесса: даже если desktop poller занят GSMTC/priority-мостом.
  setInterval(() => {
    if (process.platform !== 'win32') return;
    if (isYandexMusicAlive()) return;
    clearBecauseYandexMusicGone('Яндекс.Музыка закрыта').catch(() => {});
  }, YM_PROCESS_CHECK_MS);
}

function runHttpServer() {
  const server = http.createServer((req, res) => {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    if (req.method === 'POST' && req.url === '/shutdown') {
      log('HTTP /shutdown received. Clearing activity and exiting process.');
      (async () => {
        try {
          await clearActivity();
          clearAllPresenceTimers();
        } catch (_) {}
        res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        setTimeout(() => {
          const old = rpc;
          rpc = null;
          safeDestroyRpc(old).finally(() => {
            try { process.exit(0); } catch {}
          });
        }, 80);
      })();
      return;
    }
    if (req.method === 'GET' && req.url === '/api/status') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        rpcEnabled: runtimeConfig.rpcEnabled,
        discordConnected: !!rpc,
        port: HTTP_PORT,
        preferredSource: runtimeConfig.preferredSource,
        activeSource: lastActiveSource,
        clientBridgeFresh: isClientBridgeFresh(),
        bridgeAutoInstall: runtimeConfig.bridgeAutoInstall !== false,
        bridgeInstalled: !!(bridgeAutoState.lastStatus && bridgeAutoState.lastStatus.installed),
        bridgeLive: isClientBridgeFresh(),
        discordClientId: getActiveClientId(),
        discordClientIdSource: clientIdSource(runtimeConfig),
        discordClientIdBuiltin: BUILTIN_DISCORD_CLIENT_ID,
        discordClientIdPresets: DISCORD_CLIENT_ID_PRESETS,
        config: publicConfigSnapshot(),
        configDir: getConfigDir(),
        nowPlaying: lastNowPlaying,
      }));
      return;
    }
    if (req.method === 'GET' && (req.url === '/api/bridge' || req.url === '/api/bridge/status' || req.url.startsWith('/api/bridge/status?'))) {
      (async () => {
        try {
          const st = await runBridgeCli(['--status']);
          bridgeAutoState.lastCheckAt = Date.now();
          bridgeAutoState.lastStatus = st;
          // Мост мог «пропасть» после обновления Яндекс.Музыки — тихо вернём, если авто вкл.
          if (st && st.ok && st.installed === false && runtimeConfig.bridgeAutoInstall !== false) {
            ensureClientBridgeInstalled({ reason: 'status_missing' }).catch(() => {});
          }
          res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
          res.end(JSON.stringify(enrichBridgeStatus(st)));
        } catch (e) {
          res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
          res.end(JSON.stringify(enrichBridgeStatus({
            ok: false,
            installed: false,
            error: String(e && e.message ? e.message : e),
          })));
        }
      })();
      return;
    }
    if (req.method === 'POST' && (req.url === '/api/bridge/install' || req.url === '/api/bridge/uninstall')) {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        (async () => {
          try {
            let asarPath = null;
            let disableAuto = false;
            try {
              const j = JSON.parse(body || '{}');
              asarPath = j.asarPath || null;
              disableAuto = j.disableAutoInstall === true;
            } catch (_) {}
            const isUninstall = req.url === '/api/bridge/uninstall';
            const args = isUninstall ? ['--uninstall'] : [];
            if (asarPath) args.push(`--asar=${asarPath}`);
            // Тяжёлая упаковка asar — в дочернем процессе, иначе UI Electron зависает.
            const result = await runBridgeCli(args);
            if (!result || result.ok === false) {
              res.writeHead(500, { ...cors, 'Content-Type': 'application/json' });
              res.end(JSON.stringify(enrichBridgeStatus(result || { ok: false, error: 'bridge cli failed' })));
              return;
            }
            log(
              isUninstall ? 'Client bridge uninstalled:' : 'Client bridge installed:',
              result.asarPath || asarPath || '',
            );
            bridgeAutoState.lastStatus = result;
            bridgeAutoState.lastCheckAt = Date.now();
            // После ручного удаления не ставим мост снова при следующем запуске.
            if (isUninstall || disableAuto) {
              const merged = mergeConfigPatch({ bridgeAutoInstall: false });
              saveConfig(merged);
              reloadRuntimeConfig();
              log('Автоустановка моста отключена (после удаления).');
            }
            res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
            res.end(JSON.stringify(enrichBridgeStatus(result)));
          } catch (e) {
            res.writeHead(500, { ...cors, 'Content-Type': 'application/json' });
            res.end(JSON.stringify(enrichBridgeStatus({
              ok: false,
              error: String(e && e.message ? e.message : e),
            })));
          }
        })();
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/api/config') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, config: runtimeConfig }));
      return;
    }
    if (req.method === 'GET' && req.url === '/api/logs') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, lines: getMemoryLogSnapshot() }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/config') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', async () => {
        try {
          const patch = JSON.parse(body || '{}');
          const prevClientId = getActiveClientId();
          const merged = mergeConfigPatch(patch);
          saveConfig(merged);
          reloadRuntimeConfig();
          initLogFilesIfNeeded();
          const nextClientId = getActiveClientId();
          if (prevClientId !== nextClientId) {
            await reconnectDiscordWithNewClientId();
          } else if (!runtimeConfig.rpcEnabled) {
            await clearActivity();
          }
          res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            config: publicConfigSnapshot(),
            discordClientId: nextClientId,
            discordClientIdSource: clientIdSource(runtimeConfig),
          }));
        } catch (e) {
          res.writeHead(400, { ...cors, 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e) }));
        }
      });
      return;
    }
    if (req.method !== 'POST' || req.url !== '/track') {
      res.writeHead(404, { ...cors, 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      try {
        const msg = JSON.parse(body || '{}');
        if (!hasLoggedFirstMsg && (msg && (msg.title !== undefined || msg.artist !== undefined || msg.paused))) {
          hasLoggedFirstMsg = true;
          log(
            'DEBUG first msg keys:',
            Object.keys(msg || {}),
            'msg.url =',
            Object.prototype.hasOwnProperty.call(msg, 'url') ? msg.url : '(no url field)'
          );
        }
        if (msg.clear) {
          log('HTTP clear received');
          suppressUntilMs = msg.source === 'desktop' ? 0 : Date.now() + 15000;
          lastNowPlaying = { title: '', artist: '' };
          await clearActivity();
          clearAllPresenceTimers();
          resetTrackSessionState();
          res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          // Если пришёл shutdown, завершаем процесс, чтобы новые POST от браузера
          // больше не поднимали активность.
          if (msg.shutdown) {
            log('HTTP shutdown received. Exiting process.');
            // Минимизируем задержку, чтобы порт 8765 точно освободился
            setTimeout(() => {
              const old = rpc;
              rpc = null;
              safeDestroyRpc(old).finally(() => {
                try { process.exit(0); } catch {}
              });
            }, 100);
          }
          return;
        }
        if (msg.title !== undefined || msg.artist !== undefined) {
          if (Date.now() < suppressUntilMs) {
            log('IGNORE track update due to recent clear');
            res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, ignored: true }));
            return;
          }
          const src = msg.source || 'browser';
          // Мост «важнее» GSMTC только когда реально играет.
          // После play YM 5.130 ещё пару секунд врёт paused=true — если из‑за этого
          // глушить GSMTC, статус в Discord всплывает с опозданием.
          const clientReportsPlaying = msg.paused !== true;
          if (src === 'client' || src === 'browser' || src === 'web') {
            if (src === 'client') {
              const ymProcUp =
                process.platform !== 'win32' || isYandexMusicProcessRunning();
              if (!ymProcUp && clientBridgeAgeMs() >= YM_GONE_BRIDGE_GRACE_MS) {
                await clearBecauseYandexMusicGone('Яндекс.Музыка закрыта');
                res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, cleared: true, reason: 'ym_closed' }));
                return;
              }
              if (ymProcUp) {
                // Любой POST моста = «мост жив»; stamp приоритета — только если играет.
                lastClientBridgePostAt = Date.now();
                clientBridgePostEpoch += 1;
                if (clientReportsPlaying) {
                  lastPrioritySourcePostAt = lastClientBridgePostAt;
                  lastBrowserPostAt = lastClientBridgePostAt;
                }
              }
            } else {
              lastPrioritySourcePostAt = Date.now();
              lastBrowserPostAt = lastPrioritySourcePostAt;
            }
          }
          // Desktop без живого YM — игнор (GSMTC залипает).
          if (src === 'desktop' && process.platform === 'win32' && !isYandexMusicAlive()) {
            await clearBecauseYandexMusicGone('Яндекс.Музыка не запущена');
            res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, cleared: true, reason: 'ym_not_running' }));
            return;
          }
          // Мост в клиенте всегда принимаем (максимальная точность).
          // browser/web игнорируем только в режиме preferredSource=desktop.
          if (runtimeConfig.preferredSource === 'desktop' && (src === 'browser' || src === 'web')) {
            res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, ignored: true }));
            return;
          }
          if (runtimeConfig.preferredSource === 'browser' && src === 'desktop') {
            res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, ignored: true }));
            return;
          }
          if (runtimeConfig.preferredSource === 'auto' && src === 'desktop') {
            const fresh =
              isClientBridgeFresh() ||
              Date.now() - Math.max(lastPrioritySourcePostAt, lastBrowserPostAt) <
                runtimeConfig.desktopBrowserPriorityMs;
            if (fresh) {
              res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, ignored: true, reason: 'priority_source' }));
              return;
            }
            // Пауза только что сбросила Discord — GSMTC часто ещё «Playing».
            if (
              msg.paused !== true &&
              pauseClearedAtMs > 0 &&
              Date.now() - pauseClearedAtMs < PAUSE_DESKTOP_HOLD_MS
            ) {
              res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, ignored: true, reason: 'pause_desktop_hold' }));
              return;
            }
          }
          lastActiveSource = src;
          if (!runtimeConfig.rpcEnabled) {
            await clearActivity();
            res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, rpcDisabled: true }));
            return;
          }
          const title = msg.title || '';
          const artist = msg.artist || '';
          if (msg.source === 'desktop' && isRpcAppWindowTitle(title)) {
            res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, ignored: true }));
            return;
          }
          let album = typeof msg.album === 'string' ? msg.album.trim() : '';
          let coverUrl = typeof msg.coverUrl === 'string' ? msg.coverUrl.trim() : '';
          if (coverUrl) {
            coverUrl = upgradeCoverUrl(coverUrl);
            if (!isAllowedCoverUrl(coverUrl)) coverUrl = '';
          }
          // Сначала статус, потом картинки: ждать обложку/альбом = лишние секунды в Discord.
          if (coverUrl && isLowResCoverUrl(coverUrl) && title) {
            const cacheKey = [title, artist, album].filter(Boolean).join(' ').toLowerCase();
            fetchCoverFromYandexApi(title, artist, album).then((hd) => {
              if (!hd) return;
              const sharper = preferSharperCover(coverUrl, hd);
              if (sharper) coverCacheSetSafe(cacheKey, sharper, Date.now());
            }).catch(() => {});
          }
          // GSMTC даёт только локальный файл обложки — Discord хочет HTTPS, ищем в API.
          if (!coverUrl && title && (src === 'desktop' || src === 'client')) {
            const cacheKey = [title, artist, album].filter(Boolean).join(' ').toLowerCase();
            const cached = coverCache.get(cacheKey);
            if (cached && cached.url && Date.now() - cached.ts < COVER_CACHE_TTL_MS) {
              coverUrl = upgradeCoverUrl(cached.url);
            } else {
              // Чуть подождём тёплый кэш; если нет — шлём трек без обложки, догоним на следующем тике.
              const pending = fetchCoverFromYandexApi(title, artist, album);
              coverUrl = (await Promise.race([
                pending,
                new Promise((r) => setTimeout(() => r(null), 200)),
              ])) || '';
              pending.then((hd) => {
                if (hd) coverCacheSetSafe(cacheKey, hd, Date.now());
              }).catch(() => {});
            }
          }
          if (coverUrl) coverUrl = upgradeCoverUrl(coverUrl);
          // Альбом — из кэша сразу; Deezer только прогревает кэш в фоне.
          if (!album && title && artist) {
            const fromCache = albumNameCache.get([title, artist].join(' ').trim().toLowerCase());
            if (fromCache && fromCache.album) {
              album = fromCache.album;
            } else {
              fetchAlbumTitleFromDeezer(title, artist).catch(() => {});
            }
          }
          if (isYandexAppMarketingTitle(title, artist, album)) {
            // И desktop, и client-мост иногда присылают раздел UI («Коллекция») вместо трека.
            lastNowPlaying = { title: '', artist: '' };
            // Не вызывать clearActivity на каждом тике поллера (2 с), иначе спам «Статус сброшен»
            // и лишняя нагрузка на Discord IPC. Сбрасываем только если до этого был активный трек.
            if (currentTrackKey) {
              await clearActivity();
              clearAllPresenceTimers();
              resetTrackSessionState();
            }
            res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, ignored: true, reason: 'yandex_idle_ui' }));
            return;
          }
          let trackUrl = normalizeTrackUrl(msg.url);
          // Client тоже: без album/track id в meta кнопка «Слушать трек» пропадалa.
          if (!trackUrl && (src === 'desktop' || src === 'client' || src === 'browser')) {
            const q = `${title} ${artist}`.trim();
            if (q) {
              trackUrl = `https://music.yandex.ru/search?text=${encodeURIComponent(q)}`;
            }
          }
          const key = `${title} — ${artist}`.trim();

          if (pausedClearBlockedTrackKey && key && key !== pausedClearBlockedTrackKey) {
            pausedClearBlockedTrackKey = null;
          }

          if (!key) {
            lastNowPlaying = { title: '', artist: '' };
            await clearActivity();
            clearAllPresenceTimers();
            resetTrackSessionState();
            res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
          }

          lastNowPlaying = { title: title || '', artist: artist || '' };

          const now = Date.now();
          const posParsed = parseFiniteNumber(msg.positionSec);
          const durParsed = parseFiniteNumber(msg.durationSec);
          let posSec = posParsed != null ? Math.max(0, posParsed) : null;
          let durSec = durParsed != null ? Math.max(0, durParsed) : null;

          const gsmtcTimeline =
            src === 'desktop' &&
            posSec != null &&
            durSec != null &&
            durSec > 0.5 &&
            posSec >= 0 &&
            posSec <= durSec + 2;

          let timelineSeeked = false;
          let clientTimelineResync = false;
          const isClientLike = src === 'client' || src === 'browser';
          const seekJumpSec = isClientLike ? CLIENT_SEEK_JUMP_SEC : SEEK_JUMP_SEC;
          if (!currentTrackKey || key !== currentTrackKey) {
            currentTrackKey = key;
            lastDiscordTimelineAtEnd = false;
            lastGsmtcRawPosSec = null;
            lastGsmtcPollWallMs = null;
            gsmtcPosStableSinceMs = null;
            pendingLoopRestartRawSec = null;
            pendingLoopRestartAtMs = null;
            log('Добавлен трек:', title, artist || '(без названия)');
            if (Object.prototype.hasOwnProperty.call(msg, 'url')) {
              log(
                'URL для кнопки:',
                msg.url ? msg.url : '(пусто)',
                '=>',
                trackUrl ? trackUrl : '(null после normalize)'
              );
            } else {
              log('URL для кнопки: поле msg.url отсутствует');
            }
            if (posSec != null) {
              currentTrackStart = now - posSec * 1000;
            } else {
              currentTrackStart = now;
            }
            // новая песня — берём durationSec только если он > posSec (иначе это ошибка: duration = elapsed)
            currentTrackDurationSec = (durSec != null && (posSec == null || durSec > posSec)) ? durSec : null;
          } else {
            // тот же трек: якорь start не трогаем при мелком дрейфе. Перемотка — отдельный флаг,
            // иначе Discord не получит новый start/end (якорь уже «починен», canUpdate=false).
            if (posSec != null && currentTrackStart != null) {
              const expectedFromAnchor = (now - currentTrackStart) / 1000;
              let expectedFromLast = expectedFromAnchor;
              if (
                lastObservedTimelineKey === key &&
                typeof lastObservedElapsedSec === 'number' &&
                lastObservedWallMs != null
              ) {
                expectedFromLast =
                  lastObservedElapsedSec + (now - lastObservedWallMs) / 1000;
              }
              const jumpFromAnchor = Math.abs(expectedFromAnchor - posSec);
              const jumpFromLast = Math.abs(expectedFromLast - posSec);
              const dtObservedSec =
                lastObservedWallMs != null ? Math.max(0.2, (now - lastObservedWallMs) / 1000) : 0;
              // Client: порог = ожидаемый ход времени + запас; иначе обычные тики дают ложный seek.
              const clientSeekThresh = dtObservedSec + seekJumpSec;
              const seekHit = isClientLike
                ? jumpFromLast > clientSeekThresh || jumpFromAnchor > clientSeekThresh + 1
                : jumpFromLast > seekJumpSec || jumpFromAnchor > seekJumpSec + 2;
              // Хвост: отстающий/залипший pos vs wall-clock — не seek (иначе clear → снова setActivity).
              const nearEndStall =
                durSec != null &&
                durSec > 8 &&
                posSec >= durSec - 15 &&
                expectedFromLast >= posSec - 0.5 &&
                expectedFromAnchor >= posSec - 0.5;
              // Для GSMTC сырая позиция часто врёт — там свой seek; для client/browser — ловим скраб.
              if (!gsmtcTimeline && seekHit && !nearEndStall) {
                currentTrackStart = now - posSec * 1000;
                timelineSeeked = true;
                log('DEBUG seek detected:', {
                  pos: posSec.toFixed(1),
                  fromAnchor: expectedFromAnchor.toFixed(1),
                  fromLast: expectedFromLast.toFixed(1),
                  thresh: (isClientLike ? clientSeekThresh : seekJumpSec).toFixed(1),
                  src,
                });
              }
            }
            if (durSec != null && (posSec == null || durSec > posSec)) {
              if (currentTrackDurationSec == null || durSec > currentTrackDurationSec) {
                currentTrackDurationSec = durSec;
              }
            }
            if (!currentTrackStart) {
              currentTrackStart = now;
            }
          }

          /* Десктоп без таймлайна GSMTC: время по локальным часам; длительность — оценка из конфига. */
          let gsmtcDidResetToStart = false;
          /** GSMTC «залип» — нельзя крутить тайм-бар от wall-clock, иначе в Discord трек «идёт сам». */
          let gsmtcStalePaused = false;
          if (src === 'desktop' && !gsmtcTimeline) {
            if (msg.paused) {
              // На паузе не выдумываем elapsed по часам.
              posSec = posSec != null ? posSec : 0;
            } else if (currentTrackStart != null) {
              posSec = Math.floor((Date.now() - currentTrackStart) / 1000);
            }
            const assume = runtimeConfig.desktopAssumedDurationSec;
            if (assume > 0 && (durSec == null || durSec <= 0)) {
              durSec = assume;
              if (currentTrackDurationSec == null) {
                currentTrackDurationSec = assume;
              }
            }
          } else if (src === 'desktop' && gsmtcTimeline) {
            const raw = posSec;
            const dur = durSec;
            durSec = dur;
            currentTrackDurationSec = dur;

            const expectedForGlitch =
              currentTrackStart != null ? (now - currentTrackStart) / 1000 : raw;
            const gsmtcJumpToStartAfterEnd =
              dur > 0.5 &&
              lastGsmtcRawPosSec != null &&
              lastGsmtcRawPosSec >= dur - 3 &&
              raw < 3 &&
              lastGsmtcRawPosSec - raw > 5 &&
              expectedForGlitch >= dur - 2.5 &&
              expectedForGlitch <= dur + 10;

            if (msg.paused) {
              // Пауза: только сырая позиция GSMTC, без интерполяции wall-clock.
              posSec = raw;
              lastGsmtcRawPosSec = raw;
              lastGsmtcPollWallMs = now;
              gsmtcPosStableSinceMs = null;
            } else if (gsmtcJumpToStartAfterEnd) {
              /*
               * Прыжок с конца в начало — повтор трека.
               * Сразу сбрасываем позицию и currentTrackStart на реальное значение raw (~0),
               * чтобы таймер перезапустился с 00:00, а не завис на конце.
               * pendingLoopRestart* оставлен как страховка от GSMTC-глитчей.
               */
              pendingLoopRestartRawSec = raw;
              pendingLoopRestartAtMs = now;
              posSec = raw;
              currentTrackStart = now - raw * 1000;
              gsmtcDidResetToStart = true;
              gsmtcPosStableSinceMs = null;
              lastGsmtcRawPosSec = raw;
              lastGsmtcPollWallMs = now;
            } else {
              const loopRestartConfirmed =
                pendingLoopRestartAtMs != null &&
                pendingLoopRestartRawSec != null &&
                now - pendingLoopRestartAtMs <= 3000 &&
                raw >= pendingLoopRestartRawSec + 0.8;
              if (loopRestartConfirmed) {
                currentTrackStart = now - raw * 1000;
                pendingLoopRestartRawSec = null;
                pendingLoopRestartAtMs = null;
              } else if (pendingLoopRestartAtMs != null && now - pendingLoopRestartAtMs > 3000) {
                pendingLoopRestartRawSec = null;
                pendingLoopRestartAtMs = null;
                // Таймаут подтверждения повтора: сбрасываем currentTrackStart,
                // чтобы позиция не залипла на конце трека навсегда.
                currentTrackStart = now - raw * 1000;
              }
              const expectedSec = expectedForGlitch;

              if (lastGsmtcRawPosSec != null && Math.abs(raw - lastGsmtcRawPosSec) < 0.5) {
                if (gsmtcPosStableSinceMs == null && lastGsmtcPollWallMs != null) {
                  gsmtcPosStableSinceMs = lastGsmtcPollWallMs;
                }
              } else {
                gsmtcPosStableSinceMs = null;
              }

              const stale =
                gsmtcPosStableSinceMs != null &&
                now - gsmtcPosStableSinceMs >= 1200 &&
                expectedSec > raw + 1.25;

              /* Перемотка только по скачку сырой позиции между опросами; не сравнивать с expected — иначе цикл 0→4→сброс */
              const seek =
                !stale &&
                lastGsmtcRawPosSec != null &&
                Math.abs(raw - lastGsmtcRawPosSec) > 3.5;

              if (stale) {
                // На паузе / в конце трека НЕ симулируем loop — иначе RPC «переигрывает» последние секунды.
                if (
                  !msg.paused &&
                  raw < 1 &&
                  dur > 0.5 &&
                  expectedSec > dur + 0.5
                ) {
                  const loopPos = expectedSec % dur;
                  if (loopPos < 5) {
                    gsmtcDidResetToStart = true;
                  }
                  posSec = loopPos;
                  currentTrackStart = now - posSec * 1000;
                } else if (!msg.paused) {
                  // GSMTC залип на одной секунде (часто 0), но Windows говорит Playing —
                  // не снимаем статус, двигаем полоску сами по времени.
                  posSec = dur > 0
                    ? Math.min(Math.max(0, expectedSec), dur)
                    : Math.max(0, expectedSec);
                } else {
                  posSec = raw;
                  gsmtcStalePaused = true;
                }
              } else if (seek) {
                currentTrackStart = now - raw * 1000;
                posSec = dur > 0 ? Math.min(raw, dur) : raw;
                timelineSeeked = true;
                if (raw < dur - 10) gsmtcDidResetToStart = true;
              } else if (dur > 0 && raw >= dur - 6) {
                /*
                 * Хвост: не прыгаем на отстающий raw — иначе Discord откатывает полоску.
                 * Держим монотонный expected, но не дальше duration.
                 */
                const smooth = Math.max(raw, Math.min(expectedSec, dur));
                posSec = Math.min(smooth, dur);
                if (msg.paused) gsmtcStalePaused = true;
              } else {
                posSec = dur > 0
                  ? Math.min(Math.max(0, expectedSec), dur)
                  : Math.max(0, expectedSec);
              }

              lastGsmtcRawPosSec = raw;
              lastGsmtcPollWallMs = now;
              // DEBUG: сводка GSMTC-тика
              log('GSMTC tick:', {
                raw: raw.toFixed(1),
                dur,
                posSec: posSec != null ? posSec.toFixed(1) : 'null',
                expectedSec: expectedSec != null ? expectedSec.toFixed(1) : 'null',
                jump: gsmtcJumpToStartAfterEnd,
                seek,
                stale,
                stalePaused: gsmtcStalePaused,
                didReset: gsmtcDidResetToStart,
                pendingAge: pendingLoopRestartAtMs ? (now - pendingLoopRestartAtMs) : null,
              });
            }
          }

          // для таймера Discord и для текста — длительность; не используем durSec если он <= posSec (ошибка)
          const durSecValid = durSec != null && (posSec == null || durSec > posSec);
          const effectiveDurSec = currentTrackDurationSec != null
            ? currentTrackDurationSec
            : (durSecValid ? durSec : null);

          let endsAtMs = null;
          if (effectiveDurSec != null && currentTrackStart != null && Number.isFinite(currentTrackStart)) {
            endsAtMs = currentTrackStart + effectiveDurSec * 1000;
          }

          // время для логов и для текстового отображения в Discord:
          // без сырой позиции НЕ подставляем 0 (это сбрасывало тайм-бар и ломало seek).
          let pForDisplay = posSec;
          if (pForDisplay == null && currentTrackStart != null && Number.isFinite(currentTrackStart)) {
            pForDisplay = Math.max(0, (now - currentTrackStart) / 1000);
          }
          if (pForDisplay == null) pForDisplay = 0;
          const dForDisplay =
            effectiveDurSec != null ? effectiveDurSec : durSec != null ? durSec : 0;
          let elapsedForDisplaySec = dForDisplay > 0 ? Math.min(pForDisplay, dForDisplay) : pForDisplay;
          const totalForDisplaySec = dForDisplay > 0 ? dForDisplay : Math.max(pForDisplay, dForDisplay);
          // Реальный repeat: ушли с конца в начало. Не путать с залипанием на последних 3–5с.
          const cycleRestartDetected =
            !msg.paused &&
            totalForDisplaySec > 8 &&
            lastObservedTimelineKey === key &&
            typeof lastObservedElapsedSec === 'number' &&
            lastObservedElapsedSec >= totalForDisplaySec - 18 &&
            elapsedForDisplaySec <= 5 &&
            elapsedForDisplaySec < lastObservedElapsedSec - 8;
          if (cycleRestartDetected && Number.isFinite(pForDisplay)) {
            currentTrackStart = now - pForDisplay * 1000;
            if (effectiveDurSec != null && Number.isFinite(effectiveDurSec)) {
              endsAtMs = currentTrackStart + effectiveDurSec * 1000;
            }
            lastDiscordTimelineAtEnd = false;
            pausedClearBlockedTrackKey = null;
          }
          /*
           * Если по часам «уже после endsAtMs», а сырая позиция в начале трека — endsAtMs
           * относится к прошлому циклу repeat. Иначе wallClockPastTrackEnd залипает true,
           * timelineAtEnd не сбрасывается и Discord перестаёт нормально обновляться.
           */
          const staleEndWhileAtTrackStart =
            !msg.paused &&
            totalForDisplaySec > 15 &&
            pForDisplay < 12 &&
            endsAtMs != null &&
            now >= endsAtMs - 500;
          if (staleEndWhileAtTrackStart && Number.isFinite(pForDisplay) && effectiveDurSec != null) {
            currentTrackStart = now - pForDisplay * 1000;
            endsAtMs = currentTrackStart + effectiveDurSec * 1000;
            lastDiscordTimelineAtEnd = false;
          }
          const positionSaysNearEnd =
            totalForDisplaySec <= 0 || pForDisplay >= totalForDisplaySec - 18;
          const wallClockPastTrackEnd =
            endsAtMs != null &&
            now >= endsAtMs - 120 &&
            positionSaysNearEnd;
          if (wallClockPastTrackEnd && totalForDisplaySec > 0) {
            elapsedForDisplaySec = totalForDisplaySec;
          }
          const timelineAtEnd =
            wallClockPastTrackEnd ||
            (totalForDisplaySec > 0 &&
              elapsedForDisplaySec >= totalForDisplaySec - 1);
          const wasTimelineAtEnd = lastDiscordTimelineAtEnd;
          if (!timelineAtEnd) {
            lastDiscordTimelineAtEnd = false;
          }
          const posStrLog = formatTime(elapsedForDisplaySec);
          const durStrLog = totalForDisplaySec > 0 ? formatTime(totalForDisplaySec) : null;
          const timePartLog = posStrLog && durStrLog ? `${posStrLog}/${durStrLog}` : (posStrLog || '—');
          log('Статус обновлён на сервере', `(${timePartLog})`, '(скорость обновления раз в 0.3 сек)');

          // Клиент (Vibe) иногда шлёт paused=true при живом таймкоде — доверяем росту позиции.
          const positionAdvancing =
            typeof lastObservedElapsedSec === 'number' &&
            Number.isFinite(elapsedForDisplaySec) &&
            elapsedForDisplaySec > lastObservedElapsedSec + 0.4 &&
            lastObservedTimelineKey === key;
          const positionStuck =
            lastObservedTimelineKey === key &&
            typeof lastObservedElapsedSec === 'number' &&
            Number.isFinite(elapsedForDisplaySec) &&
            Math.abs(elapsedForDisplaySec - lastObservedElapsedSec) < 0.3;
          if (positionStuck) {
            if (positionStuckSinceMs == null) positionStuckSinceMs = now;
          } else {
            positionStuckSinceMs = null;
          }
          const stuckLongEnough =
            positionStuckSinceMs != null && now - positionStuckSinceMs >= POSITION_STUCK_CLEAR_MS;
          // Хвост: берём max(display, raw) и окно ~12с — клиент часто залипает за 6–8с до конца.
          const posForEndCheck = Math.max(
            elapsedForDisplaySec,
            typeof posSec === 'number' && Number.isFinite(posSec) ? posSec : 0,
            typeof pForDisplay === 'number' && Number.isFinite(pForDisplay) ? pForDisplay : 0,
          );
          const nearTrackEnd =
            totalForDisplaySec > 8 &&
            (posForEndCheck >= totalForDisplaySec - 12 || timelineAtEnd || positionSaysNearEnd);
          const endHoldPause =
            nearTrackEnd &&
            !positionAdvancing &&
            (
              Boolean(msg.paused) ||
              stuckLongEnough ||
              timelineAtEnd ||
              lastSentTrackKey === '__cleared_pause__' ||
              lastDiscordTimelineAtEnd ||
              pausedClearBlockedTrackKey === key
            );
          // Пауза / stale GSMTC / конец трека — скрываем presence.
          const pausedFlag =
            gsmtcStalePaused ||
            (Boolean(msg.paused) && !positionAdvancing) ||
            (stuckLongEnough && !timelineSeeked) ||
            endHoldPause;

          if (pausedFlag) {
            // Сразу не восстанавливаем playing при reconnect, даже до confirm clear.
            desiredPresence = { kind: 'clear', track: null };
            resumePendingSinceMs = null;
            if (pausedSinceMs == null) pausedSinceMs = now;
            const pauseConfirmed =
              stuckLongEnough ||
              endHoldPause ||
              now - pausedSinceMs >= PAUSE_CONFIRM_MS;
            if (pauseConfirmed) {
              // Не показываем «Приостановлено» — просто убираем presence, чтобы не висел залипший тайм-бар.
              if (lastSentTrackKey && lastSentTrackKey !== '__cleared_pause__') {
                clearAllPresenceTimers();
                await clearActivity({ silent: false });
                lastSentTrackKey = '__cleared_pause__';
                pauseClearedAtMs = now;
                lastSentCoverKey = '';
                lastSentLargeText = '';
                lastDiscordActivityAt = now;
                positionStuckSinceMs = null;
                pausedSinceMs = now; // не спамим clearActivity
                if (nearTrackEnd || timelineAtEnd) {
                  pausedClearBlockedTrackKey = key;
                  lastDiscordTimelineAtEnd = true;
                }
                log(
                  nearTrackEnd || timelineAtEnd
                    ? 'Статус скрыт: конец трека / пауза в хвосте'
                    : 'Статус скрыт: пауза (только актуальное воспроизведение)',
                );
              } else if (nearTrackEnd || timelineAtEnd) {
                // Уже скрыто — держим блок хвоста, не даём снова поднять 0:00.
                pausedClearBlockedTrackKey = key;
                lastDiscordTimelineAtEnd = true;
              }
            }
            // Во время короткого мигания paused не трогаем Discord — полоска у клиента доживёт сама.
          } else {
            pausedSinceMs = null;
            positionStuckSinceMs = null;
            // После паузы один кадр paused=false без роста позиции — не поднимаем статус.
            const wasClearedPause =
              lastSentTrackKey === '__cleared_pause__' ||
              lastSentTrackKey === '__paused__';
            const strongResume =
              positionAdvancing || cycleRestartDetected || timelineSeeked;
            if (wasClearedPause && !strongResume) {
              if (resumePendingSinceMs == null) resumePendingSinceMs = now;
              if (now - resumePendingSinceMs < RESUME_CONFIRM_MS) {
                lastObservedTimelineKey = key || null;
                lastObservedElapsedSec = elapsedForDisplaySec;
                lastObservedWallMs = now;
                res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, held: 'resume_confirm' }));
                return;
              }
            } else if (!wasClearedPause || strongResume) {
              resumePendingSinceMs = null;
            }
            // Реальный уход с хвоста: перемотка/повтор в первую часть трека, не «seek» от отстающего pos.
            const seekLeavesTrackEnd =
              timelineSeeked &&
              posSec != null &&
              totalForDisplaySec > 8 &&
              posSec < totalForDisplaySec - 20;
            // Не снимаем блокировку хвоста, пока тот же трек у конца без реального хода.
            if (
              (pausedClearBlockedTrackKey === key || lastDiscordTimelineAtEnd) &&
              (nearTrackEnd || lastDiscordTimelineAtEnd) &&
              !positionAdvancing &&
              !cycleRestartDetected &&
              !seekLeavesTrackEnd
            ) {
              // остаёмся «на паузе в конце» — не поднимаем playing снова (иначе Discord 0:00)
              pausedClearBlockedTrackKey = key;
              lastDiscordTimelineAtEnd = true;
              lastObservedTimelineKey = key || null;
              lastObservedElapsedSec = elapsedForDisplaySec;
              lastObservedWallMs = now;
              res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, held: 'track_end_pause' }));
              return;
            }
            if (
              pausedClearBlockedTrackKey === key &&
              ((!nearTrackEnd && !lastDiscordTimelineAtEnd) || positionAdvancing || cycleRestartDetected || seekLeavesTrackEnd)
            ) {
              pausedClearBlockedTrackKey = null;
              if (seekLeavesTrackEnd || positionAdvancing || cycleRestartDetected) {
                lastDiscordTimelineAtEnd = false;
              }
            } else if (pausedClearBlockedTrackKey && pausedClearBlockedTrackKey !== key) {
              pausedClearBlockedTrackKey = null;
            }
            const presenceMissing =
              desiredPresence.kind !== 'playing' ||
              lastSentTrackKey === '__cleared_pause__' ||
              lastSentTrackKey === '__paused__' ||
              lastSentTrackKey == null;
            // Уже скрыли хвост — не поднимаем playing (ложный seek больше не обходит hold).
            if (
              presenceMissing &&
              (nearTrackEnd || timelineAtEnd || lastDiscordTimelineAtEnd) &&
              !positionAdvancing &&
              !seekLeavesTrackEnd &&
              !cycleRestartDetected
            ) {
              pausedClearBlockedTrackKey = key;
              lastDiscordTimelineAtEnd = true;
              lastObservedTimelineKey = key || null;
              lastObservedElapsedSec = elapsedForDisplaySec;
              lastObservedWallMs = now;
              res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, held: 'track_end_cleared' }));
              return;
            }
            // Резум / повтор: якорим от позиции. В хвосте НЕ сбрасываем start — иначе endsAtMs уезжает вперёд.
            if (presenceMissing && posSec != null && !nearTrackEnd && !timelineAtEnd) {
              clearPausedClearTimerOnly();
              currentTrackStart = now - posSec * 1000;
              if (effectiveDurSec != null) {
                endsAtMs = currentTrackStart + effectiveDurSec * 1000;
              }
            }
            if (timelineSeeked && effectiveDurSec != null && currentTrackStart != null) {
              endsAtMs = currentTrackStart + effectiveDurSec * 1000;
              // После перемотки не считаем таймкод «залипшим» и не прячем status.
              positionStuckSinceMs = null;
              pausedSinceMs = null;
            }
            // Длительность пришла позже первого кадра — нужно дослать тайм-бар.
            // Без timestamps Discord рисует 0:00 — в хвосте трека лучше не «чинить» это заново.
            const needTimestampsFix =
              !lastSentHadTimestamps &&
              !timelineAtEnd &&
              !nearTrackEnd &&
              effectiveDurSec != null &&
              effectiveDurSec > 0.5;
            // Конец трека: только clear (см. endHoldPause), не setActivity без полоски.
            const needTimelineEndFix = false;
            const needTimelineRestoreFix = !timelineAtEnd && wasTimelineAtEnd && !nearTrackEnd;
            const needCycleRestartFix = cycleRestartDetected;
            // Сравниваем с тем, что реально уйдёт в Discord (с учётом бана HTTPS → ассет),
            // иначе при бане needCoverFix вечно true и спамим setActivity иконкой приложения.
            const nextCoverKey = pickLargeImage({
              title,
              artist,
              album,
              coverUrl,
            }).key || '';
            const needCoverFix = Boolean(nextCoverKey) && nextCoverKey !== lastSentCoverKey;
            const nextLargeText = discordCoverCaption({ title, artist, album, coverUrl });
            const needCaptionFix = Boolean(nextLargeText) && nextLargeText !== lastSentLargeText;
            const samePlayingTrack =
              key === lastSentTrackKey &&
              lastSentTrackKey !== '__cleared_pause__' &&
              lastSentTrackKey !== '__paused__';
            // Client: как BetaMod — каждые ~10с пересчитываем start/end от живой позиции.
            // В хвосте не трогаем — resync от отстающей позиции откатывает полоску.
            if (
              isClientLike &&
              samePlayingTrack &&
              !timelineSeeked &&
              !nearTrackEnd &&
              !timelineAtEnd &&
              posSec != null &&
              now - lastDiscordActivityAt >= CLIENT_ACTIVITY_RESYNC_MS
            ) {
              currentTrackStart = now - posSec * 1000;
              if (effectiveDurSec != null) {
                endsAtMs = currentTrackStart + effectiveDurSec * 1000;
              }
              clientTimelineResync = true;
            }
            const needHeartbeat =
              samePlayingTrack &&
              (clientTimelineResync ||
                now - lastDiscordActivityAt >= DISCORD_PLAYING_HEARTBEAT_MS);
            // После clear в хвосте не поднимаем activity ложным seek / presenceMissing.
            const allowRaiseNearEnd = seekLeavesTrackEnd || cycleRestartDetected || positionAdvancing;
            const canUpdate =
              (key !== lastSentTrackKey && !(nearTrackEnd && presenceMissing && !allowRaiseNearEnd)) ||
              (presenceMissing && (!nearTrackEnd || allowRaiseNearEnd)) ||
              needTimestampsFix ||
              needTimelineEndFix ||
              needTimelineRestoreFix ||
              needCycleRestartFix ||
              gsmtcDidResetToStart ||
              (timelineSeeked && (!nearTrackEnd || allowRaiseNearEnd)) ||
              clientTimelineResync ||
              (needCoverFix && !presenceMissing) ||
              (needCaptionFix && !presenceMissing) ||
              needHeartbeat;
            if (!canUpdate) {
              log('DEBUG throttled:', {
                elapsed: elapsedForDisplaySec.toFixed(1),
                total: totalForDisplaySec,
                sinceLast: now - lastDiscordActivityAt,
                cycleRestart: cycleRestartDetected,
                gsmtcReset: gsmtcDidResetToStart,
                lastObserved: lastObservedElapsedSec != null ? lastObservedElapsedSec.toFixed(1) : 'null',
              });
            }
            if (canUpdate) {
              if (key !== lastSentTrackKey || lastSentTrackKey === '__cleared_pause__' || timelineSeeked || clientTimelineResync) {
                log('DEBUG timing for activity:',
                  {
                    positionSec: elapsedForDisplaySec,
                    durationSecPassed: effectiveDurSec != null ? effectiveDurSec : totalForDisplaySec,
                    rawDurationSec: durSec,
                    rawPosSec: posSec,
                    seek: timelineSeeked,
                    resync: clientTimelineResync,
                    src,
                  },
                  'endsAtMs=', endsAtMs != null ? Math.round(endsAtMs / 1000) : null
                );
              }
              const sent = await setActivity({
                title,
                artist,
                album,
                coverUrl,
                positionSec: elapsedForDisplaySec,
                durationSec: effectiveDurSec != null ? effectiveDurSec : totalForDisplaySec,
                url: trackUrl,
                // Client + перемотка: start/end от позиции (BetaMod). В хвосте — стабильный якорь.
                forceTimelineFromPosition:
                  (
                    Boolean(isClientLike && posSec != null && !nearTrackEnd && !timelineAtEnd) ||
                    timelineSeeked ||
                    clientTimelineResync
                  ),
                discordStartMs:
                  currentTrackStart != null && Number.isFinite(currentTrackStart)
                    ? currentTrackStart
                    : undefined,
                discordEndMs:
                  endsAtMs != null && Number.isFinite(endsAtMs) ? endsAtMs : undefined,
              });
              if (sent) {
                if (timelineAtEnd) {
                  lastDiscordTimelineAtEnd = true;
                }
                lastSentTrackKey = key;
                lastDiscordActivityAt = Date.now();
              }
            }
            schedulePlayingIdleFromHttp();
          }
          lastObservedTimelineKey = key || null;
          lastObservedElapsedSec = elapsedForDisplaySec;
          lastObservedWallMs = now;
        }
      } catch (_) {
        log('Неверный формат сообщения.');
      }
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  server.on('error', (err) => {
    logErr('HTTP server error', err && err.message ? err.message : String(err));
  });

  log('Starting HTTP server on port', HTTP_PORT);
  server.listen(HTTP_PORT, '127.0.0.1', () => {
    log(`HTTP сервер: http://127.0.0.1:${HTTP_PORT}/track`);
    log('Десктопный клиент (Windows): GSMTC (таймлайн) и при необходимости заголовок окна.');
  });

  return server;
}

/** @type {{ stop: () => void } | null} */
let cdpBridgePoller = null;

function startClientCdpBridge() {
  if (cdpBridgePoller) return;
  try {
    // eslint-disable-next-line global-require
    const { startCdpBridgePoller } = require('./lib/cdp-bridge');
    cdpBridgePoller = startCdpBridgePoller({
      log: (...args) => {
        try { log(...args); } catch (_) {}
      },
    });
  } catch (e) {
    log('CDP мост не запущен:', e && e.message ? e.message : e);
  }
}

function stopClientCdpBridge() {
  if (!cdpBridgePoller) return;
  try { cdpBridgePoller.stop(); } catch (_) {}
  cdpBridgePoller = null;
}

async function gracefulShutdown(reason, opts = {}) {
  if (rpcShutdownStarted) return;
  rpcShutdownStarted = true;
  log(`Выход (${reason}). Сбрасываю статус в Discord.`);
  stopClientCdpBridge();
  try {
    if (rpc) {
      await clearActivity();
      const old = rpc;
      rpc = null;
      await safeDestroyRpc(old);
    }
  } catch (e) {
    log('Ошибка при сбросе статуса:', e.message);
  }
  clearAllPresenceTimers();
  if (process.env.RPC_EMBEDDED_IN_ELECTRON === '1') {
    if (!opts.fromElectronBeforeQuit) {
      try {
        const { app } = require('electron');
        if (app && typeof app.quit === 'function') app.quit();
      } catch (_) {}
    }
    return;
  }
  process.exit(0);
}

async function main() {
  const locked = await tryAcquireServerLock();
  if (locked === false) return;
  initLogFilesIfNeeded();
  try { await checkDiscordIpcPipes(10); } catch (_) {}
  log('Яндекс.Музыка → Discord RPC');
  try {
    // eslint-disable-next-line global-require
    const vr = require('discord-rpc/package.json')?.version;
    if (vr) log('discord-rpc version:', vr);
  } catch (_) {}

  log('Discord Application ID:', getActiveClientId(), `(${describeClientIdSource()})`);

  if (clientIdSource(runtimeConfig) === 'builtin') {
    log('Приложение верифицировано и статус отображается.');
  }

  if (process.env.RPC_EMBEDDED_IN_ELECTRON !== '1') {
    if (await isPortListening(HTTP_PORT)) {
      log('Port', HTTP_PORT, 'is already listening -> exiting to avoid EADDRINUSE.');
      process.exit(0);
    }
  }

  runHttpServer();
  startDesktopPoller();
  startYandexMusicProcessWatch();
  // CDP-мост: читает плеер без правки app.asar (YM 5.128+).
  startClientCdpBridge();

  // Автоустановка CDP-ярлыка и при необходимости запуск «Яндекс Музыка (RPC)».
  setTimeout(() => {
    ensureClientBridgeInstalled({ reason: 'startup', launchYm: true }).catch(() => {});
  }, 3500);
  setInterval(() => {
    ensureClientBridgeInstalled({ reason: 'periodic' }).catch(() => {});
  }, 10 * 60 * 1000);

  setInterval(() => {
    if (!hasLoggedFirstMsg) {
      log(
        'Ожидаю трек: запустите приложение Яндекс.Музыки для Windows (не веб-версию) и включите воспроизведение.',
      );
    }
  }, 30 * 1000);

  process.on('SIGINT', () => { gracefulShutdown('SIGINT'); });
  process.on('SIGTERM', () => { gracefulShutdown('SIGTERM'); });
  process.on('SIGBREAK', () => { gracefulShutdown('SIGBREAK'); });

  startDiscordReconnectLoop();
}

module.exports = { main, gracefulShutdown };

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
