# 配置管家

AGH 配置的一键备份、恢复、导入与同步插件：`settings`、`providers`、`plugins`、`mcp`、`presets`、`workspaces`、`instructions` 与 `skills` 八个分区，一条 `planId` 计划门贯穿所有写操作。

## 安装

```sh
agh plugins add ./agh-config-manager-0.18.0.tgz --yes
```

安装后在 `agh` 会话里即可使用九个工具；技能 `config-management` 会说明工具选择顺序。

## 九个工具

| 工具 | 写入 | 说明 |
| --- | --- | --- |
| `config_backup` | 是 | 全量备份为 `.json.gz` 归档并落一份快照，默认剔除密钥值 |
| `config_list_snapshots` | 否 | 列出恢复点 |
| `config_restore` | 是（破坏性） | 不带 planId 是预览；带 planId + confirm 才恢复 |
| `config_import_plan` | 否 | 分析归档、生成 create/overwrite/unchanged 计划 |
| `config_import_apply` | 是（破坏性） | 按计划落地导入 |
| `config_sync_push` | 是 | 推送脱敏配置到同步通道（local / git / webdav / s3 / gist），写最新 bundle 与快照副本并更新基线 |
| `config_sync_pull` | 否 | 逐分区差异预览，可用 `snapshotId` 比较指定远端快照 |
| `config_sync_preview` | 否 | 三方合并预览（take-local / take-remote / conflict） |
| `config_sync_apply` | 是（破坏性） | 按裁决落地，冲突分区需在 resolutions 里指定 |

## 文件布局

所有产物位于 AGH 配置目录下的 `config-manager/`：

```text
config-manager/
  exports/      备份与导入归档（.json.gz）
  snapshots/    恢复点：manifest.json + bundle.json.gz
  sync/         同步基线与默认同步目录 remote/
```

## 安全

- 导出的归档把 `apiKey`、`token`、`password`、`secret` 等字段值、`Authorization`/`Cookie` 头与 `Bearer` 凭据替换为 `***REDACTED***` 并报告命中位置；不提供保留明文的开关。需要保密时给 `config_backup` 传 `password`，归档以 scrypt + AES-256-GCM 加密为 `.json.gz.enc`。
- 归档导入只接受 `config-manager/exports` 内的路径，写入只落在 AGH 配置目录内；`config_restore` 会删除快照之后新增的多余文件，使状态真正回到快照。
- 恢复、导入、同步落地都会先写 `pre-*` 快照，可回退；导入失败默认回滚到导入前状态。

## 与上游的差异

上游的 Web 设置面板、宿主凭据槽位与定时自动备份依赖宿主客户端与宿主服务，社区插件面无法表达；Agent 工具侧的九个能力完整保留：

- 同步通道在本插件内用 Node 内置能力实现：`local`（本地或已挂载目录）、`git`（系统 `git` 命令）、`webdav`、`s3`（SigV4 现场签名）与 `gist`；任何通道不可达都返回可读错误文本。远端只存脱敏归档 `bundle.json.gz` 与按内容寻址的快照副本 `snapshot-<id>.json.gz`，`config_sync_pull` / `config_sync_preview` 用 `snapshotId` 比较指定远端快照，缺省比较最新 bundle。
- 导入除本插件 `.json.gz` / `.json.gz.enc` 归档外，也接受外部标准 ZIP 迁移包；`pathMappings` 重写跨机路径前缀，`resolutions` 逐分区裁决 overwrite / skip。
- 加密密码只从当次工具参数传入（上游优先读宿主已存凭据槽位）；`config_sync_push` 的 `encrypt: true` 必须同时给 `password`，缺密码直接拒绝。
- 定时备份由用户在外部调度器里调用 `config_backup` 实现。

## 许可

MIT，见 `LICENSE`。
