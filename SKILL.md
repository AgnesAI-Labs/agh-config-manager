# 配置管理

本插件提供九个工具，覆盖「备份 → 预览 → 落地」的配置运维流程。所有写操作都要求先拿到预览返回的 `planId`，计划指纹变化时拒绝执行且零写入。

## 分区

`settings`、`providers`、`plugins`、`mcp`、`presets`、`workspaces`、`instructions`（`AGENTS.md`）、`skills`（目录）。
分区文件都相对 AGH 配置目录（`AGH_CONFIG_HOME` 或 `AGH_HOME`，缺省 `~/.agh`）解析。

## 工具选择

| 目标 | 工具顺序 |
| --- | --- |
| 备份当前配置 | `config_backup` → 得到归档与快照 |
| 恢复某个恢复点 | `config_list_snapshots` → `config_restore`（预览）→ `config_restore`（带 planId + confirm） |
| 从归档导入 | `config_import_plan` → `config_import_apply`（带 planId + confirm） |
| 推送到同步目录 | `config_sync_push` |
| 查看远端差异 | `config_sync_pull`（零写入；可传 `snapshotId` 比较指定远端快照，缺省比较最新 bundle） |
| 落地同步 | `config_sync_preview` → `config_sync_apply`（带 planId，冲突分区用 resolutions 裁决） |

## 硬约束

1. **密钥值一律剔除**：归档里形如 `apiKey` / `token` / `password` / `secret` / `Authorization` 头 / `Bearer` 凭据的值都会被替换为 `***REDACTED***`，结果只报告命中位置，不回显值；没有保留明文的开关。需要保密时给 `config_backup` 传 `password`，归档会以 AES-256-GCM + scrypt 加密为 `.json.gz.enc`。
2. **planId 是计划门**：预览与执行必须是同一份计划。归档摘要、本地状态或同步目录在预览后变化，执行会拒绝。
3. **执行前自动快照**：恢复、导入、同步落地都会先写一份 `pre-*` 快照，误操作可以按 `config_list_snapshots` 找回。
4. **路径围栏**：归档只接受 `config-manager/exports` 内的路径；配置写入只落在 AGH 配置目录内；`config_restore` 会删除快照之后新增的文件，使状态真正回到快照。
5. **同步不传密钥**：推送与合并一律走脱敏后的内容，同步目录不是密钥保管箱。同步目录可指向 AGH 配置目录之外（例如已挂载的远端目录），写入范围就是你显式给出的那个目录。
6. **导入策略**：`config_import_plan` 支持 `strategy: merge | skipExisting | replace`；`config_import_apply` 默认 `rollbackOnError: true`，写入失败会回滚到导入前状态。

## 常见失败

- `归档必须位于 .../config-manager/exports 之内`：把归档复制到该目录，或先用 `config_backup` 生成。
- `计划不存在或已过期`：进程内计划表只保留最近 64 份，重跑对应预览即可。
- `当前配置在预览后已变化`：说明预览与执行之间有别的写入，重新预览再执行。
- `同步目录尚未初始化`：先运行 `config_sync_push` 建立远端基线。
