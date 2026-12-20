// Isolated end-to-end verification & visual audit for TOO-805:
// Compiled Electron UI + production preload/IPC/cliServer/apiServer/SessionImageStore/IndexedDB + compiled Go `delive` CLI.
const { app, BrowserWindow, ipcMain, nativeImage, session } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const assert = require('node:assert/strict')
const { execFile, execFileSync } = require('node:child_process')
const { promisify } = require('node:util')

const execFileAsync = promisify(execFile)
const root = path.resolve(__dirname, '..')
const artifactDir = path.join(root, 'tmp/evidence/too-805')
fs.mkdirSync(artifactDir, { recursive: true })

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'delive-too-805-'))
const cliBin = path.join(profile, 'delive-cli-test-bin')
app.setPath('userData', profile)

const { registerTrustedWindow } = require('../dist-electron/electron/ipcSecurity')
const { registerSessionImagesIpc } = require('../dist-electron/electron/sessionImages')
const { registerCliFileImportIpc } = require('../dist-electron/electron/cliFileImport')
const { registerApiIpc } = require('../dist-electron/electron/apiIpc')
const { startVolcProxyServer } = require('../dist-electron/electron/volcProxy')
const { attachApiServer, updateOpenApiConfig } = require('../dist-electron/electron/apiServer')
const { startCliServer } = require('../dist-electron/electron/cliServer')

let win = null
let closeCliServer = null
const delay = ms => new Promise(r => setTimeout(r, ms))

registerSessionImagesIpc(ipcMain)
registerCliFileImportIpc(ipcMain)
registerApiIpc({ ipcMain, getMainWindow: () => win })
ipcMain.handle('complete-backup:pendingRestore', () => null)
ipcMain.handle('recording:list', () => [])
ipcMain.handle('recording:settings', () => ({ quotaBytes: 0, usedBytes: 0, directory: profile }))
ipcMain.handle('file-tasks:list', () => ({ __deliveOk: true, value: [] }))
ipcMain.handle('file-tasks:listSummary', () => ({ __deliveOk: true, value: { tasks: [], total: 0 } }))
ipcMain.handle('file-tasks:settings', () => ({ __deliveOk: true, value: { configured: false } }))
for (const [name, value] of Object.entries({
  'get-app-version': '2.3.0-sq.10',
  'window-is-maximized': false,
  'get-auto-launch': false,
  'get-proxy-port': 0,
  'lang:change': null,
  'check-for-updates': null,
  'safe-storage-available': false,
  'safe-storage-get': null,
})) {
  ipcMain.handle(name, () => value)
}

function createSamplePng(outPath) {
  // Generate a valid 64x64 RGBA PNG via Electron nativeImage
  const width = 64
  const height = 64
  const raw = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4
      raw[idx] = 37      // B
      raw[idx + 1] = 99  // G
      raw[idx + 2] = 235 // R
      raw[idx + 3] = 255 // A
    }
  }
  const img = nativeImage.createFromBitmap(raw, { width, height })
  fs.writeFileSync(outPath, img.toPNG())
}

async function runCli(args, { stdinText, expectExit = 0 } = {}) {
  const env = { ...process.env, DELIVE_USER_DATA_DIR: profile }
  return new Promise((resolve, reject) => {
    const child = execFile(cliBin, args, { env, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
      if (code !== expectExit) {
        reject(new Error(`delive ${args.join(' ')} exited ${code} (want ${expectExit})\nstdout: ${stdout}\nstderr: ${stderr}`))
        return
      }
      resolve({ code, stdout, stderr })
    })
    if (stdinText !== undefined) {
      child.stdin.write(stdinText)
      child.stdin.end()
    }
  })
}

async function httpRequest(port, method, reqPath, token, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
    }, (res) => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
}

async function captureWindow(fileName) {
  const image = await win.webContents.capturePage()
  const out = path.join(artifactDir, fileName)
  fs.writeFileSync(out, image.toPNG())
  return out
}

async function main() {
  // 1. Build Go CLI binary
  execFileSync('go', ['build', '-o', cliBin, '.'], { cwd: path.join(root, 'cli'), stdio: 'inherit' })

  await app.whenReady()

  // 2. Start Open API server (to verify write routes stay strictly isolated from Open API)
  const proxy = await startVolcProxyServer(0)
  const apiPort = proxy.port
  const proxyServer = proxy.server
  attachApiServer({ server: proxyServer })
  const testToken = 'too-805-open-api-token'
  updateOpenApiConfig({ enabled: true, token: testToken })

  // 3. Start private CLI server
  closeCliServer = await startCliServer(profile)

  // 4. Launch real production renderer window
  win = new BrowserWindow({
    width: 1360,
    height: 900,
    show: false,
    webPreferences: {
      preload: path.join(root, 'dist-electron/electron/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  registerTrustedWindow(() => win)
  await win.loadFile(path.join(root, 'frontend/dist/index.html'))

  // Wait briefly for initial DB upgrade by app, then seed one meeting session into IndexedDB ('delive-app') and reload.
  await delay(1000)
  const seedSessionId = 'session-too-805'
  await win.webContents.executeJavaScript(`(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('delive-app', 3);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const session = {
      id: ${JSON.stringify(seedSessionId)},
      schemaVersion: 5,
      title: '初始待整理会议',
      date: '2026-12-20',
      time: '13:30',
      createdAt: 1766208600000,
      updatedAt: 1766208600000,
      duration: 185000,
      status: 'completed',
      transcript: '张三：我们计划把 CLI 的写入能力全部补齐，让 Agent 可以自己写总结、改标题、建标签和做图。李四：好，Tag 不存在默认自动建，而且支持一键 apply。',
      speakers: [
        { id: 'sp-1', label: '说话人 1', displayName: '张三' },
        { id: 'sp-2', label: '说话人 2', displayName: '李四' }
      ],
      segments: [
        { id: 'seg-1', text: '我们计划把 CLI 的写入能力全部补齐，让 Agent 可以自己写总结、改标题、建标签和做图。', startMs: 0, endMs: 12000, speakerId: 'sp-1', isFinal: true },
        { id: 'seg-2', text: '好，Tag 不存在默认自动建，而且支持一键 apply。', startMs: 12500, endMs: 25000, speakerId: 'sp-2', isFinal: true }
      ],
      tagIds: [],
      images: []
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction('sessions', 'readwrite');
      tx.objectStore('sessions').put(session);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  })()`)

  await win.webContents.reload()
  await delay(1500)

  // Wait for CLI health & meeting list to see seeded session
  for (let i = 0; i < 20; i++) {
    try {
      const listRes = await runCli(['meetings', 'list'])
      const parsed = JSON.parse(listRes.stdout)
      if (parsed.sessions?.some(s => s.id === seedSessionId)) break
    } catch {}
    await delay(250)
  }

  const evidence = {}

  // 5. Security boundary check: Open API MUST reject ALL /api/v1/cli/* routes with 404 even when enabled with valid Bearer token
  updateOpenApiConfig({ enabled: true, token: testToken })
  const openApiHealth = await httpRequest(apiPort, 'GET', '/api/v1/tags', testToken)
  assert.equal(openApiHealth.status, 200, 'Open API read endpoint should work when enabled with valid token')
  const openApiProbes = [
    ['POST', '/api/v1/cli/tags', { name: 'leak' }],
    ['POST', '/api/v1/cli/topics', { name: 'leak' }],
    ['PATCH', `/api/v1/cli/sessions/${seedSessionId}`, { title: 'leak' }],
    ['PUT', `/api/v1/cli/sessions/${seedSessionId}/summary`, { summary: 'leak' }],
    ['DELETE', `/api/v1/cli/sessions/${seedSessionId}/summary`, undefined],
    ['PUT', `/api/v1/cli/sessions/${seedSessionId}/mindmap`, { markdown: '# leak' }],
    ['DELETE', `/api/v1/cli/sessions/${seedSessionId}/mindmap`, undefined],
    ['GET', `/api/v1/cli/sessions/${seedSessionId}/mindmap/export?format=md`, undefined],
    ['POST', `/api/v1/cli/sessions/${seedSessionId}/images`, { filePath: '/tmp/x.png' }],
    ['PATCH', `/api/v1/cli/sessions/${seedSessionId}/images/fake-img`, { caption: 'leak' }],
    ['DELETE', `/api/v1/cli/sessions/${seedSessionId}/images/fake-img`, undefined],
    ['POST', `/api/v1/cli/sessions/${seedSessionId}/apply`, { title: 'leak' }],
  ]
  const isolationResults = {}
  for (const [method, reqPath, body] of openApiProbes) {
    const probe = await httpRequest(apiPort, method, reqPath, testToken, body)
    assert.equal(probe.status, 404, `Open API must not expose ${method} ${reqPath}`)
    isolationResults[`${method} ${reqPath}`] = probe.status
  }
  evidence.openApiIsolation = isolationResults

  // 6. Test tags create & topics create (and idempotency)
  const topicRes = JSON.parse((await runCli(['topics', 'create', '产品架构', '--emoji', '🏗️', '--description', '架构评审会议'])).stdout)
  assert.equal(topicRes.created, true)
  const topicRes2 = JSON.parse((await runCli(['topics', 'create', '产品架构'])).stdout)
  assert.equal(topicRes2.created, false)
  assert.equal(topicRes2.topic.id, topicRes.topic.id)

  const tagRes = JSON.parse((await runCli(['tags', 'create', 'CLI', '--color', 'purple'])).stdout)
  assert.equal(tagRes.created, true)
  evidence.topicAndTagCreate = { topicId: topicRes.topic.id, tagId: tagRes.tag.id }

  // 7. Test meetings update with default auto-create tags
  const updRes = JSON.parse((await runCli([
    'meetings', 'update', seedSessionId,
    '--title', 'DeLive CLI 写能力评审',
    '--topic', '产品架构',
    '--tags', 'CLI,自动新建标签',
  ])).stdout)
  assert.equal(updRes.session.title, 'DeLive CLI 写能力评审')
  assert.equal(updRes.session.topicId, topicRes.topic.id)
  assert.equal(updRes.createdTags.length, 1)
  assert.equal(updRes.createdTags[0].name, '自动新建标签')
  evidence.updateMeeting = { title: updRes.session.title, autoCreatedTags: updRes.createdTags.map(t => t.name) }

  // 8. Test images add, update, and remove
  const samplePngPath = path.join(profile, 'whiteboard-arch.png')
  createSamplePng(samplePngPath)
  const addImgRes = JSON.parse((await runCli([
    'meetings', 'images', 'add', seedSessionId, samplePngPath, '--at-ms', '15000', '--caption', '架构白板草图',
  ])).stdout)
  assert.equal(addImgRes.image.caption, '架构白板草图')
  assert.equal(addImgRes.image.width, 64)
  assert.equal(addImgRes.image.height, 64)

  const updImgRes = JSON.parse((await runCli([
    'meetings', 'images', 'update', seedSessionId, addImgRes.image.id, '--at-ms', '18000', '--caption', '更新后的架构图',
  ])).stdout)
  assert.equal(updImgRes.image.atMs, 18000)
  assert.equal(updImgRes.image.caption, '更新后的架构图')
  evidence.imageLifecycle = { imageId: addImgRes.image.id, updatedAtMs: updImgRes.image.atMs }

  // 9. Test atomic meetings apply (first invalid payload -> zero side effects; then valid full payload with Mermaid + Markmap)
  await runCli(['meetings', 'apply', seedSessionId, '--stdin'], {
    stdinText: JSON.stringify({
      title: '不该生效的标题',
      tags: ['不该创建的孤儿标签'],
      mindMap: { markdown: '   ' },
    }),
    expectExit: 2,
  })
  const tagsAfterFailedApply = JSON.parse((await runCli(['tags'])).stdout).tags
  assert.ok(!tagsAfterFailedApply.some(t => t.name === '不该创建的孤儿标签'), 'Failed apply must not create orphan tags')

  const summaryResBefore = JSON.parse((await runCli(['meetings', 'summary', seedSessionId])).stdout)
  const currentFp = summaryResBefore.currentInputFingerprint
  assert.ok(currentFp && currentFp.length === 64, 'currentInputFingerprint should be returned')

  const validApplyPayload = {
    title: 'DeLive CLI 全链路写能力与做图评审',
    topic: '产品架构',
    tags: ['CLI', 'Agent工作流', '可视化'],
    postProcess: {
      summary: [
        '本次评审确认了外部 Agent 通过私有 CLI 通道回填会议资料的完整架构，详情见下方链路图及 [图片 00:18](#image-' + addImgRes.image.id + ')。',
        '',
        '```mermaid',
        'flowchart LR',
        '  Agent["外部 Agent"] --> CLI["delive CLI"]',
        '  CLI --> Socket["私有通道 /api/v1/cli/*"]',
        '  Socket --> IPC["Electron IPC"]',
        '  IPC --> Store["mutateDurable + IndexedDB"]',
        '```',
      ].join('\n'),
      actionItems: [
        '补齐元数据、AI 总结、导图与图片素材写接口',
        '完成 MarkdownRenderer Mermaid 渲染与离屏导图导出',
      ],
      completedActionItems: ['补齐元数据、AI 总结、导图与图片素材写接口'],
      keywords: ['CLI', 'Markmap', 'Mermaid', '原子事务'],
      chapters: [
        { title: '私有通道与安全边界', summary: '所有写接口仅挂在私有 CLI 通道，不暴露给公开 Open API', startMs: 0, endMs: 12000 },
        { title: '默认自动建标签与一键 Apply', summary: '确认缺失标签默认自动创建，同时支持分命令与一键原子导入', startMs: 12500, endMs: 25000 },
      ],
      titleSuggestion: 'DeLive CLI 写能力与做图评审',
      tagSuggestions: ['CLI', 'Agent工作流'],
      model: 'agent/antigravity',
    },
    mindMap: {
      title: 'DeLive CLI 写能力架构图',
      markdown: [
        '# DeLive CLI 写能力',
        '## 元数据管理',
        '### 修改标题',
        '### 标签自动创建',
        '### 主题归属',
        '## AI 总结回填',
        '### 结构化摘要与章节',
        '### 自动指纹防过期',
        '### 正文 Mermaid 渲染',
        '## 做图与素材',
        '### Markmap 思维导图',
        '### 离屏导出 SVG / PNG',
        '### 会议图片素材管理',
      ].join('\n'),
    },
  }

  const applyRes = JSON.parse((await runCli([
    'meetings', 'apply', seedSessionId, '--stdin', '--if-match-fingerprint', currentFp,
  ], { stdinText: JSON.stringify(validApplyPayload) })).stdout)
  assert.deepEqual(applyRes.appliedFields, ['title', 'topic', 'tags', 'postProcess', 'mindMap'])
  assert.equal(applyRes.session.postProcess.inputFingerprint, currentFp)
  assert.equal(applyRes.session.mindMap.inputFingerprint, currentFp)
  assert.deepEqual(applyRes.session.postProcess.imageIds, [addImgRes.image.id])

  // Verify persistence across full renderer reload (authoritative IndexedDB + tag reconciliation).
  // R4-F08: Poll ONLY for retryable renderer/library-not-ready errors during reload; run all
  // business assertions outside try/catch and fail hard if polling exhausts.
  await win.webContents.reload()
  await delay(800)
  let reloadedShow = null
  let lastReloadErr = null
  for (let i = 0; i < 30; i++) {
    try {
      const res = await runCli(['meetings', 'show', seedSessionId])
      reloadedShow = JSON.parse(res.stdout)
      break
    } catch (err) {
      const msg = String(err?.message || err)
      lastReloadErr = msg
      if (
        msg.includes('LIBRARY_UNAVAILABLE')
        || msg.includes('SESSION_NOT_FOUND')
        || msg.includes('CLI_UNAVAILABLE')
        || msg.includes('CONNECTION')
      ) {
        await delay(200)
        continue
      }
      throw err
    }
  }
  assert.ok(reloadedShow, `Reloaded renderer never returned meeting ${seedSessionId}: ${lastReloadErr || 'timeout'}`)
  assert.equal(reloadedShow.title, validApplyPayload.title, 'Reloaded title mismatch')
  assert.equal(reloadedShow.postProcess.inputFingerprint, currentFp, 'Reloaded summary inputFingerprint mismatch')
  assert.deepEqual(
    reloadedShow.postProcess.completedActionItems,
    validApplyPayload.postProcess.completedActionItems,
    'Reloaded completedActionItems mismatch',
  )
  assert.equal(reloadedShow.postProcess.chapters.length, 2, 'Reloaded chapters count mismatch')
  assert.equal(reloadedShow.mindMap.inputFingerprint, currentFp, 'Reloaded mindMap inputFingerprint mismatch')
  assert.equal(reloadedShow.tagIds.length, 3, 'Reloaded tagIds count mismatch')
  const reloadedTags = JSON.parse((await runCli(['tags'])).stdout).tags
  assert.ok(reloadedTags.some(t => t.name === 'Agent工作流') && reloadedTags.some(t => t.name === '可视化'), 'Auto-created tags must survive reload')

  evidence.atomicApply = {
    appliedFields: applyRes.appliedFields,
    fingerprintMatched: applyRes.session.postProcess.inputFingerprint === currentFp,
    createdTags: applyRes.createdTags.map(t => t.name),
    reloadedVerified: true,
  }

  // 10. Test mindmap show --raw and export md / svg / png
  const rawMd = (await runCli(['meetings', 'mindmap', 'show', seedSessionId, '--raw'])).stdout
  assert.ok(rawMd.includes('# DeLive CLI 写能力'))

  const exportedMdPath = path.join(artifactDir, 'exported-mindmap.md')
  const exportedSvgPath = path.join(artifactDir, 'exported-mindmap.svg')
  const exportedPngPath = path.join(artifactDir, 'exported-mindmap.png')
  fs.rmSync(exportedMdPath, { force: true })
  fs.rmSync(exportedSvgPath, { force: true })
  fs.rmSync(exportedPngPath, { force: true })
  await runCli(['meetings', 'mindmap', 'export', seedSessionId, '--format', 'md', '--output', exportedMdPath])
  await runCli(['meetings', 'mindmap', 'export', seedSessionId, '--format', 'svg', '--output', exportedSvgPath])
  await runCli(['meetings', 'mindmap', 'export', seedSessionId, '--format', 'png', '--output', exportedPngPath])

  const exportedMdText = fs.readFileSync(exportedMdPath, 'utf8')
  const svgText = fs.readFileSync(exportedSvgPath, 'utf8')
  const pngBuf = fs.readFileSync(exportedPngPath)
  assert.ok(exportedMdText.includes('# DeLive CLI 写能力'), 'Exported MD should contain mind map content')
  assert.ok(svgText.includes('<svg') && svgText.includes('DeLive CLI'), 'Exported SVG should contain mind map content')
  assert.deepEqual([...pngBuf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'Exported PNG must have valid PNG header')
  assert.ok(pngBuf.length > 2000, `Exported PNG seems too small: ${pngBuf.length}`)
  evidence.mindMapExport = { mdBytes: Buffer.byteLength(exportedMdText), svgBytes: Buffer.byteLength(svgText), pngBytes: pngBuf.length }

  // 11. Visual audit in real Electron renderer window!
  await win.webContents.executeJavaScript(`(async () => {
    // Open the seeded session in Review view
    const buttons = Array.from(document.querySelectorAll('button'));
    const reviewBtn = buttons.find(b => b.textContent && (b.textContent.includes('回顾') || b.textContent.includes('Review')));
    if (reviewBtn) reviewBtn.click();
  })()`)
  await delay(600)

  await win.webContents.executeJavaScript(`(async () => {
    const items = Array.from(document.querySelectorAll('button, [role="button"], li'));
    const target = items.find(el => el.textContent && el.textContent.includes('DeLive CLI 全链路写能力与做图评审'));
    if (target) target.click();
  })()`)
  await delay(600)

  // Switch to AI Summary tab
  await win.webContents.executeJavaScript(`(async () => {
    const tabs = Array.from(document.querySelectorAll('button, [role="tab"]'));
    const summaryTab = tabs.find(el => el.textContent && (el.textContent.includes('AI 总结') || el.textContent.includes('摘要') || el.textContent.includes('Summary')));
    if (summaryTab) summaryTab.click();
  })()`)

  // Wait for Mermaid diagram to finish rendering
  let mermaidState = null
  for (let i = 0; i < 30; i++) {
    mermaidState = await win.webContents.executeJavaScript(`(() => {
      const block = document.querySelector('[data-mermaid-block="true"]');
      const stale = document.body.innerText.includes('请重新生成');
      if (!block) return { found: false, stale };
      const status = block.getAttribute('data-mermaid-status');
      const svg = block.querySelector('.delive-mermaid-diagram svg');
      const rect = svg ? svg.getBoundingClientRect() : null;
      return {
        found: true,
        status,
        hasSvg: Boolean(svg),
        svgWidth: rect ? Math.round(rect.width) : 0,
        svgHeight: rect ? Math.round(rect.height) : 0,
        stale,
      };
    })()`)
    if (mermaidState.found && mermaidState.status === 'rendered' && mermaidState.svgWidth > 0) break
    await delay(250)
  }
  assert.equal(mermaidState.found, true, 'Mermaid block must be present in summary tab')
  assert.equal(mermaidState.status, 'rendered', `Expected mermaid rendered, got ${JSON.stringify(mermaidState)}`)
  assert.equal(mermaidState.stale, false, 'Summary written by CLI must NOT trigger AiStaleNotice warning')
  assert.ok(mermaidState.svgWidth > 100 && mermaidState.svgHeight > 30, `Mermaid SVG size unexpected: ${JSON.stringify(mermaidState)}`)
  const summaryScreenshot = await captureWindow('summary-with-mermaid.png')
  evidence.visualSummary = { ...mermaidState, screenshot: summaryScreenshot }

  // Switch to MindMap tab and capture screenshot
  await win.webContents.executeJavaScript(`(async () => {
    const tabs = Array.from(document.querySelectorAll('button, [role="tab"]'));
    const mapTab = tabs.find(el => el.textContent && (el.textContent.includes('导图') || el.textContent.includes('Mind Map')));
    if (mapTab) mapTab.click();
  })()`)
  await delay(900)
  const mindmapUi = await win.webContents.executeJavaScript(`(() => {
    return {
      hasMapText: document.body.innerText.includes('DeLive CLI 写能力'),
      stale: document.body.innerText.includes('请重新生成'),
    };
  })()`)
  assert.equal(mindmapUi.hasMapText, true, 'MindMap tab should display CLI-written nodes')
  assert.equal(mindmapUi.stale, false, 'MindMap written by CLI must NOT trigger AiStaleNotice warning')
  const mindmapScreenshot = await captureWindow('mindmap-rendered.png')
  evidence.visualMindMap = { ...mindmapUi, screenshot: mindmapScreenshot }

  // 12. Verify invalid Mermaid graceful fallback in renderer
  await runCli(['meetings', 'summary', 'set', seedSessionId, '--merge', '--summary', '异常图测试：\n\n```mermaid\nflowchart LR\n  A --> --> B\n```'])
  await win.webContents.executeJavaScript(`(async () => {
    const tabs = Array.from(document.querySelectorAll('button, [role="tab"]'));
    const summaryTab = tabs.find(el => el.textContent && (el.textContent.includes('AI 总结') || el.textContent.includes('摘要') || el.textContent.includes('Summary')));
    if (summaryTab) summaryTab.click();
  })()`)
  let fallbackState = null
  for (let i = 0; i < 20; i++) {
    fallbackState = await win.webContents.executeJavaScript(`(() => {
      const block = document.querySelector('[data-mermaid-block="true"]');
      if (!block) return { found: false };
      return {
        found: true,
        status: block.getAttribute('data-mermaid-status'),
        showsFallbackNotice: block.innerText.includes('Mermaid 图表渲染失败'),
        showsRawCode: block.innerText.includes('A --> --> B'),
      };
    })()`)
    if (fallbackState.found && fallbackState.status === 'error') break
    await delay(200)
  }
  assert.equal(fallbackState.status, 'error', 'Invalid Mermaid should enter error fallback state')
  assert.equal(fallbackState.showsFallbackNotice, true)
  assert.equal(fallbackState.showsRawCode, true)
  const fallbackScreenshot = await captureWindow('mermaid-error-fallback.png')
  evidence.visualMermaidFallback = { ...fallbackState, screenshot: fallbackScreenshot }

  // 12b. Verify empty Mermaid fenced block reaches terminal "empty" state (not infinite loading)
  await runCli(['meetings', 'summary', 'set', seedSessionId, '--merge', '--summary', '空图测试：\n\n```mermaid\n   \n```'])
  let emptyMermaidState = null
  for (let i = 0; i < 15; i++) {
    emptyMermaidState = await win.webContents.executeJavaScript(`(() => {
      const block = document.querySelector('[data-mermaid-block="true"]');
      if (!block) return { found: false };
      return {
        found: true,
        status: block.getAttribute('data-mermaid-status'),
        showsEmptyText: block.innerText.includes('Mermaid 代码块为空'),
      };
    })()`)
    if (emptyMermaidState.found && emptyMermaidState.status === 'empty') break
    await delay(150)
  }
  assert.equal(emptyMermaidState.status, 'empty', 'Empty Mermaid block must enter terminal empty state')
  assert.equal(emptyMermaidState.showsEmptyText, true)
  evidence.visualMermaidEmpty = emptyMermaidState

  // 13. Remove image and verify clean removal
  const remImgRes = JSON.parse((await runCli(['meetings', 'images', 'remove', seedSessionId, addImgRes.image.id])).stdout)
  assert.equal(remImgRes.removedImageId, addImgRes.image.id)
  assert.equal(remImgRes.images.length, 0)
  evidence.imageRemoved = true

  fs.writeFileSync(path.join(artifactDir, 'evidence.json'), JSON.stringify(evidence, null, 2))
  console.log('TOO-805 ELECTRON E2E PASS:', JSON.stringify(evidence, null, 2))
  closeCliServer?.()
  proxyServer.close()
  fs.rmSync(profile, { recursive: true, force: true })
  app.exit(0)
}

main().catch((err) => {
  console.error('TOO-805 ELECTRON E2E FAILED:', err)
  try { closeCliServer?.() } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }) } catch {}
  app.exit(1)
})
