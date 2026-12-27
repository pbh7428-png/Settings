import { spawn } from 'node:child_process';
import { access, open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import { day, isMain, isPercent, isTimestamp, loadConfig, minute, nowSeconds, readJson } from './common.mjs';

const windows = ['fiveHour', 'weekly'];
const cacheSource = '~/.claude/state/claude-usage.json';
const claudeSource = 'claude /usage';
const codexSource = 'codex app-server';
const sessionSource = '~/.codex/sessions';

function unknown(source, reason) {
  return { usedPercent: null, resetsAt: null, measuredAt: null, source, reason };
}

function unavailable(source, reason) {
  return { fiveHour: unknown(source, reason), weekly: unknown(source, reason) };
}

function measured(usedPercent, resetsAt, measuredAt, source) {
  return { usedPercent, resetsAt, measuredAt, source };
}

export function normalizeUsage(usage, now) {
  const result = {};
  for (const name of ['gpt', 'claude']) {
    const provider = usage?.[name];
    result[name] = {};
    for (const key of windows) {
      const value = provider?.[key];
      const source = value?.source ?? null;
      if (!isPercent(value?.usedPercent) || !isTimestamp(value.measuredAt) || value.measuredAt > now) {
        result[name][key] = unknown(source, value?.reason ?? '사용률 또는 잰 시각을 확인할 수 없음');
      } else if (isTimestamp(value.resetsAt) && value.resetsAt <= now) {
        result[name][key] = unknown(source, '초기화 시각이 지남');
      } else if (!isTimestamp(value.resetsAt) && !(key === 'fiveHour' && value.resetsAt === null)) {
        result[name][key] = unknown(source, '초기화 시각을 확인할 수 없음');
      } else {
        result[name][key] = value;
      }
    }
    result[name].warnings = Array.isArray(provider?.warnings) ? provider.warnings : [];
  }
  return result;
}

export function readClaudeCache(data, now, maxAge) {
  const result = {};
  for (const [key, original] of [['fiveHour', 'five_hour'], ['weekly', 'seven_day']]) {
    const record = data?.[original];
    let reason;
    if (!isPercent(record?.used_percentage) || !isTimestamp(record?.updated_at) || !isTimestamp(record?.resets_at)) {
      reason = '저장된 사용률 또는 시각을 읽을 수 없음';
    } else if (record.resets_at <= now) {
      reason = '저장값의 초기화 시각이 지남';
    } else if (record.updated_at > now || now - record.updated_at > maxAge) {
      reason = '저장값이 오래됐거나 잰 시각이 맞지 않음';
    }
    result[key] = reason
      ? unknown(cacheSource, reason)
      : measured(record.used_percentage, record.resets_at, record.updated_at, cacheSource);
  }
  return result;
}

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function parseClaudeReset(text, now) {
  const match = /^([a-z]{3})\s+(\d{1,2}),\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)$/i.exec(text.trim());
  if (!match) return null;
  const [, monthName, date, hour, minutes = '00', period, zone] = match;
  const month = months.findIndex(name => name.toLowerCase() === monthName.toLowerCase());
  if (month < 0 || +hour < 1 || +hour > 12 || +minutes > 59) return null;
  const clockHour = Number(hour) % 12 + (period.toLowerCase() === 'pm' ? 12 : 0);
  let format;
  try {
    format = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
    });
  } catch {
    return null;
  }
  function wallTime(utcMs) {
    const parts = Object.fromEntries(format.formatToParts(utcMs).map(part => [part.type, Number(part.value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  }
  const localNow = wallTime(now * 1000);
  const localYear = new Date(localNow).getUTCFullYear();
  const dates = [localYear - 1, localYear, localYear + 1]
    .map(year => Date.UTC(year, month, +date, clockHour, +minutes))
    .sort((a, b) => Math.abs(a - localNow) - Math.abs(b - localNow));
  const [target] = dates;
  if (new Date(target).getUTCMonth() !== month) return null;
  // 서머타임이 끝나는 날 같은 시각이 두 번 오면 아직 오지 않은 시각을 먼저 쓴다.
  const candidates = [target - day * 1000, target, target + day * 1000]
    .map(probe => target - (wallTime(probe) - probe))
    .filter(actual => wallTime(actual) === target)
    .map(actual => actual / 1000)
    .sort((a, b) => a - b);
  return candidates.find(actual => actual >= now) ?? candidates.at(-1) ?? null;
}

function emptyFiveHour(now, source) {
  return { ...measured(0, null, now, source), windowNotStarted: true };
}

export function parseClaudeUsage(response, now) {
  if (response?.total_cost_usd > 0) {
    const error = new Error('Claude 사용률 조회에서 비용이 발생해 이 결과를 버림');
    error.costIncurred = true;
    throw error;
  }
  if (response?.is_error || typeof response?.result !== 'string') {
    throw new Error('Claude가 사용률 응답을 돌려주지 않음');
  }
  const lines = stripVTControlCharacters(response.result).split(/\r?\n/);
  function readLine(key, prefix) {
    const line = lines.map(value => value.trim()).find(value => prefix.test(value));
    const match = line?.match(/:\s*(\d+(?:\.\d+)?)\s*%\s+used\b/i);
    if (!match || !isPercent(Number(match[1]))) return unknown(claudeSource, '사용률 줄을 읽을 수 없음');
    const used = Number(match[1]);
    const reset = /\bresets?\b\s*(.*)$/i.exec(line);
    if (!reset && key === 'fiveHour') return measured(used, null, now, claudeSource);
    const resetsAt = reset ? parseClaudeReset(reset[1], now) : null;
    if (!isTimestamp(resetsAt)) return unknown(claudeSource, '초기화 시각을 읽을 수 없음');
    return measured(used, resetsAt, now, claudeSource);
  }
  const weekly = readLine('weekly', /^Current week(?: \(all models\))?:/i);
  const fiveHour = readLine('fiveHour', /^Current session:/i);
  const validWeekly = isTimestamp(weekly.resetsAt) && weekly.resetsAt > now;
  return normalizeUsage({ claude: {
    weekly,
    fiveHour: isTimestamp(fiveHour.resetsAt) && fiveHour.resetsAt <= now && validWeekly
      ? emptyFiveHour(now, claudeSource) : fiveHour,
  } }, now).claude;
}

export function parseCodexUsage(response, now) {
  const limits = response?.rateLimits;
  if (!limits || typeof limits !== 'object') throw new Error('Codex가 사용률 응답을 돌려주지 않음');
  const values = [limits.primary, limits.secondary];
  function readWindow(entry) {
    return isPercent(entry?.usedPercent) && isTimestamp(entry.resetsAt)
      ? measured(entry.usedPercent, entry.resetsAt, now, codexSource)
      : unknown(codexSource, '사용률 또는 초기화 시각을 읽을 수 없음');
  }
  const weekly = readWindow(values.find(value => value?.windowDurationMins === 7 * 24 * 60));
  const session = values.find(value => value?.windowDurationMins === 5 * 60);
  const validWeekly = isTimestamp(weekly.resetsAt) && weekly.resetsAt > now;
  const empty = !session || (isTimestamp(session.resetsAt) && session.resetsAt <= now);
  const fiveHour = empty && validWeekly ? emptyFiveHour(now, codexSource) : readWindow(session);
  return normalizeUsage({ gpt: { fiveHour, weekly } }, now).gpt;
}

// Codex의 실행 제한 안에서는 app-server가 뜨지 않는다. 그때는 Codex가 작업 기록에 남긴 한도 숫자만 찾아 쓴다.
export async function readCodexSessions(root, now, maxAge) {
  const cutoff = (now - maxAge) * 1000;
  const files = [];
  const names = (await readdir(root, { recursive: true })).filter(name => name.endsWith('.jsonl'));
  for (const name of names.sort().slice(-200)) {
    const path = join(root, name);
    const { mtimeMs, size } = await stat(path);
    if (mtimeMs >= cutoff) files.push({ path, mtimeMs, size });
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let latest;
  for (const { path, size } of files.slice(0, 8)) {
    const length = Math.min(size, 1024 * 1024);
    const buffer = Buffer.alloc(length);
    const file = await open(path);
    try {
      await file.read(buffer, 0, length, size - length);
    } finally {
      await file.close();
    }
    for (const line of buffer.toString('utf8').split('\n').reverse()) {
      if (!line.includes('"rate_limits"')) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      const limits = record.payload?.rate_limits;
      const measuredAt = Date.parse(record.timestamp) / 1000;
      if (record.payload?.type !== 'token_count' || limits?.limit_id !== 'codex' || !isTimestamp(measuredAt)) continue;
      if (measuredAt <= now && now - measuredAt <= maxAge && !(latest?.measuredAt >= measuredAt)) latest = { limits, measuredAt };
      break;
    }
  }
  if (!latest) throw new Error('최근 작업 기록에 사용률이 없음');
  const readWindow = minutes => {
    const entry = [latest.limits.primary, latest.limits.secondary].find(value => value?.window_minutes === minutes);
    return isPercent(entry?.used_percent) && isTimestamp(entry.resets_at)
      ? measured(entry.used_percent, entry.resets_at, latest.measuredAt, sessionSource)
      : unknown(sessionSource, '작업 기록의 사용률을 읽을 수 없음');
  };
  const weekly = readWindow(7 * 24 * 60);
  const fiveHour = readWindow(5 * 60);
  // 마지막 기록 뒤에 5시간 창이 초기화됐고 새 기록이 없으면, 이 PC에서는 아직 쓰지 않은 것으로 본다.
  const reset = isTimestamp(fiveHour.resetsAt) && fiveHour.resetsAt <= now && weekly.resetsAt > now;
  return { fiveHour: reset ? emptyFiveHour(latest.measuredAt, sessionSource) : fiveHour, weekly };
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

const npmEntrypoints = {
  claude: 'node_modules/@anthropic-ai/claude-code/cli.js',
  codex: 'node_modules/@openai/codex/bin/codex.js',
};

export async function findCommand(name, {
  platform = process.platform, path = process.env.PATH ?? '', signal,
} = {}) {
  if (!Object.hasOwn(npmEntrypoints, name)) throw new Error('지원하지 않는 조회 명령');
  for (const entry of path.split(delimiter)) {
    signal?.throwIfAborted();
    const directory = entry.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(directory)) continue;
    if (platform !== 'win32') {
      const executable = join(directory, name);
      if (await exists(executable)) return { executable, args: [] };
      continue;
    }
    const executable = join(directory, name + '.exe');
    if (await exists(executable)) return { executable, args: [] };
    const batch = join(directory, name + '.cmd');
    if (!await exists(batch)) continue;
    // 표준 npm .cmd는 고정된 시작 파일로 넘긴다. cmd.exe를 열지 않고 그 파일을 Node에 전달한다.
    const shim = (await readFile(batch, { encoding: 'utf8', signal })).replaceAll('\\', '/').toLowerCase();
    const target = npmEntrypoints[name];
    const script = join(directory, target);
    if (!['%dp0%', '%~dp0'].some(base => shim.includes('"' + base + '/' + target + '"')
      || shim.includes('"' + base + target + '"')) || !await exists(script)) {
      throw new Error(name + '.cmd에서 셸 없이 실행할 표준 시작 파일을 확인할 수 없음');
    }
    return { executable: process.execPath, args: [script] };
  }
  throw new Error('PATH에서 ' + name + ' 실행 파일을 찾을 수 없음');
}

function withChild(name, args, signal, interact, lookup) {
  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    function finish(error, value) {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      if (child) {
        child.stdin.end();
        if (child.exitCode === null) child.kill();
      }
      if (error) reject(error);
      else resolve(value);
    }
    function abort() {
      finish(new Error(name + ' 사용률 조회 제한 시간이 지남'));
    }
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) return abort();
    Promise.resolve().then(() => lookup(name, { signal })).then(command => {
      if (settled) return;
      child = spawn(command.executable, [...command.args, ...args], { shell: false, windowsHide: true });
      child.stderr.resume();
      child.stdin.on('error', () => finish(new Error(name + ' 명령에 조회 요청을 보낼 수 없음')));
      child.once('error', error => finish(new Error(name + ' 명령을 실행할 수 없음 (' + error.code + ')')));
      interact(child, finish);
    }).catch(finish);
  });
}

export function queryClaude({ signal, lookup = findCommand }) {
  return withChild('claude', ['-p', '/usage', '--output-format', 'json'], signal, (child, finish) => {
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.once('close', code => {
      if (code !== 0) return finish(new Error('Claude 사용률 조회가 실패함 (종료 코드 ' + code + ')'));
      try {
        finish(null, JSON.parse(output));
      } catch {
        finish(new Error('Claude 사용률 응답이 JSON 형식이 아님'));
      }
    });
  }, lookup);
}

export function queryCodex({ signal, lookup = findCommand }) {
  return withChild('codex', ['app-server'], signal, (child, finish) => {
    const lines = createInterface({ input: child.stdout });
    const send = message => child.stdin.write(JSON.stringify(message) + '\n');
    child.once('close', () => finish(new Error('Codex가 사용률을 돌려주기 전에 종료됨')));
    let initialized = false;
    lines.on('line', line => {
      let response;
      try {
        response = JSON.parse(line);
      } catch {
        return;
      }
      if (response?.id === 1 && !initialized) {
        if (!response.result || response.error) return finish(new Error('Codex 초기화가 실패함'));
        initialized = true;
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read' });
      } else if (response?.id === 2 && initialized) {
        lines.close();
        if (!response.result || response.error) return finish(new Error('Codex 한도 조회 요청이 실패함'));
        finish(null, response.result);
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'task-routing', version: '1.0.0' } } });
  }, lookup);
}

export async function getUsage({
  config = loadConfig(), clock = nowSeconds, fresh = false, provider,
  claudeCache = join(homedir(), '.claude', 'state', 'claude-usage.json'),
  codexSessions = join(homedir(), '.codex', 'sessions'),
  claudeQuery = queryClaude, codexQuery = queryCodex,
} = {}) {
  const { rules } = config;
  const timeLimit = () => AbortSignal.timeout(rules.usageTimeoutSeconds * 1000);
  async function getClaude() {
    const signal = timeLimit();
    let data;
    if (!fresh) {
      try {
        data = await readJson(claudeCache, signal);
      } catch {
        // 저장값을 못 읽으면 직접 조회한다.
      }
      const cached = readClaudeCache(data, clock(), rules.cacheFreshMinutes * minute);
      if (windows.every(key => cached[key].usedPercent !== null)) return cached;
    }
    try {
      return parseClaudeUsage(await claudeQuery({ signal }), clock());
    } catch (error) {
      const fallback = readClaudeCache(data, clock(), rules.cacheFallbackMinutes * minute);
      const warnings = error.costIncurred ? [error.message] : [];
      const result = unavailable(claudeSource, error.message);
      for (const key of windows) {
        if (!fresh && fallback[key].usedPercent !== null) result[key] = fallback[key];
        else if (!fresh && data) result[key].reason += ' / ' + fallback[key].reason;
      }
      return { ...result, warnings };
    }
  }
  async function getCodex() {
    try {
      return parseCodexUsage(await codexQuery({ signal: timeLimit() }), clock());
    } catch (error) {
      try {
        const now = clock();
        const recorded = await readCodexSessions(codexSessions, now, rules.cacheFallbackMinutes * minute);
        // 새로 확인해야 할 때는 방금 남은 기록이거나, 기록 뒤에 창이 초기화된 경우만 쓴다.
        if (fresh && !recorded.fiveHour.windowNotStarted && now - recorded.fiveHour.measuredAt > 2 * minute) {
          throw new Error('작업 기록이 2분보다 오래됨');
        }
        return recorded;
      } catch (fallback) {
        return unavailable(codexSource, error.message + ' / ' + fallback.message);
      }
    }
  }
  const [gpt, claude] = await Promise.all([
    provider === 'claude' ? null : getCodex(),
    provider === 'gpt' ? null : getClaude(),
  ]);
  return normalizeUsage({ gpt, claude }, clock());
}

if (isMain(import.meta.url)) {
  try {
    const result = await getUsage();
    for (const warning of result.claude.warnings) console.error(warning);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
