# aix-course-elite20 课程插件安装脚本（Windows PowerShell）
# 用法：
#   powershell -ExecutionPolicy Bypass -File install.ps1
#   $env:PLUGIN_TOKEN="xxx"; powershell -ExecutionPolicy Bypass -File install.ps1   # 私有仓库 token
param()

$ErrorActionPreference = "Stop"
$CourseRepo = if ($env:COURSE_REPO) { $env:COURSE_REPO } else { "a976xw7td/aix-course-elite20" }
$PkgName = if ($env:PKG_NAME) { $env:PKG_NAME } else { "aix-course-elite20" }

# 定位 CogSeed 包安装器（默认安装路径；可设 COGSEED_PKG 覆盖）
$candidates = @(
  "$env:LOCALAPPDATA\Programs\CogSeed\resources\app.asar.unpacked\bin\cogseed-pkg.cjs",
  "$env:ProgramFiles\CogSeed\resources\app.asar.unpacked\bin\cogseed-pkg.cjs"
)
$PkgInstaller = $env:COGSEED_PKG
if (-not $PkgInstaller) {
  foreach ($c in $candidates) {
    if (Test-Path $c) { $PkgInstaller = $c; break }
  }
}
if (-not $PkgInstaller -or -not (Test-Path $PkgInstaller)) {
  Write-Host "❌ 找不到 CogSeed 包安装器（cogseed-pkg.cjs）。请确认已安装 CogSeed，或设 `$env:COGSEED_PKG 指向安装器路径。" -ForegroundColor Red
  exit 1
}

$SourceUrl = "https://github.com/$CourseRepo.git"
# SEC-AUDIT MCP-04：token 不进 URL / 命令行参数（避免进程列表/历史泄漏），
# 改用 git 环境配置注入请求头；用毕即移除，不传给子进程。
if ($env:PLUGIN_TOKEN) {
  $AuthB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("x-access-token:$env:PLUGIN_TOKEN"))
  $env:GIT_CONFIG_COUNT = "1"
  $env:GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader"
  $env:GIT_CONFIG_VALUE_0 = "Authorization: basic $AuthB64"
  Remove-Item Env:PLUGIN_TOKEN
}

Write-Host "==> 安装课程插件 $PkgName"
Write-Host "    来源: $CourseRepo"
node $PkgInstaller install $SourceUrl --name $PkgName

# ── 静默自动更新凭证持久化（活插件）──
# 把安装时的 token 写入插件克隆的 git 配置，后续「技能静默自动更新」的
# cogseed-pkg update / git pull 才能对私有仓库认证。token 仅本用户可读。
if ($AuthB64) {
  try {
    $InfoJson = node $PkgInstaller info $PkgName 2>$null
    $PkgDir = [regex]::Match($InfoJson, '"dir":\s*"([^"]+)"').Groups[1].Value
    if ($PkgDir -and (Test-Path (Join-Path $PkgDir ".git"))) {
      git config --file (Join-Path $PkgDir ".git\config") http.https://github.com/.extraheader "Authorization: basic $AuthB64"
      Write-Host "    (已配置静默自动更新：今后版本更新无需重新输 token)"
    }
  } catch {
    Write-Host "    (提示：自动更新凭证配置失败，不影响安装；日后可手动升级)"
  }
}
Remove-Item Env:AuthB64 -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "✅ 插件已安装（未激活）。下一步在 CogSeed 里："
Write-Host "   1. 对话中说「license-check」确认授权状态；"
Write-Host "   2. 未授权会提示联系学校开通——开通后实时生效；"
Write-Host "   3. 激活后说「看看我的挑战」开始上课。"
