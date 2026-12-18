#!/usr/bin/env bash
# aix-course-elite20 课程插件安装脚本（macOS / Linux）
# 用法：
#   bash install.sh                    # 公开仓库（当前为私有，需 PLUGIN_TOKEN）
#   PLUGIN_TOKEN=xxx bash install.sh   # 私有仓库：凭授权发放的 token 安装
# 说明：插件安装不授权；装完后在 CogSeed 里激活（class-profile + 席位开通）。
set -euo pipefail

COURSE_REPO="${COURSE_REPO:-a976xw7td/aix-course-elite20}"
PKG_NAME="${PKG_NAME:-aix-course-elite20}"

# 定位 CogSeed 包安装器（正式版安装路径；开发版可设 COGSEED_PKG 覆盖）
if [ -z "${COGSEED_PKG:-}" ]; then
  for candidate in \
    "/Applications/CogSeed.app/Contents/Resources/app.asar.unpacked/bin/cogseed-pkg.cjs" \
    "/Applications/CogSeed Dev.app/Contents/Resources/app.asar.unpacked/bin/cogseed-pkg.cjs"; do
    if [ -f "$candidate" ]; then COGSEED_PKG="$candidate"; break; fi
  done
fi
if [ -z "${COGSEED_PKG:-}" ] || [ ! -f "$COGSEED_PKG" ]; then
  echo "❌ 找不到 CogSeed 包安装器（cogseed-pkg.cjs）。请确认已安装 CogSeed，或设 COGSEED_PKG 指向安装器路径。"
  exit 1
fi

SOURCE_URL="https://github.com/${COURSE_REPO}.git"
# SEC-AUDIT MCP-04：token 不进 URL / 命令行参数（避免 shell 历史与进程列表泄漏），
# 改用 git 环境配置注入请求头；用毕即从本进程环境移除，不传给子进程。
# 建议用法：read -s PLUGIN_TOKEN 后 export，避免 token 进 shell 历史。
if [ -n "${PLUGIN_TOKEN:-}" ]; then
  AUTH_B64=$(printf "x-access-token:%s" "$PLUGIN_TOKEN" | base64 | tr -d '\n')
  export GIT_CONFIG_COUNT=1
  export GIT_CONFIG_KEY_0="http.https://github.com/.extraheader"
  export GIT_CONFIG_VALUE_0="Authorization: basic ${AUTH_B64}"
  unset PLUGIN_TOKEN
fi

echo "==> 安装课程插件 ${PKG_NAME}"
echo "    来源: ${COURSE_REPO}"
node "$COGSEED_PKG" install "$SOURCE_URL" --name "$PKG_NAME"

# ── 静默自动更新凭证持久化（活插件）──
# 安装进程的 token 只活在本次进程；把同一把 token 写入插件克隆的 git 配置，
# 后续「技能静默自动更新」的 cogseed-pkg update / git pull 才能对私有仓库认证。
# token 仅本用户可读（插件目录权限 0700），与安装时等同权限。
if [ -n "${AUTH_B64:-}" ]; then
  INFO_JSON=$(node "$COGSEED_PKG" info "$PKG_NAME" 2>/dev/null || true)
  PKG_DIR=$(printf '%s' "$INFO_JSON" | sed -n 's/.*"dir": *"\([^"]*\)".*/\1/p')
  if [ -n "$PKG_DIR" ] && [ -d "$PKG_DIR/.git" ]; then
    git config --file "$PKG_DIR/.git/config" http.https://github.com/.extraheader "Authorization: basic ${AUTH_B64}"
    chmod 700 "$PKG_DIR/.git" 2>/dev/null || true
    echo "    (已配置静默自动更新：今后版本更新无需重新输 token)"
  fi
fi
unset AUTH_B64

echo ""
echo "✅ 插件已安装（未激活）。下一步在 CogSeed 里："
echo "   1. 对话中说「license-check」确认授权状态；"
echo "   2. 未授权会提示联系学校开通——开通后在平台管理端加席位，实时生效；"
echo "   3. 激活后说「看看我的挑战」开始上课。"
