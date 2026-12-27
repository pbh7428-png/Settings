import {
  formatTime, isMain, labels, loadConfig, minute, modelDataIsOld, nowSeconds,
  parseOptions, providers, readJson, week,
} from './common.mjs';
import { getUsage, normalizeUsage } from './usage.mjs';

const epsilon = 1e-9;

export function limitsFor(provider, level, rules) {
  return {
    fiveHour: rules.fiveHourNeeded[level] + rules.fiveHourReserve[provider],
    weekly: rules.weeklyNeeded[provider],
  };
}

function classify(provider, usage, level, rules, now, noWait) {
  const { fiveHour, weekly } = usage;
  const minimum = limitsFor(provider, level, rules);
  const fiveLeft = fiveHour.usedPercent === null ? null : 100 - fiveHour.usedPercent;
  const weekLeft = weekly.usedPercent === null ? null : 100 - weekly.usedPercent;
  const timeLeft = weekLeft === null ? null : Math.min(1, (weekly.resetsAt - now) / week);
  const score = weekLeft === null ? null
    : (weekLeft - rules.weeklyReserve[provider]) / Math.max(timeLeft, rules.weeklyTimeFloor);
  const details = { fiveLeft, weekLeft, score, minimum, resetAt: fiveHour.resetsAt };
  const status = (state, reason) => ({ ...details, state, reason });
  if (fiveLeft === null || weekLeft === null) {
    const reasons = [
      fiveLeft === null && ('5시간 ' + fiveHour.reason),
      weekLeft === null && ('주간 ' + weekly.reason),
    ];
    return status('unavailable', reasons.filter(Boolean).join(' / '));
  }
  if (weekLeft < minimum.weekly) {
    return status('unavailable', '주간 잔량 ' + weekLeft + '% · 필요 ' + minimum.weekly + '%');
  }
  if (fiveLeft >= minimum.fiveHour) return status('available', '5시간·주간 잔량 충족');
  const shortage = '5시간 잔량 ' + fiveLeft + '% · 필요 ' + minimum.fiveHour + '%';
  if (noWait) return status('unavailable', shortage + ' / 기다리지 않음');
  if (fiveHour.resetsAt === null) return status('unavailable', shortage + ' / 초기화 시각 모름');
  if (fiveHour.resetsAt - now > rules.maxResetWaitMinutes * minute) {
    return status('unavailable', shortage + ' / 대기 가능 시간 초과');
  }
  return status('waiting', shortage + ' / 초기화를 기다릴 수 있음');
}

function pickImplementation(status, rules) {
  const available = providers.filter(provider => status[provider].state === 'available');
  const waiting = providers.filter(provider => status[provider].state === 'waiting');
  const difference = status.gpt.score - status.claude.score;
  if (available.length === 2) {
    if (Math.abs(difference) < rules.gptTieMargin - epsilon) {
      return { provider: 'gpt', reason: '주간 여유 점수 차이가 작아 GPT에 배정' };
    }
    return { provider: difference >= 0 ? 'gpt' : 'claude', reason: '주간 여유 점수가 더 높음' };
  }
  if (available.length === 1) {
    const [ready] = available;
    const [later] = waiting;
    if (later && status[later].score - status[ready].score + epsilon >= rules.waitScoreAdvantage) {
      return { provider: later, reason: '대기 후 쓸 쪽의 주간 여유 점수가 ' + rules.waitScoreAdvantage + '점 이상 높음' };
    }
    return { provider: ready, reason: '지금 시작할 수 있음' };
  }
  if (waiting.length > 0) {
    waiting.sort((a, b) => status[a].resetAt - status[b].resetAt);
    return { provider: waiting[0], reason: '5시간 한도가 초기화되면 시작할 수 있음' };
  }
  return {};
}

export function route({ level, role, author, usage, noWait = false, now = nowSeconds(), config = loadConfig() }) {
  const { levels, rules } = config;
  const candidates = levels[level];
  const current = normalizeUsage(usage, now);
  const status = Object.fromEntries(providers.map(provider => [
    provider, classify(provider, current[provider], level, rules, now, noWait),
  ]));
  const warnings = providers.flatMap(provider => current[provider].warnings);
  if (modelDataIsOld(config.verifiedAt, now, rules.maxModelAgeDays)) {
    warnings.push('모델 기준표 확인일이 ' + rules.maxModelAgeDays + '일을 지났습니다. check-models를 실행하세요.');
  }
  for (const provider of providers) {
    if (status[provider].score === null || status[provider].fiveLeft === null) {
      warnings.push(labels[provider] + ' 사용률을 읽지 못해 양쪽을 비교하지 못했습니다. 사용자에게 알리세요.');
    }
  }
  let pick;
  if (role === 'implement') {
    pick = pickImplementation(status, rules);
  } else {
    const reviewer = providers.find(provider => provider !== author);
    if (status[reviewer].state !== 'unavailable') {
      pick = { provider: reviewer, reason: '구현을 맡지 않은 쪽에 검토 배정' };
    } else if (status[author].state !== 'unavailable') {
      pick = { provider: author, reason: '다른 쪽에 검토를 배정할 수 없음' };
      warnings.push('구현한 쪽에 검토를 맡겨 독립성이 약합니다.');
    } else {
      pick = {};
    }
  }
  const { provider } = pick;
  const waits = provider && status[provider].state === 'waiting';
  const futureResets = Object.values(current)
    .flatMap(usage => [usage.fiveHour.resetsAt, usage.weekly.resetsAt]).filter(Number.isFinite);
  return {
    action: provider ? (waits ? 'wait' : 'start') : 'ask',
    selected: provider ? { provider, ...candidates[provider] } : null,
    startAt: waits ? status[provider].resetAt + rules.startDelaySeconds : null,
    earliestResetAt: futureResets.length ? Math.min(...futureResets) : null,
    reason: pick.reason ?? '배정할 수 있는 쪽이 없습니다. 다음 행동을 사용자에게 확인하세요.',
    candidates, status, usage: current, warnings,
  };
}

function describeWindow(window) {
  return window.usedPercent === null ? '모름' : window.usedPercent + '% 사용 (' + formatTime(window.measuredAt) + ' 측정)';
}

function textOutput(result) {
  const { selected, action, startAt, earliestResetAt, usage, status, candidates, warnings, reason } = result;
  const lines = selected
    ? [(action === 'wait' ? '대기 · ' + formatTime(startAt) + ' 시작 · ' : '시작 · ')
      + labels[selected.provider] + ' / ' + selected.model + ' / 추론 ' + selected.effort]
    : ['배정 보류 · 가장 빠른 초기화 ' + formatTime(earliestResetAt)];
  lines.push(reason);
  for (const provider of providers) {
    const { fiveHour, weekly } = usage[provider];
    const { score, reason: statusReason } = status[provider];
    lines.push(labels[provider] + ' · 5시간 ' + describeWindow(fiveHour) + ' · 주간 ' + describeWindow(weekly)
      + (score === null ? '' : ' · 여유 ' + score.toFixed(1) + '점') + ' · ' + statusReason);
  }
  if (action === 'ask') {
    lines.push('후보 · ' + providers.map(provider => {
      const candidate = candidates[provider];
      return labels[provider] + ' ' + candidate.model + ' (' + candidate.effort + ')';
    }).join(' / '));
  }
  for (const warning of warnings) lines.push('주의 · ' + warning);
  return lines.join('\n');
}

async function main(args) {
  try {
    const options = parseOptions(args, {
      '--level': true, '--role': true, '--author': true, '--usage': true, '--json': false, '--no-wait': false,
    });
    const config = loadConfig();
    const level = options['--level'];
    const role = options['--role'];
    const author = options['--author'];
    if (!Object.hasOwn(config.levels, level)) throw new Error('--level에 high, mid, low 중 하나를 넣어 주세요.');
    if (!['implement', 'review'].includes(role)) throw new Error('--role에 implement 또는 review를 넣어 주세요.');
    if ((role === 'review' || author !== undefined) && !providers.includes(author)) {
      throw new Error('--author에 구현을 맡은 쪽(gpt 또는 claude)을 넣어 주세요.');
    }
    const usage = options['--usage'] ? await readJson(options['--usage']) : await getUsage({ config });
    if (!usage || typeof usage !== 'object' || Array.isArray(usage)) throw new Error('사용률 파일은 JSON 객체여야 합니다.');
    const result = route({ level, role, author, usage, config, noWait: options['--no-wait'] });
    console.log(options['--json'] ? JSON.stringify(result, null, 2) : textOutput(result));
    return result.action === 'ask' ? 3 : 0;
  } catch (error) {
    console.error('배정 입력 오류 · ' + error.message);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
