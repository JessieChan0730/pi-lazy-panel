# 发版流程

发一个版本会同时产出三样东西：npm 包、GitHub Release、以及包里的 `CHANGELOG.md`（pi 1.5+ 在插件更新后的首次启动，把比上次新的版本段显示在 "Extension Updates" 下面）。

更新说明只写一次，写在 **GitHub Release** 里。`CHANGELOG.md` 不进 git（已在 `.gitignore`），发版时由 `scripts/build-changelog.mjs` 用全部 Release 的正文现场生成，只随 npm 包发出去。

## 时序（不能反）

**先写说明，再推 tag。** npm 包一旦发出去就改不了：推 tag 的那一刻，这一版的说明必须已经写好。

```
1. 发版 PR 合进 main        package.json 的 version 改成 X.Y.Z
2. 写草稿 Release           tag 填 vX.Y.Z，写好 What's Changed，Save draft
3. 在 main 上推 tag          git tag vX.Y.Z && git push origin vX.Y.Z
4. （自动）release.yml       生成 CHANGELOG.md → npm publish → 草稿转正式
```

### 1. 合并发版 PR

改动照常经 PR 合进 `main`。发版的那个 PR 把 `package.json`（和 `package-lock.json`）的 `version` 改成 `X.Y.Z`。不需要改任何 changelog 文件。

### 2. 写草稿 Release

GitHub 网页：Releases → Draft a new release → tag 一栏**手输** `vX.Y.Z`（选 "Create new tag on publish"）→ 标题 `pi-lazy-panel vX.Y.Z` → 写正文 → **Save draft**。

或者命令行：

```
gh release create vX.Y.Z --draft --title "pi-lazy-panel vX.Y.Z" --notes-file notes.md
```

草稿不会创建 tag，也不会触发任何 workflow，可以反复改到满意。

- 不要点 **Publish release**：那会让 GitHub 立刻在 `main` 的最新提交上建 tag 并触发发包，绕过本地 pre-push 对 tag 的检查。
- 正文照以前的写法即可（`## What's Changed` + `### Features` …，中英两段用 `---` 隔开）。pi 不按语言挑内容，中英文会一起显示。
- 想要 GitHub 的自动列表，可以点 "Generate release notes" 作为起点再改。

### 3. 推 tag

```
git checkout main && git pull
git tag vX.Y.Z
git push origin vX.Y.Z
```

release tag 只能打在 `main` 上，`scripts/pre-push.mjs` 会拦住指向非 main 提交的 tag。

### 4. `release.yml` 自动完成

1. 校验 tag 和 `package.json` 的 version 一致。
2. `node scripts/build-changelog.mjs vX.Y.Z`：读全部 Release（含这一版的草稿）生成 `CHANGELOG.md`。**这一版没有 Release、或正文为空，在这里失败，不会发包。**
3. 确认 `CHANGELOG.md` 在 npm 包的文件列表里。
4. lint / typecheck / i18n / test。
5. `npm publish`。
6. `gh release edit vX.Y.Z --draft=false`：草稿转成正式 Release。

## 出了岔子怎么办

- **忘了写草稿就推了 tag**：workflow 停在第 2 步，npm 上什么都没发。补好草稿 Release 后，到 Actions 里 **Re-run** 这次失败的 workflow 即可，不用删 tag 重打。
- **发完才发现说明有错**：直接改 GitHub Release，网页上立刻更新；但已经发出去的 npm 包里那一版的说明不会变，要等下一次发版（每次发版都会用当时的 Release 正文重新生成全部历史版本的段落）。
- **npm 发成功了，转正式那一步失败**：手动执行 `gh release edit vX.Y.Z --draft=false`，或在网页上点 Publish。不要 Re-run 整个 workflow，同一个版本号 `npm publish` 会被拒绝。

## 生成规则

`scripts/release-notes.mjs`（纯函数，测试在 `test/scripts/release-notes.test.ts`）：

- 每个版本一段，标题固定是 `## [x.y.z] - 日期`（pi 靠它和 `package.json` 的 version 比较），最新的在最上面。
- 正文里的标题全部降一级（`#` / `##` → `###`，`###` → `####` …，代码块里的不动）。pi 的解析器见到 `## ` 开头的行就切段、标题里没有版本号的段整段丢掉，所以正文里不能留 `##`。
- 只收：tag 是 `vX.Y.Z`、已正式发布、正文不为空、版本不高于本次 tag 的 Release；本次 tag 自己的那条可以是草稿。其他草稿、预发布不收。

本地预览某个 tag 会生成什么（要看草稿得带有仓库写权限的 token）：

```
GH_TOKEN=$(gh auth token) node scripts/build-changelog.mjs vX.Y.Z
```

生成的 `CHANGELOG.md` 在仓库根，已被 git 忽略；看完删掉即可。

## 限制

- 用 `pi install git:github.com/JessieChan0730/pi-lazy-panel` 装的用户看不到更新说明：仓库里没有 `CHANGELOG.md`。npm 安装（`pi install npm:pi-lazy-panel`）不受影响。
- pi 的 `/changelog` 命令只显示 pi 自己的 changelog，不显示插件的；插件的更新说明在 pi 里只在更新后的首次启动出现一次，之后可以在面板里按 `@` 切到 `pi-lazy-panel` 标签（npm 安装版）或去 GitHub Releases 查看。
