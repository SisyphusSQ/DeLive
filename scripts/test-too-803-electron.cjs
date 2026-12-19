// Isolated end-to-end verification for TOO-803:
// Compiled Electron UI + production preload/IPC/cliServer/apiServer/FileTaskManager/IndexedDB + compiled Go `delive` CLI.
// Cloud (Volc + S3) and keychain are isolated doubles. Zero real cloud traffic, zero real credentials.
const { app, BrowserWindow, ipcMain, session, safeStorage } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { execFile, execFileSync } = require('node:child_process')
const { promisify } = require('node:util')

const execFileAsync = promisify(execFile)
const root = path.resolve(__dirname, '..')
const artifactDir = path.join(root, 'tmp/evidence/too-803')
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'delive-too-803-'))
const cliWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delive-too-803-cli-'))
const cliBin = path.join(profile, 'delive-cli-test-bin')

app.setPath('userData', profile)

const { registerTrustedWindow } = require('../dist-electron/electron/ipcSecurity')
const { registerRecordingIpc } = require('../dist-electron/electron/recordingIpc')
const { registerSafeStorageIpc } = require('../dist-electron/electron/safeStorageIpc')
const { registerFileTaskIpc } = require('../dist-electron/electron/fileTranscription/fileTaskIpc')
const { registerCliFileImportIpc } = require('../dist-electron/electron/cliFileImport')
const { registerApiIpc } = require('../dist-electron/electron/apiIpc')
const { startVolcProxyServer } = require('../dist-electron/electron/volcProxy')
const { attachApiServer, updateOpenApiConfig } = require('../dist-electron/electron/apiServer')
const { startCliServer } = require('../dist-electron/electron/cliServer')
const { S3TemporaryAudioStore } = require('../dist-electron/electron/fileTranscription/s3TemporaryStore')
const { VolcFileService } = require('../dist-electron/electron/fileTranscription/volcFileService')

let win = null
let closeCliServer = null
const delay = ms => new Promise(r => setTimeout(r, ms))

// Controllable cloud doubles
let uploadFailuresRemaining = 0
let submitMode = 'ok' // 'ok' | 'reject429' | 'reject45000151' | 'lost'
let queryMode = 'processing' // 'processing' | 'done'
let uploadCount = 0
let submitCount = 0
let queryCount = 0
let removeCount = 0

S3TemporaryAudioStore.prototype.upload = async function (_key, file, _signal, progress) {
  uploadCount++
  const size = fs.statSync(file).size
  progress(Math.floor(size / 2))
  await delay(30)
  if (uploadFailuresRemaining > 0) {
    uploadFailuresRemaining--
    throw new Error('synthetic upload error')
  }
  progress(size)
}
S3TemporaryAudioStore.prototype.signedUrl = async () => 'https://fixture.invalid/audio?signature=SYNTHETIC_SECRET_URL'
S3TemporaryAudioStore.prototype.remove = async () => { removeCount++ }

VolcFileService.prototype.submit = async () => {
  submitCount++
  if (submitMode === 'reject429') {
    submitMode = 'ok'
    return { code: 'HTTP_429' }
  }
  if (submitMode === 'reject45000151') {
    submitMode = 'ok'
    return { code: '45000151' }
  }
  if (submitMode === 'lost') {
    submitMode = 'ok'
    throw new Error('synthetic lost submit response')
  }
  return { code: '20000000' }
}

VolcFileService.prototype.query = async () => {
  queryCount++
  if (queryMode === 'processing') {
    return { code: '20000001' }
  }
  const tag = queryCount === 1 ? 'CLI 专属逐字稿' : '主页专属逐字稿'
  return {
    code: '20000000',
    raw: {
      audio_info: { duration: 1500 },
      result: {
        text: `${tag}第一句。${tag}第二句。`,
        utterances: [
          { text: `${tag}第一句。`, start_time: 0, end_time: 700, additions: { speaker: '1' } },
          { text: `${tag}第二句。`, start_time: 800, end_time: 1500, additions: { speaker: '2' } },
        ],
      },
    },
  }
}

const recordingStorage = registerRecordingIpc(ipcMain)
registerSafeStorageIpc(ipcMain)
registerFileTaskIpc(ipcMain, recordingStorage.owner, () => win)
registerCliFileImportIpc(ipcMain)
registerApiIpc({ ipcMain, getMainWindow: () => win })
ipcMain.handle('complete-backup:pendingRestore', () => null)
ipcMain.handle('session-images:cleanup', () => undefined)
for (const [name, value] of Object.entries({
  'get-app-version': '2.3.0-sq.9',
  'window-is-maximized': false,
  'get-auto-launch': false,
  'get-proxy-port': 0,
  'lang:change': null,
  'check-for-updates': null,
})) ipcMain.handle(name, () => value)

function makeSyntheticWav(outPath, seconds = 1.5) {
  const sampleRate = 16000
  const frames = Math.round(sampleRate * seconds)
  const dataBytes = frames * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < frames; i++) {
    buf.writeInt16LE(Math.round(Math.sin((i / sampleRate) * 440 * Math.PI * 2) * 4000), 44 + i * 2)
  }
  fs.writeFileSync(outPath, buf)
}

function makeSampleM4A(outPath) {
  const wavPath = outPath + '.tmp.wav'
  makeSyntheticWav(wavPath, 1.5)
  try {
    execFileSync('afconvert', ['-f', 'm4af', '-d', 'aac', wavPath, outPath])
  } finally {
    fs.rmSync(wavPath, { force: true })
  }
}

async function runCli(args, cwd = cliWorkDir) {
  const env = { ...process.env, DELIVE_USER_DATA_DIR: profile }
  try {
    const { stdout, stderr } = await execFileAsync(cliBin, args, { cwd, env, timeout: 60_000 })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

async function main() {
  fs.mkdirSync(artifactDir, { recursive: true })

  // Build real Go CLI binary
  execFileSync('go', ['build', '-o', cliBin, '.'], { cwd: path.join(root, 'cli') })

  // 1. CLI when desktop app is NOT running yet -> exit code 3 + APP_NOT_RUNNING
  const notRunning = await runCli(['transcribe', 'list'])
  assert.equal(notRunning.code, 3, 'expected exit code 3 when app not running, got ' + JSON.stringify(notRunning))
  assert.match(notRunning.stderr, /APP_NOT_RUNNING/)

  await app.whenReady()
  const encKey = crypto.randomBytes(32)
  safeStorage.isEncryptionAvailable = () => true
  safeStorage.encryptString = value => {
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv)
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), data])
  }
  safeStorage.decryptString = value => {
    const cipher = crypto.createDecipheriv('aes-256-gcm', encKey, value.subarray(0, 12))
    cipher.setAuthTag(value.subarray(12, 28))
    return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString('utf8')
  }

  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const allow = /^file:/.test(details.url) || /^blob:/.test(details.url)
    callback({ cancel: !allow })
  })

  const { server: httpServer, port: openApiPort } = await startVolcProxyServer()
  attachApiServer({ server: httpServer })
  closeCliServer = await startCliServer(profile)

  win = new BrowserWindow({
    width: 1360,
    height: 980,
    show: false,
    webPreferences: {
      preload: path.join(root, 'dist-electron/electron/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  })
  registerTrustedWindow(() => win)

  const js = code => win.webContents.executeJavaScript(code, true)
  const screenshot = async name => {
    win.showInactive()
    await delay(120)
    fs.writeFileSync(path.join(artifactDir, name + '.png'), (await win.webContents.capturePage()).toPNG())
  }
  const click = async (text, selector = 'button') => {
    const ok = await js(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.textContent && e.textContent.includes(${JSON.stringify(text)}) && !e.disabled);
      el?.click();
      return !!el;
    })()`)
    assert.ok(ok, 'button not found or disabled: ' + text)
    await delay(180)
  }

  // Prepare Chinese + spaces M4A files before renderer loads so we can also test pre-initialization rejection.
  const cliM4aName = '手机 会议录音 2026.m4a'
  const cliM4aPath = path.join(cliWorkDir, cliM4aName)
  makeSampleM4A(cliM4aPath)

  // 1b. CLI submit arriving BEFORE renderer completes initialization must fail fast with LIBRARY_UNAVAILABLE (never hang or return SUBMISSION_UNKNOWN)
  const preInitStarted = Date.now()
  const preInitSubmit = await runCli(['transcribe', 'submit', cliM4aName])
  const preInitElapsed = Date.now() - preInitStarted
  assert.equal(preInitSubmit.code, 3, 'expected exit code 3 before renderer ready, got ' + JSON.stringify(preInitSubmit))
  assert.match(preInitSubmit.stderr, /LIBRARY_UNAVAILABLE/)
  assert.ok(preInitElapsed < 10_000, 'expected fast LIBRARY_UNAVAILABLE rejection, took ' + preInitElapsed + 'ms')

  await win.loadFile(path.join(root, 'frontend/dist/index.html'))
  await delay(700)
  await js("localStorage.setItem('delive_last_seen_version', '2.3.0')")
  await win.reload()
  await delay(800)
  const homeM4aName = '主页 会议录音 2026.m4a'
  const homeM4aPath = path.join(cliWorkDir, homeM4aName)
  makeSampleM4A(homeM4aPath)

  // 2. Missing credentials & storage: CLI fails with exit code 4, zero uploads/submits
  const missingCreds = await runCli(['transcribe', 'submit', cliM4aName])
  assert.equal(missingCreds.code, 4, 'expected exit code 4 for missing credentials: ' + JSON.stringify(missingCreds))
  assert.match(missingCreds.stderr, /MISSING_VOLC_CREDENTIALS/)
  assert.equal(uploadCount, 0)
  assert.equal(submitCount, 0)

  // 2a. Corrupt .m4a + missing credentials: CLI and Home MUST agree on UNSUPPORTED_FORMAT (exit 2)
  const corruptM4aPath = path.join(cliWorkDir, '损坏音频.m4a')
  fs.writeFileSync(corruptM4aPath, Buffer.from('not-a-valid-m4a-audio-stream'))
  const corruptWithNoCreds = await runCli(['transcribe', 'submit', '损坏音频.m4a'])
  assert.equal(corruptWithNoCreds.code, 2, 'corrupt .m4a + missing creds must fail with exit 2 UNSUPPORTED_FORMAT: ' + JSON.stringify(corruptWithNoCreds))
  assert.match(corruptWithNoCreds.stderr, /UNSUPPORTED_FORMAT/)
  assert.equal(uploadCount, 0)
  assert.equal(submitCount, 0)

  // Also test Home UI missing config preflight dialog + cancel -> zero uploads/submits
  const homeM4aBase64 = fs.readFileSync(homeM4aPath).toString('base64')
  await js(`(() => {
    const bin = atob(${JSON.stringify(homeM4aBase64)});
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], ${JSON.stringify(homeM4aName)}, { type: 'audio/mp4' }));
    const input = document.querySelector('input[aria-label="选择要上传转写的录音文件"]');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`)
  await delay(500)
  assert.ok(await js("document.body.textContent.includes('确认上传录音并转写') && document.body.textContent.includes('请配置火山')"))
  await screenshot('01-home-upload-missing-config')
  await click('取消')
  assert.equal(uploadCount, 0)
  assert.equal(submitCount, 0)
  assert.equal((await js('electronAPI.fileTasks.list()')).length, 0)

  // 2b. Volc credentials present, private S3 storage NOT configured -> CLI exit code 4 + MISSING_STORAGE_CONFIG
  await js(`localStorage.setItem('desktoplive_settings', JSON.stringify({
    currentVendor: 'volc',
    languageHints: ['zh'],
    providerConfigs: { volc: { apiKey: 'synthetic-volc-secret-key' } },
  }))`)
  await win.reload()
  await delay(800)
  const missingStorage = await runCli(['transcribe', 'submit', cliM4aName])
  assert.equal(missingStorage.code, 4, 'expected exit code 4 for missing storage: ' + JSON.stringify(missingStorage))
  assert.match(missingStorage.stderr, /MISSING_STORAGE_CONFIG/)
  assert.equal(uploadCount, 0)
  assert.equal(submitCount, 0)

  // Configure private S3 storage
  await js(`electronAPI.fileTasks.configure({
    endpoint: 'https://fixture.invalid',
    region: 'cn-beijing',
    bucket: 'private-bucket',
    prefix: 'delive-test',
    forcePathStyle: true,
    accessKeyId: 'synthetic-ak',
    secretAccessKey: 'synthetic-sk',
    urlTtlSeconds: 86400,
  })`)
  await win.reload()
  await delay(900)

  // 3. Invalid file format via CLI -> exit code 2, zero submits
  const badTxt = path.join(cliWorkDir, '说明.txt')
  fs.writeFileSync(badTxt, 'not audio')
  const invalidFormat = await runCli(['transcribe', 'submit', '说明.txt'])
  assert.equal(invalidFormat.code, 2)
  assert.match(invalidFormat.stderr, /UNSUPPORTED_FORMAT/)
  assert.equal(uploadCount, 0)
  assert.equal(submitCount, 0)

  // 4. External Open API MUST reject /api/v1/transcribe/* even with Open API enabled + valid token
  updateOpenApiConfig({ enabled: true, token: 'valid-open-api-token' })
  for (const [method, urlPath] of [
    ['POST', '/api/v1/transcribe/submit'],
    ['GET', '/api/v1/transcribe/tasks'],
    ['POST', '/api/v1/transcribe/tasks/any/retry'],
  ]) {
    const res = await fetch(`http://127.0.0.1:${openApiPort}${urlPath}`, {
      method,
      headers: { Authorization: 'Bearer valid-open-api-token', 'Content-Type': 'application/json' },
      body: method === 'POST' ? JSON.stringify({ filePath: cliM4aPath }) : undefined,
    })
    assert.equal(res.status, 404, `External Open API must not expose ${method} ${urlPath}`)
  }
  updateOpenApiConfig({ enabled: false, token: '' })

  // 5. CLI submit Chinese + spaces M4A (relative path) concurrently with same idempotencyKey + upload failure -> retry from CLI
  uploadFailuresRemaining = 1
  const [cliSubmitRes, cliConcurrentDupRes] = await Promise.all([
    runCli(['transcribe', 'submit', cliM4aName, '--idempotency-key', 'cli-idem-1']),
    runCli(['transcribe', 'submit', cliM4aName, '--idempotency-key', 'cli-idem-1']),
  ])
  assert.equal(cliSubmitRes.code, 0, 'CLI submit failed: ' + cliSubmitRes.stderr)
  assert.equal(cliConcurrentDupRes.code, 0, 'CLI concurrent dup failed: ' + cliConcurrentDupRes.stderr)
  const cliTask = JSON.parse(cliSubmitRes.stdout)
  const cliConcurrentDup = JSON.parse(cliConcurrentDupRes.stdout)
  assert.ok(cliTask.taskId && cliTask.sessionId)
  assert.equal(cliConcurrentDup.taskId, cliTask.taskId)
  assert.equal(cliConcurrentDup.sessionId, cliTask.sessionId)
  assert.equal(cliTask.source, 'cli')
  assert.notEqual(cliTask.stage, 'completed')

  // Sequential idempotency check: repeating with same key returns EXACT same taskId & sessionId
  const cliDupRes = await runCli(['transcribe', 'submit', cliM4aName, '--idempotency-key', 'cli-idem-1'])
  assert.equal(cliDupRes.code, 0)
  const cliDup = JSON.parse(cliDupRes.stdout)
  assert.equal(cliDup.taskId, cliTask.taskId)
  assert.equal(cliDup.sessionId, cliTask.sessionId)

  // Move original source M4A away right after import: local recording PCM must remain readable!
  const movedCliM4a = cliM4aPath + '.moved'
  fs.renameSync(cliM4aPath, movedCliM4a)
  const cliAudioBytes = await js(`electronAPI.recording.readBlock(${JSON.stringify(cliTask.sessionId)}, 0, 'mix').then(b => b.byteLength)`)
  assert.ok(cliAudioBytes > 44, 'saved original audio block must be readable after source file moved')

  // Wait for upload failure to settle
  await delay(500)
  const failedStatus = JSON.parse((await runCli(['transcribe', 'status', cliTask.taskId])).stdout)
  assert.equal(failedStatus.stage, 'failed')
  assert.equal(failedStatus.errorCode, 'UPLOAD_FAILED')
  assert.equal(failedStatus.retryable, true)

  // Verify Home UI shows the CLI-submitted failed task with retry button & remediation
  assert.ok(await js(`document.body.textContent.includes(${JSON.stringify(cliM4aName.replace(/\.m4a$/, ''))}) && document.body.textContent.includes('转写失败') && document.body.textContent.includes('重试转写')`))
  await screenshot('02-home-cli-task-failed')

  // Retry from CLI -> should reuse SAME taskId & SAME sessionId and succeed into queued/processing
  queryMode = 'done'
  const retriedRes = await runCli(['transcribe', 'retry', cliTask.taskId])
  assert.equal(retriedRes.code, 0, 'CLI retry failed: ' + retriedRes.stderr)
  const retried = JSON.parse(retriedRes.stdout)
  assert.equal(retried.taskId, cliTask.taskId)
  assert.equal(retried.sessionId, cliTask.sessionId)
  assert.equal(retried.attempt, 2)

  // Wait for upload + submit -> queued, then query via CLI status -> completed & saved
  await delay(600)
  const doneCliRes = await runCli(['transcribe', 'status', cliTask.taskId])
  assert.equal(doneCliRes.code, 0, 'CLI status failed: ' + doneCliRes.stderr)
  const doneCli = JSON.parse(doneCliRes.stdout)
  assert.equal(doneCli.stage, 'completed')
  assert.equal(doneCli.saved, true)
  assert.equal(doneCli.sessionId, cliTask.sessionId)

  // Read transcript & export via existing CLI commands using returned sessionId
  const transcriptRes = await runCli(['meetings', 'transcript', doneCli.sessionId])
  assert.equal(transcriptRes.code, 0, 'meetings transcript failed: ' + transcriptRes.stderr)
  assert.match(transcriptRes.stdout, /CLI 专属逐字稿第一句/)
  const exportRes = await runCli(['meetings', 'export', doneCli.sessionId, '--format', 'md'])
  assert.equal(exportRes.code, 0, 'meetings export failed: ' + exportRes.stderr)
  assert.match(exportRes.stdout, /CLI 专属逐字稿第二句/)

  // 6. Home UI upload Chinese + spaces M4A -> lost submit response -> reload -> recover without duplicate submit!
  submitMode = 'lost'
  await js(`(() => {
    const bin = atob(${JSON.stringify(homeM4aBase64)});
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], ${JSON.stringify(homeM4aName)}, { type: 'audio/mp4' }));
    const input = document.querySelector('input[aria-label="选择要上传转写的录音文件"]');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`)
  await delay(500)
  assert.ok(await js("document.body.textContent.includes('确认上传录音并转写') && document.body.textContent.includes('火山标准文件转写 2.0') && document.body.textContent.includes('可能计费')"))
  await screenshot('03-home-upload-confirm-dialog')
  await click('确认上传并转写（可能计费）')
  await delay(1200)

  // Reload renderer (simulate page/app restart), verify task is still on Home in submission-unknown
  const submitsBeforeRecovery = submitCount
  await win.reload()
  await delay(900)
  const listAfterReload = JSON.parse((await runCli(['transcribe', 'list'])).stdout)
  assert.equal(listAfterReload.tasks.length, 2)
  const homeTask = listAfterReload.tasks.find(item => item.source === 'home')
  assert.ok(homeTask, 'Home task must be visible in CLI transcribe list')
  assert.equal(homeTask.stage, 'submission-unknown')

  // Recover via CLI retry -> queries first WITHOUT resubmitting!
  const recoveredRes = await runCli(['transcribe', 'retry', homeTask.taskId])
  assert.equal(recoveredRes.code, 0, 'recovery failed: ' + recoveredRes.stderr)
  const recovered = JSON.parse(recoveredRes.stdout)
  assert.equal(recovered.stage, 'completed')
  assert.equal(recovered.saved, true)
  assert.equal(submitCount, submitsBeforeRecovery, 'MUST NOT double-submit when recovering submission-unknown!')

  // Verify Home -> File page jump works EVEN when user previously saved local_whisper_cpp in localStorage, without overwriting preference!
  await delay(400)
  await screenshot('04-home-tasks-completed')
  await js("localStorage.setItem('delive_file_provider', 'local_whisper_cpp')")
  // Click the specific task row's "在文件页查看" button (NOT "在文件页查看全部")
  assert.ok(await js(`(() => {
    const btn = [...document.querySelectorAll('button')].find(el => el.textContent && el.textContent.trim() === '在文件页查看' && !el.disabled);
    btn?.click();
    return !!btn;
  })()`), 'task row 在文件页查看 button must exist')
  await delay(500)
  assert.ok(await js(`(() => {
    const el = document.querySelector('[aria-label="标准文件转写任务"] [data-task-id="${homeTask.taskId}"]');
    return !!el && el.getBoundingClientRect().height > 0;
  })()`), 'File page must visibly display the exact Volc task even when local provider was saved')
  assert.equal(await js("localStorage.getItem('delive_file_provider')"), 'local_whisper_cpp', 'saved local provider preference must be preserved')
  await js("document.querySelector('aside .lucide-mic').closest('button').click()")
  await delay(400)
  await click('查看转写')
  await delay(600)
  assert.ok(await js("document.body.textContent.includes('主页专属逐字稿第一句') && document.body.textContent.includes('原音回放')"))
  const reviewAudioReady = await js(`electronAPI.recording.read(${JSON.stringify(homeTask.sessionId)}).then(m => m.status === 'completed' && m.blocks.length > 0)`)
  assert.ok(reviewAudioReady, 'Review session must have a readable completed recording for playback')
  await screenshot('05-review-from-home')

  // 7. Real IPC structured error preservation (F06): 45000151 task retry must exit 5 with TASK_NOT_RETRYABLE (NOT exit 2 UNSUPPORTED_FORMAT!)
  const badFormatWav = path.join(cliWorkDir, 'reject-45000151.wav')
  makeSyntheticWav(badFormatWav, 1.0)
  submitMode = 'reject45000151'
  const badSubmitRes = await runCli(['transcribe', 'submit', 'reject-45000151.wav', '--idempotency-key', 'cli-45000151'])
  assert.equal(badSubmitRes.code, 0, 'badSubmitRes failed: ' + badSubmitRes.stderr)
  const badTask = JSON.parse(badSubmitRes.stdout)
  await delay(600)
  const badRetryRes = await runCli(['transcribe', 'retry', badTask.taskId])
  assert.equal(badRetryRes.code, 5, '45000151 retry must exit 5 (TASK_NOT_RETRYABLE), got: ' + JSON.stringify(badRetryRes))
  assert.match(badRetryRes.stderr, /TASK_NOT_RETRYABLE/)
  assert.doesNotMatch(badRetryRes.stderr, /UNSUPPORTED_FORMAT/)

  // 8. Different-content file reusing an existing idempotencyKey -> exit 5 (TASK_IN_PROGRESS), zero duplicate session
  const diffWav = path.join(cliWorkDir, 'different-bytes.wav')
  makeSyntheticWav(diffWav, 1.0)
  // Flip one sample byte so file size is identical to reject-45000151.wav but SHA-256 differs!
  const diffBuf = fs.readFileSync(diffWav)
  diffBuf[60] = diffBuf[60] ^ 0x55
  fs.writeFileSync(diffWav, diffBuf)
  assert.equal(fs.statSync(diffWav).size, fs.statSync(badFormatWav).size)
  const conflictRes = await runCli(['transcribe', 'submit', 'different-bytes.wav', '--idempotency-key', 'cli-45000151'])
  assert.equal(conflictRes.code, 5, 'conflicting file on same idempotencyKey must exit 5, got: ' + JSON.stringify(conflictRes))
  assert.match(conflictRes.stderr, /TASK_IN_PROGRESS/)

  // Verify exact session count = 3 (1 CLI + 1 Home + 1 45000151 task; conflict created 0) & recordings = 3 & no secrets persisted
  const limitedListRes = await runCli(['transcribe', 'list', '--limit', '1'])
  assert.equal(limitedListRes.code, 0, 'transcribe list --limit 1 failed: ' + limitedListRes.stderr)
  const limitedList = JSON.parse(limitedListRes.stdout)
  assert.equal(limitedList.tasks.length, 1, 'limit=1 must return 1 task')
  assert.equal(limitedList.total, 3, 'limit=1 must still report true total=3')

  const meetingsList = JSON.parse((await runCli(['meetings', 'list'])).stdout)
  assert.equal(meetingsList.sessions.length, 3, 'must have exactly 3 sessions (1 CLI + 1 Home + 1 45000151)')
  const recordings = await js('electronAPI.recording.list()')
  assert.equal(recordings.length, 3)

  const diskJobs = fs.readdirSync(path.join(profile, 'file-transcription-jobs'))
    .filter(name => name.endsWith('.json'))
    .map(name => fs.readFileSync(path.join(profile, 'file-transcription-jobs', name), 'utf8'))
    .join('\n')
  assert.doesNotMatch(diskJobs, /SYNTHETIC_SECRET_URL|synthetic-volc-secret-key|synthetic-sk/)

  const report = {
    status: 'PASS',
    checks: [
      'CLI app-not-running exit code 3 + APP_NOT_RUNNING',
      'Missing Volc credentials -> CLI exit code 4 & Home preflight block, zero submits',
      'Volc credentials present + missing private storage -> CLI exit code 4 (MISSING_STORAGE_CONFIG), zero submits',
      'Unsupported format -> CLI exit code 2, zero submits',
      'External Open API stays isolated (404 on /api/v1/transcribe/* even with valid token)',
      'CLI relative Chinese+spaces M4A submit + idempotencyKey deduplication + source file moved safely',
      'Upload failure -> identical error/remediation -> CLI retry reuses taskId & sessionId',
      'Completed CLI task -> delive meetings transcript & export work with returned sessionId',
      'Home UI Chinese+spaces M4A confirm dialog -> lost submit response -> reload -> recovery without duplicate submit',
      'Cross-page navigation (Home -> File -> Home -> Review) preserves tasks, keeps local provider preference, and opens transcript + audio',
      'Real IPC structured error code: 45000151 retry exits 5 with TASK_NOT_RETRYABLE (never UNSUPPORTED_FORMAT)',
      'Same-size different-content SHA-256 conflict on reused idempotencyKey exits 5 (TASK_IN_PROGRESS) with zero extra session',
      'Disk task files contain zero secrets or signed URLs',
    ],
    sessions: meetingsList.sessions.length,
    recordings: recordings.length,
    submits: submitCount,
    queries: queryCount,
    cleanups: removeCount,
    screenshots: [
      '01-home-upload-missing-config.png',
      '02-home-cli-task-failed.png',
      '03-home-upload-confirm-dialog.png',
      '04-home-tasks-completed.png',
      '05-review-from-home.png',
    ],
  }
  fs.writeFileSync(path.join(artifactDir, 'integration-report.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))
}

main()
  .then(() => {
    closeCliServer?.()
    win?.destroy()
    fs.rmSync(profile, { recursive: true, force: true })
    fs.rmSync(cliWorkDir, { recursive: true, force: true })
    app.quit()
  })
  .catch(async error => {
    console.error('TOO-803 E2E FAILED:', error)
    if (win && !win.isDestroyed()) {
      try {
        console.error('DOM snapshot:', await win.webContents.executeJavaScript('document.body.innerText.slice(0, 3000)'))
      } catch { /* ignore */ }
    }
    closeCliServer?.()
    win?.destroy()
    fs.rmSync(profile, { recursive: true, force: true })
    fs.rmSync(cliWorkDir, { recursive: true, force: true })
    app.exit(1)
  })
