# 修改日志规则

本项目要求每次提交代码前先更新 `CHANGELOG.md`。

## 必须记录的内容

- 任何代码、配置、部署脚本、依赖、文档或行为变更，都必须在 `CHANGELOG.md` 的 `## Unreleased` 下增加一条记录。
- 日志应说明“改了什么”和“为什么改”，避免只写 `fix`、`update` 这类无法追溯的描述。
- 一次提交包含多个独立变更时，按独立事项拆成多条 bullet。

## 提交前检查

仓库使用项目内 Git hook：

```sh
pnpm run setup:git-hooks
```

启用后，只要暂存区包含 `CHANGELOG.md` 以外的文件，`pre-commit` 会要求本次提交同时暂存 `CHANGELOG.md`，并且 staged diff 中至少新增一条 bullet。

也可以手动运行：

```sh
pnpm run verify:changelog
```

## 推荐格式

```md
## Unreleased

- Fix login 502 by changing Temporal search attributes from Text to Keyword.
- Add backend healthcheck to ensure Nginx only proxies to a live API server.
```
