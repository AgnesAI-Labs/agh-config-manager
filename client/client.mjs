// 配置管家浏览器侧入口：状态栏读取本插件投影里最近一次配置操作。
//
// 上游插件的 React 设置面板（导出 / 导入 / 历史 / 恢复 / 同步 / 资料库）在 AGH 侧由
// 宿主面板按 `agnes.clientDescriptors` 描述符加载本入口；面板数据来自插件注册的
// `config-manager/history` 投影，写操作仍然只经由九个模型工具（planId 计划门）。
//
// 这里保持零依赖：入口导出描述符与一个只读的渲染钩子，宿主没有装配插槽时不会被调用。

export const id = 'config-manager'

/** 面板标题（宿主按当前语言选择）。 */
export function title(locale) {
  return locale === 'zh-CN' ? '配置管家' : 'Config manager'
}

/** 状态栏一行：最近一次配置操作；没有历史时返回 null（宿主不渲染）。 */
export function statusLine(projection) {
  const last = projection?.lastAction
  if (!last) return null
  return { text: `config: ${last}` }
}

/** 面板分区：上游六个分区在 AGH 侧的统一入口（只读描述，写操作走工具）。 */
export const sections = Object.freeze([
  { id: 'export', title: { zh: '导出', en: 'Export' }, tool: 'config_backup' },
  { id: 'import', title: { zh: '导入', en: 'Import' }, tool: 'config_import_plan' },
  { id: 'history', title: { zh: '历史', en: 'History' }, tool: 'config_list_snapshots' },
  { id: 'recovery', title: { zh: '恢复', en: 'Recovery' }, tool: 'config_restore' },
  { id: 'sync', title: { zh: '同步', en: 'Sync' }, tool: 'config_sync_preview' },
])

export default { id, title, statusLine, sections }
