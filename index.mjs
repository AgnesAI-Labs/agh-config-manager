// AGH 社区插件：配置管家（上游配置管理器插件在 AGH 原生工具面上的移植）。
//
// 上游宿主半在 `ctx.tools` 注册九个 Cordis 模型工具，并另外挂 HTTP 路由与 Web 面板。
// 本插件只保留社区插件可表达的部分：把九个工具搬到 AGH 的 `ctx.tools` 面，
// 用 Node 内置模块重新实现备份、快照、恢复、导入与本地目录同步的编排；
// 上游的 Web 面板、GitHub / WebDAV / S3 远端传输、定时自动备份依赖宿主
// 客户端与宿主服务（webServer / commands / settings / credentials），
// 不在社区插件可表达范围内，改由随包技能说明与可读错误提示替代。
//
// 安全不变量：
//   - 导出默认剔除形如 API Key / Token / Password 的值，只在结果里报告命中位置；
//   - 所有分区读写都限定在 AGH 配置目录内，归档路径限定在 exports 目录内；
//   - 恢复、合并、导入执行一律要求先拿到预览返回的 planId，指纹变化即拒绝且零写入；
//   - 写操作前先落一份自动快照，失败不留下半套配置。
//
// 任何失败都以 { content: [{ type: 'text', text }], isError: true } 返回可读修复步骤。

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync, gzipSync, inflateRawSync } from 'node:zlib'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PLUGIN_VERSION = '0.18.0'
const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const STORE_DIR_NAME = 'config-manager'
const REDACTED = '***REDACTED***'
const MAX_FILES = 4000
const MAX_FILE_BYTES = 8 * 1024 * 1024

/** 可备份分区：与上游 schema 的分区 id 保持一致，去掉只在 Web 面板存在的分区。 */
const SECTIONS = [
  { id: 'settings', rel: 'settings.json', kind: 'file' },
  { id: 'providers', rel: 'providers.json', kind: 'file' },
  { id: 'plugins', rel: 'plugins.json', kind: 'file' },
  { id: 'mcp', rel: 'mcp.json', kind: 'file' },
  { id: 'presets', rel: 'presets.json', kind: 'file' },
  { id: 'workspaces', rel: 'workspaces.json', kind: 'file' },
  { id: 'instructions', rel: 'AGENTS.md', kind: 'file' },
  { id: 'skills', rel: 'skills', kind: 'dir' },
]
const SECTION_IDS = SECTIONS.map((section) => section.id)

/** 预览计划句柄表：进程内保存，planId 即计划指纹前 16 位。 */
const PLANS = new Map()

/* --------------------------------------------------------------- schema */

/** 把已构造好的 TypeBox 属性标成可选：保留原 schema 的 Kind / type / enum / items / description。 */
function opt(schema, extra = {}) {
  return { ...schema, [Optional]: 'Optional', ...extra }
}

function str(description) {
  return { [Kind]: 'String', type: 'string', description }
}

function bool(description) {
  return { [Kind]: 'Boolean', type: 'boolean', description }
}

function objectSchema(properties, required = []) {
  return {
    [Kind]: 'Object',
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}

const PATH_NOTE = '相对路径按当前工作目录解析；绝对路径必须在 AGH 配置目录内。'

/* ---------------------------------------------------------------- utils */

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

function failure(value) {
  return { content: [{ type: 'text', text: value }], isError: true }
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function homeDir() {
  const explicit = process.env.AGH_CONFIG_HOME || process.env.AGH_HOME
  if (typeof explicit === 'string' && explicit.trim() !== '') return path.resolve(explicit)
  return path.join(os.homedir(), '.agh')
}

function storeDir() {
  return path.join(homeDir(), STORE_DIR_NAME)
}

function exportsDir() {
  return path.join(storeDir(), 'exports')
}

function snapshotsDir() {
  return path.join(storeDir(), 'snapshots')
}

function syncDir() {
  return path.join(storeDir(), 'sync')
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
}

function isInside(parent, child) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function stamp(date = new Date()) {
  const iso = date.toISOString()
  return `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}`
}

function shortId(prefix, body) {
  return `${prefix}-${body.slice(0, 16)}`
}

/* ------------------------------------------------------------- sections */

function walkFiles(baseDir, relPrefix, acc) {
  let entries
  try {
    entries = readdirSync(baseDir, { withFileTypes: true })
  } catch {
    return acc
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (acc.length >= MAX_FILES) return acc
    const full = path.join(baseDir, entry.name)
    const rel = path.posix.join(relPrefix, entry.name)
    if (entry.isDirectory()) {
      walkFiles(full, rel, acc)
    } else if (entry.isFile()) {
      const stat = statSync(full)
      if (stat.size > MAX_FILE_BYTES) continue
      acc.push({ rel, full })
    }
  }
  return acc
}

/** 读取一个分区；不存在时返回 null。 */
function readSection(section) {
  const full = path.join(homeDir(), section.rel)
  if (!existsSync(full)) return null
  if (section.kind === 'file') {
    const stat = statSync(full)
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null
    const content = readFileSync(full, 'utf8')
    return { kind: 'file', files: [{ rel: section.rel, text: content, sha256: sha256(content) }] }
  }
  const files = walkFiles(full, section.rel, []).map((entry) => {
    const content = readFileSync(entry.full, 'utf8')
    return { rel: entry.rel, text: content, sha256: sha256(content) }
  })
  return files.length === 0 ? null : { kind: 'dir', files }
}

function sectionDigest(unit) {
  if (!unit) return null
  return sha256(unit.files.map((file) => `${file.rel}:${file.sha256}`).join('\n'))
}

function currentSections() {
  const out = {}
  for (const section of SECTIONS) {
    const unit = readSection(section)
    if (unit) out[section.id] = unit
  }
  return out
}

function stateFingerprint() {
  const parts = SECTIONS.map((section) => {
    const unit = readSection(section)
    return `${section.id}=${sectionDigest(unit) || 'absent'}`
  })
  return sha256(parts.join('|'))
}

function writeSectionFile(rel, content) {
  const target = path.join(homeDir(), rel)
  if (!isInside(homeDir(), target)) throw new Error(`拒绝写入配置目录之外的路径：${rel}`)
  ensureDir(path.dirname(target))
  writeFileSync(target, content, 'utf8')
  return target
}

/* -------------------------------------------------------------- secrets */

const SECRET_WORDS = 'api[_-]?key|apikey|access[_-]?key|token|secret|password|passwd|credential|private[_-]?key'
const SECRET_KEY_RE = new RegExp(`"([A-Za-z0-9_.-]*(?:${SECRET_WORDS})[A-Za-z0-9_.-]*)"\\s*:\\s*"([^"\\n]{1,4096})"`, 'gi')
/** 非 JSON 文本（YAML / .env / ini）：key: value、key=value 两种写法。 */
const SECRET_LINE_RE = new RegExp(`(^|[\\s,{])([A-Za-z0-9_.-]*(?:${SECRET_WORDS})[A-Za-z0-9_.-]*)(\\s*[:=]\\s*)(["']?)([^"'\\s,}]{6,4096})\\4`, 'gim')
const SECRET_VALUE_RES = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
]
/** Authorization / Cookie 等头部整行替换，避免任何凭据留在归档里。 */
const SECRET_HEADER_RE = /(^|\n)(\s*(?:authorization|proxy-authorization|cookie|x-api-key|x-auth-token)\s*:\s*)([^\n]{1,4096})/gi

/** 剔除密钥值：返回脱敏后的文本与命中位置（只报键名，不回显值）。 */
function redactSecrets(content) {
  const hits = []
  let output = content.replace(SECRET_HEADER_RE, (match, lead, header) => {
    hits.push(header.trim().replace(/:$/, '').toLowerCase())
    return `${lead}${header}${REDACTED}`
  })
  output = output.replace(SECRET_KEY_RE, (match, key, value) => {
    if (typeof value !== 'string' || value.trim() === '') return match
    if (value === REDACTED) return match
    hits.push(key)
    return match.replace(value, REDACTED)
  })
  output = output.replace(SECRET_LINE_RE, (match, lead, key, sep, quote, value) => {
    if (!value || value === REDACTED) return match
    if (/^\$\{|^<|^\*\*\*/.test(value)) return match
    hits.push(key)
    return `${lead}${key}${sep}${quote}${REDACTED}${quote}`
  })
  for (const re of SECRET_VALUE_RES) {
    output = output.replace(re, (match) => {
      hits.push('inline-credential')
      return match.startsWith('sk-') || match.startsWith('gh') || match.startsWith('AIza') ? REDACTED : match.replace(/\S+$/, REDACTED)
    })
  }
  return { text: output, hits }
}

/* -------------------------------------------------------------- archive */

function selectSections(only) {
  if (!Array.isArray(only) || only.length === 0) return SECTIONS
  const wanted = only.map((id) => String(id).trim()).filter((id) => id !== '')
  const unknown = wanted.filter((id) => !SECTION_IDS.includes(id))
  if (unknown.length > 0) throw new Error(`未知分区：${unknown.join(', ')}。可选值：${SECTION_IDS.join(', ')}`)
  return SECTIONS.filter((section) => wanted.includes(section.id))
}

function buildBundle({ includeSecrets = false, only } = {}) {
  const sections = {}
  const redactions = []
  for (const section of selectSections(only)) {
    const unit = readSection(section)
    if (!unit) continue
    const files = []
    for (const file of unit.files) {
      let content = file.text
      if (!includeSecrets) {
        const result = redactSecrets(content)
        content = result.text
        if (result.hits.length > 0) redactions.push({ section: section.id, file: file.rel, keys: [...new Set(result.hits)] })
      }
      files.push({ rel: file.rel, text: content, sha256: sha256(content) })
    }
    sections[section.id] = { kind: unit.kind, files }
  }
  const manifest = {
    schemaVersion: 1,
    kind: 'agh-config-backup',
    exporter: 'agh-config-manager',
    exporterVersion: PLUGIN_VERSION,
    createdAt: new Date().toISOString(),
    home: homeDir(),
    includeSecrets: Boolean(includeSecrets),
    redactions,
    sections: Object.fromEntries(
      Object.entries(sections).map(([id, unit]) => [
        id,
        { kind: unit.kind, files: unit.files.map((file) => ({ rel: file.rel, sha256: file.sha256, size: Buffer.byteLength(file.text) })) },
      ]),
    ),
  }
  return { manifest, sections }
}

function encodeBundle(bundle) {
  return gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'), { level: 9 })
}

function decodeBundle(buffer) {
  const raw = gunzipSync(buffer).toString('utf8')
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object') throw new Error('归档内容不是对象')
  const kind = parsed.kind ?? parsed.manifest?.kind
  if (kind !== 'agh-config-backup') throw new Error('不是配置管家归档（kind 不匹配）')
  if (parsed.manifest?.schemaVersion !== 1) throw new Error(`不支持的归档版本：${parsed.manifest?.schemaVersion}`)
  const sections = {}
  for (const [id, unit] of Object.entries(parsed.sections || {})) {
    if (!SECTION_IDS.includes(id)) throw new Error(`归档含未知分区：${id}`)
    if (!unit || !Array.isArray(unit.files)) throw new Error(`归档分区 ${id} 结构不合法`)
    for (const file of unit.files) {
      if (typeof file.rel !== 'string' || path.isAbsolute(file.rel) || file.rel.split('/').includes('..')) {
        throw new Error(`归档分区 ${id} 含越界路径`)
      }
      if (typeof file.text !== 'string') throw new Error(`归档分区 ${id} 缺文件内容`)
      if (file.sha256 && sha256(file.text) !== file.sha256) throw new Error(`归档分区 ${id} 文件 ${file.rel} 摘要不匹配`)
    }
    sections[id] = { kind: unit.kind === 'dir' ? 'dir' : 'file', files: unit.files }
  }
  return { manifest: parsed.manifest, sections }
}

function encryptArchive(buffer, password) {
  if (typeof password !== 'string' || password.length < 6) throw new Error('password 至少 6 个字符')
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = scryptSync(password, salt, 32)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(buffer), cipher.final()])
  return Buffer.from(
    JSON.stringify({
      format: 'agh-config-archive',
      version: 1,
      cipher: 'aes-256-gcm',
      kdf: { name: 'scrypt', salt: salt.toString('base64') },
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    }),
  )
}

function looksEncrypted(buffer) {
  return buffer.length > 2 && buffer[0] === 0x7b && buffer.toString('utf8', 0, 64).includes('"format":"agh-config-archive"')
}

function decryptArchive(buffer, password) {
  const header = JSON.parse(buffer.toString('utf8'))
  if (header?.format !== 'agh-config-archive' || header.version !== 1) throw new Error('不是加密的配置归档')
  if (typeof password !== 'string' || password === '') throw new Error('该归档已加密，请提供 password 参数')
  const key = scryptSync(password, Buffer.from(header.kdf.salt, 'base64'), 32)
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(header.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(header.tag, 'base64'))
  try {
    return Buffer.concat([decipher.update(Buffer.from(header.data, 'base64')), decipher.final()])
  } catch {
    throw new Error('归档解密失败：密码错误或归档已损坏')
  }
}

/** 归档可能是 gzip 明文，也可能是 password 加密的包体。 */
function decodeAny(buffer, password) {
  return decodeBundle(looksEncrypted(buffer) ? decryptArchive(buffer, password) : buffer)
}

/* ----------------------------------------------- 外部 ZIP 归档（跨机迁移） */

/**
 * 读取 ZIP 中央目录并解出全部条目（deflate 与 store 两种压缩方法）。
 * 上游插件的迁移归档是标准 ZIP，社区插件用 Node 内置 zlib 即可解包，无需第三方依赖。
 */
function readZipEntries(buffer) {
  if (buffer.length < 22) throw new Error('不是有效的 ZIP 归档（文件过小）')
  let eocd = -1
  const floor = Math.max(0, buffer.length - 0xffff - 22)
  for (let i = buffer.length - 22; i >= floor; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP 归档（缺少中央目录结束记录）')
  const total = buffer.readUInt16LE(eocd + 10)
  let offset = buffer.readUInt32LE(eocd + 16)
  if (total > MAX_FILES) throw new Error(`ZIP 条目过多：${total} > ${MAX_FILES}`)
  const entries = []
  for (let index = 0; index < total; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('ZIP 中央目录损坏')
    }
    const method = buffer.readUInt16LE(offset + 10)
    const compSize = buffer.readUInt32LE(offset + 20)
    const nameLen = buffer.readUInt16LE(offset + 28)
    const extraLen = buffer.readUInt16LE(offset + 30)
    const commentLen = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLen)
    offset += 46 + nameLen + extraLen + commentLen
    if (name.endsWith('/')) continue
    if (compSize > MAX_FILE_BYTES) continue
    const localNameLen = buffer.readUInt16LE(localOffset + 26)
    const localExtraLen = buffer.readUInt16LE(localOffset + 28)
    const start = localOffset + 30 + localNameLen + localExtraLen
    if (start + compSize > buffer.length) throw new Error(`ZIP 条目越界：${name}`)
    const raw = buffer.subarray(start, start + compSize)
    let data
    if (method === 0) data = Buffer.from(raw)
    else if (method === 8) data = inflateRawSync(raw)
    else throw new Error(`ZIP 条目 ${name} 使用了不支持的压缩方法 ${method}`)
    entries.push({ name: name.replace(/\\/g, '/'), data })
  }
  return entries
}

/** 规范化 pathMappings：支持数组 [{ oldPrefix, newPrefix, section? }] 或对象 { 分区id: [{...}] }。 */
function normalizePathMappings(input) {
  if (input === undefined || input === null) return []
  const raw = Array.isArray(input) ? input : Object.entries(input).flatMap(([section, list]) => (Array.isArray(list) ? list.map((entry) => ({ ...entry, section })) : []))
  const out = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') throw new Error('pathMappings 项必须是 { oldPrefix, newPrefix } 对象')
    const oldPrefix = String(entry.oldPrefix ?? '').replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '')
    const newPrefix = String(entry.newPrefix ?? '').replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '')
    if (oldPrefix === '' || newPrefix === '') throw new Error('pathMappings 的 oldPrefix 与 newPrefix 都不能为空')
    if (oldPrefix.split('/').includes('..') || newPrefix.split('/').includes('..')) throw new Error('pathMappings 不允许包含 ..')
    out.push({ oldPrefix, newPrefix, section: entry.section ? String(entry.section) : null })
  }
  return out
}

function applyPathMappings(rel, sectionId, mappings) {
  let result = rel
  for (const mapping of mappings) {
    if (mapping.section && mapping.section !== sectionId) continue
    if (result === mapping.oldPrefix) {
      result = mapping.newPrefix
    } else if (result.startsWith(`${mapping.oldPrefix}/`)) {
      result = `${mapping.newPrefix}${result.slice(mapping.oldPrefix.length)}`
    }
  }
  return result
}

/**
 * 把外部 ZIP 归档解成与自带归档同形的 sections 结构。
 * 分区按「归档内路径是否落在该分区的相对根下」判定，因此上游插件与手工整理的
 * 归档（settings.json / providers.json / skills/**）都能导入；pathMappings 在判定前
 * 重写前缀（跨机迁移时把旧机器的工作区 / 技能路径挂到新前缀）。
 */
function sectionsFromZip(entries, pathMappings = []) {
  const mappings = normalizePathMappings(pathMappings)
  const sections = {}
  for (const entry of entries) {
    if (entry.name.startsWith('__MACOSX/') || entry.name.endsWith('.DS_Store')) continue
    if (entry.name.includes('..')) throw new Error(`ZIP 含越界路径：${entry.name}`)
    const text = entry.data.toString('utf8')
    let matched = null
    for (const section of SECTIONS) {
      const root = section.rel
      if (entry.name === root || entry.name.startsWith(`${root}/`)) {
        matched = section
        break
      }
    }
    if (!matched) continue
    const rel = applyPathMappings(entry.name, matched.id, mappings)
    if (rel.split('/').includes('..') || path.isAbsolute(rel)) throw new Error(`pathMappings 生成了越界路径：${rel}`)
    const unit = sections[matched.id] || { kind: matched.kind, files: [] }
    if (unit.files.length >= MAX_FILES) continue
    unit.files.push({ rel, text, sha256: sha256(text) })
    if (matched.kind === 'dir') unit.kind = 'dir'
    sections[matched.id] = unit
  }
  return sections
}

/** 识别归档格式：ZIP（外部迁移包）、加密包体或本插件 gzip 归档。 */
function decodeAnyArchive(buffer, password, pathMappings) {
  const isZip = buffer.length > 4 && buffer.readUInt32LE(0) === 0x04034b50
  if (!isZip) {
    if (looksEncrypted(buffer)) {
      const plain = decryptArchive(buffer, password)
      if (plain.length > 4 && plain.readUInt32LE(0) === 0x04034b50) return { manifest: {}, sections: sectionsFromZip(readZipEntries(plain), pathMappings), format: 'zip' }
      return { ...decodeBundle(plain), format: 'bundle' }
    }
    if (buffer.length > 2 && buffer[0] === 0x50 && buffer[1] === 0x4b) {
      throw new Error('该 ZIP 归档需先解压为明文再导入，或提供解压后的归档路径')
    }
    return { ...decodeBundle(buffer), format: 'bundle' }
  }
  return { manifest: {}, sections: sectionsFromZip(readZipEntries(buffer), pathMappings), format: 'zip' }
}

function writeArchive(prefix, bundle, targetDir = exportsDir(), password) {
  ensureDir(targetDir)
  const plain = encodeBundle(bundle)
  const bytes = typeof password === 'string' && password !== '' ? encryptArchive(plain, password) : plain
  const suffix = typeof password === 'string' && password !== '' ? '.json.gz.enc' : '.json.gz'
  const file = path.join(targetDir, `${prefix}-${stamp()}-${randomBytes(2).toString('hex')}${suffix}`)
  writeFileSync(file, bytes)
  return file
}

function writeSnapshot(id, bundle) {
  const dir = path.join(snapshotsDir(), id)
  ensureDir(dir)
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(bundle.manifest, null, 2))
  writeFileSync(path.join(dir, 'bundle.json.gz'), encodeBundle(bundle))
  return dir
}

/** 快照 id 只接受安全字符：拒绝 / \\ .. 与空串，避免拼出快照目录之外的路径。 */
function assertValidSnapshotId(id) {
  if (typeof id !== 'string' || id.trim() === '') throw new Error('snapshotId 不能为空')
  if (id === '.' || id === '..' || id.includes('/') || id.includes('\\') || id.includes('\0') || id.startsWith('.')) {
    throw new Error(`snapshotId 不合法：${id}。只允许字母、数字、- 与 _。`)
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new Error(`snapshotId 不合法：${id}。只允许字母、数字、- 与 _。`)
  return id
}

function readSnapshot(id) {
  assertValidSnapshotId(id)
  const dir = path.join(snapshotsDir(), id)
  if (!existsSync(dir)) throw new Error(`快照不存在：${id}`)
  const file = path.join(dir, 'bundle.json.gz')
  if (!existsSync(file)) throw new Error(`快照缺少归档：${id}`)
  return decodeBundle(readFileSync(file))
}

function listSnapshots() {
  const dir = snapshotsDir()
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    const manifestPath = path.join(dir, name, 'manifest.json')
    if (!existsSync(manifestPath)) continue
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      out.push({
        id: name,
        createdAt: manifest.createdAt,
        sections: Object.keys(manifest.sections || {}),
        redactions: Array.isArray(manifest.redactions) ? manifest.redactions.length : 0,
        archive: path.join(dir, name, 'bundle.json.gz'),
      })
    } catch {
      out.push({ id: name, createdAt: null, sections: [], redactions: 0, archive: path.join(dir, name, 'bundle.json.gz') })
    }
  }
  return out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
}

/* ------------------------------------------------------------------ plan */

function rememberPlan(plan) {
  PLANS.set(plan.planId, plan)
  if (PLANS.size > 64) {
    const oldest = PLANS.keys().next().value
    if (oldest) PLANS.delete(oldest)
  }
  return plan
}

function takePlan(planId, expectedKind) {
  const plan = PLANS.get(planId)
  if (!plan) throw new Error(`计划不存在或已过期：${planId}。请重新运行预览。`)
  if (plan.kind !== expectedKind) throw new Error(`计划类型不匹配：期望 ${expectedKind}，实际 ${plan.kind}`)
  return plan
}

function planSummary(plan) {
  return JSON.stringify(
    {
      planId: plan.planId,
      kind: plan.kind,
      createdAt: plan.createdAt,
      items: plan.items,
      note: plan.note,
    },
    null,
    2,
  )
}

/* --------------------------------------------------------------- backup */

function makeBackup({ label, only, password }) {
  const bundle = buildBundle({ includeSecrets: false, only })
  if (label) bundle.manifest.label = label
  const archive = writeArchive(label ? `backup-${label.replace(/[^\w.-]+/g, '-')}` : 'backup', bundle, exportsDir(), password)
  const snapshotId = `snap-${stamp()}-${randomBytes(2).toString('hex')}`
  writeSnapshot(snapshotId, bundle)
  return { archive, snapshotId, bundle }
}

function backupReport({ archive, snapshotId, bundle }) {
  const lines = [
    `备份完成：${archive}`,
    `快照：${snapshotId}`,
    `分区：${Object.keys(bundle.sections).join(', ') || '（空）'}`,
    '密钥值：已剔除（归档永不含明文凭据）',
  ]
  if (bundle.manifest.redactions.length > 0) {
    lines.push('剔除位置：')
    for (const hit of bundle.manifest.redactions) {
      lines.push(`  - ${hit.section}/${hit.file}: ${hit.keys.join(', ')}`)
    }
  }
  if (bundle.manifest.includeSecrets) {
    lines.push('注意：该归档含明文密钥值，请自行保管，不要提交到代码仓库。')
  }
  if (archive.endsWith('.enc')) lines.push('该归档已用 password 加密，导入时需提供同一密码。')
  return lines.join('\n')
}

/* -------------------------------------------------------------- restore */

function listSectionFiles(section) {
  const unit = readSection(section)
  return unit ? unit.files.map((file) => file.rel) : []
}

/** 快照里没有、而当前存在的前置文件（插件目录、新增技能等）。 */
function planRemovals(snapshot, only) {
  const removes = []
  for (const section of selectSections(only)) {
    const unit = snapshot.sections[section.id]
    const keep = new Set((unit?.files || []).map((file) => file.rel))
    for (const rel of listSectionFiles(section)) {
      if (!keep.has(rel)) removes.push({ section: section.id, rel })
    }
  }
  return removes
}

function planRestore(snapshotId) {
  const snapshot = readSnapshot(snapshotId)
  const current = stateFingerprint()
  const items = []
  for (const section of SECTIONS) {
    const unit = snapshot.sections[section.id]
    if (!unit) continue
    const local = readSection(section)
    const removes = planRemovals({ sections: { [section.id]: unit } }, [section.id])
    items.push({
      section: section.id,
      kind: unit.kind,
      files: unit.files.length,
      fileRemoves: removes.map((entry) => entry.rel),
      action: sectionDigest(local) === sectionDigest(unit) && removes.length === 0 ? 'unchanged' : 'restore',
    })
  }
  const fingerprint = sha256(JSON.stringify({ kind: 'restore', snapshotId, current, sections: snapshot.manifest.sections }))
  return rememberPlan({
    kind: 'restore',
    planId: shortId('restore', fingerprint),
    fingerprint,
    stateFp: current,
    snapshotId,
    createdAt: new Date().toISOString(),
    items,
    note: '执行需带同一个 planId 与 confirm: true；恢复会把多余文件删除，使状态回到快照；执行前会自动为当前配置落一份快照。',
  })
}

/** 删除文件；目录只剩空目录时一并收回，失败不阻断主流程。 */
function removeFile(rel) {
  const target = path.join(homeDir(), rel)
  if (!isInside(homeDir(), target)) throw new Error(`拒绝删除配置目录之外的路径：${rel}`)
  if (!existsSync(target)) return false
  unlinkSync(target)
  let dir = path.dirname(target)
  while (isInside(homeDir(), dir) && dir !== homeDir()) {
    try {
      if (readdirSync(dir).length > 0) break
      rmdirSync(dir)
    } catch {
      break
    }
    dir = path.dirname(dir)
  }
  return true
}

function restoreFromMap(backup) {
  let count = 0
  for (const [rel, content] of backup) {
    writeSectionFile(rel, content)
    count += 1
  }
  return count
}

function executeRestore(plan) {
  const snapshot = readSnapshot(plan.snapshotId)
  const pre = makeBackup({ label: 'pre-restore' })
  const written = []
  const removed = []
  for (const section of SECTIONS) {
    const unit = snapshot.sections[section.id]
    if (!unit) continue
    for (const rel of planRemovals({ sections: { [section.id]: unit } }, [section.id]).map((entry) => entry.rel)) {
      if (removeFile(rel)) removed.push(rel)
    }
    for (const file of unit.files) {
      writeSectionFile(file.rel, file.text)
      written.push(file.rel)
    }
  }
  return { written, removed, preSnapshot: pre.snapshotId, preArchive: pre.archive }
}

/* --------------------------------------------------------------- import */

function resolveArchivePath(input) {
  if (typeof input !== 'string' || input.trim() === '') throw new Error('必须提供归档路径 archivePath')
  const expanded = input.startsWith('~/') ? path.join(os.homedir(), input.slice(2)) : input
  const resolved = path.resolve(process.cwd(), expanded)
  if (!isInside(exportsDir(), resolved)) {
    throw new Error(
      `归档必须位于 ${exportsDir()} 之内（例如先用 config_backup 生成，或把外部归档复制到该目录）。当前：${resolved}`,
    )
  }
  if (!existsSync(resolved)) throw new Error(`归档不存在：${resolved}`)
  return resolved
}

function planImport(archivePath, password, strategy, pathMappings, resolutions) {
  const file = resolveArchivePath(archivePath)
  const buffer = readFileSync(file)
  const decoded = decodeAnyArchive(buffer, password, pathMappings)
  const mode = normalizeStrategy(strategy)
  const picks = parseImportResolutions(resolutions)
  const archiveSha = sha256(buffer)
  const items = []
  for (const section of SECTIONS) {
    const unit = decoded.sections[section.id]
    if (!unit) continue
    const local = readSection(section)
    const localDigest = sectionDigest(local)
    const incoming = sectionDigest(unit)
    const removes = mode === 'replace' ? planRemovals({ sections: { [section.id]: unit } }, [section.id]).map((e) => e.rel) : []
    let action = localDigest === incoming ? 'unchanged' : local ? 'overwrite' : 'create'
    if (mode === 'skipExisting' && local) action = 'skip'
    if (picks[section.id]) action = picks[section.id]
    items.push({
      section: section.id,
      kind: unit.kind,
      files: unit.files.length,
      action,
      fileRemoves: removes,
    })
  }
  const current = stateFingerprint()
  const mappingKey = JSON.stringify(normalizePathMappings(pathMappings))
  const fingerprint = sha256(JSON.stringify({ kind: 'import', archiveSha, current, mode, mappingKey, picks }))
  const origin = decoded.format === 'zip' ? '外部 ZIP 归档' : `归档由 ${decoded.manifest?.exporter || 'unknown'} 导出`
  return rememberPlan({
    kind: 'import',
    planId: shortId('import', fingerprint),
    fingerprint,
    archivePath: file,
    archiveSha,
    strategy: mode,
    createdAt: new Date().toISOString(),
    items,
    note: `${origin}，导出时间 ${decoded.manifest?.createdAt || '未知'}，策略 ${mode}。执行需带 planId 与 confirm: true。`,
  })
}

/** 逐项裁决：{ 分区id: "overwrite" | "skip" }（上游 ImportDecisions 的社区插件等价物）。 */
function parseImportResolutions(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const out = {}
  for (const [key, value] of Object.entries(input)) {
    if (!SECTION_IDS.includes(key)) throw new Error(`resolutions 含未知分区：${key}。可选值：${SECTION_IDS.join(', ')}`)
    if (value !== 'overwrite' && value !== 'skip') {
      throw new Error(`resolutions.${key} 只接受 overwrite 或 skip`)
    }
    out[key] = value
  }
  return out
}

function normalizeStrategy(strategy) {
  const value = typeof strategy === 'string' && strategy.trim() !== '' ? strategy.trim() : 'merge'
  if (!['merge', 'skipExisting', 'replace'].includes(value)) {
    throw new Error(`未知导入策略：${value}。可选值：merge, skipExisting, replace`)
  }
  return value
}

/* ----------------------------------------------------------------- sync */

/* 同步通道：local（本地/挂载目录）、git、webdav、s3、gist。
 * 上游插件的四种远端通道在社区插件里用 Node 内置能力实现：git 走系统 git，
 * 其余三种走 fetch（S3 用 SigV4 现场签名）。任何不可达都以可读错误文本返回。 */
const SYNC_CHANNELS = ['local', 'git', 'webdav', 's3', 'gist']
const REMOTE_BUNDLE_NAME = 'bundle.json.gz'
/** 远端快照副本名：snapshot-<id>.json.gz，与最新 bundle 并存于同一前缀下。 */
const REMOTE_SNAPSHOT_PREFIX = 'snapshot-'

function parseChannel(input) {
  const value = typeof input === 'string' && input.trim() !== '' ? input.trim() : 'local'
  if (!SYNC_CHANNELS.includes(value)) throw new Error(`未知同步通道：${value}。可选值：${SYNC_CHANNELS.join(', ')}`)
  return value
}

function resolveRemoteDir(input) {
  const raw = typeof input === 'string' && input.trim() !== '' ? input : path.join(syncDir(), 'remote')
  const expanded = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw
  return path.resolve(process.cwd(), expanded)
}

function requireOption(name, value) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`通道需要 ${name} 参数`)
  return value.trim()
}

/** 远端快照 id 只接受安全字符：它会被拼进远端对象名。 */
function assertRemoteSnapshotId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    throw new Error(`远端快照 id 不合法：${id}。只允许字母、数字、- 与 _，取自 config_sync_push 的输出。`)
  }
  return id
}

/** 远端对象名：缺省为最新 bundle.json.gz；给了远端快照 id 时读取该快照副本。 */
function remoteObjectName(options) {
  const id = options && typeof options.remoteSnapshotId === 'string' && options.remoteSnapshotId !== '' ? options.remoteSnapshotId : null
  return id === null ? REMOTE_BUNDLE_NAME : `${REMOTE_SNAPSHOT_PREFIX}${assertRemoteSnapshotId(id)}.json.gz`
}

function remoteObjectUrl(options) {
  const base = requireOption('url', options.url).replace(/\/+$/, '')
  const prefix = typeof options.subdir === 'string' ? options.subdir.replace(/^\/+|\/+$/g, '') : ''
  const name = remoteObjectName(options)
  return prefix ? `${base}/${prefix}/${name}` : `${base}/${name}`
}

async function fetchChecked(url, init, label) {
  let response
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) })
  } catch (error) {
    throw new Error(`${label} 不可达：${error.message}`)
  }
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`${label} 返回 HTTP ${response.status}${body ? `：${body.slice(0, 300)}` : ''}`)
  }
  return response
}

function basicAuth(options) {
  const username = requireOption('username', options.username)
  const password = requireOption('password', options.password)
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
}

/** 最小 SigV4：S3 兼容存储的 GET / PUT 对象请求。 */
function signAwsV4({ method, url, region, accessKey, secretKey, payload, headers }) {
  const target = new URL(url)
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const bodyHash = sha256(payload)
  const signed = { host: target.host, 'x-amz-content-sha256': bodyHash, 'x-amz-date': amzDate, ...headers }
  const names = Object.keys(signed).map((name) => name.toLowerCase()).sort()
  const lower = Object.fromEntries(Object.entries(signed).map(([name, value]) => [name.toLowerCase(), value]))
  const canonicalHeaders = names.map((name) => `${name}:${String(lower[name]).trim()}\n`).join('')
  const canonicalQuery = [...target.searchParams.entries()]
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .sort()
    .join('&')
  const canonicalRequest = [method, target.pathname || '/', canonicalQuery, canonicalHeaders, names.join(';'), bodyHash].join('\n')
  const scope = `${dateStamp}/${region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n')
  const hmac = (key, value) => createHmac('sha256', key).update(value).digest()
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, dateStamp), region), 's3'), 'aws4_request')
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex')
  return {
    ...lower,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  }
}

function runGit(dir, args, env = {}) {
  try {
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      timeout: 120_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
    })
  } catch (error) {
    const detail = String(error.stderr || error.message || '').trim().split('\n').slice(-2).join(' ')
    throw new Error(`git ${args[0]} 失败：${detail}`)
  }
}

function gitWorkDir(options) {
  const repo = requireOption('repoUrl', options.repoUrl ?? options.url)
  const key = sha256(repo).slice(0, 16)
  return { repo, dir: path.join(syncDir(), 'git', key) }
}

function gitRead(options) {
  const { repo, dir } = gitWorkDir(options)
  ensureDir(path.dirname(dir))
  const subdir = typeof options.subdir === 'string' ? options.subdir.replace(/^\/+|\/+$/g, '') : ''
  const name = remoteObjectName(options)
  const file = subdir ? path.posix.join(subdir, name) : name
  if (!existsSync(path.join(dir, '.git'))) {
    runGit(path.dirname(dir), ['clone', '--depth', '1', repo, dir])
  } else {
    runGit(dir, ['fetch', '--depth', '1', 'origin'])
    runGit(dir, ['reset', '--hard', 'FETCH_HEAD'])
  }
  const full = path.join(dir, file)
  if (!existsSync(full)) throw new Error(`git 仓库尚无同步归档（${file}）：${repo}。先运行 config_sync_push 建立远端；远端快照 id 以 push 输出为准。`)
  const buffer = readFileSync(full)
  return { bundle: { sections: decodeAnyArchive(buffer, options.password).sections }, sha: sha256(buffer), location: `git:${repo}${subdir ? `/${subdir}` : ''}` }
}

function gitWrite(options, bytes) {
  const { repo, dir } = gitWorkDir(options)
  ensureDir(path.dirname(dir))
  const subdir = typeof options.subdir === 'string' ? options.subdir.replace(/^\/+|\/+$/g, '') : ''
  const name = remoteObjectName(options)
  const file = subdir ? path.posix.join(subdir, name) : name
  if (!existsSync(path.join(dir, '.git'))) runGit(path.dirname(dir), ['clone', '--depth', '1', repo, dir])
  ensureDir(path.dirname(path.join(dir, file)))
  writeFileSync(path.join(dir, file), bytes)
  runGit(dir, ['add', '--', file])
  runGit(dir, ['-c', 'user.name=agh-config-manager', '-c', 'user.email=config-manager@localhost', 'commit', '-m', `sync ${new Date().toISOString()}`])
  runGit(dir, ['push', 'origin', 'HEAD'])
  return { location: `git:${repo}${subdir ? `/${subdir}` : ''}`, sha: sha256(bytes) }
}

function s3Options(options) {
  return {
    url: remoteObjectUrl(options),
    region: typeof options.region === 'string' && options.region.trim() !== '' ? options.region.trim() : 'us-east-1',
    accessKey: requireOption('accessKey', options.accessKey),
    secretKey: requireOption('secretKey', options.secretKey),
  }
}

async function s3Read(options) {
  const cfg = s3Options(options)
  const headers = signAwsV4({ method: 'GET', url: cfg.url, region: cfg.region, accessKey: cfg.accessKey, secretKey: cfg.secretKey, payload: '' })
  const response = await fetchChecked(cfg.url, { method: 'GET', headers }, 'S3 通道')
  const buffer = Buffer.from(await response.arrayBuffer())
  return { bundle: { sections: decodeAnyArchive(buffer, options.password).sections }, sha: sha256(buffer), location: cfg.url }
}

async function s3Write(options, bytes) {
  const cfg = s3Options(options)
  const headers = signAwsV4({
    method: 'PUT',
    url: cfg.url,
    region: cfg.region,
    accessKey: cfg.accessKey,
    secretKey: cfg.secretKey,
    payload: bytes,
    headers: { 'content-type': 'application/gzip' },
  })
  await fetchChecked(cfg.url, { method: 'PUT', headers, body: bytes }, 'S3 通道')
  return { location: cfg.url, sha: sha256(bytes) }
}

async function webdavRead(options) {
  const url = remoteObjectUrl(options)
  const headers = {}
  if (options.username && options.password) headers.authorization = basicAuth(options)
  const response = await fetchChecked(url, { method: 'GET', headers }, 'WebDAV 通道')
  const buffer = Buffer.from(await response.arrayBuffer())
  return { bundle: { sections: decodeAnyArchive(buffer, options.password).sections }, sha: sha256(buffer), location: url }
}

async function webdavWrite(options, bytes) {
  const url = remoteObjectUrl(options)
  const headers = { 'content-type': 'application/gzip' }
  if (options.username && options.password) headers.authorization = basicAuth(options)
  await fetchChecked(url, { method: 'PUT', headers, body: bytes }, 'WebDAV 通道')
  return { location: url, sha: sha256(bytes) }
}

function gistHeaders(options) {
  const token = requireOption('token', options.token)
  return { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' }
}

async function gistRead(options) {
  const gistId = requireOption('gistId', options.gistId)
  const url = `https://api.github.com/gists/${encodeURIComponent(gistId)}`
  const response = await fetchChecked(url, { method: 'GET', headers: gistHeaders(options) }, 'Gist 通道')
  const payload = await response.json()
  const name = remoteObjectName(options)
  const file = payload?.files?.[name]
  if (!file) throw new Error(`Gist 缺少 ${name} 文件：${gistId}。先运行 config_sync_push 建立远端；远端快照 id 以 push 输出为准。`)
  let buffer
  if (typeof file.content === 'string' && file.content !== '') {
    buffer = Buffer.from(file.content, 'base64')
  } else if (typeof file.raw_url === 'string') {
    const raw = await fetchChecked(file.raw_url, { method: 'GET' }, 'Gist 原文')
    buffer = Buffer.from(await raw.arrayBuffer())
  } else {
    throw new Error(`Gist 文件无法读取：${gistId}`)
  }
  return { bundle: { sections: decodeAnyArchive(buffer, options.password).sections }, sha: sha256(buffer), location: `gist:${gistId}` }
}

async function gistWrite(options, bytes) {
  const gistId = requireOption('gistId', options.gistId)
  const url = `https://api.github.com/gists/${encodeURIComponent(gistId)}`
  await fetchChecked(
    url,
    {
      method: 'PATCH',
      headers: { ...gistHeaders(options), 'content-type': 'application/json' },
      body: JSON.stringify({ files: { [remoteObjectName(options)]: { content: bytes.toString('base64') } } }),
    },
    'Gist 通道',
  )
  return { location: `gist:${gistId}`, sha: sha256(bytes) }
}

function localRead(options) {
  const name = remoteObjectName(options)
  const remoteDir = resolveRemoteDir(options.remoteDir)
  const bundlePath = path.join(remoteDir, name)
  if (!existsSync(bundlePath)) {
    throw new Error(`同步目录尚未初始化（缺少 ${name}）：${remoteDir}。先运行 config_sync_push 建立远端；远端快照 id 以 push 输出为准。`)
  }
  const buffer = readFileSync(bundlePath)
  const decoded = decodeAnyArchive(buffer, options.password)
  return { bundle: { sections: decoded.sections }, sha: sha256(buffer), location: bundlePath }
}

function localWrite(options, bytes) {
  const name = remoteObjectName(options)
  const remoteDir = resolveRemoteDir(options.remoteDir)
  ensureDir(remoteDir)
  const bundlePath = path.join(remoteDir, name)
  writeFileSync(bundlePath, bytes)
  return { location: bundlePath, sha: sha256(bytes) }
}

const TRANSPORTS = {
  local: { read: localRead, write: localWrite },
  git: { read: gitRead, write: gitWrite },
  webdav: { read: webdavRead, write: webdavWrite },
  s3: { read: s3Read, write: s3Write },
  gist: { read: gistRead, write: gistWrite },
}

async function readRemote(options) {
  const channel = parseChannel(options.channel)
  const result = await TRANSPORTS[channel].read(options)
  return { ...result, channel }
}

async function writeRemote(options, bytes) {
  const channel = parseChannel(options.channel)
  const result = await TRANSPORTS[channel].write(options, bytes)
  return { ...result, channel }
}

function readBaseline() {
  const file = path.join(syncDir(), 'baseline.json')
  if (!existsSync(file)) return { sections: {} }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return { sections: parsed.sections || {} }
  } catch {
    return { sections: {} }
  }
}

function baselineOf(local, remote, baseline) {
  const sections = {}
  for (const section of SECTIONS) {
    const localUnit = local[section.id]
    const remoteUnit = remote[section.id]
    sections[section.id] = {
      local: sectionDigest(localUnit),
      remote: sectionDigest(remoteUnit),
      base: baseline.sections[section.id] || null,
      kind: (localUnit || remoteUnit)?.kind || section.kind,
    }
  }
  return sections
}

function mergeDecisions(digests) {
  const decisions = []
  for (const [id, entry] of Object.entries(digests)) {
    let decision
    if (entry.local === entry.remote) decision = 'unchanged'
    else if (entry.base && entry.base === entry.local) decision = 'take-remote'
    else if (entry.base && entry.base === entry.remote) decision = 'take-local'
    else decision = 'conflict'
    decisions.push({ section: id, decision, local: entry.local, remote: entry.remote, base: entry.base })
  }
  return decisions
}

function syncFingerprint({ local, remote, base }) {
  return sha256(JSON.stringify({ local, remote, base }))
}

function writeBaselineFrom(sections) {
  ensureDir(syncDir())
  const entries = {}
  for (const section of SECTIONS) {
    const digest = sectionDigest(sections[section.id])
    if (digest) entries[section.id] = digest
  }
  writeFileSync(path.join(syncDir(), 'baseline.json'), JSON.stringify({ updatedAt: new Date().toISOString(), sections: entries }, null, 2))
}

function parseResolutions(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const out = {}
  for (const [key, value] of Object.entries(input)) {
    if (!SECTION_IDS.includes(key)) continue
    if (value === 'local' || value === 'remote') out[key] = value
  }
  return out
}

/* ----------------------------------------------------------------- tools */

const WRITE_META = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false }
const DESTRUCTIVE_META = { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false }
const READ_META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }

const SECTIONS_SCHEMA_DESC = `分区 id，可选值：${SECTION_IDS.join(', ')}`

function registerTools(ctx) {
  ctx.tools.register({
    name: 'config_backup',
    description:
      '把当前 AGH 配置（settings / providers / plugins / mcp / presets / workspaces / instructions / skills）备份为一份 .json.gz 归档，并同时落一份可恢复快照。密钥值一律剔除（不提供保留明文选项）；提供 password 时归档用 AES-256-GCM 加密；only 可只备份指定分区。',
    parameters: objectSchema(
      {
        label: opt(str('归档文件名标签，仅允许字母数字与 - _ .。')),
        only: opt({
          [Kind]: 'Array',
          type: 'array',
          items: { [Kind]: 'String', type: 'string', enum: SECTION_IDS },
          description: `只备份这些分区，缺省为全部。${SECTIONS_SCHEMA_DESC}`,
        }),
        password: opt(str('归档加密密码（至少 6 个字符）；提供后归档为 .json.gz.enc，导入时需同一密码。')),
      },
      [],
    ),
    meta: WRITE_META,
    async execute(args = {}) {
      try {
        const label = typeof args.label === 'string' && args.label.trim() !== '' ? args.label.trim() : undefined
        const only = Array.isArray(args.only) ? args.only : undefined
        const password = typeof args.password === 'string' && args.password !== '' ? args.password : undefined
        const result = makeBackup({ label, only, password })
        return text(backupReport(result))
      } catch (error) {
        return failure(`备份失败：${error.message}`)
      }
    },
  })

  ctx.tools.register({
    name: 'config_list_snapshots',
    description: '列出本机保存的配置快照（恢复点），按时间倒序返回快照 id、创建时间、包含的分区与归档路径。只读，不写任何文件。',
    parameters: objectSchema({ limit: opt({ [Kind]: 'Integer', type: 'integer', minimum: 1, maximum: 200, description: '最多返回多少条，默认 20。' }) }, []),
    meta: READ_META,
    async execute(args = {}) {
      try {
        const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 200) : 20
        const snapshots = listSnapshots()
        if (snapshots.length === 0) {
          return text(`暂无快照。快照目录：${snapshotsDir()}。运行 config_backup 生成第一份备份后会同时写入快照。`)
        }
        const rows = snapshots.slice(0, limit).map((snap, index) => {
          return `${index + 1}. ${snap.id}  创建于 ${snap.createdAt || '未知'}  分区 ${snap.sections.join(',') || '（空）'}  剔除 ${snap.redactions} 处\n   归档 ${snap.archive}`
        })
        return text(`共 ${snapshots.length} 份快照（显示 ${rows.length} 份）：\n${rows.join('\n')}`)
      } catch (error) {
        return failure(`读取快照失败：${error.message}`)
      }
    },
  })

  ctx.tools.register({
    name: 'config_restore',
    description:
      '把配置恢复到某个快照。不带 planId 时是预览：返回每个分区的动作与 planId（零写入）。带上同一 planId 与 confirm: true 才执行；执行前会自动为当前配置落一份 pre-restore 快照，指纹变化时拒绝执行。',
    parameters: objectSchema(
      {
        snapshotId: str('快照 id，可用 config_list_snapshots 获取。'),
        planId: opt(str('预览返回的 planId；执行时必须带回。')),
        confirm: opt(bool('执行确认，必须为 true 才写入。')),
      },
      ['snapshotId'],
    ),
    meta: DESTRUCTIVE_META,
    async execute(args = {}) {
      try {
        if (typeof args.snapshotId !== 'string' || args.snapshotId.trim() === '') {
          return failure('必须提供 snapshotId。先运行 config_list_snapshots 查看可用快照。')
        }
        const snapshotId = args.snapshotId.trim()
        if (typeof args.planId !== 'string' || args.planId.trim() === '') {
          const plan = planRestore(snapshotId)
          return text(`恢复预览（零写入）：\n${planSummary(plan)}\n\n确认无误后带上该 planId 与 confirm: true 再调用。`)
        }
        const plan = takePlan(args.planId.trim(), 'restore')
        if (args.confirm !== true) return failure('执行恢复需要 confirm: true。')
        if (plan.snapshotId !== snapshotId) return failure(`planId 属于快照 ${plan.snapshotId}，与本次 ${snapshotId} 不一致，请重新预览。`)
        if (stateFingerprint() !== plan.stateFp) {
          return failure('当前配置在预览后已变化，拒绝恢复。请重新运行 config_restore 生成新计划。')
        }
        const result = executeRestore(plan)
        PLANS.delete(plan.planId)
        return text(
          `恢复完成：${result.written.length} 个文件\n写入：${result.written.join(', ') || '（无）'}\n删除：${result.removed.join(', ') || '（无）'}\n执行前快照：${result.preSnapshot}\n执行前归档：${result.preArchive}`,
        )
      } catch (error) {
        return failure(`恢复失败：${error.message}`)
      }
    },
  })

  ctx.tools.register({
    name: 'config_import_plan',
    description:
      '分析一份备份归档并生成导入计划（只读，零写入）。支持本插件 .json.gz / .json.gz.enc 归档与外部 ZIP 迁移包；归档路径必须位于 AGH 配置目录的 config-manager/exports 之内。pathMappings 可重写旧机器的路径前缀，resolutions 可逐分区裁决 overwrite / skip。返回每个分区的动作与 planId，执行时带走该 planId。',
    parameters: objectSchema({ archivePath: str(`.json.gz / .json.gz.enc 归档路径。${PATH_NOTE}`), password: opt(str('归档加密时的密码；明文归档无需提供。')), strategy: opt(str('导入策略：merge（默认，覆盖同名文件）/ skipExisting（只补缺失）/ replace（先清空该分区再写入）。')),
        pathMappings: opt({
          [Kind]: 'Array',
          type: 'array',
          description: '跨机迁移的路径前缀重写：[{ "oldPrefix": "workspaces/old-host", "newPrefix": "workspaces/new-host", "section": "workspaces" }]。section 缺省表示作用于所有分区。',
          items: {
            [Kind]: 'Object',
            type: 'object',
            additionalProperties: false,
            properties: {
              oldPrefix: { [Kind]: 'String', type: 'string' },
              newPrefix: { [Kind]: 'String', type: 'string' },
              section: { [Kind]: 'String', [Optional]: 'Optional', type: 'string', enum: SECTION_IDS },
            },
            required: ['oldPrefix', 'newPrefix'],
          },
        }),
        resolutions: opt({
          [Kind]: 'Object',
          type: 'object',
          additionalProperties: false,
          description: '逐分区裁决：{ "分区id": "overwrite" | "skip" }。',
          properties: Object.fromEntries(
            SECTION_IDS.map((id) => [id, { [Kind]: 'String', [Optional]: 'Optional', type: 'string', enum: ['overwrite', 'skip'] }]),
          ),
        }), }, ['archivePath']),
    meta: READ_META,
    async execute(args = {}) {
      try {
        const plan = planImport(args.archivePath, args.password, args.strategy, args.pathMappings, args.resolutions)
        return text(`导入计划（零写入）：\n${planSummary(plan)}`)
      } catch (error) {
        return failure(`生成导入计划失败：${error.message}`)
      }
    },
  })

  ctx.tools.register({
    name: 'config_import_apply',
    description:
      '按导入计划落地归档内容。必须带上 config_import_plan 返回的 planId 与 confirm: true；支持外部 ZIP 迁移包与 pathMappings 路径重写。执行前会为当前配置落一份 pre-import 快照，归档摘要、路径映射或当前状态变化时拒绝执行且零写入。',
    parameters: objectSchema(
      {
        planId: str('config_import_plan 返回的 planId。'),
        archivePath: str(`与生成计划时相同的归档路径。${PATH_NOTE}`),
        password: opt(str('加密归档的密码。')),
        pathMappings: opt({
          [Kind]: 'Array',
          type: 'array',
          description: '与 config_import_plan 相同的路径前缀重写：[{ "oldPrefix": "workspaces/old-host", "newPrefix": "workspaces/new-host", "section": "workspaces" }]。必须与生成计划时逐字一致，否则计划指纹不匹配。',
          items: {
            [Kind]: 'Object',
            type: 'object',
            additionalProperties: false,
            properties: {
              oldPrefix: { [Kind]: 'String', type: 'string' },
              newPrefix: { [Kind]: 'String', type: 'string' },
              section: { [Kind]: 'String', [Optional]: 'Optional', type: 'string', enum: SECTION_IDS },
            },
            required: ['oldPrefix', 'newPrefix'],
          },
        }),
        resolutions: opt({
          [Kind]: 'Object',
          type: 'object',
          additionalProperties: false,
          description: '与 config_import_plan 相同的逐分区裁决：{ "分区id": "overwrite" | "skip" }。',
          properties: Object.fromEntries(
            SECTION_IDS.map((id) => [id, { [Kind]: 'String', [Optional]: 'Optional', type: 'string', enum: ['overwrite', 'skip'] }]),
          ),
        }),
        rollbackOnError: opt(bool('写入失败时回滚到导入前状态，默认 true。')),
        confirm: opt(bool('执行确认，必须为 true 才写入。')),
      },
      ['planId', 'archivePath'],
    ),
    meta: DESTRUCTIVE_META,
    async execute(args = {}) {
      try {
        if (args.confirm !== true) return failure('执行导入需要 confirm: true。')
        const plan = takePlan(String(args.planId || ''), 'import')
        const file = resolveArchivePath(args.archivePath)
        if (file !== plan.archivePath) return failure(`归档路径与计划不一致：计划 ${plan.archivePath}，本次 ${file}。请重新生成计划。`)
        const buffer = readFileSync(file)
        if (sha256(buffer) !== plan.archiveSha) return failure('归档内容已变化，计划失效。请重新运行 config_import_plan。')
        const current = stateFingerprint()
        const mappingKey = JSON.stringify(normalizePathMappings(args.pathMappings))
        const picks = parseImportResolutions(args.resolutions)
        const expected = sha256(JSON.stringify({ kind: 'import', archiveSha: plan.archiveSha, current, mode: plan.strategy, mappingKey, picks }))
        if (expected !== plan.fingerprint) return failure('当前配置在预览后已变化，拒绝导入。请重新生成计划。')
        const decoded = decodeAnyArchive(buffer, args.password, args.pathMappings)
        const pre = makeBackup({ label: 'pre-import' })
        const rollback = args.rollbackOnError !== false
        const backup = new Map()
        for (const section of SECTIONS) {
          for (const rel of listSectionFiles(section)) backup.set(rel, readFileSync(path.join(homeDir(), rel)))
        }
        const written = []
        const removed = []
        try {
          for (const item of plan.items) {
            const unit = decoded.sections[item.section]
            if (!unit) continue
            if (item.action === 'skip') continue
            if (plan.strategy === 'replace') {
              for (const rel of item.fileRemoves || []) if (removeFile(rel)) removed.push(rel)
            }
            for (const fileEntry of unit.files) {
              writeSectionFile(fileEntry.rel, fileEntry.text)
              written.push(fileEntry.rel)
            }
          }
        } catch (error) {
          if (!rollback) return failure(`导入失败（未回滚）：${error.message}。执行前快照：${pre.snapshotId}`)
          const restored = restoreFromMap(backup)
          return failure(`导入失败并已回滚（恢复 ${restored} 个文件）：${error.message}。执行前快照：${pre.snapshotId}`)
        }
        PLANS.delete(plan.planId)
        return text(
          `导入完成（策略 ${plan.strategy}）：${written.length} 个文件\n写入：${written.join(', ') || '（无）'}\n删除：${removed.join(', ') || '（无）'}\n执行前快照：${pre.snapshotId}\n执行前归档：${pre.archive}`,
        )
      } catch (error) {
        return failure(`导入失败：${error.message}`)
      }
    },
  })

  ctx.tools.register({
    name: 'config_sync_push',
    description:
      '把当前配置推送到同步通道（local 本地/挂载目录、git 仓库、webdav、s3、gist），写成远端最新 bundle.json.gz、按内容寻址的快照副本 snapshot-<id>.json.gz 与基线文件。密钥值一律剔除（includeSecrets 传 true 直接拒绝）；提供 password 时归档加密，encrypt: true 必须同时提供 password；only 只推送指定分区；远端已有内容时必须带 force: true 才覆盖。',
    parameters: objectSchema(
      {
        channel: opt(str(`同步通道：${SYNC_CHANNELS.join(' / ')}，缺省 local。`)),
        remoteDir: opt(str(`local 通道的目标目录，默认 ${path.join('<AGH 配置目录>', 'config-manager', 'sync', 'remote')}。${PATH_NOTE}`)),
        repoUrl: opt(str('git 通道的仓库地址（git@ 或 https://）。')),
        subdir: opt(str('仓库 / 存储桶 / 端点下的子目录前缀，缺省为根。')),
        url: opt(str('webdav 通道的端点地址；s3 通道的对象 URL。')),
        username: opt(str('webdav 通道的用户名。')),
        accessKey: opt(str('s3 通道的访问密钥 ID。')),
        secretKey: opt(str('s3 通道的访问密钥（只在该次调用内使用，不落盘）。')),
        region: opt(str('s3 通道的区域，缺省 us-east-1。')),
        gistId: opt(str('gist 通道的 Gist id。')),
        token: opt(str('gist 通道的 GitHub Token（只在该次调用内使用，不落盘）。')),
        only: opt({
          [Kind]: 'Array',
          type: 'array',
          items: { [Kind]: 'String', type: 'string', enum: SECTION_IDS },
          description: `只推送这些分区，缺省为全部。${SECTIONS_SCHEMA_DESC}`,
        }),
        encrypt: opt(bool('是否用 password 加密归档：true 必须同时提供 password（缺密码直接拒绝），false 与 password 同时提供也拒绝；缺省随 password 是否提供而决定。')),
        includeSecrets: opt(bool('恒为 false：本插件拒绝把密钥值写入远端（传 true 直接报错）。')),
        password: opt(str('归档加密密码（至少 6 个字符）；提供后远端归档为加密包体。')),
        force: opt(bool('远端已有归档时是否覆盖，缺省 false。')),
      },
      [],
    ),
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
    async execute(args = {}) {
      try {
        if (args.includeSecrets === true) return failure('includeSecrets 恒为 false：拒绝把密钥值推送到远端。')
        if (args.encrypt !== undefined && typeof args.encrypt !== 'boolean') return failure('encrypt 只接受布尔值。')
        const channel = parseChannel(args.channel)
        const options = { ...args, channel }
        const only = Array.isArray(args.only) ? args.only : undefined
        const password = typeof args.password === 'string' && args.password !== '' ? args.password : undefined
        if (args.encrypt === true && password === undefined) {
          return failure('encrypt: true 需要同时提供 password（至少 6 个字符）：未给密码时拒绝推送未加密归档。')
        }
        if (args.encrypt === false && password !== undefined) {
          return failure('encrypt: false 与 password 同时提供相互矛盾：要么去掉 password，要么把 encrypt 设为 true。')
        }
        const encrypted = password !== undefined
        const bundle = buildBundle({ includeSecrets: false, only })
        const bytes = encrypted ? encryptArchive(encodeBundle(bundle), password) : encodeBundle(bundle)
        let existing = null
        try {
          existing = await readRemote(options)
        } catch {
          existing = null
        }
        if (existing && args.force !== true) {
          return failure(`远端已有归档（${existing.location}），如需覆盖请带 force: true。`)
        }
        const written = await writeRemote(options, bytes)
        const remoteSnapshotId = sha256(bytes).slice(0, 16)
        let snapshotLine = `远端快照：${remoteSnapshotId}（config_sync_pull / config_sync_preview 的 snapshotId）`
        try {
          await writeRemote({ ...options, remoteSnapshotId }, bytes)
        } catch (error) {
          snapshotLine = `远端快照副本未写入：${error.message}（最新 bundle 已推送，快照参数暂不可用）`
        }
        writeBaselineFrom(bundle.sections)
        return text(
          `推送完成（${channel}）：${written.location}\n分区：${Object.keys(bundle.sections).join(', ') || '（空）'}\n剔除密钥：${bundle.manifest.redactions.length} 处\n加密：${encrypted ? '是' : '否'}\n${snapshotLine}\n基线已更新：${path.join(syncDir(), 'baseline.json')}`,
        )
      } catch (error) {
        return failure(`推送失败：${error.message}`)
      }
    },
  })

  ctx.tools.register({
    name: 'config_sync_pull',
    description: '只读查看同步通道与本地配置的差异（零写入）：逐分区给出本地摘要、远端摘要与是否需要拉取。不修改任何文件。',
    parameters: objectSchema(
      {
        channel: opt(str(`同步通道：${SYNC_CHANNELS.join(' / ')}，缺省 local。`)),
        remoteDir: opt(str(`local 通道的目录。${PATH_NOTE}`)),
        repoUrl: opt(str('git 通道的仓库地址。')),
        subdir: opt(str('子目录前缀。')),
        url: opt(str('webdav 端点；s3 对象 URL。')),
        username: opt(str('webdav 用户名。')),
        accessKey: opt(str('s3 访问密钥 ID。')),
        secretKey: opt(str('s3 访问密钥。')),
        region: opt(str('s3 区域。')),
        gistId: opt(str('gist id。')),
        token: opt(str('gist Token。')),
        password: opt(str('加密归档的密码。')),
        snapshotId: opt(str('要比较的远端快照 id（config_sync_push 输出给出，对应远端 snapshot-<id>.json.gz）；缺省比较通道上的最新 bundle.json.gz。')),
      },
      [],
    ),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
    async execute(args = {}) {
      try {
        const channel = parseChannel(args.channel)
        const remoteSnapshotId = typeof args.snapshotId === 'string' && args.snapshotId.trim() !== '' ? args.snapshotId.trim() : undefined
        const remote = await readRemote({ ...args, channel, remoteSnapshotId })
        const local = currentSections()
        const baseline = readBaseline()
        const digests = baselineOf(local, remote.bundle.sections, baseline)
        const decisions = mergeDecisions(digests)
        const lines = decisions.map((entry) => `${entry.section}: ${entry.local === entry.remote ? '一致' : '有差异'}（本地 ${entry.local ? entry.local.slice(0, 8) : '缺失'} / 远端 ${entry.remote ? entry.remote.slice(0, 8) : '缺失'}）`)
        const scope = remoteSnapshotId ? `远端快照 ${remoteSnapshotId}` : '远端最新 bundle'
        return text(`拉取预览（零写入，通道 ${channel}，比较 ${scope}）：${remote.location}\n${lines.join('\n')}\n\n需要落地时先运行 config_sync_preview 拿 planId，再运行 config_sync_apply。`)
      } catch (error) {
        return failure(`拉取预览失败：${error.message}`)
      }
    },
  })

  ctx.tools.register({
    name: 'config_sync_preview',
    description:
      '三方合并预览（只读，零写入）：以本地、同步通道、上次同步基线三方比较，逐分区给出 take-local / take-remote / conflict / unchanged 裁决与 planId。冲突分区需在 apply 时用 resolutions 指定 local 或 remote。',
    parameters: objectSchema(
      {
        channel: opt(str(`同步通道：${SYNC_CHANNELS.join(' / ')}，缺省 local。`)),
        remoteDir: opt(str(`local 通道的目录。${PATH_NOTE}`)),
        repoUrl: opt(str('git 通道的仓库地址。')),
        subdir: opt(str('子目录前缀。')),
        url: opt(str('webdav 端点；s3 对象 URL。')),
        username: opt(str('webdav 用户名。')),
        accessKey: opt(str('s3 访问密钥 ID。')),
        secretKey: opt(str('s3 访问密钥。')),
        region: opt(str('s3 区域。')),
        gistId: opt(str('gist id。')),
        token: opt(str('gist Token。')),
        password: opt(str('加密归档的密码。')),
        snapshotId: opt(str('要比较的远端快照 id（config_sync_push 输出给出）；缺省比较通道上的最新 bundle.json.gz。')),
        strategy: opt(str('拉取策略：merge（默认，三方合并）/ takeRemote（无条件采用远端）/ takeLocal（无条件保留本地）。')),
      },
      [],
    ),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
    async execute(args = {}) {
      try {
        const channel = parseChannel(args.channel)
        const strategy = normalizePullStrategy(args.strategy)
        const remoteSnapshotId = typeof args.snapshotId === 'string' && args.snapshotId.trim() !== '' ? args.snapshotId.trim() : undefined
        const remote = await readRemote({ ...args, channel, remoteSnapshotId })
        const local = currentSections()
        const baseline = readBaseline()
        const digests = baselineOf(local, remote.bundle.sections, baseline)
        let decisions = mergeDecisions(digests)
        if (strategy === 'takeRemote') decisions = decisions.map((entry) => ({ ...entry, decision: entry.remote ? 'take-remote' : entry.decision }))
        if (strategy === 'takeLocal') decisions = decisions.map((entry) => ({ ...entry, decision: 'take-local' }))
        const localDigest = Object.fromEntries(Object.entries(digests).map(([k, v]) => [k, v.local]))
        const remoteDigest = Object.fromEntries(Object.entries(digests).map(([k, v]) => [k, v.remote]))
        const baseDigest = Object.fromEntries(Object.entries(digests).map(([k, v]) => [k, v.base]))
        const fingerprint = syncFingerprint({ local: localDigest, remote: remoteDigest, base: baseDigest, channel, strategy })
        const plan = rememberPlan({
          kind: 'sync',
          planId: shortId('sync', fingerprint),
          fingerprint,
          channel,
          strategy,
          remoteDir: args.remoteDir,
          snapshotId: remoteSnapshotId,
          remoteSha: remote.sha,
          createdAt: new Date().toISOString(),
          items: decisions,
          note: '执行需带同一 planId；conflict 分区必须在 resolutions 里指定 local 或 remote。',
        })
        return text(`合并预览（零写入，通道 ${channel}，策略 ${strategy}）：\n${planSummary(plan)}\n\n远端：${remote.location}`)
      } catch (error) {
        return failure(`合并预览失败：${error.message}`)
      }
    },
  })

  ctx.tools.register({
    name: 'config_sync_apply',
    description:
      '按合并预览的裁决落地同步。必须带上 config_sync_preview 返回的 planId；conflict 分区需在 resolutions 里指定 local（保留本地）或 remote（采用远端）。执行前会为当前配置落一份 pre-sync 快照，指纹变化时拒绝且零写入。',
    parameters: objectSchema(
      {
        planId: str('config_sync_preview 返回的 planId。'),
        resolutions: opt({
          [Kind]: 'Object',
          type: 'object',
          additionalProperties: false,
          description: '冲突分区裁决：{ "分区id": "local" | "remote" }。',
          properties: Object.fromEntries(SECTION_IDS.map((id) => [id, { [Kind]: 'String', [Optional]: 'Optional', type: 'string', enum: ['local', 'remote'] }])),
        }),
        remoteDir: opt(str(`local 通道的目录；必须与生成预览时一致（planId 记录了该值，缺省沿用计划值）。${PATH_NOTE}`)),
        repoUrl: opt(str('git 通道的仓库地址；执行时需再次提供（不写入计划记录）。')),
        subdir: opt(str('子目录前缀。')),
        url: opt(str('webdav 端点；s3 对象 URL。')),
        username: opt(str('webdav 用户名。')),
        accessKey: opt(str('s3 访问密钥 ID。')),
        secretKey: opt(str('s3 访问密钥（只在该次调用内使用）。')),
        region: opt(str('s3 区域。')),
        gistId: opt(str('gist id。')),
        token: opt(str('gist Token（只在该次调用内使用）。')),
        password: opt(str('加密归档的密码。')),
      },
      ['planId'],
    ),
    meta: DESTRUCTIVE_META,
    async execute(args = {}) {
      try {
        const plan = takePlan(String(args.planId || ''), 'sync')
        const remote = await readRemote({ ...args, channel: plan.channel, remoteDir: plan.remoteDir, remoteSnapshotId: plan.snapshotId })
        if (remote.sha !== plan.remoteSha) return failure('同步通道内容已变化，计划失效。请重新运行 config_sync_preview。')
        const local = currentSections()
        const baseline = readBaseline()
        const digests = baselineOf(local, remote.bundle.sections, baseline)
        const localDigest = Object.fromEntries(Object.entries(digests).map(([k, v]) => [k, v.local]))
        const remoteDigest = Object.fromEntries(Object.entries(digests).map(([k, v]) => [k, v.remote]))
        const baseDigest = Object.fromEntries(Object.entries(digests).map(([k, v]) => [k, v.base]))
        if (syncFingerprint({ local: localDigest, remote: remoteDigest, base: baseDigest, channel: plan.channel, strategy: plan.strategy }) !== plan.fingerprint) {
          return failure('本地配置在预览后已变化，拒绝落地。请重新运行 config_sync_preview。')
        }
        let decisions = mergeDecisions(digests)
        if (plan.strategy === 'takeRemote') decisions = decisions.map((entry) => ({ ...entry, decision: entry.remote ? 'take-remote' : entry.decision }))
        if (plan.strategy === 'takeLocal') decisions = decisions.map((entry) => ({ ...entry, decision: 'take-local' }))
        const resolutions = parseResolutions(args.resolutions)
        const unresolved = decisions.filter((entry) => entry.decision === 'conflict' && !resolutions[entry.section])
        if (unresolved.length > 0) {
          return failure(`以下分区存在冲突，需在 resolutions 里指定 local 或 remote：${unresolved.map((entry) => entry.section).join(', ')}`)
        }
        const pre = makeBackup({ label: 'pre-sync' })
        const applied = []
        for (const entry of decisions) {
          let choice = entry.decision
          if (choice === 'conflict') choice = resolutions[entry.section] === 'remote' ? 'take-remote' : 'take-local'
          if (choice !== 'take-remote') {
            applied.push({ section: entry.section, action: choice === 'take-local' ? 'keep-local' : 'unchanged' })
            continue
          }
          const unit = remote.bundle.sections[entry.section]
          if (!unit) {
            applied.push({ section: entry.section, action: 'remote-missing' })
            continue
          }
          for (const file of unit.files) writeSectionFile(file.rel, file.text)
          applied.push({ section: entry.section, action: 'take-remote', files: unit.files.length })
        }
        writeBaselineFrom(currentSections())
        PLANS.delete(plan.planId)
        const lines = applied.map((item) => `${item.section}: ${item.action}${item.files ? `（${item.files} 个文件）` : ''}`)
        return text(`同步落地完成（通道 ${plan.channel}）：\n${lines.join('\n')}\n执行前快照：${pre.snapshotId}\n基线已更新：${path.join(syncDir(), 'baseline.json')}`)
      } catch (error) {
        return failure(`同步落地失败：${error.message}`)
      }
    },
  })
}

/** 拉取策略：merge 三方合并，takeRemote / takeLocal 无条件单向。 */
function normalizePullStrategy(strategy) {
  const value = typeof strategy === 'string' && strategy.trim() !== '' ? strategy.trim() : 'merge'
  if (!['merge', 'takeRemote', 'takeLocal'].includes(value)) {
    throw new Error(`未知拉取策略：${value}。可选值：merge, takeRemote, takeLocal`)
  }
  return value
}

/* ------------------------------------------------------------------- ui */

/**
 * 客户端界面面：上游插件带 React 设置面板（导出 / 导入 / 历史 / 恢复 / 同步 / 资料库）。
 * 社区插件用 AGH 原生面表达同一份用户可见能力：
 *   - `ctx.projections` 折叠本插件自己命名空间里的操作历史（x/config-manager/*），
 *     供面板与状态栏读取，不需要宿主改动；
 *   - `ctx.slots` 往 `status.line` 注入一行同步状态；
 *   - `agnes.clientDescriptors` 声明浏览器侧入口，面板按描述符加载。
 * 任一能力在宿主未装配时静默跳过（返回的 disposer 仍可安全调用）。
 */
const PROJECTION_NAME = 'config-manager/history'
const HISTORY_LIMIT = 50

function registerUiSurfaces(ctx) {
  const stops = []
  try {
    if (ctx.projections?.register) {
      stops.push(
        ctx.projections.register({
          name: PROJECTION_NAME,
          stateVersion: 1,
          stateSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['events', 'lastAction'],
            properties: {
              events: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['seq', 'action'],
                  properties: { seq: { type: 'number' }, action: { type: 'string' }, section: { type: ['string', 'null'] } },
                },
              },
              lastAction: { type: ['string', 'null'] },
            },
          },
          init: () => ({ events: [], lastAction: null }),
          apply: (state, event) => {
            if (!event || typeof event.type !== 'string' || !event.type.startsWith('x/config-manager/')) return state
            const action = event.type.slice('x/config-manager/'.length)
            const section = event.data && typeof event.data.section === 'string' ? event.data.section : null
            const events = [...state.events, { seq: Number(event.seq) || 0, action, section }]
            return { events: events.slice(-HISTORY_LIMIT), lastAction: action }
          },
          view: (state) => ({ events: state.events, lastAction: state.lastAction }),
        }),
      )
    }
  } catch (error) {
    ctx.logger?.warn?.(`config-manager: 投影注册跳过：${error.message}`)
  }
  try {
    if (ctx.slots?.register) {
      stops.push(
        ctx.slots.register('status.line', () => {
          const snapshots = (() => {
            try {
              return listSnapshots().length
            } catch {
              return 0
            }
          })()
          if (snapshots === 0) return null
          return { text: ctx.locale?.locale === 'zh-CN' ? `配置快照 ${snapshots}` : `Config snapshots ${snapshots}` }
        }),
      )
    }
  } catch (error) {
    ctx.logger?.warn?.(`config-manager: 插槽注册跳过：${error.message}`)
  }
  return () => {
    for (const stop of stops) {
      try {
        stop?.()
      } catch {
        // disposer 尽力而为
      }
    }
  }
}

/* ----------------------------------------------------------------- apply */

export const name = 'config-manager'
export const inject = ['tools', 'skills', 'projections', 'slots']
export { PLUGIN_VERSION }

export const main = {
  name,
  inject,
  apply(ctx) {
    registerTools(ctx)
    const disposeUi = registerUiSurfaces(ctx)
    ctx.on?.('dispose', disposeUi)
    const skillPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'SKILL.md')
    try {
      const body = readFileSync(skillPath, 'utf8')
      ctx.skills.register({
        name: 'config-management',
        description: '备份、恢复、导入与同步 AGH 配置时的工具选择与 planId 计划门用法。',
        body,
      })
    } catch (error) {
      ctx.logger?.warn?.(`config-manager: 无法读取 SKILL.md：${error.message}`)
    }
  },
}

export default main
