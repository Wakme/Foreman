#!/usr/bin/env bash
set -euo pipefail

article="长链任务里，别让 Agent 记状态.md"
expected="# 长链任务里，别让 Agent 记状态"

if [[ ! -f "$article" ]]; then
  echo "missing article: $article" >&2
  exit 1
fi

if ! grep -qxF "$expected" "$article"; then
  echo "article title does not match: $expected" >&2
  exit 1
fi

echo "article title verified"
