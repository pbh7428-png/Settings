---
name: task-routing
description: "구현·검토를 다른 에이전트에 맡기거나 어느 AI에 시킬지 물을 때 쓴다. 난이도와 남은 한도로 GPT·Claude의 모델과 시작 시각을 정한다. 짧은 질문이나 지금 세션이 끝낼 작은 수정에는 쓰지 않으며 사용자가 지정한 모델을 따른다."
---

# 작업 배정

에이전트는 일을 맡아 수행하는 별도 AI다. Claude가 주로 작업을 지휘하므로 그 몫을 남긴다. 사용자의 결정 등급과 승인 규칙이 우선한다.

1. 구조 설계, 원인이 불분명한 버그, 되돌리기 어려운 변경은 `high`. 요구가 분명한 일반 기능은 `mid`. 정답이 분명한 단순 수정은 `low`. 애매하면 한 단계 높인다.
2. 스킬 폴더에서 `node scripts/route.mjs --level mid --role implement --json`을 실행한다. 검토에는 `--role review --author gpt`처럼 구현을 맡은 쪽을 넣는다. 급하면 `--no-wait`를 붙인다. 사람에게 배정·이유를 한 줄로 알린다. Codex에서는 `~/.codex/rules/task-routing.rules`에 적힌 절대 경로를 그대로 써서 `route.mjs`와 `wait-ready.mjs`를 단독 명령으로 실행한다. `$HOME`이나 상대 경로를 쓰면 허용 규칙과 맞지 않아 직접 조회가 막히고 작업 기록의 값을 쓰게 된다.
3. `start`면 맡기고, `wait`면 지정 시각에 시작하며, `ask`면 알려진 가장 빠른 초기화와 후보를 보여 주고 묻는다. 지시서에 목표, 고칠 범위, 완료 기준, 하지 말 것, 보고 형식을 적는다. 지휘자가 결과를 직접 확인한 뒤 검토도 같은 방식으로 배정한다.

## 실행

- GPT는 `codex exec`에 선택한 모델, 추론 단계, 작업 폴더, 결과 파일과 지시서를 준다. 검토는 `-s read-only`, 구현은 `-s workspace-write`를 쓴다. git 저장소가 아니면 `--skip-git-repo-check`를 붙인다. Claude는 Agent 도구에 `agentModel`(모델 별칭)과 `effort`(추론 단계)를 준다. Codex에서 지휘할 때는 `claude -p --model 별칭 --effort 단계`에 지시서를 넣고, 권한 때문에 막히면 우회하지 말고 사용자에게 묻는다.
- `wait`면 “몇 시에 누구에게 무엇을 시작한다”를 알리고 따로 묻지 않는다. 같은 공급자의 대기는 세션에서 한 번에 하나만 건다. 다른 세션의 대기 여부는 알 수 없다. PC가 절전에 들어가거나 세션을 닫으면 시작되지 않는다고 알린다.
- GPT는 `wait-ready && codex exec`를 한 백그라운드 명령으로 건다. 즉시 시작할 때는 `codex exec`만 실행한다. Claude는 `wait-ready`를 백그라운드로 걸고 준비 완료 알림 뒤 Agent를 시작한다. 기다리거나 작업하는 동안 반복 확인하지 않는다.
- 완료 알림에서 종료 코드, 대기했다면 `WAIT_READY` 마지막 줄, 이번에 새로 생긴 결과 파일을 확인한다. 미시작·실패 시 이유와 다음 행동을 먼저 알린다. 대기 실패면 `route`를 한 번만 다시 돌리고 또 `wait`면 사용자에게 묻는다.

`codex exec` 명령은 Bash 도구(Git Bash)로 백그라운드에서 실행한다. PowerShell 5.1은 `&&`와 `<`를 지원하지 않는다. `/`를 쓴 절대 경로를 큰따옴표로 감싼다. 아래는 GPT 대기 예시다. 작업 폴더에서 `지시서.md`를 준비하고 `배정.json`에 `route --json` 결과를 저장한 뒤, 그 결과가 GPT `wait`일 때 실행한다.

```bash
skill="$HOME/.claude/skills/task-routing"   # Codex는 $HOME/.codex/skills/task-routing
work="$(pwd -W)"
cd "$work" &&
model=$(node -p 'require("./배정.json").selected.model') &&
effort=$(node -p 'require("./배정.json").selected.effort') &&
until=$(node -p 'require("./배정.json").startAt') &&
node "$skill/scripts/wait-ready.mjs" --provider gpt --level mid --until "$until" &&
codex exec -m "$model" -c "model_reasoning_effort=\"$effort\"" -s workspace-write -C "$work" -o "$work/결과-$(date +%s).md" - < "$work/지시서.md"
```

GPT가 읽은 파일 내용은 OpenAI로 전송된다. 요금제마다 한도 크기가 달라 같은 %로 할 수 있는 일의 양이 다르다. 표의 비용은 API(직접 모델 호출) 기준이며 구독 한도 소모와 다르다.

모델 실행 실패, 새 모델 소식, 기준표 확인일 30일 초과 경고가 있을 때 `check-models.mjs`를 실행한다. 모델 비교 자료(`AI_Value`) 폴더는 `local.json`의 `aiValuePath`에 적는다. 그 자료를 먼저 갱신하고 `node scripts/check-models.mjs --propose` 표로 추천안을 만든다. 사용자가 승인한 뒤 `models.json`을 고친다. Codex 목록에는 쓸 수 있는 모델이 잠시 빠지기도 하므로, `목록에 없음`만으로 모델을 빼지 말고 짧은 실행으로 확인한다.
