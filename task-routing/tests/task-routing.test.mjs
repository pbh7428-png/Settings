import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { readCodexSessions } from '../scripts/usage.mjs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkModels } from '../scripts/check-models.mjs';
import { day, loadConfig, week } from '../scripts/common.mjs';
import { route } from '../scripts/route.mjs';
import {
  findCommand, getUsage as readUsage, parseClaudeReset, parseClaudeUsage, parseCodexUsage, queryClaude, queryCodex,
} from '../scripts/usage.mjs';
import { waitReady } from '../scripts/wait-ready.mjs';

const config = loadConfig();
const now = Date.parse('2026-12-27T09:00:00Z') / 1000;
// 이 PC의 실제 작업 기록을 읽지 않도록 없는 폴더를 기본값으로 쓴다.
const getUsage = options => readUsage({ codexSessions: join(folder, "없는 기록"), ...options });
const exec = promisify(execFile);
const workspace = fileURLToPath(new URL('../', import.meta.url));
const folder = await mkdtemp(join(tmpdir(), '임시 시험 자료-'));
process.on('exit', () => rmSync(folder, { recursive: true, force: true }));
const stamp = (usedPercent, resetsAt, measuredAt = now) => ({ usedPercent, resetsAt, measuredAt, source: '시험' });
function pair(fiveLeft = 70, weekLeft = 80, minutesLeft = 12, weekFraction = 1) {
  return {
    fiveHour: stamp(100 - fiveLeft, now + minutesLeft * 60),
    weekly: stamp(100 - weekLeft, now + week * weekFraction),
  };
}
function choose(gpt, claude, options = {}) {
  return route({ level: 'mid', role: 'implement', usage: { gpt, claude }, config, now, ...options });
}
function assertPick(result, action, provider = undefined) {
  assert.equal(result.action, action);
  assert.equal(result.selected?.provider, provider);
}

test('난이도별 5시간 필요량과 Claude 지휘 몫의 경계', () => {
  for (const [level, need] of [['high', 40], ['mid', 25], ['low', 15]]) {
    assertPick(choose(pair(need, 5), null, { level }), 'start', 'gpt');
    assertPick(choose(pair(need - 1, 5), null, { level }), 'wait', 'gpt');
    assertPick(choose(null, pair(need + 15, 15), { level }), 'start', 'claude');
    assertPick(choose(null, pair(need + 14, 15), { level }), 'wait', 'claude');
  }
});

test('주간 지휘 몫과 남은 시간 비율, 근소한 차이와 10점 경계', () => {
  assertPick(choose(pair(30, 51), pair(50, 70)), 'start', 'gpt');
  assertPick(choose(pair(30, 50), pair(50, 70)), 'start', 'claude');
  const result = choose(pair(30, 5, 12, 0.01), pair(50, 15, 12, 0.5));
  assert.equal(result.status.gpt.score, 100);
  assert.equal(result.status.claude.score, 10);
  assertPick(result, 'start', 'gpt');
});

test('한쪽 가능·한쪽 대기의 24점과 25점 경계', () => {
  assertPick(choose(pair(24, 74), pair(40, 60)), 'start', 'claude');
  const result = choose(pair(24, 75), pair(40, 60));
  assertPick(result, 'wait', 'gpt');
  assert.equal(result.startAt, now + 12 * 60 + 45);
  assertPick(choose(pair(25, 50), pair(39, 85)), 'wait', 'claude');
});

test('30분 포함, 주간 부족 시 배정 보류, --no-wait', () => {
  assertPick(choose(pair(24, 5, 30), null), 'wait', 'gpt');
  assertPick(choose(pair(24, 5, 30 + 1 / 60), null), 'ask');
  assertPick(choose(pair(24, 4), pair(39, 14)), 'ask');
  assertPick(choose(pair(24, 75), pair(40, 60), { noWait: true }), 'start', 'claude');
  assertPick(choose(pair(24, 75), null, { noWait: true }), 'ask');
});

test('둘 다 대기면 가장 이른 초기화, 같은 시각이면 GPT', () => {
  assertPick(choose(pair(24, 90, 13), pair(39, 15, 12)), 'wait', 'claude');
  assertPick(choose(pair(24, 90, 12), pair(39, 15, 12)), 'wait', 'gpt');
});

test('검토는 구현하지 않은 쪽을 우선하고 필요하면 독립성 경고', () => {
  const review = { role: 'review', author: 'gpt' };
  assertPick(choose(pair(), pair(40, 15), review), 'start', 'claude');
  assertPick(choose(pair(), pair(39, 15), review), 'wait', 'claude');
  const fallback = choose(pair(24), pair(39, 14), review);
  assertPick(fallback, 'wait', 'gpt');
  assert.match(fallback.warnings.join(' '), /독립성이 약/);
  assertPick(choose(pair(), pair(39, 15), { ...review, noWait: true }), 'start', 'gpt');
  assertPick(choose(null, null, review), 'ask');
});

test('한쪽이나 양쪽을 모르거나 초기화가 지났을 때', () => {
  assertPick(choose(null, pair()), 'start', 'claude');
  assertPick(choose(null, pair(39)), 'wait', 'claude');
  const unknown = choose(null, null);
  assertPick(unknown, 'ask');
  assert.equal(unknown.earliestResetAt, null);
  assert.equal(unknown.usage.claude.weekly.usedPercent, null);
  const expired = choose(pair(90, 80, 0), pair(39, 14, 3));
  assertPick(expired, 'ask');
  assert.match(expired.usage.gpt.fiveHour.reason, /초기화 시각이 지남/);
  assert.equal(expired.earliestResetAt, now + 3 * 60);
  assert.ok(expired.candidates.gpt.model);
});

test('사용자가 제시한 실제 상황의 수치에서 GPT 대기', () => {
  const result = choose(pair(5, 85, 12, 0.97), pair(87, 40, 20, 0.57));
  assertPick(result, 'wait', 'gpt');
  assert.equal(result.startAt, now + 12 * 60 + 45);
});

test('기준표 30일 경계', () => {
  const limit = Date.parse(config.verifiedAt) / 1000 + 30 * day;
  assert.equal(choose(null, null, { now: limit }).warnings.filter(text => text.includes('기준표')).length, 0);
  assert.match(choose(null, null, { now: limit + 1 }).warnings[0], /30일/);
});

const sampleClaude = {
  total_cost_usd: 0,
  result: [
    'Current session: 92% used · 4h 4m of 5h · resets Dec 27, 6:30pm (Asia/Seoul)',
    'Current week (all models): 57% used · day 3 of 7 · resets Dec 31, 7pm (Asia/Seoul)',
  ].join('\n'),
};
const stampSeconds = time => Date.parse(time) / 1000;

test('Claude 예시, 연말과 시간대 및 새해 직전의 지난 초기화', () => {
  const result = parseClaudeUsage(sampleClaude, now);
  assert.equal(result.fiveHour.usedPercent, 92);
  assert.equal(result.fiveHour.resetsAt, stampSeconds('2026-12-27T09:30:00Z'));
  assert.equal(result.weekly.resetsAt, stampSeconds('2026-12-31T10:00:00Z'));
  assert.equal(parseClaudeReset('Jan 1, 3am (Asia/Seoul)', stampSeconds('2026-12-31T14:00:00Z')),
    stampSeconds('2026-12-31T18:00:00Z'));
  assert.equal(parseClaudeReset('Dec 31, 11:30pm (America/New_York)', stampSeconds('2027-01-01T05:20:00Z')),
    stampSeconds('2027-01-01T04:30:00Z'));
  assert.equal(parseClaudeReset('Jan 2, 1pm (잘못된시간대)', now), null);
  assert.equal(parseClaudeReset('Nov 1, 1:30am (America/New_York)', stampSeconds('2026-11-01T05:45:00Z')),
    stampSeconds('2026-11-01T06:30:00Z'));
  assert.equal(parseClaudeReset('Mar 8, 2:30am (America/New_York)', stampSeconds('2026-03-08T06:30:00Z')), null);
});

test('Claude의 초기화 없는 사용률, 빠진 줄, 잘못된 날짜, 지난 초기화', () => {
  const weekly = sampleClaude.result.split('\n')[1];
  const read = line => parseClaudeUsage({ result: line + '\n' + weekly }, now).fiveHour;
  assert.equal(read('Current session: 16% used').usedPercent, 16);
  assert.equal(read('Current session: 16% used').resetsAt, null);
  assert.equal(read('Current session: 16% used').windowNotStarted, undefined);
  assert.equal(read('').usedPercent, null);
  assert.equal(read('Current session: 16% used · resets 오늘').usedPercent, null);
  const expired = read('Current session: 92% used · resets Dec 27, 5pm (Asia/Seoul)');
  assert.equal(expired.usedPercent, 0);
  assert.equal(expired.windowNotStarted, true);
  assert.equal(parseClaudeUsage({ result: weekly.replace(/ · resets.*/, '') }, now).weekly.usedPercent, null);
});

function codexResponse(session = { usedPercent: 90, windowDurationMins: 300, resetsAt: now + 600 }) {
  return { rateLimits: {
    primary: { usedPercent: 55, windowDurationMins: 10080, resetsAt: now + week / 2 },
    secondary: session,
  } };
}

test('Codex는 순서 대신 창 길이를 쓰고 정상 주간이 있어야 빈 5시간 창을 0으로 본다', () => {
  const result = parseCodexUsage(codexResponse(), now);
  assert.equal(result.fiveHour.usedPercent, 90);
  assert.equal(result.weekly.usedPercent, 55);
  const { primary } = codexResponse().rateLimits;
  for (const limits of [{ primary }, codexResponse(null).rateLimits,
    codexResponse({ usedPercent: 100, windowDurationMins: 300, resetsAt: now - 1 }).rateLimits]) {
    assert.deepEqual(parseCodexUsage({ rateLimits: limits }, now).fiveHour, {
      usedPercent: 0, resetsAt: null, measuredAt: now, source: 'codex app-server', windowNotStarted: true,
    });
  }
  assert.equal(parseCodexUsage(codexResponse({ windowDurationMins: 300, usedPercent: 90 }), now).fiveHour.usedPercent, null);
  const expiredWeek = parseCodexUsage({ rateLimits: { primary: { ...primary, resetsAt: now - 1 } } }, now);
  assert.equal(expiredWeek.weekly.usedPercent, null);
  assert.equal(expiredWeek.fiveHour.usedPercent, null);
});

function cached(age, reset = now + 600) {
  return {
    five_hour: { used_percentage: 22, resets_at: reset, updated_at: now - age * 60 },
    seven_day: { used_percentage: 33, resets_at: now + week / 2, updated_at: now - age * 60 },
  };
}

test('Claude 저장값 10분 및 60분 경계와 초기화가 지난 저장값', async () => {
  const cases = [
    { age: 10, calls: 0, used: 22 },
    { age: 11, calls: 1, used: 22 },
    { age: 60, calls: 1, used: 22 },
    { age: 61, calls: 1, used: null },
    { age: 1, reset: now - 1, calls: 1, used: null },
    { age: 1, reset: now - 1, calls: 1, used: 92, succeeds: true },
  ];
  for (const [index, item] of cases.entries()) {
    const path = join(folder, '가짜 저장값 ' + index + '.json');
    await writeFile(path, JSON.stringify(cached(item.age, item.reset)));
    let calls = 0;
    const usage = await getUsage({
      clock: () => now, claudeCache: path, codexQuery: async () => codexResponse(),
      claudeQuery: async () => {
        calls++;
        if (item.succeeds) return sampleClaude;
        throw new Error('가짜 조회 실패');
      },
    });
    assert.equal(calls, item.calls);
    assert.equal(usage.claude.fiveHour.usedPercent, item.used);
  }
});

test('비용이 든 Claude 결과는 저장값으로 대체하되 새 조회 전용이면 모름', async () => {
  const path = join(folder, '비용 시험.json');
  await writeFile(path, JSON.stringify(cached(12)));
  const options = {
    clock: () => now, claudeCache: path, codexQuery: async () => codexResponse(),
    claudeQuery: async () => ({ ...sampleClaude, total_cost_usd: 0.01 }),
  };
  const fallback = await getUsage(options);
  assert.equal(fallback.claude.fiveHour.usedPercent, 22);
  assert.match(fallback.claude.warnings[0], /비용이 발생/);
  const fresh = await getUsage({ ...options, fresh: true });
  assert.equal(fresh.claude.fiveHour.usedPercent, null);
  assert.match(fresh.claude.fiveHour.reason, /비용이 발생/);
});

test('양쪽 조회를 동시에 시작하고 각각 시간 제한을 전달한다', async () => {
  let release;
  const rendezvous = new Promise(resolve => { release = resolve; });
  const signals = [];
  const makeQuery = value => async ({ signal }) => {
    signals.push(signal);
    if (signals.length === 2) release();
    await rendezvous;
    return value;
  };
  const result = await getUsage({
    clock: () => now, fresh: true, codexQuery: makeQuery(codexResponse()), claudeQuery: makeQuery(sampleClaude),
  });
  assert.notEqual(signals[0], signals[1]);
  assert.equal(result.gpt.fiveHour.usedPercent, 90);
  assert.equal(result.claude.fiveHour.usedPercent, 92);
});

test('가짜 CLI로 Claude 인수와 Codex 줄 단위 초기화·한도 조회 확인', async () => {
  const fake = join(folder, '가짜 CLI.mjs');
  const fakeSource = [
    "import assert from 'node:assert/strict';",
    "import { createInterface } from 'node:readline';",
    "const args = process.argv.slice(2);",
    "if (args[0] === '-p') {",
    "  assert.deepEqual(args, ['-p', '/usage', '--output-format', 'json']);",
    '  console.log(' + JSON.stringify(JSON.stringify(sampleClaude)) + ');',
    '} else {',
    "  assert.deepEqual(args, ['app-server']);",
    "  const lines = createInterface({ input: process.stdin });",
    '  let step = 0;',
    '  for await (const line of lines) {',
    '    const request = JSON.parse(line);',
    "    assert.equal(request.method, ['initialize', 'initialized', 'account/rateLimits/read'][step++]);",
    "    if (step === 1) {",
    "      assert.equal(request.params.clientInfo.name, 'task-routing');",
    "      assert.ok(request.params.clientInfo.version);",
    "      console.log(JSON.stringify({ id: request.id, result: {} }));",
    "    } else if (step === 3) console.log(JSON.stringify({ id: request.id, result: " + JSON.stringify(codexResponse()) + ' }));',
    '  }',
    '}',
  ].join('\n');
  await writeFile(fake, fakeSource);
  const lookup = async () => ({ executable: process.execPath, args: [fake] });
  const [codex, claude] = await Promise.all([
    queryCodex({ lookup, signal: AbortSignal.timeout(3000) }),
    queryClaude({ lookup, signal: AbortSignal.timeout(3000) }),
  ]);
  assert.deepEqual(codex, codexResponse());
  assert.deepEqual(claude, sampleClaude);
  const hanging = join(folder, '가짜 지연 CLI.mjs');
  await writeFile(hanging, 'setInterval(() => {}, 1000);\n');
  await assert.rejects(queryCodex({
    lookup: async () => ({ executable: process.execPath, args: [hanging] }),
    signal: AbortSignal.timeout(100),
  }), /제한 시간이 지남/);
});

test('Windows .exe와 표준 .cmd 래퍼를 한글과 공백이 있는 경로에서 구분', async () => {
  const bin = join(folder, '가짜 실행 폴더');
  const entry = join(bin, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  await mkdir(join(entry, '..'), { recursive: true });
  await writeFile(entry, 'console.log("test");\n');
  await writeFile(join(bin, 'codex.cmd'), '%_prog% "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  assert.deepEqual(await findCommand('codex', { platform: 'win32', path: bin }), {
    executable: process.execPath, args: [entry],
  });
  await writeFile(join(bin, 'claude.cmd'), 'echo unexpected\r\n');
  await assert.rejects(findCommand('claude', { platform: 'win32', path: bin }), /표준 시작 파일/);
  await writeFile(join(bin, 'claude.exe'), '');
  assert.equal((await findCommand('claude', { platform: 'win32', path: bin })).executable, join(bin, 'claude.exe'));
});

test('대기 시작 시각과 새 조회, 1분 간격 재시도와 성공', async () => {
  let clockTime = now;
  const pauses = [];
  let calls = 0;
  const result = await waitReady({
    provider: 'gpt', level: 'mid', until: now + 30, clock: () => clockTime,
    pause: async ms => { pauses.push(ms); clockTime += ms / 1000; },
    query: async options => {
      assert.equal(options.fresh, true);
      assert.equal(options.provider, 'gpt');
      if (calls++ === 0) return { gpt: { warnings: ['가짜 비용 경고'] } };
      return { gpt: pair(25, 5) };
    },
  });
  assert.equal(result.code, 0);
  assert.deepEqual(result.warnings, ['가짜 비용 경고']);
  assert.deepEqual(pauses, [30_000, 60_000]);
});

test('지난 --until은 즉시 조회, 35분 초과 거절, 초기화 뒤에도 부족하거나 조회 실패', async () => {
  for (const scenario of ['5시간', '주간', '조회 실패']) {
    const pauses = [];
    let calls = 0;
    const result = await waitReady({
      provider: 'gpt', level: 'mid', until: now - 1, clock: () => now, pause: async ms => pauses.push(ms),
      query: async () => {
        calls++;
        if (scenario === '조회 실패') throw new Error('가짜 조회 오류');
        return { gpt: scenario === '주간' ? pair(25, 4) : pair(24, 5) };
      },
    });
    assert.equal(result.code, 3);
    assert.match(result.reason, new RegExp(scenario));
    assert.deepEqual(pauses, [60_000, 60_000, 60_000]);
    assert.equal(calls, 4);
  }
  const notCalled = () => assert.fail('먼 시각에는 조회하거나 기다리면 안 됨');
  assert.equal((await waitReady({
    provider: 'claude', level: 'mid', until: now + 35 * 60 + 1, clock: () => now, pause: notCalled, query: notCalled,
  })).code, 2);
});

test('목록에 없음, 추론 단계 변경, 새 모델, 점수·비용 불일치와 자료 경과', async () => {
  const path = join(folder, '가짜 AI_Value');
  const dist = join(path, 'dist');
  const cache = join(folder, '가짜 모델 캐시.json');
  await mkdir(dist, { recursive: true });
  const entries = Object.values(config.levels).flatMap(level => Object.values(level));
  const rows = entries.map(entry => ({
    modelId: entry.model, effort: entry.effort, aa: { taskScores: { coding: entry.codingScore }, cost: entry.costUsd },
  }));
  rows[0].aa.taskScores.coding++;
  rows[0].aa.cost++;
  const newName = 'gpt-' + 'fixture-only';
  rows.push({ modelId: newName, effort: 'low', aa: { taskScores: { coding: 20 }, cost: 0.1 } });
  const contents = {
    'data.js': 'window.AX_DATA = ' + JSON.stringify({ models: [], verifiedAt: '2026-11-26', aaVersion: config.aaVersion }) + ';',
    'efforts.js': 'window.AX_DATA.models.push(...' + JSON.stringify(rows.slice(0, 3)) + ');',
    'catalog.js': 'if (window.AX_DATA.models.length !== 3) throw Error("순서"); window.AX_DATA.models.push(...' + JSON.stringify(rows.slice(3)) + ');',
    'metrics.js': 'if (window.AX_DATA.models.length !== 7) throw Error("순서");',
  };
  for (const [name, source] of Object.entries(contents)) await writeFile(join(dist, name), source);
  const cacheText = JSON.stringify({ fetched_at: '2026-12-27T00:00:00Z', models: [
    { slug: config.levels.high.gpt.model, visibility: 'hide', supported_reasoning_levels: [{ effort: 'high' }] },
    { slug: config.levels.mid.gpt.model, visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }] },
    { slug: config.levels.low.gpt.model, visibility: 'list', supported_reasoning_levels: [{ effort: 'high' }] },
    { slug: newName, visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }] },
  ] });
  await writeFile(cache, cacheText);
  const options = { config, now, propose: true, aiValuePath: path, codexCache: cache };
  const report = await checkModels(options);
  assert.equal(report.code, 1);
  const issues = report.issues.join('\n');
  for (const reason of ['목록에 없음', '추론 단계 사라짐', 'Codex 새 모델', 'AI_Value 새 모델', '코딩 점수 변경', '과제당 비용', '30일']) {
    assert.ok(issues.includes(reason), reason);
  }
  assert.ok(report.proposals.some(row => row.model === newName && row.codingScore === 20));
  assert.ok(report.proposals.some(row => row.provider === 'claude'));
  assert.ok(!report.proposals.some(row => row.model === config.levels.high.gpt.model));
  assert.equal(await readFile(cache, 'utf8'), cacheText);
  const noPath = await checkModels({ ...options, aiValuePath: '' });
  assert.equal(noPath.code, 2);
  assert.match(noPath.errors.join(), /local\.json/);
  const unreadable = await checkModels({ ...options, aiValuePath: join(path, '없는 자료') });
  assert.equal(unreadable.code, 2);
  assert.match(unreadable.errors[0], /AI_Value/);
  assert.equal(unreadable.proposals.length, 0);
});

test('명령줄 출력, JSON, 종료 코드 0·2·3 및 WAIT_READY 마지막 줄', async () => {
  const usage = join(folder, '가짜 한도 자료.json');
  const routePath = join(workspace, 'scripts', 'route.mjs');
  const waitPath = join(workspace, 'scripts', 'wait-ready.mjs');
  const time = Math.floor(Date.now() / 1000);
  await writeFile(usage, JSON.stringify({
    gpt: { fiveHour: stamp(90, time + 1200, time), weekly: stamp(40, time + week / 2, time) },
  }));
  const args = [routePath, '--role', 'implement', '--level', 'mid', '--usage', usage];
  const result = await exec(process.execPath, [...args, '--json']);
  assertPick(JSON.parse(result.stdout), 'wait', 'gpt');
  assert.match((await exec(process.execPath, args)).stdout, /대기/);
  await assert.rejects(exec(process.execPath, [...args, '--no-wait', '--json']), error => {
    assert.equal(error.code, 3);
    assertPick(JSON.parse(error.stdout), 'ask');
    return true;
  });
  await assert.rejects(exec(process.execPath, [routePath, '--role', 'review', '--level', 'mid']), { code: 2 });
  await assert.rejects(exec(process.execPath, [...args.slice(0, -1), join(folder, 'auth.json')]), error => {
    assert.equal(error.code, 2);
    assert.match(error.stderr, /로그인 정보 파일/);
    return true;
  });
  await assert.rejects(exec(process.execPath, [waitPath, '--provider', 'gpt', '--level', 'mid', '--until', String(time + 3600)]), error => {
    assert.equal(error.code, 2);
    assert.match(error.stdout.trim().split(/\r?\n/).at(-1), /^WAIT_READY 시작 안 함:/);
    return true;
  });
});

test('작업 기록에서 가장 최근 GPT 사용률을 읽고 오래된 값은 거부', async () => {
  const root = join(folder, '가짜 기록');
  mkdirSync(join(root, '2026'), { recursive: true });
  const at = Date.now() / 1000;
  const line = (seconds, used, id = 'codex') => JSON.stringify({ timestamp: new Date(seconds * 1000).toISOString(), payload: {
    type: 'token_count', rate_limits: { limit_id: id,
      primary: { used_percent: 30, window_minutes: 10080, resets_at: at + 90000 },
      secondary: { used_percent: used, window_minutes: 300, resets_at: at + 900 } } } });
  writeFileSync(join(root, '2026', 'a.jsonl'), [line(at - 600, 40), line(at - 300, 55), '깨진 "rate_limits" 줄'].join('\n'));
  writeFileSync(join(root, '2026', 'b.jsonl'), [line(at - 900, 20), line(at - 10, 99, '다른 한도')].join('\n'));
  const result = await readCodexSessions(root, at + 1, 3600);
  assert.equal(result.fiveHour.usedPercent, 55);
  assert.equal(result.weekly.usedPercent, 30);
  await assert.rejects(readCodexSessions(root, at + 1, 60), /최근 작업 기록/);
});

test('한쪽 사용률을 모르면 비교하지 못했다고 경고', () => {
  const usage = { gpt: { fiveHour: null, weekly: null }, claude: pair() };
  const result = route({ level: 'mid', role: 'implement', usage, now, config: loadConfig() });
  assert.equal(result.selected.provider, 'claude');
  assert.match(result.warnings.join(), /GPT 사용률을 읽지 못해/);
});

test('직접 조회가 막히면 작업 기록을 쓰되, 새로 확인할 때는 방금 값이나 초기화된 창만 인정', async () => {
  const root = join(folder, '가짜 기록 2');
  mkdirSync(root, { recursive: true });
  const at = Date.now() / 1000;
  const check = (age, resetIn, fresh) => {
    writeFileSync(join(root, 'a.jsonl'), JSON.stringify({ timestamp: new Date((at - age) * 1000).toISOString(), payload: {
      type: 'token_count', rate_limits: { limit_id: 'codex',
        primary: { used_percent: 95, window_minutes: 300, resets_at: at + resetIn },
        secondary: { used_percent: 15, window_minutes: 10080, resets_at: at + 90000 } } } }));
    return getUsage({ config, provider: 'gpt', fresh, clock: () => at + 1, codexSessions: root,
      codexQuery: async () => { throw new Error('막힘'); } });
  };
  assert.equal((await check(600, 900, false)).gpt.fiveHour.usedPercent, 95);
  assert.equal((await check(600, 900, true)).gpt.fiveHour.usedPercent, null);
  assert.equal((await check(30, 900, true)).gpt.fiveHour.usedPercent, 95);
  const reset = (await check(1500, -45, true)).gpt;
  assert.equal(reset.fiveHour.usedPercent, 0);
  assert.equal(reset.fiveHour.windowNotStarted, true);
  assert.equal(reset.weekly.usedPercent, 15);
});
