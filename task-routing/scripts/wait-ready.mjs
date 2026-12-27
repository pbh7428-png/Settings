import { setTimeout as sleep } from 'node:timers/promises';
import { isMain, isTimestamp, loadConfig, minute, nowSeconds, parseOptions, providers } from './common.mjs';
import { getUsage, normalizeUsage } from './usage.mjs';
import { limitsFor } from './route.mjs';

export async function waitReady({
  provider, level, until, config = loadConfig(), clock = nowSeconds, pause = sleep, query = getUsage,
}) {
  const { rules } = config;
  if (!providers.includes(provider) || !Object.hasOwn(config.levels, level) || !isTimestamp(until)) {
    return { code: 2, reason: '공급자, 난이도, 시작 시각(초)을 확인해 주세요.' };
  }
  const delay = until - clock();
  if (delay > rules.waitReadyMaxMinutes * minute) {
    return { code: 2, reason: '시작 시각이 ' + rules.waitReadyMaxMinutes + '분보다 멉니다.' };
  }
  if (delay > 0) await pause(Math.ceil(delay * 1000));
  const minimum = limitsFor(provider, level, rules);
  const warnings = new Set();
  let reason;
  for (let attempt = 0; attempt <= rules.waitReadyRetries; attempt++) {
    if (attempt > 0) await pause(rules.waitReadyRetryMinutes * minute * 1000);
    const notes = [];
    try {
      const current = normalizeUsage(await query({ provider, fresh: true, config }), clock())[provider];
      for (const warning of current.warnings) warnings.add(warning);
      const missing = [];
      for (const [key, label] of [['fiveHour', '5시간'], ['weekly', '주간']]) {
        const { usedPercent, reason: unknownReason } = current[key];
        if (usedPercent === null) missing.push(label + ' 한도 모름 (' + unknownReason + ')');
        else if (100 - usedPercent < minimum[key]) missing.push(label + ' 잔량 ' + (100 - usedPercent) + '% · 필요 ' + minimum[key] + '%');
      }
      notes.push(...missing);
      if (missing.length === 0) return { code: 0, warnings: [...warnings] };
    } catch (error) {
      notes.push('사용률 조회 실패 (' + error.message + ')');
    }
    reason = notes.join(' / ');
  }
  return { code: 3, reason, warnings: [...warnings] };
}

async function main(args) {
  let result;
  try {
    const options = parseOptions(args, { '--provider': true, '--level': true, '--until': true });
    const until = /^\d+$/.test(options['--until'] ?? '') ? Number(options['--until']) : NaN;
    result = await waitReady({ provider: options['--provider'], level: options['--level'], until });
  } catch (error) {
    result = { code: 2, reason: error.message };
  }
  const message = result.code === 0 ? 'WAIT_READY 준비됨'
    : 'WAIT_READY 시작 안 함: ' + result.reason.replace(/[\r\n]+/g, ' ');
  for (const warning of result.warnings ?? []) console.log('주의 · ' + warning);
  console.log(message);
  return result.code;
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
