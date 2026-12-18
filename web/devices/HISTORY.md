# V3.5 历史引用核对

在项目根目录使用 Node.js 24。数据库路径需明确给出。先保留一致性备份，并保护运行账户的临时目录。两条命令都以只读方式打开源库，首条只预检，第二条通过 SQLite 在线备份将已提交的 WAL 一并复制到临时目录，在副本中连续两次建立索引，退出时清理临时副本。

```powershell
node web/devices/history-check.mjs --db runtime/butler.sqlite
node web/devices/history-check.mjs --db runtime/butler.sqlite --trial
node web/devices/history-check.mjs --db <升级前的数据库备份> --trial --registry <同一备份的配置目录>/.storage
node --test web/devices/history.test.mjs
```

第三条命令适用于还没有试点路由的旧库。它只读取 HA 备份中设备、实体和房间的三份注册表。在临时副本上重复建立映射并核对编号和源记录。实体一律视为不可用，不生成直连授权、设备读数或控制项。输出中的 `mappedDevices` 和 `mappedEntities` 为注册映射数，实时可见数量以当前账号实际读取为准。

试迁返回 `verified: true` 表示各源表的条数、按原成员分组的内容校验值与索引状态计数通过核对。数据库有新写入时，不同时间运行的校验值会变化。若命令失败，应先核实数据库版本、文件权限及临时空间。试迁成功仍需检查下列项目。

| 字段 | 如何判断 |
|---|---|
| `counts`、`rows`、`owners`、`fingerprint` | 各表行数、总行数、个人归属键数和总校验值。共同记录和无可核验成员的记录单独分组，不计入个人数。 |
| `references`、`linked` | 结构化设备或实体引用总数、成功匹配数。遍历嵌套 JSON，保留历史别名。未导入设备目录时，缺少映射的引用会暂列为未匹配。 |
| `conflicts` | 待核对项总数，分为没有对应记录的 `unresolved`、存在多个候选或目标矛盾的 `ambiguous`、结构受损的 `invalid`。旧习惯若只保留标签摘要，不能据此匹配设备。 |
| `pendingApprovals`、`legacySchedules` | 原库中仍为 pending 的审批数、已启用且缺少归属记录的定时控制数。既有审批与任务保持原样。需要重新授权的控制由本人核对后重新建立。 |

管家在核对目录时用 `catalog_links` 的历史别名生成 `catalog_history_refs`，用 `catalog_history_migrations` 记录版本。原表和原成员键保留。索引没有设备执行权限，不能用于恢复撤销过的授权。需要检查冲突时，先在管理员保管的数据库副本上查看来源和记录编号。

```sql
SELECT source, source_id, ordinal, kind, status
FROM catalog_history_refs
WHERE status != 'linked'
ORDER BY source, source_id, ordinal;
```

在本机对照原数据和设备注册记录，确认更名、替换或无效引用。若关联到待执行动作，先停用并核验对应目标。不要凭显示名补配或把对话、审批内容发到日志。修正来源后重新核对目录。保留未确定的历史记录，继续使用原有读取路径。
