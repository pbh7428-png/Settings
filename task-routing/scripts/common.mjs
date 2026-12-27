import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

export const configUrl = new URL('../models.json', import.meta.url);
const localUrl = new URL('../local.json', import.meta.url);
export const providers = ['gpt', 'claude'];
export const labels = { gpt: 'GPT', claude: 'Claude' };
export const minute = 60;
export const day = 24 * 60 * minute;
export const week = 7 * day;
export const nowSeconds = () => Date.now() / 1000;

function parseJson(text) {
  return JSON.parse(text.replace(/^\uFEFF/, ''));
}

export function loadConfig() {
  const config = parseJson(readFileSync(configUrl, 'utf8'));
  // local.json에는 이 PC에만 맞는 값(자료 폴더 경로)을 둔다. 없어도 된다.
  if (existsSync(localUrl)) config.aiValuePath = parseJson(readFileSync(localUrl, 'utf8')).aiValuePath ?? '';
  return config;
}

export async function readJson(path, signal) {
  const loginFile = name => /^\.?(?:auth|credentials|tokens?|secrets?)(?:[.-]|$)/i.test(basename(name));
  if (loginFile(path)) throw new Error('로그인 정보 파일은 읽을 수 없습니다.');
  const target = await realpath(path);
  if (loginFile(target)) throw new Error('로그인 정보 파일은 읽을 수 없습니다.');
  return parseJson(await readFile(target, { encoding: 'utf8', signal }));
}

export function isMain(url) {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(url);
  } catch {
    return false;
  }
}

export function parseOptions(args, specification) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const name = args[i];
    if (!Object.hasOwn(specification, name) || Object.hasOwn(options, name)) {
      throw new Error(`알 수 없거나 중복된 옵션 ${name}`);
    }
    const needsValue = specification[name];
    const value = needsValue ? args[++i] : true;
    if (needsValue && (!value || value.startsWith('--'))) {
      throw new Error(`${name} 뒤에 값을 넣어 주세요.`);
    }
    options[name] = value;
  }
  return options;
}

export const isTimestamp = value => Number.isFinite(value) && value > 0 && value <= 8.64e12;
export const isPercent = value => Number.isFinite(value) && value >= 0 && value <= 100;

export function modelDataIsOld(date, now, maxDays) {
  const time = Date.parse(date);
  return Number.isFinite(time) && now - time / 1000 > maxDays * day;
}

const localTime = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'short', timeStyle: 'short' });
export function formatTime(timestamp) {
  return isTimestamp(timestamp) ? localTime.format(timestamp * 1000) : '모름';
}
