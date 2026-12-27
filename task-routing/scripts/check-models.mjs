import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import {
  configUrl, isMain, labels, loadConfig, modelDataIsOld, nowSeconds, parseOptions, providers, readJson,
} from './common.mjs';

async function readCodex(path) {
  const data = await readJson(path);
  if (!Array.isArray(data?.models) || !Number.isFinite(Date.parse(data.fetched_at))) {
    throw new Error('Codex 목록 또는 가져온 시각을 읽을 수 없음');
  }
  return {
    fetchedAt: data.fetched_at,
    clientVersion: data.client_version ?? null,
    models: new Map(data.models.filter(model => model?.visibility === 'list' && typeof model.slug === 'string')
      .map(model => [
        model.slug,
        new Set(Array.isArray(model.supported_reasoning_levels)
          ? model.supported_reasoning_levels.map(level => level?.effort) : []),
      ])),
  };
}

async function readAiValue(path) {
  if (!path) throw new Error('local.json에 자료 폴더 경로(aiValuePath)가 없음');
  // 사용자 AI_Value의 네 파일만 읽는다. vm은 신뢰할 수 없는 코드를 실행하는 격리 장치가 아니다.
  const context = createContext({ window: {} }, { codeGeneration: { strings: false, wasm: false } });
  for (const name of ['data.js', 'efforts.js', 'catalog.js', 'metrics.js']) {
    const source = await readFile(join(path, 'dist', name), 'utf8');
    runInContext(source, context, { filename: name, timeout: 1000 });
  }
  const data = context.window.AX_DATA;
  if (!Array.isArray(data?.models) || !Number.isFinite(Date.parse(data.verifiedAt)) || typeof data.aaVersion !== 'string') {
    throw new Error('AI_Value 목록, 확인일 또는 AA 버전을 읽을 수 없음');
  }
  const models = [];
  for (const row of data.models) {
    if (typeof row?.modelId !== 'string' || typeof row.effort !== 'string') continue;
    const provider = providers.find(name => row.modelId.startsWith(name + '-'));
    if (provider) {
      models.push({
        provider, model: row.modelId, effort: row.effort,
        codingScore: Number.isFinite(row.aa?.taskScores?.coding) ? row.aa.taskScores.coding : null,
        costUsd: Number.isFinite(row.aa?.cost) ? row.aa.cost : null,
      });
    }
  }
  return { verifiedAt: data.verifiedAt, aaVersion: data.aaVersion, models };
}

async function reportRead(read, label) {
  try {
    return { data: await read(), error: null };
  } catch (error) {
    return { data: null, error: label + '을(를) 읽을 수 없음 · ' + error.message };
  }
}

export async function checkModels({
  config = loadConfig(), now = nowSeconds(), propose = false,
  codexCache = join(homedir(), '.codex', 'models_cache.json'),
  aiValuePath = config.aiValuePath && resolve(dirname(fileURLToPath(configUrl)), config.aiValuePath),
} = {}) {
  const [codexRead, aiValueRead] = await Promise.all([
    reportRead(() => readCodex(codexCache), 'Codex 목록'),
    reportRead(() => readAiValue(aiValuePath), 'AI_Value 자료'),
  ]);
  const issues = [];
  const errors = [codexRead.error, aiValueRead.error].filter(Boolean);
  const codex = codexRead.data;
  const aiValue = aiValueRead.data;
  if (codex) {
    for (const slug of codex.models.keys()) {
      if (!config.knownModels.codex.includes(slug)) issues.push('Codex 새 모델 · ' + slug);
    }
  }
  if (aiValue) {
    const names = new Set(aiValue.models.map(row => row.model));
    for (const name of names) {
      if (!config.knownModels.aiValue.includes(name)) issues.push('AI_Value 새 모델 · ' + name);
    }
    if (aiValue.aaVersion !== config.aaVersion) {
      issues.push('AA 버전 변경 · 기준표 ' + config.aaVersion + ' / AI_Value ' + aiValue.aaVersion);
    }
  }
  for (const [label, date] of [['기준표', config.verifiedAt], ['AI_Value', aiValue?.verifiedAt]]) {
    if (modelDataIsOld(date, now, config.rules.maxModelAgeDays)) {
      issues.push(label + ' 확인일이 ' + config.rules.maxModelAgeDays + '일을 지남 · ' + date);
    }
  }
  const examined = new Set();
  for (const level of Object.values(config.levels)) {
    for (const provider of providers) {
      const entry = level[provider];
      const name = entry.model + ' (' + entry.effort + ')';
      if (examined.has(name)) continue;
      examined.add(name);
      if (codex && provider === 'gpt') {
        const efforts = codex.models.get(entry.model);
        if (!efforts) issues.push('Codex 목록에 없음(실행해 봐야 확정) · ' + entry.model);
        else if (!efforts.has(entry.effort)) issues.push('Codex 추론 단계 사라짐 · ' + name);
      }
      if (aiValue) {
        const row = aiValue.models.find(row => row.model === entry.model && row.effort === entry.effort);
        if (!row) {
          issues.push('AI_Value 조합 사라짐 · ' + name);
        } else {
          for (const [key, label] of [['codingScore', '코딩 점수'], ['costUsd', '과제당 비용(USD)']]) {
            if (row[key] !== entry[key]) {
              issues.push(name + ' ' + label + ' 변경 · 기준표 ' + entry[key] + ' / AI_Value ' + (row[key] ?? '모름'));
            }
          }
        }
      }
    }
  }
  const proposals = propose && aiValue
    ? aiValue.models.filter(row => row.provider === 'claude' || codex?.models.get(row.model)?.has(row.effort))
    : [];
  return {
    code: errors.length ? 2 : issues.length ? 1 : 0,
    sources: {
      codexFetchedAt: codex?.fetchedAt ?? null,
      codexClientVersion: codex?.clientVersion ?? null,
      aiValueVerifiedAt: aiValue?.verifiedAt ?? null,
      aiValueAaVersion: aiValue?.aaVersion ?? null,
    },
    issues, errors, proposals,
  };
}

function textOutput(result, propose) {
  const { sources, issues, errors, proposals } = result;
  const lines = [
    'Codex 목록을 가져온 시각 · ' + (sources.codexFetchedAt ?? '모름') + ' / Codex ' + (sources.codexClientVersion ?? '버전 모름'),
    'AI_Value 확인일 · ' + (sources.aiValueVerifiedAt ?? '모름') + ' / AA ' + (sources.aiValueAaVersion ?? '모름'),
    ...errors, ...issues,
  ];
  if (!issues.length && !errors.length) lines.push('확인할 변경 사항이 없습니다.');
  if (propose && proposals.length) {
    lines.push('', '| 공급자 | 모델 | 추론 | 코딩 점수 | 과제당 USD |', '| --- | --- | --- | ---: | ---: |');
    for (const row of proposals) {
      lines.push('| ' + [labels[row.provider], row.model, row.effort, row.codingScore ?? '모름', row.costUsd ?? '모름'].join(' | ') + ' |');
    }
    lines.push('Claude 조합은 AI_Value 기준이며 계정에서 실행할 수 있는지는 따로 확인합니다.');
    lines.push('이 표로 AI가 추천안을 만들고, 기준표 변경은 사용자가 승인합니다.');
  }
  return lines.join('\n');
}

async function main(args) {
  try {
    const options = parseOptions(args, { '--json': false, '--propose': false });
    const result = await checkModels({ propose: options['--propose'] });
    console.log(options['--json'] ? JSON.stringify(result, null, 2) : textOutput(result, options['--propose']));
    return result.code;
  } catch (error) {
    console.error('모델 자료 확인 실패 · ' + error.message);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
